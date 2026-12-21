import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import allStepsFixture from "../../fixtures/adult/all-steps-schema.json";
import { initialKitState, type FlowStep, type KitMachineState } from "../../shared/contracts/index";
import type { ApplyDraftsRequestProposal, KitFlowAssignmentProposal, StepDraftChangesProposal } from "../../shared/contracts/proposals";
import { validateFlow } from "../../shared/schema/flow";
import {
  applyBlockers,
  buildNextRevision,
  charCount,
  draftSummary,
  EMERGENCY_DIAL_TARGETS,
  flowBlockers,
  isEmergencyDialTarget,
  sameSkeleton,
  splitApplyBlockers,
  STEP_LABEL_MAX_CHARS,
  TTS_MAX_CHARS,
  TTS_WIRED,
  validateStepDraft,
} from "@/port/flow-draft";
import type {
  ApplyDraftsResult,
  AssignFlowResult,
  DashboardSnapshot,
  FlowRevision,
  StepDraft,
  StepDraftChanges,
} from "@/port/types";
import { UnconfiguredAdapter } from "@/port/unconfigured-adapter";
import { useDashboard } from "@/load-context";
import { SamplePreviewAdapter } from "../preview/sample-adapter";
import { renderAt } from "./render";
import { expectReasonOnPage } from "./refusal-close";
import { snapshotPort } from "./support";

const DESK = "flow_agent_first_desk";
const ALL = "flow_schema_all_steps";
const deskEditor = `/flows/${DESK}/steps/agent_entry`;
const dashboardRoot = process.cwd();

function allStepsFlow(): FlowRevision {
  const validated = validateFlow(allStepsFixture);
  if (!validated.ok) throw new Error("all-steps fixture invalid");
  return validated.flow;
}

function draft(stepId: string, changes: StepDraftChanges, flowId = ALL, baseRevision = 1): StepDraft {
  return { flowId, baseRevision, stepId, changes };
}

function issueCodes(result: { ok: true } | { ok: false; issues: { code: string }[] }): string[] {
  return result.ok ? [] : result.issues.map((item) => item.code);
}

async function snapshotOf(adapter: SamplePreviewAdapter): Promise<DashboardSnapshot> {
  const result = await adapter.read();
  if (!result.ok) throw new Error(result.message);
  return result.snapshot;
}

async function sharedSnapshot(): Promise<DashboardSnapshot> {
  return snapshotOf(new SamplePreviewAdapter({ scenario: "shared" }));
}

/** A copy of `flow` with one step replaced. It skips validation on purpose so guards can be tested. */
function withStep(flow: FlowRevision, stepId: string, patch: (step: FlowStep) => FlowStep): FlowRevision {
  const copy = structuredClone(flow);
  copy.steps = copy.steps.map((step) => (step.id === stepId ? patch(step) : step));
  return copy;
}

function withFlow(snapshot: DashboardSnapshot, flow: FlowRevision): DashboardSnapshot {
  const copy = structuredClone(snapshot);
  copy.flows = copy.flows.map((item) => (item.flowId === flow.flowId ? flow : item));
  return copy;
}

function inCallOn(revision: number): KitMachineState {
  return {
    ...initialKitState(),
    status: "in_call",
    presence: "fresh",
    generation: 1,
    session: {
      sessionId: "11111111-1111-4111-8111-111111111111",
      generation: 1,
      agentReady: false,
      providerReady: false,
      optedIn: false,
      pinnedFlow: { flowId: DESK, revision, entryStepId: "agent_entry", entryType: "agent" },
      execution: "not_run",
    },
  };
}

describe("v1 draft rules (pure)", () => {
  it("caps a label at 40 code points, rejects a second line, and treats an empty label as clearing it", () => {
    const flow = allStepsFlow();
    expect(STEP_LABEL_MAX_CHARS).toBe(40);
    const forty = validateStepDraft(flow, draft("dial_desk", { label: "a".repeat(40) }));
    expect(forty).toEqual({ ok: true, changes: { label: "a".repeat(40) } });
    expect(issueCodes(validateStepDraft(flow, draft("dial_desk", { label: "a".repeat(41) })))).toEqual(["label_too_long"]);
    expect(issueCodes(validateStepDraft(flow, draft("dial_desk", { label: "Front\nDesk" })))).toEqual(["label_multiline"]);
    expect(validateStepDraft(flow, draft("dial_desk", { label: "   " }))).toEqual({ ok: true, changes: { label: null } });
    expect(validateStepDraft(flow, draft("hangup_done", { label: "  Done  " }))).toEqual({ ok: true, changes: { label: "Done" } });
    // Counted in code points: 40 emoji fit, 41 do not, and trailing spaces do not count.
    expect(charCount("😀")).toBe(1);
    expect("😀".length).toBe(2);
    expect(validateStepDraft(flow, draft("dial_desk", { label: "😀".repeat(40) })).ok).toBe(true);
    expect(issueCodes(validateStepDraft(flow, draft("dial_desk", { label: "😀".repeat(41) })))).toEqual(["label_too_long"]);
    expect(validateStepDraft(flow, draft("dial_desk", { label: `${"a".repeat(40)}   ` })).ok).toBe(true);
  });

  it("rejects tabs, control characters, Unicode line separators, and bidi controls in a label (REV-r2-A-7)", () => {
    const flow = allStepsFlow();
    // Built from code points so this file holds no invisible characters.
    const forbidden = [0x09, 0x00, 0x0b, 0x1b, 0x7f, 0x85, 0x9f, 0x2028, 0x2029, 0x202a, 0x202e, 0x2066, 0x2069];
    for (const point of forbidden) {
      const label = `Front${String.fromCodePoint(point)}Desk`;
      expect(issueCodes(validateStepDraft(flow, draft("dial_desk", { label }))), point.toString(16)).toEqual(["label_multiline"]);
      expect(applyBlockers(flow, [draft("dial_desk", { label })]).map((item) => item.code), point.toString(16)).toEqual(["label_multiline"]);
    }
    for (const label of ["Front desk", "Café — Desk", "😀 Desk", "Desk (main)", "Ünïcödé"]) {
      expect(validateStepDraft(flow, draft("dial_desk", { label })).ok, label).toBe(true);
    }
  });

  it("rejects a branch default that changes between no next step and a step, either way (REV-r2-B-1)", () => {
    const flow = allStepsFlow();
    // Base default is hangup_done: it may move to another step but not to "no next step".
    const toNone = draft("branch_digit", { branch: { cases: [{ equals: "1", nextStepId: "dial_desk" }], defaultStepId: null } });
    expect(issueCodes(validateStepDraft(flow, toNone))).toEqual(["case_set_changed"]);
    expect(applyBlockers(flow, [toNone]).map((item) => item.code)).toEqual(["case_set_changed"]);
    expect(buildNextRevision(flow, null, [toNone]).ok).toBe(false);
    // Base default is null: it may not gain a step.
    const none = withStep(flow, "branch_digit", (step) => ({ ...step, defaultStepId: null }) as FlowStep);
    const toStep = draft("branch_digit", { branch: { cases: [{ equals: "1", nextStepId: "dial_desk" }], defaultStepId: "agent_entry" } });
    expect(issueCodes(validateStepDraft(none, toStep))).toEqual(["case_set_changed"]);
    expect(applyBlockers(none, [toStep]).map((item) => item.code)).toEqual(["case_set_changed"]);
    // Unchanged null stays allowed, and a step-to-step move stays allowed.
    const keepNone = draft("branch_digit", { branch: { cases: [{ equals: "1", nextStepId: "dial_desk" }], defaultStepId: null } });
    expect(validateStepDraft(none, keepNone).ok).toBe(true);
    const move = draft("branch_digit", { branch: { cases: [{ equals: "1", nextStepId: "dial_desk" }], defaultStepId: "agent_entry" } });
    expect(validateStepDraft(flow, move).ok).toBe(true);
    expect(draftSummary(keepNone)).toEqual(["Draft branch targets: 1 goes to dial_desk; other keys have no next step"]);
  });

  it("splits Apply blockers into draft issues and issues in the revision itself (REV-r2-A-5 / B-4)", () => {
    const flow = allStepsFlow();
    const emergency = withStep(flow, "dial_desk", (step) => ({ ...step, targetId: "911" }) as FlowStep);
    const bad = draft("branch_digit", { branch: { cases: [{ equals: "1", nextStepId: "dial_desk" }], defaultStepId: "nowhere" } });
    const split = splitApplyBlockers(emergency, [bad, draft("play_notice", { label: "Hi" })]);
    expect(split.draft.map((item) => [item.code, item.stepId])).toEqual([["dangling_next", "branch_digit"]]);
    expect(split.revision.map((item) => [item.code, item.stepId])).toEqual([["emergency_not_configurable_in_flow", "dial_desk"]]);
    expect(flowBlockers(emergency).map((item) => item.code)).toEqual(["emergency_not_configurable_in_flow"]);
    expect(flowBlockers(flow)).toEqual([]);
  });

  it("refuses a spoken line through Save and Apply while TTS is not wired, and keeps the hidden rules ready", () => {
    const flow = allStepsFlow();
    expect(TTS_WIRED).toBe(false);
    for (const stepId of ["play_notice", "gather_digit", "agent_entry"]) {
      expect(issueCodes(validateStepDraft(flow, draft(stepId, { ttsText: "Welcome." })))).toEqual(["forbidden_field"]);
    }
    expect(issueCodes({ ok: false, issues: applyBlockers(flow, [draft("play_notice", { ttsText: "Welcome." })]) })).toEqual([
      "forbidden_field",
    ]);
    expect(buildNextRevision(flow, null, [draft("play_notice", { ttsText: "Welcome." })]).ok).toBe(false);
    // Dashboard-local model, behind { tts: true } only.
    expect(TTS_MAX_CHARS).toBe(300);
    for (const stepId of ["play_notice", "gather_digit"]) {
      expect(validateStepDraft(flow, draft(stepId, { ttsText: "a".repeat(300) }), { tts: true })).toEqual({
        ok: true,
        changes: { ttsText: "a".repeat(300) },
      });
      expect(issueCodes(validateStepDraft(flow, draft(stepId, { ttsText: "a".repeat(301) }), { tts: true }))).toEqual(["tts_too_long"]);
      expect(issueCodes(validateStepDraft(flow, draft(stepId, { ttsText: "  " }), { tts: true }))).toEqual(["tts_empty"]);
    }
    for (const stepId of ["branch_digit", "dial_desk", "agent_entry", "hangup_done"]) {
      expect(issueCodes(validateStepDraft(flow, draft(stepId, { ttsText: "Hello" }), { tts: true }))).toEqual(["tts_not_allowed_on_step"]);
    }
  });

  it("refuses dial, prompt, and model fields by type and at runtime", () => {
    const flow = allStepsFlow();
    // @ts-expect-error A draft has no dial target field. This line must stay a type error.
    const typed: StepDraftChangesProposal = { targetId: "target_other" };
    expect(issueCodes(validateStepDraft(flow, draft("dial_desk", typed)))).toEqual(["forbidden_field"]);
    for (const field of ["targetId", "promptId", "modelId", "maxDurationMs", "assetId", "id", "type"]) {
      const changes = { label: "Ok", [field]: "x" } as unknown as StepDraftChanges;
      expect(issueCodes(validateStepDraft(flow, draft("dial_desk", changes)))).toEqual(["forbidden_field"]);
      expect(issueCodes(validateStepDraft(flow, draft("agent_entry", changes)))).toEqual(["forbidden_field"]);
    }
    expect(issueCodes(validateStepDraft(flow, draft("dial_desk", { branch: { cases: [], defaultStepId: null } })))).toEqual([
      "forbidden_field",
    ]);
    expect(issueCodes(validateStepDraft(flow, draft("no_such_step", { label: "x" })))).toEqual(["unknown_step"]);
  });

  it("keeps branch keys and case count, and rejects dangling_next at Save and at Apply", () => {
    const flow = allStepsFlow();
    const more = { cases: [{ equals: "1", nextStepId: "agent_entry" }, { equals: "2", nextStepId: "agent_entry" }], defaultStepId: null };
    expect(issueCodes(validateStepDraft(flow, draft("branch_digit", { branch: more })))).toEqual(["case_set_changed"]);
    const rekeyed = { cases: [{ equals: "2", nextStepId: "agent_entry" }], defaultStepId: null };
    expect(issueCodes(validateStepDraft(flow, draft("branch_digit", { branch: rekeyed })))).toEqual(["case_set_changed"]);
    const danglingDefault = draft("branch_digit", { branch: { cases: [{ equals: "1", nextStepId: "dial_desk" }], defaultStepId: "gone" } });
    expect(issueCodes(validateStepDraft(flow, danglingDefault))).toEqual(["dangling_next"]);
    expect(applyBlockers(flow, [danglingDefault]).map((item) => [item.code, item.stepId])).toEqual([["dangling_next", "branch_digit"]]);
    // A base flow that already dangles is caught at Apply even when the draft is elsewhere.
    const brokenBase = withStep(flow, "gather_digit", (step) => ({ ...step, nextStepId: "nowhere" }) as FlowStep);
    expect(applyBlockers(brokenBase, [draft("play_notice", { label: "Hi" })]).map((item) => [item.code, item.stepId])).toEqual([
      ["dangling_next", "gather_digit"],
    ]);
    const duplicateBase: FlowRevision = structuredClone(flow);
    const branch = duplicateBase.steps.find((step) => step.id === "branch_digit");
    if (branch?.type !== "branch") throw new Error("missing branch");
    branch.cases = [{ equals: "1", nextStepId: "dial_desk" }, { equals: "1", nextStepId: "agent_entry" }];
    expect(validateFlow(duplicateBase).ok).toBe(true);
    expect(applyBlockers(duplicateBase, [draft("play_notice", { label: "Hi" })]).map((item) => item.code)).toEqual(["duplicate_case_key"]);
    expect(buildNextRevision(duplicateBase, null, [draft("play_notice", { label: "Hi" })]).ok).toBe(false);
  });

  it("blocks self_reference on a branch case, a branch default, and every next field, at Save and at Apply", () => {
    const flow = allStepsFlow();
    // The fixture's only case goes to a Dial step, so use a base whose case goes to Hang up to test the case path.
    const open = withStep(flow, "branch_digit", (step) => ({ ...step, cases: [{ equals: "1", nextStepId: "hangup_done" }] }) as FlowStep);
    const selfCase = draft("branch_digit", { branch: { cases: [{ equals: "1", nextStepId: "branch_digit" }], defaultStepId: "hangup_done" } });
    expect(issueCodes(validateStepDraft(open, selfCase))).toEqual(["self_reference"]);
    expect(applyBlockers(open, [selfCase]).map((item) => [item.code, item.stepId])).toEqual([["self_reference", "branch_digit"]]);
    expect(buildNextRevision(open, null, [selfCase]).ok).toBe(false);
    const selfDefault = draft("branch_digit", { branch: { cases: [{ equals: "1", nextStepId: "dial_desk" }], defaultStepId: "branch_digit" } });
    expect(issueCodes(validateStepDraft(flow, selfDefault))).toEqual(["self_reference"]);
    expect(applyBlockers(flow, [selfDefault]).map((item) => item.code)).toEqual(["self_reference"]);
    const loops: [string, (step: FlowStep) => FlowStep][] = [
      ["play_notice", (step) => ({ ...step, nextStepId: "play_notice" }) as FlowStep],
      ["gather_digit", (step) => ({ ...step, nextStepId: "gather_digit" }) as FlowStep],
      ["agent_entry", (step) => ({ ...step, nextStepId: "agent_entry" }) as FlowStep],
      ["dial_desk", (step) => ({ ...step, onAnswerStepId: "dial_desk" }) as FlowStep],
      ["dial_desk", (step) => ({ ...step, onNoAnswerStepId: "dial_desk" }) as FlowStep],
    ];
    for (const [stepId, patch] of loops) {
      const base = withStep(flow, stepId, patch);
      expect(applyBlockers(base, [draft("hangup_done", { label: "Bye" })]).map((item) => [item.code, item.stepId])).toEqual([
        ["self_reference", stepId],
      ]);
      expect(issueCodes(validateStepDraft(base, draft(stepId, { label: "Loop" })))).toEqual(["self_reference"]);
      expect(buildNextRevision(base, null, [draft("hangup_done", { label: "Bye" })]).ok).toBe(false);
    }
  });

  it("makes a branch path read-only when its current or new target is a Dial step", () => {
    const flow = allStepsFlow();
    const fromDial = draft("branch_digit", { branch: { cases: [{ equals: "1", nextStepId: "agent_entry" }], defaultStepId: "hangup_done" } });
    expect(issueCodes(validateStepDraft(flow, fromDial))).toEqual(["branch_dial_read_only"]);
    expect(applyBlockers(flow, [fromDial]).map((item) => item.code)).toEqual(["branch_dial_read_only"]);
    expect(buildNextRevision(flow, null, [fromDial]).ok).toBe(false);
    const toDial = draft("branch_digit", { branch: { cases: [{ equals: "1", nextStepId: "dial_desk" }], defaultStepId: "dial_desk" } });
    expect(issueCodes(validateStepDraft(flow, toDial))).toEqual(["branch_dial_read_only"]);
    const open = withStep(flow, "branch_digit", (step) => ({ ...step, cases: [{ equals: "1", nextStepId: "hangup_done" }] }) as FlowStep);
    const caseToDial = draft("branch_digit", { branch: { cases: [{ equals: "1", nextStepId: "dial_desk" }], defaultStepId: "hangup_done" } });
    expect(issueCodes(validateStepDraft(open, caseToDial))).toEqual(["branch_dial_read_only"]);
    // An unchanged Dial path is fine; only the non-Dial default moves.
    const allowed = draft("branch_digit", { branch: { cases: [{ equals: "1", nextStepId: "dial_desk" }], defaultStepId: "agent_entry" } });
    expect(validateStepDraft(flow, allowed).ok).toBe(true);
    expect(applyBlockers(flow, [allowed])).toEqual([]);
  });

  it("covers every emergency value the repo's validateFlow rejects, plus 000, and blocks it at Apply", () => {
    const flow = allStepsFlow();
    for (const target of ["911", "112", "999"]) {
      const result = validateFlow(withStep(flow, "dial_desk", (step) => ({ ...step, targetId: target }) as FlowStep));
      expect(result.ok, target).toBe(false);
      if (!result.ok) expect(result.errors.map((item) => item.code)).toContain("emergency_not_configurable_in_flow");
      expect(EMERGENCY_DIAL_TARGETS.has(target)).toBe(true);
      expect(isEmergencyDialTarget(target)).toBe(true);
    }
    expect([...EMERGENCY_DIAL_TARGETS].sort()).toEqual(["000", "112", "911", "999"]);
    for (const value of ["000", " 911 ", "+911", "9 1 1", "(911)", "1-1-2", "9.9.9", "+000", "emergency_desk", "PSTN_out", "911".toUpperCase()]) {
      expect(isEmergencyDialTarget(value), value).toBe(true);
    }
    for (const value of ["target_front_desk", "target_hall", "91", "9111"]) expect(isEmergencyDialTarget(value), value).toBe(false);
    // REV-r2-A-1 / B-3: digits collapse only for phone-like values. Ordinary ids that contain 911/112/999/000 are not
    // flagged, validateFlow accepts them, and Apply is not blocked by them.
    for (const value of ["floor1_room12", "target_911_lobby", "room_112", "target_911_desk", "target_000", "desk_9_1_1"]) {
      expect(isEmergencyDialTarget(value), value).toBe(false);
      const ordinary = withStep(flow, "dial_desk", (step) => ({ ...step, targetId: value }) as FlowStep);
      expect(validateFlow(ordinary).ok, value).toBe(true);
      expect(applyBlockers(ordinary, [draft("play_notice", { label: "Hi" })]), value).toEqual([]);
    }
    // The repo's own substring rule matches too, so the client never accepts what validateFlow rejects.
    const substring = validateFlow(withStep(flow, "dial_desk", (step) => ({ ...step, targetId: "emergency_desk" }) as FlowStep));
    expect(substring.ok).toBe(false);
    const emergencyBase = withStep(flow, "dial_desk", (step) => ({ ...step, targetId: "000" }) as FlowStep);
    expect(applyBlockers(emergencyBase, [draft("play_notice", { label: "Hi" })]).map((item) => [item.code, item.stepId])).toEqual([
      ["emergency_not_configurable_in_flow", "dial_desk"],
    ]);
    expect(issueCodes(validateStepDraft(emergencyBase, draft("dial_desk", { label: "Desk" })))).toEqual([
      "emergency_not_configurable_in_flow",
    ]);
  });

  it("builds N+1 of the same flow with the same steps in the same order, changing only targets and labels", () => {
    const flow = allStepsFlow();
    const drafts = [
      draft("branch_digit", { branch: { cases: [{ equals: "1", nextStepId: "dial_desk" }], defaultStepId: "agent_entry" } }),
      draft("play_notice", { label: "Welcome" }),
      draft("dial_desk", { label: "Call the desk" }),
      draft("agent_entry", { label: "Desk helper" }, ALL, 7),
    ];
    const built = buildNextRevision(flow, null, drafts);
    if (!built.ok) throw new Error(JSON.stringify(built.issues));
    expect(built.flow.flowId).toBe(ALL);
    expect(built.flow.revision).toBe(2);
    expect(built.flow.steps.map((step) => [step.id, step.type])).toEqual(flow.steps.map((step) => [step.id, step.type]));
    expect(built.flow.steps.find((step) => step.id === "dial_desk")).toEqual(flow.steps.find((step) => step.id === "dial_desk"));
    expect(built.flow.steps.find((step) => step.id === "agent_entry")).toEqual(flow.steps.find((step) => step.id === "agent_entry"));
    expect(built.flow.steps.find((step) => step.id === "branch_digit")).toEqual({
      id: "branch_digit",
      type: "branch",
      on: "gather_result",
      cases: [{ equals: "1", nextStepId: "dial_desk" }],
      defaultStepId: "agent_entry",
    });
    expect(built.annotations).toEqual({
      flowId: ALL,
      revision: 2,
      steps: { play_notice: { label: "Welcome" }, dial_desk: { label: "Call the desk" } },
    });
    expect(validateFlow(built.flow).ok).toBe(true);
    expect(sameSkeleton(flow, built.flow)).toBe(true);
    expect(sameSkeleton(flow, { ...built.flow, steps: [...built.flow.steps].reverse() })).toBe(false);
    expect(sameSkeleton(flow, { ...built.flow, steps: built.flow.steps.slice(1) })).toBe(false);
    const retargeted = structuredClone(built.flow);
    const dial = retargeted.steps.find((step) => step.id === "dial_desk");
    if (dial?.type === "dial") dial.targetId = "target_other";
    expect(sameSkeleton(flow, retargeted)).toBe(false);
    expect(flow.revision).toBe(1);
  });

  it("refuses step_set_changed in buildNextRevision itself when the composed steps add, remove, reorder, or change a step", () => {
    // ALSO item: this goes through buildNextRevision's own sameSkeleton guard. Disabling that guard makes each case
    // return ok, so this test fails.
    const flow = allStepsFlow();
    const drafts = [draft("play_notice", { label: "Welcome" })];
    const extra: FlowStep = { id: "hangup_extra", type: "hangup", reason: "completed" };
    const composers: [string, (base: FlowRevision) => FlowStep[]][] = [
      ["reorder", (base) => [...structuredClone(base.steps)].reverse()],
      ["remove", (base) => structuredClone(base.steps).slice(0, -1)],
      ["add", (base) => [...structuredClone(base.steps), extra]],
      ["retarget a dial", (base) => withStep(base, "dial_desk", (step) => ({ ...step, targetId: "target_other" }) as FlowStep).steps],
      ["rekey a branch", (base) => withStep(base, "branch_digit", (step) => ({ ...step, cases: [{ equals: "2", nextStepId: "dial_desk" }] }) as FlowStep).steps],
      ["change a prompt", (base) => withStep(base, "agent_entry", (step) => ({ ...step, promptId: "prompt_other" }) as FlowStep).steps],
    ];
    for (const [name, compose] of composers) {
      const result = buildNextRevision(flow, null, drafts, { composeSteps: (base) => compose(base) });
      expect(result.ok, name).toBe(false);
      if (!result.ok) expect(result.issues.map((item) => item.code), name).toEqual(["step_set_changed"]);
    }
    expect(buildNextRevision(flow, null, drafts, { composeSteps: (base) => structuredClone(base.steps) }).ok).toBe(true);
  });
});

describe("sample adapter: save, apply, conflict, and assignment", () => {
  it("Save stores a draft only; Apply publishes revision 2 of the same flow and clears it", async () => {
    const adapter = new SamplePreviewAdapter();
    const saved = await adapter.saveStepDraft(draft("agent_entry", { label: "Front desk" }, DESK));
    expect(saved).toMatchObject({ ok: true, stored: true, removedEarlierDraft: false, applied: false, persistence: "local_sample_only" });
    const afterSave = await snapshotOf(adapter);
    expect(afterSave.flows.map((flow) => [flow.flowId, flow.revision])).toEqual([[DESK, 1]]);
    expect(afterSave.stepAnnotations).toEqual([{ flowId: DESK, revision: 1, steps: {} }]);
    expect(afterSave.stepDrafts).toEqual([draft("agent_entry", { label: "Front desk" }, DESK)]);
    const request: ApplyDraftsRequestProposal = { flowId: DESK, baseRevision: 1 };
    const applied = await adapter.applyFlowDrafts(request);
    expect(applied).toMatchObject({ ok: true, flowId: DESK, revision: 2, affects: "next_call_only", reachedKit: false });
    const afterApply = await snapshotOf(adapter);
    expect(afterApply.flows.map((flow) => [flow.flowId, flow.revision])).toEqual([[DESK, 2]]);
    expect(afterApply.stepAnnotations).toEqual([{ flowId: DESK, revision: 2, steps: { agent_entry: { label: "Front desk" } } }]);
    expect(afterApply.stepDrafts).toEqual([]);
    expect(afterApply.kits[0]).toMatchObject({ flowId: DESK, revision: 2 });
    expect(afterApply.flows[0]?.steps).toEqual(afterSave.flows[0]?.steps);
    expect(await adapter.applyFlowDrafts({ flowId: DESK, baseRevision: 2 })).toMatchObject({ ok: false, error: "no_drafts" });
    expect(await adapter.applyFlowDrafts({ flowId: DESK, baseRevision: 1 })).toMatchObject({ ok: false, error: "conflict" });
  });

  it("keeps a draft that changes nothing out of storage and says the earlier draft was removed", async () => {
    const adapter = new SamplePreviewAdapter();
    await adapter.saveStepDraft(draft("agent_entry", { label: "Front desk" }, DESK));
    const cleared = await adapter.saveStepDraft(draft("agent_entry", { label: "" }, DESK));
    expect(cleared).toMatchObject({ ok: true, stored: false, removedEarlierDraft: true, applied: false });
    expect((await snapshotOf(adapter)).stepDrafts).toEqual([]);
    const again = await adapter.saveStepDraft(draft("agent_entry", { label: "" }, DESK));
    expect(again).toMatchObject({ ok: true, stored: false, removedEarlierDraft: false });
  });

  it("leaves an in-flight call pinned to its revision and does not rewrite revision 1", async () => {
    const machine = inCallOn(1);
    const pinnedBefore = structuredClone(machine.session?.pinnedFlow);
    const adapter = new SamplePreviewAdapter({ initialMachine: machine });
    const before = await snapshotOf(adapter);
    const revisionOne = structuredClone(before.flows[0]);
    await adapter.saveStepDraft(draft("agent_entry", { label: "Front desk" }, DESK));
    await adapter.applyFlowDrafts({ flowId: DESK, baseRevision: 1 });
    const after = await snapshotOf(adapter);
    expect(after.presenceByKitId.kit_desk_handset?.session?.pinnedFlow).toEqual(pinnedBefore);
    expect(after.presenceByKitId.kit_desk_handset?.session?.pinnedFlow.revision).toBe(1);
    expect(after.kits[0]?.revision).toBe(2);
    const history = adapter.publishedRevisionsForTest(DESK);
    expect(history.map((item) => item.flow.revision)).toEqual([1, 2]);
    expect(history[0]?.flow).toEqual(revisionOne);
    expect(history[0]?.annotations.steps).toEqual({});
  });

  it("reports a conflict when the base moved: no overwrite, no merge, and the draft stays", async () => {
    const adapter = new SamplePreviewAdapter();
    const mine = draft("agent_entry", { label: "Mine" }, DESK);
    await adapter.saveStepDraft(mine);
    expect(adapter.publishExternalRevisionForTest(DESK)).toBe(2);
    const moved = await snapshotOf(adapter);
    const revisionTwo = structuredClone({ flow: moved.flows[0], annotations: moved.stepAnnotations[0] });
    const result = await adapter.applyFlowDrafts({ flowId: DESK, baseRevision: 1 });
    expect(result).toEqual({
      ok: false,
      error: "conflict",
      overwritten: false,
      merged: false,
      currentRevision: 2,
      message: "Revision 1 is no longer current. The flow is now revision 2. Nothing was applied, overwritten, or merged.",
    });
    const after = await snapshotOf(adapter);
    expect({ flow: after.flows[0], annotations: after.stepAnnotations[0] }).toEqual(revisionTwo);
    expect(after.stepAnnotations[0]?.steps).toEqual({});
    expect(after.stepDrafts).toEqual([mine]);
    expect(await adapter.applyFlowDrafts({ flowId: DESK, baseRevision: 2 })).toMatchObject({ ok: false, error: "no_drafts" });
    const stale = await adapter.saveStepDraft(draft("agent_entry", { label: "Late" }, DESK, 1));
    expect(stale).toEqual({
      ok: false,
      error: "conflict",
      currentRevision: 2,
      applied: false,
      message: "This draft was made on revision 1. The flow is now revision 2. Nothing was saved.",
    });
    expect((await snapshotOf(adapter)).stepDrafts).toEqual([mine]);
    expect(await adapter.discardStepDraft(mine)).toMatchObject({ ok: true, removed: true });
    expect((await snapshotOf(adapter)).stepDrafts).toEqual([]);
  });

  it("assigns the same shared flow and revision on paste without creating a flow, and a later Apply reaches both phones", async () => {
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    const before = await snapshotOf(adapter);
    expect(before.kits.map((kit) => [kit.kitId, kit.flowId, kit.revision])).toEqual([
      ["kit_desk_handset", DESK, 1],
      ["kit_hall_handset", ALL, 1],
    ]);
    const flowIds = before.flows.map((flow) => flow.flowId);
    const assignment: KitFlowAssignmentProposal = { kitId: "kit_hall_handset", flowId: DESK };
    const assigned = await adapter.assignFlowToKit(assignment);
    expect(assigned).toMatchObject({ ok: true, flowId: DESK, revision: 1, forked: false, unchanged: false, affects: "next_call_only" });
    const shared = await snapshotOf(adapter);
    expect(shared.kits.map((kit) => [kit.kitId, kit.flowId, kit.revision])).toEqual([
      ["kit_desk_handset", DESK, 1],
      ["kit_hall_handset", DESK, 1],
    ]);
    expect(shared.kits[1]).toMatchObject({ entryStepId: "agent_entry", entryType: "agent", menuOrGreetingBeforeAgent: false });
    expect(shared.flows.map((flow) => flow.flowId)).toEqual(flowIds);
    expect(shared.flows).toEqual(before.flows);
    await adapter.saveStepDraft(draft("agent_entry", { label: "Front desk" }, DESK));
    await adapter.applyFlowDrafts({ flowId: DESK, baseRevision: 1 });
    const after = await snapshotOf(adapter);
    expect(after.kits.map((kit) => [kit.kitId, kit.flowId, kit.revision])).toEqual([
      ["kit_desk_handset", DESK, 2],
      ["kit_hall_handset", DESK, 2],
    ]);
    expect(after.flows.map((flow) => flow.flowId)).toEqual(flowIds);
    expect(await adapter.assignFlowToKit({ kitId: "kit_hall_handset", flowId: DESK })).toMatchObject({ ok: true, unchanged: true, revision: 2 });
    expect(await adapter.assignFlowToKit({ kitId: "kit_nope", flowId: DESK })).toMatchObject({ ok: false, error: "unknown_kit", forked: false });
    expect(await adapter.assignFlowToKit({ kitId: "kit_hall_handset", flowId: "flow_new" })).toMatchObject({
      ok: false,
      error: "unknown_flow",
      forked: false,
    });
    expect((await snapshotOf(adapter)).flows.map((flow) => flow.flowId)).toEqual(flowIds);
  });

  it("never pastes a flow with an emergency dial target onto a phone", async () => {
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    for (const target of ["911", "112", "999", "000"]) {
      const latest = adapter.publishedRevisionsForTest(ALL).at(-1)?.flow;
      if (!latest) throw new Error("missing flow");
      adapter.publishFlowForTest({
        ...withStep(latest, "dial_desk", (step) => ({ ...step, targetId: target }) as FlowStep),
        revision: latest.revision + 1,
      });
      const result = await adapter.assignFlowToKit({ kitId: "kit_desk_handset", flowId: ALL });
      expect(result, target).toEqual({
        ok: false,
        error: "emergency_not_configurable_in_flow",
        forked: false,
        message: "That flow has a Dial step with an emergency number (emergency_not_configurable_in_flow). Nothing was assigned.",
      });
      expect((await snapshotOf(adapter)).kits[0]).toMatchObject({ kitId: "kit_desk_handset", flowId: DESK });
    }
  });

  it("never changes a dial target or agent prompt across label and branch applies", async () => {
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    const fixture = allStepsFlow();
    const dialBefore = fixture.steps.find((step) => step.id === "dial_desk");
    const forbidden = await adapter.saveStepDraft(draft("dial_desk", { targetId: "target_other" } as unknown as StepDraftChanges));
    expect(forbidden).toMatchObject({ ok: false, error: "validation_failed", issues: [{ code: "forbidden_field", stepId: "dial_desk" }] });
    const sequence: StepDraft[][] = [
      [draft("dial_desk", { label: "Call the desk" })],
      [draft("play_notice", { label: "Welcome" }), draft("gather_digit", { label: "Press 1" })],
      [draft("branch_digit", { branch: { cases: [{ equals: "1", nextStepId: "dial_desk" }], defaultStepId: "agent_entry" } })],
      [draft("agent_entry", { label: "Helper" }), draft("dial_desk", { label: null })],
    ];
    for (const [index, batch] of sequence.entries()) {
      for (const item of batch) {
        const saved = await adapter.saveStepDraft({ ...item, baseRevision: index + 1 });
        expect(saved).toMatchObject({ ok: true, stored: true });
      }
      expect(await adapter.applyFlowDrafts({ flowId: ALL, baseRevision: index + 1 })).toMatchObject({ ok: true, revision: index + 2 });
      const flow = (await snapshotOf(adapter)).flows.find((item) => item.flowId === ALL);
      expect(flow?.steps.find((step) => step.id === "dial_desk")).toEqual(dialBefore);
      expect(flow?.steps.find((step) => step.id === "agent_entry")).toMatchObject({ promptId: "prompt_adult_desk", maxDurationMs: 300000 });
      expect(flow?.steps.map((step) => step.id)).toEqual(fixture.steps.map((step) => step.id));
    }
    const final = await snapshotOf(adapter);
    expect(final.stepAnnotations.find((item) => item.flowId === ALL)).toEqual({
      flowId: ALL,
      revision: 5,
      steps: { play_notice: { label: "Welcome" }, gather_digit: { label: "Press 1" }, agent_entry: { label: "Helper" } },
    });
    expect(final.prompts[0]?.text.length).toBeGreaterThan(0);
  });

  it("rejects dangling_next, self_reference, a Dial path change, and a spoken line at Save, keeping nothing", async () => {
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    const cases: [StepDraft, string][] = [
      [draft("branch_digit", { branch: { cases: [{ equals: "1", nextStepId: "dial_desk" }], defaultStepId: "nowhere" } }), "dangling_next"],
      [draft("branch_digit", { branch: { cases: [{ equals: "1", nextStepId: "dial_desk" }], defaultStepId: "branch_digit" } }), "self_reference"],
      [draft("branch_digit", { branch: { cases: [{ equals: "1", nextStepId: "hangup_done" }], defaultStepId: "hangup_done" } }), "branch_dial_read_only"],
      [draft("play_notice", { ttsText: "Welcome." }), "forbidden_field"],
      [draft("agent_entry", { ttsText: "Hi" }), "forbidden_field"],
    ];
    for (const [item, code] of cases) {
      expect(await adapter.saveStepDraft(item), code).toMatchObject({ ok: false, error: "validation_failed", issues: [{ code }] });
    }
    const after = await snapshotOf(adapter);
    expect(after.stepDrafts).toEqual([]);
    expect(after.flows.find((flow) => flow.flowId === ALL)).toEqual(allStepsFlow());
  });

  it("does not expose the old prompt save on either adapter", () => {
    expect("savePromptDraft" in new SamplePreviewAdapter()).toBe(false);
    expect("savePromptDraft" in new UnconfiguredAdapter()).toBe(false);
  });
});

async function copyDeskAndOpenPasteOntoHall(user: UserEvent, router: { navigate: (path: string) => Promise<void> | void }) {
  await user.click(await screen.findByRole("button", { name: "Copy flow from Desk Handset" }));
  await act(() => router.navigate("/phones/kit_hall_handset/settings"));
  await user.click(await screen.findByRole("button", { name: "Paste flow from Desk Handset onto Hall Handset" }));
  return screen.findByRole("dialog", { name: "Use the same shared flow?" });
}

/** The text a screen reader announces as the element's description: every `aria-describedby` target, in order. */
function describedText(element: HTMLElement): string {
  const ids = (element.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean);
  return ids.map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
}

/** A probe rendered inside the dashboard provider that lets a test trigger the same reload the pages use. */
function reloadProbe() {
  const handle: { current: (() => Promise<unknown>) | null } = { current: null };
  function Probe() {
    handle.current = useDashboard().reload;
    return null;
  }
  return {
    Probe,
    run: async () => {
      if (!handle.current) throw new Error("probe not mounted");
      await handle.current();
    },
  };
}

describe("P1/P2 dashboard UI", () => {
  it("shows Apply only on the flow page, behind a confirm that says next call only", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter();
    await adapter.saveStepDraft(draft("agent_entry", { label: "Front desk" }, DESK));
    renderAt(adapter, `/flows/${DESK}`);
    expect(await screen.findByText(/^Saving keeps a draft\. Apply publishes a new revision of this same flow to every phone/)).toHaveTextContent(
      "It affects the next call only. A call in progress keeps the revision it started with.",
    );
    expect(screen.getByText("Draft saved, not applied")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Apply 1 draft as revision 2" }));
    const dialog = await screen.findByRole("dialog", { name: "Apply as revision 2?" });
    expect(dialog).toHaveTextContent("It affects the next call only.");
    expect(dialog).toHaveTextContent("Phones that use it: Desk Handset.");
    expect(dialog).toHaveTextContent("No phone is in a call on this flow.");
    expect((await snapshotOf(adapter)).flows[0]?.revision).toBe(1);
    await user.click(within(dialog).getByRole("button", { name: "Apply as revision 2" }));
    const notice = await screen.findByText(/^Revision 2 is published for this flow\./);
    expect(notice).toHaveTextContent("It affects the next call only. A call in progress keeps the revision it started with. No phone was contacted.");
    await waitFor(() => expect(document.activeElement).toBe(notice));
    expect(screen.getByText("Front desk")).toHaveClass("step-label");
    expect(screen.queryByRole("button", { name: /^Apply/ })).not.toBeInTheDocument();
    expect((await snapshotOf(adapter)).flows[0]?.revision).toBe(2);
  });

  it("names a phone in a call in the confirm and shows its pinned revision on the kit card after Apply", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter({ initialMachine: inCallOn(1) });
    await adapter.saveStepDraft(draft("agent_entry", { label: "Front desk" }, DESK));
    const flowView = renderAt(adapter, `/flows/${DESK}`);
    await user.click(await screen.findByRole("button", { name: "Apply 1 draft as revision 2" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("In a call now, staying on the revision it started with: Desk Handset (revision 1).");
    await user.click(within(dialog).getByRole("button", { name: "Apply as revision 2" }));
    await screen.findByText(/^Revision 2 is published/);
    flowView.unmount();
    renderAt(adapter, "/phones/kit_desk_handset/settings");
    expect(await screen.findByText("In a call on revision 1. Revision 2 starts on the next call.")).toBeInTheDocument();
    expect(screen.getByText("On a call")).toBeInTheDocument();
    const desk = screen.getByRole("article", { name: "Desk Handset" });
    await userEvent.setup().click(within(desk).getByText("Technical details"));
    expect(within(desk).getByText("Revision 2")).toBeVisible();
  });

  it("refuses to show success when Apply conflicts at click time, fails, throws, or returns an ok it should not trust", async () => {
    const snapshot = await snapshotOf(new SamplePreviewAdapter());
    const withDraft = { ...snapshot, stepDrafts: [draft("agent_entry", { label: "Front desk" }, DESK)] };
    const refused = { ok: false as const, overwritten: false as const, merged: false as const };
    const outcomes: [string, () => Promise<ApplyDraftsResult>, string][] = [
      [
        "conflict",
        async () => ({ ...refused, error: "conflict", currentRevision: 2, message: "Revision 1 is no longer current. Nothing was applied." }),
        "Revision 1 is no longer current. Nothing was applied.",
      ],
      ["adapter_failed", async () => ({ ...refused, error: "adapter_failed", message: "The adapter failed. Nothing was applied." }), "The adapter failed. Nothing was applied."],
      [
        "throws",
        async () => {
          throw new Error("boom");
        },
        "Nothing was applied. The adapter failed before replying.",
      ],
      [
        "reachedKit true",
        async () =>
          ({ ok: true, flowId: DESK, revision: 2, affects: "next_call_only", reachedKit: true, message: "sent" }) as unknown as ApplyDraftsResult,
        "The adapter reported an unexpected apply result. It was not treated as published.",
      ],
      [
        "wrong flowId",
        async () => ({ ok: true, flowId: ALL, revision: 2, affects: "next_call_only", reachedKit: false, message: "ok" }),
        "The adapter reported an unexpected apply result. It was not treated as published.",
      ],
    ];
    for (const [name, applyFlowDrafts, text] of outcomes) {
      const user = userEvent.setup();
      const view = renderAt(snapshotPort(withDraft, { applyFlowDrafts }), `/flows/${DESK}`);
      await user.click(await screen.findByRole("button", { name: "Apply 1 draft as revision 2" }));
      await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Apply as revision 2" }));
      const errors = await screen.findByRole("alert");
      expect(errors, name).toHaveTextContent(text);
      expect(screen.queryByText(/is published for this flow/), name).not.toBeInTheDocument();
      expect(screen.queryByRole("dialog"), name).not.toBeInTheDocument();
      view.unmount();
    }
  });

  it("shows Apply's conflict when another editor published after the flow page loaded, then lists the draft as conflicted", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter();
    await adapter.saveStepDraft(draft("agent_entry", { label: "Mine" }, DESK));
    renderAt(adapter, `/flows/${DESK}`);
    await user.click(await screen.findByRole("button", { name: "Apply 1 draft as revision 2" }));
    adapter.publishExternalRevisionForTest(DESK);
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Apply as revision 2" }));
    expect(
      await screen.findByText("Revision 1 is no longer current. The flow is now revision 2. Nothing was applied, overwritten, or merged."),
    ).toBeInTheDocument();
    expect(await screen.findByText(/These drafts were made on an older revision\. The flow is now revision 2\./)).toBeInTheDocument();
    expect(screen.queryByText(/is published for this flow/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Apply/ })).not.toBeInTheDocument();
    const history = adapter.publishedRevisionsForTest(DESK);
    expect(history.map((item) => item.annotations.steps)).toEqual([{}, {}]);
  });

  it("shows a base-moved draft in a labelled region, keeps it out of Apply, discards it with a focused notice", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter();
    await adapter.saveStepDraft(draft("agent_entry", { label: "Mine" }, DESK));
    adapter.publishExternalRevisionForTest(DESK);
    const flowView = renderAt(adapter, `/flows/${DESK}`);
    const region = await screen.findByRole("region", { name: "Drafts from an older revision" });
    expect(region).not.toHaveAttribute("role", "alert");
    expect(within(region).getByRole("alert")).toHaveTextContent(/These drafts were made on an older revision\. The flow is now revision 2\./);
    expect(region).toHaveTextContent("Agent step 1, made on revision 1: Draft label: Mine");
    expect(within(region).getByRole("button", { name: "Discard draft for Agent step 1" }).closest("[role=alert]")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Apply/ })).not.toBeInTheDocument();
    expect(screen.queryByText("Draft saved, not applied")).not.toBeInTheDocument();
    flowView.unmount();
    renderAt(adapter, deskEditor);
    const editorRegion = await screen.findByRole("region", { name: "Draft from an older revision" });
    expect(within(editorRegion).getByRole("alert")).toHaveTextContent(
      "This draft was made on revision 1. The flow is now revision 2. It was not applied and not merged.",
    );
    expect(editorRegion).toHaveTextContent("Draft label: Mine");
    expect(within(editorRegion).getByRole("button", { name: "Discard draft" }).closest("[role=alert]")).toBeNull();
    expect(screen.getByLabelText("Step label")).toHaveValue("");
    await user.click(screen.getByRole("button", { name: "Discard draft" }));
    const notice = await screen.findByText("Draft discarded. Nothing was applied.");
    expect(notice).toHaveAttribute("role", "status");
    await waitFor(() => expect(document.activeElement).toBe(notice));
    expect(screen.queryByText(/This draft was made on revision 1/)).not.toBeInTheDocument();
    expect((await snapshotOf(adapter)).stepDrafts).toEqual([]);
    expect((await snapshotOf(adapter)).flows[0]?.revision).toBe(2);
  });

  it("says so when the base moves under an open form, names the form's base revision, and saving from it keeps nothing", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter();
    renderAt(adapter, deskEditor);
    const label = await screen.findByLabelText("Step label");
    await user.type(label, "Mine");
    adapter.publishExternalRevisionForTest(DESK);
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    expect(
      await screen.findByText(
        "This draft was made on revision 1. The flow is now revision 2. Nothing was saved. It was not applied and not merged.",
      ),
    ).toBeInTheDocument();
    const stale = await screen.findByRole("region", { name: "This form is out of date" });
    expect(within(stale).getByRole("alert")).toHaveTextContent(/This form started on revision 1\. The flow is now revision 2\./);
    expect(within(stale).getByRole("button", { name: "Start from revision 2" }).closest("[role=alert]")).toBeNull();
    expect(screen.getByText(/A draft saved here has base revision 1\./)).toHaveTextContent("Flow revision 2. A draft saved here has base revision 1.");
    expect(screen.getByLabelText("Step label")).toHaveValue("Mine");
    expect((await snapshotOf(adapter)).stepDrafts).toEqual([]);
    await user.click(screen.getByRole("button", { name: "Start from revision 2" }));
    expect(screen.getByLabelText("Step label")).toHaveValue("");
    expect(screen.queryByText(/This form started on revision 1/)).not.toBeInTheDocument();
    expect(screen.getByText(/A draft saved here has base revision 2\./)).toBeInTheDocument();
  });

  it("copies on one kit and pastes on another as an explicit, confirmed assignment that lists dial targets lost", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    const assign = vi.spyOn(adapter, "assignFlowToKit");
    const view = renderAt(adapter, "/phones/kit_desk_handset/settings");
    expect(screen.queryByRole("button", { name: /^Paste flow/ })).not.toBeInTheDocument();
    const copy = await screen.findByRole("button", { name: "Copy flow from Desk Handset" });
    const status = document.getElementById("copy-status-kit_desk_handset");
    expect(status).toHaveAttribute("role", "status");
    expect(status).toHaveTextContent("");
    await user.click(copy);
    expect(copy).not.toHaveAttribute("aria-pressed");
    expect(status).toHaveTextContent("Ready to paste. Pasting assigns this same shared flow to another phone; nothing is forked.");
    expect(document.body.textContent).not.toMatch(/Copied\.|Nothing is copied/);
    expect(screen.queryByRole("button", { name: /onto Desk Handset/ })).not.toBeInTheDocument();
    await act(() => view.router.navigate("/phones/kit_hall_handset/settings"));
    await user.click(await screen.findByRole("button", { name: "Paste flow from Desk Handset onto Hall Handset" }));
    const dialog = await screen.findByRole("dialog", { name: "Use the same shared flow?" });
    expect(dialog).toHaveTextContent(
      "Hall Handset will use the same shared flow as Desk Handset, revision 1. This is not a copy; applied edits reach both phones. Affects the next call only.",
    );
    expect(dialog).toHaveTextContent("This phone will be able to call: no dial targets.");
    expect(dialog).toHaveTextContent("Dial targets lost: target_front_desk");
    const assignButton = within(dialog).getByRole("button", { name: "Assign shared flow" });
    expect(assignButton).toBeDisabled();
    await user.click(assignButton);
    expect(assign).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("checkbox", { name: "I confirm this change to what Hall Handset can call." }));
    expect(assignButton).toBeEnabled();
    await user.click(assignButton);
    const note = await screen.findByText(
      "Hall Handset now uses the same shared flow as Desk Handset, revision 1. Nothing was copied or forked. It affects the next call only. No phone was contacted.",
    );
    await waitFor(() => expect(document.activeElement).toBe(note));
    expect(assign).toHaveBeenCalledTimes(1);
    expect(assign.mock.calls[0]?.[0]).toEqual({ kitId: "kit_hall_handset", flowId: DESK });
    expect(screen.getByRole("link", { name: "Flow" })).toHaveAttribute("href", "/phones/kit_hall_handset/flow");
    // Hall now uses the copied flow, so Paste is not offered there.
    expect(screen.queryByRole("button", { name: /^Paste flow/ })).not.toBeInTheDocument();
    expect(document.getElementById("copy-status-kit_hall_handset")).toHaveTextContent(
      "Already uses the flow copied from Desk Handset. There is nothing to paste here.",
    );
    // Clear empties the clipboard and keeps focus on Copy.
    await act(() => view.router.navigate("/phones/kit_desk_handset/settings"));
    await user.click(await screen.findByRole("button", { name: "Clear copied flow from Desk Handset" }));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Copy flow from Desk Handset" }));
    expect(document.getElementById("copy-status-kit_desk_handset")).toHaveTextContent("");
    expect(screen.queryByRole("button", { name: /^Clear copied flow/ })).not.toBeInTheDocument();
    const snapshot = await snapshotOf(adapter);
    expect(snapshot.flows.map((flow) => flow.flowId)).toEqual([DESK, ALL]);
  });

  it("lists dial targets gained when pasting a flow with a Dial step, and hides Paste on a phone already on the copied flow", async () => {
    const user = userEvent.setup();
    const snapshot = await sharedSnapshot();
    const assign = vi.fn(async (): Promise<AssignFlowResult> => ({ ok: false, error: "adapter_failed", forked: false, message: "x" }));
    const view = renderAt(snapshotPort(snapshot, { assignFlowToKit: assign }), "/phones/kit_hall_handset/settings");
    await user.click(await screen.findByRole("button", { name: "Copy flow from Hall Handset" }));
    await act(() => view.router.navigate("/phones/kit_desk_handset/settings"));
    await user.click(await screen.findByRole("button", { name: "Paste flow from Hall Handset onto Desk Handset" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("This phone will be able to call: target_front_desk.");
    expect(dialog).toHaveTextContent("Dial targets gained: target_front_desk");
    expect(dialog).not.toHaveTextContent("Dial targets lost");
    expect(within(dialog).getByRole("button", { name: "Assign shared flow" })).toBeDisabled();
    // REV-r2-B-5: the safety-critical list is announced with the dialog, not only shown.
    expect(describedText(dialog)).toContain("This phone will be able to call: target_front_desk.");
    expect(describedText(dialog)).toContain("Dial targets gained: target_front_desk");
    view.unmount();

    // A kit already on the copied flow is offered no Paste. The confirm's own same-flow state is covered separately.
    const same = structuredClone(snapshot);
    const hall = same.kits.find((kit) => kit.kitId === "kit_hall_handset");
    if (!hall) throw new Error("missing hall");
    Object.assign(hall, { flowId: DESK });
    const sameView = renderAt(snapshotPort(same, { assignFlowToKit: assign }), "/phones/kit_desk_handset/settings");
    await user.click(await screen.findByRole("button", { name: "Copy flow from Desk Handset" }));
    expect(screen.queryByRole("button", { name: /^Paste flow/ })).not.toBeInTheDocument();
    sameView.unmount();
    expect(assign).not.toHaveBeenCalled();
  });

  it("blocks pasting a flow with an emergency dial target in the UI and never calls the port", async () => {
    const user = userEvent.setup();
    const snapshot = await sharedSnapshot();
    const all = snapshot.flows.find((flow) => flow.flowId === ALL);
    if (!all) throw new Error("missing flow");
    const assign = vi.fn();
    for (const target of ["911", "000", "+112"]) {
      const poisoned = withFlow(snapshot, withStep(all, "dial_desk", (step) => ({ ...step, targetId: target }) as FlowStep));
      const view = renderAt(snapshotPort(poisoned, { assignFlowToKit: assign }), "/phones/kit_hall_handset/settings");
      await user.click(await screen.findByRole("button", { name: "Copy flow from Hall Handset" }));
      await act(() => view.router.navigate("/phones/kit_desk_handset/settings"));
      await user.click(await screen.findByRole("button", { name: "Paste flow from Hall Handset onto Desk Handset" }));
      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).getByRole("alert")).toHaveTextContent(
        "This flow has a Dial step with an emergency number, so it cannot be assigned (emergency_not_configurable_in_flow).",
      );
      expect(within(dialog).queryByRole("checkbox")).not.toBeInTheDocument();
      const assignButton = within(dialog).getByRole("button", { name: "Assign shared flow" });
      expect(assignButton).toBeDisabled();
      // REV-r2-A-3: no "will be able to call" or "gained" claim next to an alert that says it cannot be assigned.
      expect(dialog, target).not.toHaveTextContent("This phone will be able to call");
      expect(dialog, target).not.toHaveTextContent("Dial targets gained");
      expect(dialog, target).toHaveTextContent("Not assignable, so what this phone can call does not change.");
      expect(dialog, target).toHaveTextContent(`It would have added: ${target}`);
      // REV-r2-B-5: the dial-target block and the emergency alert are in the dialog's accessible description, and
      // Assign references the alert.
      const description = describedText(dialog);
      expect(description, target).toContain("Desk Handset will use the same shared flow as Hall Handset");
      expect(description, target).toContain("Not assignable, so what this phone can call does not change.");
      expect(description, target).toContain("emergency_not_configurable_in_flow");
      expect(assignButton.getAttribute("aria-describedby")?.split(" ")).toEqual(["paste-dial-targets", "paste-emergency"]);
      view.unmount();
    }
    expect(assign).not.toHaveBeenCalled();
  });

  it("keeps Assign disabled for an emergency flow even when no dial target changes and no tick is asked for (REV-r2-A-2 / B-2)", async () => {
    // The target kit's current flow already has the same flagged target, so nothing is gained or lost and the tick
    // box never appears. Only the emergency clause keeps Assign disabled; removing it makes this test fail.
    const user = userEvent.setup();
    const snapshot = await sharedSnapshot();
    const all = snapshot.flows.find((flow) => flow.flowId === ALL);
    if (!all) throw new Error("missing flow");
    for (const target of ["911", "emergency_desk"]) {
      const poisoned = withStep(all, "dial_desk", (step) => ({ ...step, targetId: target }) as FlowStep);
      const twin: FlowRevision = { ...structuredClone(poisoned), flowId: "flow_twin_desk", name: "Twin" };
      const state = withFlow(snapshot, poisoned);
      state.flows.push(twin);
      const desk = state.kits.find((kit) => kit.kitId === "kit_desk_handset");
      if (!desk) throw new Error("missing desk");
      Object.assign(desk, { flowId: twin.flowId, entryStepId: twin.entryStepId, entryType: "play" });
      const assign = vi.fn();
      const view = renderAt(snapshotPort(state, { assignFlowToKit: assign }), "/phones/kit_hall_handset/settings");
      await user.click(await screen.findByRole("button", { name: "Copy flow from Hall Handset" }));
      await act(() => view.router.navigate("/phones/kit_desk_handset/settings"));
      await user.click(await screen.findByRole("button", { name: "Paste flow from Hall Handset onto Desk Handset" }));
      const dialog = await screen.findByRole("dialog");
      expect(dialog, target).not.toHaveTextContent("It would have added");
      expect(dialog, target).not.toHaveTextContent("It would have removed");
      expect(within(dialog).queryByRole("checkbox"), target).not.toBeInTheDocument();
      const assignButton = within(dialog).getByRole("button", { name: "Assign shared flow" });
      expect(assignButton, target).toBeDisabled();
      await user.click(assignButton);
      expect(assign, target).not.toHaveBeenCalled();
      view.unmount();
    }
  });

  it("refuses to paste a flow that is not loaded, and claims nothing about its dial targets (REV-r2-A-4)", async () => {
    const user = userEvent.setup();
    const snapshot = await sharedSnapshot();
    const missing = structuredClone(snapshot);
    missing.flows = missing.flows.filter((flow) => flow.flowId !== ALL);
    const assign = vi.fn();
    const view = renderAt(snapshotPort(missing, { assignFlowToKit: assign }), "/phones/kit_hall_handset/settings");
    await user.click(await screen.findByRole("button", { name: "Copy flow from Hall Handset" }));
    await act(() => view.router.navigate("/phones/kit_desk_handset/settings"));
    await user.click(await screen.findByRole("button", { name: "Paste flow from Hall Handset onto Desk Handset" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("alert")).toHaveTextContent(
      "That flow is not loaded, so nothing can be assigned. The dashboard cannot say what it would let this phone call.",
    );
    expect(dialog).not.toHaveTextContent("no dial targets");
    expect(dialog).not.toHaveTextContent("Dial targets lost");
    expect(dialog).not.toHaveTextContent("No dial target changes");
    expect(within(dialog).queryByRole("checkbox")).not.toBeInTheDocument();
    const assignButton = within(dialog).getByRole("button", { name: "Assign shared flow" });
    expect(assignButton).toBeDisabled();
    expect(assignButton.getAttribute("aria-describedby")?.split(" ")).toEqual(["paste-dial-targets", "paste-missing"]);
    await user.click(assignButton);
    expect(assign).not.toHaveBeenCalled();
  });

  it("refuses to paste a flow with dangling_next or self_reference, like Apply does (INTERIM ruling on REV-r2-A-13)", async () => {
    const user = userEvent.setup();
    const snapshot = await sharedSnapshot();
    const all = snapshot.flows.find((flow) => flow.flowId === ALL);
    if (!all) throw new Error("missing flow");
    const dangling = withStep(all, "gather_digit", (step) => ({ ...step, nextStepId: "nowhere" }) as FlowStep);
    const selfRef = withStep(all, "play_notice", (step) => ({ ...step, nextStepId: "play_notice" }) as FlowStep);
    const cases: [string, FlowRevision, string][] = [
      ["dangling", dangling, "Gather step 2: A path goes to a step that is not in this flow (dangling_next)."],
      ["self", selfRef, "Play step 1: A step cannot go to itself (self_reference)."],
    ];
    const assign = vi.fn();
    for (const [name, flow, line] of cases) {
      const view = renderAt(snapshotPort(withFlow(snapshot, flow), { assignFlowToKit: assign }), "/phones/kit_hall_handset/settings");
      await user.click(await screen.findByRole("button", { name: "Copy flow from Hall Handset" }));
      await act(() => view.router.navigate("/phones/kit_desk_handset/settings"));
      await user.click(await screen.findByRole("button", { name: "Paste flow from Hall Handset onto Desk Handset" }));
      const dialog = await screen.findByRole("dialog");
      const alert = within(dialog).getByRole("alert");
      expect(alert, name).toHaveTextContent("This flow has a problem that Apply would also block, so it cannot be assigned:");
      expect(alert, name).toHaveTextContent(line);
      // It would gain target_front_desk, but a blocked paste asks for no tick and claims no new target.
      expect(within(dialog).queryByRole("checkbox"), name).not.toBeInTheDocument();
      expect(dialog, name).not.toHaveTextContent("This phone will be able to call");
      expect(dialog, name).toHaveTextContent("It would have added: target_front_desk");
      const assignButton = within(dialog).getByRole("button", { name: "Assign shared flow" });
      expect(assignButton, name).toBeDisabled();
      expect(assignButton.getAttribute("aria-describedby")?.split(" "), name).toEqual(["paste-dial-targets", "paste-structure"]);
      expect(describedText(dialog), name).toContain(line);
      await user.click(assignButton);
      view.unmount();
    }
    expect(assign).not.toHaveBeenCalled();
  });

  it("shows the same-flow confirm with Close and no Assign when the target moves onto the copied flow while it is open (REV-r2-A-6 / B-10)", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    const assign = vi.spyOn(adapter, "assignFlowToKit");
    const reload = reloadProbe();
    const view = renderAt(adapter, "/phones/kit_desk_handset/settings", 0, <reload.Probe />);
    const dialog = await copyDeskAndOpenPasteOntoHall(user, view.router);
    expect(within(dialog).getByRole("button", { name: "Assign shared flow" })).toBeInTheDocument();
    // Another editor assigns Hall to the copied flow; the open confirm is re-planned from the reloaded snapshot.
    await adapter.assignFlowToKit({ kitId: "kit_hall_handset", flowId: DESK });
    await act(() => reload.run());
    await waitFor(() =>
      expect(dialog).toHaveTextContent("Hall Handset already uses this shared flow, revision 1. Nothing would change."),
    );
    expect(within(dialog).queryByRole("button", { name: "Assign shared flow" })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("checkbox")).not.toBeInTheDocument();
    expect(dialog).not.toHaveTextContent("This phone will be able to call");
    expect(describedText(dialog)).toContain("Nothing would change.");
    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    // Only the direct call above reached the port; the UI never assigned.
    expect(assign).toHaveBeenCalledTimes(1);
  });

  it("never carries a dial-target tick over to a different change, or past an emergency flow, after a reload", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    const assign = vi.spyOn(adapter, "assignFlowToKit");
    const reload = reloadProbe();
    const view = renderAt(adapter, "/phones/kit_hall_handset/settings", 0, <reload.Probe />);
    await user.click(await screen.findByRole("button", { name: "Copy flow from Hall Handset" }));
    await act(() => view.router.navigate("/phones/kit_desk_handset/settings"));
    await user.click(await screen.findByRole("button", { name: "Paste flow from Hall Handset onto Desk Handset" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("checkbox"));
    expect(within(dialog).getByRole("button", { name: "Assign shared flow" })).toBeEnabled();
    const publish = (targetId: string) => {
      const latest = adapter.publishedRevisionsForTest(ALL).at(-1)?.flow;
      if (!latest) throw new Error("missing flow");
      adapter.publishFlowForTest({ ...withStep(latest, "dial_desk", (step) => ({ ...step, targetId }) as FlowStep), revision: latest.revision + 1 });
    };
    // A different target: the old tick does not count for the new change.
    publish("target_other");
    await act(() => reload.run());
    await waitFor(() => expect(dialog).toHaveTextContent("Dial targets gained: target_other"));
    expect(within(dialog).getByRole("checkbox")).not.toBeChecked();
    expect(within(dialog).getByRole("button", { name: "Assign shared flow" })).toBeDisabled();
    await user.click(within(dialog).getByRole("checkbox"));
    expect(within(dialog).getByRole("button", { name: "Assign shared flow" })).toBeEnabled();
    // Now an emergency target: blocked whatever was ticked.
    publish("911");
    await act(() => reload.run());
    await waitFor(() => expect(within(dialog).getByRole("alert")).toHaveTextContent("emergency_not_configurable_in_flow"));
    expect(within(dialog).queryByRole("checkbox")).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Assign shared flow" }));
    expect(assign).not.toHaveBeenCalled();
  });

  it("refuses to show a paste as assigned when the port fails, forks, names another flow, or throws", async () => {
    const snapshot = await sharedSnapshot();
    const outcomes: [string, () => Promise<AssignFlowResult>, string][] = [
      ["failure", async () => ({ ok: false, error: "adapter_failed", forked: false, message: "The adapter failed. Nothing was assigned." }), "The adapter failed. Nothing was assigned."],
      [
        "forked",
        async () => ({ ok: true, flowId: DESK, revision: 1, forked: true, unchanged: false, affects: "next_call_only", message: "ok" }) as unknown as AssignFlowResult,
        "The adapter reported an unexpected result. It was not treated as assigned.",
      ],
      [
        "other flow",
        async () => ({ ok: true, flowId: "flow_copy", revision: 1, forked: false, unchanged: false, affects: "next_call_only", message: "ok" }),
        "The adapter reported an unexpected result. It was not treated as assigned.",
      ],
      [
        "throws",
        async () => {
          throw new Error("boom");
        },
        "Nothing was assigned. The adapter failed before replying.",
      ],
    ];
    for (const [name, assignFlowToKit, text] of outcomes) {
      const user = userEvent.setup();
      const view = renderAt(snapshotPort(snapshot, { assignFlowToKit }), "/phones/kit_desk_handset/settings");
      const dialog = await copyDeskAndOpenPasteOntoHall(user, view.router);
      await user.click(within(dialog).getByRole("checkbox"));
      await user.click(within(dialog).getByRole("button", { name: "Assign shared flow" }));
      const alert = await screen.findByText(text);
      expect(alert, name).toHaveAttribute("role", "alert");
      await waitFor(() => expect(document.activeElement, name).toBe(alert));
      expect(screen.queryByText(/now uses the same shared flow/), name).not.toBeInTheDocument();
      view.unmount();
    }
  });

  it("shows no spoken-line field, Says line, or audio control in any editor or on the flow page", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    for (const stepId of ["play_notice", "gather_digit", "branch_digit", "dial_desk", "agent_entry", "hangup_done"]) {
      const view = renderAt(adapter, `/flows/${ALL}/steps/${stepId}`);
      expect(await screen.findByLabelText("Step label")).toBeInTheDocument();
      expect(screen.queryByLabelText(/spoken line/i), stepId).not.toBeInTheDocument();
      expect(document.getElementById("step-tts"), stepId).toBeNull();
      if (stepId === "agent_entry") {
        expect(document.querySelector("textarea")?.id, stepId).toBe("agent-prompt");
        expect(screen.getAllByRole("textbox").map((box) => box.id), stepId).toEqual(["step-label", "agent-prompt"]);
      } else {
        expect(document.querySelector("textarea"), stepId).toBeNull();
        expect(screen.getAllByRole("textbox").map((box) => box.id), stepId).toEqual(["step-label"]);
      }
      expect(document.body.textContent ?? "", stepId).not.toMatch(/spoken line|Says:|Typed text only/i);
      expect(document.querySelector("input[type=file], audio, video"), stepId).toBeNull();
      view.unmount();
    }
    const editor = renderAt(adapter, `/flows/${ALL}/steps/play_notice`);
    await user.type(await screen.findByLabelText("Step label"), "Welcome");
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    await screen.findByText(/^Draft saved\. Not applied\./);
    expect((await snapshotOf(adapter)).stepDrafts).toEqual([draft("play_notice", { label: "Welcome" })]);
    editor.unmount();
    renderAt(adapter, `/flows/${ALL}`);
    await user.click(await screen.findByRole("button", { name: "Apply 1 draft as revision 2" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Apply as revision 2" }));
    await screen.findByText(/^Revision 2 is published/);
    expect(screen.getByText("Welcome")).toHaveClass("step-label");
    expect(document.body.textContent ?? "").not.toMatch(/spoken line|Says:/i);
    expect(readFileSync(join(dashboardRoot, "src/styles.css"), "utf8")).not.toContain("tts-text");
  });

  it("makes a branch path to a Dial step read-only and offers only other non-Dial steps for the rest", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    renderAt(adapter, `/flows/${ALL}/steps/branch_digit`);
    const locked = await screen.findByText(/^If they press 1, go to Dial · dial_desk\./);
    expect(locked).toHaveTextContent("Read-only: a path to a Dial step cannot change in v1.");
    expect(screen.queryByLabelText("If they press 1, go to")).not.toBeInTheDocument();
    expect(screen.getAllByRole("combobox")).toHaveLength(1);
    const other = screen.getByLabelText("Other keys go to") as HTMLSelectElement;
    // REV-r2-B-1: the base default is a step, so "no next step" is not offered, and nothing says "Stop".
    expect([...other.options].map((option) => option.value)).toEqual(["play_notice", "gather_digit", "agent_entry", "hangup_done"]);
    expect(document.body.textContent ?? "").not.toMatch(/\bStop\b/);
    expect(other.getAttribute("aria-describedby")).toBe("branch-help");
    // REV-r2-B-9: the help is referenced from the select only, not also from the fieldset.
    expect(other.closest("fieldset")).not.toHaveAttribute("aria-describedby");
    await user.selectOptions(other, "agent_entry");
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    await screen.findByText(/^Draft saved\. Not applied\./);
    expect((await snapshotOf(adapter)).stepDrafts).toEqual([
      draft("branch_digit", { branch: { cases: [{ equals: "1", nextStepId: "dial_desk" }], defaultStepId: "agent_entry" } }),
    ]);
  });

  it("offers no Dial step and not the branch itself for an open path, and reports a stray self target on Save", async () => {
    const user = userEvent.setup();
    const snapshot = await sharedSnapshot();
    const all = snapshot.flows.find((flow) => flow.flowId === ALL);
    if (!all) throw new Error("missing flow");
    const open = withFlow(
      snapshot,
      withStep(all, "branch_digit", (step) => ({ ...step, cases: [{ equals: "1", nextStepId: "hangup_done" }], defaultStepId: "branch_digit" }) as FlowStep),
    );
    const save = vi.fn();
    renderAt(snapshotPort(open, { saveStepDraft: save }), `/flows/${ALL}/steps/branch_digit`);
    const press = (await screen.findByLabelText("If they press 1, go to")) as HTMLSelectElement;
    expect([...press.options].map((option) => option.value)).toEqual(["play_notice", "gather_digit", "agent_entry", "hangup_done"]);
    const other = screen.getByLabelText("Other keys go to") as HTMLSelectElement;
    expect(other.value).toBe("branch_digit");
    const stray = [...other.options].find((option) => option.value === "branch_digit");
    expect(stray?.disabled).toBe(true);
    expect(stray?.textContent).toBe("Branch · branch_digit, cannot be chosen in v1");
    await user.type(screen.getByLabelText("Step label"), "Menu");
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    expect(await screen.findByText("A step cannot go to itself (self_reference).")).toHaveAttribute("role", "alert");
    expect(save).not.toHaveBeenCalled();
    for (const select of [press, other]) {
      expect(select).toHaveAttribute("aria-invalid", "true");
      expect(select.getAttribute("aria-describedby")).toBe("branch-help step-errors");
    }
    // REV-r2-B-9: with errors shown, the fieldset still references neither branch-help nor step-errors.
    expect(press.closest("fieldset")).not.toHaveAttribute("aria-describedby");
    expect(screen.getByLabelText("Step label")).toHaveAttribute("aria-invalid", "false");
    await user.selectOptions(other, "hangup_done");
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("marks only the field that an issue belongs to as invalid", async () => {
    const user = userEvent.setup();
    const snapshot = await sharedSnapshot();
    const respond = async (codes: string[]) => ({
      ok: false as const,
      error: "validation_failed" as const,
      applied: false as const,
      message: "The draft was not saved.",
      issues: codes.map((code) => ({ code, stepId: "branch_digit", message: `Issue ${code}.` })) as never,
    });
    const first = renderAt(snapshotPort(snapshot, { saveStepDraft: () => respond(["forbidden_field"]) }), `/flows/${ALL}/steps/branch_digit`);
    await user.type(await screen.findByLabelText("Step label"), "Menu");
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    await screen.findByText("Issue forbidden_field.");
    expect(screen.getByLabelText("Other keys go to")).toHaveAttribute("aria-invalid", "false");
    expect(screen.getByLabelText("Step label")).toHaveAttribute("aria-invalid", "false");
    first.unmount();
    renderAt(snapshotPort(snapshot, { saveStepDraft: () => respond(["label_too_long", "dangling_next"]) }), `/flows/${ALL}/steps/branch_digit`);
    await user.type(await screen.findByLabelText("Step label"), "Menu");
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    await screen.findByText("Issue dangling_next.");
    expect(screen.getByLabelText("Other keys go to")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByLabelText("Step label")).toHaveAttribute("aria-invalid", "true");
  });

  it("disables Apply with the reason for dangling_next, a duplicate key, self_reference, a Dial path change, or an emergency dial", async () => {
    const snapshot = await sharedSnapshot();
    const apply = vi.fn();
    const all = snapshot.flows.find((flow) => flow.flowId === ALL);
    if (!all) throw new Error("missing flow");
    const label = draft("play_notice", { label: "Hi" });
    const cases: [string, DashboardSnapshot, string][] = [
      [
        "dangling",
        { ...snapshot, stepDrafts: [draft("branch_digit", { branch: { cases: [{ equals: "1", nextStepId: "dial_desk" }], defaultStepId: "nowhere" } })] },
        "Branch step 3: A path goes to a step that is not in this flow (dangling_next).",
      ],
      [
        "duplicate",
        {
          ...withFlow(snapshot, withStep(all, "branch_digit", (step) => ({ ...step, cases: [{ equals: "1", nextStepId: "dial_desk" }, { equals: "1", nextStepId: "agent_entry" }] }) as FlowStep)),
          stepDrafts: [label],
        },
        "Branch step 3: Two branch paths use the same key.",
      ],
      [
        "self",
        { ...snapshot, stepDrafts: [draft("branch_digit", { branch: { cases: [{ equals: "1", nextStepId: "dial_desk" }], defaultStepId: "branch_digit" } })] },
        "Branch step 3: A step cannot go to itself (self_reference).",
      ],
      [
        "dial path",
        { ...snapshot, stepDrafts: [draft("branch_digit", { branch: { cases: [{ equals: "1", nextStepId: "agent_entry" }], defaultStepId: "hangup_done" } })] },
        "Branch step 3: A branch path to or from a Dial step is read-only in v1 (branch_dial_read_only).",
      ],
      [
        "emergency",
        { ...withFlow(snapshot, withStep(all, "dial_desk", (step) => ({ ...step, targetId: "911" }) as FlowStep)), stepDrafts: [label] },
        "Dial step 4: A Dial step names an emergency number. Emergency calling is not configurable in a flow (emergency_not_configurable_in_flow).",
      ],
    ];
    // REV-r2-A-5 / B-4: a problem already in the revision is not worded as a draft to discard.
    const inRevision = new Set(["duplicate", "emergency"]);
    for (const [name, state, text] of cases) {
      const view = renderAt(snapshotPort(state, { applyFlowDrafts: apply }), `/flows/${ALL}`);
      const button = await screen.findByRole("button", { name: "Apply 1 draft as revision 2" });
      expect(button, name).toBeDisabled();
      expect(document.getElementById("apply-blockers"), name).toHaveTextContent(text);
      expect(button.getAttribute("aria-describedby")).toContain("apply-blockers");
      const draftPart = document.getElementById("apply-blockers-draft");
      const revisionPart = document.getElementById("apply-blockers-revision");
      if (inRevision.has(name)) {
        expect(draftPart, name).toBeNull();
        expect(revisionPart, name).toHaveTextContent(
          "Revision 1 itself cannot be applied from the dashboard. These problems are in the revision, not in a draft, and v1 cannot edit them:",
        );
        expect(revisionPart, name).toHaveTextContent(text);
        expect(document.getElementById("apply-blockers"), name).not.toHaveTextContent("Discard or fix");
      } else {
        expect(revisionPart, name).toBeNull();
        expect(draftPart, name).toHaveTextContent("Apply is blocked by a draft. Discard or fix the draft named below:");
        expect(draftPart, name).toHaveTextContent(text);
      }
      view.unmount();
    }
    expect(apply).not.toHaveBeenCalled();
  });

  it("discards a current-base draft from the flow page so one bad draft does not block Apply forever", async () => {
    const user = userEvent.setup();
    const snapshot = await sharedSnapshot();
    const bad = draft("branch_digit", { branch: { cases: [{ equals: "1", nextStepId: "dial_desk" }], defaultStepId: "nowhere" } });
    const discard = vi.fn(async () => ({ ok: true as const, removed: true, message: "Draft discarded. Nothing was applied." }));
    renderAt(snapshotPort({ ...snapshot, stepDrafts: [bad] }, { discardStepDraft: discard }), `/flows/${ALL}`);
    expect(await screen.findByRole("button", { name: "Apply 1 draft as revision 2" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Discard draft for Branch step 3" }));
    expect(discard).toHaveBeenCalledWith({ flowId: ALL, baseRevision: 1, stepId: "branch_digit" });
    const notice = await screen.findByText("Draft for Branch step 3 discarded. Nothing was applied.");
    await waitFor(() => expect(document.activeElement).toBe(notice));
  });

  it("shows a failed discard on the flow page and in the editor without claiming it was discarded", async () => {
    const user = userEvent.setup();
    const snapshot = await snapshotOf(new SamplePreviewAdapter());
    const failed = async () => ({ ok: false as const, error: "adapter_failed" as const, message: "The adapter failed. No draft was discarded." });
    const page = renderAt(
      snapshotPort({ ...snapshot, stepDrafts: [draft("agent_entry", { label: "Front desk" }, DESK)] }, { discardStepDraft: failed }),
      `/flows/${DESK}`,
    );
    await user.click(await screen.findByRole("button", { name: "Discard draft for Agent step 1" }));
    expect(await screen.findByText("The adapter failed. No draft was discarded.")).toBeInTheDocument();
    expect(screen.queryByText(/discarded\. Nothing was applied/)).not.toBeInTheDocument();
    page.unmount();
    const moved = structuredClone(snapshot);
    const flow = moved.flows[0];
    if (!flow) throw new Error("missing flow");
    flow.revision = 2;
    moved.stepAnnotations = [{ flowId: DESK, revision: 2, steps: {} }];
    moved.stepDrafts = [draft("agent_entry", { label: "Mine" }, DESK, 1)];
    const throwing = async () => {
      throw new Error("boom");
    };
    for (const discardStepDraft of [failed, throwing]) {
      const view = renderAt(snapshotPort(moved, { discardStepDraft }), deskEditor);
      await user.click(await screen.findByRole("button", { name: "Discard draft" }));
      const error = await screen.findByText(
        /^(The adapter failed\. No draft was discarded\.|The draft was not discarded\. The adapter failed before replying\.)$/,
      );
      expect(error).toHaveAttribute("role", "alert");
      expect(error.closest("#form-errors")).not.toBeNull();
      expect(screen.queryByText("Draft discarded. Nothing was applied.")).not.toBeInTheDocument();
      await expectReasonOnPage(/No draft was discarded|The adapter failed before replying/);
      view.unmount();
    }
  });

  it("trims before comparing and counting, so a saved label with a trailing space shows as saved", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter();
    renderAt(adapter, deskEditor);
    const label = await screen.findByLabelText("Step label");
    await user.type(label, "Front desk ");
    expect(screen.getByText("10 / 40")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    await screen.findByText(/^Draft saved\. Not applied\./);
    expect((await snapshotOf(adapter)).stepDrafts).toEqual([draft("agent_entry", { label: "Front desk" }, DESK)]);
    expect(await screen.findByText("Draft saved, not applied. It waits for Apply on the flow page.")).toBeInTheDocument();
    expect(screen.queryByText(/^Unsaved changes/)).not.toBeInTheDocument();
    fireEvent.change(label, { target: { value: `${"a".repeat(40)} ` } });
    expect(screen.getByText("40 / 40")).toBeInTheDocument();
    fireEvent.change(label, { target: { value: "😀😀" } });
    expect(screen.getByText("2 / 40")).toBeInTheDocument();
  });

  it("says the earlier draft was removed when a save matches the base", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter();
    await adapter.saveStepDraft(draft("agent_entry", { label: "Front desk" }, DESK));
    renderAt(adapter, deskEditor);
    const label = await screen.findByLabelText("Step label");
    expect(label).toHaveValue("Front desk");
    await user.clear(label);
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    expect(
      await screen.findByText("Nothing differs from revision 1, so no draft is kept. Your earlier draft was removed. Nothing was applied."),
    ).toBeInTheDocument();
    expect((await snapshotOf(adapter)).stepDrafts).toEqual([]);
  });

  it("resets the editor when the step changes on the same route", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    await adapter.saveStepDraft(draft("play_notice", { label: "Play label" }));
    const { router } = renderAt(adapter, `/flows/${ALL}/steps/play_notice`);
    expect(await screen.findByLabelText("Step label")).toHaveValue("Play label");
    await act(() => router.navigate(`/flows/${ALL}/steps/gather_digit`));
    expect(await screen.findByRole("heading", { name: "Gather step" })).toBeInTheDocument();
    expect(screen.getByLabelText("Step label")).toHaveValue("");
    await user.type(screen.getByLabelText("Step label"), "Gather label");
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    await screen.findByText(/^Draft saved\. Not applied\./);
    expect((await snapshotOf(adapter)).stepDrafts).toEqual([
      draft("play_notice", { label: "Play label" }),
      draft("gather_digit", { label: "Gather label" }),
    ]);
  });

  it("keeps governance citations out of the editor and copy-and-paste copy off pages without another phone", async () => {
    const one = renderAt(new SamplePreviewAdapter(), deskEditor);
    expect(await screen.findByRole("heading", { name: "Agent step" })).toBeInTheDocument();
    expect(document.body.textContent ?? "").not.toMatch(/decided by the PM|owner's delegation|Nov 9 2026|Nov 10 2026/);
    one.unmount();
    const flows = renderAt(new SamplePreviewAdapter(), "/flows");
    expect(await screen.findByRole("heading", { name: "Flows", level: 1 })).toBeInTheDocument();
    expect(screen.queryByText(/Phones that use a flow share it/)).not.toBeInTheDocument();
    flows.unmount();
    const unconfigured = renderAt(new UnconfiguredAdapter(), "/flows");
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.queryByText(/Phones that use a flow share it/)).not.toBeInTheDocument();
    unconfigured.unmount();
    renderAt(new SamplePreviewAdapter({ scenario: "shared" }), "/phones/kit_desk_handset/settings");
    expect((await screen.findAllByRole("button", { name: /Copy flow from / })).length).toBeGreaterThan(0);
  });

  it("describes an assigned flow that does not start on an agent by its kit count, with the separator escaped in source", async () => {
    renderAt(new SamplePreviewAdapter({ scenario: "shared" }), `/flows/${ALL}`);
    expect(await screen.findByText(/^Assigned to 1 phone\. It does not start on an agent\./)).toBeInTheDocument();
    expect(document.body.textContent ?? "").not.toContain("It is not the assigned agent-first flow");
    const source = readFileSync(join(dashboardRoot, "src/components/flow-page.tsx"), "utf8");
    expect(source).not.toContain(" ");
    expect(source).toContain('<span className="pill-sep">&nbsp;·&nbsp;</span>');
  });

  it("shows no editor, Apply, Copy, or Paste with the production adapter", async () => {
    for (const path of ["/", `/flows/${DESK}`, deskEditor]) {
      const view = renderAt(new UnconfiguredAdapter(), path);
      await waitFor(() => expect(document.body.textContent).toContain("no_http_routes_in_bootstrap"));
      expect(screen.queryByRole("button", { name: /Save draft|^Apply|Copy flow|Paste flow/ })).not.toBeInTheDocument();
      expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
      view.unmount();
    }
  });

  it("keeps chats hidden and writes nothing to storage or the console while saving and applying", async () => {
    const user = userEvent.setup();
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const consoles = (["log", "info", "warn", "error", "debug"] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation(() => undefined),
    );
    try {
      const adapter = new SamplePreviewAdapter({ scenario: "shared" });
      const chats = renderAt(adapter, "/chats");
      expect(await screen.findByRole("heading", { name: "Chats unavailable" })).toBeInTheDocument();
      expect(screen.queryByRole("link", { name: "Chats" })).not.toBeInTheDocument();
      chats.unmount();
      const editor = renderAt(adapter, `/flows/${ALL}/steps/play_notice`);
      await user.type(await screen.findByLabelText("Step label"), "Welcome");
      await user.click(screen.getByRole("button", { name: "Save draft" }));
      await screen.findByText(/^Draft saved\. Not applied\./);
      editor.unmount();
      renderAt(adapter, `/flows/${ALL}`);
      await user.click(await screen.findByRole("button", { name: "Apply 1 draft as revision 2" }));
      await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Apply as revision 2" }));
      await screen.findByText(/^Revision 2 is published/);
      expect(setItem).not.toHaveBeenCalled();
      for (const spy of consoles) expect(spy).not.toHaveBeenCalled();
    } finally {
      setItem.mockRestore();
      for (const spy of consoles) spy.mockRestore();
    }
  });
});

describe("review round 3 (854b17e findings)", () => {
  it("shows a null branch default as read-only 'no next step', with no select and no runtime claim (REV-r2-B-1 / A-14)", async () => {
    const snapshot = await sharedSnapshot();
    const all = snapshot.flows.find((flow) => flow.flowId === ALL);
    if (!all) throw new Error("missing flow");
    const open = withFlow(
      snapshot,
      withStep(all, "branch_digit", (step) => ({ ...step, cases: [{ equals: "1", nextStepId: "hangup_done" }], defaultStepId: null }) as FlowStep),
    );
    renderAt(snapshotPort(open), `/flows/${ALL}/steps/branch_digit`);
    expect(await screen.findByText("Other keys: no next step. Read-only: whether other keys have a next step cannot change in v1.")).toHaveClass(
      "readonly-path",
    );
    expect(screen.queryByLabelText("Other keys go to")).not.toBeInTheDocument();
    expect(screen.getAllByRole("combobox")).toHaveLength(1);
    expect(document.body.textContent ?? "").not.toMatch(/\bStop\b/);
    expect(screen.getByText(/^Only other steps already in this flow\./)).toHaveTextContent(
      "Keys, the number of paths, and whether other keys have a next step cannot change in v1.",
    );
  });

  it("shows a stray null default from another adapter as disabled, and Save reports case_set_changed", async () => {
    const user = userEvent.setup();
    const snapshot = await sharedSnapshot();
    const stray = draft("branch_digit", { branch: { cases: [{ equals: "1", nextStepId: "dial_desk" }], defaultStepId: null } });
    const save = vi.fn();
    renderAt(snapshotPort({ ...snapshot, stepDrafts: [stray] }, { saveStepDraft: save }), `/flows/${ALL}/steps/branch_digit`);
    const other = (await screen.findByLabelText("Other keys go to")) as HTMLSelectElement;
    expect(other.value).toBe("");
    const none = [...other.options].find((option) => option.value === "");
    expect(none?.disabled).toBe(true);
    expect(none?.textContent).toBe("No next step, cannot be chosen in v1");
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    expect(
      await screen.findByText(
        "Branch keys, the number of paths, and whether other keys have a next step cannot change in v1. Only where each path goes can change.",
      ),
    ).toHaveAttribute("role", "alert");
    expect(other).toHaveAttribute("aria-invalid", "true");
    expect(save).not.toHaveBeenCalled();
  });

  it("guards the capture script before loading anything, and names it partly ported (REV-r2-A-10)", () => {
    const source = readFileSync(join(dashboardRoot, "scripts/capture-screenshots.mjs"), "utf8");
    expect(source).not.toMatch(/^\s*import\s/m);
    const guard = source.indexOf("process.exit(2);");
    expect(guard).toBeGreaterThan(0);
    for (const loaded of ['await import("puppeteer-core")', 'await import("node:fs/promises")', 'await import("../src/port/editor-band.mjs")']) {
      expect(source.indexOf(loaded), loaded).toBeGreaterThan(guard);
    }
    expect(source).toContain("PARTLY PORTED");
    expect(source).not.toContain("NOT PORTED");
    expect(source).not.toContain("agent-editor-title");
  });

  it("keeps file-local constants and pure formatters out of component exports (REV-r2-A-11 / A-12)", async () => {
    const flowPage = readFileSync(join(dashboardRoot, "src/components/flow-page.tsx"), "utf8");
    expect(flowPage).not.toMatch(/export const NEXT_CALL_ONLY/);
    expect(flowPage).not.toContain('from "./agent-editor"');
    const editor = readFileSync(join(dashboardRoot, "src/components/agent-editor.tsx"), "utf8");
    expect(editor).not.toMatch(/export function draftSummary/);
    expect(editor).not.toContain("agent-editor-title");
    expect(readFileSync(join(dashboardRoot, "src/components/flow-stack.tsx"), "utf8")).toContain("annotations?: Record<string, StepAnnotation>");
    renderAt(new SamplePreviewAdapter(), `/flows/${DESK}`);
    expect(await screen.findByText(/^Saving keeps a draft\. Apply publishes/)).not.toHaveAttribute("tabindex");
    const view = renderAt(new SamplePreviewAdapter(), deskEditor);
    expect(await within(view.container).findByRole("heading", { name: "Agent step" })).toHaveAttribute("id", "step-editor-title");
  });
});
