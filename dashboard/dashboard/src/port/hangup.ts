import { deriveStatus, hangup, providerFrame, reconnect, type KitMachineState } from "../../../shared/contracts/index";

/** Status always follows presence, ring, and session. A stored status word is not trusted. */
export function truthfulMachine(state: KitMachineState): KitMachineState {
  const status = deriveStatus(state);
  return status === state.status ? state : { ...state, status };
}

export function dropClosedSession(state: KitMachineState): KitMachineState {
  const next: KitMachineState = { ...state, session: null, ring: null };
  return { ...next, status: deriveStatus(next) };
}

/**
 * A local hangup blocks the same generation and anything older.
 * A later snapshot with a higher generation is a different call and stays visible.
 */
export function payloadClosedGeneration(state: KitMachineState): number | null {
  return state.lastClosedGeneration > 0 ? state.lastClosedGeneration : null;
}

/** Local memory and a payload's own lastClosedGeneration both count. Neither is dropped. */
export function effectiveClosedGeneration(local: number | null, incoming: KitMachineState): number | null {
  const fromPayload = payloadClosedGeneration(incoming);
  if (local === null) return fromPayload;
  if (fromPayload === null) return local;
  return Math.max(local, fromPayload);
}

export function sessionGeneration(state: KitMachineState): number {
  const session = state.session;
  if (!session || typeof session !== "object") return 0;
  const generation = session.generation;
  return typeof generation === "number" && Number.isFinite(generation) ? generation : 0;
}

/** A snapshot with no session and lastClosedGeneration at or above g confirms that call ended. */
export function closureConfirmed(state: KitMachineState, generation: number): boolean {
  return generation > 0 && state.session === null && state.lastClosedGeneration >= generation;
}

/**
 * The highest observed call wins over a stale cached snapshot.
 * A later snapshot replaces it only when it carries a newer session or confirms closure.
 */
/** Same call facts, even when the objects were built separately. */
export function sameMachine(left: KitMachineState | undefined, right: KitMachineState | undefined): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  const leftSession = left.session;
  const rightSession = right.session;
  const leftRing = left.ring;
  const rightRing = right.ring;
  return (
    left.presence === right.presence &&
    left.status === right.status &&
    left.generation === right.generation &&
    left.lastClosedGeneration === right.lastClosedGeneration &&
    (leftSession == null) === (rightSession == null) &&
    (leftSession?.generation ?? null) === (rightSession?.generation ?? null) &&
    (leftRing == null) === (rightRing == null) &&
    (leftRing?.acknowledged ?? null) === (rightRing?.acknowledged ?? null)
  );
}

export function mergeObservation(previous: KitMachineState | undefined, incoming: KitMachineState): KitMachineState {
  if (!previous) return incoming;
  const previousGeneration = previous.session?.generation ?? 0;
  const incomingGeneration = incoming.session?.generation ?? 0;
  if (previous.session && incomingGeneration > previousGeneration) return incoming;
  if (previous.session && incomingGeneration === previousGeneration) return incoming;
  if (previous.session && closureConfirmed(incoming, previousGeneration)) return incoming;
  if (previous.session) return previous;
  if (incoming.session && previous.lastClosedGeneration >= incoming.session.generation && previous.lastClosedGeneration > 0) {
    return previous;
  }
  return incoming;
}

export function observeAfterLocalHangup(localClosed: number | null, incoming: KitMachineState): KitMachineState {
  const closed = effectiveClosedGeneration(localClosed, incoming);
  const session = incoming.session;
  if (closed !== null && session && session.generation <= closed) {
    return dropClosedSession(incoming);
  }
  return truthfulMachine(incoming);
}

/** An ok reply that still carries the generation we tried to end did not confirm the hangup. */
export function hangupReplyContradicts(closedGeneration: number, state: KitMachineState): boolean {
  const session = state.session;
  if (!session || typeof session !== "object") return false;
  const generation = session.generation;
  return typeof generation === "number" && Number.isFinite(generation) && generation <= closedGeneration;
}

/**
 * Local hangup clears the session. A later provider frame or reconnect must not put it back.
 */
export function localHangup(state: KitMachineState): {
  ok: boolean;
  state: KitMachineState;
  error?: string;
  resurrected: false;
} {
  if (!state.session) {
    return { ok: false, state: truthfulMachine(state), error: "no_session", resurrected: false };
  }
  const generation = state.session.generation;
  const ended = hangup(state, generation);
  if (!ended.ok) {
    return { ok: false, state: truthfulMachine(state), error: ended.error, resurrected: false };
  }
  const late = providerFrame(ended.state, generation);
  reconnect(late.state, generation);
  return {
    ok: true,
    state: truthfulMachine(late.state),
    resurrected: false,
  };
}
