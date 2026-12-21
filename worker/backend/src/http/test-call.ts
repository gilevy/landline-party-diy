import { CallActions, actionsFor } from "../provider/companion";
import { validCompanionActions } from "../../../shared/contracts/flow";
import { agentPromptText } from "../../../shared/contracts/agent-prompt";
import { householdTimeZone, localTimeInstruction } from "../local-time";
import { DEFAULT_AGENT_LANGUAGE, isAgentLanguage, type AgentLanguage } from "../../../shared/contracts/flow";
import { geminiLiveVoice, decodeProviderData, PROVIDER_SETUP_TIMEOUT_MS } from "../provider/gemini-live";
import { createVoiceSession, openVoiceSocketWithin, type VoiceSession } from "../provider/voice";
import { aiVoiceHasKey, anyAiVoiceReady } from "../integrations/ai-voice";
import { testCallEvent, type TestCallEndReason } from "../security/redact";
import { isVoiceOf } from "../../../shared/contracts/ai-voices";
import { isAiVoiceId, type AiVoiceId } from "../../../shared/contracts/integrations";

/**
 * The dashboard's "Try it" test call: `GET /v0/test-call`, a WebSocket from the signed-in owner's browser to the AI
 * voice in use (Gemini Live, ChatGPT or xAI; provider/voice.ts), with the agent step's prompt as the editor holds it now (a draft that is not applied yet is fine). No kit is
 * involved. The protocol is in docs/GEMINI-LIVE.md, "Dashboard test call".
 *
 * A test call is never recorded. Nothing it carries is stored: no R2 object, no transcript, no call-log row. The
 * live words are sent to the browser to show and are not kept here. The only trace is one `test_call` log line with
 * how it ended and how long it lasted, and the open counter in `login_throttle` that rate-limits it.
 * The provider's key is used only by `openVoiceSocketWithin`, in the upgrade header. It never reaches the browser.
 */

/** A test call ends this long after its start message. */
export const TEST_CALL_LIMIT_MS = 5 * 60 * 1000;
/** At most this many test calls may start in `TEST_CALL_OPEN_WINDOW_MS`, across every browser of this Worker. */
export const TEST_CALL_OPEN_LIMIT = 10;
export const TEST_CALL_OPEN_WINDOW_MS = 10 * 60 * 1000;
/** The start message must arrive this soon after the socket opens. */
export const TEST_CALL_START_TIMEOUT_MS = 15_000;
/** The start message's size cap. A prompt at its 30,000-character cap is at most 120 KB of UTF-8. */
export const TEST_CALL_START_MAX_BYTES = 160 * 1024;
/** One browser audio frame: 16 kHz mono PCM16, at most 200 ms. */
export const TEST_CALL_FRAME_MAX_BYTES = 6_400;
/**
 * Caller audio is metered by a token bucket. It refills at 1.5 times real time (16 kHz x 2 bytes = 32,000 bytes a
 * second), so the long-run rate is capped there; it holds up to 3 seconds of that, so frames the browser queued
 * during a short network stall still get through when the link recovers. Audio over the bucket is dropped.
 */
export const TEST_CALL_UPLINK_BYTES_PER_SECOND = 48_000;
export const TEST_CALL_UPLINK_BURST_BYTES = 3 * TEST_CALL_UPLINK_BYTES_PER_SECOND;
/** While a call is live, the operator session is checked again this often; a session that no longer passes ends it. */
export const TEST_CALL_SESSION_CHECK_MS = 60_000;
/**
 * Test calls live at once, across the whole Worker. Every test call runs in the one `TestCallRoom` Durable Object
 * (do/test-call-room.ts), named `test-call` (`TEST_CALL_ROOM`), so this count is global, not per isolate.
 */
export const TEST_CALL_MAX_LIVE = 1;
/** The name of the one `TestCallRoom` every test call goes through. */
export const TEST_CALL_ROOM = "test-call";

/** The live-call count a `TestCallRoom` holds. A call takes the slot before its throttle check and gives it back when it ends. */
export interface TestCallSlots {
  live: number;
}
/** A words event carries at most this much text. Longer text is cut. */
const WORDS_MAX_CHARS = 2_000;
const THROTTLE_SUBJECT = "test_call:open";

export interface TestCallDeps {
  operatorOk(request: Request, env: Env): Promise<boolean>;
  throttleExceeded(env: Env, subject: string, limit: number, windowMs: number): Promise<boolean>;
  unauthorized(): Response;
  json(body: unknown, status: number): Response;
}

export interface TestCallOptions {
  limitMs?: number;
  startTimeoutMs?: number;
  setupTimeoutMs?: number;
  sessionCheckMs?: number;
}

let providedDeps: TestCallDeps | null = null;

/** api.ts passes its session check, throttle and envelopes here once, when it loads, for the TestCallRoom to use. */
export function provideTestCallDeps(deps: TestCallDeps): void {
  providedDeps = deps;
}

/** The helpers api.ts provided. It is always loaded first: index.ts, the Worker's main module, imports it. */
export function testCallDeps(): TestCallDeps {
  if (providedDeps === null) throw new Error("test call helpers not provided");
  return providedDeps;
}

/**
 * `provider` is the step's agent as the editor shows it (absent: Gemini). `voice` is one of that agent's voices, set
 * when the browser picked one to audition. Null: the agent's default (for Gemini, the Worker's `GEMINI_LIVE_VOICE`).
 */
export type TestCallStart = { companionActions?: string[]; prompt: string; language: AgentLanguage; greetFirst: boolean; provider: AiVoiceId; voice: string | null };

/** The browser's start message, checked. Null when it is not a valid start. */
export function parseTestCallStart(text: string): TestCallStart | null {
  if (new TextEncoder().encode(text).byteLength > TEST_CALL_START_MAX_BYTES) return null;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(body) || body.type !== "start") return null;
  const prompt = agentPromptText(body.prompt);
  if (prompt === undefined) return null;
  const language = body.language === undefined ? DEFAULT_AGENT_LANGUAGE : body.language;
  if (!isAgentLanguage(language)) return null;
  if (body.greetFirst !== undefined && typeof body.greetFirst !== "boolean") return null;
  if (body.provider !== undefined && !isAiVoiceId(body.provider)) return null;
  const provider: AiVoiceId = body.provider === undefined ? "gemini" : body.provider;
  if (body.voice !== undefined && body.voice !== null && !isVoiceOf(provider, body.voice)) return null;
  const voice = body.voice === undefined || body.voice === null ? null : body.voice;
  if ("companionActions" in body && !validCompanionActions(body.companionActions)) return null;
  return { ...(validCompanionActions(body.companionActions) ? {companionActions: body.companionActions} : {}), prompt, language, greetFirst: body.greetFirst !== false, provider, voice };
}

/**
 * The Worker's half: who may open a test call, and the refusals that need no room. A call that passes is handed to
 * the `TestCallRoom` Durable Object, which runs it (`acceptTestCall`). Running there, the call's CPU allowance is
 * reset by each message, as a kit's call is in its `KitPresence`, so a five-minute call fits on every Workers plan.
 */
export async function testCallRoute(request: Request, env: Env, deps: TestCallDeps): Promise<Response> {
  // A WebSocket upgrade carries no custom header, so the request header check other owner routes use cannot apply.
  // The browser always sends Origin on an upgrade: it must be this Worker's dashboard. The session cookie is then
  // checked as on every owner route.
  const origin = request.headers.get("origin");
  if (!origin || origin !== env.OPERATOR_ORIGIN) return deps.unauthorized();
  if (!(await deps.operatorOk(request, env))) return deps.unauthorized();
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return deps.json({ error: "unsupported" }, 426);
  if (!(await anyAiVoiceReady(env))) return refuse(env, "not_configured");
  if (!(await anyKitOptedIn(env))) return refuse(env, "opt_in_required");
  return env.TEST_CALL.getByName(TEST_CALL_ROOM).fetch(request);
}

/**
 * The room's half, run inside `TestCallRoom`: one call at a time, the open throttle, then the call. The request is
 * the browser's upgrade as the Worker passed it on, so the session can be checked again with its cookie.
 */
export async function acceptTestCall(
  request: Request,
  env: Env,
  deps: TestCallDeps,
  slots: TestCallSlots,
  options: TestCallOptions = {},
): Promise<Response> {
  let refusal: TestCallEndReason | null = null;
  let holdsSlot = false;
  if (slots.live >= TEST_CALL_MAX_LIVE) refusal = "busy";
  else {
    // The slot is taken before the throttle's await, so two opens at once cannot both pass the busy check.
    slots.live += 1;
    holdsSlot = true;
    // Counted at the upgrade, before the start message: a socket that never sends one still uses an open. That is
    // deliberate (fail-safe): a page that opens and drops sockets cannot get around the limit.
    // If the throttle cannot be read (a D1 error), the call is refused, and the slot is still given back by
    // `call.end` below: a throw here must not leave the room answering `busy` to every later open.
    try {
      if (await deps.throttleExceeded(env, THROTTLE_SUBJECT, TEST_CALL_OPEN_LIMIT, TEST_CALL_OPEN_WINDOW_MS)) refusal = "rate_limited";
    } catch {
      refusal = "provider_error";
    }
  }
  const { client, call } = openPair(env, options, holdsSlot ? slots : null);
  if (refusal !== null) call.end(refusal);
  else call.listen(request, deps);
  return new Response(null, { status: 101, webSocket: client });
}

/** A refusal the Worker gives itself: the browser gets one `ended` frame, then the socket closes. */
function refuse(env: Env, reason: TestCallEndReason): Response {
  const { client, call } = openPair(env, {}, null);
  call.end(reason);
  return new Response(null, { status: 101, webSocket: client });
}

function openPair(env: Env, options: TestCallOptions, slots: TestCallSlots | null): { client: WebSocket; call: TestCall } {
  const pair = new WebSocketPair();
  const client = pair[0];
  const browser = pair[1];
  browser.accept();
  return { client, call: new TestCall(env, browser, options, slots) };
}

/** The owner has confirmed their provider's terms on at least one phone (the per-phone AI switch). */
async function anyKitOptedIn(env: Env): Promise<boolean> {
  const row = await env.CONFIG_DB.prepare("SELECT 1 AS yes FROM kit WHERE ai_opt_in = 1 LIMIT 1").first<{ yes: number }>();
  return row !== null;
}

class TestCall {
  private ended = false;
  private started = false;
  private ready = false;
  private startedAt = 0;
  private actions?: CallActions;
  private provider: WebSocket | null = null;
  private voice: VoiceSession | null = null;
  private greetFirst = true;
  private readonly timers: ReturnType<typeof setTimeout>[] = [];
  private readonly intervals: ReturnType<typeof setInterval>[] = [];
  private uplinkTokens = TEST_CALL_UPLINK_BURST_BYTES;
  private uplinkRefilledAt = Date.now();
  private blobChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly env: Env,
    private readonly browser: WebSocket,
    private readonly options: TestCallOptions,
    /** The room's count while this call holds a slot; null once given back, or for a call that never took one. */
    private slots: TestCallSlots | null,
  ) {}

  listen(request: Request, deps: TestCallDeps): void {
    try {
      // Browser audio as ArrayBuffers, which need no await to read.
      this.browser.binaryType = "arraybuffer";
    } catch {
      // Not settable here. Blobs are read in order below.
    }
    this.timers.push(
      setTimeout(() => {
        if (!this.started) this.end("bad_request");
      }, this.options.startTimeoutMs ?? TEST_CALL_START_TIMEOUT_MS),
    );
    this.browser.addEventListener("message", (event) => {
      try {
        this.onBrowser(event.data);
      } catch {
        this.end("provider_error");
      }
    });
    this.browser.addEventListener("close", () => this.end("hung_up"));
    this.browser.addEventListener("error", () => this.end("hung_up"));
    // The session was checked at the upgrade. Signing out (or the session expiring) ends a call within a minute.
    const check = setInterval(() => {
      void deps
        .operatorOk(request, this.env)
        .then((ok) => {
          if (!ok) this.end("signed_out");
        })
        .catch(() => undefined);
    }, this.options.sessionCheckMs ?? TEST_CALL_SESSION_CHECK_MS);
    this.intervals.push(check);
  }

  end(reason: TestCallEndReason): void {
    if (this.ended) return;
    this.ended = true;
    for (const timer of this.timers) clearTimeout(timer);
    for (const interval of this.intervals) clearInterval(interval);
    if (this.slots) {
      this.slots.live = Math.max(0, this.slots.live - 1);
      this.slots = null;
    }
    if (reason !== "hung_up") this.sendJson({ type: "ended", reason });
    try {
      this.browser.close(1000, "ended");
    } catch {
      // Already closed.
    }
    if (this.provider) {
      try {
        this.provider.close(1000, "ended");
      } catch {
        // Already closed.
      }
    }
    this.actions?.close();
    this.provider = null;
    this.voice = null;
    testCallEvent(reason, this.started ? Date.now() - this.startedAt : 0);
  }

  private onBrowser(data: unknown): void {
    if (this.ended) return;
    if (typeof data === "string") {
      if (!this.started) {
        const start = parseTestCallStart(data);
        if (start === null) {
          this.end("bad_request");
          return;
        }
        void this.begin(start).catch(() => this.end("provider_error"));
        return;
      }
      if (this.actions && data.length <= 160) {
        try {
          const body = JSON.parse(data);
          if (body?.type === "approve" && typeof body.request === "string" && (body.pin === null || typeof body.pin === "string")) {
            void this.actions.submit(body.request, body.pin).catch(() => this.end("provider_error"));
          }
        } catch { /* Ignore invalid control frames. */ }
      }
      if (data.length <= 64 && isStop(data)) this.end("hung_up");
      return;
    }
    if (typeof Blob !== "undefined" && data instanceof Blob) {
      // Only when the runtime ignored binaryType. Read in order, so frames reach Google in the order they came.
      this.blobChain = this.blobChain.then(async () => this.onUplink(new Uint8Array(await data.arrayBuffer()))).catch(() => undefined);
      return;
    }
    const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null;
    if (bytes) this.onUplink(bytes);
  }

  /** One frame of caller audio: 16 kHz mono PCM16. Dropped before Google is ready, when malformed, or over the rate. */
  private onUplink(bytes: Uint8Array): void {
    if (this.ended || !this.ready || !this.provider || !this.voice) return;
    if (bytes.byteLength === 0 || bytes.byteLength % 2 !== 0 || bytes.byteLength > TEST_CALL_FRAME_MAX_BYTES) return;
    const now = Date.now();
    this.uplinkTokens = Math.min(
      TEST_CALL_UPLINK_BURST_BYTES,
      this.uplinkTokens + ((now - this.uplinkRefilledAt) * TEST_CALL_UPLINK_BYTES_PER_SECOND) / 1000,
    );
    this.uplinkRefilledAt = now;
    if (bytes.byteLength > this.uplinkTokens) return;
    this.uplinkTokens -= bytes.byteLength;
    if (this.actions?.muted) return;
    try {
      for (const message of this.voice.callerAudio(bytes)) this.provider.send(message);
    } catch {
      // The provider closed in the same moment. Its close handler ends the call.
    }
  }

  private async begin(start: TestCallStart): Promise<void> {
    this.started = true;
    this.startedAt = Date.now();
    this.greetFirst = start.greetFirst;
    this.timers.push(setTimeout(() => this.end("time_limit"), this.options.limitMs ?? TEST_CALL_LIMIT_MS));
    // The AI is told the local date and time, as on a real call.
    const local = localTimeInstruction(Date.now(), await householdTimeZone(this.env));
    // The page may have gone while the Worker looked things up: open nothing for it.
    if (this.ended) return;
    // The step's own agent. Its key is checked here, because the open route could not know which one the step uses.
    const inUse = start.provider;
    const hasKey = await aiVoiceHasKey(this.env, inUse);
    if (this.ended) return;
    if (!hasKey) {
      this.end("not_configured");
      return;
    }
    const actions = await actionsFor(this.env, start.companionActions);
    if (this.ended) return;
    const setup = createVoiceSession(inUse, this.env, {
      actions,
      prompt: `${start.prompt}\n\n${local}`,
      transcribe: true,
      language: start.language,
      voice: start.voice ?? (inUse === "gemini" ? geminiLiveVoice(this.env) : null),
    });
    if (!setup.ok) {
      this.end("provider_error");
      return;
    }
    const opened = await openVoiceSocketWithin(inUse, this.env, PROVIDER_SETUP_TIMEOUT_MS);
    if (this.ended) {
      if (opened.ok) closeQuietly(opened.socket);
      return;
    }
    if (!opened.ok) {
      this.end(opened.error === "not_configured" ? "not_configured" : "provider_error");
      return;
    }
    const provider = opened.socket;
    this.provider = provider;
    if (actions.length) this.actions = new CallActions(this.env, inUse, actions, {
      current: () => !this.ended && this.provider === provider,
      send: message => { try { provider.send(JSON.stringify(message)); } catch { this.end("provider_error"); } },
      confirm: async prompt => { this.sendJson({type:"approval", ...prompt}); return true; },
      clear: () => this.sendJson({type:"approval_end"}),
      providerFailure: () => this.end("provider_error"),
    });
    if (start.companionActions && actions.length < start.companionActions.length) this.sendJson({type:"actions_unavailable"});
    this.voice = setup.session;
    provider.addEventListener("message", (event) => {
      void this.onProvider(provider, event.data).catch(() => this.end("provider_error"));
    });
    provider.addEventListener("close", () => {
      if (this.provider === provider) this.end("provider_error");
    });
    provider.addEventListener("error", () => {
      if (this.provider === provider) this.end("provider_error");
    });
    for (const message of setup.session.setupMessages) provider.send(message);
    this.timers.push(
      setTimeout(() => {
        if (!this.ready) this.end("provider_error");
      }, this.options.setupTimeoutMs ?? PROVIDER_SETUP_TIMEOUT_MS),
    );
  }

  private async onProvider(source: WebSocket, data: unknown): Promise<void> {
    if (this.ended || this.provider !== source) return;
    const text = await decodeProviderData(data);
    if (text === null || this.ended || this.provider !== source) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    const voice = this.voice;
    if (!voice) return;
    if (this.ready) this.actions?.event(parsed);
    const read = voice.read(parsed);
    // Shown in the browser only. Never stored or logged.
    const words = read.words;
    if (words.caller !== null) this.sendJson({ type: "words", who: "caller", text: words.caller.slice(0, WORDS_MAX_CHARS) });
    if (words.agent !== null) this.sendJson({ type: "words", who: "agent", text: words.agent.slice(0, WORDS_MAX_CHARS) });
    switch (read.frame.kind) {
      case "handshake_observed":
        if (this.ready) return;
        this.ready = true;
        this.sendJson({ type: "ready" });
        if (this.greetFirst) {
          try {
            for (const message of voice.greetingMessages()) source.send(message);
          } catch {
            // The provider closed in the same moment. Its close handler ends the call.
          }
        }
        return;
      case "barge_in_stop_playback":
        // While a request is open the caller is not heard, and xAI's reply naming the request must not be cut off.
        if (this.actions?.muted) return;
        this.sendJson({ type: "interrupted" });
        return;
      case "auth_failed":
      case "provider_error":
      case "provider_going_away":
        this.end("provider_error");
        return;
      case "output_audio":
        if (!this.ready || this.actions?.modelMuted) return;
        for (const chunk of read.pcm) {
          const even = chunk.byteLength % 2 === 0 ? chunk : chunk.subarray(0, chunk.byteLength - 1);
          if (even.byteLength === 0) continue;
          try {
            this.browser.send(even);
          } catch {
            // The browser left. Its close handler ends the call.
          }
        }
        return;
      default:
        return;
    }
  }

  private sendJson(message: Record<string, unknown>): void {
    try {
      this.browser.send(JSON.stringify(message));
    } catch {
      // The browser left. Its close handler ends the call.
    }
  }
}

function isStop(text: string): boolean {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) && parsed.type === "stop";
  } catch {
    return false;
  }
}

function closeQuietly(socket: WebSocket): void {
  try {
    socket.close(1000, "ended");
  } catch {
    // Already closed.
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
