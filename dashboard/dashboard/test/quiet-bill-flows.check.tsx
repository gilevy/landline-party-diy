import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { AGENT_PROMPT_LIMITS } from "../../shared/contracts/agent-prompt";
import { snapshotFlow } from "../../../worker/shared/contracts/flow";
import agentFirstFixture from "../../../worker/fixtures/adult/agent-first-flow.json";
import { startsOnEntryAgent } from "@/components/flow-stack";
import type { FlowRevision } from "@/port/types";
import { SamplePreviewAdapter } from "../preview/sample-adapter";
import { renderAt } from "./render";
import { snapshotPort } from "./support";

describe("Quiet Bill flows", () => {
  it("previews a flow in the browser and keeps Add step disabled", async () => {
    const user = userEvent.setup();
    renderAt(new SamplePreviewAdapter(), "/phones/kit_desk_handset/flow");
    await user.click(await screen.findByRole("link", { name: "Preview Agent first desk in the browser" }));
    expect(await screen.findByText("Browser-only walk-through. Nothing rings. Nothing is sent.")).toBeInTheDocument();
    expect(screen.getByText(/starts with the agent/)).toBeInTheDocument();
    const next = screen.getByRole("button", { name: "Next" });
    expect(next).toHaveAttribute("aria-disabled", "true");
    await user.click(next);
    expect(screen.getByText(/Step 1 of 1/)).toBeInTheDocument();
    const live = screen.getByRole("article");
    expect(live).toHaveAttribute("aria-live", "polite");
    expect(within(live).getByText(/End of the walk-through/)).toBeInTheDocument();
    expect(within(live).getByText(/Nothing was rung and nothing was saved/)).toBeInTheDocument();

    await user.click(screen.getByRole("link", { name: "Back to flow" }));
    expect(await screen.findByRole("heading", { name: "Agent first desk" })).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Steps that can be added" })).not.toBeInTheDocument();
    const add = screen.getByRole("button", { name: "Add step" });
    expect(add).toBeDisabled();
    const note = document.getElementById("add-step-note");
    expect(note).not.toBeNull();
    expect(add.getAttribute("aria-describedby")?.split(/\s+/)).toContain(note?.id);
    expect(add).toHaveAccessibleDescription(expect.not.stringMatching(/REC|ASK|DIAL/));
    expect(screen.getByText(/This control does not change the flow/)).toBeInTheDocument();
  });

  it("walks a later entry step before the steps that follow it", async () => {
    const user = userEvent.setup();
    const read = await new SamplePreviewAdapter().read();
    if (!read.ok) throw new Error(read.message);
    const flow: FlowRevision = {
      ...read.snapshot.flows[0]!,
      flowId: "flow_schema_all_steps",
      name: "All steps",
      entryStepId: "say_hi",
      steps: [
        { id: "bye", type: "hangup", reason: "completed" },
        { id: "agent_later", type: "agent", promptId: "prompt_adult_desk", maxDurationMs: 300000, nextStepId: null },
        { id: "say_hi", type: "play", assetId: "asset_notice", nextStepId: "agent_later" },
      ],
    };
    const phone = { ...read.snapshot.kits[0]!, flowId: flow.flowId };
    renderAt(snapshotPort({ ...read.snapshot, kits: [phone], flows: [flow] }), `/phones/${phone.kitId}/flow/preview`);
    expect(await screen.findByRole("heading", { name: "Preview: All steps" })).toBeInTheDocument();
    expect(within(screen.getByRole("article")).getByText("Play")).toBeInTheDocument();
    expect(screen.getByText(/Step 1 of 3/)).toBeInTheDocument();
    expect(screen.getByText(/where a call would enter/)).toBeInTheDocument();
    expect(screen.getByText(/does not start with an agent/)).toBeInTheDocument();
    const back = screen.getByRole("button", { name: "Back" });
    expect(back).toHaveAttribute("aria-disabled", "true");
    await user.click(back);
    expect(screen.getByText(/Step 1 of 3/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(within(screen.getByRole("article")).getByText("Agent")).toBeInTheDocument();
    expect(screen.getByText(/Step 2 of 3/)).toBeInTheDocument();
    expect(screen.queryByText(/End of the walk-through/)).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Next" }));
    expect(within(screen.getByRole("article")).getByText("Hang up")).toBeInTheDocument();
    expect(within(screen.getByRole("article")).getByText(/End of the walk-through/)).toBeInTheDocument();
    const done = screen.getByRole("button", { name: "Next" });
    expect(done).toHaveAttribute("aria-disabled", "true");
    await user.click(done);
    expect(screen.getByText(/Step 3 of 3/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(within(screen.getByRole("article")).getByText("Agent")).toBeInTheDocument();
  });

  it("calls an entry agent first when the Worker fixture stores that agent later", async () => {
    const read = await new SamplePreviewAdapter().read();
    if (!read.ok) throw new Error(read.message);
    const stored = agentFirstFixture.steps;
    const flow = {
      schemaVersion: "v0" as const,
      flowId: agentFirstFixture.flowId,
      name: "Agent later",
      revision: agentFirstFixture.revision,
      entryStepId: agentFirstFixture.entryStepId,
      steps: [{ id: "say_hi", type: "play" as const, assetId: "asset_notice", nextStepId: "agent_entry" }, ...stored],
    };
    const workerFlow = flow as Parameters<typeof snapshotFlow>[0];
    expect(flow.steps[0]?.type).toBe("play");
    expect(snapshotFlow(workerFlow)?.entryType).toBe("agent");
    expect(startsOnEntryAgent(flow)).toBe(snapshotFlow(workerFlow)?.entryType === "agent");
    const phone = { ...read.snapshot.kits[0]!, flowId: flow.flowId };
    renderAt(snapshotPort({ ...read.snapshot, kits: [phone], flows: [flow as FlowRevision] }), `/phones/${phone.kitId}/flow/preview`);
    expect(await screen.findByText("This flow starts with the agent, which is the only shape a call runs today.")).toBeInTheDocument();
    const cardPhone = { ...read.snapshot.kits[0]!, flowId: flow.flowId, entryType: "agent" as const, menuOrGreetingBeforeAgent: false };
    const card = renderAt(snapshotPort({ ...read.snapshot, kits: [cardPhone], flows: [flow as FlowRevision] }), `/phones/${cardPhone.kitId}/settings`);
    expect(await within(card.container as HTMLElement).findByText(/no greeting or menu before it/)).toBeInTheDocument();
    expect(screen.queryByText(/does not start with an agent/)).not.toBeInTheDocument();
    const adapter = new SamplePreviewAdapter();
    const first = await adapter.read();
    if (!first.ok) throw new Error(first.message);
    const base = first.snapshot.flows[0]!;
    adapter.publishFlowForTest({
      ...base,
      revision: base.revision + 1,
      steps: [{ id: "say_hi", type: "play", assetId: "asset_notice", nextStepId: base.entryStepId }, ...base.steps],
    });
    const again = await adapter.read();
    if (!again.ok) throw new Error(again.message);
    expect(again.snapshot.kits[0]).toMatchObject({ entryType: "agent", menuOrGreetingBeforeAgent: false });
  });

  it("names the declared voice model on the phone card", async () => {
    const read = await new SamplePreviewAdapter().read();
    if (!read.ok) throw new Error(read.message);
    const kit = { ...read.snapshot.kits[0]!, ai: { optedIn: false, configured: true } };
    renderAt({
      ...snapshotPort({ ...read.snapshot, kits: [kit] }),
      setAiOptIn: async () => ({ ok: true as const, optedIn: true, message: "Saved." }),
    }, `/phones/${kit.kitId}/settings`);
    const line = await screen.findByText((_content, element) => element?.classList.contains("qb-fixed-model") === true);
    expect(line.textContent?.replace(/\s+/g, " ").trim()).toBe("Voice model: gemini-live · gemini-3.8-live");
  });

  it("names the declared voice model and keeps the prompt counter", async () => {
    renderAt(new SamplePreviewAdapter(), "/flows/flow_agent_first_desk/steps/agent_entry");
    expect(await screen.findByText("Voice model: gemini-live · gemini-3.8-live")).toBeInTheDocument();
    // No model picker: an agent step's selects are its Language, AI agent and Voice.
    expect(screen.getAllByRole("combobox").map((item) => item.id)).toEqual(["agent-language", "agent-provider", "agent-voice"]);
    expect(document.getElementById("model-note")?.textContent).toContain("gemini-3.8-live");
    const count = document.getElementById("prompt-count");
    const field = document.getElementById("agent-prompt");
    expect(count?.textContent).toMatch(new RegExp(`/ ${AGENT_PROMPT_LIMITS.maxChars.toLocaleString("en-US")} characters`));
    expect(field).toBeInstanceOf(HTMLElement);
    expect(count).toBeInstanceOf(HTMLElement);
    if (!field || !count) return;
    expect(field.compareDocumentPosition(count) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
