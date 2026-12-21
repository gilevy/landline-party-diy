/**
 * Host rule for a termination that belongs to attempt A after attempt B has been polled.
 * A mismatched or duplicate notice does not change B. This is not "ignore every second reply".
 * A notice applies only when its connection, server epoch, socket epoch, and session identity match B.
 */
export interface AttemptSnapshot {
  connectionId: string;
  serverEpoch: number;
  socketEpoch: number;
  intentId: string | null;
  generation: number | null;
  sessionId: string | null;
  pending: boolean;
  sessionBound: boolean;
  agentReady: boolean;
  mediaSeq: number;
  closedGeneration: number;
  highestRejectedGeneration: number;
}

export interface TerminationNotice {
  kind: "hook_ack" | "server_hangup" | "server_error";
  connectionId: string;
  serverEpoch: number;
  socketEpoch: number;
  generation: number;
  sessionId: string;
}

export function applyRemoteTermination(
  current: AttemptSnapshot,
  notice: TerminationNotice,
): { applied: boolean; state: AttemptSnapshot } {
  if (notice.kind === "server_error") return { applied: false, state: { ...current } };
  const matches =
    notice.connectionId === current.connectionId &&
    notice.serverEpoch === current.serverEpoch &&
    notice.socketEpoch === current.socketEpoch &&
    current.generation !== null &&
    notice.generation === current.generation &&
    current.sessionId !== null &&
    notice.sessionId === current.sessionId;
  if (!matches) return { applied: false, state: { ...current } };
  return {
    applied: true,
    state: {
      ...current,
      pending: false,
      sessionBound: false,
      agentReady: false,
      generation: null,
      sessionId: null,
      closedGeneration: Math.max(current.closedGeneration, notice.generation),
    },
  };
}
