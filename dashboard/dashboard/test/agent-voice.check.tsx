import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { FlowRevision } from "../../shared/contracts/flow";
import { validateFlow } from "../../shared/schema/flow";
import { definitionForFork } from "@/port/flow-share";
import { buildNextRevision, draftSummary, dropUnchanged, validateStepDraft } from "@/port/flow-draft";
import type { SaveStepDraftResult, StepDraft } from "@/port/types";
import { SamplePreviewAdapter } from "../preview/sample-adapter";
import { renderAt } from "./render";
import { snapshotPort } from "./support";

const editorPath = "/phones/kit_desk_handset/flow/steps/agent_entry";

async function loadSample() {
  const result = await new SamplePreviewAdapter().read();
  if (!result.ok) throw new Error(result.message);
  return result.snapshot;
}

function agentFlow(voice?: string): FlowRevision {
  return {
    schemaVersion: "v0",
    flowId: "flow_voice",
    name: "Voice desk",
    revision: 1,
    entryStepId: "agent",
    steps: [
      { id: "agent", type: "agent", promptId: "prompt_adult_desk", maxDurationMs: 300000, nextStepId: "bye", ...(voice ? { voice } : {}) } as FlowRevision["steps"][number],
      { id: "bye", type: "hangup", reason: "completed" },
    ],
  };
}

describe("agent step Voice select", () => {
  it("shows Worker default, then the suggested voices, then the other 27", async () => {
    renderAt(new SamplePreviewAdapter(), editorPath);
    const select = (await screen.findByLabelText("Voice")) as HTMLSelectElement;
    expect(select.value).toBe("");
    expect(within(select).getAllByRole("option")).toHaveLength(31);
    const suggested = Array.from(select.querySelectorAll('optgroup[label="Try first"] option')).map((item) => item.textContent);
    expect(suggested).toEqual(["Gacrux (Mature)", "Kore (Firm)", "Sulafat (Warm)"]);
    expect(select.querySelectorAll('optgroup[label="Other voices"] option')).toHaveLength(27);
  });

  it("saves a chosen voice as the step's draft, and only when it changed", async () => {
    const user = userEvent.setup();
    const save = vi.fn(
      async (_input: StepDraft): Promise<SaveStepDraftResult> => ({ ok: true, stored: true, removedEarlierDraft: false, persistence: "local_sample_only", applied: false, message: "kept" }),
    );
    renderAt(snapshotPort(await loadSample(), { saveStepDraft: save }), editorPath);
    await user.selectOptions(await screen.findByLabelText("Voice"), "Gacrux");
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    expect(save.mock.calls[0]?.[0]).toEqual({
      flowId: "flow_agent_first_desk",
      baseRevision: 1,
      stepId: "agent_entry",
      changes: { label: "", voice: "Gacrux" },
    });
  });

  it("keeps the saved voice across a remount on the sample adapter", async () => {
    const user = userEvent.setup();
    const port = new SamplePreviewAdapter();
    const first = renderAt(port, editorPath);
    await user.selectOptions(await screen.findByLabelText("Voice"), "Kore");
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    expect(await screen.findByText(/Draft saved, not applied/)).toBeInTheDocument();
    const read = await port.read();
    if (!read.ok) throw new Error(read.message);
    expect(read.snapshot.stepDrafts).toEqual([{ flowId: "flow_agent_first_desk", baseRevision: 1, stepId: "agent_entry", changes: { voice: "Kore" } }]);
    first.unmount();
    renderAt(port, editorPath);
    expect(((await screen.findByLabelText("Voice")) as HTMLSelectElement).value).toBe("Kore");
  });
});

describe("voice drafts in the port", () => {
  it("accepts a listed voice or null on an agent step only", () => {
    const flow = agentFlow();
    for (const voice of ["Sulafat", null] as const) {
      expect(validateStepDraft(flow, { flowId: flow.flowId, baseRevision: 1, stepId: "agent", changes: { voice } })).toEqual({ ok: true, changes: { voice } });
    }
    const bad = validateStepDraft(flow, { flowId: flow.flowId, baseRevision: 1, stepId: "agent", changes: { voice: "Nova" as never } });
    expect(bad.ok ? [] : bad.issues.map((item) => item.code)).toEqual(["voice_invalid"]);
    const wrongStep = validateStepDraft(flow, { flowId: flow.flowId, baseRevision: 1, stepId: "bye", changes: { voice: "Kore" } });
    expect(wrongStep.ok ? [] : wrongStep.issues.map((item) => item.code)).toEqual(["voice_not_agent"]);
  });

  it("drops a voice equal to the applied one, counting a missing voice as null", () => {
    expect(dropUnchanged(agentFlow(), {}, "agent", { voice: null })).toEqual({});
    expect(dropUnchanged(agentFlow("Kore"), {}, "agent", { voice: "Kore" })).toEqual({});
    expect(dropUnchanged(agentFlow("Kore"), {}, "agent", { voice: null })).toEqual({ voice: null });
  });

  it("puts the voice on the next revision and on a fork, clears it with null, and names it in the summary", () => {
    const flow = agentFlow();
    const draft = { flowId: flow.flowId, baseRevision: 1, stepId: "agent", changes: { voice: "Gacrux" as const } };
    const built = buildNextRevision(flow, null, [draft]);
    expect(built.ok && built.flow.steps[0]).toMatchObject({ id: "agent", voice: "Gacrux" });
    expect(draftSummary(draft)).toContain("Draft voice: Gacrux");
    expect(draftSummary({ ...draft, changes: { voice: null } })).toContain("Draft voice: Default");
    const cleared = buildNextRevision(agentFlow("Kore"), null, [{ ...draft, changes: { voice: null } }]);
    expect(cleared.ok && cleared.flow.steps[0]).not.toHaveProperty("voice");
    expect(definitionForFork(flow, undefined, "Copy", { stepId: "agent", voice: "Kore" }).steps[0]).toMatchObject({ voice: "Kore" });
    expect(definitionForFork(agentFlow("Kore"), undefined, "Copy", { stepId: "agent", voice: null }).steps[0]).not.toHaveProperty("voice");
    expect(definitionForFork(flow, undefined, "Copy", { stepId: "agent", voice: null }).steps[0]).not.toHaveProperty("voice");
  });

  it("passes the dashboard's own flow check with a voice, and refuses one not on the list", () => {
    const result = validateFlow(agentFlow("Gacrux"));
    expect(result.ok && result.flow.steps[0]).toMatchObject({ voice: "Gacrux" });
    expect(validateFlow(agentFlow("gacrux")).ok).toBe(false);
    expect(validateFlow(agentFlow("Nova")).ok).toBe(false);
  });
});

describe("agent step AI agent select", () => {
  it("lists each agent, and swaps the Voice list to that agent's own voices", async () => {
    const user = userEvent.setup();
    const save = vi.fn(
      async (_input: StepDraft): Promise<SaveStepDraftResult> => ({ ok: true, stored: true, removedEarlierDraft: false, persistence: "local_sample_only", applied: false, message: "kept" }),
    );
    renderAt(snapshotPort(await loadSample(), { saveStepDraft: save }), editorPath);
    const agent = (await screen.findByLabelText("AI agent")) as HTMLSelectElement;
    expect(agent.value).toBe("gemini");
    expect(within(agent).getAllByRole("option").map((item) => item.getAttribute("value"))).toEqual(["gemini", "openai", "xai"]);

    await user.selectOptions(agent, "xai");
    const voice = screen.getByLabelText("Voice") as HTMLSelectElement;
    expect(voice.value).toBe("");
    const ids = within(voice).getAllByRole("option").map((item) => item.getAttribute("value"));
    expect(ids).toEqual(["", "eve", "ara", "leo", "rex", "sal"]);
    expect(ids).not.toContain("Kore");

    await user.selectOptions(agent, "openai");
    expect(within(screen.getByLabelText("Voice")).getAllByRole("option").map((item) => item.getAttribute("value"))).toContain("cedar");
    await user.selectOptions(screen.getByLabelText("Voice"), "cedar");
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    expect(save.mock.calls[0]?.[0].changes).toEqual({ label: "", provider: "openai", voice: "cedar" });
  });

  it("saves a change of agent alone", async () => {
    const user = userEvent.setup();
    const save = vi.fn(
      async (_input: StepDraft): Promise<SaveStepDraftResult> => ({ ok: true, stored: true, removedEarlierDraft: false, persistence: "local_sample_only", applied: false, message: "kept" }),
    );
    renderAt(snapshotPort(await loadSample(), { saveStepDraft: save }), editorPath);
    await user.selectOptions(await screen.findByLabelText("AI agent"), "xai");
    expect(screen.getByText(/Unsaved changes/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    expect(save.mock.calls[0]?.[0].changes).toMatchObject({ provider: "xai" });
  });

  it("refuses a voice from another agent, in drafts and in the flow check", () => {
    const flow = agentFlow();
    const mixed = validateStepDraft(flow, { flowId: flow.flowId, baseRevision: 1, stepId: "agent", changes: { provider: "xai", voice: "Kore" } });
    expect(mixed.ok ? [] : mixed.issues.map((item) => item.code)).toEqual(["voice_invalid"]);
    const fine = validateStepDraft(flow, { flowId: flow.flowId, baseRevision: 1, stepId: "agent", changes: { provider: "xai", voice: "rex" } });
    expect(fine.ok).toBe(true);
    const step = { ...agentFlow().steps[0], provider: "xai", voice: "rex" } as FlowRevision["steps"][number];
    expect(validateFlow({ ...agentFlow(), steps: [step, agentFlow().steps[1]!] }).ok).toBe(true);
    const wrong = { ...agentFlow().steps[0], provider: "xai", voice: "Kore" } as FlowRevision["steps"][number];
    expect(validateFlow({ ...agentFlow(), steps: [wrong, agentFlow().steps[1]!] }).ok).toBe(false);
  });
});

describe("Gemini as no provider", () => {
  it("stores Gemini as no provider, so an unchanged Gemini step shows no draft", () => {
    const flow = agentFlow();
    const checked = validateStepDraft(flow, { flowId: flow.flowId, baseRevision: 1, stepId: "agent", changes: { provider: "gemini" } });
    expect(checked).toEqual({ ok: true, changes: { provider: null } });
    expect(dropUnchanged(flow, {}, "agent", { provider: null })).toEqual({});
    const built = buildNextRevision(flow, null, [{ flowId: flow.flowId, baseRevision: 1, stepId: "agent", changes: { provider: "gemini" } }]);
    expect(built.ok && built.flow.steps[0]).not.toHaveProperty("provider");
  });

  it("drops a voice from another agent on a fork that changes only the agent", () => {
    const fork = definitionForFork(agentFlow("Kore"), undefined, "Copy", { stepId: "agent", provider: "xai" });
    expect(fork.steps[0]).toMatchObject({ provider: "xai" });
    expect(fork.steps[0]).not.toHaveProperty("voice");
    expect(validateFlow(fork).ok).toBe(true);
  });
});

it("selects a named action, saves only its reference, and drops it from a fork", async () => {
  const user = userEvent.setup();
  const id = "a".repeat(32);
  const action = "b".repeat(32);
  const save = vi.fn(async (): Promise<SaveStepDraftResult> => ({ok:true, stored:true, removedEarlierDraft:false, persistence:"local_sample_only", applied:false, message:"Saved"}));
  const companions = {
    list: async () => ({ pinConfigured:true, devices:[{id, online:true, name:"Desk", inventory:{servers:1,failed:0,tools:2,actions:[{id:action,label:"Read temperature"}]}}] }),
    pair:vi.fn(),revoke:vi.fn(),cancel:vi.fn(),setPin:vi.fn(),setActionPin:vi.fn(),
  };
  renderAt({...snapshotPort(await loadSample(), {saveStepDraft:save}), companions},editorPath);
  await user.click(await screen.findByRole("button", {name:/Computer actions/}));
  await user.click(await screen.findByRole("checkbox", {name:/Read temperature/}));
  await user.click(screen.getByRole("button", {name:"Save draft"}));
  const ref = id + "." + action;
  expect(save).toHaveBeenCalledWith(expect.objectContaining({changes:{label:"",companionActions:[ref]}}));
  const flow = agentFlow();
  const step = flow.steps[0]!;
  if (step.type !== "agent") throw Error();
  step.companionActions = [ref];
  expect(validateFlow(flow).ok).toBe(true);
  expect(definitionForFork(flow, undefined, "Copy").steps[0]).not.toHaveProperty("companionActions");
  step.companionActions = [ref,ref];
  expect(validateFlow(flow).ok).toBe(false);
});
