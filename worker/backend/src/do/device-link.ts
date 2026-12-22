import { CallActions, actionsFor } from "../provider/companion";
import { promptBodyForCall } from "../../../shared/contracts/agent-prompt";
import {
  agentStepLanguage,
  FLOW_SCHEMA_VERSION,
  snapshotFlow,
  type AgentLanguage,
  SPEECH_ANSWER_MAX_MS,
  type AgentStep,
  type FlowRevision,
  type GatherStep,
  type HangupStep,
  type TextStep,
  type WebhookStep,
} from "../../../shared/contracts/flow";
import { endUnansweredRing } from "../../../shared/contracts/group";
import {
  applyDeviceHangup,
  clearRingOnly,
  expirePresence,
  hangup,
  observePresence,
  offerRing,
  offhook,
  providerSetupObserved,
  type KitMachineState,
} from "../../../shared/contracts/presence";
import {
  DEVICE_AUDIO_FRAME_MAX_BYTES,
  DOWNLINK_FRAME_MAX_BYTES,
  DOWNLINK_QUEUE_FRAMES,
  DOWNLINK_RATE_HZ,
  isFirmwareVersion,
  parseDeviceMessage,
  pcmDurationMs,
  WIRE_SEQ_MAX_EXCLUSIVE,
  type DeviceMessage,
  type ServerMessage,
} from "../../../shared/contracts/realtime";
import { ROOM_FILTER_DEFAULT, firmwareTakesRoomFilter, firmwareTakesUpdates, isRoomFilter } from "../../../shared/contracts/firmware";
import { emergencyTarget, parseExtraEmergencyNumbers, validateFlow } from "../../../shared/schema/flow";
import {
  buildSetupMessage,
  geminiLiveVoice,
  decodeProviderData,
  enqueueAudio,
  mayOpenProvider,
  PROVIDER_SETUP_TIMEOUT_MS,
  USAGE_COUNT_KEYS,
  type UsageCounts,
} from "../provider/gemini-live";
import { createVoiceSession, openVoiceSocketWithin, type VoiceSession } from "../provider/voice";
import type { AiVoiceId } from "../../../shared/contracts/integrations";
import { QUIET_PEAK, agentHeard, callerFrame, newCallerTurnGuard, pcmPeak, type CallerTurnGuard } from "../provider/caller-turn-guard";
import { finishCapture, startCapture, type CallRecorder } from "../capture";
import { aiVoiceHasKey } from "../integrations/ai-voice";
import { stepAgent } from "../../../shared/contracts/ai-voices";
import {
  closeOpenCallLog,
  newCallLogId,
  openCallLog,
  recordCallLog,
  type CallDirection,
  type CallKind,
  type CallOutcome,
} from "../call-log";
import {
  TRANSCRIPT_OBJECT_NAME,
  collectWords,
  createTranscriptCollector,
  serializeTranscript,
  transcriptDocument,
  type TranscriptCollector,
} from "../transcript";
import { POST_CALL_QUEUE_MAX, improveCallTranscript } from "../post-call-transcript";
import { recordOperational } from "../retention";
import { walkFrom, type FlowAnswer, type SayStep, type SpokenStep, type Walk } from "../flow-runner";
import { agendaForAi, agendaSpeech, readStepAgenda, stepTimeZone, type Agenda } from "../integrations/google-calendar";
import { synthesizeSpeech, ttsConfigured } from "../speech/tts";
import { DtmfListener, VoiceListener, transcribeAnswer } from "../speech/answer";
import {
  accepts,
  agentCallFlow,
  acceptPrompt,
  announcement,
  answerCall,
  answerFrom,
  cancelOpenCalls,
  closeCall,
  goodbyeWords,
  hearEither,
  heardBy,
  mayStillRing,
  questionPrompt,
  questionWords,
  saveAnswer,
  sharesNow,
  unclear,
  wantsStop,
  type AgentCallPlan,
  type CallEnd,
  type CallNotes,
  type CallResult,
  type CallStatus,
  type EitherListener,
  type Heard,
} from "../agents/calls";
import { FunctionCalls, StopListener, conversationPrompt, keepNote, phoneVoice, voiceFunctions } from "../agents/conversation";
import { pauseAgent } from "../agents/grants";
import { CANNOT_LEAVE, MESSAGE_QUIET_MS, MESSAGE_START_MS, messageTurn, openMessage, pinQuestion, pinTurn, type MessagePlan } from "../agents/handset";
import {
  CANNOT_CONNECT,
  askAgent,
  connectingWords,
  liveFunctions,
  liveStep,
  markLive,
  openLive,
  startLive,
  type LivePlan,
  type LiveReply,
  type LiveRequest,
} from "../agents/live";
import { messagePlayed, waitingMessages } from "../agents/messages";
import { sendStepTexts } from "../step-texts";
import { sendStepWebhooks } from "../step-webhooks";
import { answeredAlarm } from "../alarms";
import { householdTimeZone, localTimeInstruction } from "../local-time";
import {
  contentFreeEvent,
  duplicateCredentialWarning,
  kitLinkEvent,
  type KitLinkEvent,
  postCallTranscriptEvent,
  providerDiagnostic,
  providerSessionMetrics,
} from "../security/redact";
import { authorizeDeviceKit, sha256Hex } from "../../../shared/contracts/auth";
import { CONTRACT_REVISION, CONTRACT_VERSION } from "../../../shared/contracts/version";

const ID = /^[a-z][a-z0-9_]{1,63}$/;
const CONTROL_LIMIT = 30;
const CONTROL_WINDOW_MS = 10_000;
const UPLINK_BYTE_BUDGET = 48_000;
const MEDIA_DESCRIPTORS_PER_SECOND = 150;
const PROVIDER_OPEN_LIMIT = 6;
const PROVIDER_OPEN_WINDOW_MS = 60_000;
// Kits ping every 20 s (firmware/esp/main/link_task.c PING_EVERY_MS). 65 s lets two pings in a row go missing before the
// Worker hangs up. At 30 s one late ping dropped every kit at once, and their synchronized reconnects did it again.
const PRESENCE_TTL_MS = 65_000;
const FREED_ACK_BOUND = 64;
/** Close code on a kit socket that a newer connection of the same credential replaced. */
export const SOCKET_REPLACED_CODE = 4001;
export const SOCKET_REPLACED_REASON = "replaced";
const REPLACE_WINDOW_MS = 60_000;
const REPLACE_WARN_AT = 3;
/** Further replaces in the window are refused. The socket already held stays up. */
const REPLACE_LIMIT = 10;

export interface MediaSlot {
  seq: number;
  byteLength: number;
}

export interface SocketAttachment {
  kitId: string;
  credentialGeneration: number;
  connectionId: string;
  socketEpoch: number;
  admitted: boolean;
  /** This socket's first kit_info was accepted. Later ones on the same socket are ignored; a reconnect reports again. */
  firmwareReported?: boolean;
  /** The version that kit_info reported. Decides whether this socket may be sent a `firmware_offer`. */
  firmwareVersion?: string;
  /** Set before close(4001). A socket that stays CLOSING is still listed, and is not the live one. */
  replaced?: boolean;
}

export interface BindTicket {
  ticket: number;
  intentId: string;
  socketEpoch: number;
  serverEpoch: number;
  credentialGeneration: number;
  connectionId: string;
  ws: WebSocket;
}

/** One call's log draft. `otherParty` is already masked. Never a full phone number. */
interface LiveCall {
  callId: string;
  kitId: string;
  startedAt: number;
  direction: CallDirection;
  kind: CallKind;
  otherParty: string | null;
  ready: boolean;
}

/** Times (`Date.now()`) and token counts for one provider session. Numbers only. */
export interface ProviderMetrics {
  generation: number;
  startedAt: number;
  setupSentAt?: number;
  setupAt?: number;
  /** The setup sent carried `inputAudioTranscription.languageCodes` (a recording call on a language-locked step). */
  languageHinted?: boolean;
  firstAudioAt?: number;
  usageReports: number;
  firstPromptTokenCount?: number;
  /** Length of the agent prompt sent in the setup, in code points (a count only, never the text). */
  promptChars?: number;
  /** The largest value of each count Google reported in the session. */
  peak: UsageCounts;
}

/** A personal agent's call while the phone's AI voice holds it. Kept in memory for the call only. */
interface AgentTalk {
  generation: number;
  /** The call the agent placed, or the one it was asked to join: always one of the two. */
  call: AgentCallPlan | null;
  live: LivePlan | null;
  /** When the caller was last loud enough to be talking. */
  callerLoudAt: number;
  /** The call's speech plan, for when the Worker takes the call back to say goodbye. */
  plan: SpeechPlan;
  notes: CallNotes;
  stop: StopListener;
  functions: FunctionCalls | null;
}

export interface LinkMemory {
  actions?: CallActions;
  agentTalk?: AgentTalk;
  kitId: string | null;
  connectionId: string | null;
  provider: WebSocket | null;
  /** How the live provider socket is spoken to: which AI voice it is, and its setup, audio and frame reading. */
  voice: VoiceSession | null;
  closedProvider: WebSocket | null;
  providerGeneration: number;
  minCredentialGeneration: number;
  socketEpoch: number;
  bindSerial: number;
  pendingBind: BindTicket | null;
  boundIntentId: string | null;
  downlink: MediaSlot[];
  uplink: MediaSlot[];
  freedDownlink: number[];
  /** Provider audio that is waiting for room in the four-frame window, oldest first. Never persisted. */
  pendingDownlink: Uint8Array[];
  pendingDownlinkBytes: number;
  /** Ends a caller turn that background sound keeps open (provider/caller-turn-guard.ts). Never persisted. */
  turnGuard: CallerTurnGuard;
  nextUplinkSeq: number;
  downlinkSeq: number;
  outboundAudioBytes: number;
  windowStart: number;
  controlCount: number;
  device: WebSocket | null;
  droppedProviderAudio: number;
  socketReadySent: boolean;
  mediaWindowStart: number;
  mediaCount: number;
  errorWindowStart: number;
  errorCount: number;
  uplinkWindowStart: number;
  uplinkBytesInWindow: number;
  opening: boolean;
  notifyFailed: boolean;
  /** A ring withdrawn from this kit before its offer arrived. That offer is declined when it comes. */
  withdrawnRingId: string | null;
  flowActivated: boolean;
  /** The session generation that has already been sent its greeting turn, so it is sent once. */
  greetedGeneration: number;
  /** Unsupported provider frames seen in one session: its generation, and how many. Only the first few are logged. */
  unsupportedGeneration: number;
  unsupportedCount: number;
  /** The session in progress: when setup went out and finished, its first model audio, and its token counts. Never persisted. */
  providerMetrics: ProviderMetrics | null;
  lastCredentialCheckAt: number;
  /** Ticket restored for this alarm, captured after pending state is rebuilt. */
  alarmTicket: BindTicket | null;
  /** The recorder of the call in progress, or null: no call, or a Worker with no capture bucket. Never persisted. */
  capture: CallRecorder | null;
  /** The call-log draft for the session in progress. Also stored on the kit state so a wake can finish it. */
  call: LiveCall | null;
  /** The off-hook in progress answered a ring. The next session or refusal is an inbound call. */
  inbound: boolean;
  /** Settles when the call-log writes scheduled so far have finished or failed. Never rejects. */
  logDone: Promise<void>;
  /** The kit's firmware-version writes, chained so they land in the order the kit reported them. */
  firmwareWrites: Promise<void>;
  /**
   * The background noise filter strength an operator set through this object (0 to 100), or null: none since it
   * started, so the kit row's `room_filter` is read instead. Newer than a database read that was in flight.
   */
  roomFilter?: number | null;
  /**
   * The transcript of the call `capture` is recording, or null. Set only when the phone's switch was on at call start
   * and the provider was asked for transcription. Never persisted, never logged.
   */
  transcript: { recorder: CallRecorder; collector: TranscriptCollector; language: AgentLanguage } | null;
  /** Settles when the last ended call's recording has been stored or abandoned. */
  captureDone: Promise<void>;
  /**
   * Settles when the post-call transcription pass of every ended call so far has replaced its transcript or left it
   * alone (backend/src/post-call-transcript.ts). Kept apart from `captureDone`, so the next call's recording is never
   * held behind a model request.
   */
  postCallDone: Promise<void>;
  /** Post-call passes running or waiting in `postCallDone`. */
  postCallQueued: number;
  turn: Promise<void>;
  /** Claim for the upgrade in flight. A newer claim attaches; an older one does not. */
  acceptSerial: number;
  /** When this kit's own socket was replaced. Kept in memory so a flap can be warned without a write. */
  replaceMarks: number[];
  /** When the duplicate-credential warning was last logged. */
  duplicateWarnedAt: number;
  /**
   * The Worker's own speech for the call in progress (Say a message steps), and what follows it: the prompt Talk to AI
   * opens with, when it does. Never persisted: a wiped object ends the call (`state.speech` without this plan).
   */
  speech: SpeechPlan | null;
  /**
   * The answers given on the call in progress (Ask a question steps), oldest first. Kept for the call only, for Send to
   * a webhook and Branch steps. Never persisted, never logged.
   */
  answers: FlowAnswer[];
}

export interface SpeechPlan {
  generation: number;
  /** Audio not yet handed to the downlink, in frames the kit takes. */
  frames: Uint8Array[];
  /** The pinned revision the Worker walks on after an answer, and how often each step was reached this call. */
  flow: FlowRevision;
  visits: Map<string, number>;
  /** The question the words lead to (`then: "gather"`), or null. */
  gather: GatherStep | null;
  /** Listening for the answer: the keys pressed so far, or the spoken answer being kept. Null when not listening. */
  listener: { kind: "dtmf"; keys: DtmfListener; digits: string } | { kind: "speech"; voice: VoiceListener } | EitherListener | null;
  /** The answer is complete; the alarm finishes it. Audio after this is not heard. */
  answered: boolean;
  prompt: string;
  language: AgentLanguage;
  /** The Talk to AI step's agent (Gemini, ChatGPT or xAI). */
  provider: AiVoiceId;
  /** The Talk to AI step's own voice. Null: the agent's default (for Gemini, the Worker's `GEMINI_LIVE_VOICE`). */
  voice: string | null;
  companionActions?: string[];
  alarmLabel?: string;
  timeZone: string;
  /** Set when this is a personal agent's call: what it asks, and how far it has got. No flow runs on it. */
  agentCall: AgentCallPlan | null;
  /** Set while the call is on a Leave a message for an agent step. `gather` is then that step's PIN or message. */
  message: MessagePlan | null;
  /** Set while the call is on a Connect to my agent step. */
  live: LivePlan | null;
  /** The personal agents' messages still to play, one at a time, before `rest`. The first is playing now. */
  messages: MessageAudio[];
  /** The phone's own words, for after the messages. */
  rest: Uint8Array[];
  /** Whether the caller spoke during this message: the phone drops the sound it holds then, so some was not heard. */
  spokenOver: VoiceListener;
  /** This message is being played a second time. */
  repeated: boolean;
}

interface MessageAudio {
  id: string;
  frames: Uint8Array[];
}

/** How long after the phone has taken the last frame of the Worker's speech the call goes on: its play buffer's length. */
export const SPEECH_TAIL_MS = 800;
/**
 * The handset PIN step. The model asks for the PIN in its own voice; the Worker then plays only tones.
 * [hertz, milliseconds] parts: the ready tone, a pip per digit, and a low double beep before a retry.
 */
const PIN_READY: Array<[number, number]> = [[800, 100], [1100, 100]];
const PIN_PIP: Array<[number, number]> = [[800, 30]];
const PIN_RETRY: Array<[number, number]> = [[400, 150], [0, 100], [400, 150], [0, 500]];
/** A key dialed with no PIN request open (no ready tone was played): one long low tone. The digit goes nowhere. */
const PIN_REFUSED: Array<[number, number]> = [[300, 250]];
// During confirmation no new audio joins the queue. Moving frames into flight preserves the
// total, so only real acknowledgements make progress.
export async function waitForPinPlayback(outstanding: () => number, active: () => boolean, durationMs = 0) {
  const earliest = Date.now() + durationMs;
  const cap = Date.now() + 120_000;
  let stalled = Date.now() + 30_000;
  let remaining = outstanding();
  while (remaining) {
    if (!active() || Date.now() >= cap || Date.now() >= stalled) return false;
    await new Promise(resolve => setTimeout(resolve, 50));
    const next = outstanding();
    if (next < remaining) stalled = Date.now() + 30_000;
    remaining = next;
  }
  if (!active()) return false;
  // Acknowledgements confirm receipt, not speaker playback. Allow for the kit's play buffer.
  await new Promise(resolve => setTimeout(resolve, Math.max(SPEECH_TAIL_MS, earliest - Date.now())));
  return active();
}
/** How long one Say a message step may take to be made into audio before the call is refused instead. */
export const SPEECH_SYNTH_TIMEOUT_MS = 8_000;
/** The most Say a message steps spoken before Talk to AI or the end, as the dashboard offers. */
export const SAYS_BEFORE_MAX = 4;

/** The most Read my calendar steps before Talk to AI or the end. The dashboard offers one. */
export const CALENDAR_STEPS_MAX = 2;
/** How long the Read my calendar steps of one call may take to read Google Calendar before they say it could not. */
export const CALENDAR_READ_TIMEOUT_MS = 6_000;

interface ReadAgenda {
  agenda: Agenda;
  /** The zone the step's day was read in: the household's, or the calendar's own when the household has none. */
  zone: string;
}

/** Each Read my calendar step's events, read together and given up on after `CALENDAR_READ_TIMEOUT_MS`. */
async function readAgendas(env: Env, steps: readonly SpokenStep[], timeZone: string): Promise<Map<string, ReadAgenda>> {
  const calendars = steps.flatMap((step) => (step.type === "calendar" ? [step] : []));
  const out = new Map<string, ReadAgenda>();
  if (calendars.length === 0) return out;
  const now = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), CALENDAR_READ_TIMEOUT_MS);
  });
  const readOne = async (step: Extract<SpokenStep, { type: "calendar" }>): Promise<ReadAgenda> => {
    const zone = await stepTimeZone(env, step, timeZone);
    return { agenda: await readStepAgenda(env, step, zone, now), zone };
  };
  try {
    const read = await Promise.race([Promise.all(calendars.map(readOne)), late]);
    calendars.forEach((step, index) => out.set(step.id, read?.[index] ?? { agenda: { ok: false, problem: "unreachable" }, zone: timeZone }));
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  return out;
}

/** `synthesizeSpeech`, given up on after `SPEECH_SYNTH_TIMEOUT_MS`, so a stuck model does not hold the phone ringing. */
async function synthesizeInTime(env: Env, text: string, cache = true): Promise<Awaited<ReturnType<typeof synthesizeSpeech>> | { ok: false; error: "timeout" }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<{ ok: false; error: "timeout" }>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, error: "timeout" }), SPEECH_SYNTH_TIMEOUT_MS);
  });
  try {
    return await Promise.race([synthesizeSpeech(env, text, { cache }), late]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** The personal agents' messages waiting for this phone, made into audio together. One that cannot be made waits on. */
async function speakMessages(env: Env, kitId: string): Promise<MessageAudio[]> {
  const out: MessageAudio[] = [];
  if (!ttsConfigured(env)) return out;
  const waiting = await waitingMessages(env, kitId);
  const made = await Promise.all(waiting.map((message) => Promise.all(message.words.map((text) => synthesizeInTime(env, text, false)))));
  waiting.forEach((message, index) => {
    const parts = (made[index] ?? []).flatMap((part) => (part.ok ? [part.audio] : []));
    if (parts.length !== message.words.length) return;
    out.push({ id: message.id, frames: parts.flatMap((audio) => splitEven(new Uint8Array(audio))) });
  });
  return out;
}

/** Initial construction only. A wipe of a live object must keep that object's `turn`. */
export function emptyLinkMemory(): LinkMemory {
  return {
    kitId: null,
    connectionId: null,
    provider: null,
    voice: null,
    closedProvider: null,
    providerGeneration: 0,
    minCredentialGeneration: 0,
    socketEpoch: 1,
    bindSerial: 0,
    pendingBind: null,
    boundIntentId: null,
    downlink: [],
    uplink: [],
    freedDownlink: [],
    pendingDownlink: [],
    pendingDownlinkBytes: 0,
    turnGuard: newCallerTurnGuard(),
    nextUplinkSeq: 0,
    downlinkSeq: 0,
    outboundAudioBytes: 0,
    windowStart: 0,
    controlCount: 0,
    device: null,
    droppedProviderAudio: 0,
    socketReadySent: false,
    mediaWindowStart: 0,
    mediaCount: 0,
    errorWindowStart: 0,
    errorCount: 0,
    uplinkWindowStart: 0,
    uplinkBytesInWindow: 0,
    opening: false,
    notifyFailed: false,
    withdrawnRingId: null,
    flowActivated: false,
    greetedGeneration: 0,
    unsupportedGeneration: 0,
    unsupportedCount: 0,
    providerMetrics: null,
    lastCredentialCheckAt: 0,
    alarmTicket: null,
    capture: null,
    call: null,
    inbound: false,
    logDone: Promise.resolve(),
    firmwareWrites: Promise.resolve(),
    transcript: null,
    captureDone: Promise.resolve(),
    postCallDone: Promise.resolve(),
    postCallQueued: 0,
    turn: Promise.resolve(),
    acceptSerial: 0,
    replaceMarks: [],
    duplicateWarnedAt: 0,
    speech: null,
    answers: [],
  };
}

export interface DeviceHost {
  env: Env;
  memory: LinkMemory;
  gate(kitId: string): { ok: true; state: KitMachineState } | { ok: false };
  write(kitId: string, state: KitMachineState): void;
  sockets(): WebSocket[];
  acceptWebSocket(ws: WebSocket): void;
  serialize(ws: WebSocket, attachment: SocketAttachment): void;
  attachment(ws: WebSocket): unknown;
  setAlarm(when: number): Promise<void>;
  deleteAlarm(): Promise<void>;
  getAlarm(): Promise<number | null>;
  /** Keeps a call-log write alive after the call has moved on. Optional so a host without it still drops nothing synchronously. */
  waitUntil?(promise: Promise<unknown>): void;
}

type CallError = Extract<ServerMessage, { type: "error" }>["error"];

function socketError(error: "unauthorized" | "unsupported" | "rate_limited" | "directory_unavailable", status: number): Response {
  return json({ contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, error }, status);
}

/**
 * The bearer again, inside the kit object. The Worker has already accepted it. A missing, revoked,
 * or stale-generation credential stops here, before any socket is closed.
 */
async function presentedCredential(
  host: DeviceHost,
  request: Request,
  kitId: string,
  generation: number,
): Promise<"issued" | "withdrawn" | "unavailable"> {
  const header = request.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
  if (token.length < 32 || token.length > 128) return "withdrawn";
  const supplied = request.headers.get("x-yy-kit");
  if (supplied && authorizeDeviceKit(kitId, supplied) === "deny") return "withdrawn";
  try {
    const hash = await sha256Hex(token);
    const row = await host.env.CONFIG_DB.prepare(
      "SELECT kit_id, revoked_at, generation FROM kit_credential WHERE secret_hash = ?",
    )
      .bind(hash)
      .first<{ kit_id: string; revoked_at: string | null; generation: number }>();
    if (!row || row.revoked_at || row.kit_id !== kitId || row.generation !== generation) return "withdrawn";
    return "issued";
  } catch {
    return "unavailable";
  }
}

function recentReplaces(host: DeviceHost): number[] {
  const now = Date.now();
  const marks = (host.memory.replaceMarks ?? []).filter((at) => now - at < REPLACE_WINDOW_MS);
  host.memory.replaceMarks = marks;
  return marks;
}

function noteSocketReplace(host: DeviceHost, kitId: string, lingering: number): void {
  const marks = recentReplaces(host);
  marks.push(Date.now());
  host.memory.replaceMarks = marks;
  const warnedAt = host.memory.duplicateWarnedAt ?? 0;
  if (marks.length >= REPLACE_WARN_AT && Date.now() - warnedAt >= REPLACE_WINDOW_MS) {
    host.memory.duplicateWarnedAt = Date.now();
    duplicateCredentialWarning(kitId, marks.length, REPLACE_WINDOW_MS, lingering);
  }
}

function loadFlap(host: DeviceHost, state: KitMachineState): void {
  if (Array.isArray(state.replaceMarks)) {
    host.memory.replaceMarks = state.replaceMarks.filter((at) => typeof at === "number" && Number.isFinite(at));
  }
  if (typeof state.duplicateWarnedAt === "number") host.memory.duplicateWarnedAt = state.duplicateWarnedAt;
}

function generationCurrent(host: DeviceHost, kitId: string, generation: number): boolean {
  const gate = host.gate(kitId);
  if (!gate.ok) return false;
  return generation >= gate.state.minCredentialGeneration && generation >= host.memory.minCredentialGeneration;
}

/** A frame or close for a socket this kit has already replaced. `state` is the row already read for this turn. */
function frameIsStale(attached: SocketAttachment | null, state: KitMachineState | null): boolean {
  if (!attached) return false;
  if (attached.replaced) return true;
  return Boolean(state?.connectionId && state.connectionId !== attached.connectionId);
}

/** Point memory back at the connection the row says is current, after a stale turn overwrote it. */
function adoptCurrentConnection(host: DeviceHost, state: KitMachineState | null): void {
  if (!state?.connectionId) return;
  if (host.memory.connectionId === state.connectionId) return;
  host.memory.connectionId = state.connectionId;
  const live = liveSockets(host).find((socket) => attachmentOf(host, socket)?.connectionId === state.connectionId) ?? null;
  host.memory.device = live;
  if (live) {
    const attached = attachmentOf(host, live);
    if (attached) host.memory.socketEpoch = attached.socketEpoch;
  }
}

/**
 * Ends whatever the previous socket left behind. A live provider session goes through the usual
 * end, once, as `device_reconnected`. Anything after the first await is skipped when a newer
 * upgrade now owns the object, so this one cannot clear that connection.
 */
async function releasePreviousConnection(host: DeviceHost, kitId: string, serial: number, replacing: boolean): Promise<void> {
  const admitted = host.gate(kitId);
  if (!admitted.ok) return;
  const hadProvider = Boolean(host.memory.provider);
  if (host.memory.provider) {
    // The kit came back on a new socket while a provider session for its old one was still open. That session is
    // ended here, once and through the usual path, so no later alarm finds it half-closed and reports it again.
    // Done only for a kit whose credential has just been accepted: a refused socket ends nothing.
    const stale = host.memory.providerGeneration;
    if (admitted.state.session?.generation === stale) {
      await endBoundSession(host, kitId, stale, "provider_failure", "provider_unavailable", { reason: "device_reconnected" });
    } else {
      logSessionClosed(host, stale, "device_reconnected");
      closeProvider(host, stale);
    }
  }
  if (host.memory.acceptSerial !== serial) return;
  // Any call the old socket had is over.
  endCapture(host);
  host.memory.closedProvider = null;
  host.memory.device = null;
  host.memory.pendingBind = null;
  host.memory.provider = null;
  // The voice session holds the prompt and the caller's words; let it go with the provider.
  host.memory.actions?.close();
  host.memory.actions = undefined;
  endLive(host);
  host.memory.agentTalk = undefined;
  host.memory.voice = null;
  const gate = host.gate(kitId);
  if (!gate.ok) return;
  let state = gate.state;
  let changed = false;
  if (state.session) {
    // The old socket is gone and this object has no provider for that session (a wake, or the
    // provider was already dropped). Finish the log row before hangup, or it stays open until
    // the sweep and is then marked failed with the sweep's clock.
    if (!hadProvider) logSessionClosed(host, state.session.generation, "device_reconnected");
    settleCall(host, kitId, state, "provider_failure");
    const ended = hangup(state, state.session.generation);
    ended.state.flowActivated = false;
    ended.state.closedIntentIds = [];
    ended.state.callLog = null;
    if (ended.state.pendingAttempt) ended.state.pendingAttempt = null;
    state = ended.state;
    changed = true;
  } else if (state.closedIntentIds?.length || state.pendingAttempt) {
    if (state.closedIntentIds?.length) state.closedIntentIds = [];
    if (state.pendingAttempt) state.pendingAttempt = null;
    changed = true;
  }
  if (replacing && state.ring) {
    // The replaced socket's close does not run this. End the ring here, or the new connection
    // inherits an offer it was never sent and the next offer is busy.
    const ring = state.ring;
    state = endUnansweredRing(state).state;
    noteProvider(host, "ring_no_answer");
    noteRing(host, kitId, ring);
    changed = true;
  }
  if (changed) host.write(kitId, state);
}

export async function acceptDeviceSocket(request: Request, host: DeviceHost): Promise<Response> {
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
    return socketError("unsupported", 426);
  }
  const kitId = request.headers.get("x-yy-verified-kit");
  const credentialGeneration = Number(request.headers.get("x-yy-credential-generation") ?? "");
  if (!kitId || !ID.test(kitId) || !Number.isInteger(credentialGeneration) || credentialGeneration < 1) {
    return socketError("unauthorized", 401);
  }
  // Credential and generation before any close. A stranger, or a stale generation, must not evict a live socket.
  const admitted = host.gate(kitId);
  if (!admitted.ok) return socketError("unauthorized", 401);
  if (credentialGeneration < admitted.state.minCredentialGeneration || credentialGeneration < host.memory.minCredentialGeneration) {
    return socketError("unauthorized", 401);
  }
  const presented = await presentedCredential(host, request, kitId, credentialGeneration);
  if (presented === "unavailable") return socketError("directory_unavailable", 503);
  if (presented !== "issued") return socketError("unauthorized", 401);
  // A revoke can raise the floor while that read was in flight. Check again before any close.
  if (!generationCurrent(host, kitId, credentialGeneration)) return socketError("unauthorized", 401);
  const checked = host.gate(kitId);
  if (!checked.ok) return socketError("unauthorized", 401);
  loadFlap(host, checked.state);

  const listed = [...host.sockets()];
  const live = liveSockets(host);
  // Presence still fresh with no socket listed: the last socket went away without a close reaching this object
  // (most likely a Cloudflare restart of the object). A clean or lost close would have expired presence.
  const unrecordedDrop = listed.length === 0 && checked.state.presence === "fresh";
  if (live.length > 0 && recentReplaces(host).length >= REPLACE_LIMIT) {
    return socketError("rate_limited", 429);
  }

  const serial = (host.memory.acceptSerial ?? 0) + 1;
  host.memory.acceptSerial = serial;
  const connectionId = crypto.randomUUID();
  const replacing = live.length > 0;
  if (replacing) {
    // Logged here, where the old socket is closed, so an accept that fails below still leaves the record. Only a link
    // that was up counts: a socket left CLOSING by a presence expiry was already logged as expired.
    if (checked.state.presence === "fresh" || checked.state.session) noteKitLink(host, kitId, "kit_link_replaced");
    // Published before the close, so the old socket's close handler sees a different connection and leaves.
    // The replaced flag stays on the attachment: a socket that never finishes closing is still listed, and is not live.
    host.memory.connectionId = connectionId;
    host.memory.device = null;
    host.memory.pendingBind = null;
    for (const socket of listed) {
      const attached = attachmentOf(host, socket);
      if (attached) host.serialize(socket, { ...attached, replaced: true });
      try {
        socket.close(SOCKET_REPLACED_CODE, SOCKET_REPLACED_REASON);
      } catch {
        // Already closed.
      }
    }
  }
  await releasePreviousConnection(host, kitId, serial, replacing);
  if (host.memory.acceptSerial !== serial) return socketError("rate_limited", 429);

  const gate = host.gate(kitId);
  if (!gate.ok || !generationCurrent(host, kitId, credentialGeneration)) return socketError("unauthorized", 401);
  const opened = observePresence(gate.state);
  opened.state.presenceDeadline = Date.now() + PRESENCE_TTL_MS;
  opened.state.connectionId = connectionId;
  opened.state.replaceMarks = host.memory.replaceMarks;
  if (host.memory.duplicateWarnedAt > 0) opened.state.duplicateWarnedAt = host.memory.duplicateWarnedAt;
  host.write(kitId, opened.state);
  await scheduleAlarm(host, kitId);
  if (host.memory.acceptSerial !== serial) return socketError("rate_limited", 429);
  if (!generationCurrent(host, kitId, credentialGeneration)) return socketError("unauthorized", 401);
  if (unrecordedDrop) noteKitLink(host, kitId, "kit_link_unrecorded_drop");
  if (replacing) {
    noteSocketReplace(host, kitId, listed.length - live.length);
    const marked = host.gate(kitId);
    if (marked.ok) {
      marked.state.replaceMarks = host.memory.replaceMarks;
      marked.state.duplicateWarnedAt = host.memory.duplicateWarnedAt;
      marked.state.connectionId = connectionId;
      host.write(kitId, marked.state);
    }
  }

  const pair = new WebSocketPair();
  const client = pair[0];
  const server = pair[1];
  if (!client || !server) {
    return socketError("unsupported", 500);
  }
  host.memory.kitId = kitId;
  host.memory.connectionId = connectionId;
  host.memory.socketEpoch = 1;
  host.memory.socketReadySent = false;
  host.memory.device = server;
  host.memory.flowActivated = false;
  host.memory.pendingBind = null;
  host.memory.boundIntentId = null;
  host.memory.provider = null;
  host.memory.actions?.close();
  host.memory.actions = undefined;
  endLive(host);
  host.memory.agentTalk = undefined;
  host.memory.voice = null;
  host.memory.controlCount = 0;
  host.memory.windowStart = 0;
  host.memory.mediaCount = 0;
  host.memory.mediaWindowStart = 0;
  host.memory.errorCount = 0;
  host.memory.errorWindowStart = 0;
  host.memory.uplinkBytesInWindow = 0;
  host.memory.uplinkWindowStart = 0;
  flushMedia(host);
  host.acceptWebSocket(server);
  host.serialize(server, { kitId, credentialGeneration, connectionId, socketEpoch: 1, admitted: false });
  return new Response(null, { status: 101, webSocket: client });
}

function enqueueTurn(host: DeviceHost, work: () => Promise<void>): Promise<void> {
  const run = host.memory.turn.then(work, work);
  host.memory.turn = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export async function onDeviceMessage(ws: WebSocket, message: string | ArrayBuffer, host: DeviceHost): Promise<void> {
  await enqueueTurn(host, () => handleDeviceMessage(ws, message, host));
}

async function handleDeviceMessage(ws: WebSocket, message: string | ArrayBuffer, host: DeviceHost): Promise<void> {
  // A frame queued behind one that closed this socket (a refused hello, say) gets no answer at all.
  if (ws.readyState !== WebSocket.OPEN) return;
  const peeked = attachmentOf(host, ws);
  const opened = peeked ? host.gate(peeked.kitId) : null;
  const known = opened?.ok ? opened.state : null;
  if (frameIsStale(peeked, known)) {
    try {
      ws.close(SOCKET_REPLACED_CODE, SOCKET_REPLACED_REASON);
    } catch {
      // Already closed.
    }
    return;
  }
  const attached = rehydrate(host, ws, known);
  const kitId = attached?.kitId ?? null;
  if (!kitId || !attached) {
    ws.close(1008, "unauthorized");
    return;
  }
  if (!opened || !opened.ok || credentialStale(host, attached, opened.state)) {
    ws.close(1008, "revoked");
    return;
  }
  const gate = opened;
  restorePending(host, kitId);
  if ((gate.state.droppedProviderAudio ?? 0) > host.memory.droppedProviderAudio) {
    host.memory.droppedProviderAudio = gate.state.droppedProviderAudio ?? 0;
  }
  if (gate.state.flowActivated) host.memory.flowActivated = true;
  if (typeof gate.state.bindSerial === "number") host.memory.bindSerial = Math.max(host.memory.bindSerial, gate.state.bindSerial);
  if (typeof message !== "string") {
    await onDeviceAudio(ws, kitId, message, host);
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(message);
  } catch {
    if (allowError(host)) sendError(ws, host, gate.state, "unsupported", "attempt", false, null);
    return;
  }
  const device = parseDeviceMessage(parsed);
  if (!device.ok) {
    const hello = Boolean(parsed && typeof parsed === "object" && (parsed as { type?: string }).type === "hello");
    if (hello) {
      // Same order as every other connection error: socket_ready first, then the terminal error, then close.
      sendSocketReady(ws, host, gate.state);
      sendError(ws, host, gate.state, "unsupported", "connection", true, null);
      ws.close(1008, "unsupported");
      return;
    }
    if (allowError(host)) {
      sendError(ws, host, gate.state, device.error === "payload_too_large" ? "payload_too_large" : "unsupported", "attempt", false, null);
    }
    return;
  }
  const receiptEpoch = host.memory.socketEpoch;
  const terminal = device.message.type === "hangup" || device.message.type === "cancel";
  const descriptor = device.message.type === "audio_in";
  if (!terminal && !descriptor && device.message.type !== "ack" && !allowControl(host)) {
    if (allowError(host)) {
      sendError(ws, host, gate.state, "rate_limited", "attempt", false, {
        ...blankAttempt(),
        socketEpoch: receiptEpoch,
        nonce: device.message.type === "ping" ? device.message.nonce : null,
      });
    }
    return;
  }
  const directory =
    device.message.type === "hello" ||
    device.message.type === "offhook" ||
    Date.now() - host.memory.lastCredentialCheckAt > 5_000;
  if (directory) {
    host.memory.lastCredentialCheckAt = Date.now();
    if ((await enforceDirectory(host, kitId, ws, attached)) === "stopped") return;
  }
  const current = host.gate(kitId);
  const liveAttachment = attachmentOf(host, ws);
  const currentState = current.ok ? current.state : null;
  if (liveAttachment && frameIsStale(liveAttachment, currentState)) {
    adoptCurrentConnection(host, currentState);
    try {
      ws.close(SOCKET_REPLACED_CODE, SOCKET_REPLACED_REASON);
    } catch {
      // Already closed.
    }
    return;
  }
  if (!current.ok || !liveAttachment || credentialStale(host, liveAttachment, current.state)) {
    ws.close(1008, "revoked");
    return;
  }
  if (descriptor && !allowMedia(host)) {
    if (allowError(host)) sendError(ws, host, current.state, "rate_limited", "attempt", false, blankAttempt());
    return;
  }
  sendSocketReady(ws, host, current.state);
  switch (device.message.type) {
    case "digit":
      if (current.state.session?.providerReady) host.memory.actions?.digit(device.message.digit);
      else if (current.state.speech?.listenUntil !== undefined && ["dtmf", "either"].includes(host.memory.speech?.listener?.kind ?? "")) {
        hearAnswer(host, kitId, new Uint8Array(), device.message.digit);
      }
      return;
    case "hello":
      if (device.message.credentialGeneration !== liveAttachment.credentialGeneration || device.message.contractRevision !== CONTRACT_REVISION) {
        sendError(ws, host, current.state, "unsupported", "connection", true, null);
        ws.close(1008, "unsupported");
        return;
      }
      host.serialize(ws, { ...liveAttachment, admitted: true });
      return;
    case "kit_info":
      // Only the first one on a connection whose hello was admitted. Anything else is ignored: it is display data
      // only. The write runs after this turn so an offhook right behind it is never held up by the database.
      if (liveAttachment.admitted && !liveAttachment.firmwareReported) {
        host.serialize(ws, { ...liveAttachment, firmwareReported: true, firmwareVersion: device.message.firmwareVersion });
        recordFirmwareVersion(host, kitId, device.message.firmwareVersion);
        // Firmware that takes updates counts this, and nothing else, as proof that its hello was admitted.
        if (firmwareTakesUpdates(device.message.firmwareVersion)) {
          send(ws, { v: 0, type: "kit_info_ok", firmwareVersion: device.message.firmwareVersion });
        }
        // Right behind kit_info_ok, which is what makes the kit take it: the background noise filter strength.
        if (firmwareTakesRoomFilter(device.message.firmwareVersion)) sendRoomFilterOnConnect(host, kitId, ws);
      }
      return;
    case "firmware_status":
      // Only from a kit that said what it runs on this connection. Saved for the dashboard; changes nothing else.
      if (liveAttachment.admitted && liveAttachment.firmwareReported) recordFirmwareStatus(host, kitId, device.message);
      return;
    case "ping": {
      const next = observePresence(current.state);
      next.state.presenceDeadline = Date.now() + PRESENCE_TTL_MS;
      host.write(kitId, next.state);
      send(ws, {
        v: 0,
        type: "pong",
        nonce: device.message.nonce,
        ...(device.message.nonce === "yy_rotary_v1" ? {rotary: true as const} : {}),
        connectionId: host.memory.connectionId ?? "",
        socketEpoch: receiptEpoch,
        serverEpoch: next.state.serverEpoch,
      });
      sendStatus(ws, next.state);
      // Never moves the alarm past an earlier deadline (ring timeout, session watch, pending bind).
      await scheduleAlarm(host, kitId);
      return;
    }
    case "offhook":
      if (!liveAttachment.admitted) {
        sendError(ws, host, current.state, "unsupported", "connection", true, { intentId: device.message.intentId });
        ws.close(1008, "unsupported");
        return;
      }
      if (
        device.message.socketEpoch === undefined &&
        host.memory.pendingBind?.intentId !== device.message.intentId &&
        (host.memory.socketEpoch > 1 || host.memory.pendingBind)
      ) {
        sendError(ws, host, current.state, "stale_generation", "attempt", false, { ...blankAttempt(), intentId: device.message.intentId });
        return;
      }
      await onOffhook(ws, kitId, device.message.intentId, device.message.socketEpoch, host);
      return;
    case "cancel":
      await localHangup(ws, kitId, host, null, "cancel", device.message.socketEpoch);
      return;
    case "hangup":
      await localHangup(ws, kitId, host, device.message.generation ?? null, "hook", device.message.socketEpoch);
      return;
    case "audio_in":
      if (current.state.flowActivated) host.memory.flowActivated = true;
      if (!uplinkAdmitted(host, current.state)) {
        if (allowError(host)) sendError(ws, host, current.state, "unsupported", "attempt", false, blankAttempt());
        return;
      }
      reserveUplink(ws, host, current.state, device.message.seq, device.message.byteLength);
      return;
    case "ack":
      if (
        device.message.ref === "audio_out" &&
        device.message.seq !== undefined &&
        device.message.generation === current.state.session?.generation
      ) {
        releaseAck(host, device.message.seq);
        // Credit came back: audio that was waiting for room goes out now.
        drainDownlink(host, ws);
        if (host.memory.speech) feedSpeech(host, kitId, ws);
      }
      return;
    default:
      sendError(ws, host, current.state, "unsupported", "attempt", false, blankAttempt());
  }
}

/**
 * Saves the firmware version a `kit_info` on an admitted connection reported, for the dashboard's kit card. Display only: a failed write
 * (for example a database without migration 0018) never affects the connection.
 */
function recordFirmwareVersion(host: DeviceHost, kitId: string, version: string): void {
  const reportedAt = new Date().toISOString();
  deferFirmwareWrite(
    host,
    () => host.env.CONFIG_DB.prepare("UPDATE kit SET firmware_version = ?, firmware_reported_at = ? WHERE kit_id = ?").bind(version, reportedAt, kitId).run(),
    "firmware_version_not_saved",
  );
}

/** Queues a display-only D1 write behind the earlier ones, after this turn. A failed write records `failure`. */
function deferFirmwareWrite(host: DeviceHost, run: () => Promise<unknown>, failure: string): void {
  const write = async () => {
    try {
      await run();
    } catch {
      await recordOperational(host.env.CONFIG_DB, failure).catch(() => undefined);
    }
  };
  try {
    const next = (host.memory.firmwareWrites ?? Promise.resolve()).then(write, write);
    host.memory.firmwareWrites = next;
    host.waitUntil?.(next);
  } catch {
    // Display data only: a write that could not be scheduled is dropped.
  }
}

/**
 * Saves the latest `firmware_status` for the dashboard (migration 0020). A failure or rollback is also counted as an
 * operational event, with no version or kit in it.
 */
function recordFirmwareStatus(host: DeviceHost, kitId: string, status: Extract<DeviceMessage, { type: "firmware_status" }>): void {
  const at = new Date().toISOString();
  deferFirmwareWrite(
    host,
    async () => {
      await host.env.CONFIG_DB.prepare(
        "UPDATE kit SET firmware_update_version = ?, firmware_update_state = ?, firmware_update_reason = ?, firmware_update_at = ? WHERE kit_id = ?",
      )
        .bind(status.version, status.state, status.reason, at, kitId)
        .run();
      if (status.state === "failed" || status.state === "rolled_back" || status.state === "refused") {
        await recordOperational(host.env.CONFIG_DB, `firmware_update_${status.state}`);
      }
    },
    "firmware_status_not_saved",
  );
}

/** The kit row's `room_filter`: the default when it is NULL or the row is gone, `fallback` when it cannot be read. */
async function storedRoomFilter(host: DeviceHost, kitId: string, fallback: number = ROOM_FILTER_DEFAULT): Promise<number> {
  try {
    const row = await host.env.CONFIG_DB.prepare("SELECT room_filter FROM kit WHERE kit_id = ?").bind(kitId).first<{ room_filter: number | null }>();
    return isRoomFilter(row?.room_filter) ? row.room_filter : ROOM_FILTER_DEFAULT;
  } catch {
    return fallback;
  }
}

/** True while `ws` is this kit's open, admitted, current connection, on firmware that takes `audio_settings`. */
function roomFilterSocket(host: DeviceHost, kitId: string, ws: WebSocket): boolean {
  const attached = attachmentOf(host, ws);
  return (
    ws.readyState === WebSocket.OPEN &&
    attached !== null &&
    attached.admitted &&
    attached.replaced !== true &&
    firmwareTakesRoomFilter(attached.firmwareVersion) &&
    generationCurrent(host, kitId, attached.credentialGeneration)
  );
}

/**
 * Sends the kit its background noise filter strength on a new connection. The database read runs after this turn,
 * so an offhook right behind kit_info is never held up by it. A strength an operator set meanwhile wins over the
 * read. Display-free and best effort: a socket that closed in between is simply not sent anything.
 */
function sendRoomFilterOnConnect(host: DeviceHost, kitId: string, ws: WebSocket): void {
  const task = (async () => {
    const stored = await storedRoomFilter(host, kitId);
    const roomFilter = host.memory.roomFilter ?? stored;
    if (!roomFilterSocket(host, kitId, ws)) return;
    try {
      send(ws, { v: 0, type: "audio_settings", roomFilter });
    } catch {
      // Closed in the same moment. The next connection gets it.
    }
  })();
  try {
    host.waitUntil?.(task);
  } catch {
    // Best effort.
  }
}

/**
 * Operator change of the background noise filter strength: sent now if the kit is connected on firmware that takes
 * it, and remembered for its later connections. The caller has already saved it to the kit row. What is sent is read
 * back from the kit row inside this kit's turn, not taken from the request, so two saves racing each other always
 * leave the kit on what the database ended with.
 */
export async function sendDeviceRoomFilter(
  host: DeviceHost,
  kitId: string,
  roomFilter: number,
): Promise<{ ok: true; delivered: boolean } | { ok: false; error: "unauthorized" }> {
  let result: { ok: true; delivered: boolean } | { ok: false; error: "unauthorized" } = { ok: false, error: "unauthorized" };
  await enqueueTurn(host, async () => {
    const gate = host.gate(kitId);
    if (!gate.ok) return;
    const stored = await storedRoomFilter(host, kitId, roomFilter);
    host.memory.roomFilter = stored;
    roomFilter = stored;
    const socket = liveSockets(host).find((ws) => roomFilterSocket(host, kitId, ws)) ?? null;
    if (!socket) {
      result = { ok: true, delivered: false };
      return;
    }
    try {
      send(socket, { v: 0, type: "audio_settings", roomFilter });
      result = { ok: true, delivered: true };
    } catch {
      result = { ok: true, delivered: false };
    }
  });
  return result;
}

/**
 * Operator update for one kit: sends `firmware_offer` on the kit's admitted socket. Only to a socket whose kit_info
 * reported firmware that takes updates (FIRMWARE_OTA_SINCE): older firmware would count the message as malformed.
 * The kit decides when it is safe to install and reports with `firmware_status`.
 */
export async function offerDeviceFirmware(
  host: DeviceHost,
  kitId: string,
  version: string,
  sizeBytes: number,
  grant: { credentialGeneration: number; expiresAt: number },
): Promise<{ ok: true; reported: string } | { ok: false; error: "unauthorized" | "offline" | "not_reported" | "firmware_too_old"; reported?: string }> {
  let result: { ok: true; reported: string } | { ok: false; error: "unauthorized" | "offline" | "not_reported" | "firmware_too_old"; reported?: string } = {
    ok: false,
    error: "unauthorized",
  };
  await enqueueTurn(host, async () => {
    const gate = host.gate(kitId);
    if (!gate.ok) return;
    const socket = liveSockets(host).find((ws) => attachmentOf(host, ws)?.admitted === true) ?? null;
    const attached = socket ? attachmentOf(host, socket) : null;
    if (!socket || !attached || gate.state.presence !== "fresh") {
      result = { ok: false, error: "offline" };
      return;
    }
    if (!attached.firmwareReported || !attached.firmwareVersion) {
      result = { ok: false, error: "not_reported" };
      return;
    }
    if (!firmwareTakesUpdates(attached.firmwareVersion)) {
      result = { ok: false, error: "firmware_too_old", reported: attached.firmwareVersion };
      return;
    }
    // The kit downloads with the credential it is connected with: the grant names that generation.
    if (attached.credentialGeneration !== grant.credentialGeneration) {
      result = { ok: false, error: "offline" };
      return;
    }
    // Right before sending: still this open, admitted connection, and its credential not revoked meanwhile.
    if (
      socket.readyState !== WebSocket.OPEN ||
      attached.replaced === true ||
      !generationCurrent(host, kitId, attached.credentialGeneration)
    ) {
      result = { ok: false, error: "offline" };
      return;
    }
    try {
      send(socket, { v: 0, type: "firmware_offer", version, sizeBytes });
    } catch {
      result = { ok: false, error: "offline" };
      return;
    }
    // The download grant only once the offer is out, in this kit's turn, so two offers for one kit never interleave
    // and an offer that was never sent leaves no grant at all. One grant per offered version: a later offer (one the
    // kit may refuse as busy) never takes away the grant of a version it is already downloading. A kit that asks
    // before this write lands gets 404 and asks again (esp/main/ota.c). If the write fails, the request fails and the
    // kit's download fails with it: nothing is left half done.
    await host.env.CONFIG_DB.prepare(
      `INSERT INTO firmware_grant (kit_id, version, credential_generation, expires_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (kit_id, version) DO UPDATE SET credential_generation = excluded.credential_generation,
         expires_at = excluded.expires_at`,
    )
      .bind(kitId, version, grant.credentialGeneration, grant.expiresAt)
      .run();
    noteProvider(host, "firmware_update_offered");
    result = { ok: true, reported: attached.firmwareVersion };
  });
  return result;
}

/** How a kit's socket ended, as the runtime reported it. `error` is a transport error with no close frame. */
export type DeviceCloseInfo = { code?: number; wasClean?: boolean; error?: boolean };

export async function onDeviceClose(host: DeviceHost, ws: WebSocket, info: DeviceCloseInfo = {}): Promise<void> {
  await enqueueTurn(host, () => onDeviceCloseBody(host, ws, info));
}

/**
 * A clean close frame from the kit (1000 normal, 1001 going away), the kit's answer to the Worker's own refusal
 * (1008 policy: revoked, unauthorized, unsupported; 4001 stale frame), or a link that died under it.
 */
export function deviceCloseEvent(info: DeviceCloseInfo): "kit_link_closed" | "kit_link_refused" | "kit_link_lost" {
  if (info.error || info.wasClean === false) return "kit_link_lost";
  if (info.code === 1000 || info.code === 1001) return "kit_link_closed";
  if (info.code === 1008 || info.code === SOCKET_REPLACED_CODE) return "kit_link_refused";
  return "kit_link_lost";
}

async function onDeviceCloseBody(host: DeviceHost, ws: WebSocket, info: DeviceCloseInfo): Promise<void> {
  const attached = attachmentOf(host, ws);
  if (!attached) return;
  // A replaced socket can stay listed while it is CLOSING. Its close must not expire presence or ignore the new socket's close.
  if (attached.replaced) return;
  if (host.memory.connectionId && attached.connectionId !== host.memory.connectionId) return;
  const gate = host.gate(attached.kitId);
  if (!gate.ok) return;
  if (gate.state.connectionId && attached.connectionId !== gate.state.connectionId) return;
  if (liveSockets(host).some((socket) => socket !== ws)) return;
  if (host.memory.pendingBind && host.memory.pendingBind.connectionId !== attached.connectionId) return;
  host.memory.pendingBind = null;
  let state = gate.state;
  closeAgentCall(host, state.pendingAttempt?.agentCall, "ended", "failed");
  // Stale presence with no call means the Worker already hung up (presence expiry, logged there). Only a close
  // the kit or the network started is logged here.
  if (state.presence === "fresh" || state.session) noteKitLink(host, attached.kitId, deviceCloseEvent(info), info.code);
  state.flowActivated = false;
  if (state.session) {
    // The kit's socket went away with a call up. The call ends with it.
    logSessionClosed(host, state.session.generation, "device_closed");
    endCapture(host);
    settleCall(host, attached.kitId, state, "device_closed");
    closeProvider(host, state.session.generation);
    keepMessageCutShort(host, attached.kitId);
    hearCallCutShort(host);
    flushMedia(host);
    state = hangup(state, state.session.generation).state;
    state.flowActivated = false;
  }
  if (state.presence === "fresh") state = expirePresence(state).state;
  const ring = state.ring;
  if (ring) {
    // A kit without a socket cannot ring. The ring ends as no-answer now instead of staying "offered".
    state = endUnansweredRing(state).state;
    noteProvider(host, "ring_no_answer");
    noteRing(host, attached.kitId, ring);
  }
  host.write(attached.kitId, state);
  await scheduleAlarm(host, attached.kitId).catch(() => undefined);
}

export async function onSetupAlarm(host: DeviceHost, kitId: string): Promise<void> {
  await onSetupAlarmBody(host, kitId);
}

async function onSetupAlarmBody(host: DeviceHost, kitId: string): Promise<void> {
  try {
    await runAlarm(host, kitId);
  } catch {
    await recoverFailedAlarm(host, kitId);
  }
}

/**
 * The alarm threw. A session already stored is ended through the usual path. A call that had started
 * (`memory.call`) but was not stored yet is settled, so the open row is not left for the sweep and a
 * second `failed` row is not written beside it. Only an attempt that never started gets `noteUnplaced`.
 */
export async function recoverFailedAlarm(host: DeviceHost, kitId: string): Promise<void> {
  const gate = host.gate(kitId);
  const socket = liveSockets(host)[0];
  const ticket = host.memory.alarmTicket;
  const pending = Boolean(gate.ok && socket && ticket && host.memory.pendingBind?.ticket === ticket.ticket);
  if (gate.ok && gate.state.session) {
    await endBoundSession(host, kitId, gate.state.session.generation, "provider_failure", "provider_unavailable");
  } else if (gate.ok && host.memory.call) {
    settleCall(host, kitId, gate.state, "provider_failure");
  } else if (pending && gate.ok) {
    noteUnplaced(host, kitId, {
      kind: placedKind(host, "ai"),
      outcome: "failed",
      otherParty: host.memory.inbound ? null : "AI",
    });
  }
  if (pending && gate.ok && socket && ticket) {
    closeOwned(host, gate.state, socket, ticket, "refused", "provider_unavailable");
  }
}

async function runAlarm(host: DeviceHost, kitId: string): Promise<void> {
  host.memory.kitId = kitId;
  const socket = liveSockets(host)[0];
  if (socket) rehydrate(host, socket);
  restorePending(host, kitId);
  host.memory.alarmTicket = host.memory.pendingBind;
  if (host.memory.pendingBind) {
    await finishPendingBind(host, kitId);
    return;
  }
  const socketForCredential = liveSockets(host)[0];
  const attached = socketForCredential ? attachmentOf(host, socketForCredential) : null;
  if ((await enforceDirectory(host, kitId, socketForCredential ?? null, attached)) === "stopped") return;
  const gate = host.gate(kitId);
  if (!gate.ok) return;
  let state = gate.state;
  if (state.session && state.speech?.generation === state.session.generation) {
    // The Worker is speaking: no AI is expected yet. A wiped object has lost the words, and ends the call.
    if (state.speech.finishAt !== undefined && Date.now() >= state.speech.finishAt) {
      await finishSpeech(host, kitId, state);
      return;
    }
    if (state.speech.listenUntil !== undefined && Date.now() >= state.speech.listenUntil) {
      await finishListening(host, kitId, state);
      return;
    }
    if (host.memory.speech?.generation !== state.session.generation) {
      await endBoundSession(host, kitId, state.session.generation, "provider_failure", "provider_unavailable", { reason: "speech_lost" });
      return;
    }
  } else if (state.session && !state.session.agentReady && !host.memory.provider && !host.memory.opening) {
    await endBoundSession(host, kitId, state.session.generation, "provider_failure", "provider_unavailable", { reason: "provider_missing" });
    return;
  }
  if (state.session?.providerReady && !host.memory.provider) {
    await endBoundSession(host, kitId, state.session.generation, "provider_failure", "provider_unavailable", { reason: "provider_missing" });
    return;
  }
  if (state.session && !state.session.agentReady && host.memory.provider) {
    const started = state.providerFrom ?? state.sessionStartedAt ?? Date.now();
    if (Date.now() >= started + PROVIDER_SETUP_TIMEOUT_MS) {
      await endBoundSession(host, kitId, state.session.generation, "provider_failure", "provider_unavailable", { reason: "setup_timeout" });
      return;
    }
  }
  if (state.ring?.deadline !== undefined && Date.now() >= state.ring.deadline) {
    expireRing(host, kitId, state, "no_answer");
    const after = host.gate(kitId);
    if (!after.ok) return;
    state = after.state;
  }
  if (!state.session && state.presence === "fresh" && state.presenceDeadline !== undefined && Date.now() >= state.presenceDeadline) {
    host.write(kitId, expirePresence(state).state);
    // With no socket listed, the last one went away without its close reaching this object.
    noteKitLink(host, kitId, liveSockets(host).length > 0 ? "kit_link_expired" : "kit_link_unrecorded_drop");
    for (const socket of host.sockets()) {
      try {
        socket.close(1000, "presence");
      } catch {
        // Already closed.
      }
    }
    return;
  }
  if (
    state.session &&
    state.sessionStartedAt !== undefined &&
    state.maxDurationMs !== undefined &&
    Date.now() >= state.sessionStartedAt + state.maxDurationMs
  ) {
    // An agent's conversation is told its time is up, rather than cut off. The goodbye has a limit of its own.
    const plan = takeAgentTalk(host, kitId, state);
    if (plan) {
      state.maxDurationMs += GOODBYE_MAX_MS;
      host.write(kitId, state);
      await scheduleAlarm(host, kitId);
      deferLog(host, () => sayAgentGoodbye(host, kitId, plan, "time_limit"));
      return;
    }
    await endBoundSession(host, kitId, state.session.generation, "policy", "duration_exceeded");
    return;
  }
  await scheduleAlarm(host, kitId);
}

/** How many `unsupported_frame` lines one session may log. The rest are counted and reported when it ends. */
const UNSUPPORTED_LOG_LIMIT = 5;

/**
 * The one line that says a provider session ended, and why. Every ending goes through here: the server ending a
 * call (endBoundSession), the kit hanging up, and the kit's socket closing. If the session logged its limit of
 * unsupported frames, the line says how many more there were.
 */
function logSessionClosed(host: DeviceHost, generation: number, reason: string, detail: { closeCode?: unknown; frame?: unknown } = {}): void {
  const over = host.memory.unsupportedGeneration === generation ? host.memory.unsupportedCount - UNSUPPORTED_LOG_LIMIT : 0;
  providerDiagnostic("provider_session_closed", reason, { ...detail, suppressed: over > 0 ? over : undefined });
  if (host.memory.unsupportedGeneration === generation) {
    host.memory.unsupportedGeneration = 0;
    host.memory.unsupportedCount = 0;
  }
  logSessionMetrics(host, generation);
}

function metricsFor(host: DeviceHost, generation: number): ProviderMetrics | null {
  const metrics = host.memory.providerMetrics;
  return metrics !== null && metrics.generation === generation ? metrics : null;
}

/** Keeps the token counts a frame reported. Nothing else in the frame is read. */
function noteUsage(host: DeviceHost, generation: number, reported: UsageCounts | null): void {
  const metrics = metricsFor(host, generation);
  const counts = metrics ? reported : null;
  if (!metrics || !counts) return;
  metrics.usageReports += 1;
  if (metrics.firstPromptTokenCount === undefined && counts.promptTokenCount !== undefined) {
    metrics.firstPromptTokenCount = counts.promptTokenCount;
  }
  for (const key of USAGE_COUNT_KEYS) {
    const value = counts[key];
    if (value !== undefined && value > (metrics.peak[key] ?? -1)) metrics.peak[key] = value;
  }
}

/** The session's metrics line, once, and only for a session whose setup went out to the provider. */
function logSessionMetrics(host: DeviceHost, generation: number): void {
  const metrics = metricsFor(host, generation);
  if (!metrics) return;
  host.memory.providerMetrics = null;
  if (metrics.setupSentAt === undefined) return;
  const since = (at: number | undefined) => (at === undefined ? undefined : Math.max(0, at - metrics.startedAt));
  providerSessionMetrics({
    setupSentMs: since(metrics.setupSentAt),
    promptChars: metrics.promptChars,
    setupMs: since(metrics.setupAt),
    firstAudioMs: since(metrics.firstAudioAt),
    usageReports: metrics.usageReports,
    firstPromptTokenCount: metrics.firstPromptTokenCount,
    ...metrics.peak,
  });
}

/**
 * One content-free line when a setup that carried `inputAudioTranscription.languageCodes` ends before Google's
 * `setupComplete`. Google documents the field, but gemini-3.8-live accepting it has not been seen on a real call;
 * this line makes a refusal plain in the log (docs/GEMINI-LIVE.md, "Caller transcription language"). Logged at
 * most once per session; nothing of the call is in it beyond the close code.
 */
function noteHintedSetupRefused(host: DeviceHost, generation: number, closeCode?: unknown): void {
  const metrics = metricsFor(host, generation);
  if (!metrics?.languageHinted || metrics.setupSentAt === undefined || metrics.setupAt !== undefined) return;
  metrics.languageHinted = false;
  providerDiagnostic("provider_setup_refused", "transcription_language_hint", { closeCode });
}

/** The log's word for a session ending, when the caller has nothing more exact to say. */
function endReason(reason: "local" | "provider_failure" | "policy", error: CallError): string {
  if (reason === "local") return "local";
  switch (error) {
    case "duration_exceeded":
    case "seq_exhausted":
    case "directory_unavailable":
    case "unsupported":
      return error;
    case "opt_in_required":
      return "consent_withdrawn";
    case "provider_auth_failed":
      return "auth_failed";
    case "unauthorized":
      return "revoked";
    default:
      return "provider_unavailable";
  }
}

export async function endBoundSession(
  host: DeviceHost,
  kitId: string,
  generation: number,
  reason: "local" | "provider_failure" | "policy",
  /** Null for a call that finished as the flow meant it to: the phone is sent no error. */
  error: CallError | null,
  why: { reason: string; closeCode?: unknown; frame?: unknown } = { reason: error === null ? "completed" : endReason(reason, error) },
): Promise<void> {
  const gate = host.gate(kitId);
  if (!gate.ok || !gate.state.session || gate.state.session.generation !== generation) return;
  const session = gate.state.session;
  const intentId = host.memory.boundIntentId;
  // The one place a session's end is logged, so each ending shows once however many paths report it (a socket
  // error followed by its close arrives here twice; the second finds no session and returns above).
  logSessionClosed(host, generation, why.reason, { closeCode: why.closeCode, frame: why.frame });
  endCapture(host);
  settleCall(host, kitId, gate.state, reason);
  closeProvider(host, generation);
  keepMessageCutShort(host, kitId);
  hearCallCutShort(host);
  flushMedia(host);
  const ended = hangup(gate.state, generation);
  ended.state.flowActivated = false;
  if (intentId) rememberClosed(ended.state, intentId);
  host.memory.pendingBind = null;
  host.memory.boundIntentId = null;
  host.write(kitId, ended.state);
  const socket = currentDevice(host);
  if (socket) {
    const endedEpoch = host.memory.socketEpoch;
    try {
      bumpEpoch(host, socket);
    } catch {
      host.memory.notifyFailed = true;
    }
    try {
      send(socket, {
        v: 0,
        type: "hangup",
        reason,
        cause: "server",
        scope: "session",
        generation,
        sessionId: session.sessionId,
        serverEpoch: gate.state.serverEpoch,
        connectionId: host.memory.connectionId ?? "",
        socketEpoch: endedEpoch,
        nextSocketEpoch: endedEpoch + 1,
      });
      if (error !== null) {
        sendError(socket, host, ended.state, error, "session", false, {
          generation,
          sessionId: session.sessionId,
          intentId,
          socketEpoch: endedEpoch,
        });
      }
      sendStatus(socket, ended.state);
    } catch {
      host.memory.notifyFailed = true;
    }
  }
  noteProvider(host, "provider_session_ended");
  try {
    await armPresence(host, kitId);
  } catch {
    host.memory.notifyFailed = true;
  }
}

export async function withdrawConsent(host: DeviceHost, kitId: string): Promise<void> {
  const gate = host.gate(kitId);
  if (!gate.ok) return;
  if (gate.state.session) {
    // A call the Worker runs alone uses no AI, so the AI switch does not end it.
    if (!workerRunCall(gate.state)) await endBoundSession(host, kitId, gate.state.session.generation, "policy", "opt_in_required");
    return;
  }
  restorePending(host, kitId);
  if (host.memory.pendingBind) {
    const ticket = host.memory.pendingBind;
    closeUnbound(host, gate.state, ticket.ws, ticket.intentId, "refused", "opt_in_required");
  }
}

/**
 * A provider frame that is not acted on because it does not belong to the live call. Counted and logged the same
 * way wherever it is found: before the frame is read, after it is read, or when the kit's state cannot be reached.
 */
function dropNotCurrent(host: DeviceHost, kitId: string, state: KitMachineState | null, frame?: unknown): void {
  if (state) host.write(kitId, { ...state, ignoredLateProviderFrames: state.ignoredLateProviderFrames + 1 });
  noteProvider(host, "provider_frame_ignored");
  providerDiagnostic("provider_frame_dropped", "not_current", { frame });
}

export async function onProviderMessage(
  host: DeviceHost,
  kitId: string,
  generation: number,
  source: WebSocket | null,
  data: unknown,
): Promise<void> {
  const before = host.gate(kitId);
  if (!before.ok) return dropNotCurrent(host, kitId, null);
  if (before.state.session?.generation !== generation || source === null || host.memory.provider !== source) {
    return dropNotCurrent(host, kitId, before.state);
  }
  // Google's frames are JSON in binary WebSocket frames, which may arrive as an ArrayBuffer, a view or a Blob.
  const text = await decodeProviderData(data);
  if (text === null) {
    noteProvider(host, "provider_frame_ignored");
    providerDiagnostic("provider_frame_dropped", "decode_error");
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    noteProvider(host, "provider_frame_ignored");
    providerDiagnostic("provider_frame_dropped", "parse_error");
    return;
  }
  // Reading a Blob is an await. The call may have ended, another provider taken over, or an alarm rewritten the
  // kit's state meanwhile. Everything below works from the state as it is now, never from the one read above.
  const gate = host.gate(kitId);
  if (!gate.ok) return dropNotCurrent(host, kitId, null, parsed);
  const state = gate.state;
  const session = state.session;
  if (!session || session.generation !== generation || host.memory.provider !== source) {
    return dropNotCurrent(host, kitId, state, parsed);
  }
  // A recorded call's transcript (step 5). Read from every current frame, audio or not: one frame may carry both.
  // Only a recording session has a collector, so on any other call this does nothing. Never logged.
  const voice = host.memory.voice;
  if (!voice) return dropNotCurrent(host, kitId, state, parsed);
  if (session.providerReady) host.memory.actions?.event(parsed);
  const read = voice.read(parsed);
  const talk = host.memory.agentTalk;
  if (talk?.generation === generation && session.providerReady) {
    if (talk.stop.words(read.words, read.pcm.length > 0, read.frame.kind === "barge_in_stop_playback")) {
      stopAgentTalk(host, kitId, state);
      return;
    }
    talk.live?.notes.event(parsed);
    talk.functions?.event(parsed);
    if (read.frame.kind === "ignored_no_tool_authority") return;
  }
  // Model audio is gated by modelMuted, so xAI can finish the reply that asks for the PIN. Interruption signals stop
  // as soon as a request is open: a barge-in must not cut that reply off, and the caller is not heard meanwhile.
  const actions = host.memory.actions;
  if (read.frame.kind === "output_audio" ? actions?.modelMuted
    : ["barge_in_stop_playback", "ignored_no_tool_authority"].includes(read.frame.kind) && actions?.muted) return;
  const transcript = host.memory.transcript;
  if (transcript && transcript.recorder === host.memory.capture) collectWords(transcript.collector, read.words, Date.now());
  noteUsage(host, generation, read.usage);
  const frame = read.frame;
  // Bookkeeping frames (sessionResumptionUpdate, an empty frame, a turn boundary) are expected and do nothing.
  if (frame.kind === "noop") return;
  if (frame.kind === "unsupported_frame") {
    // Not counted as a failure and not ended on: the provider may add frame kinds. It is logged by key name only,
    // and only the first few in a session: a provider that repeats one must not fill the log.
    if (host.memory.unsupportedGeneration !== generation) {
      host.memory.unsupportedGeneration = generation;
      host.memory.unsupportedCount = 0;
    }
    host.memory.unsupportedCount += 1;
    if (host.memory.unsupportedCount <= UNSUPPORTED_LOG_LIMIT) {
      providerDiagnostic("provider_frame_dropped", "unsupported_frame", { frame: parsed });
    }
    return;
  }
  if (frame.kind === "ignored_no_tool_authority") {
    // Only CallActions above can handle a tool request. The audio adapter ignores it.
    providerDiagnostic("provider_frame_dropped", "tool_call", { frame: parsed });
    return;
  }
  const socket = currentDevice(host);
  if (frame.kind === "handshake_observed") {
    const setupMetrics = metricsFor(host, generation);
    if (setupMetrics && setupMetrics.setupAt === undefined) setupMetrics.setupAt = Date.now();
    const ready = providerSetupObserved(state, generation);
    if (host.memory.call) host.memory.call.ready = true;
    if (ready.state.callLog) ready.state.callLog.ready = true;
    // Send a text steps before Talk to AI go out once the AI is connected, never for a call that did not connect.
    const before = ready.ok ? (ready.state.beforeCall ?? null) : null;
    if (before) ready.state.beforeCall = null;
    host.write(kitId, ready.state);
    if (before) deferLog(host, () => sendStepTextsFrom(host.env, kitId, before, "agent"));
    const readySession = ready.ok ? ready.state.session : null;
    if (socket && readySession?.generation === generation) {
      sendStatus(socket, ready.state);
      await armSessionWatch(host, kitId);
      // One turn so the agent speaks first: once per session, only with a kit attached to hear it, and never if
      // the flow's agent step turned it off. Read from the flow pinned to this session, not from a second copy.
      if (readySession.pinnedFlow.greetFirst !== false && host.memory.greetedGeneration !== generation && host.memory.provider === source) {
        host.memory.greetedGeneration = generation;
        try {
          for (const message of voice.greetingMessages()) source.send(message);
        } catch {
          // The provider closed in the same moment. Its close handler ends the session.
        }
      }
    }
    return;
  }
  if (frame.kind === "barge_in_stop_playback") {
    // The caller spoke over the model. What it had not yet been sent is stale and is not delivered.
    clearPendingDownlink(host);
    return;
  }
  if (frame.kind === "auth_failed") {
    await endBoundSession(host, kitId, generation, "provider_failure", "provider_auth_failed", { reason: "auth_failed", frame: parsed });
    return;
  }
  if (frame.kind === "provider_error") {
    // The provider said it will not carry this call. End it, so the handset is not left up and silent.
    noteHintedSetupRefused(host, generation);
    await endBoundSession(host, kitId, generation, "provider_failure", "provider_unavailable", { reason: "error_frame", frame: parsed });
    return;
  }
  if (frame.kind === "provider_going_away") {
    await endBoundSession(host, kitId, generation, "provider_failure", "provider_unavailable", { reason: "going_away", frame: parsed });
    return;
  }
  if (!session.providerReady) {
    // Audio before setup has been seen is not played.
    providerDiagnostic("provider_frame_dropped", "not_ready", { frame: parsed });
    for (const chunk of read.pcm) host.memory.droppedProviderAudio += chunk.byteLength;
    if (state.droppedProviderAudio !== host.memory.droppedProviderAudio) {
      state.droppedProviderAudio = host.memory.droppedProviderAudio;
      host.write(kitId, state);
    }
    return;
  }
  const audioMetrics = metricsFor(host, generation);
  if (audioMetrics && audioMetrics.firstAudioAt === undefined) audioMetrics.firstAudioAt = Date.now();
  // The agent is answering: a caller turn the guard ended is over, and the silence in its place stops shortly.
  if (read.pcm.length > 0) agentHeard(host.memory.turnGuard);
  if (!socket) return;
  let overflowed = false;
  for (const chunk of read.pcm) {
    const frames = splitEven(chunk);
    const unused = chunk.byteLength - frames.reduce((sum, piece) => sum + piece.byteLength, 0);
    if (unused > 0) host.memory.droppedProviderAudio += unused;
    for (const piece of frames) {
      if (overflowed) {
        // The hold is full. Everything after the first frame it refused is dropped too, so what the kit does
        // play is one unbroken run rather than speech with pieces missing from the middle.
        host.memory.droppedProviderAudio += piece.byteLength;
        continue;
      }
      const queued = enqueueDownlink(host, socket, state, piece);
      if (queued === "exhausted") {
        state.droppedProviderAudio = host.memory.droppedProviderAudio;
        host.write(kitId, state);
        await endBoundSession(host, kitId, generation, "policy", "seq_exhausted");
        return;
      }
      if (queued === "overflow") overflowed = true;
      if (queued === "blocked") break;
    }
  }
  if (state.droppedProviderAudio !== host.memory.droppedProviderAudio) {
    state.droppedProviderAudio = host.memory.droppedProviderAudio;
    host.write(kitId, state);
  }
}

async function onOffhook(
  ws: WebSocket,
  kitId: string,
  intentId: string,
  socketEpoch: number | undefined,
  host: DeviceHost,
): Promise<void> {
  const gate = host.gate(kitId);
  if (!gate.ok) return;
  if (gate.state.closedIntentIds?.includes(intentId)) {
    sendError(ws, host, gate.state, "stale_generation", "attempt", false, { ...blankAttempt(), intentId });
    return;
  }
  if (socketEpoch !== undefined && socketEpoch !== host.memory.socketEpoch) {
    sendError(ws, host, gate.state, "stale_generation", "attempt", false, { ...blankAttempt(), intentId, socketEpoch });
    return;
  }
  let answeredRingId: string | null = null;
  let answeredPeers: string[] | undefined;
  let answeredAlarm: { alarmId: string; label: string } | undefined;
  let answeredAgentCall: { callId: string } | undefined;
  if (gate.state.ring) {
    const answering = host.gate(kitId);
    if (answering.ok && answering.state.ring) {
      // Off-hook on the ringing kit answers. The ringer stops locally on off-hook; no ring_cancel is sent here.
      answeredRingId = answering.state.ring.ringId;
      answeredPeers = answering.state.ring.peers;
      answeredAlarm = answering.state.ring.alarm;
      answeredAgentCall = answering.state.ring.agentCall;
      answering.state.ring = null;
      host.write(kitId, answering.state);
      noteProvider(host, "ring_answered");
    }
  }
  if (gate.state.session) {
    // The call is already up. A second off-hook is busy, not a second call, so it does not add a row.
    rememberClosed(gate.state, intentId);
    host.write(kitId, gate.state);
    sendError(ws, host, gate.state, "busy", "session", false, {
      generation: gate.state.session.generation,
      sessionId: gate.state.session.sessionId,
      intentId,
    });
    sendStatus(ws, gate.state);
    return;
  }
  if (
    host.memory.pendingBind &&
    host.memory.pendingBind.intentId === intentId &&
    host.memory.pendingBind.socketEpoch === host.memory.socketEpoch
  ) {
    return;
  }
  if (host.memory.pendingBind && host.memory.pendingBind.intentId !== intentId) {
    closeUnbound(host, gate.state, ws, host.memory.pendingBind.intentId, "refused", "unsupported", true);
  }
  const attached = attachmentOf(host, ws);
  // Set only once this off-hook is actually an attempt. An early return above leaves the previous flag alone.
  // An answered alarm is logged like the AI call it becomes, not as a call from another phone.
  host.memory.inbound = answeredRingId !== null && answeredAlarm === undefined;
  host.memory.bindSerial += 1;
  const ticket = {
    ticket: host.memory.bindSerial,
    intentId,
    socketEpoch: host.memory.socketEpoch,
    serverEpoch: gate.state.serverEpoch,
    credentialGeneration: attached?.credentialGeneration ?? 0,
    connectionId: attached?.connectionId ?? host.memory.connectionId ?? "",
    ws,
  };
  host.memory.pendingBind = ticket;
  const remembered = host.gate(kitId);
  if (remembered.ok) {
    remembered.state.pendingAttempt = {
      ticket: ticket.ticket,
      intentId: ticket.intentId,
      socketEpoch: ticket.socketEpoch,
      serverEpoch: ticket.serverEpoch,
      credentialGeneration: ticket.credentialGeneration,
      connectionId: ticket.connectionId,
      inbound: host.memory.inbound,
      ...(answeredAlarm ? { alarm: answeredAlarm } : {}),
      ...(answeredAgentCall ? { agentCall: answeredAgentCall } : {}),
    };
    remembered.state.bindSerial = ticket.ticket;
    host.write(kitId, remembered.state);
  }
  await host.setAlarm(Date.now());
  // First off-hook wins: every other outstanding ring in this kit's group is withdrawn. Not awaited inside this
  // turn: two kits answering at once would otherwise each wait on the other's turn queue.
  if (answeredRingId !== null) void cancelRingElsewhere(host, kitId, answeredRingId, answeredPeers);
}

async function finishPendingBind(host: DeviceHost, kitId: string): Promise<void> {
  const ticket = host.memory.pendingBind;
  if (!ticket) return;
  const before = host.gate(kitId);
  const alarm = before.ok ? before.state.pendingAttempt?.alarm : undefined;
  const agentCallId = before.ok ? before.state.pendingAttempt?.agentCall?.callId : undefined;
  const answeredRing = host.memory.inbound;
  // A personal agent's call runs in place of the phone's flow. One that is over already says so and hangs up: whoever
  // picked up was answering a ring, and did not ask for the phone's own flow.
  const agentCall = agentCallId ? await answerCall(host.env, agentCallId, kitId).catch(() => null) : null;
  if (agentCallId && !agentCall) closeAgentCall(host, { callId: agentCallId }, "ended", "failed");
  // Personal agents' messages come before the phone's own words, and only when someone picks up on their own: whoever
  // answers an alarm, or a ring of any kind, is answering that, and the messages wait.
  const messages = agentCallId || alarm || answeredRing ? [] : await speakMessages(host.env, kitId);
  let loaded = agentCall ? agentAssignment(agentCall) : agentCallId ? wordsOnly("Personal agent", [CALL_OVER]) : await loadAssignment(host.env, kitId, alarm?.alarmId);
  // A phone whose own flow cannot run still plays the messages that wait on it, and hangs up.
  if (messages.length > 0 && !(await canRun(host.env, loaded))) loaded = wordsOnly("Messages", []);
  // Told to the AI with its instructions: the local date and time, and that an alarm rang, when one did.
  const timeZone = await householdTimeZone(host.env);
  if (host.memory.pendingBind?.ticket !== ticket.ticket) return;
  const gate = host.gate(kitId);
  if (!gate.ok || host.memory.pendingBind?.ticket !== ticket.ticket) return;
  const ws = ticket.ws;
  if (gate.state.session) {
    if (host.memory.pendingBind?.ticket !== ticket.ticket) return;
    noteUnplaced(host, kitId, {
      kind: placedKind(host, "ai"),
      outcome: "rejected",
      otherParty: host.memory.inbound ? null : "AI",
    });
    rememberClosed(gate.state, ticket.intentId);
    host.write(kitId, gate.state);
    host.memory.pendingBind = null;
    clearPendingAttempt(host, kitId);
    const epoch = ticket.socketEpoch;
    bumpEpoch(host, ws);
    send(ws, {
      v: 0,
      type: "attempt_closed",
      intentId: ticket.intentId,
      socketEpoch: epoch,
      nextSocketEpoch: host.memory.socketEpoch,
      serverEpoch: gate.state.serverEpoch,
      connectionId: ticket.connectionId,
      reason: "refused",
    });
    sendError(ws, host, gate.state, "busy", "attempt", true, { ...blankAttempt(), intentId: ticket.intentId, socketEpoch: epoch });
    sendStatus(ws, gate.state);
    return;
  }
  if (ticket.serverEpoch !== gate.state.serverEpoch) {
    noteUnplaced(host, kitId, {
      kind: placedKind(host, "ai"),
      outcome: "rejected",
      otherParty: host.memory.inbound ? null : "AI",
    });
    return closeUnbound(host, gate.state, ws, ticket.intentId, "refused", "unauthorized");
  }
  const stillIssued = await readIssued(host, {
    kitId,
    credentialGeneration: ticket.credentialGeneration,
    connectionId: ticket.connectionId,
    socketEpoch: ticket.socketEpoch,
    admitted: true,
  });
  if (host.memory.pendingBind?.ticket !== ticket.ticket) return;
  if (stillIssued === "unavailable") {
    noteUnplaced(host, kitId, { kind: placedKind(host, "ai"), outcome: "failed", otherParty: host.memory.inbound ? null : "AI" });
    return noteRefusal(host, gate.state, ws, ticket, "directory_unavailable");
  }
  if (stillIssued === "withdrawn" || ticket.credentialGeneration < gate.state.minCredentialGeneration) {
    noteUnplaced(host, kitId, { kind: placedKind(host, "ai"), outcome: "rejected", otherParty: host.memory.inbound ? null : "AI" });
    return noteRefusal(host, gate.state, ws, ticket, "unauthorized");
  }
  if (!loaded.ok) {
    // An emergency dial target never becomes a call. The refusal is the same `not_found` as a missing flow.
    if (loaded.reason === "emergency") {
      noteUnplaced(host, kitId, { kind: "emergency", outcome: "rejected", otherParty: null, direction: "out" });
    }
    else noteUnplaced(host, kitId, { kind: placedKind(host, "phone"), outcome: "rejected" });
    return noteRefusal(host, gate.state, ws, ticket, "not_found");
  }
  // A flow that reaches the end with no Talk to AI is run by the Worker alone: its texts are sent and its Say a
  // message steps spoken, then it hangs up. It opens no AI, so it needs neither the AI switch nor a Gemini key.
  const speechOnly = loaded.speechOnly;
  const aiParty = host.memory.inbound ? null : "AI";
  if (!speechOnly && !loaded.optedIn) {
    noteUnplaced(host, kitId, { kind: placedKind(host, "ai"), outcome: "rejected", otherParty: aiParty });
    return noteRefusal(host, gate.state, ws, ticket, "opt_in_required");
  }
  // The call runs from the Talk to AI step the runner reached; texts before it are sent once the call is bound.
  const runFlow = loaded.agentStepId ? flowAt(loaded.flow, loaded.agentStepId, loaded.live) : loaded.flow;
  if (!speechOnly && (!loaded.prompt || snapshotFlow(runFlow)?.entryType !== "agent")) {
    noteUnplaced(host, kitId, { kind: placedKind(host, "phone"), outcome: "rejected" });
    return noteRefusal(host, gate.state, ws, ticket, "unsupported");
  }
  // The step's own agent must have a key. The Gemini model must be on the allowlist only when Gemini is the agent.
  const aiReady = speechOnly ? true : await aiVoiceHasKey(host.env, loaded.provider);
  if (host.memory.pendingBind?.ticket !== ticket.ticket) return;
  if (!speechOnly && !aiSetupOk(host.env, loaded.provider, loaded.prompt, loaded.language)) {
    const now = host.gate(kitId);
    if (!now.ok) return;
    noteUnplaced(host, kitId, { kind: placedKind(host, "ai"), outcome: "rejected", otherParty: aiParty });
    return noteRefusal(host, now.state, ws, ticket, "unsupported");
  }
  // Read my calendar steps read Google Calendar now, as the call is answered. A step that cannot read it says so, or
  // tells the AI so, rather than refusing a call someone has picked up.
  if (calendarCount(loaded.spokenBefore) > CALENDAR_STEPS_MAX) {
    // Read again: the AI voice read above was a wait.
    const now = host.gate(kitId);
    if (!now.ok) return;
    noteUnplaced(host, kitId, { kind: placedKind(host, "phone"), outcome: "rejected" });
    return noteRefusal(host, now.state, ws, ticket, "unsupported");
  }
  const agendas = await readAgendas(host.env, loaded.spokenBefore, timeZone);
  if (host.memory.pendingBind?.ticket !== ticket.ticket) return;
  // Read again after the wait: refusals below must not write back state from before it.
  const regated = host.gate(kitId);
  if (!regated.ok) return;
  const toAi = !speechOnly;
  const readOf = (id: string): ReadAgenda => agendas.get(id) ?? { agenda: { ok: false, problem: "unreachable" }, zone: timeZone };
  const calendarContext = loaded.spokenBefore
    .flatMap((step) => {
      if (step.type !== "calendar" || spokenAloud(step, toAi)) return [];
      const read = readOf(step.id);
      return [agendaForAi(read.agenda, step, read.zone)];
    })
    .join("\n\n");
  const prompt = calendarContext ? `${loaded.prompt}\n\n${calendarContext}` : loaded.prompt;
  // The words of each Say a message step before Talk to AI (or before the end), made into the phone's audio before the
  // call is bound, so nothing is answered that cannot be spoken. A cached step is read from the owner's own bucket.
  // A Read my calendar step's words are made fresh each call and never cached.
  const spoken: Uint8Array[] = [];
  const voiced = loaded.spokenBefore.filter((step) => spokenAloud(step, toAi));
  // `optional` words are left out when they cannot be made. Any other failure refuses the call: a personal agent's
  // question is never asked without the words that say who is asking.
  const items: { text: string; cache: boolean; optional?: boolean }[] = agentCall ? [{ text: announcement(agentCall), cache: false }] : [];
  for (const step of voiced) {
    if (step.type === "calendar") {
      const read = readOf(step.id);
      for (const text of agendaSpeech(read.agenda, step, read.zone)) items.push({ text, cache: false, optional: true });
    } else items.push({ text: step.text, cache: true });
  }
  if (loaded.gather?.promptText) items.push({ text: loaded.gather.promptText, cache: !agentCall });
  if (items.length > 0 || loaded.gather?.input === "speech") {
    if (!ttsConfigured(host.env)) {
      noteUnplaced(host, kitId, { kind: placedKind(host, "phone"), outcome: "rejected" });
      return noteRefusal(host, regated.state, ws, ticket, "not_configured");
    }
    if (loaded.saysBefore.length > SAYS_BEFORE_MAX) {
      noteUnplaced(host, kitId, { kind: placedKind(host, "phone"), outcome: "rejected" });
      return noteRefusal(host, regated.state, ws, ticket, "unsupported");
    }
    for (const item of items) {
      const made = await synthesizeInTime(host.env, item.text, item.cache);
      if (host.memory.pendingBind?.ticket !== ticket.ticket) return;
      // The calendar's words are extra: if they cannot be made into speech, the call goes on without them.
      if (!made.ok && item.optional) continue;
      if (!made.ok) {
        const now = host.gate(kitId);
        if (!now.ok) return;
        noteUnplaced(host, kitId, { kind: placedKind(host, "phone"), outcome: "failed" });
        return noteRefusal(host, now.state, ws, ticket, made.error === "tts_unconfigured" ? "not_configured" : "provider_unavailable");
      }
      spoken.push(...splitEven(new Uint8Array(made.audio)));
    }
  }
  // Read before the gate: nothing may await between the state snapshot below and the write that follows it.
  const configured = aiReady;
  const fresh = host.gate(kitId);
  if (!fresh.ok || host.memory.pendingBind?.ticket !== ticket.ticket) return;
  const opens = fresh.state.providerOpenTimes.filter((when) => Date.now() - when < PROVIDER_OPEN_WINDOW_MS);
  if (!speechOnly) {
    if (opens.length >= PROVIDER_OPEN_LIMIT) {
      noteUnplaced(host, kitId, { kind: placedKind(host, "ai"), outcome: "failed", otherParty: aiParty });
      return closeUnbound(host, fresh.state, ws, ticket.intentId, "refused", "provider_unavailable");
    }
    const openGate = mayOpenProvider({
      configured,
      optedIn: loaded.optedIn,
    });
    if (!openGate.ok) {
      const notOpted = openGate.error === "not_opted_in";
      noteUnplaced(host, kitId, { kind: placedKind(host, "ai"), outcome: "rejected", otherParty: aiParty });
      return closeUnbound(host, fresh.state, ws, ticket.intentId, "refused", notOpted ? "opt_in_required" : "not_configured");
    }
  }
  const snapshot = snapshotFlow(runFlow);
  if (!snapshot) {
    noteUnplaced(host, kitId, { kind: placedKind(host, "phone"), outcome: "rejected" });
    return closeUnbound(host, fresh.state, ws, ticket.intentId, "refused", "unsupported");
  }
  let sessionId = crypto.randomUUID();
  if (sessionId === ticket.intentId) sessionId = crypto.randomUUID();
  const generation = Math.max(fresh.state.generation, fresh.state.lastClosedGeneration) + 1;
  const occupied = offhook(fresh.state, { sessionId, generation, flow: snapshot, optedIn: loaded.optedIn });
  if (host.memory.pendingBind?.ticket !== ticket.ticket) return;
  if (!occupied.ok || !occupied.state.session) {
    noteUnplaced(host, kitId, { kind: placedKind(host, "phone"), outcome: "rejected" });
    closeUnbound(host, occupied.state, ws, ticket.intentId, "refused", "unsupported");
    return;
  }
  occupied.state.sessionStartedAt = Date.now();
  host.memory.providerMetrics = { generation, startedAt: occupied.state.sessionStartedAt, usageReports: 0, peak: {} };
  // The phone's recording switch is read here, once, and holds for this call whatever is switched later.
  endCapture(host);
  // A call the Worker runs alone is not recorded: the caller is heard by no one, and the words are the owner's own.
  host.memory.capture = speechOnly ? null : startCapture(host.env, kitId, occupied.state.sessionStartedAt);
  occupied.state.agentCall = agentCall ? { callId: agentCall.callId } : null;
  beginCall(host, kitId, occupied.state, speechOnly ? loaded.flow.name : undefined, agentCallId !== undefined);
  occupied.state.maxDurationMs = snapshot.maxDurationMs ?? 300_000;
  if (!speechOnly) occupied.state.providerOpenTimes = [...opens, Date.now()];
  occupied.state.pendingAttempt = null;
  const agentStep = loaded.flow.steps.find((step) => step.id === loaded.agentStepId);
  occupied.state.afterCall =
    agentStep?.type === "agent" && agentStep.nextStepId
      ? { flowId: loaded.flow.flowId, revision: loaded.flow.revision, stepId: agentStep.nextStepId }
      : null;
  occupied.state.beforeCall =
    !speechOnly && (loaded.textsBefore.length > 0 || loaded.webhooksBefore.length > 0) ? { flowId: loaded.flow.flowId, revision: loaded.flow.revision, stepId: loaded.flow.entryStepId } : null;
  const then = loaded.gather ? "gather" : speechOnly ? "hangup" : "agent";
  occupied.state.speech = spoken.length > 0 || messages.length > 0 || speechOnly ? { generation, then } : null;
  occupied.state.providerFrom = undefined;
  flushMedia(host);
  host.memory.answers = [];
  host.memory.speech = occupied.state.speech
    ? {
        generation,
        frames: messages[0] ? [...messages[0].frames] : spoken,
        prompt,
        language: loaded.language,
        provider: loaded.provider,
        voice: loaded.voice,
        companionActions: loaded.companionActions,
        alarmLabel: alarm?.label,
        timeZone,
        flow: loaded.flow,
        visits: loaded.visits,
        gather: loaded.gather,
        listener: null,
        answered: false,
        agentCall,
        message: loaded.message,
        live: loaded.live,
        messages,
        rest: spoken,
        spokenOver: new VoiceListener(0),
        repeated: false,
      }
    : null;
  if (speechOnly) {
    // The Worker is the other end of this call: it is connected as soon as it is bound.
    if (host.memory.call) host.memory.call.ready = true;
    if (occupied.state.callLog) occupied.state.callLog.ready = true;
  }
  host.memory.pendingBind = null;
  host.memory.boundIntentId = ticket.intentId;
  host.write(kitId, occupied.state);
  sendSocketReady(ws, host, occupied.state);
  send(ws, {
    v: 0,
    type: "hello_ok",
    sessionId: occupied.state.session.sessionId,
    generation: occupied.state.session.generation,
    intentId: ticket.intentId,
    socketEpoch: ticket.socketEpoch,
    serverEpoch: occupied.state.serverEpoch,
    connectionId: ticket.connectionId,
  });
  sendStatus(ws, occupied.state);
  host.memory.flowActivated = true;
  occupied.state.flowActivated = true;
  occupied.state.bindSerial = host.memory.bindSerial;
  host.write(kitId, occupied.state);
  send(ws, {
    v: 0,
    type: "flow_assigned",
    flowId: snapshot.flowId,
    revision: snapshot.revision,
    entryStepId: snapshot.entryStepId,
    // The kit's word for a call whose other end is this Worker, whether the AI or the Worker's own speech.
    entryType: "agent",
  });
  if (!speechOnly && loaded.live) callAgentIn(host, kitId, loaded.live);
  if (occupied.state.speech) {
    if (speechOnly && loaded.textsBefore.length > 0) deferLog(host, () => sendStepTexts(host.env, kitId, loaded.textsBefore).then(() => undefined));
    if (speechOnly && loaded.webhooksBefore.length > 0) {
      deferLog(host, () => sendStepWebhooks(host.env, loaded.webhooksBefore, { kitId, flow: loaded.flow, answers: [] }).then(() => undefined));
    }
    feedSpeech(host, kitId, ws);
    await armSessionWatch(host, kitId);
    return;
  }
  const callPrompt = `${prompt}\n\n${localTimeInstruction(Date.now(), timeZone, alarm ? alarm.label : undefined)}`;
  await openProvider(ws, kitId, host, generation, callPrompt, loaded.language, loaded.provider, loaded.voice, loaded.companionActions);
}

/**
 * Hands the spoken words of a Worker-run part of the call to the phone: as much as the downlink window holds, then more
 * as the phone returns credit. Once every frame is in the phone's play buffer, the end is set a moment later, for the
 * buffer to play out, and the alarm finishes the speech: it hangs up, or opens Talk to AI.
 */
function feedSpeech(host: DeviceHost, kitId: string, ws: WebSocket): void {
  const plan = host.memory.speech;
  const gate = host.gate(kitId);
  if (!plan || !gate.ok || !gate.state.session || gate.state.session.generation !== plan.generation) return;
  const state = gate.state;
  if (state.speech?.generation !== plan.generation || state.speech.finishAt !== undefined) return;
  // Listening for an answer, or working one out: the words for it are all played. A late ack must not ask again.
  if (plan.listener !== null || plan.answered) return;
  // Only into the window, never the hold: the rest of the words wait here, so the phone is never told of backpressure.
  while (plan.frames.length > 0 && host.memory.pendingDownlink.length === 0) {
    const next = plan.frames[0];
    if (!next) break;
    if (host.memory.downlinkSeq >= WIRE_SEQ_MAX_EXCLUSIVE) {
      plan.frames = [];
      break;
    }
    if (!downlinkWindowHasRoom(host, next.byteLength)) break;
    plan.frames.shift();
    sendDownlinkNow(host, ws, next);
  }
  if (plan.frames.length > 0 || host.memory.pendingDownlink.length > 0 || host.memory.downlink.length > 0) return;
  state.speech = { ...state.speech, finishAt: Date.now() + SPEECH_TAIL_MS };
  host.write(kitId, state);
  void scheduleAlarm(host, kitId).catch(() => undefined);
}

/**
 * A personal agent's message has just played: takes it off its queue and sets up the next words, or false when there are
 * none. One the caller spoke over is played once more, and if they speak over that too, it waits for the next pick-up.
 */
function nextAfterMessage(host: DeviceHost, kitId: string, plan: SpeechPlan): boolean {
  const message = plan.messages[0];
  if (!message) return false;
  const cut = plan.spokenOver.heard();
  plan.spokenOver = new VoiceListener(0);
  if (cut && !plan.repeated) {
    plan.repeated = true;
    plan.frames = [...message.frames];
    return true;
  }
  plan.repeated = false;
  plan.messages.shift();
  if (!cut) deferLog(host, () => messagePlayed(host.env, kitId, message.id));
  plan.frames = plan.messages[0] ? [...plan.messages[0].frames] : plan.rest;
  return plan.frames.length > 0;
}

/** The Worker's spoken part is over: hang up, listen for an answer, or open Talk to AI with the prompt it was given. */
async function finishSpeech(host: DeviceHost, kitId: string, state: KitMachineState): Promise<void> {
  const session = state.session;
  const plan = host.memory.speech;
  if (!session || state.speech?.generation !== session.generation) return;
  const device = currentDevice(host);
  if (plan && plan.generation === session.generation && device && nextAfterMessage(host, kitId, plan)) {
    state.speech = { generation: session.generation, then: state.speech.then };
    host.write(kitId, state);
    feedSpeech(host, kitId, device);
    await scheduleAlarm(host, kitId);
    return;
  }
  if (state.speech.then === "gather" && plan && plan.generation === session.generation && plan.gather) {
    startListening(host, kitId, state, plan, plan.gather);
    await scheduleAlarm(host, kitId);
    return;
  }
  if (state.speech.then !== "agent" || !plan || plan.generation !== session.generation) {
    await endBoundSession(host, kitId, session.generation, "local", null, { reason: state.speech.then === "hangup" ? "completed" : "speech_lost" });
    return;
  }
  host.memory.speech = null;
  // Frames the phone numbered while the Worker spoke were dropped; none may wait on bytes that will not come.
  host.memory.uplink = [];
  state.speech = null;
  // The AI's setup time counts from here, not from the start of the call.
  state.providerFrom = Date.now();
  host.write(kitId, state);
  const ws = currentDevice(host);
  if (!ws) {
    await endBoundSession(host, kitId, session.generation, "provider_failure", "provider_unavailable", { reason: "device_missing" });
    return;
  }
  // The phone stops listening for the Worker's speech until the AI is connected.
  sendStatus(ws, state);
  const callPrompt = `${plan.prompt}\n\n${localTimeInstruction(state.sessionStartedAt ?? Date.now(), plan.timeZone, plan.alarmLabel)}`;
  if (plan.agentCall || plan.live) host.memory.agentTalk = { generation: session.generation, call: plan.agentCall, live: plan.live, callerLoudAt: 0, plan, notes: { answers: plan.agentCall?.talk?.questions.map(() => null) ?? [], notes: [] }, stop: new StopListener(), functions: null };
  await openProvider(ws, kitId, host, session.generation, callPrompt, plan.language, plan.provider, plan.voice, plan.companionActions);
}

/**
 * The question has been asked: the caller's audio is heard from now until the answer is complete or `timeoutMs` has
 * passed. The alarm at `listenUntil` (moved to now when the answer completes early) finishes it.
 */
function startListening(host: DeviceHost, kitId: string, state: KitMachineState, plan: SpeechPlan, gather: GatherStep): void {
  const session = state.session;
  if (!session) return;
  plan.frames = [];
  plan.answered = false;
  plan.listener = plan.agentCall
    ? { kind: "either", keys: new DtmfListener(), voice: new VoiceListener(gather.timeoutMs), digits: "" }
    : gather.input === "dtmf"
      ? { kind: "dtmf", keys: new DtmfListener(), digits: "" }
      : {
          kind: "speech",
          voice: plan.message
            ? new VoiceListener(gather.timeoutMs, MESSAGE_QUIET_MS, MESSAGE_START_MS)
            : new VoiceListener(Math.min(gather.timeoutMs, SPEECH_ANSWER_MAX_MS)),
        };
  // Frames the phone numbered while the Worker spoke were dropped; none may wait on bytes that will not come.
  host.memory.uplink = [];
  state.speech = { generation: session.generation, then: "gather", listenUntil: Date.now() + gather.timeoutMs };
  host.write(kitId, state);
}

/** Caller audio while the Worker listens for an answer. Heard here only; never sent anywhere, never kept after the call. */
function hearAnswer(host: DeviceHost, kitId: string, bytes: Uint8Array, pulse?: string): void {
  const plan = host.memory.speech;
  const listener = plan?.listener;
  if (!plan || !listener || plan.answered || !plan.gather) return;
  let complete = false;
  if (listener.kind === "either") complete = hearEither(listener, bytes, pulse);
  else if (listener.kind === "dtmf") {
    const maxDigits = plan.gather.input === "dtmf" ? plan.gather.maxDigits : 1;
    for (const key of pulse ? [pulse] : listener.keys.push(bytes)) {
      // # ends the answer early and is not part of it.
      if (key === "#") complete = true;
      else listener.digits += key;
      if (listener.digits.length >= maxDigits) complete = true;
      if (complete) break;
    }
  } else complete = listener.voice.push(bytes);
  if (!complete) return;
  plan.answered = true;
  const gate = host.gate(kitId);
  if (!gate.ok || !gate.state.session || gate.state.speech?.generation !== gate.state.session.generation) return;
  gate.state.speech = { ...gate.state.speech, listenUntil: Date.now() };
  host.write(kitId, gate.state);
  void scheduleAlarm(host, kitId).catch(() => undefined);
}

/**
 * The answer is complete, or the time for it ran out. Keys are taken as pressed; a spoken answer is transcribed. The
 * answer is kept for the call, and the flow walks on from the step after the question.
 */
async function finishListening(host: DeviceHost, kitId: string, state: KitMachineState): Promise<void> {
  const session = state.session;
  const plan = host.memory.speech;
  if (!session || state.speech?.generation !== session.generation) return;
  if (!plan || plan.generation !== session.generation || !plan.gather || !plan.listener) {
    await endBoundSession(host, kitId, session.generation, "provider_failure", "provider_unavailable", { reason: "speech_lost" });
    return;
  }
  const gather = plan.gather;
  const listener = plan.listener;
  plan.listener = null;
  plan.answered = true;
  // Not listening any more; the alarm waits on the call's own end until the flow has gone on.
  state.speech = { generation: session.generation, then: "gather" };
  host.write(kitId, state);
  await scheduleAlarm(host, kitId);
  if (listener.kind === "either") {
    const turn = plan.agentCall?.turn ?? 0;
    await continueAgentCall(host, kitId, plan, await heardBy(host.env, listener), turn);
    return;
  }
  let value: string | null;
  if (listener.kind === "dtmf") value = listener.digits || null;
  else value = listener.voice.heard() ? await transcribeAnswer(host.env, listener.voice.audio()) : null;
  if (plan.message) {
    await continueMessage(host, kitId, plan, plan.message, value);
    return;
  }
  if (plan.live) {
    await continueToAgent(host, kitId, plan, plan.live, value);
    return;
  }
  const gate = host.gate(kitId);
  if (!gate.ok || gate.state.session?.generation !== session.generation || host.memory.speech !== plan) return;
  host.memory.answers.push({ stepId: gather.id, ...(gather.label ? { label: gather.label } : {}), input: gather.input, value });
  noteProvider(host, value === null ? "flow_answer_none" : "flow_answer_heard");
  await continueFlow(host, kitId, gather.nextStepId);
}

/**
 * A Leave a message for an agent step after something was dialed or said: on to its next part, or to the rest of the
 * flow. What was heard is never one of the call's answers, so a PIN reaches no webhook.
 */
async function continueMessage(host: DeviceHost, kitId: string, plan: SpeechPlan, message: MessagePlan, heard: string | null): Promise<void> {
  const next = await messageTurn(host.env, kitId, message, heard);
  if (host.memory.speech !== plan) return;
  if ("ask" in next) {
    const made = await synthesizeInTime(host.env, next.ask.promptText ?? "");
    if (host.memory.speech !== plan) return;
    if (made.ok && (await playWords(host, kitId, plan, [made.audio], next.ask))) return;
  }
  await continueFlow(host, kitId, message.nextStepId, "say" in next ? next.say : CANNOT_LEAVE);
}

/** A Connect to my agent step after its PIN was dialed: another try, on to the agent, or past it. */
async function continueToAgent(host: DeviceHost, kitId: string, plan: SpeechPlan, live: LivePlan, heard: string | null): Promise<void> {
  const next = await pinTurn(host.env, live, heard);
  if (host.memory.speech !== plan) return;
  if (next === "verified") return continueFlow(host, kitId, live.stepId, undefined, live.stepId);
  if ("ask" in next) {
    const made = await synthesizeInTime(host.env, next.ask.promptText ?? "");
    if (host.memory.speech !== plan) return;
    if (made.ok && (await playWords(host, kitId, plan, [made.audio], next.ask))) return;
  }
  await continueFlow(host, kitId, live.nextStepId, "say" in next && next.say ? next.say.trim() : CANNOT_CONNECT);
}

/** People hang up when they have said their message. What was heard up to then still goes to the agent. */
function keepMessageCutShort(host: DeviceHost, kitId: string): void {
  const plan = host.memory.speech;
  const message = plan?.message;
  if (message?.stage !== "message" || plan?.listener?.kind !== "speech" || !plan.listener.voice.heard()) return;
  const audio = plan.listener.voice.audio();
  deferLog(host, async () => {
    await messageTurn(host.env, kitId, message, await transcribeAnswer(host.env, audio));
  });
}

/** The flow entered at its Talk to AI step, with a Connect to my agent step in the shape of one. */
function flowAt(flow: FlowRevision, stepId: string, live: LivePlan | null): FlowRevision {
  return { ...flow, entryStepId: stepId, steps: live?.stepId === stepId ? flow.steps.map((step) => (step.id === stepId ? liveStep(live) : step)) : flow.steps };
}

/**
 * The walk from one step, on past any personal agent's step this phone cannot use now, whose place a short apology takes.
 * One it can use stops the walk. Leave a message for an agent stops like a question: `message` is set, and the stop is its
 * first part. Connect to my agent sets `live`, and stops like Talk to AI, or first like a question when it asks for the
 * PIN. `pinDone` is the step whose PIN was just dialed.
 */
async function walkCall(
  env: Env,
  kitId: string,
  flow: FlowRevision,
  fromStepId: string | null,
  answers: readonly FlowAnswer[] = [],
  visits: Map<string, number> = new Map(),
  pinDone?: string,
): Promise<{ walk: Walk; message: MessagePlan | null; live: LivePlan | null }> {
  let walk = walkFrom(flow, fromStepId, answers, visits);
  while (walk.stop.kind === "agent_message" || walk.stop.kind === "connect_agent") {
    const step = walk.stop.step;
    if (step.type === "agent_message") {
      const opened = await openMessage(env, kitId, step);
      if (opened) return { walk: { ...walk, stop: { kind: "gather", step: opened.ask } }, message: opened.plan, live: null };
    } else {
      const live = await openLive(env, kitId, step);
      if (live?.needsPin && step.id !== pinDone) return { walk: { ...walk, stop: { kind: "gather", step: pinQuestion(`To talk to ${live.agentName}, dial your PIN.`) } }, message: null, live };
      if (live) {
        const words: SayStep = { id: step.id, type: "play", text: connectingWords(live), nextStepId: null };
        return { walk: { ...walk, says: [...walk.says, words], spoken: [...walk.spoken, words], stop: { kind: "agent", step: liveStep(live) } }, message: null, live };
      }
    }
    const on = walkFrom(flow, step.nextStepId, answers, visits);
    walk = {
      texts: [...walk.texts, ...on.texts],
      webhooks: [...walk.webhooks, ...on.webhooks],
      says: [...walk.says, ...on.says],
      calendars: [...walk.calendars, ...on.calendars],
      spoken: [...walk.spoken, { id: step.id, type: "play", text: step.type === "agent_message" ? CANNOT_LEAVE : CANNOT_CONNECT, nextStepId: null }, ...on.spoken],
      stop: on.stop,
    };
  }
  return { walk, message: null, live: null };
}

/**
 * The flow after an answer: sends the texts and webhooks it meets, speaks its words, and then asks the next question,
 * opens Talk to AI, or hangs up. Talk to AI opens only when the phone's AI switch is on and Gemini is set up; otherwise
 * the call says what it has to say and hangs up. `first` is said before anything else.
 * `pinDone` is the step whose PIN was just dialed.
 */
async function continueFlow(host: DeviceHost, kitId: string, fromStepId: string | null, first?: string, pinDone?: string): Promise<void> {
  const plan = host.memory.speech;
  const start = host.gate(kitId);
  if (!plan || !start.ok || !start.state.session || start.state.session.generation !== plan.generation) return;
  const generation = plan.generation;
  const answers = [...host.memory.answers];
  const { walk, message, live } = await walkCall(host.env, kitId, plan.flow, fromStepId, answers, plan.visits, pinDone);
  if (host.memory.speech !== plan) return;
  // As after Talk to AI: a walk that ends in a loop or a step the Worker does not run sends nothing.
  const sends = walk.stop.kind !== "loop" && walk.stop.kind !== "unsupported";
  if (sends && walk.texts.length > 0) deferLog(host, () => sendStepTexts(host.env, kitId, walk.texts).then(() => undefined));
  if (sends && walk.webhooks.length > 0) {
    deferLog(host, () => sendStepWebhooks(host.env, walk.webhooks, { kitId, flow: plan.flow, answers }).then(() => undefined));
  }
  let then: "hangup" | "agent" | "gather" = "hangup";
  let agent: AgentStep | null = null;
  const gather = walk.stop.kind === "gather" ? walk.stop.step : null;
  if (gather) then = "gather";
  else if (walk.stop.kind === "agent") {
    const step = walk.stop.step;
    const kit = await host.env.CONFIG_DB.prepare("SELECT ai_opt_in FROM kit WHERE kit_id = ?")
      .bind(kitId)
      .first<{ ai_opt_in: number }>()
      .catch(() => null);
    const callPlan = await agentCallPlan(host.env, step).catch(() => null);
    const ready = kit?.ai_opt_in === 1 && callPlan !== null && callPlan.prompt !== "" && (await aiVoiceHasKey(host.env, callPlan.provider));
    if (ready && callPlan && aiSetupOk(host.env, callPlan.provider, callPlan.prompt, callPlan.language)) {
      then = "agent";
      agent = step;
      plan.prompt = callPlan.prompt;
      plan.language = callPlan.language;
      plan.provider = callPlan.provider;
      plan.voice = callPlan.voice;
      plan.companionActions = callPlan.companionActions;
    } else noteProvider(host, "flow_agent_unavailable");
  }
  const says = [...(first === undefined ? [] : [first]), ...walk.spoken.flatMap((step) => (step.type === "play" ? [step.text] : []))];
  const frames: Uint8Array[] = [];
  const canSpeak = ttsConfigured(host.env) && walk.says.length <= SAYS_BEFORE_MAX;
  // A spoken answer needs Workers AI too; without it, or without speech, the question cannot be asked.
  if (then === "gather" && !canSpeak) then = "hangup";
  if (canSpeak) {
    for (const text of then === "gather" && gather?.promptText ? [...says, gather.promptText] : says) {
      const made = await synthesizeInTime(host.env, text);
      if (host.memory.speech !== plan) return;
      if (made.ok) frames.push(...splitEven(new Uint8Array(made.audio)));
      // A question that cannot be heard is not asked: the caller would wait in silence for nothing.
      else if (then === "gather" && gather?.promptText === text) then = "hangup";
    }
  }
  if (then !== "gather" && then !== "agent") noteProvider(host, walk.stop.kind === "gather" ? "flow_question_unspoken" : "flow_continue_end");
  const gate = host.gate(kitId);
  if (!gate.ok || !gate.state.session || gate.state.session.generation !== generation || host.memory.speech !== plan) return;
  const state = gate.state;
  const session = state.session;
  if (!session) return;
  if (then === "agent" && agent) {
    // The same limit on opening the AI as a call that opens it straight away.
    const opens = state.providerOpenTimes.filter((when) => Date.now() - when < PROVIDER_OPEN_WINDOW_MS);
    if (opens.length >= PROVIDER_OPEN_LIMIT) {
      noteProvider(host, "flow_agent_unavailable");
      then = "hangup";
      agent = null;
    } else state.providerOpenTimes = [...opens, Date.now()];
  }
  if (then === "agent" && agent) {
    // The call now has an AI on it: the log shows it as one. It is not recorded: recording starts with the call.
    if (host.memory.call && host.memory.call.direction === "out") {
      host.memory.call.kind = "ai";
      host.memory.call.otherParty = "AI";
    }
    if (state.callLog && state.callLog.direction === "out") {
      state.callLog.kind = "ai";
      state.callLog.otherParty = "AI";
    }
    const snapshot = snapshotFlow(flowAt(plan.flow, agent.id, live));
    if (snapshot) {
      session.pinnedFlow = snapshot;
      session.execution = "not_run";
      session.optedIn = true;
    }
    // The AI's time limit counts from when it opens, on top of what the call has used so far.
    state.maxDurationMs = Date.now() - (state.sessionStartedAt ?? Date.now()) + agent.maxDurationMs;
    state.afterCall = agent.nextStepId ? { flowId: plan.flow.flowId, revision: plan.flow.revision, stepId: agent.nextStepId } : null;
  }
  plan.frames = frames;
  plan.gather = gather;
  plan.message = message;
  plan.live = then === "hangup" ? null : live;
  plan.listener = null;
  plan.answered = false;
  state.speech = { generation, then };
  host.write(kitId, state);
  const ws = currentDevice(host);
  if (!ws) {
    await endBoundSession(host, kitId, generation, "provider_failure", "provider_unavailable", { reason: "device_missing" });
    return;
  }
  if (then === "agent" && live) callAgentIn(host, kitId, live);
  feedSpeech(host, kitId, ws);
  await scheduleAlarm(host, kitId);
}

/**
 * Starts the agent of a Connect to my agent step, as the phone says so. The call goes on to the rest of the flow if it
 * could not be started, or does not join in time.
 */
function callAgentIn(host: DeviceHost, kitId: string, live: LivePlan): void {
  const missed = () => void enqueueTurn(host, async () => leaveLive(host, kitId, live, `${live.agentName} didn't join.`)).catch(() => undefined);
  live.room.waitForAgent(missed);
  // Not `deferLog`: the call log would wait for the agent's server.
  const starting = startLive(host.env, kitId, live)
    .catch(() => false)
    .then((started) => {
      noteProvider(host, started ? "personal_agent_started" : "personal_agent_not_started");
      if (!started) missed();
    });
  host.waitUntil?.(starting);
}

/** The live call with a personal agent on this phone, from the moment the phone says it is getting it. */
function liveNow(host: DeviceHost): LivePlan | null {
  return host.memory.agentTalk?.live ?? host.memory.speech?.live ?? null;
}

/** The agent is off the call, whatever becomes of the call. */
function endLive(host: DeviceHost): void {
  const live = liveNow(host);
  if (!live || live.room.over) return;
  live.room.end();
  live.notes.close();
  live.hold.close();
  deferLog(host, () => markLive(host.env, live.callId, "ended_at"));
}

/** Goes on with the flow without the agent, wherever its call had got to. Does nothing when it is over already. */
function leaveLive(host: DeviceHost, kitId: string, live: LivePlan, words: string): void {
  const gate = host.gate(kitId);
  if (!gate.ok || live.room.over || liveNow(host) !== live) return;
  const state = gate.state;
  let plan = takeAgentTalk(host, kitId, state);
  if (!plan) {
    // The Worker is still saying that it is getting the agent.
    plan = host.memory.speech;
    if (!plan || !state.session) return;
    endLive(host);
    clearPendingDownlink(host);
    Object.assign(plan, { frames: [], gather: null, listener: null, answered: true, live: null });
    state.speech = { generation: state.session.generation, then: "hangup" };
    host.write(kitId, state);
  }
  deferLog(host, () => continueFlow(host, kitId, live.nextStepId, words));
}

/** What a personal agent asks of the live call it was started for (agents/live.ts). `ok` is false when that call is over. */
export async function liveCallRequest(host: DeviceHost, kitId: string, callId: string, request: LiveRequest): Promise<LiveReply> {
  const live = liveNow(host);
  if (!live || live.callId !== callId || live.room.over) return { ok: false };
  if (request.do === "remove") {
    await enqueueTurn(host, async () => leaveLive(host, kitId, live, `${live.agentName} has left the call.`));
    return { ok: true, said: "ended" };
  }
  if (request.do === "join") {
    if (live.room.join()) {
      noteProvider(host, "personal_agent_joined");
      deferLog(host, () => markLive(host.env, callId, "joined_at"));
    }
    return { ok: true, phoneName: live.phoneName };
  }
  // Only an agent that has joined hears the caller, and the caller is told when it does.
  if (!live.room.joined) return { ok: false };
  if (request.do === "wait") return { ok: true, turn: await live.room.waitForTurn(request.after, request.ms) };
  return { ok: true, said: live.room.say(request.turnId, request.seq, request.text, request.final) };
}

/**
 * A personal agent's call after something was heard, or the time for it ran out: on to the question, or to the goodbye.
 * `turn` is the call's when the listening ended: if it has moved on since, it was cancelled.
 */
async function continueAgentCall(host: DeviceHost, kitId: string, plan: SpeechPlan, heard: Heard, turn: number): Promise<void> {
  const call = plan.agentCall;
  if (!call) return;
  // Before anything else: someone who says "stop calling" and puts the phone down still means it.
  if (wantsStop(heard)) {
    await stopAgent(host, call);
    if (host.memory.speech === plan && call.turn === turn) await endAgentCall(host, kitId, plan, { status: call.stage === "accept" ? "declined" : "ended", end: "stopped" });
    return;
  }
  if (call.turn !== turn || host.memory.speech !== plan) return;
  if (call.stage === "accept") {
    if (accepts(heard)) await askAgentQuestion(host, kitId, plan);
    else if (unclear(heard) && !call.askedAgain) {
      call.askedAgain = true;
      const accept = acceptPrompt(call);
      if (await speakAgentWords(host, kitId, plan, [`Sorry, I didn't catch that. ${accept.promptText}`], accept)) return;
      await endAgentCall(host, kitId, plan, { status: "declined", end: "failed" });
    } else await endAgentCall(host, kitId, plan, { status: "declined", end: null });
    return;
  }
  // Sharing can be switched off during a call, but not on: the person was told what is shared when they picked up.
  const shares = await sharesNow(host.env, call).catch(() => false);
  if (call.turn !== turn || host.memory.speech !== plan) return;
  if (shares === null) {
    await endAgentCall(host, kitId, plan, { status: "ended", end: "cancelled" });
    return;
  }
  call.sharesAnswers = call.sharesAnswers && shares;
  const answer = answerFrom(call, heard);
  if (answer) await saveAnswer(host.env, call, answer);
  if (call.turn === turn) await endAgentCall(host, kitId, plan, { status: "ended", end: answer ? "completed" : "no_answer_given" });
}

/** Someone said to stop: the agent is paused, and its other calls end. */
async function stopAgent(host: DeviceHost, call: { agentId: string; callId: string }): Promise<void> {
  await pauseAgent(host.env, call.agentId);
  deferLog(host, () => cancelOpenCalls(host.env, call.agentId, call.callId));
  noteProvider(host, "personal_agent_paused");
}

/** People hang up as they say "stop calling". What was heard up to then is checked for that, and for nothing else. */
function hearCallCutShort(host: DeviceHost): void {
  endLive(host);
  const talk = host.memory.agentTalk;
  const stopped = talk?.stop.heardStop() ? (talk.call ?? talk.live) : null;
  host.memory.agentTalk = undefined;
  if (stopped) {
    deferLog(host, () => stopAgent(host, stopped));
    return;
  }
  const plan = host.memory.speech;
  const call = plan?.agentCall;
  const listener = plan?.listener;
  if (!call || listener?.kind !== "either") return;
  deferLog(host, async () => {
    if (wantsStop(await heardBy(host.env, listener))) await stopAgent(host, call);
  });
}

async function askAgentQuestion(host: DeviceHost, kitId: string, plan: SpeechPlan): Promise<void> {
  const call = plan.agentCall;
  const gate = host.gate(kitId);
  if (!call || !gate.ok || gate.state.session?.generation !== plan.generation || !gate.state.agentCall) return;
  call.stage = "question";
  gate.state.agentCall.accepted = true;
  host.write(kitId, gate.state);
  if (call.talk) {
    if (await openAgentTalk(host, kitId, plan, call.talk.maxMinutes)) return;
  } else if (await speakAgentWords(host, kitId, plan, questionWords(call), questionPrompt())) return;
  // The question could not be made into speech, or there is no AI voice now. The person is not left in silence.
  await endAgentCall(host, kitId, plan, { status: "ended", end: "failed" });
}

/** A caller quiet for this long has finished talking. A little longer than the voices wait (REALTIME_TURN_DETECTION). */
const CALLER_QUIET_MS = 1_500;

/** How long the goodbye at the end of a conversation's time may take, to make and to play. */
const GOODBYE_MAX_MS = 20_000;

/**
 * Hands an accepted call to the phone's AI voice, after a few of the Worker's words to cover the wait. False when the
 * phone has no AI voice now. True when the call ended or moved on meanwhile.
 */
async function openAgentTalk(host: DeviceHost, kitId: string, plan: SpeechPlan, maxMinutes: number): Promise<boolean> {
  const call = plan.agentCall;
  if (!call) return false;
  const turn = call.turn;
  const voice = await phoneVoice(host.env, kitId).catch(() => null);
  const gate = host.gate(kitId);
  if (host.memory.speech !== plan || call.turn !== turn || !gate.ok || gate.state.session?.generation !== plan.generation) return true;
  const state = gate.state;
  const session = state.session;
  const opens = state.providerOpenTimes.filter((when) => Date.now() - when < PROVIDER_OPEN_WINDOW_MS);
  const prompt = conversationPrompt(call);
  if (!session || !voice || opens.length >= PROVIDER_OPEN_LIMIT || !aiSetupOk(host.env, voice.provider, prompt, voice.language)) return false;
  Object.assign(plan, { prompt, provider: voice.provider, voice: voice.voice, language: voice.language, companionActions: undefined });
  const step: AgentStep = { id: "agent_talk", type: "agent", promptId: "personal_agent", maxDurationMs: maxMinutes * 60_000, nextStepId: null };
  const snapshot = snapshotFlow({ ...plan.flow, entryStepId: step.id, steps: [step] });
  if (!snapshot) return false;
  session.pinnedFlow = snapshot;
  session.execution = "not_run";
  session.optedIn = true;
  state.providerOpenTimes = [...opens, Date.now()];
  state.maxDurationMs = Date.now() - (state.sessionStartedAt ?? Date.now()) + step.maxDurationMs;
  host.write(kitId, state);
  return speakAgentWords(host, kitId, plan, ["Okay, one moment."], null, "agent");
}

/** What the voice may do on a personal agent's call: keep an answer or a note, stop the agent, or hang up. */
function agentFunctions(host: DeviceHost, kitId: string, talk: AgentTalk, provider: AiVoiceId, socket: WebSocket): FunctionCalls {
  const current = () => host.memory.agentTalk === talk && host.memory.provider === socket;
  const functions = new FunctionCalls(
    provider,
    (message) => {
      if (!current()) return;
      try {
        socket.send(JSON.stringify(message));
      } catch {
        // Its close handler ends the call.
      }
    },
    async (name, args) => {
      if (name === "ask_agent" && talk.live) return askAgent(talk.live, args.question);
      if ((name === "save_answer" || name === "save_note") && talk.call) {
        const kept = await keepNote(host.env, talk.call, talk.notes, name, args);
        if (kept === null) endAgentTalk(host, kitId, talk, { status: "ended", end: "cancelled" });
        return kept;
      }
      if (name === "stop_calls") {
        const gate = host.gate(kitId);
        if (current() && gate.ok) stopAgentTalk(host, kitId, gate.state);
        return null;
      }
      if (name !== "end_call") return { status: "unknown_function" };
      // The voice has said goodbye: it plays to the end first. Putting the phone down meanwhile is no different.
      const said = host.gate(kitId);
      if (!current() || !said.ok) return null;
      if (said.state.agentCall) {
        said.state.agentCall.result = { status: "ended", end: "completed" };
        host.write(kitId, said.state);
      }
      const waiting = () => host.memory.downlink.length + host.memory.pendingDownlink.length + (functions.replying ? 1 : 0);
      deferLog(host, async () => {
        if (!(await waitForPinPlayback(waiting, current))) return;
        await enqueueTurn(host, async () => {
          if (current()) await endBoundSession(host, kitId, talk.generation, "local", null);
        });
      });
      return null;
    },
  );
  return functions;
}

/**
 * Takes a personal agent's call back from the AI voice, so the Worker can say its own goodbye: the voice is closed, what
 * it had still to say is dropped, and nothing more is heard. Null when no AI voice holds a call here.
 */
function takeAgentTalk(host: DeviceHost, kitId: string, state: KitMachineState): SpeechPlan | null {
  const talk = host.memory.agentTalk;
  const session = state.session;
  if (!talk || !session || talk.generation !== session.generation) return null;
  const { plan } = talk;
  endLive(host);
  host.memory.agentTalk = undefined;
  closeProvider(host, session.generation);
  clearPendingDownlink(host);
  host.memory.uplink = [];
  Object.assign(plan, { frames: [], gather: null, listener: null, answered: true, live: null });
  host.memory.speech = plan;
  session.agentReady = false;
  session.providerReady = false;
  state.speech = { generation: session.generation, then: "hangup" };
  host.write(kitId, state);
  return plan;
}

function endAgentTalk(host: DeviceHost, kitId: string, talk: AgentTalk, result: CallResult): void {
  const gate = host.gate(kitId);
  const plan = host.memory.agentTalk === talk && gate.ok ? takeAgentTalk(host, kitId, gate.state) : null;
  if (plan) deferLog(host, () => endAgentCall(host, kitId, plan, result));
}

/** "Stop calling" or `*9` in a conversation, heard by the Worker or by the voice. */
function stopAgentTalk(host: DeviceHost, kitId: string, state: KitMachineState): void {
  const live = host.memory.agentTalk?.live;
  const plan = takeAgentTalk(host, kitId, state);
  const call = plan?.agentCall ?? live;
  if (!plan || !call) return;
  deferLog(host, async () => {
    await stopAgent(host, call);
    await sayAgentGoodbye(host, kitId, plan, "stopped", call.agentName);
  });
}

/** Says goodbye and hangs up, on a call that the Worker took back from the AI voice. */
function sayAgentGoodbye(host: DeviceHost, kitId: string, plan: SpeechPlan, end: CallEnd, agentName = ""): Promise<void> {
  return plan.agentCall ? endAgentCall(host, kitId, plan, { status: "ended", end }) : continueFlow(host, kitId, null, goodbyeWords(end, agentName));
}

/** Says goodbye and hangs up. The result is set first, so a hang-up during the goodbye does not change it. */
async function endAgentCall(host: DeviceHost, kitId: string, plan: SpeechPlan, result: CallResult): Promise<void> {
  const call = plan.agentCall;
  const gate = host.gate(kitId);
  if (!call || !gate.ok || gate.state.session?.generation !== plan.generation || !gate.state.agentCall) return;
  gate.state.agentCall.result = result;
  host.write(kitId, gate.state);
  if (await speakAgentWords(host, kitId, plan, [goodbyeWords(result.end, call.agentName)], null)) return;
  await endBoundSession(host, kitId, plan.generation, "local", null);
}

/**
 * Speaks the next words of a personal agent's call, then listens (`gather`), or does what `then` says. False when they could not be
 * made. When the call ended or moved on while they were being made, nothing is said and there is nothing left to do.
 */
async function speakAgentWords(host: DeviceHost, kitId: string, plan: SpeechPlan, words: string[], gather: GatherStep | null, then: "hangup" | "agent" = "hangup"): Promise<boolean> {
  const call = plan.agentCall;
  if (!call) return false;
  call.turn += 1;
  const turn = call.turn;
  const made = await Promise.all(words.map((text) => synthesizeInTime(host.env, text, false)));
  const gate = host.gate(kitId);
  if (host.memory.speech !== plan || call.turn !== turn || !gate.ok || gate.state.session?.generation !== plan.generation) return true;
  const audio = made.flatMap((part) => (part.ok ? [part.audio] : []));
  return audio.length === words.length && playWords(host, kitId, plan, audio, gather, then);
}

/** Plays words already made into speech, then listens (`gather`), or does what `then` says. False when the call or its phone is gone. */
async function playWords(host: DeviceHost, kitId: string, plan: SpeechPlan, audio: ArrayBuffer[], gather: GatherStep | null, then: "hangup" | "agent" = "hangup"): Promise<boolean> {
  const gate = host.gate(kitId);
  const ws = currentDevice(host);
  if (!ws || !gate.ok || gate.state.session?.generation !== plan.generation) return false;
  plan.frames = audio.flatMap((part) => splitEven(new Uint8Array(part)));
  plan.gather = gather;
  plan.listener = null;
  plan.answered = false;
  gate.state.speech = { generation: plan.generation, then: gather ? "gather" : then };
  host.write(kitId, gate.state);
  feedSpeech(host, kitId, ws);
  await scheduleAlarm(host, kitId);
  return true;
}

/**
 * Ends one personal agent's call wherever it has got to: still ringing, just picked up, or live. The record is closed
 * first, so a pick-up at the same moment finds the call gone.
 */
export async function cancelAgentCall(host: DeviceHost, kitId: string, callId: string): Promise<void> {
  await closeCall(host.env, callId, "ended", "cancelled");
  await enqueueTurn(host, async () => {
    restorePending(host, kitId);
    const gate = host.gate(kitId);
    if (!gate.ok) return;
    const state = gate.state;
    if (state.ring?.agentCall?.callId === callId) {
      expireRing(host, kitId, state, "cancelled");
      await scheduleAlarm(host, kitId);
      return;
    }
    const ticket = host.memory.pendingBind;
    if (ticket && state.pendingAttempt?.agentCall?.callId === callId) {
      noteUnplaced(host, kitId, { kind: "in_network", outcome: "failed" });
      closeUnbound(host, state, ticket.ws, ticket.intentId, "refused", "unsupported");
      return;
    }
    if (!state.session || state.agentCall?.callId !== callId) return;
    takeAgentTalk(host, kitId, state);
    const plan = host.memory.speech;
    if (!plan?.agentCall || plan.generation !== state.session.generation) {
      await endBoundSession(host, kitId, state.session.generation, "local", null);
      return;
    }
    // Quiet now, and deaf: nothing said from here is an answer. The goodbye is made outside this turn, so a hang-up is
    // still heard meanwhile.
    plan.agentCall.turn += 1;
    plan.frames = [];
    plan.listener = null;
    plan.answered = true;
    state.speech = { generation: plan.generation, then: "hangup" };
    host.write(kitId, state);
    deferLog(host, () => endAgentCall(host, kitId, plan, { status: "ended", end: "cancelled" }));
  });
}

function kitActions(host: DeviceHost, kitId: string, generation: number, provider: AiVoiceId, socket: WebSocket, actions: Awaited<ReturnType<typeof actionsFor>>) {
  const current = () => {
    const gate = host.gate(kitId);
    return gate.ok && gate.state.session?.generation === generation && host.memory.provider === socket && !!currentDevice(host);
  };
  const play = (audio: Uint8Array) => {
    const gate = host.gate(kitId);
    const target = currentDevice(host);
    if (!current() || !gate.ok || !target) return false;
    return splitEven(audio).every(piece => ["sent", "queued"].includes(enqueueDownlink(host, target, gate.state, piece)));
  };
  // Each part is [hertz, milliseconds] at 24 kHz; 0 Hz is silence. Every beep ramps in and out over 4 ms.
  const tone = (parts: Array<[number, number]>) => {
    const pcm = new Int16Array(parts.reduce((total, [, ms]) => total + 24 * ms, 0));
    let at = 0;
    for (const [hz, ms] of parts) {
      const n = 24 * ms;
      for (let i = 0; hz && i < n; i++) pcm[at + i] = 4800 * Math.min(1, i / 96, (n - i) / 96) * Math.sin(2 * Math.PI * hz * i / 24000);
      at += n;
    }
    return play(new Uint8Array(pcm.buffer));
  };
  return new CallActions(host.env, provider, actions, {
    current,
    send: message => { if (current()) try { socket.send(JSON.stringify(message)); } catch { /* Disconnected */ } },
    pip: () => { tone(PIN_PIP); },
    refuse: () => { tone(PIN_REFUSED); },
    clear: () => {},
    abortApproval: () => {
      if (!current()) return;
      clearPendingDownlink(host);
      void enqueueTurn(host, async () => {
        if (current()) await endBoundSession(host, kitId, generation, "policy", null);
      }).catch(() => {
        // Never reopen the microphone if teardown fails.
        if (host.memory.provider === socket) closeSocket(socket);
      });
    },
    confirm: async ({attempts}, active) => {
      // The model has just asked for the PIN in its own voice; that reply is still queued for the handset.
      // It is not cut: the tone waits until the kit has acknowledged every frame of it, plus the playback buffer.
      // The model's audio is dropped from here on, so nothing joins the queue meanwhile.
      const outstanding = () => host.memory.downlink.length + host.memory.pendingDownlink.length;
      if (!await waitForPinPlayback(outstanding, active)) return false;
      // Keep input closed through the entire retry sequence and the final rising tone.
      const sequence = attempts ? [...PIN_RETRY, ...PIN_READY] : PIN_READY;
      if (!active() || !tone(sequence)) return false;
      return waitForPinPlayback(outstanding, active, sequence.reduce((ms, part) => ms + part[1], 0));
    },
  });
}

async function openProvider(
  ws: WebSocket,
  kitId: string,
  host: DeviceHost,
  generation: number,
  prompt: string,
  language: AgentLanguage,
  provider: AiVoiceId,
  stepVoice: string | null,
  refs?: string[],
): Promise<void> {
  host.memory.opening = true;
  try {
    await openProviderBody(ws, kitId, host, generation, prompt, language, provider, stepVoice, refs);
  } finally {
    host.memory.opening = false;
  }
}

async function openProviderBody(
  ws: WebSocket,
  kitId: string,
  host: DeviceHost,
  generation: number,
  prompt: string,
  language: AgentLanguage,
  provider: AiVoiceId,
  stepVoice: string | null,
  refs?: string[],
): Promise<void> {
  // The recorder started with this call, if any. Its switch read began then and runs while the socket opens.
  const recorder = host.memory.capture;
  // The step's own voice, else the agent's default (for Gemini: the Worker's, else Google's).
  const voice = stepVoice ?? (provider === "gemini" ? geminiLiveVoice(host.env) : null);
  const actions = await actionsFor(host.env, refs);
  // On a personal agent's call the caller's words are asked for, to hear "stop calling". They are not kept.
  const talk = host.memory.agentTalk;
  const options = { prompt, language, voice, transcribe: talk !== undefined, handset: true, actions, functions: talk?.call ? voiceFunctions(talk.call) : talk?.live ? liveFunctions(talk.live.agentName) : [] };
  const model = createVoiceSession(provider, host.env, options);
  if (!model.ok) {
    await endBoundSession(host, kitId, generation, "provider_failure", "unsupported");
    return;
  }
  // The open has its own time limit, and only the open (provider/voice.ts). A slow setup is the alarm's to catch.
  const opened = await openVoiceSocketWithin(provider, host.env, PROVIDER_SETUP_TIMEOUT_MS);
  const gate = host.gate(kitId);
  if (!gate.ok || gate.state.session?.generation !== generation) {
    if (opened.ok) closeSocket(opened.socket);
    return;
  }
  if (!opened.ok) {
    await endBoundSession(host, kitId, generation, "provider_failure", opened.error, {
      reason: opened.error === "provider_auth_failed" ? "auth_failed" : "open_failed",
    });
    return;
  }
  const again = host.gate(kitId);
  // A personal agent's call that was cancelled meanwhile is saying its goodbye without the AI.
  if (!again.ok || again.state.session?.generation !== generation || host.memory.agentTalk !== talk) {
    closeSocket(opened.socket);
    return;
  }
  const socket = opened.socket;
  host.memory.provider = socket;
  host.memory.voice = model.session;
  if (actions.length) host.memory.actions = kitActions(host, kitId, generation, provider, socket, actions);
  if (talk) talk.functions = agentFunctions(host, kitId, talk, provider, socket);
  talk?.live?.notes.attach({
    provider,
    send: (message) => {
      try {
        if (host.memory.agentTalk === talk && host.memory.provider === socket) socket.send(JSON.stringify(message));
      } catch {
        // Its close handler ends the call.
      }
    },
    heard: () => host.memory.downlink.length + host.memory.pendingDownlink.length === 0,
    callerQuiet: () => Date.now() - talk.callerLoudAt > CALLER_QUIET_MS,
  });
  talk?.live?.hold.start({
    heard: () => host.memory.downlink.length + host.memory.pendingDownlink.length === 0,
    callerQuietMs: () => Date.now() - talk.callerLoudAt,
    play: (pcm) => {
      const phone = currentDevice(host);
      // Only into the window, as the Worker's own words are: never ahead of the voice, or in its way.
      const room = host.memory.pendingDownlink.length === 0 && downlinkWindowHasRoom(host, pcm.byteLength) && host.memory.downlinkSeq < WIRE_SEQ_MAX_EXCLUSIVE;
      if (!phone || !room || host.memory.agentTalk !== talk) return false;
      sendDownlinkNow(host, phone, pcm);
      return true;
    },
  });
  host.memory.providerGeneration = generation;
  socket.addEventListener("message", (event) => {
    void enqueueTurn(host, () => onProviderMessage(host, kitId, generation, socket, event.data)).catch(() => {
      noteProvider(host, "provider_frame_ignored");
      providerDiagnostic("provider_frame_dropped", "handler_threw");
    });
  });
  socket.addEventListener("close", (event) => {
    if (host.memory.provider !== socket) return;
    const closeCode = (event as { code?: unknown }).code;
    noteHintedSetupRefused(host, generation, closeCode);
    void enqueueTurn(host, () =>
      endBoundSession(host, kitId, generation, "provider_failure", "provider_unavailable", { reason: "closed", closeCode }),
    ).catch(() => {
      noteProvider(host, "provider_session_ended");
    });
  });
  socket.addEventListener("error", () => {
    if (host.memory.provider !== socket) return;
    noteHintedSetupRefused(host, generation);
    void enqueueTurn(host, () =>
      endBoundSession(host, kitId, generation, "provider_failure", "provider_unavailable", { reason: "error" }),
    ).catch(() => {
      noteProvider(host, "provider_session_ended");
    });
  });
  // Transcription is asked for only when this call is being recorded: the phone's switch was on when it started.
  // Otherwise the setup has no transcription keys. The wait comes after the listeners are on,
  // so no frame the provider sends meanwhile is missed; on a Worker with no capture bucket there is nothing to wait for.
  // The switch read is raced against a second. If it has not answered, setup goes out without transcription so the
  // call is not held, and a later answer does not add transcription to this call.
  let setup = model.session;
  let switchTimer: ReturnType<typeof setTimeout> | undefined;
  const recording =
    recorder !== null &&
    (await Promise.race([
      recorder.isRecording(),
      new Promise<boolean>((resolve) => {
        switchTimer = setTimeout(() => resolve(false), 1_000);
      }),
    ]));
  if (switchTimer !== undefined) clearTimeout(switchTimer);
  const current = host.gate(kitId);
  if (!current.ok || current.state.session?.generation !== generation || host.memory.provider !== socket) return;
  if (recording && host.memory.capture === recorder) {
    const transcribed = createVoiceSession(provider, host.env, { ...options, transcribe: true });
    if (transcribed.ok) {
      setup = transcribed.session;
      host.memory.voice = setup;
      host.memory.transcript = { recorder, collector: createTranscriptCollector(recorder.startedAt), language };
    }
  }
  for (const message of setup.setupMessages) socket.send(message);
  const sent = metricsFor(host, generation);
  if (sent) {
    sent.setupSentAt = Date.now();
    sent.promptChars = [...prompt].length;
    sent.languageHinted = setup.languageHinted;
  }
  const after = host.gate(kitId);
  if (!after.ok || after.state.session?.generation !== generation) return;
  await armSessionWatch(host, kitId);
}

async function localHangup(
  ws: WebSocket,
  kitId: string,
  host: DeviceHost,
  requestedGeneration: number | null,
  source: "hook" | "cancel",
  requestedEpoch?: number,
): Promise<void> {
  const gate = host.gate(kitId);
  if (!gate.ok) return;
  const liveAttempt = Boolean(gate.state.session || host.memory.pendingBind);
  if (requestedEpoch === undefined) {
    if (liveAttempt) {
      if (!allowError(host)) return;
      sendError(ws, host, gate.state, "stale_generation", "attempt", false, {
        generation: requestedGeneration,
        intentId: null,
        socketEpoch: null,
      });
      return;
    }
  } else if (requestedEpoch !== host.memory.socketEpoch) {
    if (!allowError(host)) return;
    sendError(ws, host, gate.state, "stale_generation", "attempt", false, {
      generation: requestedGeneration,
      intentId: null,
      socketEpoch: requestedEpoch,
    });
    return;
  }
  if (!gate.state.session) {
    if (host.memory.pendingBind) {
      if (source === "hook" && gate.state.ring) {
        const ring = gate.state.ring;
        const cleared = clearRingOnly(gate.state);
        host.write(kitId, cleared.state);
        send(ws, { v: 0, type: "ring_clear", ringId: ring.ringId });
        noteRing(host, kitId, ring);
      } else if (host.memory.inbound) {
        // Picked up a ring, then put it down before the call was connected.
        noteUnplaced(host, kitId, { kind: "in_network", outcome: "missed" });
      } else {
        // Outgoing attempt cancelled before the bind finished. It never connected.
        noteUnplaced(host, kitId, { kind: "ai", outcome: "failed", otherParty: "AI", direction: "out" });
      }
      closeUnbound(host, gate.state, ws, host.memory.pendingBind.intentId, "local");
      return;
    }
    if (source === "hook" && gate.state.ring) {
      const ring = gate.state.ring;
      const cleared = clearRingOnly(gate.state);
      host.write(kitId, cleared.state);
      noteRing(host, kitId, ring);
      if (allowError(host)) {
        send(ws, { v: 0, type: "ring_clear", ringId: ring.ringId });
        sendStatus(ws, cleared.state);
      }
      return;
    }
    if (allowError(host)) {
      send(ws, { v: 0, type: "ack", ref: source === "cancel" ? "cancel" : "hangup" });
      sendStatus(ws, gate.state);
    }
    return;
  }
  if (requestedGeneration !== null && requestedGeneration !== gate.state.session.generation) {
    if (!allowError(host)) return;
    sendError(ws, host, gate.state, "stale_generation", "session", false, {
      generation: requestedGeneration,
      sessionId: null,
      intentId: null,
    });
    sendStatus(ws, gate.state);
    return;
  }
  const generation = gate.state.session.generation;
  const sessionId = gate.state.session.sessionId;
  const ended = applyDeviceHangup(gate.state, requestedGeneration);
  if (!ended.ok) {
    sendError(ws, host, gate.state, "stale_generation", "session", false, { generation: requestedGeneration, sessionId: null });
    return;
  }
  // The kit hung up (the hook went down, or it cancelled).
  logSessionClosed(host, generation, "local");
  endCapture(host);
  settleCall(host, kitId, ended.state, "local");
  closeProvider(host, generation);
  keepMessageCutShort(host, kitId);
  hearCallCutShort(host);
  flushMedia(host);
  ended.state.flowActivated = false;
  if (host.memory.boundIntentId) {
    rememberClosed(ended.state, host.memory.boundIntentId);
  }
  host.memory.boundIntentId = null;
  host.write(kitId, ended.state);
  await armPresence(host, kitId);
  const endedEpoch = host.memory.socketEpoch;
  send(ws, {
    v: 0,
    type: "hangup",
    reason: "local",
    cause: source,
    scope: "session",
    generation,
    sessionId,
    serverEpoch: gate.state.serverEpoch,
    connectionId: host.memory.connectionId ?? "",
    socketEpoch: endedEpoch,
    nextSocketEpoch: endedEpoch + 1,
  });
  send(ws, {
    v: 0,
    type: "ack",
    ref: source === "cancel" ? "cancel" : "hangup",
    generation,
    sessionId,
    socketEpoch: endedEpoch,
    serverEpoch: gate.state.serverEpoch,
    connectionId: host.memory.connectionId ?? "",
  });
  bumpEpoch(host, ws);
  sendStatus(ws, ended.state);
}

export function closeOwned(
  host: DeviceHost,
  state: KitMachineState,
  ws: WebSocket,
  ticket: BindTicket,
  reason: "local" | "refused",
  error: CallError,
): void {
  if (host.memory.pendingBind?.ticket !== ticket.ticket) return;
  closeUnbound(host, state, ws, ticket.intentId, reason, error);
}

function closeUnbound(
  host: DeviceHost,
  state: KitMachineState,
  ws: WebSocket,
  intentId: string,
  reason: "local" | "refused",
  error?: CallError,
  keepEpoch = false,
): void {
  const ticket = host.memory.pendingBind;
  const socketEpoch = ticket?.socketEpoch ?? host.memory.socketEpoch;
  const connectionId = ticket?.connectionId ?? host.memory.connectionId ?? "";
  if (host.memory.pendingBind && host.memory.pendingBind.intentId !== intentId) return;
  host.memory.pendingBind = null;
  const kitId = host.memory.kitId;
  if (kitId) {
    const gate = host.gate(kitId);
    if (gate.ok) {
      // Picked up, then put down or refused before the call was connected.
      closeAgentCall(host, gate.state.pendingAttempt?.agentCall, reason === "local" ? "declined" : "ended", reason === "local" ? "hung_up" : "failed");
      rememberClosed(gate.state, intentId);
      gate.state.pendingAttempt = null;
      gate.state.flowActivated = false;
      host.write(kitId, gate.state);
    }
  }
  if (!keepEpoch) bumpEpoch(host, ws);
  try {
    send(ws, {
      v: 0,
      type: "attempt_closed",
      intentId,
      socketEpoch,
      nextSocketEpoch: host.memory.socketEpoch,
      serverEpoch: state.serverEpoch,
      connectionId,
      reason,
    });
    if (error) sendError(ws, host, state, error, "attempt", true, { intentId, socketEpoch });
    sendStatus(ws, state.session ? state : { ...state, status: state.presence === "fresh" ? "idle" : state.status });
  } catch {
    host.memory.notifyFailed = true;
  }
  if (host.memory.kitId) void armPresence(host, host.memory.kitId).catch(() => undefined);
}

async function onDeviceAudio(ws: WebSocket, kitId: string, message: ArrayBuffer, host: DeviceHost): Promise<void> {
  const gate = host.gate(kitId);
  if (!gate.ok) return;
  if (message.byteLength < 1 || message.byteLength > DEVICE_AUDIO_FRAME_MAX_BYTES) {
    if (allowError(host)) sendError(ws, host, gate.state, "payload_too_large", "session", false, null);
    return;
  }
  const head = host.memory.uplink[0];
  const session = gate.state.session;
  if (head && session && !host.memory.provider && speakingNow(gate.state)) {
    // Heard by no one while the Worker speaks. Not recorded either: the recording is of a conversation. While it
    // listens for an answer, the Worker hears it for that answer only.
    releaseUplinkHead(host, head);
    if (message.byteLength !== head.byteLength) return;
    if (gate.state.speech?.listenUntil !== undefined) hearAnswer(host, kitId, new Uint8Array(message));
    else host.memory.speech?.spokenOver.push(new Uint8Array(message));
    return;
  }
  if (!session?.providerReady || !host.memory.provider || !head) {
    if (allowError(host)) sendError(ws, host, gate.state, "unsupported", "session", false, null);
    return;
  }
  if (message.byteLength !== head.byteLength) {
    const expectedSeq = head.seq;
    releaseUplinkHead(host, head);
    if (allowError(host)) sendError(ws, host, gate.state, "unsupported", "session", false, { expectedSeq });
    return;
  }
  const now = Date.now();
  if (now - host.memory.uplinkWindowStart > 1_000) {
    host.memory.uplinkWindowStart = now;
    host.memory.uplinkBytesInWindow = 0;
  }
  if (host.memory.uplinkBytesInWindow + message.byteLength > UPLINK_BYTE_BUDGET) {
    releaseUplinkHead(host, head);
    if (allowError(host)) sendError(ws, host, gate.state, "backpressure", "session", false, null);
    return;
  }
  host.memory.uplinkBytesInWindow += message.byteLength;
  host.memory.uplink.shift();
  host.memory.nextUplinkSeq = head.seq + 1;
  if (host.memory.nextUplinkSeq >= WIRE_SEQ_MAX_EXCLUSIVE) {
    await endBoundSession(host, kitId, session.generation, "policy", "seq_exhausted");
    return;
  }
  // Computer actions decide what of the caller's audio goes on: none while a PIN request is open, and on a call with a
  // PIN-protected action frames delayed for detection with touch tones blanked (CallActions.audio). Both the model and
  // the recording get only what comes out.
  const received = new Uint8Array(message);
  if (host.memory.agentTalk?.live && pcmPeak(received) >= QUIET_PEAK) host.memory.agentTalk.callerLoudAt = now;
  const talk = host.memory.agentTalk?.stop.audio(received);
  if (talk?.stop) {
    stopAgentTalk(host, kitId, gate.state);
    return;
  }
  for (const bytes of talk?.pass ?? host.memory.actions?.audio(received) ?? [received]) {
    // Background sound that never pauses keeps Gemini waiting for the caller to finish. After a long unbroken stretch
    // the model is sent silence instead, so it answers (caller-turn-guard.ts). The recording below keeps the real audio.
    const agentAudible = host.memory.pendingDownlink.length > 0 || host.memory.downlink.length > 0;
    const action = callerFrame(host.memory.turnGuard, bytes, agentAudible);
    if (action === "close") noteProvider(host, "caller_turn_closed");
    const heard = action === "pass" ? bytes : new Uint8Array(bytes.byteLength);
    for (const out of host.memory.voice?.callerAudio(heard) ?? []) host.memory.provider.send(out);
    // After the provider has the audio. A throw here must not skip the send or end the call.
    try {
      host.memory.capture?.addUplink(bytes, now);
    } catch {
      /* The call continues. A failed write abandons the recording on its own. */
    }
  }
}

function reserveUplink(ws: WebSocket, host: DeviceHost, state: KitMachineState, seq: number, byteLength: number): void {
  if (host.memory.uplink.some((slot) => slot.seq === seq)) return;
  const expected = host.memory.nextUplinkSeq + host.memory.uplink.length;
  if (seq > expected && host.memory.uplink.length === 0) {
    // A gap with nothing reserved: frames this Worker refused earlier, which the kit has already numbered past.
    // The numbers only pair a descriptor with its bytes, so the count resumes from the kit's. Without this, one
    // refused frame would make every later one "unexpected" and the caller would go unheard for the rest of the call.
    host.memory.nextUplinkSeq = seq;
  } else if (seq !== expected) {
    // Behind the count (a replay), or a gap while a reserved frame is still waiting for its bytes.
    if (allowError(host)) sendError(ws, host, state, "unsupported", "session", false, null);
    return;
  }
  if (host.memory.uplink.length >= 2) {
    if (allowError(host)) sendError(ws, host, state, "backpressure", "session", false, null);
    return;
  }
  host.memory.uplink.push({ seq, byteLength });
  send(ws, { v: 0, type: "ack", ref: "audio_in", seq });
}

/**
 * How much provider audio may wait for the kit: 30 seconds. A model sends a reply faster than it is spoken, and the
 * kit can only be handed four frames at a time, so the rest waits here and goes out as the kit returns credit.
 */
const PENDING_DOWNLINK_CAP_BYTES = DOWNLINK_RATE_HZ * 2 * 30;

function downlinkWindowHasRoom(host: DeviceHost, byteLength: number): boolean {
  const buffer = { bytes: host.memory.outboundAudioBytes };
  return enqueueAudio(buffer, byteLength) !== "backpressure" && host.memory.downlink.length < DOWNLINK_QUEUE_FRAMES;
}

function sendDownlinkNow(host: DeviceHost, ws: WebSocket, bytes: Uint8Array): void {
  host.memory.outboundAudioBytes += bytes.byteLength;
  const seq = host.memory.downlinkSeq;
  host.memory.downlinkSeq += 1;
  host.memory.downlink.push({ seq, byteLength: bytes.byteLength });
  send(ws, { v: 0, type: "audio_out", seq, format: "pcm_s16le_24000", byteLength: bytes.byteLength });
  ws.send(bytes);
  try {
    host.memory.capture?.addDownlink(bytes, Date.now());
  } catch {
    /* The call continues. A failed write abandons the recording on its own. */
  }
}

function clearPendingDownlink(host: DeviceHost): void {
  host.memory.pendingDownlink = [];
  host.memory.pendingDownlinkBytes = 0;
}

/** Sends waiting audio while the window has room. Called whenever the kit returns credit. */
function drainDownlink(host: DeviceHost, ws: WebSocket): void {
  while (host.memory.pendingDownlink.length > 0 && host.memory.downlinkSeq < WIRE_SEQ_MAX_EXCLUSIVE) {
    const next = host.memory.pendingDownlink[0];
    if (!next || !downlinkWindowHasRoom(host, next.byteLength)) return;
    host.memory.pendingDownlink.shift();
    host.memory.pendingDownlinkBytes = Math.max(0, host.memory.pendingDownlinkBytes - next.byteLength);
    sendDownlinkNow(host, ws, next);
  }
}

function enqueueDownlink(
  host: DeviceHost,
  ws: WebSocket,
  state: KitMachineState,
  bytes: Uint8Array,
): "sent" | "queued" | "blocked" | "overflow" | "exhausted" {
  if (host.memory.downlinkSeq >= WIRE_SEQ_MAX_EXCLUSIVE) return "exhausted";
  if (pcmDurationMs(bytes.byteLength, DOWNLINK_RATE_HZ) === null || bytes.byteLength > DOWNLINK_FRAME_MAX_BYTES) {
    host.memory.droppedProviderAudio += bytes.byteLength;
    return "blocked";
  }
  // Order is kept: nothing overtakes audio that is already waiting.
  if (host.memory.pendingDownlink.length === 0 && downlinkWindowHasRoom(host, bytes.byteLength)) {
    sendDownlinkNow(host, ws, bytes);
    return "sent";
  }
  if (host.memory.pendingDownlinkBytes + bytes.byteLength > PENDING_DOWNLINK_CAP_BYTES) {
    // The hold itself is full: this audio is lost, and the kit is told.
    if (allowError(host)) sendError(ws, host, state, "backpressure", "session", false, null);
    host.memory.droppedProviderAudio += bytes.byteLength;
    return "overflow";
  }
  // The kit is told once, when holding starts. Holding is the normal case for any long reply, and the error
  // budget is shared with replies the kit is actually waiting for, so it is not spent on every held frame.
  if (host.memory.pendingDownlink.length === 0 && allowError(host)) {
    sendError(ws, host, state, "backpressure", "session", false, null);
  }
  host.memory.pendingDownlink.push(bytes);
  host.memory.pendingDownlinkBytes += bytes.byteLength;
  return "queued";
}

function releaseAck(host: DeviceHost, seq: number): void {
  if (host.memory.freedDownlink.includes(seq)) return;
  const index = host.memory.downlink.findIndex((slot) => slot.seq === seq);
  if (index < 0) return;
  const slot = host.memory.downlink[index];
  if (!slot) return;
  host.memory.downlink.splice(index, 1);
  host.memory.outboundAudioBytes = Math.max(0, host.memory.outboundAudioBytes - slot.byteLength);
  host.memory.freedDownlink.push(seq);
  if (host.memory.freedDownlink.length > FREED_ACK_BOUND) host.memory.freedDownlink.shift();
}

function closeProvider(host: DeviceHost, generation: number): void {
  if (host.memory.providerGeneration !== generation) return;
  const socket = host.memory.provider;
  host.memory.provider = null;
  host.memory.actions?.close();
  host.memory.actions = undefined;
  host.memory.voice = null;
  host.memory.providerGeneration = 0;
  if (socket) {
    host.memory.closedProvider = socket;
    closeSocket(socket);
  }
}

function closeSocket(socket: WebSocket): void {
  try {
    socket.close(1000, "closed");
  } catch {
    // The peer may already be gone.
  }
}

function allowControl(host: DeviceHost): boolean {
  const now = Date.now();
  if (now - host.memory.windowStart > CONTROL_WINDOW_MS) {
    host.memory.windowStart = now;
    host.memory.controlCount = 0;
  }
  host.memory.controlCount += 1;
  return host.memory.controlCount <= CONTROL_LIMIT;
}

async function loadAssignment(
  env: Env,
  kitId: string,
  /** The alarm this call answered. Its flow runs instead of the phone's own; a removed alarm runs the phone's own. */
  alarmId?: string,
): Promise<
  | {
      ok: true;
      flow: import("../../../shared/contracts/flow").FlowRevision;
      optedIn: boolean;
      prompt: string;
      language: AgentLanguage;
      /** The Talk to AI step's agent. */
      provider: AiVoiceId;
      /** The Talk to AI step's own voice. Null: the agent's default. */
      voice: string | null;
      companionActions?: string[];
      /** The Talk to AI step the call opens, after any Send a text steps before it. Null when the walk reaches none. */
      agentStepId: string | null;
      /** Send a text steps before that Talk to AI step, or before the end of a call with none. In order. */
      textsBefore: TextStep[];
      /** Send to a webhook steps before that step, likewise. */
      webhooksBefore: WebhookStep[];
      /** Say a message steps before that Talk to AI step, or before the end of a call with none. Spoken in order. */
      saysBefore: SayStep[];
      /**
       * Say a message and Read my calendar steps together, in flow order: what the Worker speaks before Talk to AI, the
       * question, or the end. A Read my calendar step set to hand its events to Talk to AI is not spoken when one follows.
       */
      spokenBefore: SpokenStep[];
      /**
       * The walk from the entry reaches the end, or a question, with no Talk to AI first: the Worker runs the call, with
       * no AI, at least until the answer (and the walk after it may open Talk to AI).
       */
      speechOnly: boolean;
      /** The Ask a question step the walk from the entry stops at, or null. */
      gather: GatherStep | null;
      /** Set when that question is the first part of a Leave a message for an agent step. */
      message: MessagePlan | null;
      /** Set when the walk stops at a Connect to my agent step: at its PIN, or as the Talk to AI step the call opens. */
      live: LivePlan | null;
      /** How often the walk from the entry reached each step: counted on for the rest of the call. */
      visits: Map<string, number>;
    }
  | { ok: false; reason: "missing" }
  | { ok: false; reason: "emergency"; target: string | null }
> {
  const alarmFlowId = alarmId ? ((await answeredAlarm(env, alarmId, kitId))?.flowId ?? null) : null;
  // An alarm's flow, when it still has an applied revision; otherwise the phone's own.
  const alarmCandidate = alarmFlowId
    ? await env.CONFIG_DB.prepare(
        `SELECT k.ai_opt_in AS opted_in, f.revision AS revision, f.definition_json AS definition_json
         FROM kit k
         JOIN flow_revision f ON f.flow_id = ?2 AND f.applied = 1
         WHERE k.kit_id = ?1
         ORDER BY f.revision DESC
         LIMIT 1`,
      )
        .bind(kitId, alarmFlowId)
        .first<{ opted_in: number; revision: number; definition_json: string }>()
    : null;
  // An alarm's flow that cannot run a call (it stops at a step the Worker does not run, or no longer validates) gives way to the
  // phone's own, so a person who picks up an alarm still gets a call.
  const alarmRow = alarmCandidate && alarmFlowRuns(alarmCandidate, env) ? alarmCandidate : null;
  const row =
    alarmRow ??
    (await env.CONFIG_DB.prepare(
      `SELECT k.ai_opt_in AS opted_in, f.revision AS revision, f.definition_json AS definition_json
       FROM kit k
       JOIN flow_assignment a ON a.kit_id = k.kit_id
       JOIN flow_revision f ON f.flow_id = a.flow_id AND f.applied = 1
       WHERE k.kit_id = ?
       ORDER BY f.revision DESC
       LIMIT 1`,
    )
      .bind(kitId)
      .first<{ opted_in: number; revision: number; definition_json: string }>());
  if (!row) return { ok: false, reason: "missing" };
  let parsed: unknown;
  try {
    // The latest applied revision row is authoritative for the revision number the next call pins.
    parsed = { ...(JSON.parse(row.definition_json) as Record<string, unknown>), revision: row.revision };
  } catch {
    return { ok: false, reason: "missing" };
  }
  const extraEmergencyNumbers = parseExtraEmergencyNumbers((env as { EMERGENCY_EXTRA_NUMBERS?: unknown }).EMERGENCY_EXTRA_NUMBERS);
  const validated = validateFlow(parsed, {
    extraEmergencyNumbers,
    // An applied revision may still hold an invisible character that was legal when it was saved.
    storedPrompt: true,
  });
  if (!validated.ok) {
    // An earlier schema error must not hide an emergency target: the refusal is still emergency.
    const target = emergencyDialTarget(parsed, extraEmergencyNumbers);
    if (target !== null || validated.errors.some((error) => error.code === "emergency_not_configurable_in_flow")) {
      return { ok: false, reason: "emergency", target };
    }
    return { ok: false, reason: "missing" };
  }
  // The step runner walks from the entry through Send a text steps; the call opens the Talk to AI step it reaches.
  const visits = new Map<string, number>();
  const { walk, message, live } = await walkCall(env, kitId, validated.flow, validated.flow.entryStepId, [], visits);
  const entry = walk.stop.kind === "agent" ? walk.stop.step : undefined;
  const gather = walk.stop.kind === "gather" ? walk.stop.step : null;
  const plan = entry ? await agentCallPlan(env, entry) : { prompt: "", language: agentStepLanguage({}), provider: "gemini" as const, voice: null };
  const runs = entry !== undefined || gather !== null || walk.stop.kind === "end";
  return {
    ok: true,
    flow: validated.flow,
    optedIn: row.opted_in === 1,
    ...plan,
    agentStepId: entry?.id ?? null,
    textsBefore: runs ? walk.texts : [],
    webhooksBefore: runs ? walk.webhooks : [],
    saysBefore: runs ? walk.says : [],
    spokenBefore: runs ? walk.spoken : [],
    speechOnly: walk.stop.kind === "end" || gather !== null,
    gather,
    message,
    live,
    visits,
  };
}

/** A personal agent's call in the shape of a flow: the Worker asks whether to talk, and no AI or flow step follows. */
function agentAssignment(call: AgentCallPlan): Extract<Awaited<ReturnType<typeof loadAssignment>>, { ok: true }> {
  return {
    ok: true,
    flow: agentCallFlow(call),
    optedIn: false,
    prompt: "",
    language: agentStepLanguage({}),
    provider: "gemini",
    voice: null,
    agentStepId: null,
    textsBefore: [],
    webhooksBefore: [],
    saysBefore: [],
    spokenBefore: [],
    speechOnly: true,
    message: null,
    live: null,
    gather: acceptPrompt(call),
    visits: new Map(),
  };
}

const CALL_OVER = "That call is already over. Goodbye.";

/** A call that says these words (after any waiting messages) and hangs up, in the shape of a flow. */
function wordsOnly(name: string, words: string[]): Extract<Awaited<ReturnType<typeof loadAssignment>>, { ok: true }> {
  const says = words.map((text, index): SayStep => ({ id: `say_${index + 1}`, type: "play", text, nextStepId: null }));
  const end: HangupStep = { id: "say_end", type: "hangup", reason: "completed" };
  return {
    ok: true,
    flow: { schemaVersion: FLOW_SCHEMA_VERSION, flowId: "words_only", name, revision: 1, entryStepId: end.id, steps: [end] },
    optedIn: false,
    prompt: "",
    language: agentStepLanguage({}),
    provider: "gemini",
    voice: null,
    agentStepId: null,
    textsBefore: [],
    webhooksBefore: [],
    saysBefore: says,
    spokenBefore: says,
    speechOnly: true,
    gather: null,
    message: null,
    live: null,
    visits: new Map(),
  };
}

/**
 * Whether a pick-up would run this, by the same rules that refuse it below. A flow that dials an emergency number counts
 * as one that runs, so its own refusal stands.
 */
async function canRun(env: Env, loaded: Awaited<ReturnType<typeof loadAssignment>>): Promise<boolean> {
  if (!loaded.ok) return loaded.reason === "emergency";
  if (loaded.saysBefore.length > SAYS_BEFORE_MAX || calendarCount(loaded.spokenBefore) > CALENDAR_STEPS_MAX) return false;
  if (loaded.speechOnly) return true;
  return loaded.optedIn && loaded.agentStepId !== null && loaded.prompt !== "" && aiSetupOk(env, loaded.provider, loaded.prompt, loaded.language) && (await aiVoiceHasKey(env, loaded.provider));
}

/** The call's setup can be built for this AI voice. Only Gemini has a model to check, from `GEMINI_LIVE_MODEL`. */
function aiSetupOk(env: Env, provider: AiVoiceId, prompt: string, language: AgentLanguage): boolean {
  return provider !== "gemini" || buildSetupMessage(env.GEMINI_LIVE_MODEL, prompt, { language }).ok;
}

/** What a call needs to open a Talk to AI step: its prompt as the call reads it, its language, its agent and voice. */
async function agentCallPlan(
  env: Env,
  entry: AgentStep,
): Promise<{ prompt: string; language: AgentLanguage; provider: AiVoiceId; voice: string | null; companionActions?: string[] }> {
  // A published revision's promptText is the draft the owner applied. Older revisions keep the table body.
  let tableBody = "";
  if (typeof entry.promptText !== "string" || entry.promptText.length === 0) {
    const promptRow = await env.CONFIG_DB.prepare("SELECT body FROM prompt WHERE prompt_id = ?")
      .bind(entry.promptId)
      .first<{ body: string }>();
    tableBody = promptRow?.body ?? "";
  }
  return { prompt: promptBodyForCall(entry, tableBody), language: agentStepLanguage(entry), provider: stepAgent(entry), voice: entry.voice ?? null, companionActions: entry.companionActions };
}

/** Say a message steps among these, which `SAYS_BEFORE_MAX` limits. Read my calendar steps are not counted. */
function sayCount(steps: readonly SpokenStep[]): number {
  return steps.filter((step) => step.type !== "calendar").length;
}

/** Read my calendar steps among these. */
function calendarCount(steps: readonly SpokenStep[]): number {
  return steps.filter((step) => step.type === "calendar").length;
}

/** Whether the Worker speaks this step: always for Say a message; for Read my calendar, unless Talk to AI takes it. */
function spokenAloud(step: SpokenStep, toAi: boolean): boolean {
  return step.type !== "calendar" || step.deliver === "say" || !toAi;
}

function alarmFlowRuns(row: { revision: number; definition_json: string }, env: Env): boolean {
  try {
    const parsed = { ...(JSON.parse(row.definition_json) as Record<string, unknown>), revision: row.revision };
    const extraEmergencyNumbers = parseExtraEmergencyNumbers((env as { EMERGENCY_EXTRA_NUMBERS?: unknown }).EMERGENCY_EXTRA_NUMBERS);
    const validated = validateFlow(parsed, { extraEmergencyNumbers, storedPrompt: true });
    if (!validated.ok) return false;
    const walk = walkFrom(validated.flow, validated.flow.entryStepId);
    if (walk.stop.kind !== "agent" && walk.stop.kind !== "end" && walk.stop.kind !== "gather" && walk.stop.kind !== "agent_message" && walk.stop.kind !== "connect_agent") return false;
    // Words that cannot be spoken would refuse the call when answered; better to ring with the fallback.
    const gather = walk.stop.kind === "gather" ? walk.stop.step : null;
    const voiced = walk.spoken.filter((step) => spokenAloud(step, walk.stop.kind === "agent"));
    const speaks = voiced.length > 0 || Boolean(gather?.promptText) || gather?.input === "speech" || walk.stop.kind === "agent_message" || walk.stop.kind === "connect_agent";
    if (speaks && !ttsConfigured(env)) return false;
    if (sayCount(walk.spoken) > SAYS_BEFORE_MAX || calendarCount(walk.spoken) > CALENDAR_STEPS_MAX) return false;
    // A flow that only hangs up, with nothing to say or send, would wake someone for nothing.
    return walk.stop.kind !== "end" || walk.spoken.length > 0 || walk.texts.length > 0 || walk.webhooks.length > 0;
  } catch {
    return false;
  }
}

function rehydrate(host: DeviceHost, ws: WebSocket, state?: KitMachineState | null): SocketAttachment | null {
  const attached = attachmentOf(host, ws);
  if (!attached || attached.replaced) return null;
  const known = state === undefined ? host.gate(attached.kitId) : { ok: state !== null, state };
  if (known.ok && known.state?.connectionId && known.state.connectionId !== attached.connectionId) return null;
  host.memory.kitId = attached.kitId;
  host.memory.connectionId = attached.connectionId;
  host.memory.socketEpoch = attached.socketEpoch;
  host.memory.device = ws;
  return attached;
}

function restorePending(host: DeviceHost, kitId: string): void {
  if (host.memory.pendingBind) return;
  const gate = host.gate(kitId);
  if (!gate.ok || !gate.state.pendingAttempt) return;
  const pending = gate.state.pendingAttempt;
  const ws = liveSockets(host).find((socket) => attachmentOf(host, socket)?.connectionId === pending.connectionId);
  if (!ws) {
    gate.state.pendingAttempt = null;
    host.write(kitId, gate.state);
    return;
  }
  const attached = attachmentOf(host, ws);
  host.memory.bindSerial = Math.max(host.memory.bindSerial, pending.ticket);
  host.memory.pendingBind = {
    ticket: pending.ticket,
    intentId: pending.intentId,
    socketEpoch: pending.socketEpoch,
    serverEpoch: pending.serverEpoch ?? gate.state.serverEpoch,
    credentialGeneration: pending.credentialGeneration ?? attached?.credentialGeneration ?? 0,
    connectionId: pending.connectionId,
    ws,
  };
  host.memory.inbound = pending.inbound === true;
}

function bumpEpoch(host: DeviceHost, ws: WebSocket): void {
  const attached = attachmentOf(host, ws);
  const floor = Math.max(host.memory.socketEpoch, attached?.socketEpoch ?? 0);
  host.memory.socketEpoch = floor + 1;
  if (attached) host.serialize(ws, { ...attached, socketEpoch: host.memory.socketEpoch });
}

/** Closed intent ids kept per connection. At the cap the oldest id is evicted (FIFO); a new intent is never refused. */
export const CLOSED_INTENT_CAP = 32;

function rememberClosed(state: KitMachineState, intentId: string | null): void {
  if (!intentId) return;
  const closed = state.closedIntentIds ?? [];
  if (closed.includes(intentId)) return;
  const next = [...closed, intentId];
  // Staleness of an evicted id is still enforced by socketEpoch: every close bumps the epoch, and an offhook must
  // carry the current epoch (or be the unscoped first attempt on a fresh connection).
  state.closedIntentIds = next.length > CLOSED_INTENT_CAP ? next.slice(next.length - CLOSED_INTENT_CAP) : next;
}

function noteRefusal(host: DeviceHost, state: KitMachineState, ws: WebSocket, ticket: BindTicket, error: CallError): void {
  closeOwned(host, state, ws, ticket, "refused", error);
}

const SESSION_RECHECK_MS = 5_000;

async function armSessionWatch(host: DeviceHost, kitId: string): Promise<void> {
  const gate = host.gate(kitId);
  if (!gate.ok || !gate.state.session) return;
  await scheduleAlarm(host, kitId);
}

async function armPresence(host: DeviceHost, kitId: string): Promise<void> {
  const gate = host.gate(kitId);
  if (!gate.ok || gate.state.session) return;
  if (gate.state.presence === "fresh" && gate.state.presenceDeadline !== undefined && Date.now() >= gate.state.presenceDeadline) {
    host.write(kitId, expirePresence(gate.state).state);
    noteKitLink(host, kitId, liveSockets(host).length > 0 ? "kit_link_expired" : "kit_link_unrecorded_drop");
  }
  await scheduleAlarm(host, kitId);
}

/**
 * Earliest pending deadline for this kit, or null when nothing is pending:
 * a pending bind (now), the bound-session watch, the ring timeout, and the presence deadline.
 */
export function nextAlarmDeadline(host: DeviceHost, state: KitMachineState, now: number): number | null {
  const candidates: number[] = [];
  if (host.memory.pendingBind || state.pendingAttempt) candidates.push(now);
  if (state.session) {
    const started = state.sessionStartedAt ?? now;
    const endAt = started + (state.maxDurationMs ?? 300_000);
    const speaking = state.speech?.generation === state.session.generation;
    const setupAt = state.session.agentReady || speaking ? endAt : (state.providerFrom ?? started) + PROVIDER_SETUP_TIMEOUT_MS;
    const speechAt = speaking ? (state.speech?.finishAt ?? state.speech?.listenUntil ?? endAt) : endAt;
    candidates.push(Math.min(endAt, setupAt, speechAt, now + SESSION_RECHECK_MS));
  } else if (state.presence === "fresh" && state.presenceDeadline !== undefined) {
    candidates.push(state.presenceDeadline);
  }
  if (state.ring?.deadline !== undefined) candidates.push(state.ring.deadline);
  return candidates.length > 0 ? Math.min(...candidates) : null;
}

/**
 * The only place this module schedules the Durable Object alarm (apart from the immediate pending-bind alarm).
 * It sets min(existing future alarm, earliest deadline), so a ping, an offer, or an accept never pushes the alarm
 * past an earlier deadline. An alarm at or before now is treated as firing and is replaced.
 */
export async function scheduleAlarm(host: DeviceHost, kitId: string): Promise<void> {
  const gate = host.gate(kitId);
  if (!gate.ok) return;
  const now = Date.now();
  const desired = nextAlarmDeadline(host, gate.state, now);
  const existing = await host.getAlarm();
  if (desired === null) {
    if (existing !== null) await host.deleteAlarm();
    return;
  }
  const when = existing !== null && existing > now ? Math.min(existing, desired) : desired;
  if (existing !== when) await host.setAlarm(when);
}

function deviceSocket(host: DeviceHost): WebSocket | null {
  return liveSockets(host).find((ws) => attachmentOf(host, ws) !== null) ?? null;
}

function expireRing(host: DeviceHost, kitId: string, state: KitMachineState, reason: "no_answer" | "answered_elsewhere" | "cancelled"): void {
  const ring = state.ring;
  if (!ring) return;
  host.write(kitId, endUnansweredRing(state).state);
  noteProvider(host, reason === "no_answer" ? "ring_no_answer" : "ring_cancelled");
  noteRing(host, kitId, ring, reason !== "no_answer");
  const socket = deviceSocket(host);
  if (!socket) return;
  try {
    send(socket, { v: 0, type: "ring_cancel", ringId: ring.ringId, reason });
  } catch {
    host.memory.notifyFailed = true;
  }
}

/**
 * Server-to-kit ring. The kit's own state decides: a kit with a call, a ring, or a pick-up in progress is `busy`
 * and is sent nothing; a kit with no admitted socket is `offline`. `peers` are the other kits offered this ring.
 * Nothing retries.
 */
export async function offerDeviceRing(
  host: DeviceHost,
  kitId: string,
  ringId: string,
  deadline: number,
  peers?: string[],
  groupId?: string,
  alarm?: { alarmId: string; label: string },
  agentCallId?: string,
): Promise<{ ok: true; state: KitMachineState } | { ok: false; error: "unauthorized" | "busy" | "offline"; state: KitMachineState | null }> {
  let result: { ok: true; state: KitMachineState } | { ok: false; error: "unauthorized" | "busy" | "offline"; state: KitMachineState | null } = {
    ok: false,
    error: "unauthorized",
    state: null,
  };
  await enqueueTurn(host, async () => {
    // A cancel closes the call's record and then takes a turn here. One that came first is seen in the record, and one
    // that comes later finds the ring.
    const calledOff = agentCallId !== undefined && !(await mayStillRing(host.env, agentCallId, kitId).catch(() => false));
    const gate = host.gate(kitId);
    if (!gate.ok) return;
    // Another phone answered this ring before this offer got here. Ringing now would ring after the answer.
    const answeredAlready = host.memory.withdrawnRingId === ringId;
    if (answeredAlready) host.memory.withdrawnRingId = null;
    if (answeredAlready || calledOff || gate.state.session || gate.state.ring || host.memory.pendingBind || gate.state.pendingAttempt) {
      result = { ok: false, error: "busy", state: gate.state };
      return;
    }
    const socket = liveSockets(host).find((ws) => attachmentOf(host, ws)?.admitted === true) ?? null;
    if (!socket || gate.state.presence !== "fresh") {
      result = { ok: false, error: "offline", state: gate.state };
      return;
    }
    const offered = offerRing(gate.state, ringId);
    if (!offered.ok) {
      result = { ok: false, error: "busy", state: gate.state };
      return;
    }
    offered.state.ring = {
      ringId,
      acknowledged: false,
      deadline,
      offeredAt: Date.now(),
      ...(peers !== undefined ? { peers: [...peers] } : {}),
      ...(groupId !== undefined ? { groupId } : {}),
      ...(alarm !== undefined ? { alarm } : {}),
      ...(agentCallId !== undefined ? { agentCall: { callId: agentCallId } } : {}),
    };
    host.write(kitId, offered.state);
    try {
      send(socket, { v: 0, type: "ring", ringId, deadline });
    } catch {
      const cleared = host.gate(kitId);
      if (cleared.ok) host.write(kitId, endUnansweredRing(cleared.state).state);
      result = { ok: false, error: "offline", state: gate.state };
      return;
    }
    noteProvider(host, "ring_offered");
    await scheduleAlarm(host, kitId);
    result = { ok: true, state: offered.state };
  });
  return result;
}

/**
 * Withdraws this kit's ring, if any (with `ringId`: only that ring), and tells the kit to stop ringing. Answers the
 * ring withdrawn, the kits it was offered with and the group that started it (group rings only), or null when
 * nothing was withdrawn.
 *
 * A ring answered elsewhere can be withdrawn here before its own offer has arrived, when the answer was that fast.
 * The id is remembered so the late offer is declined instead of ringing a phone after the call was answered. It is
 * kept in memory only: the offer follows within moments or not at all.
 */
export async function cancelDeviceRing(
  host: DeviceHost,
  kitId: string,
  reason: "answered_elsewhere" | "cancelled",
  ringId?: string,
): Promise<{ ringId: string; peers: string[]; groupId?: string } | null> {
  let withdrawn: { ringId: string; peers: string[]; groupId?: string } | null = null;
  await enqueueTurn(host, async () => {
    const gate = host.gate(kitId);
    if (!gate.ok) return;
    const ring = gate.state.ring;
    if (!ring || (ringId !== undefined && ring.ringId !== ringId)) {
      if (ringId !== undefined && reason === "answered_elsewhere") host.memory.withdrawnRingId = ringId;
      return;
    }
    withdrawn = { ringId: ring.ringId, peers: [...(ring.peers ?? [])], ...(ring.groupId !== undefined ? { groupId: ring.groupId } : {}) };
    expireRing(host, kitId, gate.state, reason);
    await scheduleAlarm(host, kitId);
  });
  return withdrawn;
}

/**
 * First pick-up wins: the answered ring is withdrawn from the other kits it was offered to, all at once.
 *
 * A group ring carries its `peers` (an empty list when it reached this kit alone), so the kits told to stop are the
 * ones that were rung together, whatever group each is in by now, and only that ring is withdrawn from them. A ring
 * from the per-kit ring route carries no `peers` at all; for that one the kit's current group is used, as before
 * group rings existed, and any ring on those kits is withdrawn.
 */
async function cancelRingElsewhere(host: DeviceHost, kitId: string, ringId: string, peers: string[] | undefined): Promise<void> {
  try {
    let others: string[];
    let scoped: string | undefined;
    if (peers !== undefined) {
      others = peers.filter((peer) => peer !== kitId);
      scoped = ringId;
    } else {
      const members = await host.env.CONFIG_DB.prepare(
        "SELECT kit_id FROM kit WHERE group_id = (SELECT group_id FROM kit WHERE kit_id = ?) AND kit_id != ?",
      )
        .bind(kitId, kitId)
        .all<{ kit_id: string }>();
      others = members.results.map((member) => member.kit_id);
      scoped = undefined;
    }
    const results = await Promise.allSettled(
      others.map((other) => host.env.KIT_PRESENCE.getByName(other).operatorCancelRing(other, "answered_elsewhere", scoped)),
    );
    // A failed cancel leaves that ring to its own timeout. It never blocks this answer.
    if (results.some((result) => result.status === "rejected")) noteProvider(host, "ring_cancel_failed");
    noteProvider(host, "ring_withdrawn_elsewhere");
  } catch {
    noteProvider(host, "ring_cancel_failed");
  }
}

function uplinkAdmitted(host: DeviceHost, state: KitMachineState): boolean {
  if (!state.session || !host.memory.flowActivated) return false;
  return state.session.providerReady || speakingNow(state);
}

/** The Worker runs the live call, and no AI is about to open: it hangs up or asks a question next. */
function workerRunCall(state: KitMachineState): boolean {
  return speakingNow(state) && state.speech?.then !== "agent";
}

/** The Worker is speaking on this call, and the caller's audio is taken and dropped: nothing listens to it. */
function speakingNow(state: KitMachineState): boolean {
  return state.session !== null && state.speech?.generation === state.session.generation;
}

function releaseUplinkHead(host: DeviceHost, head: MediaSlot): void {
  host.memory.uplink.shift();
  host.memory.nextUplinkSeq = head.seq + 1;
}

function clearPendingAttempt(host: DeviceHost, kitId: string): void {
  const gate = host.gate(kitId);
  if (!gate.ok || !gate.state.pendingAttempt) return;
  gate.state.pendingAttempt = null;
  host.write(kitId, gate.state);
}

function allowMedia(host: DeviceHost): boolean {
  const now = Date.now();
  if (now - host.memory.mediaWindowStart > 1_000) {
    host.memory.mediaWindowStart = now;
    host.memory.mediaCount = 0;
  }
  host.memory.mediaCount += 1;
  return host.memory.mediaCount <= MEDIA_DESCRIPTORS_PER_SECOND;
}

function allowError(host: DeviceHost): boolean {
  const now = Date.now();
  if (now - host.memory.errorWindowStart > 10_000) {
    host.memory.errorWindowStart = now;
    host.memory.errorCount = 0;
  }
  host.memory.errorCount += 1;
  return host.memory.errorCount <= 12;
}

type DirectoryFact = "issued" | "withdrawn" | "unavailable";

async function readIssued(host: DeviceHost, attached: SocketAttachment): Promise<DirectoryFact> {
  try {
    const row = await host.env.CONFIG_DB.prepare("SELECT generation, revoked_at FROM kit_credential WHERE kit_id = ?")
      .bind(attached.kitId)
      .first<{ generation: number; revoked_at: string | null }>();
    if (!row || row.revoked_at || row.generation !== attached.credentialGeneration) return "withdrawn";
    return "issued";
  } catch {
    return "unavailable";
  }
}

async function readConsent(host: DeviceHost, kitId: string): Promise<DirectoryFact> {
  try {
    const row = await host.env.CONFIG_DB.prepare("SELECT ai_opt_in AS opted_in FROM kit WHERE kit_id = ?")
      .bind(kitId)
      .first<{ opted_in: number }>();
    if (!row || row.opted_in !== 1) return "withdrawn";
    return "issued";
  } catch {
    return "unavailable";
  }
}

async function enforceDirectory(
  host: DeviceHost,
  kitId: string,
  ws: WebSocket | null,
  attached: SocketAttachment | null,
): Promise<"continue" | "stopped"> {
  if (attached) {
    const issued = await readIssued(host, attached);
    if (issued === "unavailable") {
      await endLiveIfAny(host, kitId, "directory_unavailable");
      closeSocketReason(host, ws, "directory_unavailable");
      return "stopped";
    }
    if (issued === "withdrawn") {
      await endLiveIfAny(host, kitId, "unauthorized");
      closeSocketReason(host, ws, "revoked");
      return "stopped";
    }
  }
  const consent = await readConsent(host, kitId);
  if (consent === "unavailable") {
    await endLiveIfAny(host, kitId, "directory_unavailable");
    closeSocketReason(host, ws, "directory_unavailable");
    return "stopped";
  }
  if (consent === "withdrawn") {
    const gate = host.gate(kitId);
    if (gate.ok && gate.state.session && !workerRunCall(gate.state)) {
      await endBoundSession(host, kitId, gate.state.session.generation, "policy", "opt_in_required");
      return "stopped";
    }
  }
  return "continue";
}

async function endLiveIfAny(host: DeviceHost, kitId: string, error: "unauthorized" | "directory_unavailable"): Promise<void> {
  const gate = host.gate(kitId);
  if (gate.ok && gate.state.session) {
    await endBoundSession(host, kitId, gate.state.session.generation, "policy", error);
  }
}

function closeSocketReason(host: DeviceHost, ws: WebSocket | null, reason: "revoked" | "directory_unavailable"): void {
  if (!ws) return;
  try {
    ws.close(1008, reason);
  } catch {
    host.memory.notifyFailed = true;
  }
}

function attachmentOf(host: DeviceHost, ws: WebSocket): SocketAttachment | null {
  const attached = host.attachment(ws);
  if (!attached || typeof attached !== "object") return null;
  const record = attached as Partial<SocketAttachment>;
  if (typeof record.kitId !== "string" || !ID.test(record.kitId)) return null;
  if (typeof record.connectionId !== "string" || record.connectionId.length === 0) return null;
  if (typeof record.credentialGeneration !== "number" || typeof record.socketEpoch !== "number") return null;
  return {
    kitId: record.kitId,
    credentialGeneration: record.credentialGeneration,
    connectionId: record.connectionId,
    socketEpoch: record.socketEpoch,
    admitted: record.admitted === true,
    ...(record.firmwareReported === true ? { firmwareReported: true } : {}),
    ...(isFirmwareVersion(record.firmwareVersion) ? { firmwareVersion: record.firmwareVersion } : {}),
    replaced: record.replaced === true,
  };
}

/** Sockets that parse and were not replaced. A CLOSING replaced socket stays listed and is not one of these. */
function liveSockets(host: DeviceHost): WebSocket[] {
  return host.sockets().filter((socket) => {
    const attached = attachmentOf(host, socket);
    return attached !== null && attached.replaced !== true;
  });
}

function currentDevice(host: DeviceHost): WebSocket | null {
  const live = liveSockets(host);
  if (host.memory.device && live.includes(host.memory.device)) return host.memory.device;
  return live[0] ?? null;
}

function blankAttempt(): { generation: null; sessionId: null; intentId: null; socketEpoch: null } {
  return { generation: null, sessionId: null, intentId: null, socketEpoch: null };
}

/** One line and one operational row per kit link ending: kit id, event, close code. No address, token or speech. */
function noteKitLink(host: DeviceHost, kitId: string, name: KitLinkEvent, code?: number): void {
  kitLinkEvent(kitId, name, code);
  void recordOperational(host.env.CONFIG_DB, name).catch(() => undefined);
}

function noteProvider(host: DeviceHost, name: string): void {
  contentFreeEvent(name);
  void recordOperational(host.env.CONFIG_DB, name).catch(() => undefined);
}

function credentialStale(host: DeviceHost, attached: SocketAttachment, state: KitMachineState): boolean {
  return (
    attached.credentialGeneration < state.minCredentialGeneration ||
    attached.credentialGeneration < host.memory.minCredentialGeneration
  );
}

/** The first dial target on a flow that names an emergency number, or null. Used only to mask, never stored raw. */
function emergencyDialTarget(value: unknown, extra: readonly string[]): string | null {
  if (!isRecord(value) || !Array.isArray(value.steps)) return null;
  for (const step of value.steps) {
    if (isRecord(step) && typeof step.targetId === "string" && emergencyTarget(step.targetId, extra)) return step.targetId;
  }
  return null;
}

/** Inbound when this off-hook answered a ring; otherwise the kind the caller was trying to place. */
function placedKind(host: DeviceHost, outbound: "ai" | "phone"): CallKind {
  return host.memory.inbound ? "in_network" : outbound;
}

/**
 * Runs `work` after this turn, without awaiting it. A throw inside the work, or from `waitUntil` itself,
 * is swallowed. Emergency and every other call continue as they did before the log existed.
 */
function deferLog(host: DeviceHost, work: () => Promise<void>): void {
  try {
    const safe = Promise.resolve().then(work).then(
      () => undefined,
      () => undefined,
    );
    host.memory.logDone = (host.memory.logDone ?? Promise.resolve()).then(() => safe);
    host.waitUntil?.(safe);
  } catch {
    // The call does not hear about a log that could not be scheduled.
  }
}

/** A call that never connected: policy rejection or a failure before a session existed. */
function noteUnplaced(
  host: DeviceHost,
  kitId: string,
  entry: { kind: CallKind; outcome: CallOutcome; otherParty?: string | null; direction?: CallDirection },
): void {
  try {
    const direction: CallDirection = entry.direction ?? (host.memory.inbound ? "in" : "out");
    host.memory.inbound = false;
    const now = Date.now();
    deferLog(host, () =>
      recordCallLog(host.env, {
        kitId,
        startedAt: now,
        endedAt: now,
        direction,
        kind: entry.kind,
        otherParty: entry.otherParty ?? null,
        outcome: entry.outcome,
      }),
    );
  } catch {
    // The refusal below is unchanged.
  }
}

/** Ends a personal agent's call in its record, after this turn. Nothing to do for any other call. */
function closeAgentCall(host: DeviceHost, call: { callId: string } | null | undefined, status: CallStatus, end: CallEnd | null): void {
  if (call) deferLog(host, () => closeCall(host.env, call.callId, status, end));
}

/** A ring that ended without this phone taking the call. Cancel, timeout, and answered-elsewhere are all missed. */
function noteRing(host: DeviceHost, kitId: string, ring: NonNullable<KitMachineState["ring"]>, cancelled = false): void {
  closeAgentCall(host, ring.agentCall, cancelled ? "ended" : "no_answer", cancelled ? "cancelled" : null);
  // An alarm nobody picked up is not a missed call from another phone. The alarm keeps its own last outcome.
  if (ring.alarm) return;
  try {
    const endedAt = Date.now();
    const startedAt = typeof ring.offeredAt === "number" && ring.offeredAt <= endedAt ? ring.offeredAt : endedAt;
    deferLog(host, () =>
      recordCallLog(host.env, {
        stableKey: `${kitId}\n${ring.ringId}`,
        kitId,
        startedAt,
        endedAt,
        direction: "in",
        kind: "in_network",
        outcome: "missed",
      }),
    );
  } catch {
    // The ring teardown has already been decided.
  }
}

/** Starts the log for a session that just connected. The id matches the recording when there is one. */
function beginCall(
  host: DeviceHost,
  kitId: string,
  state: KitMachineState,
  /** The flow's name, for a call the Worker runs with no AI: the log shows it as the other party. */
  workerRun?: string,
  /** A personal agent rang, so the call is not from another phone. */
  fromAgent = false,
): void {
  try {
    const startedAt = state.sessionStartedAt ?? Date.now();
    const inbound = host.memory.inbound;
    const draft: LiveCall = {
      callId: host.memory.capture?.callId ?? newCallLogId(),
      kitId,
      startedAt,
      direction: inbound ? "in" : "out",
      kind: inbound ? "in_network" : workerRun !== undefined ? "phone" : "ai",
      otherParty: inbound && !fromAgent ? null : workerRun !== undefined ? workerRun.slice(0, 40) : "AI",
      ready: false,
    };
    host.memory.inbound = false;
    host.memory.call = draft;
    state.callLog = {
      callId: draft.callId,
      startedAt: draft.startedAt,
      direction: draft.direction,
      kind: draft.kind,
      otherParty: draft.otherParty,
      ready: false,
    };
    deferLog(host, () => openCallLog(host.env, draft));
  } catch {
    // The session is already up. The sweep can still close a recording that has no log row.
  }
}

/**
 * Writes the finished row for a session that just ended. Prefers the in-memory draft, then the copy on
 * the kit state (a hibernated object has only that). Clears both so the ended state does not keep it.
 */
function settleCall(
  host: DeviceHost,
  kitId: string,
  state: KitMachineState,
  reason: "local" | "provider_failure" | "policy" | "device_closed",
): void {
  try {
    const agentCall = state.agentCall;
    state.agentCall = null;
    if (agentCall?.result) closeAgentCall(host, agentCall, agentCall.result.status, agentCall.result.end as CallEnd | null);
    else if (reason === "local" || reason === "device_closed") closeAgentCall(host, agentCall, agentCall?.accepted ? "ended" : "declined", "hung_up");
    else closeAgentCall(host, agentCall, "ended", "failed");
    const after = state.afterCall ?? null;
    state.afterCall = null;
    state.beforeCall = null;
    // The call's answers go with the steps after it, then are dropped.
    const answers = host.memory.answers;
    host.memory.answers = [];
    const stored = state.callLog ?? null;
    const draft = host.memory.call;
    host.memory.call = null;
    host.memory.inbound = false;
    state.callLog = null;
    const endedAt = Date.now();
    const ready = draft?.ready === true || stored?.ready === true;
    // The texts after Talk to AI are for a call that connected; one that failed or was refused sends none.
    if (after && ready) deferLog(host, () => sendStepTextsFrom(host.env, kitId, after, "end", answers));
    // A call that connected is answered, whatever ended it. Rejected and failed are only for a call
    // that never connected. The duration is still the time from start to this end.
    const outcome: CallOutcome = ready ? "answered" : reason === "policy" ? "rejected" : "failed";
    if (draft) {
      deferLog(host, () => recordCallLog(host.env, { ...draft, endedAt, outcome }));
      return;
    }
    if (stored) {
      deferLog(host, () =>
        recordCallLog(host.env, {
          callId: stored.callId,
          kitId,
          startedAt: stored.startedAt,
          endedAt,
          direction: stored.direction,
          kind: stored.kind,
          otherParty: stored.otherParty,
          outcome,
        }),
      );
      return;
    }
    deferLog(host, () => closeOpenCallLog(host.env, kitId, endedAt, outcome));
  } catch {
    // The hangup has already been decided.
  }
}

/**
 * The step runner beside Talk to AI: reads the pinned revision again, walks from the given step, and sends the Send a
 * text and Send to a webhook steps it meets, the webhooks with the call's answers. Anything else on that path (a step
 * the Worker does not run there) ends the walk.
 */
async function sendStepTextsFrom(
  env: Env,
  kitId: string,
  from: { flowId: string; revision: number; stepId: string },
  /** Where the walk must stop for its texts to be sent: at Talk to AI (texts before it) or anything but a loop. */
  until: "agent" | "end",
  answers: readonly FlowAnswer[] = [],
): Promise<void> {
  try {
    const row = await env.CONFIG_DB.prepare("SELECT definition_json FROM flow_revision WHERE flow_id = ? AND revision = ?")
      .bind(from.flowId, from.revision)
      .first<{ definition_json: string }>();
    if (!row) return;
    const parsed = { ...(JSON.parse(row.definition_json) as Record<string, unknown>), revision: from.revision };
    const extraEmergencyNumbers = parseExtraEmergencyNumbers((env as { EMERGENCY_EXTRA_NUMBERS?: unknown }).EMERGENCY_EXTRA_NUMBERS);
    const validated = validateFlow(parsed, { extraEmergencyNumbers, storedPrompt: true });
    if (!validated.ok) return;
    const { walk } = await walkCall(env, kitId, validated.flow, from.stepId, answers);
    // A loop of texts sends nothing, so a mistake in a flow cannot spend the hour's texts.
    if (walk.stop.kind === "loop") return;
    if (until === "agent" && walk.stop.kind !== "agent") return;
    await sendStepTexts(env, kitId, walk.texts);
    await sendStepWebhooks(env, walk.webhooks, { kitId, flow: validated.flow, answers });
  } catch {
    // The call has ended either way.
  }
}

/**
 * Ends the recording of the call that just ended, if it had one. The WAV is put together after this returns, so the
 * phone is not kept waiting for it; `finishCapture` never throws.
 */
export function endCapture(host: DeviceHost): void {
  const recorder = host.memory.capture;
  const transcript = host.memory.transcript;
  host.memory.transcript = null;
  if (!recorder) return;
  host.memory.capture = null;
  // The transcript is handed over as a file beside the audio. Step 4 stores it only if the audio is saved, under the
  // call's prefix, so it is deleted and expires with the audio. A call where nothing was said gets none.
  const document = transcript?.recorder === recorder ? transcriptDocument(transcript.collector) : null;
  if (document && !recorder.failed() && !recorder.keep(TRANSCRIPT_OBJECT_NAME, serializeTranscript(document))) {
    contentFreeEvent("capture_transcript_not_saved", { kitId: recorder.kitId });
    void recordOperational(host.env.CONFIG_DB, "capture_transcript_not_saved").catch(() => undefined);
  }
  const earlier = host.memory.captureDone;
  const stored = finishCapture(host.env, recorder, Date.now());
  host.memory.captureDone = earlier.then(() => stored).then(() => undefined);
  // Once the audio and the live transcript are stored, the whole recording is transcribed once more in the step's
  // language, off the call path. It replaces transcript.json only if it works; it never throws.
  const language = transcript?.recorder === recorder ? transcript.language : undefined;
  if (!document || document.turns.length === 0 || language === undefined) return;
  const live = document;
  const { kitId, callId } = recorder;
  // One pass at a time per object, so several hang-ups in a row do not hold several recordings in memory at once.
  // At most POST_CALL_QUEUE_MAX running or waiting: a waiting pass's time counts against Cloudflare's window for the
  // `waitUntil` below. One past that keeps its live transcript.
  // The slot is taken now, before `stored` says whether the audio was saved. A call that turns out unsaved holds it
  // only until finishCapture settles (seconds, R2 and D1 writes) and then gives it back without a request. Taking it
  // later would let more than POST_CALL_QUEUE_MAX passes be handed to waitUntil at once.
  if (host.memory.postCallQueued >= POST_CALL_QUEUE_MAX) {
    postCallTranscriptEvent("kept_live", "queued_out", { kitId });
    return;
  }
  host.memory.postCallQueued += 1;
  const previous = host.memory.postCallDone ?? Promise.resolve();
  const pass = Promise.all([stored, previous])
    .then(([saved]) => (saved ? improveCallTranscript(host.env, { kitId, callId, language, live }) : undefined))
    .catch(() => undefined)
    .finally(() => {
      host.memory.postCallQueued = Math.max(0, host.memory.postCallQueued - 1);
    });
  host.memory.postCallDone = pass;
  try {
    host.waitUntil?.(pass);
  } catch {
    // The pass still runs; the call has already ended.
  }
}

function flushMedia(host: DeviceHost): void {
  host.memory.flowActivated = false;
  host.memory.speech = null;
  host.memory.downlink = [];
  host.memory.uplink = [];
  host.memory.freedDownlink = [];
  clearPendingDownlink(host);
  host.memory.turnGuard = newCallerTurnGuard();
  host.memory.nextUplinkSeq = 0;
  host.memory.downlinkSeq = 0;
  host.memory.outboundAudioBytes = 0;
}

function sendSocketReady(ws: WebSocket, host: DeviceHost, state: KitMachineState): void {
  if (host.memory.socketReadySent) return;
  host.memory.socketReadySent = true;
  send(ws, {
    v: 0,
    type: "socket_ready",
    connectionId: host.memory.connectionId ?? "",
    serverEpoch: state.serverEpoch,
    socketEpoch: host.memory.socketEpoch,
  });
}

function sendStatus(ws: WebSocket, state: KitMachineState): void {
  send(ws, {
    v: 0,
    type: "status",
    status: state.status,
    // The kit plays what it is sent once the far end is ready, and the Worker speaking is the far end being ready.
    agentReady: Boolean(state.session?.agentReady) || (state.session !== null && state.speech?.generation === state.session.generation),
  });
}

function sendError(
  ws: WebSocket,
  host: DeviceHost,
  state: KitMachineState,
  error: CallError,
  scope: "attempt" | "session" | "connection",
  terminal: boolean,
  extra: { generation?: number | null; sessionId?: string | null; intentId?: string | null; socketEpoch?: number | null; nonce?: string | null; expectedSeq?: number } | null,
): void {
  const session = state.session;
  send(ws, {
    v: 0,
    type: "error",
    error,
    scope,
    terminal: scope === "session" ? false : terminal,
    generation: extra && "generation" in extra ? (extra.generation ?? null) : scope === "attempt" ? null : session?.generation ?? null,
    sessionId: extra && "sessionId" in extra ? (extra.sessionId ?? null) : scope === "attempt" ? null : session?.sessionId ?? null,
    intentId: extra && "intentId" in extra ? (extra.intentId ?? null) : scope === "attempt" ? null : host.memory.boundIntentId,
    socketEpoch: extra && "socketEpoch" in extra ? (extra.socketEpoch ?? null) : scope === "attempt" ? null : host.memory.socketEpoch,
    serverEpoch: state.serverEpoch,
    connectionId: host.memory.connectionId ?? "",
    ...(extra?.nonce ? { nonce: extra.nonce } : {}),
    ...(typeof extra?.expectedSeq === "number" ? { expectedSeq: extra.expectedSeq } : {}),
  });
}

function send(ws: WebSocket, message: ServerMessage): void {
  ws.send(JSON.stringify(message));
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function splitEven(bytes: Uint8Array): Uint8Array[] {
  const frames: Uint8Array[] = [];
  let offset = 0;
  while (offset + 2 <= bytes.length) {
    let length = Math.min(DOWNLINK_FRAME_MAX_BYTES, bytes.length - offset);
    if (length % 2 !== 0) length -= 1;
    if (length < 2) break;
    frames.push(bytes.subarray(offset, offset + length));
    offset += length;
  }
  return frames;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

