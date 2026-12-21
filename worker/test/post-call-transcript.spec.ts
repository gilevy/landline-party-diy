import { env } from "cloudflare:workers";
import { HttpResponse, http } from "msw";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import migration1 from "../backend/migrations/0001_proposed_config.sql?raw";
import migration2 from "../backend/migrations/0002_agent_path.sql?raw";
import migration3 from "../backend/migrations/0003_review_fixes.sql?raw";
import migration4 from "../backend/migrations/0004_operator_binding.sql?raw";
import migration5 from "../backend/migrations/0005_operational_retention.sql?raw";
import migration6 from "../backend/migrations/0006_flow_publication.sql?raw";
import migration7 from "../backend/migrations/0007_r7_login_and_flow_storage.sql?raw";
import migration8 from "../backend/migrations/0008_group_settings.sql?raw";
import migration9 from "../backend/migrations/0009_capture_switch.sql?raw";
import migration11 from "../backend/migrations/0011_call_capture.sql?raw";
import { CAPTURE_RATE_HZ, CAPTURE_RETENTION_MS, captureWavHeader, startCapture } from "../backend/src/capture";
import { emptyLinkMemory, endCapture } from "../backend/src/do/device-link";
import {
  Base64Pieces,
  POST_CALL_GENERATE_BASE,
  POST_CALL_MAX_AUDIO_MS,
  POST_CALL_QUEUE_MAX,
  POST_CALL_TRANSCRIBE_MODEL_DEFAULT,
  dropsSpeaker,
  TRANSCRIBE_TASK,
  improveCallTranscript,
  pcmWav8k,
  postCallTranscribeModel,
  estimatedStartMs,
  placeStarts,
  readResponse,
  transcribeInstruction,
} from "../backend/src/post-call-transcript";
import { collectTranscription, createTranscriptCollector, type TranscriptDocument } from "../backend/src/transcript";
import type { AgentLanguage } from "../shared/contracts/flow";
import { network } from "./network";

const KIT = "kit_desk_handset";
const API_KEY = "local-test-api-key";
/** Synthetic words. None may appear in any log line. */
const LIVE_CALLER = "synthetic live-caller-words";
const LIVE_AGENT = "live-agent-words about opening hours";
const MODEL_CALLER = "model-caller-words fine thanks";
const MODEL_AGENT = "model-agent-words we open at nine";
const ALL_WORDS = [LIVE_CALLER, LIVE_AGENT, MODEL_CALLER, MODEL_AGENT, "live-caller-words", "model-caller-words", "model-agent-words"];

const bucket = (): R2Bucket => (env as unknown as { CALL_CAPTURE: R2Bucket }).CALL_CAPTURE;
let lines: string[] = [];

beforeAll(async () => {
  for (const sql of [migration1, migration2, migration3, migration4, migration5, migration6, migration7, migration8, migration9, migration11]) {
    await applySql(sql);
  }
});

beforeEach(async () => {
  await env.CONFIG_DB.prepare("UPDATE kit SET capture_opt_in = 1, capture_notice_confirmed_at = ? WHERE kit_id = ?").bind(Date.now(), KIT).run();
  lines = [];
  for (const method of ["log", "warn", "error", "info", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
  }
});

afterEach(async () => {
  // Nothing the call said, nothing the model said, no key and no call id, in any line.
  const callIds = (await env.CONFIG_DB.prepare("SELECT call_id FROM call_capture").all<{ call_id: string }>()).results.map((row) => row.call_id);
  for (const line of lines) {
    for (const words of ALL_WORDS) expect(line).not.toContain(words);
    expect(line).not.toContain(API_KEY);
    for (const callId of callIds) expect(line).not.toContain(callId);
  }
  vi.restoreAllMocks();
  await env.CONFIG_DB.prepare("DELETE FROM call_capture").run();
  const listed = await bucket().list({ prefix: "calls/" });
  if (listed.objects.length > 0) await bucket().delete(listed.objects.map((object) => object.key));
});

interface Captured {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
}

/** Answers the post-call request with `reply` (a function of the attempt number), recording each request. */
function google(reply: (attempt: number, request: Request) => Response | Promise<Response>): Captured[] {
  const seen: Captured[] = [];
  network.use(
    http.post(`${POST_CALL_GENERATE_BASE}*`, async ({ request }) => {
      seen.push({ url: request.url, headers: request.headers, body: (await request.clone().json()) as Record<string, unknown> });
      return reply(seen.length, request as unknown as Request);
    }),
  );
  return seen;
}

function modelReplyBody(turns: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    candidates: [{ content: { role: "model", parts: [{ text: JSON.stringify({ turns }) }] }, finishReason: "STOP", ...extra }],
    usageMetadata: { promptTokenCount: 1234, candidatesTokenCount: 56, totalTokenCount: 1290 },
  };
}

function modelReply(turns: unknown[], extra: Record<string, unknown> = {}): Response {
  return HttpResponse.json(modelReplyBody(turns, extra)) as unknown as Response;
}

const GOOD_TURNS = [
  { speaker: "agent", start: "00:00.4", text: `Hello, ${MODEL_AGENT}` },
  { speaker: "caller", start: "00:02.25", text: `  ${MODEL_CALLER}  ` },
  { speaker: "caller", start: "00:02.4", text: "and you?" },
  { speaker: "agent", start: "00:02.5", text: "Goodbye." },
];

/** A recorded call through the real recorder and `endCapture`, with a live transcript. Returns its call id and memory. */
async function recordedCall(language: AgentLanguage | undefined, options: { spoken?: boolean } = {}) {
  const startedAt = Date.now() - 60_000;
  const recorder = startCapture(env, KIT, startedAt)!;
  const samples = new Int16Array(CAPTURE_RATE_HZ * 3);
  for (let i = 0; i < samples.length; i += 1) samples[i] = Math.round(6000 * Math.sin(i / 9));
  recorder.addUplink(new Uint8Array(samples.buffer), startedAt);
  await recorder.isRecording();
  const collector = createTranscriptCollector(startedAt);
  if (options.spoken !== false) {
    collectTranscription(collector, { serverContent: { outputTranscription: { text: LIVE_AGENT }, turnComplete: true } }, startedAt + 300);
    collectTranscription(collector, { serverContent: { inputTranscription: { text: LIVE_CALLER } } }, startedAt + 2_400);
  }
  const memory = Object.assign(emptyLinkMemory(), {
    capture: recorder,
    transcript: language === undefined ? { recorder, collector } : { recorder, collector, language },
  });
  const waited: Promise<unknown>[] = [];
  endCapture({ env, memory, waitUntil: (promise: Promise<unknown>) => waited.push(promise) } as unknown as Parameters<typeof endCapture>[0]);
  await memory.captureDone;
  await memory.postCallDone;
  return { callId: recorder.callId, memory, waited };
}

async function storedTranscript(callId: string): Promise<TranscriptDocument | null> {
  const object = await bucket().get(`calls/${KIT}/${callId}/transcript.json`);
  return object ? (JSON.parse(await object.text()) as TranscriptDocument) : null;
}

function liveDocument(): TranscriptDocument {
  return {
    v: 1,
    turns: [
      { speaker: "agent", text: LIVE_AGENT, startMs: 300 },
      { speaker: "caller", text: LIVE_CALLER, startMs: 2_400 },
    ],
  };
}

function passLines(): Record<string, unknown>[] {
  return lines.filter((line) => line.includes('"post_call_transcript"')).map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("post-call transcript: the whole recording once more, in the step's language", () => {
  it("replaces the live transcript with the model's turns, in the stored v1 shape", async () => {
    const seen = google(() => modelReply(GOOD_TURNS));
    const { callId, waited } = await recordedCall("en-US");
    expect(seen).toHaveLength(1);
    expect(waited).toHaveLength(1);
    expect(await storedTranscript(callId)).toEqual({
      v: 1,
      source: "post_call",
      turns: [
        { speaker: "agent", text: `Hello, ${MODEL_AGENT}`, startMs: 400 },
        // Two caller turns in a row are one turn, whitespace collapsed.
        { speaker: "caller", text: `${MODEL_CALLER} and you?`, startMs: 2_250 },
        // A start the model put earlier than the turn before it is held in order.
        { speaker: "agent", text: "Goodbye.", startMs: 2_500 },
      ],
    });
    expect(passLines()).toEqual([{ event: "post_call_transcript", outcome: "replaced", reason: "replaced", kitId: KIT, attempts: 1, promptTokens: 1234, outputTokens: 56 }]);
  });

  it("sends one generateContent request: key in a header only, inline 8 kHz PCM WAV, JSON schema, forced language", async () => {
    const seen = google(() => modelReply(GOOD_TURNS));
    const { callId } = await recordedCall("en-US");
    const storedBytes = (await bucket().head(`calls/${KIT}/${callId}/audio.wav`))!.size;
    const [request] = seen;
    const url = new URL(request!.url);
    expect(url.origin + url.pathname).toBe(`${POST_CALL_GENERATE_BASE}${POST_CALL_TRANSCRIBE_MODEL_DEFAULT}:generateContent`);
    expect(url.search).toBe("");
    expect(request!.headers.get("x-goog-api-key")).toBe(API_KEY);
    const body = request!.body as {
      systemInstruction: { parts: { text: string }[] };
      contents: { role: string; parts: { inlineData?: { mimeType: string; data: string }; text?: string }[] }[];
      generationConfig: Record<string, unknown>;
    };
    expect(body.systemInstruction.parts[0]!.text).toContain("Both speakers speak English (en-US)");
    const [content] = body.contents;
    expect(content!.role).toBe("user");
    const audio = content!.parts[0]!.inlineData!;
    expect(audio.mimeType).toBe("audio/wav");
    const wav = Uint8Array.from(atob(audio.data), (char) => char.charCodeAt(0));
    const view = new DataView(wav.buffer);
    expect(String.fromCharCode(...wav.subarray(0, 4))).toBe("RIFF");
    expect(view.getUint16(20, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(8_000);
    expect(view.getUint16(34, true)).toBe(16);
    // Each pair of 16 kHz μ-law bytes becomes one 8 kHz 16-bit sample: the same length of audio.
    expect(view.getUint32(40, true)).toBe(Math.floor((storedBytes - 58) / 2) * 2);
    // The agent's live words are the speaker guide. The caller's live words are not sent.
    expect(content!.parts[1]!.text).toContain(LIVE_AGENT);
    // The task is always the last part, after the agent's words, so the hint never reads as the agent's side.
    expect(content!.parts).toHaveLength(3);
    expect(content!.parts[2]!.text).toBe(TRANSCRIBE_TASK);
    expect(body.systemInstruction.parts[0]!.text).toContain("they do not replace the agent's turns");
    expect(JSON.stringify(body)).not.toContain(LIVE_CALLER);
    expect(body.generationConfig).toMatchObject({ responseMimeType: "application/json", temperature: 0 });
    expect(body.generationConfig.responseJsonSchema).toMatchObject({ required: ["turns"] });
    // Standard JSON Schema only: `propertyOrdering` belongs to `responseSchema`. No thinkingConfig is sent.
    expect(JSON.stringify(body.generationConfig)).not.toContain("propertyOrdering");
    expect(body.generationConfig).not.toHaveProperty("thinkingConfig");
  });

  it("reads a long recording in ranges, yielding between them, and sends exactly the whole conversion", async () => {
    const seen = google(() => modelReply(GOOD_TURNS));
    const { callId, data } = await storeSavedCall(CAPTURE_RATE_HZ * 65 + 1);
    let yields = 0;
    await improveCallTranscript(env, { kitId: KIT, callId, language: "en-US", live: liveDocument() }, { yieldTurn: async () => void (yields += 1) });
    // 65 s in 30 s ranges: three reads, a yield after each.
    expect(yields).toBe(3);
    const sent = (seen[0]!.body.contents as { parts: { inlineData?: { data: string } }[] }[])[0]!.parts[0]!.inlineData!.data;
    const whole = pcmWav8k(data);
    let binary = "";
    for (let i = 0; i < whole.length; i += 0x8000) binary += String.fromCharCode(...whole.subarray(i, i + 0x8000));
    expect(sent).toBe(btoa(binary));
  });

  it("builds the same base64 as btoa, whatever the piece sizes", () => {
    const bytes = Uint8Array.from({ length: 1_001 }, (_, i) => (i * 131) & 0xff);
    for (const split of [[1_001], [44, 957], [1, 1, 1, 998], [2, 5, 994]]) {
      const encoder = new Base64Pieces();
      let at = 0;
      for (const size of split) {
        encoder.add(bytes.subarray(at, at + size));
        at += size;
      }
      const text = encoder.finish().map((piece) => new TextDecoder().decode(piece)).join("");
      expect(text).toBe(btoa(String.fromCharCode(...bytes)));
    }
  });

  it("names the step's language for a locked step, and forces none for Detect language", async () => {
    const french = google(() => modelReply(GOOD_TURNS));
    await recordedCall("fr-FR");
    const frText = (french[0]!.body.systemInstruction as { parts: { text: string }[] }).parts[0]!.text;
    expect(frText).toContain("Both speakers speak French (fr-FR)");
    expect(frText).toContain("Write every turn in French");

    network.resetHandlers();
    const auto = google(() => modelReply(GOOD_TURNS));
    const { callId } = await recordedCall("auto");
    // Detect language still runs the pass, so it gets the whole-call transcript too, but forces no language.
    expect(auto).toHaveLength(1);
    const autoText = (auto[0]!.body.systemInstruction as { parts: { text: string }[] }).parts[0]!.text;
    expect(autoText).toBe(transcribeInstruction("auto"));
    expect(autoText).toContain("in the language that speaker actually used");
    expect(autoText).not.toMatch(/Both speakers speak/);
    expect((await storedTranscript(callId))?.turns[0]?.text).toBe(`Hello, ${MODEL_AGENT}`);
  });

  it("keeps the live transcript exactly when Google refuses the request, and does not retry a 400", async () => {
    const seen = google(() => HttpResponse.json({ error: { code: 400 } }, { status: 400 }) as unknown as Response);
    const { callId } = await recordedCall("en-US");
    expect(seen).toHaveLength(1);
    expect(await storedTranscript(callId)).toEqual(liveDocument());
    expect(passLines()).toEqual([{ event: "post_call_transcript", outcome: "kept_live", reason: "http_error", kitId: KIT, status: 400, attempts: 1 }]);
  });

  it("retries a 5xx once, then keeps the live transcript", async () => {
    const seen = google(() => new HttpResponse("busy", { status: 503 }) as unknown as Response);
    const { callId } = await storeSavedCall();
    const slept: number[] = [];
    await improveCallTranscript(env, { kitId: KIT, callId, language: "en-US", live: liveDocument() }, { sleep: async (ms) => void slept.push(ms) });
    expect(seen).toHaveLength(2);
    expect(slept).toEqual([2_000]);
    expect(await storedTranscript(callId)).toEqual(liveDocument());
    expect(passLines()[0]).toMatchObject({ outcome: "kept_live", reason: "http_error", status: 503, attempts: 2 });
  });

  it("uses the retry when the first attempt fails and the second works", async () => {
    const seen = google((attempt) => (attempt === 1 ? (new HttpResponse(null, { status: 429 }) as unknown as Response) : modelReply(GOOD_TURNS)));
    const { callId } = await storeSavedCall();
    await improveCallTranscript(env, { kitId: KIT, callId, language: "en-US", live: liveDocument() }, { sleep: async () => undefined });
    expect(seen).toHaveLength(2);
    expect((await storedTranscript(callId))?.turns[0]?.text).toBe(`Hello, ${MODEL_AGENT}`);
    expect(passLines()[0]).toMatchObject({ outcome: "replaced", attempts: 2 });
  });

  it("times out each attempt, tries once more, and keeps the live transcript", async () => {
    const seen = google(
      (_attempt, request) =>
        new Promise<Response>((_resolve, reject) => {
          request.signal.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );
    const { callId } = await storeSavedCall();
    await improveCallTranscript(env, { kitId: KIT, callId, language: "en-US", live: liveDocument() }, { sleep: async () => undefined, timeoutMs: 50 });
    expect(seen).toHaveLength(2);
    expect(await storedTranscript(callId)).toEqual(liveDocument());
    expect(passLines()[0]).toMatchObject({ outcome: "kept_live", reason: "timeout", attempts: 2 });
  });

  it("keeps the live transcript for a reply it cannot use", async () => {
    const replies: [Response, string][] = [
      [HttpResponse.json({ candidates: [{ content: { parts: [{ text: "not json" }] }, finishReason: "STOP" }] }) as unknown as Response, "invalid_response"],
      [modelReply(GOOD_TURNS, { finishReason: "MAX_TOKENS" }), "incomplete"],
      [modelReply(GOOD_TURNS, { finishReason: "SAFETY" }), "blocked"],
      [HttpResponse.json({ promptFeedback: { blockReason: "OTHER" } }) as unknown as Response, "blocked"],
      [modelReply([]), "empty"],
      [modelReply([{ speaker: "narrator", startSeconds: 0, text: "x" }]), "invalid_response"],
    ];
    for (const [reply, reason] of replies) {
      lines = lines.filter((line) => !line.includes("post_call_transcript"));
      network.resetHandlers();
      google(() => reply.clone());
      const { callId } = await storeSavedCall();
      await improveCallTranscript(env, { kitId: KIT, callId, language: "en-US", live: liveDocument() }, { sleep: async () => undefined });
      expect(await storedTranscript(callId)).toEqual(liveDocument());
      expect(passLines()[0]).toMatchObject({ outcome: "kept_live", reason });
    }
  });

  it("keeps the live transcript when the pass drops a whole speaker the live transcript heard", async () => {
    for (const kept of ["caller", "agent"] as const) {
      lines = lines.filter((line) => !line.includes("post_call_transcript"));
      network.resetHandlers();
      google(() => modelReply(GOOD_TURNS.filter((turn) => turn.speaker === kept)));
      const { callId } = await storeSavedCall();
      await improveCallTranscript(env, { kitId: KIT, callId, language: "en-US", live: liveDocument() }, { sleep: async () => undefined });
      expect(await storedTranscript(callId)).toEqual(liveDocument());
      expect(passLines()[0]).toMatchObject({ outcome: "kept_live", reason: "speaker_missing" });
    }
  });

  it("still replaces a live transcript that had only one speaker with a pass that has that speaker", () => {
    const agentOnly: TranscriptDocument = { v: 1, turns: [{ speaker: "agent", text: "Night desk, Tansy speaking.", startMs: 0 }] };
    const post: TranscriptDocument = { v: 1, source: "post_call", turns: [{ speaker: "agent", text: "Night desk, Tansy speaking.", startMs: 0 }] };
    expect(dropsSpeaker(agentOnly, post)).toBe(false);
    expect(dropsSpeaker(liveDocument(), post)).toBe(true);
    expect(dropsSpeaker({ v: 1, turns: [...liveDocument().turns, { speaker: "caller", text: "  ", startMs: 9 }] }, { ...post, turns: [...post.turns, { speaker: "caller", text: "hi", startMs: 1 }] })).toBe(false);
  });

  it("retries when the reply's body breaks while it is read, and uses the second answer", async () => {
    const seen = google((attempt) =>
      attempt === 1
        ? (new HttpResponse(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('{"candidates":'));
                controller.error(new Error("connection reset"));
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ) as unknown as Response)
        : modelReply(GOOD_TURNS),
    );
    const { callId } = await storeSavedCall();
    await improveCallTranscript(env, { kitId: KIT, callId, language: "en-US", live: liveDocument() }, { sleep: async () => undefined });
    expect(seen).toHaveLength(2);
    expect((await storedTranscript(callId))?.source).toBe("post_call");
    expect(passLines()[0]).toMatchObject({ outcome: "replaced", attempts: 2 });
  });

  it("fails rather than store an empty document when not even the first turn fits 256 KB", () => {
    const outcome = readResponse(modelReplyBody([{ speaker: "caller", startSeconds: 0, text: "y".repeat(300 * 1024) }]), 10_000);
    expect(outcome).toEqual({ ok: false, reason: "too_large" });
  });

  it("leaves no transcript behind when a delete purges the call's objects mid-pass, before its row goes", async () => {
    const { callId } = await storeSavedCall();
    google(async () => {
      // deleteCapture's order: the objects first, then the row. The pass answers in between.
      const listed = await bucket().list({ prefix: `calls/${KIT}/${callId}/` });
      await bucket().delete(listed.objects.map((object) => object.key));
      return modelReply(GOOD_TURNS);
    });
    await improveCallTranscript(env, { kitId: KIT, callId, language: "en-US", live: liveDocument() });
    await env.CONFIG_DB.prepare("DELETE FROM call_capture WHERE call_id = ?").bind(callId).run();
    expect((await bucket().list({ prefix: `calls/${KIT}/${callId}/` })).objects).toEqual([]);
    expect(passLines()[0]).toMatchObject({ outcome: "kept_live", reason: "deleted" });
  });

  it("does not overwrite a transcript that changed while the model was working", async () => {
    const { callId } = await storeSavedCall();
    const other = JSON.stringify({ v: 1, turns: [{ speaker: "caller", text: "changed meanwhile", startMs: 0 }] });
    google(async () => {
      await bucket().put(`calls/${KIT}/${callId}/transcript.json`, other);
      return modelReply(GOOD_TURNS);
    });
    await improveCallTranscript(env, { kitId: KIT, callId, language: "en-US", live: liveDocument() });
    expect(await (await bucket().get(`calls/${KIT}/${callId}/transcript.json`))!.text()).toBe(other);
  });

  it("runs passes one at a time, and drops one past POST_CALL_QUEUE_MAX with its live transcript kept", async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const seen = google(async () => {
      await held;
      return modelReply(GOOD_TURNS);
    });
    const memory = emptyLinkMemory();
    const host = { env, memory, waitUntil: () => undefined } as unknown as Parameters<typeof endCapture>[0];
    const callIds: string[] = [];
    for (let n = 0; n < POST_CALL_QUEUE_MAX + 1; n += 1) {
      const startedAt = Date.now() - 10_000;
      const recorder = startCapture(env, KIT, startedAt)!;
      const samples = new Int16Array(CAPTURE_RATE_HZ);
      for (let i = 0; i < samples.length; i += 1) samples[i] = Math.round(6000 * Math.sin(i / 9));
      recorder.addUplink(new Uint8Array(samples.buffer), startedAt);
      await recorder.isRecording();
      const collector = createTranscriptCollector(startedAt);
      collectTranscription(collector, { serverContent: { outputTranscription: { text: LIVE_AGENT }, turnComplete: true } }, startedAt + 300);
      Object.assign(memory, { capture: recorder, transcript: { recorder, collector, language: "en-US" } });
      endCapture(host);
      callIds.push(recorder.callId);
    }
    // The third is dropped at hang-up, before anything is read or sent.
    expect(passLines()).toEqual([{ event: "post_call_transcript", outcome: "kept_live", reason: "queued_out", kitId: KIT }]);
    await memory.captureDone;
    // One at a time: the second has not started while the first is held.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(seen).toHaveLength(1);
    release();
    await memory.postCallDone;
    expect(seen).toHaveLength(2);
    expect(memory.postCallQueued).toBe(0);
    expect((await storedTranscript(callIds[0]!))?.source).toBe("post_call");
    expect((await storedTranscript(callIds[1]!))?.source).toBe("post_call");
    expect((await storedTranscript(callIds[2]!))?.source).toBeUndefined();
  });

  it("reports a storage error while reading the audio as storage_error, not a bad recording", async () => {
    const seen = google(() => modelReply(GOOD_TURNS));
    const { callId } = await storeSavedCall();
    const real = bucket();
    const failing = {
      head: (key: string) => real.head(key),
      get: () => Promise.reject(new Error("r2 unavailable")),
      put: real.put.bind(real),
      delete: real.delete.bind(real),
      list: real.list.bind(real),
    } as unknown as R2Bucket;
    const withFailing = { ...(env as unknown as Record<string, unknown>), CALL_CAPTURE: failing } as unknown as Env;
    await improveCallTranscript(withFailing, { kitId: KIT, callId, language: "en-US", live: liveDocument() });
    expect(seen).toHaveLength(0);
    expect(await storedTranscript(callId)).toEqual(liveDocument());
    expect(passLines()[0]).toMatchObject({ outcome: "kept_live", reason: "storage_error" });
  });

  it("calls a recording too short for its header unreadable, without a ranged read", async () => {
    const seen = google(() => modelReply(GOOD_TURNS));
    const { callId } = await storeSavedCall();
    await bucket().put(`calls/${KIT}/${callId}/audio.wav`, new Uint8Array(20));
    await improveCallTranscript(env, { kitId: KIT, callId, language: "en-US", live: liveDocument() });
    expect(seen).toHaveLength(0);
    expect(passLines()[0]).toMatchObject({ outcome: "kept_live", reason: "audio_unreadable" });
  });

  it("writes nothing back for a call the owner deleted while the model was working", async () => {
    const { callId } = await storeSavedCall();
    google(async () => {
      await env.CONFIG_DB.prepare("DELETE FROM call_capture WHERE call_id = ?").bind(callId).run();
      await bucket().delete([`calls/${KIT}/${callId}/audio.wav`, `calls/${KIT}/${callId}/transcript.json`]);
      return modelReply(GOOD_TURNS);
    });
    await improveCallTranscript(env, { kitId: KIT, callId, language: "en-US", live: liveDocument() });
    expect((await bucket().list({ prefix: `calls/${KIT}/${callId}/` })).objects).toEqual([]);
    expect(passLines()[0]).toMatchObject({ outcome: "kept_live", reason: "deleted" });
  });

  it("does not run for a silent call, a call that was not recorded, or a call with no language", async () => {
    const seen = google(() => modelReply(GOOD_TURNS));
    const silent = await recordedCall("en-US", { spoken: false });
    expect(await storedTranscript(silent.callId)).toBeNull();
    const noLanguage = await recordedCall(undefined);
    expect(await storedTranscript(noLanguage.callId)).toEqual(liveDocument());
    await env.CONFIG_DB.prepare("UPDATE kit SET capture_opt_in = 0 WHERE kit_id = ?").bind(KIT).run();
    const off = await recordedCall("en-US");
    expect(await storedTranscript(off.callId)).toBeNull();
    expect(seen).toHaveLength(0);
    expect(passLines()).toEqual([]);
  });

  it("keeps the live transcript of a recording too long to send inline", async () => {
    const seen = google(() => modelReply(GOOD_TURNS));
    const samples = Math.ceil((POST_CALL_MAX_AUDIO_MS / 1000) * CAPTURE_RATE_HZ) + CAPTURE_RATE_HZ;
    const { callId } = await storeSavedCall(samples);
    await improveCallTranscript(env, { kitId: KIT, callId, language: "en-US", live: liveDocument() });
    expect(seen).toHaveLength(0);
    expect(await storedTranscript(callId)).toEqual(liveDocument());
    expect(passLines()[0]).toMatchObject({ outcome: "kept_live", reason: "too_long" });
  });

  it("keeps the live transcript without a key, and never sends the pre-minted Live token", async () => {
    const seen = google(() => modelReply(GOOD_TURNS));
    const { callId } = await storeSavedCall();
    const noKey = { ...(env as unknown as Record<string, unknown>), GEMINI_API_KEY: "" } as unknown as Env;
    await improveCallTranscript(noKey, { kitId: KIT, callId, language: "en-US", live: liveDocument() });
    expect(seen).toHaveLength(0);
    expect(passLines()[0]).toMatchObject({ outcome: "kept_live", reason: "no_api_key" });
  });

  it("reads the model from GEMINI_TRANSCRIBE_MODEL, and falls back to the default for anything unsafe", () => {
    expect(postCallTranscribeModel(env)).toBe(POST_CALL_TRANSCRIBE_MODEL_DEFAULT);
    expect(postCallTranscribeModel({ GEMINI_TRANSCRIBE_MODEL: "gemini-3.5-flash" })).toBe("gemini-3.5-flash");
    for (const bad of ["", "../models/x", "gemini-3.5-flash?key=x", "gpt-4", "gemini-a/b", 7]) {
      expect(postCallTranscribeModel({ GEMINI_TRANSCRIBE_MODEL: bad })).toBe(POST_CALL_TRANSCRIBE_MODEL_DEFAULT);
    }
  });

  it("reads MM:SS starts, and H:MM:SS, a decimal part and the old startSeconds number", () => {
    expect(estimatedStartMs({ start: "00:07" })).toBe(7_000);
    expect(estimatedStartMs({ start: "01:05" })).toBe(65_000);
    expect(estimatedStartMs({ start: "1:05.5" })).toBe(65_500);
    expect(estimatedStartMs({ start: "0:01:05,25" })).toBe(65_250);
    expect(estimatedStartMs({ startSeconds: 12.5 })).toBe(12_500);
    for (const start of ["1:75", "65", "abc", "", "-0:05"]) expect(estimatedStartMs({ start })).toBeNull();
    expect(estimatedStartMs({ startSeconds: -1 })).toBeNull();
    expect(estimatedStartMs({})).toBeNull();
  });

  it("spreads starts it cannot use instead of pinning every later turn to the end", () => {
    // The 2026-11-23 call: one minute written as 100 seconds, then estimates past the 104.7 s recording.
    const seconds = [1.6, 9.1, 11.5, 19.3, 22.4, 26.1, 33.2, 38.3, 46.9, 51.5, 100.2, 104.9, 130, 150, 170, 190];
    const starts = placeStarts(seconds.map((s) => s * 1000), 104_708);
    expect(starts.slice(0, 11)).toEqual([1_600, 9_100, 11_500, 19_300, 22_400, 26_100, 33_200, 38_300, 46_900, 51_500, 100_200]);
    expect(new Set(starts.slice(10)).size).toBe(6);
    for (let i = 1; i < starts.length; i += 1) expect(starts[i]).toBeGreaterThan(starts[i - 1] ?? 0);
    expect(starts[starts.length - 1]).toBeLessThan(104_708);
    // Missing and backward estimates fall between their neighbours.
    expect(placeStarts([1_000, null, 5_000, 2_000, 9_000], 10_000)).toEqual([1_000, 3_000, 5_000, 7_000, 9_000]);
    expect(placeStarts([null, null], 9_000)).toEqual([3_000, 6_000]);
  });

  it("skips thought parts and caps the stored document at 256 KB", () => {
    const long = Array.from({ length: 400 }, (_, i) => ({ speaker: i % 2 ? "caller" : "agent", startSeconds: i, text: "x".repeat(1_000) }));
    const outcome = readResponse(
      { candidates: [{ content: { parts: [{ thought: true, text: "{" }, { text: JSON.stringify({ turns: long }) }] }, finishReason: "STOP" }] },
      1_000_000,
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.document.truncated).toBe(true);
    expect(outcome.document.source).toBe("post_call");
    expect(new TextEncoder().encode(JSON.stringify(outcome.document)).byteLength).toBeLessThanOrEqual(256 * 1024);
    expect(outcome.document.turns.length).toBeGreaterThan(200);
  });

  it("turns 16 kHz μ-law into an 8 kHz PCM WAV of half the samples", () => {
    const silence = new Uint8Array(1_000).fill(0xff);
    const wav = pcmWav8k(silence);
    expect(wav.byteLength).toBe(44 + 500 * 2);
    expect([...wav.subarray(44)].every((byte) => byte === 0)).toBe(true);
  });
});

/** A saved call row with a μ-law WAV of `samples` and the live transcript, as finishCapture leaves it. */
async function storeSavedCall(samples = CAPTURE_RATE_HZ * 2): Promise<{ callId: string; data: Uint8Array }> {
  const callId = `call_${crypto.randomUUID().replace(/-/g, "")}`;
  const now = Date.now();
  const data = new Uint8Array(samples);
  for (let i = 0; i < data.length; i += 1) data[i] = (i * 37) & 0xff;
  const wav = new Uint8Array(58 + data.length);
  wav.set(captureWavHeader(data.length));
  wav.set(data, 58);
  await env.CONFIG_DB.prepare(
    "INSERT INTO call_capture (call_id, kit_id, started_at, ended_at, duration_ms, status, audio_bytes, expires_at) VALUES (?, ?, ?, ?, ?, 'saved', ?, ?)",
  )
    .bind(callId, KIT, now - 10_000, now, Math.round((samples / CAPTURE_RATE_HZ) * 1000), wav.byteLength, now + CAPTURE_RETENTION_MS)
    .run();
  await bucket().put(`calls/${KIT}/${callId}/audio.wav`, wav);
  await bucket().put(`calls/${KIT}/${callId}/transcript.json`, JSON.stringify(liveDocument()));
  return { callId, data };
}

async function applySql(sql: string): Promise<void> {
  const text = sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");
  for (const statement of text.split(";")) {
    const trimmed = statement.trim();
    if (trimmed) await env.CONFIG_DB.prepare(trimmed).run();
  }
}
