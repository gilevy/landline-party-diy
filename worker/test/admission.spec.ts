import { describe, expect, it } from "vitest";
import { admitHello, helloOkMayBind, type HostAdmission } from "../shared/contracts/correlation";
import { applyDeviceHangup, expirePresence, initialKitState, observePresence, offhook } from "../shared/contracts/presence";
import { snapshotFlow } from "../shared/contracts/flow";
import { honorClosedGeneration, reconcileHangupReply, remountGuard, type SessionGuard } from "../shared/contracts/session-guard";
import { validateFlow } from "../shared/schema/flow";
import agentFirstFlow from "../fixtures/adult/agent-first-flow.json";

const MAX_GENERATION = 4294967295;

function attempt(overrides: Partial<HostAdmission> = {}): HostAdmission {
  return {
    occupied: true,
    sessionBound: false,
    intentId: "intent_c",
    socketEpoch: 2,
    serverEpoch: 1,
    connectionId: "conn_fresh",
    closedGeneration: 1,
    highestRejectedGeneration: 0,
    boundSessionId: null,
    boundGeneration: null,
    agentReady: false,
    mediaSeq: 0,
    correlationRequired: true,
    ...overrides,
  };
}

describe("hello admission does not learn a generation floor", () => {
  it("ignores an unsolicited maximum generation and still binds the next fresh attempt", () => {
    const open = attempt();
    const poison = admitHello(open, {
      intentId: "intent_b",
      socketEpoch: 1,
      serverEpoch: 1,
      connectionId: "conn_old",
      sessionId: "session-poison",
      generation: MAX_GENERATION,
    });
    expect(poison.decision).toBe("reject");
    expect(poison.state.highestRejectedGeneration).toBe(0);
    expect(poison.state.closedGeneration).toBe(1);
    expect(poison.state).toEqual(open);

    const idle = admitHello(attempt({ occupied: false }), {
      intentId: "intent_c",
      socketEpoch: 2,
      serverEpoch: 1,
      connectionId: "conn_fresh",
      sessionId: "session-idle",
      generation: MAX_GENERATION,
    });
    expect(idle.decision).toBe("reject");
    expect(idle.state.highestRejectedGeneration).toBe(0);

    const fresh = admitHello(poison.state, {
      intentId: "intent_c",
      socketEpoch: 2,
      serverEpoch: 1,
      connectionId: "conn_fresh",
      sessionId: "session-c",
      generation: 1,
    });
    expect(fresh.decision).toBe("bind");
    expect(fresh.state.sessionBound).toBe(true);
    expect(fresh.state.highestRejectedGeneration).toBe(0);

    const stale = helloOkMayBind(attempt(), {
      intentId: "intent_b",
      socketEpoch: 1,
      serverEpoch: 1,
      connectionId: "conn_old",
      sessionId: "session-b",
      generation: 2,
    });
    expect(stale).toBe("reject");
  });

  it("does not let a poisoned numeric floor block a correlated generation 1", () => {
    const poisoned = attempt({ closedGeneration: MAX_GENERATION, highestRejectedGeneration: MAX_GENERATION });
    const admitted = admitHello(poisoned, {
      intentId: "intent_c",
      socketEpoch: 2,
      serverEpoch: 1,
      connectionId: "conn_fresh",
      sessionId: "session-new",
      generation: 1,
    });
    expect(admitted.decision).toBe("bind");
    expect(admitted.state.highestRejectedGeneration).toBe(MAX_GENERATION);
  });

  it("expires fresh presence after the ping deadline without a session", () => {
    const fresh = observePresence(initialKitState());
    fresh.state.presenceDeadline = Date.now() - 1;
    const expired = expirePresence(fresh.state);
    expect(expired.state.presence).toBe("stale");
    expect(expired.state.status).toBe("offline");
    expect(expired.state.presenceDeadline).toBe(fresh.state.presenceDeadline);
  });

  it("does not store an unadmitted device generation as lastClosedGeneration", () => {
    const validated = validateFlow(agentFirstFlow);
    if (!validated.ok) throw new Error("fixture");
    const snapshot = snapshotFlow(validated.flow);
    if (!snapshot) throw new Error("snapshot");
    const started = offhook(initialKitState(), {
      sessionId: "11111111-1111-4111-8111-111111111111",
      generation: 1,
      flow: snapshot,
      optedIn: true,
    });
    const rejected = applyDeviceHangup(started.state, MAX_GENERATION);
    expect(rejected.ok).toBe(false);
    expect(rejected.state.lastClosedGeneration).toBe(0);
    expect(rejected.state.session?.generation).toBe(1);
  });
});

describe("hello replay and duplicate offhook", () => {
  const oldHello = {
    intentId: "intent_b",
    socketEpoch: 1,
    serverEpoch: 1,
    connectionId: "conn_old",
    sessionId: "session-b",
    generation: 2,
  };
  const freshHello = {
    intentId: "intent_c",
    socketEpoch: 2,
    serverEpoch: 1,
    connectionId: "conn_fresh",
    sessionId: "session-c",
    generation: 1,
  };

  it("rejects repeated old hellos before a newer bind without clearing correlation or the floor", () => {
    const open = attempt();
    const first = admitHello(open, oldHello);
    const second = admitHello(first.state, { ...oldHello, generation: 4294967295 });
    expect(first.decision).toBe("reject");
    expect(second.decision).toBe("reject");
    expect(second.state.correlationRequired).toBe(true);
    expect(second.state.highestRejectedGeneration).toBe(0);
    expect(second.state.mediaSeq).toBe(0);
    expect(second.state.agentReady).toBe(false);
    const bound = admitHello(second.state, freshHello);
    expect(bound.decision).toBe("bind");
    expect(bound.state.intentId).toBe("intent_c");
    expect(bound.state.correlationRequired).toBe(true);
  });

  it("treats an exact replay as idempotent and rejects old replays after bind, cancel, hangup, and reconnect", () => {
    const bound = admitHello(attempt({ agentReady: true, mediaSeq: 4 }), freshHello);
    expect(bound.decision).toBe("bind");
    const replay = admitHello(bound.state, freshHello);
    expect(replay.decision).toBe("duplicate");
    expect(replay.state).toEqual(bound.state);
    const after = admitHello(replay.state, oldHello);
    const again = admitHello(after.state, oldHello);
    expect(after.decision).toBe("reject");
    expect(again.decision).toBe("reject");
    expect(again.state.boundSessionId).toBe("session-c");
    expect(again.state.agentReady).toBe(true);
    expect(again.state.mediaSeq).toBe(4);
    expect(again.state.correlationRequired).toBe(true);

    const cancelled = attempt({ occupied: false, correlationRequired: true });
    expect(admitHello(cancelled, oldHello).state.correlationRequired).toBe(true);
    expect(admitHello(cancelled, oldHello).decision).toBe("reject");

    const hungUp = attempt({ occupied: false, closedGeneration: 2, correlationRequired: true });
    const hung = admitHello(hungUp, oldHello);
    expect(hung.decision).toBe("reject");
    expect(hung.state.closedGeneration).toBe(2);

    const reconnected = attempt({ connectionId: "conn_new", intentId: "intent_d", socketEpoch: 1 });
    const stale = admitHello(reconnected, freshHello);
    expect(stale.decision).toBe("reject");
    expect(stale.state.intentId).toBe("intent_d");
    const next = admitHello(stale.state, {
      ...freshHello,
      intentId: "intent_d",
      socketEpoch: 1,
      connectionId: "conn_new",
      sessionId: "session-d",
    });
    expect(next.decision).toBe("bind");
    expect(next.state.correlationRequired).toBe(true);
  });
});

describe("future session UI guard", () => {
  const guard: SessionGuard = {
    serverEpoch: 3,
    connectionId: "conn_ui",
    lastClosedGeneration: 4,
    liveGeneration: 5,
    liveSessionId: "session-live",
  };

  it("keeps the closed generation across remount and honors a newer epoch", () => {
    expect(remountGuard(guard).lastClosedGeneration).toBe(4);
    expect(remountGuard(guard).liveGeneration).toBeNull();
    const honored = honorClosedGeneration(guard, 9, 3);
    expect(honored.lastClosedGeneration).toBe(9);
    const reset = honorClosedGeneration(guard, 1, 4);
    expect(reset.serverEpoch).toBe(4);
    expect(reset.connectionId).toBe("");
    expect(reset.lastClosedGeneration).toBe(1);
    expect(reset.liveGeneration).toBeNull();
    const covered = honorClosedGeneration(guard, 5, 3);
    expect(covered.liveGeneration).toBeNull();
    expect(covered.liveSessionId).toBeNull();
    expect(covered.lastClosedGeneration).toBe(5);
  });

  it("rejects a contradictory or late hangup and leaves a failure retryable", () => {
    const contradictory = reconcileHangupReply(guard, {
      ok: true,
      stillLive: true,
      generation: 5,
      sessionId: "session-live",
      serverEpoch: 3,
      connectionId: "conn_ui",
    });
    expect(contradictory.accepted).toBe(false);
    expect(contradictory.retryable).toBe(true);
    expect(contradictory.reason).toBe("contradictory_ok_still_live");
    expect(contradictory.guard.liveGeneration).toBe(5);

    const late = reconcileHangupReply(guard, {
      ok: true,
      stillLive: false,
      generation: 4,
      sessionId: "session-old",
      serverEpoch: 3,
      connectionId: "conn_ui",
    });
    expect(late.reason).toBe("stale_or_other_session");
    expect(late.guard.liveSessionId).toBe("session-live");

    const failed = reconcileHangupReply(guard, {
      ok: false,
      stillLive: true,
      generation: 5,
      sessionId: "session-live",
      serverEpoch: 3,
      connectionId: "conn_ui",
    });
    expect(failed.retryable).toBe(true);
    expect(failed.guard).toEqual(guard);

    const accepted = reconcileHangupReply(guard, {
      ok: true,
      stillLive: false,
      generation: 5,
      sessionId: "session-live",
      serverEpoch: 3,
      connectionId: "conn_ui",
    });
    expect(accepted.accepted).toBe(true);
    expect(accepted.guard.lastClosedGeneration).toBe(5);
    expect(accepted.guard.liveGeneration).toBeNull();
  });

  it("does not adopt a connection from the first rejected hangup reply", () => {
    const blank = { ...guard, connectionId: "" };
    const rejected = reconcileHangupReply(blank, {
      ok: false,
      stillLive: true,
      generation: 5,
      sessionId: "session-live",
      serverEpoch: 3,
      connectionId: "conn_other",
    });
    expect(rejected.accepted).toBe(false);
    expect(rejected.guard.connectionId).toBe("");
    const real = reconcileHangupReply(rejected.guard, {
      ok: true,
      stillLive: false,
      generation: 5,
      sessionId: "session-live",
      serverEpoch: 3,
      connectionId: "conn_ui",
    });
    expect(real.accepted).toBe(true);
    expect(real.guard.connectionId).toBe("conn_ui");
  });
});
