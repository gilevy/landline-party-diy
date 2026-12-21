import { describe, expect, it } from "vitest";
import { initialKitState } from "../../shared/contracts/index";
import { SAMPLE_PREVIEW_BANNER } from "@/port/types";
import { SamplePreviewAdapter } from "../preview/sample-adapter";

describe("sample preview adapter", () => {
  it("loads the named agent-first contract sample without opting in or connecting", async () => {
    const adapter = new SamplePreviewAdapter();
    const result = await adapter.read();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { snapshot } = result;
    expect(snapshot.mode).toBe("sample_preview");
    expect(snapshot.appliedToKit).toBe(false);
    expect(snapshot.persistence).toBe("local_sample_only");
    expect(snapshot.chatsAvailable).toBe(false);
    expect(snapshot.banner).toContain("Sample preview");
    expect(snapshot.kits[0]).toMatchObject({
      kitId: "kit_desk_handset",
      groupId: "group_front_room",
      flowId: "flow_agent_first_desk",
      revision: 1,
      entryStepId: "agent_entry",
      entryType: "agent",
      menuOrGreetingBeforeAgent: false,
    });
    expect(snapshot.presenceByKitId.kit_desk_handset?.status).toBe("unknown");
    expect(snapshot.presenceByKitId.kit_desk_handset?.presence).toBe("never_observed");
    expect(snapshot.capability.configured).toBe(false);
    expect(snapshot.capability.optedIn).toBe(false);
    expect(snapshot.capability.configuredIsConsent).toBe(false);
    expect(snapshot.readiness.deployed).toBe(false);
    expect(snapshot.readiness.hardwareReady).toBe(false);
    expect(snapshot.readiness.liveProviderProof).toBe(false);
    expect(snapshot.readiness.emergency.ready).toBe(false);
    expect(snapshot.declaredPairs.map((pair) => [pair.providerId, pair.modelId, pair.callReady, pair.verified])).toEqual([
      ["gemini-live", "gemini-3.8-live", false, false],
    ]);
    expect(snapshot.prompts[0]?.authority).toBe("inert_data_not_operator_authorization");
    expect(JSON.stringify(snapshot.flows)).not.toContain(snapshot.prompts[0]?.text);
    expect(snapshot.proposals.saveApply.status).toBe("proposal_unresolved");
    expect(snapshot.proposals.copyVsSharedRevision.cementedInRuntime).toBe(false);
    expect(snapshot.kits).toHaveLength(1);
    expect(snapshot.flows.map((flow) => flow.flowId)).toEqual(["flow_agent_first_desk"]);
    // Product decision 5: the fixture has no source path, so the sample reports none instead of inventing one.
    expect(snapshot.prompts[0]?.sourcePath).toBeNull();
    expect(snapshot.stepDrafts).toEqual([]);
    // REV-r2-B-8: the decision record lives in shared/contracts/proposals.ts only; the snapshot carries no dead copy.
    expect("decisions" in snapshot).toBe(false);
  });

  it("does not change presence when ring fails, and a failed save is not stored", async () => {
    const adapter = new SamplePreviewAdapter({ failSaves: true });
    const ring = await adapter.ring("kit_desk_handset");
    expect(ring.ok).toBe(false);
    expect(ring.message).toContain("ring_retry_semantics_unresolved");
    const saved = await adapter.saveStepDraft({
      flowId: "flow_agent_first_desk",
      baseRevision: 1,
      stepId: "agent_entry",
      changes: { label: "This must not stick." },
    });
    expect(saved.ok).toBe(false);
    expect(saved.applied).toBe(false);
    const result = await adapter.read();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.snapshot.presenceByKitId.kit_desk_handset?.status).toBe("unknown");
    expect(result.snapshot.prompts[0]?.text).not.toBe("This must not stick.");
    expect(result.snapshot.stepDrafts).toEqual([]);
  });

  it("keeps the sample warning when a preview URL tries to replace the banner", async () => {
    const previous = window.location.href;
    window.history.pushState({}, "", "/?yyBanner=Connected%20to%20your%20kit.%20Call-ready.");
    try {
      const result = await new SamplePreviewAdapter().read();
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.snapshot.banner).toBe(SAMPLE_PREVIEW_BANNER);
      expect(result.snapshot.banner).toMatch(/not connected to a kit, Worker, or provider/);
      expect(result.snapshot.banner).toMatch(/not call-ready/);
      expect(result.snapshot.banner).not.toMatch(/Call-ready/);
    } finally {
      window.history.pushState({}, "", previous);
    }
  });

  it("refuses a hangup for a generation that is not the current call", async () => {
    const machine = initialKitState();
    machine.session = {
      sessionId: "11111111-1111-4111-8111-111111111111",
      generation: 2,
      agentReady: false,
      providerReady: false,
      optedIn: false,
      pinnedFlow: { flowId: "flow_agent_first_desk", revision: 1, entryStepId: "agent_entry", entryType: "agent" },
      execution: "not_run",
    };
    const adapter = new SamplePreviewAdapter({ initialMachine: machine });
    const stale = await adapter.hangup("kit_desk_handset", 1);
    expect(stale.ok).toBe(false);
    if (stale.ok) return;
    expect(stale.error).toBe("stale_generation");
    expect(stale.state.session?.generation).toBe(2);
    const again = await adapter.read();
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    expect(again.snapshot.presenceByKitId.kit_desk_handset?.session?.generation).toBe(2);
  });

  it("gives every sample phone the same recording switch", async () => {
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    const first = await adapter.read();
    if (!first.ok) throw new Error(first.message);
    expect(first.snapshot.kits.length).toBe(2);
    for (const kit of first.snapshot.kits) {
      expect(kit.capture).toEqual({ enabled: false, storesCalls: false });
      expect((await adapter.setCapture(kit.kitId, { enabled: true, noticePosted: false })).ok).toBe(false);
      expect((await adapter.setCapture(kit.kitId, { enabled: true, noticePosted: true })).ok).toBe(true);
    }
    const second = await adapter.read();
    expect(second.ok && second.snapshot.kits.every((kit) => kit.capture?.enabled === true)).toBe(true);
  });
});
