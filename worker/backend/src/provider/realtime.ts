import { AGENT_LANGUAGE_AUTO, DEFAULT_AGENT_LANGUAGE, type AgentLanguage } from "../../../shared/contracts/flow";
import {
  GREETING_INSTRUCTION,
  base64ToBytes,
  bytesToBase64,
  standingInstructions,
  type ProviderFrameClass,
  type ProviderOpenResult,
  type UsageCounts,
} from "./gemini-live";

/**
 * The OpenAI Realtime protocol, as spoken by ChatGPT (OpenAI) and by xAI's Grok voice agent. What was read, and when,
 * is in docs/REALTIME-VOICES.md. Neither has carried a real phone call yet: the test suite talks only to fakes.
 *
 * Both are a WebSocket at a fixed address, with the model in the query string and the owner's API key in the
 * `Authorization` header of the upgrade, never in the URL. The session is configured with one `session.update`; the
 * provider answers `session.updated`, which is taken as the handshake (Gemini's `setupComplete`).
 *
 * Audio: the kit sends 16 kHz PCM16 and plays 24 kHz PCM16, as for Gemini. xAI takes 16 kHz input as it is. OpenAI
 * takes PCM only at 24 kHz, so caller audio is resampled to 24 kHz before it is sent. Both answer at 24 kHz.
 */

export type RealtimeVendor = "openai" | "xai";

/** The models each vendor may be asked for. The first is the default; a Worker var can pick another on the list. */
export const REALTIME_MODEL_ALLOWLIST: Record<RealtimeVendor, readonly string[]> = {
  openai: ["gpt-realtime-2.1", "gpt-realtime-2", "gpt-realtime"],
  xai: ["grok-voice-latest", "grok-voice-3.0"],
};

/** The Worker var that names the model, when the owner wants one other than the default. */
const MODEL_VAR: Record<RealtimeVendor, string> = { openai: "OPENAI_REALTIME_MODEL", xai: "XAI_VOICE_MODEL" };

/** The `https` form of each endpoint, which a Worker upgrades from. */
export const REALTIME_HTTPS: Record<RealtimeVendor, string> = {
  openai: "https://api.openai.com/v1/realtime",
  xai: "https://api.x.ai/v1/realtime",
};

/** The model for this vendor: the Worker var when it names an allowlisted model, else the default. */
export function realtimeModel(vendor: RealtimeVendor, env: unknown): string {
  const allow = REALTIME_MODEL_ALLOWLIST[vendor];
  const raw = typeof env === "object" && env !== null ? (env as Record<string, unknown>)[MODEL_VAR[vendor]] : undefined;
  const wanted = typeof raw === "string" ? raw.trim() : "";
  return allow.includes(wanted) ? wanted : (allow[0] as string);
}

/**
 * Turn detection, chosen to match Gemini's (gemini-live.ts `ACTIVITY_DETECTION`): a caller needs to speak clearly to
 * start a turn (a threshold above the 0.5 default, against a TV across the room), a little padding so a short "yes"
 * is not clipped, and a full second of quiet before the turn ends, which the kit's room filter relies on.
 */
export const REALTIME_TURN_DETECTION = {
  type: "server_vad",
  threshold: 0.6,
  prefix_padding_ms: 200,
  silence_duration_ms: 1000,
} as const;

/** OpenAI's voice when the step names none. Marin is one of the two OpenAI recommends. xAI keeps its own default (Eve). */
export const OPENAI_VOICE = "marin";
const OPENAI_TRANSCRIBE_MODEL = "gpt-4o-mini-transcribe";
const XAI_TRANSCRIBE_MODEL = "grok-transcribe";

/**
 * Opens the vendor's endpoint with the key in the `Authorization` header. The only query parameter is the model,
 * which is from the allowlist; the URL never carries a credential.
 */
export async function openRealtimeSocket(
  vendor: RealtimeVendor,
  apiKey: string | null | undefined,
  model: string,
  signal?: AbortSignal,
): Promise<ProviderOpenResult> {
  if (typeof apiKey !== "string" || apiKey.trim().length === 0) return { ok: false, error: "not_configured" };
  if (!REALTIME_MODEL_ALLOWLIST[vendor].includes(model)) return { ok: false, error: "provider_unavailable" };
  const url = new URL(REALTIME_HTTPS[vendor]);
  url.searchParams.set("model", model);
  let response: Response;
  try {
    response = await fetch(url.toString(), {
      headers: { Upgrade: "websocket", Authorization: `Bearer ${apiKey.trim()}` },
      // Never follow a redirect with a credential attached.
      redirect: "manual",
      signal,
    });
  } catch {
    return { ok: false, error: "provider_unavailable" };
  }
  const socket = response.webSocket;
  if (!socket) {
    // A refusal instead of an upgrade: let go of its body so the connection is freed.
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 401 || response.status === 403) return { ok: false, error: "provider_auth_failed" };
    return { ok: false, error: "provider_unavailable" };
  }
  try {
    socket.binaryType = "arraybuffer";
  } catch {
    // Not settable here. The decoder handles whatever arrives.
  }
  socket.accept();
  return { ok: true, socket };
}

export interface RealtimeSetupOptions {
  transcribe?: boolean;
  language?: AgentLanguage;
  /** One of the vendor's voices (shared/contracts/ai-voices.ts). Absent or null: the vendor default used here. */
  voice?: string | null;
}

/**
 * The one `session.update` for a call. The owner's prompt is followed by the same standing lines Gemini gets
 * (language, then background audio). Transcription of the caller is asked for only when `transcribe` is true (a
 * recorded call, or the dashboard's test call); the agent's own words come with its audio either way.
 */
export function buildRealtimeSessionUpdate(vendor: RealtimeVendor, prompt: string, options: RealtimeSetupOptions = {}): Record<string, unknown> {
  const language = options.language ?? DEFAULT_AGENT_LANGUAGE;
  const instructions = `${prompt}\n\n${standingInstructions(language)}`;
  const locked = language !== AGENT_LANGUAGE_AUTO;
  if (vendor === "openai") {
    const input: Record<string, unknown> = { format: { type: "audio/pcm", rate: 24000 }, turn_detection: REALTIME_TURN_DETECTION };
    if (options.transcribe === true) {
      // OpenAI takes an ISO-639-1 code here ("en"), not the step's BCP-47 one ("en-US").
      input.transcription = { model: OPENAI_TRANSCRIBE_MODEL, ...(locked ? { language: language.split("-")[0] } : {}) };
    }
    return {
      type: "session.update",
      session: {
        type: "realtime",
        output_modalities: ["audio"],
        instructions,
        audio: { input, output: { format: { type: "audio/pcm", rate: 24000 }, voice: options.voice ?? OPENAI_VOICE } },
      },
    };
  }
  const input: Record<string, unknown> = { format: { type: "audio/pcm", rate: 16000 } };
  if (options.transcribe === true) {
    input.transcription = { model: XAI_TRANSCRIBE_MODEL, ...(locked ? { language_hint: language } : {}) };
  }
  return {
    type: "session.update",
    session: {
      ...(options.voice ? { voice: options.voice } : {}),
      instructions,
      turn_detection: REALTIME_TURN_DETECTION,
      audio: { input, output: { format: { type: "audio/pcm", rate: 24000 } } },
    },
  };
}

/** The first turn, so the agent speaks first: the same instruction Gemini gets, then a request for a reply. */
export function buildRealtimeGreeting(): Record<string, unknown>[] {
  return [
    {
      type: "conversation.item.create",
      item: { type: "message", role: "user", content: [{ type: "input_text", text: GREETING_INSTRUCTION }] },
    },
    { type: "response.create" },
  ];
}

/**
 * Resamples 16 kHz PCM16 to 24 kHz by linear interpolation, carrying the last sample and the phase from one chunk to
 * the next so that frame edges do not click. Three output samples for every two input samples.
 */
export function createUpsampler16kTo24k(): (input: Uint8Array) => Uint8Array {
  let previous: number | null = null;
  // Position of the next output sample, in thirds of an input sample, from the first sample of the working run.
  let position = 0;
  return (input: Uint8Array): Uint8Array => {
    const count = Math.floor(input.byteLength / 2);
    const view = new DataView(input.buffer, input.byteOffset, count * 2);
    const run: number[] = previous === null ? [] : [previous];
    for (let index = 0; index < count; index += 1) run.push(view.getInt16(index * 2, true));
    if (run.length < 2) {
      if (run.length === 1) previous = run[0] as number;
      return new Uint8Array(0);
    }
    const out: number[] = [];
    while (Math.floor(position / 3) + 1 < run.length) {
      const at = Math.floor(position / 3);
      const fraction = (position % 3) / 3;
      const a = run[at] as number;
      const b = run[at + 1] as number;
      out.push(Math.round(a + (b - a) * fraction));
      position += 2;
    }
    position -= (run.length - 1) * 3;
    previous = run[run.length - 1] as number;
    const bytes = new Uint8Array(out.length * 2);
    const writer = new DataView(bytes.buffer);
    out.forEach((sample, index) => writer.setInt16(index * 2, Math.max(-32768, Math.min(32767, sample)), true));
    return bytes;
  };
}

/** What one provider frame means for the call. */
export interface RealtimeFrame {
  frame: ProviderFrameClass;
  pcm: Uint8Array[];
  words: { caller: string | null; agent: string | null; agentTurnEnded: boolean };
  usage: UsageCounts | null;
}

/** Server events that carry nothing this Worker acts on beyond what `readFrame` already takes from them. */
const QUIET_EVENTS = new Set([
  "session.created",
  "conversation.created",
  "conversation.item.created",
  "conversation.item.added",
  "conversation.item.done",
  "conversation.item.truncated",
  "conversation.item.deleted",
  "conversation.item.input_audio_transcription.delta",
  "conversation.item.input_audio_transcription.updated",
  "conversation.item.input_audio_transcription.completed",
  "conversation.item.input_audio_transcription.failed",
  "conversation.item.input_audio_transcription.segment",
  "input_audio_buffer.speech_stopped",
  "input_audio_buffer.committed",
  "input_audio_buffer.cleared",
  "input_audio_buffer.timeout_triggered",
  "output_audio_buffer.started",
  "output_audio_buffer.stopped",
  "output_audio_buffer.cleared",
  "response.created",
  "response.done",
  "response.output_item.added",
  "response.output_item.done",
  "response.content_part.added",
  "response.content_part.done",
  "response.output_audio.done",
  "response.audio.done",
  "response.output_audio_transcript.delta",
  "response.output_audio_transcript.done",
  "response.audio_transcript.delta",
  "response.audio_transcript.done",
  "response.output_text.delta",
  "response.output_text.done",
  "rate_limits.updated",
]);

const AUDIO_END = new Set(["response.output_audio.done", "response.audio.done", "output_audio_buffer.cleared"]);
const AUDIO_DELTA = new Set(["response.output_audio.delta", "response.audio.delta"]);
const AGENT_WORDS = new Set(["response.output_audio_transcript.delta", "response.audio_transcript.delta"]);
const AUTH_CODES = new Set(["invalid_api_key", "invalid_authentication", "unauthorized", "authentication_error"]);
const SEEN_ITEMS_MAX = 64;
const HARMLESS_ERROR_CODES = new Set([
  "response_cancel_not_active",
  "conversation_already_has_active_response",
  "input_audio_buffer_commit_empty",
  "item_truncate_invalid_item_id",
]);

/** What follows the first `count` words of `text`, with its leading space; "" when there is nothing more. */
function afterWords(text: string, count: number): string {
  const words = /\S+/g;
  let end = 0;
  for (let index = 0; index < count; index += 1) {
    const match = words.exec(text);
    if (!match) return "";
    end = match.index + match[0].length;
  }
  return text.slice(end);
}

/**
 * One call's reader of provider frames. It is stateful for two reasons: an `error` before `session.updated` means the
 * setup was refused and the call ends, while one after it is logged and the call goes on (OpenAI also sends `error`
 * for a cancel that came too late, which must not hang up); and the caller's transcript may arrive as deltas, as
 * cumulative updates (xAI), or as one final text, so each item's text seen so far is kept to add only what is new.
 */
export function createRealtimeReader(): (message: unknown) => RealtimeFrame {
  let ready = false;
  /** A byte left over from an odd-sized audio chunk, waiting for the next chunk of the same reply. */
  let carry: number | null = null;
  const callerSeen = new Map<string, string>();
  const newCallerText = (itemId: unknown, text: string, cumulative: boolean, final: boolean): string | null => {
    // With no item id, nothing can be matched up: deltas pass through, and cumulative text is taken once, when final.
    if (typeof itemId !== "string" || itemId === "") {
      if (!cumulative) return text.length > 0 ? text : null;
      return final && text.length > 0 ? text : null;
    }
    const before = callerSeen.get(itemId) ?? "";
    let added: string;
    if (!cumulative) added = text;
    else if (text.startsWith(before)) added = text.slice(before.length);
    // A revised cumulative text (say "hello world" then "Hello, world. How are you"): what was passed on cannot be
    // taken back, so keep following the new text and pass on only the words past as many words as were seen.
    // Text with no spaces (Japanese, Chinese) is followed by characters instead of words.
    else if (!/\s/.test(text.trim())) added = text.length > before.length ? text.slice(before.length) : "";
    else added = afterWords(text, before.trim().split(/\s+/).filter(Boolean).length);
    // Never step back to a shorter text, so a revision that shrinks and then grows again does not repeat words.
    callerSeen.set(itemId, cumulative ? (text.length >= before.length || text.startsWith(before) ? text : before) : before + text);
    if (callerSeen.size > SEEN_ITEMS_MAX) callerSeen.delete(callerSeen.keys().next().value ?? "");
    return added.length > 0 ? added : null;
  };
  return (message: unknown): RealtimeFrame => {
    const none = { caller: null, agent: null, agentTurnEnded: false };
    const result = (frame: ProviderFrameClass, extra: Partial<RealtimeFrame> = {}): RealtimeFrame => ({
      frame,
      pcm: [],
      words: none,
      usage: null,
      ...extra,
    });
    if (!isRecord(message) || typeof message.type !== "string") return result({ kind: "unsupported_frame" });
    const type = message.type;
    if (type === "error") {
      const error = isRecord(message.error) ? message.error : {};
      if (AUTH_CODES.has(String(error.code)) || error.type === "authentication_error") {
        return result({ kind: "auth_failed", publicError: "provider_auth_failed" });
      }
      // After setup, only the known harmless races (a cancel or a response.create that came at the wrong moment) are
      // logged and let go. Anything else, such as no quota, a rate limit or a server error, ends the call.
      if (ready && HARMLESS_ERROR_CODES.has(String(error.code))) return result({ kind: "unsupported_frame" });
      return result({ kind: "provider_error", publicError: "provider_unavailable" });
    }
    if (type === "session.updated") {
      ready = true;
      carry = null;
      return result({ kind: "handshake_observed" });
    }
    if (type === "input_audio_buffer.speech_started") {
      carry = null;
      return result({ kind: "barge_in_stop_playback" }, { words: { ...none, agentTurnEnded: true } });
    }
    if (AUDIO_END.has(type)) {
      // The reply's audio is over (or was cleared): a byte left over belongs to no later chunk.
      carry = null;
      return result({ kind: "noop" });
    }
    if (AUDIO_DELTA.has(type)) {
      if (typeof message.delta !== "string") return result({ kind: "unsupported_frame" });
      let bytes: Uint8Array;
      try {
        bytes = base64ToBytes(message.delta);
      } catch {
        return result({ kind: "unsupported_frame" });
      }
      // PCM16 samples are two bytes. A chunk that ends mid-sample keeps its last byte for the next chunk, so the rest
      // of the reply does not play shifted by one byte (static).
      if (carry !== null) {
        const joined = new Uint8Array(bytes.byteLength + 1);
        joined[0] = carry;
        joined.set(bytes, 1);
        bytes = joined;
        carry = null;
      }
      if (bytes.byteLength % 2 === 1) {
        carry = bytes[bytes.byteLength - 1]!;
        bytes = bytes.subarray(0, bytes.byteLength - 1);
      }
      if (bytes.byteLength === 0) return result({ kind: "noop" });
      return result({ kind: "output_audio", playback: "credit_not_playout" }, { pcm: [bytes] });
    }
    if (AGENT_WORDS.has(type)) {
      const agent = typeof message.delta === "string" && message.delta.length > 0 ? message.delta : null;
      return result({ kind: "noop" }, { words: { ...none, agent } });
    }
    if (type.startsWith("conversation.item.input_audio_transcription.")) {
      let caller: string | null = null;
      if (type.endsWith(".delta") && typeof message.delta === "string") caller = newCallerText(message.item_id, message.delta, false, false);
      else if ((type.endsWith(".updated") || type.endsWith(".completed")) && typeof message.transcript === "string") {
        caller = newCallerText(message.item_id, message.transcript, true, type.endsWith(".completed"));
      }
      return result({ kind: "noop" }, { words: { ...none, caller } });
    }
    if (type === "response.done") {
      carry = null;
      // A failed response (no quota, rate limit, a refused key) would otherwise leave the caller in silence.
      const response = isRecord(message.response) ? message.response : {};
      if (response.status === "failed") {
        const details = isRecord(response.status_details) ? response.status_details : {};
        const error = isRecord(details.error) ? details.error : {};
        if (AUTH_CODES.has(String(error.code)) || error.type === "authentication_error") {
          return result({ kind: "auth_failed", publicError: "provider_auth_failed" });
        }
        return result({ kind: "provider_error", publicError: "provider_unavailable" });
      }
      return result({ kind: "noop" }, { words: { ...none, agentTurnEnded: true }, usage: realtimeUsage(message) });
    }
    if (QUIET_EVENTS.has(type)) return result({ kind: "noop" });
    return result({ kind: "unsupported_frame" });
  };
}

/** Token counts from a `response.done`, mapped onto the names the session metrics line already prints. */
export function realtimeUsage(message: Record<string, unknown>): UsageCounts | null {
  const response = isRecord(message.response) ? message.response : null;
  const usage = response && isRecord(response.usage) ? response.usage : null;
  if (!usage) return null;
  const counts: UsageCounts = {};
  const take = (value: unknown, key: keyof UsageCounts) => {
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) counts[key] = value;
  };
  take(usage.input_tokens, "promptTokenCount");
  take(usage.output_tokens, "responseTokenCount");
  take(usage.total_tokens, "totalTokenCount");
  if (isRecord(usage.input_token_details)) take(usage.input_token_details.cached_tokens, "cachedContentTokenCount");
  return counts;
}

/** Caller audio for `input_audio_buffer.append`. */
export function realtimeAudioAppend(pcm: Uint8Array): Record<string, unknown> {
  return { type: "input_audio_buffer.append", audio: bytesToBase64(pcm) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
