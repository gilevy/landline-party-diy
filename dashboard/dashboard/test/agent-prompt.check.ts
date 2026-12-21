import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AGENT_PROMPT_LIMITS, agentPromptText } from "../../shared/contracts/agent-prompt";
import { agentPromptIssue, draftSummary, validateStepDraft } from "@/port/flow-draft";
import type { FlowRevision, StepDraft } from "@/port/types";

const here = dirname(fileURLToPath(import.meta.url));

const flow: FlowRevision = {
  schemaVersion: "v0",
  flowId: "flow_agent_first_desk",
  name: "Agent first desk",
  revision: 1,
  entryStepId: "agent_entry",
  steps: [
    { id: "agent_entry", type: "agent", promptId: "prompt_adult_desk", maxDurationMs: 300000, nextStepId: null },
    { id: "bye", type: "hangup", reason: "completed" },
  ],
};

function draft(stepId: string, changes: StepDraft["changes"]): StepDraft {
  return { flowId: flow.flowId, baseRevision: flow.revision, stepId, changes };
}

describe("agent prompt draft rules", () => {
  it("accepts trimmed plain text on an agent step and refuses it everywhere else", () => {
    expect(validateStepDraft(flow, draft("agent_entry", { promptText: "  Hello.\nStay brief.  " }))).toEqual({
      ok: true,
      changes: { promptText: "Hello.\nStay brief." },
    });
    expect(validateStepDraft(flow, draft("bye", { promptText: "Hello." }))).toMatchObject({
      ok: false,
      issues: [{ code: "prompt_not_agent", stepId: "bye" }],
    });
    expect(agentPromptIssue("agent_entry", "   ")).toMatchObject({ code: "prompt_empty" });
    expect(agentPromptIssue("agent_entry", "x".repeat(AGENT_PROMPT_LIMITS.maxChars + 1))).toMatchObject({
      code: "prompt_too_long",
      message: "Agent prompt is longer than 30,000 characters.",
    });
    expect(agentPromptIssue("agent_entry", "line\u0007")).toMatchObject({ code: "prompt_invalid" });
    expect(agentPromptIssue("agent_entry", "go\u202eback")).toMatchObject({ code: "prompt_invalid" });
    expect(agentPromptText("ok")).toBe("ok");
    expect(agentPromptText("a\tb")).toBe("a\tb");
    expect(agentPromptText("a\u200db")).toBe("a\u200db");
    expect(agentPromptText("a\u200eb")).toBe("a\u200eb");
    expect(agentPromptText("a\r\nb")).toBe("a\nb");
    expect(agentPromptText("🙂")).toBe("🙂");
    expect([..."🙂"].length).toBe(1);
    expect(agentPromptText("a\u200bb")).toBeUndefined();
    expect(agentPromptText("a\u{E0001}b")).toBeUndefined();
    expect(agentPromptText(`a${String.fromCharCode(0xd800)}b`)).toBeUndefined();
    expect(agentPromptText(12)).toBeUndefined();
    expect(validateStepDraft(flow, draft("agent_entry", { promptText: null }))).toEqual({ ok: true, changes: { promptText: null } });
  });

  it("names a prompt draft without quoting the text", () => {
    expect(draftSummary(draft("agent_entry", { promptText: "Secret desk wording" }))).toEqual(["Draft agent prompt: updated"]);
    expect(draftSummary(draft("agent_entry", { promptText: null }))).toEqual([
      "Draft agent prompt: cleared (uses the shared prompt, including later edits to it)",
    ]);
  });
});

describe("worker and dashboard agent-prompt contracts", () => {
  it("keeps the two copies identical", () => {
    const dashboardCopy = readFileSync(join(here, "../../shared/contracts/agent-prompt.ts"), "utf8");
    const workerCopy = readFileSync(join(here, "../../../worker/shared/contracts/agent-prompt.ts"), "utf8");
    expect(dashboardCopy).toBe(workerCopy);
    expect(dashboardCopy).toContain("maxChars: 30_000");
    expect(AGENT_PROMPT_LIMITS.storedMaxChars).toBeGreaterThanOrEqual(AGENT_PROMPT_LIMITS.maxChars);
    expect(dashboardCopy).not.toContain("console.log");
  });
});
