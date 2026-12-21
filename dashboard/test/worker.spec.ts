import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../backend/src/index";
import agentFirstFlow from "../fixtures/adult/agent-first-flow.json";
import deskKit from "../fixtures/adult/desk-handset.json";

const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;

describe("worker bootstrap surface", () => {
  it("has no http routes and does not echo query credentials", async () => {
    const ctx = createExecutionContext();
    const response = await worker.fetch(
      new IncomingRequest("https://draft.local/api/v0/kits?key=synthetic-secret-value"),
      env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(404);
    const body = await response.text();
    expect(body).toBe('{"contractVersion":"v0","error":"no_http_routes_in_bootstrap"}');
    expect(body).not.toContain("synthetic-secret-value");
    expect(body).not.toContain("GEMINI_API_KEY");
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
    expect(seen.ok).toBe(true);
    if (!seen.ok) return;
    expect(seen.state.status).toBe("idle");

    const occupied = await kit.serverOffhook(deskKit.kitId, {
      intentId: "intent_desk",
      flow: agentFirstFlow,
      optedIn: deskKit.publicAiOptIn,
    });
    expect(occupied.ok).toBe(true);
    if (!occupied.ok || !occupied.state.session) return;
    expect(occupied.state.status).toBe("in_call");
    expect(occupied.state.session.agentReady).toBe(false);
    expect(occupied.state.session.providerReady).toBe(false);
    expect(occupied.state.session.pinnedFlow).toMatchObject({
      flowId: "flow_agent_first_desk",
      revision: 1,
      entryStepId: "agent_entry",
      entryType: "agent",
    });
    expect(occupied.state.session.sessionId).not.toBe("intent_desk");

    const again = await kit.getPublicState(deskKit.kitId);
    expect(again.ok && again.state.session?.sessionId).toBe(occupied.state.session.sessionId);

    const busy = await kit.offerRing(deskKit.kitId, "ring_front");
    expect(busy.ok).toBe(false);
    if (busy.ok) return;
    expect(busy.error).toBe("busy");
    expect(busy.state.status).toBe("in_call");

    const other = await kit.observePresence("kit_other_handset");
    expect(other.ok).toBe(false);
    if (other.ok) return;
    expect(other.error).toBe("unauthorized");
    expect(other.state.session).toBeNull();

    const still = await kit.getPublicState(deskKit.kitId);
    expect(still.ok && still.state.status).toBe("in_call");

    const proposed = await kit.proposeSave(deskKit.kitId);
    expect(proposed.ok).toBe(true);
    if (!proposed.ok || !proposed.state.session) return;
    expect(proposed.state.session.pinnedFlow.revision).toBe(1);
    expect(proposed.proposal?.cementedInRuntime).toBe(false);

    const generation = occupied.state.session.generation;
    const ended = await kit.hangup(deskKit.kitId, generation);
    expect(ended.ok && ended.state.status).toBe("idle");
    const late = await kit.providerFrame(deskKit.kitId, generation);
    expect(late.ok && late.ignored).toBe(true);
    expect(late.ok && late.state.status).toBe("idle");
    const revived = await kit.reconnect(deskKit.kitId, generation);
    expect(revived.ok).toBe(false);
    if (revived.ok) return;
    expect(revived.error).toBe("no_resurrection");
    expect(revived.state.session).toBeNull();
  });

  it("does not resurrect a call session or treat open as answered", async () => {
    const call = env.CALL_SESSION.getByName("call_desk_case");
    const rejected = await call.open({
      sessionId: "55555555-5555-4555-8555-555555555555",
      generation: 1,
      clientSuppliedSessionId: "client-picked",
    });
    expect(rejected).toMatchObject({ ok: false, error: "client_session_id_rejected", answered: false, agentReady: false });

    const opened = await call.open({
      sessionId: "55555555-5555-4555-8555-555555555555",
      generation: 1,
    });
    expect(opened).toMatchObject({ ok: true, phase: "open", answered: false, agentReady: false });

    const streamed = await call.providerFrame(1);
    expect(streamed).toMatchObject({ ok: false, error: "provider_runtime_not_in_bootstrap", answered: false });

    const closed = await call.hangup(1);
    expect(closed).toMatchObject({ ok: true, phase: "closed", answered: false, agentReady: false });
    const late = await call.providerFrame(1);
    expect(late).toMatchObject({ ok: true, ignored: true, phase: "closed", answered: false });
    const again = await call.open({
      sessionId: "55555555-5555-4555-8555-555555555555",
      generation: 1,
    });
    expect(again).toMatchObject({ ok: false, error: "no_resurrection", answered: false });
    const resumed = await call.reconnect(1);
    expect(resumed).toMatchObject({ ok: false, error: "no_resurrection" });
  });
});
