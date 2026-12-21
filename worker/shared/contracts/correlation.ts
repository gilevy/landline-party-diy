/**
 * Proposed v0.2 bind rule. A diagnostic flag is not permission to bind.
 * Generation order alone is not permission to bind, including after closed_generation is non-zero
 * and including when a new server starts again at generation 1.
 */
export interface HelloCorrelation {
  intentId: string;
  socketEpoch: number;
  serverEpoch: number;
  connectionId: string;
  sessionId: string;
  generation: number;
}

export interface BindAttempt {
  occupied: boolean;
  sessionBound: boolean;
  intentId: string;
  socketEpoch: number;
  serverEpoch: number;
  connectionId: string;
  /** Generations the host has already closed or rejected. Not a bind input. */
  closedGeneration: number;
  highestRejectedGeneration: number;
}

export function helloOkMayBind(attempt: BindAttempt, hello: HelloCorrelation): "bind" | "reject" {
  if (!attempt.occupied || attempt.sessionBound) return "reject";
  if (hello.generation < 1 || hello.sessionId.length === 0) return "reject";
  if (hello.connectionId !== attempt.connectionId) return "reject";
  if (hello.serverEpoch !== attempt.serverEpoch) return "reject";
  if (hello.socketEpoch !== attempt.socketEpoch) return "reject";
  if (hello.intentId !== attempt.intentId) return "reject";
  return "bind";
}

export interface HostAdmission extends BindAttempt {
  boundSessionId: string | null;
  boundGeneration: number | null;
  agentReady: boolean;
  mediaSeq: number;
  /**
   * Correlation is required for every hello. Refusing one replay does not clear it.
   * This is not a one-shot diagnostic flag.
   */
  correlationRequired: true;
}

export type HelloDecision = "bind" | "duplicate" | "reject";

/**
 * A hello may be replayed. The same admitted correlators are idempotent.
 * Any other replay leaves intent, floors, media, readiness, and correlationRequired unchanged.
 * There is no "exactly one hello per offhook" rule.
 */
export function admitHello(state: HostAdmission, hello: HelloCorrelation): { decision: HelloDecision; state: HostAdmission } {
  const sameAttempt =
    hello.connectionId === state.connectionId &&
    hello.serverEpoch === state.serverEpoch &&
    hello.socketEpoch === state.socketEpoch &&
    hello.intentId === state.intentId;
  const sameSession =
    state.sessionBound &&
    sameAttempt &&
    hello.sessionId === state.boundSessionId &&
    hello.generation === state.boundGeneration;
  if (sameSession) return { decision: "duplicate", state: { ...state, correlationRequired: true } };
  if (!state.occupied || state.sessionBound || !sameAttempt || hello.generation < 1 || hello.sessionId.length === 0) {
    return { decision: "reject", state: { ...state, correlationRequired: true } };
  }
  return {
    decision: "bind",
    state: {
      ...state,
      sessionBound: true,
      boundSessionId: hello.sessionId,
      boundGeneration: hello.generation,
      correlationRequired: true,
    },
  };
}
