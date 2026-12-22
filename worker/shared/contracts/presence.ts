import type { FlowSnapshot, StepType } from "./flow";
import { PRODUCT_PROPOSALS } from "./proposals";

export const KIT_STATUSES = ["unknown", "offline", "idle", "ringing", "in_call"] as const;
export type KitStatus = (typeof KIT_STATUSES)[number];
export type PresenceLink = "never_observed" | "fresh" | "stale";

export interface ActiveSession {
  sessionId: string;
  generation: number;
  agentReady: boolean;
  providerReady: boolean;
  optedIn: boolean;
  pinnedFlow: FlowSnapshot;
  execution: "not_run" | "unsupported_step";
}

export interface KitMachineState {
  status: KitStatus;
  presence: PresenceLink;
  generation: number;
  lastClosedGeneration: number;
  session: ActiveSession | null;
  /**
   * `peers`: present on a group ring, and lists the other kits offered it (none when this kit was the only one).
   * On answer, this kit withdraws that ring from them by its id and touches no other ring. Absent only on a ring
   * from the per-kit ring route, which withdraws any ring in the kit's group, as it did before group rings.
   */
  ring: {
    ringId: string;
    acknowledged: boolean;
    deadline?: number;
    peers?: string[];
    groupId?: string;
    offeredAt?: number;
    /** Present when an alarm rang this phone: picking up runs that alarm's flow. Not part of any device message. */
    alarm?: { alarmId: string; label: string };
    /** Present when a personal agent rang this phone: picking up runs that agent's call. Not part of any device message. */
    agentCall?: { callId: string };
  } | null;
  ignoredLateProviderFrames: number;
  /** True after flow_assigned for the live session. Restored after an in-process memory wipe. */
  flowActivated?: boolean;
  bindSerial?: number;
  closedIntentIds?: string[];
  serverEpoch: number;
  minCredentialGeneration: number;
  sessionStartedAt?: number;
  maxDurationMs?: number;
  /**
   * The call log draft for the live session. Kept here so a hibernated object can still finish the
   * row. Not part of any device message. `otherParty` is already a name or the last 4 digits.
   */
  callLog?: {
    callId: string;
    startedAt: number;
    direction: "in" | "out";
    kind: "phone" | "ai" | "in_network" | "emergency";
    otherParty: string | null;
    ready: boolean;
  } | null;
  /**
   * Where the flow goes after its Talk to AI step, for the step runner to send that step's texts once the call
   * ends. Set when the call is bound, cleared when it settles. Not part of any device message.
   */
  afterCall?: { flowId: string; revision: number; stepId: string } | null;
  /**
   * The flow's entry, for the step runner to send the texts before Talk to AI once the AI is connected. Set when
   * the call is bound, cleared when those texts are sent or the call settles, so a call that never connects sends none.
   */
  beforeCall?: { flowId: string; revision: number; stepId: string } | null;
  /**
   * The Worker is running this call (Say a message and Ask a question steps), with no AI open yet. `then` is what
   * follows the words: a hang-up, Talk to AI, or listening for an answer. `finishAt` is set once the phone has taken the
   * last of the audio; `listenUntil` while the Worker listens for an answer. Not part of any device message.
   */
  speech?: { generation: number; then: "hangup" | "agent" | "gather"; finishAt?: number; listenUntil?: number } | null;
  /** When Talk to AI began to open, after the Worker spoke first. Its setup time counts from here. Not a device message. */
  providerFrom?: number;
  presenceDeadline?: number;
  providerOpenTimes: number[];
  droppedProviderAudio: number;
  pendingAttempt?: {
    ticket: number;
    intentId: string;
    socketEpoch: number;
    serverEpoch?: number;
    credentialGeneration?: number;
    connectionId: string;
    /** The off-hook that created this attempt answered a ring. Kept here so a wake still logs it inbound. */
    inbound?: boolean;
    /** The ring it answered was an alarm's: the call runs that alarm's flow, and the AI is told so. */
    alarm?: { alarmId: string; label: string };
    /** The ring it answered was a personal agent's: the call says so, and asks what the agent asked. */
    agentCall?: { callId: string };
  } | null;
  /**
   * The live call is a personal agent's. `accepted` once the person agreed to talk; `result` once the Worker knows how
   * the call ends, while it says goodbye. The call's record is closed from these. Not part of any device message.
   */
  agentCall?: { callId: string; accepted?: boolean; result?: { status: "declined" | "ended"; end: string | null } } | null;
  /** Connection id of the socket that is current. A close or frame for any other id is ignored. Not a device message. */
  connectionId?: string;
  /** When this kit's live socket was replaced. Kept on the row so a flap survives hibernation. Not a device message. */
  replaceMarks?: number[];
  /** When the duplicate-credential warning was last logged. */
  duplicateWarnedAt?: number;
}

export type KitMachineError =
  | "busy"
  | "ring_not_offered"
  | "stale_answer"
  | "no_answer"
  | "stale_generation"
  | "no_resurrection"
  | "opt_in_required"
  | "unsupported_step"
  | "provider_runtime_not_in_bootstrap";

export interface MachineSuccess {
  ok: true;
  state: KitMachineState;
  ignored?: boolean;
}

export interface MachineFailure {
  ok: false;
  error: KitMachineError;
  state: KitMachineState;
}

export type MachineResult = MachineSuccess | MachineFailure;

export function normalizeKitState(state: KitMachineState): KitMachineState {
  const base = initialKitState();
  const next: KitMachineState = {
    ...base,
    ...state,
    serverEpoch: typeof state.serverEpoch === "number" ? state.serverEpoch : base.serverEpoch,
    minCredentialGeneration:
      typeof state.minCredentialGeneration === "number" ? state.minCredentialGeneration : base.minCredentialGeneration,
    providerOpenTimes: Array.isArray(state.providerOpenTimes) ? state.providerOpenTimes : [],
    droppedProviderAudio: typeof state.droppedProviderAudio === "number" ? state.droppedProviderAudio : 0,
  };
  if (Array.isArray(state.replaceMarks)) {
    next.replaceMarks = state.replaceMarks.filter((at) => typeof at === "number" && Number.isFinite(at)).slice(-64);
  } else {
    delete next.replaceMarks;
  }
  if (typeof state.duplicateWarnedAt !== "number") delete next.duplicateWarnedAt;
  if (typeof state.connectionId !== "string" || state.connectionId.length === 0) delete next.connectionId;
  return next;
}

export function initialKitState(): KitMachineState {
  return {
    status: "unknown",
    presence: "never_observed",
    generation: 0,
    lastClosedGeneration: 0,
    session: null,
    ring: null,
    ignoredLateProviderFrames: 0,
    serverEpoch: 1,
    minCredentialGeneration: 0,
    providerOpenTimes: [],
    droppedProviderAudio: 0,
  };
}

export function deriveStatus(state: Pick<KitMachineState, "session" | "ring" | "presence">): KitStatus {
  if (state.session) return "in_call";
  if (state.ring?.acknowledged && state.presence === "fresh") return "ringing";
  if (state.presence === "fresh") return "idle";
  if (state.presence === "stale") return "offline";
  return "unknown";
}

function clone(state: KitMachineState): KitMachineState {
  return structuredClone(state);
}

function finish(state: KitMachineState, extra?: { ignored?: boolean }): MachineSuccess {
  const next = clone(state);
  next.status = deriveStatus(next);
  return extra?.ignored ? { ok: true, state: next, ignored: true } : { ok: true, state: next };
}

function fail(state: KitMachineState, error: KitMachineError): MachineFailure {
  return { ok: false, error, state: clone(state) };
}

export function observePresence(state: KitMachineState): MachineSuccess {
  const next = clone(state);
  next.presence = "fresh";
  return finish(next);
}

export function expirePresence(state: KitMachineState): MachineSuccess {
  const next = clone(state);
  next.presence = "stale";
  return finish(next);
}

export function offerRing(state: KitMachineState, ringId: string): MachineResult {
  if (state.session) return fail(state, "busy");
  const next = clone(state);
  next.ring = { ringId, acknowledged: false };
  return finish(next);
}

export function acknowledgeRing(state: KitMachineState, ringId: string): MachineResult {
  if (!state.ring || state.ring.ringId !== ringId) return fail(state, "ring_not_offered");
  const next = clone(state);
  next.ring = { ringId, acknowledged: true };
  return finish(next);
}

/** Ring teardown without a call. Does not move lastClosedGeneration. */
export function clearRingOnly(state: KitMachineState): MachineResult {
  if (state.session) return fail(state, "busy");
  const next = clone(state);
  next.ring = null;
  return finish(next);
}

export function retryRingCandidate(state: KitMachineState): { outcome: "no_answer"; retry: false; nextKitId: null; state: KitMachineState } {
  const next = clone(state);
  next.ring = null;
  return { outcome: "no_answer", retry: false, nextKitId: null, state: finish(next).state };
}

export function offhook(
  state: KitMachineState,
  input: { sessionId: string; generation: number; flow: FlowSnapshot; optedIn: boolean },
): MachineResult {
  if (state.session) return fail(state, "busy");
  const next = clone(state);
  next.ring = null;
  next.generation = input.generation;
  next.session = {
    sessionId: input.sessionId,
    generation: input.generation,
    agentReady: false,
    providerReady: false,
    optedIn: input.optedIn,
    pinnedFlow: input.flow,
    execution: input.flow.entryType === "agent" ? "not_run" : "unsupported_step",
  };
  return finish(next);
}

/**
 * Device hangup omits generation. That applies only to the call bound to this connection.
 * A supplied generation that is not the current session does not end a newer call.
 */
export function applyDeviceHangup(
  state: KitMachineState,
  requestedGeneration: number | null,
): MachineResult {
  if (!state.session) return finish(clone(state));
  if (requestedGeneration !== null && requestedGeneration !== state.session.generation) {
    return fail(state, "stale_generation");
  }
  return hangup(state, state.session.generation);
}

export function hangup(state: KitMachineState, generation: number): MachineResult {
  if (!state.session || state.session.generation !== generation) return fail(state, "stale_generation");
  const next = clone(state);
  next.lastClosedGeneration = generation;
  next.session = null;
  next.ring = null;
  next.speech = null;
  delete next.providerFrom;
  return finish(next);
}

export function providerSetupObserved(state: KitMachineState, generation: number): MachineResult {
  if (!state.session || state.session.generation !== generation) {
    const next = clone(state);
    next.ignoredLateProviderFrames += 1;
    return finish(next, { ignored: true });
  }
  if (state.session.execution === "unsupported_step" || state.session.pinnedFlow.entryType !== "agent") {
    return fail(state, "unsupported_step");
  }
  if (!state.session.optedIn) return fail(state, "opt_in_required");
  const next = clone(state);
  if (next.session) {
    next.session.providerReady = true;
    next.session.agentReady = true;
  }
  return finish(next);
}

export function providerFrame(state: KitMachineState, generation: number): MachineResult {
  const next = clone(state);
  if (!next.session || next.session.generation !== generation) {
    next.ignoredLateProviderFrames += 1;
    return finish(next, { ignored: true });
  }
  return fail(next, "provider_runtime_not_in_bootstrap");
}

export function reconnect(state: KitMachineState, _generation: number): MachineFailure {
  return fail(state, "no_resurrection");
}

export function proposeSave(state: KitMachineState): { state: KitMachineState; proposal: typeof PRODUCT_PROPOSALS.saveApply } {
  return { state: clone(state), proposal: PRODUCT_PROPOSALS.saveApply };
}

export function activePinnedRevision(state: KitMachineState): number | null {
  return state.session?.pinnedFlow.revision ?? null;
}

export function entryIsAgent(entryType: StepType): boolean {
  return entryType === "agent";
}
