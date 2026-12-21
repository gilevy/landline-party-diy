import type { FlowSnapshot, StepType } from "./flow";
import { PRODUCT_PROPOSALS, type UnresolvedProposal } from "./proposals";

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
  ring: { ringId: string; acknowledged: boolean } | null;
  ignoredLateProviderFrames: number;
}

export type KitMachineError =
  | "busy"
  | "ring_answer_semantics_unresolved"
  | "ring_retry_semantics_unresolved"
  | "ring_not_offered"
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

export function initialKitState(): KitMachineState {
  return {
    status: "unknown",
    presence: "never_observed",
    generation: 0,
    lastClosedGeneration: 0,
    session: null,
    ring: null,
    ignoredLateProviderFrames: 0,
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

export function retryRingCandidate(state: KitMachineState): MachineFailure {
  return fail(state, "ring_retry_semantics_unresolved");
}

export function offhook(
  state: KitMachineState,
  input: { sessionId: string; generation: number; flow: FlowSnapshot; optedIn: boolean },
): MachineResult {
  if (state.ring) return fail(state, "ring_answer_semantics_unresolved");
  if (state.session) return fail(state, "busy");
  const next = clone(state);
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

export function hangup(state: KitMachineState, generation: number): MachineResult {
  if (!state.session || state.session.generation !== generation) return fail(state, "stale_generation");
  const next = clone(state);
  next.lastClosedGeneration = generation;
  next.session = null;
  next.ring = null;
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

export function proposeSave(state: KitMachineState): { state: KitMachineState; proposal: UnresolvedProposal } {
  return { state: clone(state), proposal: PRODUCT_PROPOSALS.saveApply };
}

export function activePinnedRevision(state: KitMachineState): number | null {
  return state.session?.pinnedFlow.revision ?? null;
}

export function entryIsAgent(entryType: StepType): boolean {
  return entryType === "agent";
}
