import { createExecutionContext, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../backend/src/index";
import agentFirstFlow from "../fixtures/adult/agent-first-flow.json";
import deskKit from "../fixtures/adult/desk-handset.json";

const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

describe("worker bootstrap surface", () => {
  it("returns not_found for an unknown route and does not echo query credentials", async () => {
    const ctx = createExecutionContext();
    const response = await worker.fetch(
      new IncomingRequest("https://draft.local/api/v0/kits?key=synthetic-secret-value"),
      env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(404);
    const body = await response.text();
    expect(body).toContain('"error":"not_found"');
    expect(body).not.toContain("synthetic-secret-value");
    expect(body).not.toContain("GEMINI_API_KEY");
    expect(body).not.toContain("local-test-ephemeral-token");
  });
});

describe("durable kit and call atoms", () => {
  it("keeps Desk Handset agent-first occupancy, busy rejection, and no resurrection", async () => {
    const kit = env.KIT_PRESENCE.getByName(deskKit.kitId);
    const initial = await kit.getPublicState(deskKit.kitId);
    expect(initial.ok).toBe(true);
    if (!initial.ok) return;
    expect(initial.state.status).toBe("unknown");

    const seen = await kit.observePresence(deskKit.kitId);
    expect(seen.ok).toBe(false);
    if (seen.ok) return;
    expect(seen.error).toBe("device_path_required");
    expect(seen.state.session).toBeNull();

    const occupied = await kit.serverOffhook(deskKit.kitId, {
      intentId: "intent_desk",
      flow: agentFirstFlow,
      optedIn: true,
    });
    expect(occupied.ok).toBe(false);
    if (occupied.ok) return;
    expect(occupied.error).toBe("device_path_required");
    expect(occupied.state.session).toBeNull();
    const ready = await kit.providerSetupObserved(deskKit.kitId, 1);
    expect(ready.ok).toBe(false);
    if (ready.ok) return;
    expect(ready.error).toBe("device_path_required");
    expect(ready.state.session).toBeNull();

    const again = await kit.getPublicState(deskKit.kitId);
    expect(again.ok && again.state.session).toBeNull();
    expect(again.ok && again.state.status).toBe("unknown");

    const busy = await kit.offerRing(deskKit.kitId, "ring_front");
    expect(busy.ok).toBe(false);
    if (busy.ok) return;
    expect(busy.error).toBe("device_path_required");

    const other = await kit.observePresence("kit_other_handset");
    expect(other.ok).toBe(false);
    if (other.ok) return;
    expect(other.error).toBe("unauthorized");
    expect(other.state.session).toBeNull();

    const still = await kit.getPublicState(deskKit.kitId);
    expect(still.ok && still.state.session).toBeNull();

    const proposed = await kit.proposeSave(deskKit.kitId);
    expect(proposed.ok).toBe(true);
    if (!proposed.ok) return;
    expect(proposed.proposal?.cementedInRuntime).toBe(true);
    expect(proposed.proposal?.status).toBe("decided");

    const ended = await kit.hangup(deskKit.kitId, 1);
    expect(ended.ok).toBe(false);
    if (ended.ok) return;
    expect(ended.error).toBe("device_path_required");
    const late = await kit.providerFrame(deskKit.kitId, 1);
    expect(late.ok).toBe(false);
    if (late.ok) return;
    expect(late.error).toBe("device_path_required");
    const before = await kit.getPublicState(deskKit.kitId);
    const expired = await kit.expirePresence(deskKit.kitId);
    expect(expired.ok).toBe(false);
    if (expired.ok) return;
    expect(expired.error).toBe("device_path_required");
    const acked = await kit.acknowledgeRing(deskKit.kitId, "ring_not_device");
    expect(acked.ok).toBe(false);
    if (acked.ok) return;
    expect(acked.error).toBe("device_path_required");
    const retried = await kit.retryRing(deskKit.kitId);
    expect(retried.ok).toBe(false);
    if (retried.ok) return;
    expect(retried.error).toBe("device_path_required");
    const afterRpc = await kit.getPublicState(deskKit.kitId);
    expect(afterRpc.ok && afterRpc.state.session).toBe(before.ok ? before.state.session : null);
    expect(afterRpc.ok && afterRpc.state.ring).toBe(before.ok ? before.state.ring : "none");
    const unboundPath = env.KIT_PRESENCE.getByName("kit_rpc_unbound");
    const expiredUnbound = await unboundPath.expirePresence("kit_rpc_unbound");
    const ackedUnbound = await unboundPath.acknowledgeRing("kit_rpc_unbound", "ring_unbound");
    const retriedUnbound = await unboundPath.retryRing("kit_rpc_unbound");
    expect(expiredUnbound.ok).toBe(false);
    expect(ackedUnbound.ok).toBe(false);
    expect(retriedUnbound.ok).toBe(false);
    if (expiredUnbound.ok || ackedUnbound.ok || retriedUnbound.ok) return;
    expect(expiredUnbound.error).toBe("device_path_required");
    expect(ackedUnbound.error).toBe("device_path_required");
    expect(retriedUnbound.error).toBe("device_path_required");
    const unboundId = await runInDurableObject(unboundPath, (_instance, state) => {
      const rows = state.storage.sql.exec("SELECT bound_kit_id FROM machine WHERE id = 1").toArray();
      return rows[0]?.bound_kit_id ?? null;
    });
    expect(unboundId).toBeNull();
    const revived = await kit.reconnect(deskKit.kitId, 1);
    expect(revived.ok).toBe(false);
    if (revived.ok) return;
    expect(revived.error).toBe("no_resurrection");
    expect(revived.state.session).toBeNull();
    const unbound = env.KIT_PRESENCE.getByName("kit_reconnect_unbound");
    const fresh = await unbound.reconnect("kit_reconnect_unbound", 1);
    expect(fresh.ok).toBe(false);
    if (fresh.ok) return;
    expect(fresh.error).toBe("no_resurrection");
    const bound = await runInDurableObject(unbound, (_instance, state) => {
      const rows = state.storage.sql.exec("SELECT bound_kit_id FROM machine WHERE id = 1").toArray();
      return rows[0]?.bound_kit_id ?? null;
    });
    expect(bound).toBeNull();
  });

  it("does not treat a caller optedIn flag as consent", async () => {
    const kit = env.KIT_PRESENCE.getByName("kit_consent_probe");
    const occupied = await kit.serverOffhook("kit_consent_probe", {
      intentId: "intent_probe",
      flow: agentFirstFlow,
      optedIn: true,
    });
    expect(occupied.ok).toBe(false);
    if (occupied.ok) return;
    expect(occupied.error).toBe("device_path_required");
    expect(occupied.state.session).toBeNull();
    expect(occupied.state.autoRedial).toBe(false);
    expect(occupied.state.idleMeansHandsetAvailable).toBe(false);
  });
});
