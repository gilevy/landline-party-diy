/**
 * Rules for a future session-capable UI adapter. Dashboard code is not in this branch.
 * Remount keeps the closed-generation guard. Hangup confirmation is epoch-scoped.
 */
export interface SessionGuard {
  serverEpoch: number;
  connectionId: string;
  lastClosedGeneration: number;
  liveGeneration: number | null;
  liveSessionId: string | null;
}

export interface HangupReply {
  ok: boolean;
  stillLive: boolean;
  generation: number;
  sessionId: string;
  serverEpoch: number;
  connectionId: string;
}

export interface HangupReconciliation {
  guard: SessionGuard;
  accepted: boolean;
  retryable: boolean;
  reason: "accepted" | "contradictory_ok_still_live" | "failed_retryable" | "stale_or_other_session" | "epoch_mismatch";
}

export function remountGuard(previous: SessionGuard): SessionGuard {
  return {
    serverEpoch: previous.serverEpoch,
    connectionId: previous.connectionId,
    lastClosedGeneration: previous.lastClosedGeneration,
    liveGeneration: null,
    liveSessionId: null,
  };
}

export function honorClosedGeneration(
  guard: SessionGuard,
  incomingLastClosed: number,
  serverEpoch: number,
  connectionId?: string,
): SessionGuard {
  if (serverEpoch !== guard.serverEpoch) {
    return {
      serverEpoch,
      connectionId: connectionId && connectionId.length > 0 ? connectionId : "",
      lastClosedGeneration: incomingLastClosed,
      liveGeneration: null,
      liveSessionId: null,
    };
  }
  const lastClosedGeneration = Math.max(guard.lastClosedGeneration, incomingLastClosed);
  const covered = guard.liveGeneration !== null && lastClosedGeneration >= guard.liveGeneration;
  return {
    ...guard,
    lastClosedGeneration,
    liveGeneration: covered ? null : guard.liveGeneration,
    liveSessionId: covered ? null : guard.liveSessionId,
  };
}

export function reconcileHangupReply(guard: SessionGuard, reply: HangupReply): HangupReconciliation {
  if (reply.serverEpoch !== guard.serverEpoch || (guard.connectionId !== "" && reply.connectionId !== guard.connectionId)) {
    return { guard, accepted: false, retryable: true, reason: "epoch_mismatch" };
  }
  const matchesLive =
    guard.liveGeneration !== null &&
    reply.generation === guard.liveGeneration &&
    reply.sessionId === guard.liveSessionId;
  if (!matchesLive || reply.generation <= guard.lastClosedGeneration) {
    return { guard, accepted: false, retryable: guard.liveGeneration !== null, reason: "stale_or_other_session" };
  }
  if (reply.ok && reply.stillLive) {
    return { guard, accepted: false, retryable: true, reason: "contradictory_ok_still_live" };
  }
  if (!reply.ok || reply.stillLive) {
    return { guard, accepted: false, retryable: true, reason: "failed_retryable" };
  }
  return {
    guard: {
      ...guard,
      connectionId: guard.connectionId === "" ? reply.connectionId : guard.connectionId,
      lastClosedGeneration: reply.generation,
      liveGeneration: null,
      liveSessionId: null,
    },
    accepted: true,
    retryable: false,
    reason: "accepted",
  };
}
