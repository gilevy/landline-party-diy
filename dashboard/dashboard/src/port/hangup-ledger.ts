import type { HangupResult, KitMachineState } from "./types";
import { closureConfirmed, hangupReplyContradicts, sessionGeneration } from "./hangup";

export const UNCONFIRMED_HANGUP = "The hangup was not confirmed. The phone may still be in a call.";
export const CONFIRMED_HANGUP = "Local hangup cleared the call. It stays down. Nothing from that generation restored it.";
export const NEWER_CALL_HANGUP = "A newer call is on the phone. That hangup was not applied to it.";
export const OLDER_REPLY_HANGUP = "A newer call was observed while that hangup was still unanswered. The older reply was not applied to it.";

export interface HangupNotice {
  generation: number;
  message: string;
  kind: "newer-call" | "acknowledged";
}

export interface HangupLedger {
  closedGeneration: number;
  outstanding: number[];
  unconfirmed: { generation: number; message: string } | null;
  notice: HangupNotice | null;
}

export type HangupEvent =
  | { type: "throw" }
  | { type: "malformed" }
  | { type: "reply"; remote: HangupResult }
  | { type: "observation"; state: KitMachineState };

export function emptyLedger(): HangupLedger {
  return { closedGeneration: 0, outstanding: [], unconfirmed: null, notice: null };
}

/** One outstanding request per generation. A newer generation may start while an older reply is still out. */
export function beginHangup(ledger: HangupLedger, generation: number): { ledger: HangupLedger; started: boolean } {
  if (generation <= 0 || ledger.outstanding.includes(generation)) return { ledger, started: false };
  return {
    started: true,
    ledger: {
      ...ledger,
      closedGeneration: Math.max(ledger.closedGeneration, generation),
      outstanding: [...ledger.outstanding, generation],
    },
  };
}

function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** A live session must name a positive integer generation. `null` means no session. Anything else is not a reply we can trust. */
function sessionShapeOk(session: unknown): boolean {
  if (session === null) return true;
  if (!session || typeof session !== "object" || Array.isArray(session)) return false;
  const generation = (session as { generation?: unknown }).generation;
  return typeof generation === "number" && Number.isInteger(generation) && generation > 0;
}

export function classifyHangupReply(value: unknown): HangupEvent {
  if (!value || typeof value !== "object") return { type: "malformed" };
  const reply = value as { ok?: unknown; message?: unknown; state?: unknown };
  if (typeof reply.ok !== "boolean" || typeof reply.message !== "string") return { type: "malformed" };
  if (!reply.state || typeof reply.state !== "object" || Array.isArray(reply.state)) return { type: "malformed" };
  const state = reply.state as { session?: unknown; lastClosedGeneration?: unknown };
  if (!sessionShapeOk(state.session) || !finiteNumber(state.lastClosedGeneration) || state.lastClosedGeneration < 0) {
    return { type: "malformed" };
  }
  return { type: "reply", remote: reply as HangupResult };
}

function withoutGeneration(outstanding: number[], generation: number): number[] {
  return outstanding.filter((item) => item !== generation);
}

function clearUnconfirmed(ledger: HangupLedger, generation: number): HangupLedger["unconfirmed"] {
  if (!ledger.unconfirmed || ledger.unconfirmed.generation > generation) return ledger.unconfirmed;
  return null;
}

export function settleHangup(ledger: HangupLedger, generation: number, event: HangupEvent, visibleGeneration = 0): HangupLedger {
  if (event.type === "observation") return applyObservation(ledger, event.state);
  const outstanding = withoutGeneration(ledger.outstanding, generation);
  const newerCloseOwnsTheScreen = generation < ledger.closedGeneration;
  if (newerCloseOwnsTheScreen && (event.type === "throw" || event.type === "malformed" || event.type === "reply")) {
    return { ...ledger, outstanding, unconfirmed: clearUnconfirmed(ledger, generation) };
  }
  if (event.type === "throw" || event.type === "malformed") {
    const unconfirmed =
      !ledger.unconfirmed || ledger.unconfirmed.generation <= generation
        ? { generation, message: UNCONFIRMED_HANGUP }
        : ledger.unconfirmed;
    return { ...ledger, outstanding, unconfirmed };
  }
  const remote = event.remote;
  const remoteGeneration = sessionGeneration(remote.state);
  if (visibleGeneration > generation && remoteGeneration <= generation) {
    return {
      ...ledger,
      outstanding,
      unconfirmed: clearUnconfirmed(ledger, generation),
      notice: { generation: visibleGeneration, kind: "newer-call", message: OLDER_REPLY_HANGUP },
    };
  }
  if (remoteGeneration > generation) {
    return {
      ...ledger,
      outstanding,
      unconfirmed: clearUnconfirmed(ledger, generation),
      notice: { generation: remoteGeneration, kind: "newer-call", message: NEWER_CALL_HANGUP },
    };
  }
  if (closureConfirmed(remote.state, generation) || (remote.ok && !hangupReplyContradicts(generation, remote.state))) {
    return {
      ...ledger,
      outstanding,
      unconfirmed: clearUnconfirmed(ledger, generation),
      notice: ledger.notice && ledger.notice.generation > generation
        ? ledger.notice
        : { generation, kind: "acknowledged", message: CONFIRMED_HANGUP },
    };
  }
  const detail = remote.ok
    ? "The adapter said the hangup succeeded while that call was still present."
    : remote.message.replace(/\s+/g, " ").trim().slice(0, 240);
  const unconfirmed =
    !ledger.unconfirmed || ledger.unconfirmed.generation <= generation
      ? { generation, message: `${detail} ${UNCONFIRMED_HANGUP}` }
      : ledger.unconfirmed;
  return { ...ledger, outstanding, unconfirmed };
}

export function applyObservation(ledger: HangupLedger, state: KitMachineState): HangupLedger {
  const visible = sessionGeneration(state);
  let unconfirmed = ledger.unconfirmed;
  if (unconfirmed && (closureConfirmed(state, unconfirmed.generation) || visible > unconfirmed.generation)) {
    unconfirmed = null;
  }
  let notice = ledger.notice;
  if (notice?.kind === "newer-call" && visible > notice.generation) notice = null;
  if (notice?.kind === "acknowledged" && visible > notice.generation) notice = null;
  let closedGeneration = ledger.closedGeneration;
  if (state.session === null && finiteNumber(state.lastClosedGeneration) && state.lastClosedGeneration > closedGeneration) {
    closedGeneration = state.lastClosedGeneration;
  }
  if (unconfirmed === ledger.unconfirmed && notice === ledger.notice && closedGeneration === ledger.closedGeneration) return ledger;
  return { ...ledger, unconfirmed, notice, closedGeneration };
}

export function hangupView(ledger: HangupLedger, state: KitMachineState): {
  pending: boolean;
  note: string | null;
  button: "hang-up" | "hanging-up" | "retry" | "none";
} {
  const visible = sessionGeneration(state);
  const liveOutstanding = ledger.outstanding.filter(
    (generation) => generation >= ledger.closedGeneration && !closureConfirmed(state, generation),
  );
  const newestPending = liveOutstanding.reduce((max, generation) => Math.max(max, generation), 0);
  const pending =
    newestPending > 0 && visible === 0 && newestPending >= (ledger.unconfirmed?.generation ?? 0);
  const unconfirmedApplies = Boolean(
    ledger.unconfirmed && visible <= ledger.unconfirmed.generation && !closureConfirmed(state, ledger.unconfirmed.generation) && !pending,
  );
  let note: string | null = null;
  if (pending) note = null;
  else if (unconfirmedApplies && ledger.unconfirmed) note = ledger.unconfirmed.message;
  else if (ledger.notice?.kind === "newer-call" && visible === ledger.notice.generation) note = ledger.notice.message;
  else if (ledger.notice?.kind === "acknowledged" && visible === 0 && ledger.closedGeneration >= ledger.notice.generation) {
    note = ledger.notice.message;
  }
  const inCall = visible > 0;
  const button = pending ? "hanging-up" : inCall ? "hang-up" : unconfirmedApplies ? "retry" : "none";
  return { pending, note, button };
}
