import { AGENT_LANGUAGES, AGENT_LANGUAGE_AUTO, type AgentLanguage } from "../../shared/contracts/flow";
import { CAPTURE_RATE_HZ, CAPTURE_WAV_HEADER_BYTES, captureAudioKey, captureBucket } from "./capture";
import { mulawToLinear } from "./mulaw";
import { geminiCredentialEnv } from "./integrations/gemini";
import { geminiApiKey } from "./provider/gemini-live";
import { postCallTranscriptEvent } from "./security/redact";
import { TRANSCRIPT_OBJECT_NAME, serializeTranscript, type TranscriptDocument, type TranscriptTurn } from "./transcript";

/**
 * The post-call transcription pass. What was read from Google's documentation, and when, is in docs/GEMINI-LIVE.md
 * ("Post-call transcript").
 *
 * Gemini Live's own transcription of the caller is streamed, short and only hinted with a language, so short or quiet
 * answers can come back in the wrong language. After a recorded call's audio is saved,
 * this sends the whole recording once to a non-live model (`generateContent`) and asks for both speakers' words,
 * verbatim, in the agent step's language. If that works, its turns replace `transcript.json`, marked
 * `source: "post_call"`; if anything fails, the live transcript stays exactly as it was stored.
 *
 * It runs after the call has ended and its audio and live transcript are stored, never on the call path. One request,
 * a timeout, at most one retry (only for a timeout, a network error, a 429 or a 5xx).
 *
 * Memory: the recording is read from R2 in 30-second ranges, converted and base64-encoded one range at a time, with a
 * yield between ranges. Only the base64 is held: as pieces while it is built, then only as the request Blob. For a
 * 12-minute call that is about 15.4 MB, about 31 MB for the moment the Blob is made (docs/GEMINI-LIVE.md).
 *
 * "Detect language" (`auto`) is transcribed too, without forcing a language: the model is told to write each turn in
 * the language actually spoken, judged from the whole call. A whole recording gives it far more to go on than the
 * live transcriber's one short answer at a time, which is where the wrong languages came from.
 *
 * The turn shape is unchanged: `{ speaker, text, startMs }`. Here `startMs` is the model's estimate of where the turn
 * starts in the audio, which starts when the recording did, the same zero as the live transcript's arrival times.
 *
 * Nothing here logs audio, text, the prompt, the reply, the key or the call id: one `post_call_transcript` line per
 * pass, with a fixed reason name (`postCallTranscriptEvent`).
 */

/** The default model. `GEMINI_TRANSCRIBE_MODEL` (both wrangler configs) may name another. */
export const POST_CALL_TRANSCRIBE_MODEL_DEFAULT = "gemini-3.5-flash-lite";
const MODEL_ID = /^gemini-[a-z0-9][a-z0-9.-]{0,63}$/;
export const POST_CALL_GENERATE_BASE = "https://generativelanguage.googleapis.com/v1beta/models/";

/** One attempt's limit. A 12-minute recording is about 23k audio tokens; Flash-Lite returns well inside this. */
export const POST_CALL_TIMEOUT_MS = 90_000;
/**
 * Passes allowed at once per Durable Object, running or waiting. One more is dropped (log `queued_out`) and keeps its
 * live transcript, so a waiting pass starts within one pass's worst case (about 3 minutes) of being handed to
 * `waitUntil`, well inside Cloudflare's 15-minute window.
 */
export const POST_CALL_QUEUE_MAX = 2;
/** Wait before the one retry. */
export const POST_CALL_RETRY_DELAY_MS = 2_000;
/**
 * Longest recording sent. The audio goes inline, and Google caps an inline request at 20 MB including base64. At
 * 8 kHz 16-bit PCM, 12 minutes is 11.5 MB, 15.4 MB as base64. A longer call keeps its live transcript.
 */
export const POST_CALL_MAX_AUDIO_MS = 12 * 60 * 1000;
/** Sent rate. The handset is telephone band (under 3.4 kHz), so 8 kHz loses nothing of the caller. */
const SEND_RATE_HZ = 8_000;
/** μ-law bytes per ranged read: 30 seconds. A multiple of 6, so each range's PCM is a whole number of base64 groups. */
const RANGE_BYTES = CAPTURE_RATE_HZ * 30;
/** Neighbours the low-pass reads on each side of a sample. */
const TAPS = 3;
/** Output limit. Flash-Lite's minimal thinking counts against it too; a 12-minute transcript is a few thousand tokens. */
const MAX_OUTPUT_TOKENS = 16_384;
/** Agent text from the live transcript passed as a speaker hint. It is Gemini's own output for this call. */
const AGENT_HINT_CAP_CHARS = 20_000;
/** Same cap as `keep()` and the live collector. */
const TRANSCRIPT_BYTE_CAP = 256 * 1024;

export interface PostCallInput {
  kitId: string;
  callId: string;
  language: AgentLanguage;
  /** The live transcript as stored, or null when nothing was said (then there is no pass). */
  live: TranscriptDocument | null;
}

type Outcome = { ok: true; document: TranscriptDocument; promptTokens?: number; outputTokens?: number } | { ok: false; reason: string; status?: number };

export interface PostCallDeps {
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  /** Runs between ranges so a long recording does not hold the object's event loop. */
  yieldTurn?: () => Promise<void>;
}

export function postCallTranscribeModel(env: unknown): string {
  const raw = typeof env === "object" && env !== null ? (env as { GEMINI_TRANSCRIBE_MODEL?: unknown }).GEMINI_TRANSCRIBE_MODEL : undefined;
  if (typeof raw === "string" && MODEL_ID.test(raw.trim())) return raw.trim();
  return POST_CALL_TRANSCRIBE_MODEL_DEFAULT;
}

/** Runs the pass for one saved call. Never throws. Resolves once `transcript.json` has been replaced or left alone. */
export async function improveCallTranscript(env: Env, input: PostCallInput, deps: PostCallDeps = {}): Promise<void> {
  const { kitId } = input;
  try {
    if (!input.live || input.live.turns.length === 0) return;
    const apiKey = geminiApiKey(await geminiCredentialEnv(env));
    if (apiKey === null) return postCallTranscriptEvent("kept_live", "no_api_key", { kitId });
    const bucket = captureBucket(env);
    if (!bucket) return postCallTranscriptEvent("kept_live", "no_bucket", { kitId });
    if (!(await stillSaved(env, input.callId))) return postCallTranscriptEvent("kept_live", "not_saved", { kitId });
    const key = transcriptKey(kitId, input.callId);
    // The write below is conditional on this exact object. A delete that purges the call's objects meanwhile changes
    // or removes it, so the write fails instead of leaving a transcript with no call.
    const liveObject = await bucket.head(key);
    if (!liveObject) return postCallTranscriptEvent("kept_live", "not_saved", { kitId });

    const yieldTurn = deps.yieldTurn ?? (() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    let audio: Awaited<ReturnType<typeof readAudioRequest>>;
    try {
      audio = await readAudioRequest(bucket, captureAudioKey(kitId, input.callId), yieldTurn, input.language, input.live);
    } catch {
      // R2 failed or threw while reading: a storage problem, not a bad recording.
      return postCallTranscriptEvent("kept_live", "storage_error", { kitId });
    }
    if (audio === "unreadable") return postCallTranscriptEvent("kept_live", "audio_unreadable", { kitId });
    if (audio === "too_long") return postCallTranscriptEvent("kept_live", "too_long", { kitId });
    // Only the Blob is kept from here on: the base64 pieces it was built from are no longer reachable.
    const { body, durationMs } = audio;
    const url = `${POST_CALL_GENERATE_BASE}${postCallTranscribeModel(env)}:generateContent`;
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    let attempts = 0;
    let outcome: Outcome = { ok: false, reason: "network_error" };
    while (attempts < 2) {
      attempts += 1;
      const result = await attempt(url, apiKey, body, durationMs, deps.timeoutMs ?? POST_CALL_TIMEOUT_MS);
      outcome = result.outcome;
      if (outcome.ok || !result.retry || attempts >= 2) break;
      await sleep(POST_CALL_RETRY_DELAY_MS);
    }
    if (!outcome.ok) return postCallTranscriptEvent("kept_live", outcome.reason, { kitId, status: outcome.status, attempts });
    // A pass that loses a whole side of the call is worse than the live transcript, however clean the rest reads.
    // Not retried: the pass runs at temperature 0 and would most likely drop the same speaker again.
    if (dropsSpeaker(input.live, outcome.document)) return postCallTranscriptEvent("kept_live", "speaker_missing", { kitId, attempts });

    if (!(await stillSaved(env, input.callId))) return postCallTranscriptEvent("kept_live", "deleted", { kitId, attempts });
    let written: R2Object | null;
    try {
      written = await bucket.put(key, serializeTranscript(outcome.document), {
        httpMetadata: { contentType: "application/json" },
        onlyIf: { etagMatches: liveObject.etag },
      });
    } catch {
      // An R2 put is all-or-nothing: a failed one leaves the live transcript in place.
      return postCallTranscriptEvent("kept_live", "store_failed", { kitId, attempts });
    }
    // null: the object is no longer the live transcript read above (deleted, or replaced). Nothing was written.
    if (written === null) return postCallTranscriptEvent("kept_live", "deleted", { kitId, attempts });
    postCallTranscriptEvent("replaced", "replaced", { kitId, attempts, promptTokens: outcome.promptTokens, outputTokens: outcome.outputTokens });
  } catch {
    postCallTranscriptEvent("kept_live", "other", { kitId });
  }
}

/**
 * True when the live transcript has a speaker the model's transcript lacks. Seen on a real 91-second call
 * (Dec 1 2026): the recording held both voices, but the pass returned the caller's answers as one turn and no agent
 * turn at all. The live transcript it replaced was not kept, so whether it had the agent's lines is not known.
 */
export function dropsSpeaker(live: TranscriptDocument, post: TranscriptDocument): boolean {
  const heard = new Set(post.turns.map((turn) => turn.speaker));
  return live.turns.some((turn) => turn.text.trim().length > 0 && !heard.has(turn.speaker));
}

function transcriptKey(kitId: string, callId: string): string {
  return captureAudioKey(kitId, callId).replace(/audio\.wav$/, TRANSCRIPT_OBJECT_NAME);
}

async function stillSaved(env: Env, callId: string): Promise<boolean> {
  const row = await env.CONFIG_DB.prepare("SELECT status FROM call_capture WHERE call_id = ?").bind(callId).first<{ status: string }>();
  return row?.status === "saved";
}

/** Linear value of each μ-law byte. */
const MULAW_TABLE = (() => {
  const table = new Int16Array(256);
  for (let i = 0; i < 256; i += 1) table[i] = mulawToLinear(i);
  return table;
})();

/**
 * The request body for this call, with the recording inline as base64 of an 8 kHz 16-bit PCM WAV. The pieces live only
 * inside this function, so once it returns the Blob is the one copy. A missing object or a header that is not the
 * stored μ-law WAV is unreadable; a storage error throws, for the caller to report as such.
 */
async function readAudioRequest(
  bucket: R2Bucket,
  key: string,
  yieldTurn: () => Promise<void>,
  language: AgentLanguage,
  live: TranscriptDocument,
): Promise<{ body: Blob; durationMs: number } | "unreadable" | "too_long"> {
  const audio = await readAudioBase64(bucket, key, yieldTurn);
  if (typeof audio === "string") return audio;
  return { body: requestBlob(audio.pieces, language, live), durationMs: audio.durationMs };
}

/**
 * The recording as base64 of an 8 kHz 16-bit PCM WAV, in pieces. Reads the stored μ-law WAV (mono, 16 kHz, format 7,
 * from `captureWavHeader`) in 30-second ranges. Anything else is unreadable. A recording too short for a header is
 * unreadable before any ranged read.
 */
async function readAudioBase64(
  bucket: R2Bucket,
  key: string,
  yieldTurn: () => Promise<void>,
): Promise<{ pieces: Uint8Array[]; durationMs: number } | "unreadable" | "too_long"> {
  const stat = await bucket.head(key);
  if (!stat || stat.size <= CAPTURE_WAV_HEADER_BYTES) return "unreadable";
  const head = await bucket.get(key, { range: { offset: 0, length: CAPTURE_WAV_HEADER_BYTES } });
  if (!head) return "unreadable";
  const header = new Uint8Array(await head.arrayBuffer());
  const total = mulawDataBytes(header, head.size);
  if (total === null) return "unreadable";
  const durationMs = Math.round((total / CAPTURE_RATE_HZ) * 1000);
  if (durationMs > POST_CALL_MAX_AUDIO_MS) return "too_long";

  const encoder = new Base64Pieces();
  const outSamples = Math.floor(total / 2);
  encoder.add(pcmWavHeader(outSamples));
  for (let start = 0; start < outSamples * 2; start += RANGE_BYTES) {
    const from = Math.max(0, start - TAPS);
    const to = Math.min(total, start + RANGE_BYTES + TAPS);
    const object = await bucket.get(key, { range: { offset: CAPTURE_WAV_HEADER_BYTES + from, length: to - from } });
    if (!object) return "unreadable";
    const mulaw = new Uint8Array(await object.arrayBuffer());
    if (mulaw.byteLength !== to - from) return "unreadable";
    const end = Math.min(start + RANGE_BYTES, outSamples * 2);
    encoder.add(decimate(mulaw, from, start, end, total));
    await yieldTurn();
  }
  return { pieces: encoder.finish(), durationMs };
}

/** μ-law data length of a stored WAV whose first 58 bytes are `header` and whose whole size is `size`, or null. */
function mulawDataBytes(header: Uint8Array, size: number): number | null {
  if (header.byteLength !== CAPTURE_WAV_HEADER_BYTES || size <= CAPTURE_WAV_HEADER_BYTES) return null;
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const ascii = (offset: number, text: string) => [...text].every((char, i) => header[offset + i] === char.charCodeAt(0));
  if (!ascii(0, "RIFF") || !ascii(8, "WAVE") || !ascii(12, "fmt ") || !ascii(50, "data")) return null;
  if (view.getUint16(20, true) !== 7 || view.getUint16(22, true) !== 1 || view.getUint32(24, true) !== CAPTURE_RATE_HZ) return null;
  const bytes = Math.min(view.getUint32(54, true), size - CAPTURE_WAV_HEADER_BYTES);
  return bytes > 1 ? bytes : null;
}

/**
 * 8 kHz samples for 16 kHz positions `start` (even) up to `end`, as little-endian 16-bit bytes. `mulaw` holds positions
 * `from` onward. A 7-tap half-band low-pass ([-1, 0, 9, 16, 9, 0, -1] / 32) before keeping every other sample, so the
 * agent's audio above 4 kHz does not fold back into the speech band. Positions outside the recording read as 0.
 */
function decimate(mulaw: Uint8Array, from: number, start: number, end: number, total: number): Uint8Array {
  const count = Math.max(0, Math.ceil((end - start) / 2));
  const out = new Uint8Array(count * 2);
  const at = (i: number) => (i < 0 || i >= total ? 0 : (MULAW_TABLE[mulaw[i - from] ?? 0xff] ?? 0));
  for (let n = 0; n < count; n += 1) {
    const i = start + n * 2;
    const value = Math.round((16 * at(i) + 9 * (at(i - 1) + at(i + 1)) - (at(i - 3) + at(i + 3))) / 32);
    const clamped = value < -32768 ? -32768 : value > 32767 ? 32767 : value;
    out[n * 2] = clamped & 0xff;
    out[n * 2 + 1] = (clamped >> 8) & 0xff;
  }
  return out;
}

/** 16 kHz μ-law to a whole 8 kHz 16-bit PCM WAV in one go. For tests and small inputs. */
export function pcmWav8k(mulaw: Uint8Array): Uint8Array {
  const samples = Math.floor(mulaw.length / 2);
  const header = pcmWavHeader(samples);
  const data = decimate(mulaw, 0, 0, samples * 2, mulaw.length);
  const out = new Uint8Array(header.byteLength + data.byteLength);
  out.set(header);
  out.set(data, header.byteLength);
  return out;
}

function pcmWavHeader(samples: number): Uint8Array {
  const out = new Uint8Array(44);
  const view = new DataView(out.buffer);
  const text = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i += 1) out[offset + i] = value.charCodeAt(i);
  };
  text(0, "RIFF");
  view.setUint32(4, 36 + samples * 2, true);
  text(8, "WAVE");
  text(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, SEND_RATE_HZ, true);
  view.setUint32(28, SEND_RATE_HZ * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, samples * 2, true);
  return out;
}

const B64 = new TextEncoder().encode("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/");

/** Standard base64, built a piece at a time as ASCII bytes. Up to two bytes are carried to the next piece. */
export class Base64Pieces {
  private readonly pieces: Uint8Array[] = [];
  private carry = new Uint8Array(0);

  add(bytes: Uint8Array): void {
    const input = this.carry.byteLength === 0 ? bytes : concat(this.carry, bytes);
    const whole = input.byteLength - (input.byteLength % 3);
    this.carry = input.slice(whole);
    if (whole > 0) this.pieces.push(encodeGroups(input, whole));
  }

  finish(): Uint8Array[] {
    const rest = this.carry;
    this.carry = new Uint8Array(0);
    if (rest.byteLength === 1) this.pieces.push(new Uint8Array([B64[rest[0]! >> 2]!, B64[(rest[0]! & 3) << 4]!, 61, 61]));
    if (rest.byteLength === 2) {
      const [a, b] = [rest[0]!, rest[1]!];
      this.pieces.push(new Uint8Array([B64[a >> 2]!, B64[((a & 3) << 4) | (b >> 4)]!, B64[(b & 15) << 2]!, 61]));
    }
    return this.pieces;
  }
}

function encodeGroups(input: Uint8Array, length: number): Uint8Array {
  const out = new Uint8Array((length / 3) * 4);
  for (let i = 0, o = 0; i < length; i += 3, o += 4) {
    const n = (input[i]! << 16) | (input[i + 1]! << 8) | input[i + 2]!;
    out[o] = B64[n >> 18]!;
    out[o + 1] = B64[(n >> 12) & 63]!;
    out[o + 2] = B64[(n >> 6) & 63]!;
    out[o + 3] = B64[n & 63]!;
  }
  return out;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a);
  out.set(b, a.byteLength);
  return out;
}

/** The instruction for this call. Holds the language and fixed text only; the agent hint goes in its own part. */
export function transcribeInstruction(language: AgentLanguage): string {
  const common = [
    "This is a recording of one phone call between a caller and an AI voice agent, mixed into one channel.",
    "Transcribe every word both speakers say, verbatim, in the order spoken. Do not summarize, translate, correct or add anything.",
    'Label each turn "caller" (the person on the phone) or "agent" (the AI voice). The agent\'s words may be listed after the audio as a guide to which voice is the agent; they do not replace the agent\'s turns. Transcribe both speakers as actually heard.',
    'Give start: where the turn starts in the recording, as MM:SS from the beginning (for example "00:07", or "01:05" for one minute and five seconds).',
    "Leave out silence, noise and hold music. If nobody speaks, return no turns.",
  ];
  if (language === AGENT_LANGUAGE_AUTO) {
    return [
      ...common,
      "Write each turn in the language that speaker actually used, in that language's usual script. Judge the language from the whole call, not from one short or quiet answer.",
    ].join("\n");
  }
  const name = AGENT_LANGUAGES[language] ?? "English";
  return [
    ...common,
    `Both speakers speak ${name} (${language}). Write every turn in ${name}, in its usual script, even when a short or quiet answer sounds like another language. A single word such as a number, "yes" or "no" is a ${name} word.`,
  ].join("\n");
}

/** A JSON Schema for `responseJsonSchema`: standard keywords only. */
const RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    turns: {
      type: "array",
      items: {
        type: "object",
        properties: {
          speaker: { type: "string", enum: ["caller", "agent"] },
          start: { type: "string" },
          text: { type: "string" },
        },
        required: ["speaker", "start", "text"],
      },
    },
  },
  required: ["turns"],
} as const;

/** The last part of every request. A real call came back with the caller's turns only, as if the hint were the agent's. */
export const TRANSCRIBE_TASK =
  'Transcribe the whole call. Any list above is not a transcript: write every agent turn you hear as its own "agent" turn, as well as every caller turn.';

/** Stands in for the audio while the rest of the request is serialized. base64 never contains it. */
const AUDIO_MARK = "@@post-call-audio@@";

/**
 * The request, with `audio` (base64 pieces) where the inline data goes. Everything else is serialized once and is
 * small; the audio is joined into the Blob without ever being one string.
 */
export function generateRequest(audio: string, language: AgentLanguage, live: TranscriptDocument): Record<string, unknown> {
  let hint = "";
  for (const turn of live.turns) {
    if (turn.speaker !== "agent") continue;
    const line = `- ${turn.text}\n`;
    if (hint.length + line.length > AGENT_HINT_CAP_CHARS) break;
    hint += line;
  }
  return {
    systemInstruction: { parts: [{ text: transcribeInstruction(language) }] },
    contents: [
      {
        role: "user",
        parts: [
          { inlineData: { mimeType: "audio/wav", data: audio } },
          ...(hint.length > 0 ? [{ text: `What the agent said, as generated (a guide to its voice):\n${hint}` }] : []),
          // The task comes last, so the agent's listed words never read as that side already being written out.
          { text: TRANSCRIBE_TASK },
        ],
      },
    ],
    // No thinkingConfig: Flash-Lite already defaults to minimal thinking (docs/GEMINI-LIVE.md), and a field the
    // model refused would fail every pass.
    generationConfig: {
      responseMimeType: "application/json",
      responseJsonSchema: RESPONSE_SCHEMA,
      temperature: 0,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
    },
  };
}

function requestBlob(pieces: Uint8Array[], language: AgentLanguage, live: TranscriptDocument): Blob {
  const json = JSON.stringify(generateRequest(AUDIO_MARK, language, live));
  const at = json.indexOf(AUDIO_MARK);
  return new Blob([json.slice(0, at), ...pieces, json.slice(at + AUDIO_MARK.length)], { type: "application/json" });
}

async function attempt(
  url: string,
  apiKey: string,
  body: Blob,
  durationMs: number,
  timeoutMs: number,
): Promise<{ outcome: Outcome; retry: boolean }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST",
        // The key only ever goes in this header, to this one host. Never in the URL, never across a redirect.
        headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
        body,
        redirect: "manual",
        signal: controller.signal,
      });
    } catch {
      return { outcome: { ok: false, reason: controller.signal.aborted ? "timeout" : "network_error" }, retry: true };
    }
    if (!response.ok) {
      const status = response.status;
      await response.body?.cancel().catch(() => undefined);
      const reason = status === 401 || status === 403 ? "auth_failed" : "http_error";
      return { outcome: { ok: false, reason, status }, retry: status === 429 || status >= 500 };
    }
    // Reading the body and parsing it fail differently: a broken or slow body is transport and is retried, a body
    // that is not JSON is the model's answer and is not.
    let text: string;
    try {
      text = await response.text();
    } catch {
      return { outcome: { ok: false, reason: controller.signal.aborted ? "timeout" : "network_error" }, retry: true };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { outcome: { ok: false, reason: "invalid_response" }, retry: false };
    }
    return { outcome: readResponse(parsed, durationMs), retry: false };
  } finally {
    clearTimeout(timer);
  }
}

/** The model's reply as a version-1 `post_call` transcript, or why it cannot be used. */
export function readResponse(response: unknown, durationMs: number): Outcome {
  if (!isRecord(response)) return { ok: false, reason: "invalid_response" };
  if (isRecord(response.promptFeedback) && typeof response.promptFeedback.blockReason === "string") return { ok: false, reason: "blocked" };
  const candidate = Array.isArray(response.candidates) ? response.candidates[0] : undefined;
  if (!isRecord(candidate)) return { ok: false, reason: "blocked" };
  if (candidate.finishReason !== "STOP") return { ok: false, reason: candidate.finishReason === "MAX_TOKENS" ? "incomplete" : "blocked" };
  const parts = isRecord(candidate.content) && Array.isArray(candidate.content.parts) ? candidate.content.parts : [];
  const text = parts
    .filter((part): part is Record<string, unknown> => isRecord(part) && part.thought !== true && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("");
  let reply: unknown;
  try {
    reply = JSON.parse(text);
  } catch {
    return { ok: false, reason: "invalid_response" };
  }
  if (!isRecord(reply) || !Array.isArray(reply.turns)) return { ok: false, reason: "invalid_response" };
  const said: { speaker: "caller" | "agent"; words: string; estimateMs: number | null }[] = [];
  for (const raw of reply.turns) {
    if (!isRecord(raw) || (raw.speaker !== "caller" && raw.speaker !== "agent") || typeof raw.text !== "string") {
      return { ok: false, reason: "invalid_response" };
    }
    const words = raw.text.replace(/\s+/g, " ").trim();
    if (words.length === 0) continue;
    said.push({ speaker: raw.speaker, words, estimateMs: estimatedStartMs(raw) });
  }
  const starts = placeStarts(
    said.map((turn) => turn.estimateMs),
    durationMs,
  );
  const turns: TranscriptTurn[] = [];
  said.forEach((turn, i) => {
    const previous = turns[turns.length - 1];
    // A merged turn keeps where it started.
    if (previous && previous.speaker === turn.speaker) previous.text = `${previous.text} ${turn.words}`;
    else turns.push({ speaker: turn.speaker, text: turn.words, startMs: starts[i] ?? 0 });
  });
  if (turns.length === 0) return { ok: false, reason: "empty" };
  const document = capped(turns);
  if (!document) return { ok: false, reason: "too_large" };
  const usage = isRecord(response.usageMetadata) ? response.usageMetadata : {};
  return { ok: true, document, promptTokens: wholeNumber(usage.promptTokenCount), outputTokens: wholeNumber(usage.candidatesTokenCount) };
}

/**
 * The model's estimate of where a turn starts, in ms, or null. Asked for as `start: "MM:SS"`, the form the model uses
 * for audio timestamps; "H:MM:SS" and a decimal part are read too, and a bare `startSeconds` number is still accepted.
 * Asked for seconds as a number, the model wrote one minute as 100, which pinned every later turn to the call's end.
 */
export function estimatedStartMs(raw: Record<string, unknown>): number | null {
  if (typeof raw.start === "string") {
    const match = /^\s*(?:(\d+):)?(\d+):(\d{1,2}(?:[.,]\d+)?)\s*$/.exec(raw.start);
    if (!match) return null;
    const seconds = Number((match[3] ?? "").replace(",", "."));
    if (seconds >= 60) return null;
    return Math.round(((Number(match[1] ?? 0) * 60 + Number(match[2])) * 60 + seconds) * 1000);
  }
  if (typeof raw.startSeconds === "number" && Number.isFinite(raw.startSeconds) && raw.startSeconds >= 0) {
    return Math.round(raw.startSeconds * 1000);
  }
  return null;
}

/**
 * A start for each turn: in order and inside the recording. An estimate that is missing, earlier than the turn before
 * it, or past the end is not used; such turns are spread evenly between the starts on either side (the end of the
 * recording if none follows), so one bad estimate does not pin every turn after it to one moment.
 */
export function placeStarts(estimates: (number | null)[], durationMs: number): number[] {
  const usable: (number | null)[] = [];
  let last = 0;
  for (const estimate of estimates) {
    if (estimate !== null && estimate >= last && estimate <= durationMs) {
      usable.push(estimate);
      last = estimate;
    } else {
      usable.push(null);
    }
  }
  const out: number[] = [];
  let placed = 0;
  let i = 0;
  while (i < usable.length) {
    const known = usable[i] ?? null;
    if (known !== null) {
      out.push(known);
      placed = known;
      i += 1;
      continue;
    }
    let j = i;
    while (j < usable.length && (usable[j] ?? null) === null) j += 1;
    const to = j < usable.length ? (usable[j] ?? durationMs) : Math.max(placed, durationMs);
    const gaps = j - i + 1;
    for (let k = 1; k <= j - i; k += 1) out.push(Math.round(placed + ((to - placed) * k) / gaps));
    i = j;
  }
  return out;
}

/**
 * Whole turns up to the 256 KB cap, marked truncated if any were left out, or null when not even the first fits. Each
 * turn is measured once; the document's frame and the commas are added up rather than serialized again.
 */
function capped(turns: TranscriptTurn[]): TranscriptDocument | null {
  const frame = byteLength(serializeTranscript({ v: 1, source: "post_call", turns: [], truncated: true }));
  let bytes = frame;
  const kept: TranscriptTurn[] = [];
  for (const turn of turns) {
    const next = bytes + (kept.length > 0 ? 1 : 0) + byteLength(JSON.stringify(turn));
    if (next > TRANSCRIPT_BYTE_CAP) break;
    bytes = next;
    kept.push(turn);
  }
  if (kept.length === 0) return null;
  return kept.length === turns.length ? { v: 1, source: "post_call", turns: kept } : { v: 1, source: "post_call", turns: kept, truncated: true };
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function wholeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
