import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { ws } from "msw";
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
import migration10 from "../backend/migrations/0010_ai_opt_in_needs_provider_terms.sql?raw";
import migration11 from "../backend/migrations/0011_call_capture.sql?raw";
import migration12 from "../backend/migrations/0012_call_log.sql?raw";
import migration13 from "../backend/migrations/0013_integration_keys.sql?raw";
import migration17 from "../backend/migrations/0017_alarms.sql?raw";
import { saveIntegrationKey } from "../backend/src/integrations/key-store";
import worker from "../backend/src/index";
import {
  parseTestCallStart,
  TEST_CALL_FRAME_MAX_BYTES,
  TEST_CALL_LIMIT_MS,
  TEST_CALL_OPEN_LIMIT,
  TEST_CALL_OPEN_WINDOW_MS,
  TEST_CALL_SESSION_CHECK_MS,
  TEST_CALL_UPLINK_BURST_BYTES,
  TEST_CALL_UPLINK_BYTES_PER_SECOND,
  acceptTestCall,
  TEST_CALL_ROOM,
  type TestCallDeps,
} from "../backend/src/http/test-call";
import { GREETING_INSTRUCTION, standingInstructions } from "../backend/src/provider/gemini-live";
import { CSRF_HEADER } from "../shared/contracts/auth";
import { network } from "./network";

const ORIGIN = "https://operators.invalid";
const BOOTSTRAP = "local-test-bootstrap-token-0123456789abcdef";
const PASSWORD = "synthetic-operator-pass";
const API_KEY = "local-test-api-key";
const EPHEMERAL = "local-test-ephemeral-token";
const DRAFT = "Draft only: you are a test front desk that has not been applied yet.";
const CALLER_WORDS = "my secret caller words";
const AGENT_WORDS = "my secret agent words";
const CONSTRAINED_WSS =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained";
const KEYED_WSS = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

let cookie = "";

async function applySql(sql: string): Promise<void> {
  const text = sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");
  const statements: string[] = [];
  let current = "";
  let trigger = false;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!current && !trimmed) continue;
    if (/^CREATE\s+TRIGGER\b/i.test(trimmed)) trigger = true;
    current = current ? `${current}\n${line}` : line;
    if (trigger) {
      if (/^END\s*;?$/i.test(trimmed)) {
        statements.push(current.trim().replace(/;\s*$/, ""));
        current = "";
        trigger = false;
      }
      continue;
    }
    if (trimmed.endsWith(";")) {
      statements.push(current.trim().replace(/;\s*$/, ""));
      current = "";
    }
  }
  if (current.trim()) statements.push(current.trim().replace(/;\s*$/, ""));
  for (const statement of statements) if (statement.trim()) await env.CONFIG_DB.prepare(statement).run();
}

async function workerFetch(path: string, init?: RequestInit, bindings: Env = env): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request(`${ORIGIN}${path}`, init), bindings, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

function upgradeHeaders(init: { origin?: string | null; cookie?: string | null; upgrade?: boolean } = {}): Headers {
  const headers = new Headers();
  if (init.upgrade !== false) headers.set("upgrade", "websocket");
  const origin = init.origin === undefined ? ORIGIN : init.origin;
  if (origin !== null) headers.set("origin", origin);
  const session = init.cookie === undefined ? cookie : init.cookie;
  if (session) headers.set("cookie", session);
  return headers;
}

type Seen = { texts: Record<string, unknown>[]; binary: Uint8Array[]; closed: boolean; socket: WebSocket };

function watch(socket: WebSocket): Seen {
  const seen: Seen = { texts: [], binary: [], closed: false, socket };
  lastSeen = seen;
  socket.addEventListener("message", (event) => {
    if (typeof event.data === "string") seen.texts.push(JSON.parse(event.data) as Record<string, unknown>);
    else seen.binary.push(new Uint8Array(event.data as ArrayBuffer));
  });
  socket.addEventListener("close", () => {
    seen.closed = true;
  });
  return seen;
}

async function openCall(bindings: Env = env): Promise<Seen> {
  const response = await workerFetch("/v0/test-call", { headers: upgradeHeaders() }, bindings);
  expect(response.status).toBe(101);
  const socket = response.webSocket;
  if (!socket) throw new Error("no socket");
  socket.binaryType = "arraybuffer";
  socket.accept();
  return watch(socket);
}

async function until(check: () => boolean, label: string, ms = 3_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}: ${JSON.stringify(lastSeen?.texts)} closed=${lastSeen?.closed}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

let lastSeen: Seen | null = null;

/** Test calls live now in the one TestCallRoom. */
async function liveInRoom(): Promise<number> {
  return env.TEST_CALL.getByName(TEST_CALL_ROOM).liveCalls();
}

async function untilNoLiveCall(label: string, ms = 3_000): Promise<void> {
  const deadline = Date.now() + ms;
  while ((await liveInRoom()) !== 0) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
const ended = (seen: Seen) => seen.texts.find((item) => item.type === "ended");

/** A fake Gemini Live. `autoReady` answers the setup with setupComplete as a binary frame, as Google does. */
function installFakeProvider(options: { autoReady?: boolean } = {}) {
  const fake = {
    received: [] as Record<string, unknown>[],
    connections: 0,
    closed: false,
    send: (_data: string) => {},
  };
  const binary = (text: string): ArrayBuffer => {
    const bytes = new TextEncoder().encode(text);
    const buffer = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(buffer).set(bytes);
    return buffer;
  };
  // The provider socket belongs to the TestCallRoom Durable Object, and a test may not do I/O on it from outside that
  // object. So `send` only queues; a timer started here, in the room's context, sends what is queued.
  const pending: string[] = [];
  fake.send = (data: string) => {
    // Queued after the socket closed, it would never be sent and a test waiting on it would only time out.
    if (fake.closed) throw new Error("fake provider is closed");
    pending.push(data);
  };
  const connect = (url: string) =>
    ws.link(url).addEventListener("connection", ({ client }) => {
      fake.connections += 1;
      const flush = setInterval(() => {
        while (pending.length > 0) {
          const next = pending.shift();
          if (next !== undefined) client.send(binary(next));
        }
      }, 5);
      client.addEventListener("close", () => {
        clearInterval(flush);
        fake.closed = true;
      });
      // msw accepts its end of the socket on its first send. An empty frame, which Google also sends, does that.
      client.send(binary("{}"));
      client.addEventListener("message", (event) => {
        const parsed = JSON.parse(String(event.data)) as Record<string, unknown>;
        fake.received.push(parsed);
        if (parsed.setup && options.autoReady !== false) client.send(binary(JSON.stringify({ setupComplete: {} })));
      });
    });
  network.use(connect(CONSTRAINED_WSS), connect(KEYED_WSS));
  return fake;
}

function pcm24(bytes: number[]): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return JSON.stringify({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: btoa(binary) } }] } } });
}

function start(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ type: "start", prompt: DRAFT, language: "es-US", greetFirst: true, ...extra });
}

async function optIn(on: boolean): Promise<void> {
  await env.CONFIG_DB.prepare("UPDATE kit SET ai_opt_in = ?").bind(on ? 1 : 0).run();
}

/** Row counts of every table but the throttle, plus every R2 key: what a test call must leave unchanged. */
async function storedState(): Promise<string> {
  const tables = await env.CONFIG_DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name").all<{
    name: string;
  }>();
  const counts: Record<string, unknown> = {};
  for (const { name } of tables.results) {
    if (name === "login_throttle") continue;
    const rows = await env.CONFIG_DB.prepare(`SELECT * FROM "${name}"`).all();
    counts[name] = rows.results;
  }
  const capture = await env.CALL_CAPTURE.list();
  const tts = await env.TTS_CACHE.list();
  return JSON.stringify({ counts, capture: capture.objects.map((item) => item.key), tts: tts.objects.map((item) => item.key) });
}

beforeAll(async () => {
  for (const sql of [migration1, migration2, migration3, migration4, migration5, migration6, migration7, migration8, migration9, migration10, migration11, migration12]) {
    await applySql(sql);
  }
  const created = await workerFetch("/v0/setup/operator", {
    method: "POST",
    headers: { origin: ORIGIN, [CSRF_HEADER]: "1", "content-type": "application/json", "x-yy-bootstrap": BOOTSTRAP },
    body: JSON.stringify({ username: "ada_operator", password: PASSWORD }),
  });
  expect(created.status).toBe(201);
  const logged = await workerFetch("/v0/session", {
    method: "POST",
    headers: { origin: ORIGIN, [CSRF_HEADER]: "1", "content-type": "application/json" },
    body: JSON.stringify({ username: "ada_operator", password: PASSWORD }),
  });
  expect(logged.status).toBe(200);
  cookie = logged.headers.get("set-cookie")?.split(";")[0] ?? "";
  expect(cookie).toContain("=");
});

beforeEach(async () => {
  await optIn(true);
  await env.CONFIG_DB.prepare("DELETE FROM login_throttle WHERE subject = 'test_call:open'").run();
});

afterEach(async () => {
  // Every test hangs up; wait for the Worker's side to finish, so the next test is not refused as busy.
  await untilNoLiveCall("no live test call");
  vi.restoreAllMocks();
  network.resetHandlers();
});

describe("test call: who may open one", () => {
  it("refuses a browser that is not signed in, or not this Worker's dashboard", async () => {
    const fake = installFakeProvider();
    for (const headers of [
      upgradeHeaders({ cookie: null }),
      upgradeHeaders({ cookie: "__Host-yy_operator=not-a-session" }),
      upgradeHeaders({ origin: null }),
      upgradeHeaders({ origin: "https://evil.invalid" }),
      upgradeHeaders({ origin: "http://operators.invalid" }),
    ]) {
      const response = await workerFetch("/v0/test-call", { headers });
      expect(response.status).toBe(401);
      expect(response.webSocket).toBeNull();
    }
    expect(fake.connections).toBe(0);
  });

  it("answers a signed-in request that is not a WebSocket with 426", async () => {
    const response = await workerFetch("/v0/test-call", { headers: upgradeHeaders({ upgrade: false }) });
    expect(response.status).toBe(426);
  });

  it("refuses with opt_in_required when no phone has AI switched on, without contacting Google", async () => {
    const fake = installFakeProvider();
    await optIn(false);
    const seen = await openCall();
    await until(() => seen.closed, "close");
    expect(seen.texts).toEqual([{ type: "ended", reason: "opt_in_required" }]);
    expect(fake.connections).toBe(0);
  });

  it("refuses with not_configured when the Worker has no Gemini key", async () => {
    const fake = installFakeProvider();
    const bindings = { ...env, GEMINI_API_KEY: "", GEMINI_EPHEMERAL_TOKEN: "" } as Env;
    const seen = await openCall(bindings);
    await until(() => seen.closed, "close");
    expect(seen.texts).toEqual([{ type: "ended", reason: "not_configured" }]);
    expect(fake.connections).toBe(0);
  });

  it(`allows ${TEST_CALL_OPEN_LIMIT} opens in ${TEST_CALL_OPEN_WINDOW_MS / 60_000} minutes, then rate_limited`, async () => {
    const fake = installFakeProvider();
    await env.CONFIG_DB.prepare("INSERT INTO login_throttle (subject, window_start, attempts) VALUES ('test_call:open', ?, ?)")
      .bind(Date.now(), TEST_CALL_OPEN_LIMIT - 1)
      .run();
    const last = await openCall();
    last.socket.close(1000, "done");
    await until(() => last.closed, "close of the last allowed call");
    expect(ended(last)).toBeUndefined();
    const refused = await openCall();
    await until(() => refused.closed, "close");
    expect(refused.texts).toEqual([{ type: "ended", reason: "rate_limited" }]);
    expect(fake.connections).toBe(0);
  });
});

describe("test call: the start message", () => {
  it("accepts a prompt, a listed language and greetFirst, and refuses anything else", () => {
    expect(parseTestCallStart(start())).toEqual({ prompt: DRAFT, language: "es-US", greetFirst: true, provider: "gemini", voice: null });
    expect(parseTestCallStart(JSON.stringify({ type: "start", prompt: ` ${DRAFT} ` }))).toEqual({ prompt: DRAFT, language: "en-US", greetFirst: true, provider: "gemini", voice: null });
    expect(parseTestCallStart(start({ language: "auto", greetFirst: false }))).toEqual({ prompt: DRAFT, language: "auto", greetFirst: false, provider: "gemini", voice: null });
    expect(parseTestCallStart(start({ voice: "Gacrux" }))).toEqual({ prompt: DRAFT, language: "es-US", greetFirst: true, provider: "gemini", voice: "Gacrux" });
    expect(parseTestCallStart(start({ voice: null }))).toEqual({ prompt: DRAFT, language: "es-US", greetFirst: true, provider: "gemini", voice: null });
    // Another agent with one of its own voices; a voice of another agent is refused.
    expect(parseTestCallStart(start({ provider: "openai", voice: "cedar" }))).toEqual({ prompt: DRAFT, language: "es-US", greetFirst: true, provider: "openai", voice: "cedar" });
    expect(parseTestCallStart(start({ provider: "xai", voice: "Gacrux" }))).toBeNull();
    expect(parseTestCallStart(start({ provider: "claude" }))).toBeNull();
    // A prompt at the 30,000-character cap, all emoji (4 bytes each in UTF-8), still fits the start message's byte cap.
    const widest = "\u{1F600}".repeat(30_000);
    expect(parseTestCallStart(start({ prompt: widest }))?.prompt).toBe(widest);
    for (const bad of [
      "not json",
      JSON.stringify({ type: "begin", prompt: DRAFT }),
      start({ prompt: "" }),
      start({ prompt: "   " }),
      start({ prompt: "y".repeat(30_001) }),
      start({ prompt: "\u{1F600}".repeat(40_000) }),
      start({ prompt: "bell\u0007" }),
      start({ prompt: 7 }),
      start({ language: "xx-XX" }),
      start({ greetFirst: "yes" }),
      start({ voice: "Nova" }),
      start({ voice: "gacrux" }),
      start({ voice: "" }),
      start({ voice: 7 }),
    ]) {
      expect(parseTestCallStart(bad), bad.slice(0, 60)).toBeNull();
    }
  });

  it("ends a call whose start message is not valid with bad_request, before Google is contacted", async () => {
    const fake = installFakeProvider();
    const seen = await openCall();
    seen.socket.send(start({ language: "xx-XX" }));
    await until(() => seen.closed, "close");
    expect(seen.texts).toEqual([{ type: "ended", reason: "bad_request" }]);
    expect(fake.connections).toBe(0);
  });
});

describe("test call: auditioning a voice", () => {
  it("sends the voice the browser picked to Google", async () => {
    const fake = installFakeProvider({ autoReady: false });
    const seen = await openCall();
    seen.socket.send(start({ voice: "Gacrux" }));
    await until(() => fake.received.some((item) => item.setup), "setup");
    const setup = fake.received[0]?.setup as { generationConfig: unknown };
    expect(setup.generationConfig).toEqual({
      responseModalities: ["AUDIO"],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Gacrux" } } },
    });
    seen.socket.send(JSON.stringify({ type: "stop" }));
    await until(() => seen.closed, "close");
  });
});

describe("test call: a live session against a fake provider", () => {
  it("sends the draft prompt with the language line, greets only after setup, and carries audio both ways", async () => {
    const fake = installFakeProvider({ autoReady: false });
    const seen = await openCall();
    seen.socket.send(start());
    await until(() => fake.received.some((item) => item.setup), "setup");
    const setup = fake.received[0]?.setup as {
      systemInstruction: { parts: { text: string }[] };
      inputAudioTranscription?: unknown;
      outputAudioTranscription?: unknown;
      generationConfig: unknown;
      model: string;
    };
    expect(setup.model).toBe(`models/${env.GEMINI_LIVE_MODEL}`);
    // No voice picked and none configured: Google's default voice.
    expect(setup.generationConfig).toEqual({ responseModalities: ["AUDIO"] });
    // Between the draft and the language line, the AI is told the local date and time, as on a real call.
    const sent = setup.systemInstruction.parts[0]?.text ?? "";
    expect(sent.startsWith(`${DRAFT}\n\nWhen this call started it was `)).toBe(true);
    expect(sent.endsWith(` where the caller is.\n\n${standingInstructions("es-US")}`)).toBe(true);
    expect(setup.inputAudioTranscription).toEqual({ languageCodes: ["es-US"] });
    expect(setup.outputAudioTranscription).toEqual({});

    // Before setupComplete: no greeting, and browser audio is not forwarded.
    seen.socket.send(new Uint8Array([1, 2, 3, 4]).buffer);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fake.received).toHaveLength(1);
    expect(seen.texts).toEqual([]);

    fake.send(JSON.stringify({ setupComplete: {} }));
    await until(() => seen.texts.some((item) => item.type === "ready"), "ready");
    await until(() => fake.received.some((item) => item.clientContent), "greeting");
    const greeting = fake.received.find((item) => item.clientContent) as { clientContent: { turns: { parts: { text: string }[] }[] } };
    expect(greeting.clientContent.turns[0]?.parts[0]?.text).toBe(GREETING_INSTRUCTION);

    // Browser to Google: 16 kHz PCM16 as realtimeInput.
    const uplink = new Uint8Array([10, 0, 20, 0, 30, 0]);
    seen.socket.send(uplink.buffer);
    await until(() => fake.received.some((item) => item.realtimeInput), "uplink");
    const input = fake.received.find((item) => item.realtimeInput) as { realtimeInput: { audio: { mimeType: string; data: string } } };
    expect(input.realtimeInput.audio.mimeType).toBe("audio/pcm;rate=16000");
    expect(input.realtimeInput.audio.data).toBe(btoa(String.fromCharCode(...uplink)));
    // An odd-length frame and an oversized frame are dropped.
    const before = fake.received.length;
    seen.socket.send(new Uint8Array([1, 2, 3]).buffer);
    seen.socket.send(new Uint8Array(TEST_CALL_FRAME_MAX_BYTES + 2).buffer);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fake.received.length).toBe(before);

    // Google to browser: 24 kHz PCM as binary frames, words as text, barge-in as interrupted.
    fake.send(pcm24([9, 8, 7, 6]));
    await until(() => seen.binary.length > 0, "downlink");
    expect([...(seen.binary[0] ?? [])]).toEqual([9, 8, 7, 6]);
    fake.send(JSON.stringify({ serverContent: { inputTranscription: { text: CALLER_WORDS } } }));
    fake.send(JSON.stringify({ serverContent: { outputTranscription: { text: AGENT_WORDS } } }));
    fake.send(JSON.stringify({ serverContent: { interrupted: true } }));
    await until(() => seen.texts.some((item) => item.type === "interrupted"), "interrupted");
    expect(seen.texts).toEqual([
      { type: "ready" },
      { type: "words", who: "caller", text: CALLER_WORDS },
      { type: "words", who: "agent", text: AGENT_WORDS },
      { type: "interrupted" },
    ]);

    // Hanging up closes Google's side too.
    seen.socket.close(1000, "hang up");
    await until(() => fake.closed, "provider close");
  });

  it("forwards a 2-second burst after a stall, as a browser sends its queued audio", async () => {
    const fake = installFakeProvider();
    const seen = await openCall();
    seen.socket.send(start({ greetFirst: false }));
    await until(() => seen.texts.some((item) => item.type === "ready"), "ready");
    // A gap, then 2 s of audio at once: ten 200 ms frames. A fixed one-second window would drop three of them.
    await new Promise((resolve) => setTimeout(resolve, 200));
    for (let index = 0; index < 10; index += 1) seen.socket.send(new Uint8Array(TEST_CALL_FRAME_MAX_BYTES).buffer);
    await until(() => fake.received.filter((item) => item.realtimeInput).length >= 10, "burst");
    seen.socket.close(1000, "done");
  });

  it("caps sustained audio over 1.5 times real time at the bucket", async () => {
    const fake = installFakeProvider();
    const seen = await openCall();
    seen.socket.send(start({ greetFirst: false }));
    await until(() => seen.texts.some((item) => item.type === "ready"), "ready");
    // 40 frames (8 s of audio) at once: the bucket holds 3 s at 1.5x, 22 frames, plus what refills meanwhile.
    for (let index = 0; index < 40; index += 1) seen.socket.send(new Uint8Array(TEST_CALL_FRAME_MAX_BYTES).buffer);
    const full = Math.floor(TEST_CALL_UPLINK_BURST_BYTES / TEST_CALL_FRAME_MAX_BYTES);
    await until(() => fake.received.filter((item) => item.realtimeInput).length >= full, "uplink");
    await new Promise((resolve) => setTimeout(resolve, 100));
    const forwarded = fake.received.filter((item) => item.realtimeInput).length;
    expect(forwarded).toBeGreaterThanOrEqual(full);
    expect(forwarded).toBeLessThanOrEqual(full + 2);
    expect(TEST_CALL_UPLINK_BYTES_PER_SECOND).toBe(48_000);
    seen.socket.close(1000, "done");
  });

  it("does not greet when greetFirst is off", async () => {
    const fake = installFakeProvider();
    const seen = await openCall();
    seen.socket.send(start({ greetFirst: false }));
    await until(() => seen.texts.some((item) => item.type === "ready"), "ready");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fake.received.some((item) => item.clientContent)).toBe(false);
    seen.socket.close(1000, "done");
  });

  it("ends with provider_error when Google sends an error or closes", async () => {
    const fake = installFakeProvider();
    const seen = await openCall();
    seen.socket.send(start());
    await until(() => seen.texts.some((item) => item.type === "ready"), "ready");
    fake.send(JSON.stringify({ error: { code: 500, message: "boom" } }));
    await until(() => seen.closed, "close");
    expect(ended(seen)).toEqual({ type: "ended", reason: "provider_error" });
  });

  it("stores nothing and logs no prompt, words, audio, key or token", async () => {
    const fake = installFakeProvider();
    const lines: string[] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(" "));
      });
    }
    const before = await storedState();
    const seen = await openCall();
    seen.socket.send(start());
    await until(() => seen.texts.some((item) => item.type === "ready"), "ready");
    seen.socket.send(new Uint8Array([10, 0, 20, 0]).buffer);
    fake.send(pcm24([9, 8, 7, 6]));
    fake.send(JSON.stringify({ serverContent: { inputTranscription: { text: CALLER_WORDS }, outputTranscription: { text: AGENT_WORDS } } }));
    await until(() => seen.binary.length > 0 && seen.texts.filter((item) => item.type === "words").length === 2, "audio and words");
    seen.socket.close(1000, "done");
    await until(() => fake.closed, "provider close");
    await until(() => lines.some((line) => line.includes('"test_call"')), "test_call line");
    expect(await storedState()).toBe(before);
    const log = lines.join("\n");
    for (const secret of [DRAFT, "test front desk", CALLER_WORDS, AGENT_WORDS, API_KEY, EPHEMERAL, btoa(String.fromCharCode(9, 8, 7, 6)), cookie.split("=")[1] ?? "x"]) {
      expect(log).not.toContain(secret);
    }
    const line = lines.find((item) => item.includes('"test_call"')) ?? "";
    expect(Object.keys(JSON.parse(line)).sort()).toEqual(["event", "reason", "seconds"]);
    expect(JSON.parse(line).reason).toBe("hung_up");
  });
});

describe("test call: one at a time, and only while signed in", () => {
  it("refuses a second test call with busy while one is live, and allows one again after", async () => {
    const fake = installFakeProvider();
    const first = await openCall();
    first.socket.send(start({ greetFirst: false }));
    await until(() => first.texts.some((item) => item.type === "ready"), "ready");
    expect(await liveInRoom()).toBe(1);
    const second = await openCall();
    await until(() => second.closed, "busy close");
    expect(second.texts).toEqual([{ type: "ended", reason: "busy" }]);
    expect(fake.connections).toBe(1);
    expect(first.closed).toBe(false);
    first.socket.close(1000, "done");
    await untilNoLiveCall("slot released");
    const third = await openCall();
    third.socket.send(start({ greetFirst: false }));
    await until(() => third.texts.some((item) => item.type === "ready"), "ready again");
    third.socket.close(1000, "done");
  });

  it("releases the slot when the throttle refuses", async () => {
    installFakeProvider();
    await env.CONFIG_DB.prepare("INSERT INTO login_throttle (subject, window_start, attempts) VALUES ('test_call:open', ?, ?)")
      .bind(Date.now(), TEST_CALL_OPEN_LIMIT)
      .run();
    const refused = await openCall();
    await until(() => refused.closed, "close");
    expect(refused.texts).toEqual([{ type: "ended", reason: "rate_limited" }]);
    expect(await liveInRoom()).toBe(0);
  });

  it("refuses and releases the slot when the throttle cannot be read", async () => {
    const fake = installFakeProvider();
    const deps: TestCallDeps = {
      operatorOk: async () => true,
      throttleExceeded: async () => {
        throw new Error("D1 unavailable");
      },
      unauthorized: () => new Response(null, { status: 401 }),
      json: (body, status) => Response.json(body, { status }),
    };
    const slots = { live: 0 };
    const response = await acceptTestCall(new Request(`${ORIGIN}/v0/test-call`, { headers: upgradeHeaders() }), env, deps, slots);
    expect(response.status).toBe(101);
    const socket = response.webSocket;
    if (!socket) throw new Error("no socket");
    socket.accept();
    const seen = watch(socket);
    await until(() => seen.closed, "close");
    expect(seen.texts).toEqual([{ type: "ended", reason: "provider_error" }]);
    expect(slots.live).toBe(0);
    expect(fake.connections).toBe(0);
  });

  it("releases the room's slot when the browser leaves before its start message", async () => {
    const fake = installFakeProvider();
    const seen = await openCall();
    expect(await liveInRoom()).toBe(1);
    seen.socket.close(1000, "left");
    await untilNoLiveCall("slot released after an early close");
    expect(fake.connections).toBe(0);
  });

  it("ends the call with signed_out when the session stops passing", async () => {
    const fake = installFakeProvider();
    let signedIn = true;
    const deps: TestCallDeps = {
      operatorOk: async () => signedIn,
      throttleExceeded: async () => false,
      unauthorized: () => new Response(null, { status: 401 }),
      json: (body, status) => Response.json(body, { status }),
    };
    const slots = { live: 0 };
    const response = await acceptTestCall(new Request(`${ORIGIN}/v0/test-call`, { headers: upgradeHeaders() }), env, deps, slots, { sessionCheckMs: 100 });
    expect(slots.live).toBe(1);
    const socket = response.webSocket;
    if (!socket) throw new Error("no socket");
    socket.binaryType = "arraybuffer";
    socket.accept();
    const seen = watch(socket);
    socket.send(start());
    await until(() => seen.texts.some((item) => item.type === "ready"), "ready");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(seen.closed).toBe(false);
    signedIn = false;
    await until(() => seen.closed, "close when signed out");
    expect(ended(seen)).toEqual({ type: "ended", reason: "signed_out" });
    await until(() => fake.closed, "provider close");
    expect(slots.live).toBe(0);
  });

  it("checks the session once a minute", () => {
    expect(TEST_CALL_SESSION_CHECK_MS).toBe(60_000);
  });
});

describe("test call: the time limit", () => {
  it("is five minutes", () => {
    expect(TEST_CALL_LIMIT_MS).toBe(300_000);
  });

  it("ends the call with time_limit and closes Google's side when the limit passes", async () => {
    const fake = installFakeProvider();
    const deps: TestCallDeps = {
      operatorOk: async () => true,
      throttleExceeded: async () => false,
      unauthorized: () => new Response(null, { status: 401 }),
      json: (body, status) => Response.json(body, { status }),
    };
    const slots = { live: 0 };
    const response = await acceptTestCall(new Request(`${ORIGIN}/v0/test-call`, { headers: upgradeHeaders() }), env, deps, slots, { limitMs: 300 });
    expect(slots.live).toBe(1);
    expect(response.status).toBe(101);
    const socket = response.webSocket;
    if (!socket) throw new Error("no socket");
    socket.binaryType = "arraybuffer";
    socket.accept();
    const seen = watch(socket);
    socket.send(start());
    await until(() => seen.texts.some((item) => item.type === "ready"), "ready");
    await until(() => seen.closed, "close at the limit");
    expect(ended(seen)).toEqual({ type: "ended", reason: "time_limit" });
    await until(() => fake.closed, "provider close");
    expect(slots.live).toBe(0);
  });
});

describe("test call: through xAI (OpenAI Realtime protocol, fake provider)", () => {
  const XAI_WSS = "wss://api.x.ai/v1/realtime";

  beforeAll(async () => {
    await applySql(migration13).catch(() => undefined);
    await applySql(migration17).catch(() => undefined);
  });

  afterEach(async () => {
    await env.CONFIG_DB.prepare("DELETE FROM integration_credential WHERE integration_id = 'xai'").run();
  });

  it("sets the session up, greets after session.updated, and carries audio, words and barge-in", async () => {
    expect(await saveIntegrationKey(env, "xai", "xai-synthetic-key-0123456789abcdefghij", "op")).not.toBeNull();
    const received: Record<string, unknown>[] = [];
    const pending: string[] = [];
    let connections = 0;
    let closed = false;
    network.use(
      ws.link(XAI_WSS).addEventListener("connection", ({ client }) => {
        connections += 1;
        const flush = setInterval(() => {
          while (pending.length > 0) client.send(pending.shift() ?? "");
        }, 5);
        client.addEventListener("close", () => {
          clearInterval(flush);
          closed = true;
        });
        client.send(JSON.stringify({ type: "session.created", session: {} }));
        client.addEventListener("message", (event) => received.push(JSON.parse(String(event.data)) as Record<string, unknown>));
      }),
    );
    const seen = await openCall();
    seen.socket.send(start({ provider: "xai", voice: "ara" }));
    await until(() => received.some((item) => item.type === "session.update"), "session.update");
    expect(connections).toBe(1);
    const update = received[0] as { session: { voice: string; instructions: string; audio: { input: { transcription: unknown } } } };
    expect(update.session.voice).toBe("ara");
    expect(update.session.instructions.startsWith(`${DRAFT}\n\nWhen this call started it was `)).toBe(true);
    expect(update.session.instructions.endsWith(standingInstructions("es-US"))).toBe(true);
    expect(update.session.audio.input.transcription).toEqual({ model: "grok-transcribe", language_hint: "es-US" });

    pending.push(JSON.stringify({ type: "session.updated", session: {} }));
    await until(() => seen.texts.some((item) => item.type === "ready"), "ready");
    await until(() => received.some((item) => item.type === "response.create"), "greeting");

    const uplink = new Uint8Array([10, 0, 20, 0, 30, 0]);
    seen.socket.send(uplink.buffer);
    await until(() => received.some((item) => item.type === "input_audio_buffer.append"), "uplink");
    expect((received.find((item) => item.type === "input_audio_buffer.append") as { audio: string }).audio).toBe(btoa(String.fromCharCode(...uplink)));

    pending.push(JSON.stringify({ type: "response.output_audio.delta", delta: btoa(String.fromCharCode(9, 8, 7, 6)) }));
    await until(() => seen.binary.length > 0, "downlink");
    expect([...(seen.binary[0] ?? [])]).toEqual([9, 8, 7, 6]);
    pending.push(JSON.stringify({ type: "conversation.item.input_audio_transcription.updated", item_id: "i1", transcript: CALLER_WORDS }));
    pending.push(JSON.stringify({ type: "response.output_audio_transcript.delta", delta: AGENT_WORDS }));
    pending.push(JSON.stringify({ type: "input_audio_buffer.speech_started" }));
    await until(() => seen.texts.some((item) => item.type === "interrupted"), "interrupted");
    expect(seen.texts).toEqual([
      { type: "ready" },
      { type: "words", who: "caller", text: CALLER_WORDS },
      { type: "words", who: "agent", text: AGENT_WORDS },
      { type: "interrupted" },
    ]);
    seen.socket.close(1000, "hang up");
    await until(() => closed, "provider close");
  });
});

it("routes only the selected action to a paired computer after a matching browser approval", async () => {
  const room = env.COMPANIONS.getByName("household");
  const ticket = await room.issue("Call test");
  const device = await room.redeem(ticket!.code);
  const pin = "01467";
  await room.setPin(pin);
  const computer = (await workerFetch("/v0/companions/socket", {headers:{upgrade:"websocket",authorization:"Bearer " + device!.token}})).webSocket!;
  computer.accept();
  const id = "a".repeat(32);
  const calls: unknown[] = [];
  computer.addEventListener("message", e => {
    const request = JSON.parse(String(e.data));
    calls.push(request);
    computer.send(JSON.stringify({type:"result", request:request.request, output:"simulated answer"}));
  });
  computer.send(JSON.stringify({type:"inventory",servers:1, tools:2, failed:0, actions:[{id,label:"Check test lights"},{id:"b".repeat(32),label:"Disabled action"}]}));
  await expect.poll(async () => (await room.listDevices())[0]?.inventory?.actions?.length).toBe(2);
  const fake = installFakeProvider();
  const seen = await openCall();
  try {
    seen.socket.send(start({greetFirst:false, companionActions:[device!.id + "." + id]}));
    await until(() => seen.texts.some(t => t.type === "ready"), "ready");
    expect(JSON.stringify(fake.received)).toContain("Check test lights");
    expect(JSON.stringify(fake.received)).toContain("on-screen approval panel");
    expect(JSON.stringify(fake.received)).not.toContain("keypad after the tone");
    expect(JSON.stringify(fake.received)).not.toContain("Disabled action");
    const call = JSON.stringify({toolCall:{functionCalls:[{name:"companion_0", id:"abc", args:{}}]}});
    fake.send(call);
    const prompts = () => seen.texts.filter(t => t.type === "approval");
    await until(() => prompts().length === 1, "approval");
    seen.socket.send(new Uint8Array([1,2,3,4]).buffer);
    const submit = (index:number, value:string) => seen.socket.send(JSON.stringify({type:"approve",request:prompts()[index]?.request,pin:value}));
    submit(0, "00000");
    await until(() => prompts().length === 2, "retry");
    expect(calls).toEqual([]);
    expect(fake.received.some(m => m.realtimeInput)).toBe(false);
    submit(0, pin);
    submit(1, pin);
    submit(1, pin);
    fake.send(call);
    await until(() => fake.received.some(m => m.toolResponse), "tool result");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({type:"invoke",id});
    expect(JSON.stringify(fake.received)).toContain("simulated answer");
    expect(JSON.stringify([fake.received,calls])).not.toContain('"' + pin + '"');
  } finally {
    seen.socket.close();
    await room.revoke(device!.id);
    computer.close();
  }
});
