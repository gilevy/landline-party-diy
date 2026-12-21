import { describe, expect, it } from "vitest";
import agentFirstFlow from "../fixtures/adult/agent-first-flow.json";
import {
  acknowledgeRing,
  activePinnedRevision,
  applyDeviceHangup,
  expirePresence,
  hangup,
  initialKitState,
  observePresence,
  offhook,
  offerRing,
  proposeSave,
  providerFrame,
  providerSetupObserved,
  reconnect,
  retryRingCandidate,
} from "../shared/contracts/presence";
import { snapshotFlow } from "../shared/contracts/flow";
import { validateFlow } from "../shared/schema/flow";

function agentSnapshot() {
  const validated = validateFlow(agentFirstFlow);
  if (!validated.ok) throw new Error("fixture flow invalid");
  const snapshot = snapshotFlow(validated.flow);
  if (!snapshot) throw new Error("missing snapshot");
  return snapshot;
}

describe("presence machine", () => {
  it("starts unknown, becomes idle only after a fresh observation, and goes offline rather than idle when stale", () => {
    const initial = initialKitState();
    expect(initial.status).toBe("unknown");
    const fresh = observePresence(initial);
    expect(fresh.state.status).toBe("idle");
    const stale = expirePresence(fresh.state);
    expect(stale.state.status).toBe("offline");
    expect(stale.state.status).not.toBe("idle");
  });

  it("does not mark ringing until the offer is acknowledged, and rejects a ring while occupied", () => {
    let state = observePresence(initialKitState()).state;
    const offered = offerRing(state, "ring_front");
    expect(offered.ok).toBe(true);
    if (!offered.ok) return;
    expect(offered.state.status).toBe("idle");
    expect(offered.state.ring).toEqual({ ringId: "ring_front", acknowledged: false });
    const acked = acknowledgeRing(offered.state, "ring_front");
    expect(acked.ok).toBe(true);
    if (!acked.ok) return;
    expect(acked.state.status).toBe("ringing");
    expect(acknowledgeRing(state, "ring_missing").ok).toBe(false);
    state = offhook(observePresence(initialKitState()).state, {
      sessionId: "11111111-1111-4111-8111-111111111111",
      generation: 1,
      flow: agentSnapshot(),
      optedIn: false,
    }).state;
    const busy = offerRing(state, "ring_front");
    expect(busy.ok).toBe(false);
    if (busy.ok) return;
    expect(busy.error).toBe("busy");
    expect(busy.state.status).toBe("in_call");
  });

  it("answers the ringing kit and does not retry another kit", () => {
    const offered = offerRing(observePresence(initialKitState()).state, "ring_front");
    if (!offered.ok) throw new Error("offer failed");
    const answered = offhook(offered.state, {
      sessionId: "11111111-1111-4111-8111-111111111111",
      generation: 1,
      flow: agentSnapshot(),
      optedIn: true,
    });
    expect(answered.ok).toBe(true);
    if (!answered.ok) return;
    expect(answered.state.session?.sessionId).toBe("11111111-1111-4111-8111-111111111111");
    expect(answered.state.ring).toBeNull();
    const expired = retryRingCandidate(offered.state);
    expect(expired.outcome).toBe("no_answer");
    expect(expired.retry).toBe(false);
    expect(expired.nextKitId).toBeNull();
    expect(expired.state.ring).toBeNull();
    expect(expired.state.session).toBeNull();
  });

  it("occupies on agent-first offhook before provider readiness and ignores late frames after local hangup", () => {
    const snapshot = agentSnapshot();
    let state = observePresence(initialKitState()).state;
    const occupied = offhook(state, {
      sessionId: "11111111-1111-4111-8111-111111111111",
      generation: 1,
      flow: snapshot,
      optedIn: false,
    });
    expect(occupied.ok).toBe(true);
    if (!occupied.ok || !occupied.state.session) return;
    expect(occupied.state.status).toBe("in_call");
    expect(occupied.state.session.agentReady).toBe(false);
    expect(occupied.state.session.providerReady).toBe(false);
    expect(occupied.state.session.execution).toBe("not_run");
    expect(occupied.state.session.pinnedFlow.entryType).toBe("agent");
    expect(occupied.state.session.sessionId).not.toBe("intent_desk");

    const blocked = providerSetupObserved(occupied.state, 1);
    expect(blocked.ok).toBe(false);
    if (blocked.ok) return;
    expect(blocked.error).toBe("opt_in_required");
    expect(blocked.state.session?.agentReady).toBe(false);

    const opted = offhook(observePresence(initialKitState()).state, {
      sessionId: "22222222-2222-4222-8222-222222222222",
      generation: 1,
      flow: snapshot,
      optedIn: true,
    });
    if (!opted.ok) throw new Error("opted offhook failed");
    const ready = providerSetupObserved(opted.state, 1);
    expect(ready.ok).toBe(true);
    if (!ready.ok) return;
    expect(ready.state.session?.agentReady).toBe(true);

    const beforeSetup = providerSetupObserved(initialKitState(), 1);
    expect(beforeSetup.ok).toBe(true);
    if (!beforeSetup.ok) return;
    expect(beforeSetup.ignored).toBe(true);
    expect(beforeSetup.state.session).toBeNull();
    expect(beforeSetup.state.status).toBe("unknown");

    state = occupied.state;
    const ended = hangup(state, 1);
    expect(ended.ok).toBe(true);
    if (!ended.ok) return;
    expect(ended.state.status).toBe("idle");
    expect(ended.state.session).toBeNull();
    const late = providerFrame(ended.state, 1);
    expect(late.ok).toBe(true);
    if (!late.ok) return;
    expect(late.ignored).toBe(true);
    expect(late.state.status).toBe("idle");
    expect(late.state.session).toBeNull();
    const revived = reconnect(ended.state, 1);
    expect(revived.ok).toBe(false);
    if (revived.ok) return;
    expect(revived.error).toBe("no_resurrection");
    expect(revived.state.session).toBeNull();
    expect(activePinnedRevision(ended.state)).toBeNull();
  });

  it("does not let a save proposal retarget the pinned revision", () => {
    const occupied = offhook(observePresence(initialKitState()).state, {
      sessionId: "33333333-3333-4333-8333-333333333333",
      generation: 1,
      flow: agentSnapshot(),
      optedIn: false,
    });
    if (!occupied.ok) throw new Error("offhook failed");
    const saved = proposeSave(occupied.state);
    expect(saved.proposal.cementedInRuntime).toBe(true);
    expect(saved.proposal.status).toBe("decided");
    expect(activePinnedRevision(saved.state)).toBe(1);
    expect(saved.state.session?.sessionId).toBe(occupied.state.session?.sessionId);
  });

  it("applies a generation-free hangup to the current call and ignores a stale generation", () => {
    const first = offhook(observePresence(initialKitState()).state, {
      sessionId: "55555555-5555-4555-8555-555555555555",
      generation: 1,
      flow: agentSnapshot(),
      optedIn: true,
    });
    if (!first.ok || !first.state.session) throw new Error("offhook failed");
    const cleared = applyDeviceHangup(first.state, null);
    expect(cleared.ok).toBe(true);
    if (!cleared.ok) return;
    expect(cleared.state.session).toBeNull();
    const second = offhook(cleared.state, {
      sessionId: "66666666-6666-4666-8666-666666666666",
      generation: 2,
      flow: agentSnapshot(),
      optedIn: true,
    });
    if (!second.ok || !second.state.session) throw new Error("second offhook failed");
    const stale = applyDeviceHangup(second.state, 1);
    expect(stale.ok).toBe(false);
    if (stale.ok) return;
    expect(stale.error).toBe("stale_generation");
    expect(stale.state.session?.generation).toBe(2);
    const current = applyDeviceHangup(stale.state, 2);
    expect(current.ok).toBe(true);
    if (!current.ok) return;
    expect(current.state.session).toBeNull();
  });

  it("marks a non-agent entry unsupported instead of successful", () => {
    const occupied = offhook(observePresence(initialKitState()).state, {
      sessionId: "44444444-4444-4444-8444-444444444444",
      generation: 1,
      flow: { flowId: "flow_schema_all_steps", revision: 1, entryStepId: "play_notice", entryType: "play", maxDurationMs: null },
      optedIn: true,
    });
    expect(occupied.ok).toBe(true);
    if (!occupied.ok || !occupied.state.session) return;
    expect(occupied.state.session.execution).toBe("unsupported_step");
    expect(occupied.state.session.agentReady).toBe(false);
    const setup = providerSetupObserved(occupied.state, 1);
    expect(setup.ok).toBe(false);
    if (setup.ok) return;
    expect(setup.error).toBe("unsupported_step");
  });
});
