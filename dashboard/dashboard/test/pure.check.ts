import { describe, expect, it } from "vitest";
import agentFirstFlow from "../../fixtures/adult/agent-first-flow.json";
import {
  buildPublicCapability,
  buildReadiness,
  initialKitState,
  observePresence,
  offhook,
  snapshotFlow,
  expirePresence,
} from "../../shared/contracts/index";
import { validateFlow } from "../../shared/schema/flow";
import { chatsAvailableFromCapture } from "@/port/chats";
import { dropClosedSession, localHangup, observeAfterLocalHangup, sameMachine, truthfulMachine } from "@/port/hangup";
import { declaredPairsFromCapability } from "@/port/models";
import { presenceLabel, statusLabel } from "@/port/status-label";
import { UnconfiguredAdapter } from "@/port/unconfigured-adapter";
import type { KitMachineState } from "@/port/types";

function occupied(presence: "never_observed" | "fresh" | "stale"): KitMachineState {
  let state = initialKitState();
  if (presence === "fresh" || presence === "stale") state = observePresence(state).state;
  if (presence === "stale") state = expirePresence(state).state;
  const validated = validateFlow(agentFirstFlow);
  if (!validated.ok) throw new Error("fixture flow invalid");
  const flow = snapshotFlow(validated.flow);
  if (!flow) throw new Error("missing snapshot");
  const next = offhook(state, {
    sessionId: "11111111-1111-4111-8111-111111111111",
    generation: 1,
    flow,
    optedIn: false,
  });
  if (!next.ok) throw new Error("offhook failed");
  return next.state;
}

describe("observation identity", () => {
  it("treats separately built machines with the same call facts as one observation", () => {
    const first = occupied("fresh");
    const copy = { ...first, session: first.session ? { ...first.session } : null, ring: first.ring };
    expect(sameMachine(first, copy)).toBe(true);
    expect(sameMachine(first, { ...copy, generation: first.generation + 1 })).toBe(false);
    expect(sameMachine(first, { ...copy, session: null })).toBe(false);
    expect(sameMachine(undefined, first)).toBe(false);
  });
});

describe("status words", () => {
  it("never labels unknown or stale presence as idle", () => {
    expect(initialKitState().status).toBe("unknown");
    expect(statusLabel("unknown")).toBe("Unknown");
    expect(statusLabel("unknown")).not.toBe("Idle");
    expect(statusLabel("offline")).toBe("Offline");
    expect(statusLabel("idle")).toBe("Idle");
    expect(presenceLabel("never_observed")).toBe("never observed");
    expect(presenceLabel("stale")).toBe("stale");
  });
});

describe("chats follow capture implementation", () => {
  it("stays closed for the contract defaults and opens only when both flags are true", () => {
    const readiness = buildReadiness({
      secretPresent: true,
      kitOptedIn: false,
      modelSetting: "gemini-3.8-live",
    });
    expect(readiness.recording.implemented).toBe(false);
    expect(readiness.transcripts.implemented).toBe(false);
    expect(readiness.publicAi.configured).toBe(true);
    expect(readiness.publicAi.optedIn).toBe(false);
    expect(readiness.deployed).toBe(false);
    expect(
      chatsAvailableFromCapture({
        recordingImplemented: readiness.recording.implemented,
        transcriptsImplemented: readiness.transcripts.implemented,
      }),
    ).toBe(false);
    expect(chatsAvailableFromCapture(null)).toBe(false);
    expect(chatsAvailableFromCapture({ recordingImplemented: true, transcriptsImplemented: false })).toBe(false);
    expect(chatsAvailableFromCapture({ recordingImplemented: true, transcriptsImplemented: true })).toBe(true);
  });
});

describe("declared model pairs", () => {
  it("uses the allowlisted capability pair and drops a rejected or missing capability", () => {
    const capability = buildPublicCapability({
      modelSetting: "gemini-3.8-live",
      secretPresent: false,
      kitOptedIn: false,
    });
    const pairs = declaredPairsFromCapability(capability);
    expect(pairs).toEqual([
      {
        providerId: "gemini-live",
        modelId: "gemini-3.8-live",
        resourceName: "models/gemini-3.8-live",
        adapter: "test_only_not_a_live_client",
        callerSelectable: false,
        verified: false,
        callReady: false,
        configurationLabel: "unverified_development_configuration",
      },
    ]);
    const rejected = buildPublicCapability({
      modelSetting: "models/some-other-model",
      secretPresent: true,
      kitOptedIn: true,
    });
    expect(declaredPairsFromCapability(rejected)).toEqual([]);
    expect(declaredPairsFromCapability(null)).toEqual([]);
  });
});


describe("local hangup", () => {
  it("clears a call and does not treat unknown or stale presence as idle", () => {
    const unknown = localHangup(occupied("never_observed"));
    expect(unknown.ok).toBe(true);
    expect(unknown.resurrected).toBe(false);
    expect(unknown.state.session).toBeNull();
    expect(unknown.state.status).toBe("unknown");
    expect(unknown.state.status).not.toBe("idle");

    const fresh = localHangup(occupied("fresh"));
    expect(fresh.state.status).toBe("idle");
    expect(fresh.state.session).toBeNull();

    const stale = localHangup(occupied("stale"));
    expect(stale.state.status).toBe("offline");
    expect(stale.state.status).not.toBe("idle");

    const forged = structuredClone(occupied("fresh"));
    const stripped = dropClosedSession(forged);
    expect(stripped.session).toBeNull();
    expect(stripped.status).not.toBe("in_call");
    expect(localHangup(initialKitState()).ok).toBe(false);
    expect(localHangup(occupied("fresh")).error).toBeUndefined();

    const inconsistent = truthfulMachine({ ...initialKitState(), status: "idle" });
    expect(inconsistent.status).toBe("unknown");
    const closed = observeAfterLocalHangup(1, occupied("never_observed"));
    expect(closed.session).toBeNull();
    expect(closed.status).toBe("unknown");
    const newer = occupied("fresh");
    if (newer.session) newer.session.generation = 2;
    const kept = observeAfterLocalHangup(1, newer);
    expect(kept.session?.generation).toBe(2);
    expect(kept.status).toBe("in_call");
  });
});

describe("unconfigured adapter", () => {
  it("fails closed without a kit, a saved draft, or a ring", async () => {
    const port = new UnconfiguredAdapter();
    const read = await port.read();
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.error).toBe("unconfigured");
    expect(read.message).toContain("no_http_routes_in_bootstrap");
    const ring = await port.ring("kit_desk_handset");
    expect(ring.ok).toBe(false);
    expect(!ring.ok && ring.statusUnchanged).toBe(true);
    const saved = await port.saveStepDraft({
      flowId: "flow_agent_first_desk",
      baseRevision: 1,
      stepId: "agent_entry",
      changes: { label: "Hello" },
    });
    expect(saved).toMatchObject({ ok: false, error: "unconfigured", applied: false });
    const discarded = await port.discardStepDraft({ flowId: "flow_agent_first_desk", baseRevision: 1, stepId: "agent_entry" });
    expect(discarded).toMatchObject({ ok: false, error: "unconfigured" });
    const applied = await port.applyFlowDrafts({ flowId: "flow_agent_first_desk", baseRevision: 1 });
    expect(applied).toMatchObject({ ok: false, error: "unconfigured", overwritten: false, merged: false });
    const assigned = await port.assignFlowToKit({ kitId: "kit_desk_handset", flowId: "flow_agent_first_desk" });
    expect(assigned).toMatchObject({ ok: false, error: "unconfigured", forked: false });
    expect(Object.keys(port)).toEqual([]);
    expect("savePromptDraft" in port).toBe(false);
    expect((await port.read()).ok).toBe(false);
    const ended = await port.hangup("kit_desk_handset", 0);
    expect(ended.ok).toBe(false);
    expect(ended.resurrected).toBe(false);
    expect(ended.state.session).toBeNull();
    expect(ended.state.status).toBe("unknown");
  });
});
