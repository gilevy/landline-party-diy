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

function agentFlow(language?: string): FlowRevision {
  return {
    schemaVersion: "v0",
    flowId: "flow_language",
    name: "Language desk",
    revision: 1,
    entryStepId: "agent",
    steps: [
      { id: "agent", type: "agent", promptId: "prompt_adult_desk", maxDurationMs: 300000, nextStepId: "bye", ...(language ? { language } : {}) } as FlowRevision["steps"][number],
      { id: "bye", type: "hangup", reason: "completed" },
    ],
  };
}

describe("agent step Language select", () => {
  it("shows English by default, then the listed languages, then Detect language", async () => {
    renderAt(new SamplePreviewAdapter(), editorPath);
    const select = (await screen.findByLabelText("Language")) as HTMLSelectElement;
    expect(select.value).toBe("en-US");
    const options = within(select).getAllByRole("option").map((item) => [(item as HTMLOptionElement).value, item.textContent]);
    expect(options[0]).toEqual(["en-US", "English"]);
    expect(options.at(-1)).toEqual(["auto", "Detect language"]);
    expect(options.map(([value]) => value)).toEqual(["en-US", "es-US", "fr-FR", "de-DE", "it-IT", "pt-BR", "he-IL", "hi-IN", "ja-JP", "zh-CN", "auto"]);
    expect(screen.getByText(/asks the caller to repeat rather than switching/)).toBeInTheDocument();
  });

  it("saves a chosen language as the step's draft, and only when it changed", async () => {
    const user = userEvent.setup();
    const save = vi.fn(
      async (_input: StepDraft): Promise<SaveStepDraftResult> => ({ ok: true, stored: true, removedEarlierDraft: false, persistence: "local_sample_only", applied: false, message: "kept" }),
    );
    renderAt(snapshotPort(await loadSample(), { saveStepDraft: save }), editorPath);
    await user.selectOptions(await screen.findByLabelText("Language"), "Detect language");
    expect(screen.getByText(/Unsaved changes/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0]?.[0]).toEqual({
      flowId: "flow_agent_first_desk",
      baseRevision: 1,
      stepId: "agent_entry",
      changes: { label: "", language: "auto" },
    });
  });

  it("keeps the saved language across a remount on the sample adapter", async () => {
    const user = userEvent.setup();
    const port = new SamplePreviewAdapter();
    const first = renderAt(port, editorPath);
    await user.selectOptions(await screen.findByLabelText("Language"), "Spanish");
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    expect(await screen.findByText(/Draft saved, not applied/)).toBeInTheDocument();
    const read = await port.read();
    if (!read.ok) throw new Error(read.message);
    expect(read.snapshot.stepDrafts).toEqual([
      { flowId: "flow_agent_first_desk", baseRevision: 1, stepId: "agent_entry", changes: { language: "es-US" } },
    ]);
    first.unmount();
    renderAt(port, editorPath);
    expect(((await screen.findByLabelText("Language")) as HTMLSelectElement).value).toBe("es-US");
  });
});

describe("language drafts in the port", () => {
  it("accepts a listed language or auto on an agent step only", () => {
    const flow = agentFlow();
    for (const language of ["fr-FR", "auto"] as const) {
      expect(validateStepDraft(flow, { flowId: flow.flowId, baseRevision: 1, stepId: "agent", changes: { language } })).toEqual({ ok: true, changes: { language } });
    }
    const bad = validateStepDraft(flow, { flowId: flow.flowId, baseRevision: 1, stepId: "agent", changes: { language: "en" as never } });
    expect(bad.ok ? [] : bad.issues.map((item) => item.code)).toEqual(["language_invalid"]);
    const wrongStep = validateStepDraft(flow, { flowId: flow.flowId, baseRevision: 1, stepId: "bye", changes: { language: "fr-FR" } });
    expect(wrongStep.ok ? [] : wrongStep.issues.map((item) => item.code)).toEqual(["language_not_agent"]);
  });

  it("drops a language equal to the applied one, counting a missing language as English", () => {
    expect(dropUnchanged(agentFlow(), {}, "agent", { language: "en-US" })).toEqual({});
    expect(dropUnchanged(agentFlow("fr-FR"), {}, "agent", { language: "fr-FR" })).toEqual({});
    expect(dropUnchanged(agentFlow("fr-FR"), {}, "agent", { language: "en-US" })).toEqual({ language: "en-US" });
  });

  it("puts the language on the next revision and on a fork, and names it in the summary", () => {
    const flow = agentFlow();
    const draft = { flowId: flow.flowId, baseRevision: 1, stepId: "agent", changes: { language: "auto" as const } };
    const built = buildNextRevision(flow, null, [draft]);
    expect(built.ok && built.flow.steps[0]).toMatchObject({ id: "agent", language: "auto" });
    expect(draftSummary(draft)).toContain("Draft language: Detect language");
    const fork = definitionForFork(flow, undefined, "Copy", { stepId: "agent", language: "de-DE" });
    expect(fork.steps[0]).toMatchObject({ language: "de-DE" });
    expect(flow.steps[0]).not.toHaveProperty("language");
    // English on a step with none adds no key, so an unchanged fork stays byte-identical.
    expect(definitionForFork(flow, undefined, "Copy", { stepId: "agent", language: "en-US" }).steps[0]).not.toHaveProperty("language");
  });

  it("passes the dashboard's own flow check with a language, so a draft can be applied and a fork made", () => {
    for (const language of ["auto", "es-US", "de-DE"]) {
      const result = validateFlow(agentFlow(language));
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.flow.steps[0]).toMatchObject({ language });
    }
    const built = buildNextRevision(agentFlow(), null, [{ flowId: "flow_language", baseRevision: 1, stepId: "agent", changes: { language: "auto" } }]);
    expect(built.ok && validateFlow(built.flow).ok).toBe(true);
    expect(validateFlow(definitionForFork(agentFlow(), undefined, "Copy", { stepId: "agent", language: "de-DE" })).ok).toBe(true);
    expect(validateFlow(agentFlow("en")).ok).toBe(false);
  });
});
