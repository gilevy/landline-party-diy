import { describe, expect, it, vi } from "vitest";
import { fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SamplePreviewAdapter } from "../preview/sample-adapter";
import {
  NOT_SHARED_MESSAGE,
  PHONE_GONE,
  PHONE_ON_ANOTHER,
  SHARE_SET_CHANGED,
  UNREADABLE_DRAFT,
} from "../src/port/flow-share";
import { COPY_REFUSED } from "../src/port/refusal-recovery";
import { expectDialogGone, expectReasonOnPage, expectRefusalThenClose } from "./refusal-close";
import { renderAt } from "./render";

const DESK = "kit_desk_handset";
const HALL = "kit_hall_handset";
const FLOW = "flow_agent_first_desk";
const SIGNED_OUT = "The operator session ended. Sign in again. Nothing was changed.";
const STEP_GONE = "That step is not in this flow. No draft was kept.";

async function shared() {
  const adapter = new SamplePreviewAdapter({ scenario: "shared" });
  expect((await adapter.assignFlowToKit({ kitId: HALL, flowId: FLOW })).ok).toBe(true);
  return adapter;
}

async function tryAgain(user: ReturnType<typeof userEvent.setup>, again: (adapter: SamplePreviewAdapter) => Promise<unknown>) {
  const adapter = await shared();
  expect((await adapter.saveStepDraft({ flowId: FLOW, baseRevision: 1, stepId: "agent_entry", changes: { label: "Desk" } })).ok).toBe(true);
  let first = true;
  const fork = vi.spyOn(adapter, "forkFlow").mockImplementation(async () => {
    if (first) {
      first = false;
      return { ok: false, error: "fork_conflict", message: "stale", currentFlowId: FLOW, currentRevision: 1, currentDraftRevision: 2 };
    }
    return again(adapter) as never;
  });
  renderAt(adapter, `/phones/${DESK}/flow`);
  await user.click(await screen.findByRole("button", { name: /Apply 1 draft/ }));
  await user.click(within(await screen.findByRole("dialog", { name: "Who gets these changes?" })).getByRole("button", { name: "Just Desk Handset" }));
  const retry = await screen.findByRole("button", { name: "Try again" });
  return { click: () => user.click(retry), fork, adapter };
}

describe("recheck 7", () => {
  it("does not send the same fork again after not_shared", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    const fork = vi.spyOn(adapter, "forkFlow").mockResolvedValue({ ok: false, error: "not_shared", message: NOT_SHARED_MESSAGE });
    renderAt(adapter, `/phones/${DESK}/flow/steps/agent_entry`);
    await user.click(await screen.findByRole("button", { name: "Apply" }));
    const dialog = await screen.findByRole("dialog", { name: "Who gets these changes?" });
    await user.click(within(dialog).getByRole("button", { name: "Just Desk Handset" }));
    const just = within(dialog).getByRole("button", { name: "Just Desk Handset" });
    expect(just).toBeDisabled();
    expect(dialog).not.toHaveTextContent("Apply it to this phone");
    expect(dialog).toHaveTextContent(COPY_REFUSED);
    fireEvent.click(just);
    expect(fork).toHaveBeenCalledTimes(1);
  });

  it("enables Just again after the prompt changes", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    const fork = vi.spyOn(adapter, "forkFlow").mockResolvedValue({ ok: false, error: "not_shared", message: NOT_SHARED_MESSAGE });
    renderAt(adapter, `/phones/${DESK}/flow/steps/agent_entry`);
    const prompt = await screen.findByLabelText("Agent prompt");
    await user.click(screen.getByRole("button", { name: "Apply" }));
    const dialog = await screen.findByRole("dialog", { name: "Who gets these changes?" });
    await user.click(within(dialog).getByRole("button", { name: "Just Desk Handset" }));
    expect(within(dialog).getByRole("button", { name: "Just Desk Handset" })).toBeDisabled();
    fireEvent.change(prompt, { target: { value: "A different prompt for this phone." } });
    const again = within(dialog).getByRole("button", { name: "Just Desk Handset" });
    expect(again).toBeEnabled();
    await user.click(again);
    expect(fork).toHaveBeenCalledTimes(2);
  });

  it("keeps Just blocked when the fork inputs are unchanged", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    const fork = vi.spyOn(adapter, "forkFlow").mockResolvedValue({ ok: false, error: "not_shared", message: NOT_SHARED_MESSAGE });
    renderAt(adapter, `/phones/${DESK}/flow/steps/agent_entry`);
    await user.click(await screen.findByRole("button", { name: "Apply" }));
    const dialog = await screen.findByRole("dialog", { name: "Who gets these changes?" });
    await user.click(within(dialog).getByRole("button", { name: "Just Desk Handset" }));
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await user.click(screen.getByRole("button", { name: "Apply" }));
    const again = await screen.findByRole("dialog", { name: "Who gets these changes?" });
    const just = within(again).getByRole("button", { name: "Just Desk Handset" });
    expect(just).toBeDisabled();
    fireEvent.click(just);
    expect(fork).toHaveBeenCalledTimes(1);
  });

  it("asks again when Try again finds the share set changed", async () => {
    const user = userEvent.setup();
    const { click, fork, adapter } = await tryAgain(user, async () => ({ ok: true }));
    const created = await adapter.createKit({ displayName: "Porch phone", groupId: "group_front_room", flowId: FLOW, adultsOnly: false });
    if (!created.ok) throw new Error(created.message);
    expect((await adapter.assignFlowToKit({ kitId: created.kit.kitId, flowId: FLOW })).ok).toBe(true);
    await click();
    const dialog = await screen.findByRole("dialog", { name: "Who gets these changes?" });
    expect(dialog).toHaveTextContent("Porch phone");
    expect(fork).toHaveBeenCalledTimes(1);
    await expectRefusalThenClose(dialog, SHARE_SET_CHANGED, "Cancel");
  });

  it("reloads onto the other flow when Try again conflicts", async () => {
    const user = userEvent.setup();
    const { click } = await tryAgain(user, async (adapter) => {
      expect((await adapter.assignFlowToKit({ kitId: DESK, flowId: "flow_schema_all_steps" })).ok).toBe(true);
      return {
        ok: false as const,
        error: "fork_conflict" as const,
        message: "moved",
        currentFlowId: "flow_schema_all_steps",
        currentRevision: 1,
        currentDraftRevision: null,
      };
    });
    await click();
    expect(await screen.findByRole("heading", { level: 1, name: "Desk Handset" })).toBeInTheDocument();
    await expectDialogGone(undefined, PHONE_ON_ANOTHER);
  });

  it("drops the phone when Try again is told it is missing", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    expect((await adapter.saveStepDraft({ flowId: FLOW, baseRevision: 1, stepId: "agent_entry", changes: { label: "Desk" } })).ok).toBe(true);
    let gone = false;
    const real = adapter.read.bind(adapter);
    vi.spyOn(adapter, "read").mockImplementation(async (options) => {
      const result = await real(options);
      if (!gone || !result.ok) return result;
      return { ok: true, snapshot: { ...result.snapshot, kits: result.snapshot.kits.filter((kit) => kit.kitId !== DESK) } };
    });
    let first = true;
    vi.spyOn(adapter, "forkFlow").mockImplementation(async () => {
      if (first) {
        first = false;
        return { ok: false, error: "fork_conflict", message: "stale", currentFlowId: FLOW, currentRevision: 1, currentDraftRevision: 2 };
      }
      gone = true;
      return { ok: false, error: "not_found", message: PHONE_GONE };
    });
    renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: /Apply 1 draft/ }));
    await user.click(within(await screen.findByRole("dialog", { name: "Who gets these changes?" })).getByRole("button", { name: "Just Desk Handset" }));
    await user.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("heading", { name: "Phone not in this household" })).toBeInTheDocument();
    await expectDialogGone();
  });

  it("refuses an unreadable draft when Try again runs and does not fork", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    expect((await adapter.saveStepDraft({ flowId: FLOW, baseRevision: 1, stepId: "agent_entry", changes: { label: "Desk" } })).ok).toBe(true);
    let afterFork = false;
    const real = adapter.read.bind(adapter);
    vi.spyOn(adapter, "read").mockImplementation(async (options) => {
      const result = await real(options);
      if (!afterFork || !result.ok) return result;
      return { ok: true, snapshot: { ...result.snapshot, unreadableDraftFlowIds: [FLOW] } };
    });
    const fork = vi.spyOn(adapter, "forkFlow").mockImplementation(async () => {
      afterFork = true;
      return { ok: false, error: "fork_conflict", message: "stale", currentFlowId: FLOW, currentRevision: 1, currentDraftRevision: 2 };
    });
    renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: /Apply 1 draft/ }));
    await user.click(within(await screen.findByRole("dialog", { name: "Who gets these changes?" })).getByRole("button", { name: "Just Desk Handset" }));
    await user.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText(UNREADABLE_DRAFT)).toBeInTheDocument();
    expect(fork).toHaveBeenCalledTimes(1);
    await expectDialogGone(undefined, UNREADABLE_DRAFT);
  });

  it("shows a missing step inside All phones", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    vi.spyOn(adapter, "saveAgentPrompt").mockResolvedValue({ ok: false, error: "not_found", applied: false, message: STEP_GONE });
    renderAt(adapter, `/phones/${DESK}/flow/steps/agent_entry`);
    const prompt = await screen.findByLabelText("Agent prompt");
    await user.clear(prompt);
    await user.type(prompt, "A short prompt.");
    await user.click(screen.getByRole("button", { name: "Apply" }));
    const dialog = await screen.findByRole("dialog", { name: "Who gets these changes?" });
    await user.click(within(dialog).getByRole("button", { name: "Desk Handset and Hall Handset" }));
    await expectRefusalThenClose(dialog, STEP_GONE, "Cancel");
  });

  it("asks again when unsaved All phones finds the share set changed", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    renderAt(adapter, `/phones/${DESK}/flow/steps/agent_entry`);
    await user.type(await screen.findByLabelText("Step label"), "Porch");
    await user.click(screen.getByRole("button", { name: "Apply" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Who gets these changes?" })).getByRole("button", { name: "Desk Handset and Hall Handset" }));
    const opened = await screen.findByRole("dialog", { name: "Who gets these changes?" });
    const created = await adapter.createKit({ displayName: "Porch phone", groupId: "group_front_room", flowId: FLOW, adultsOnly: false });
    if (!created.ok) throw new Error(created.message);
    expect((await adapter.assignFlowToKit({ kitId: created.kit.kitId, flowId: FLOW })).ok).toBe(true);
    await user.click(within(opened).getByRole("button", { name: "Desk Handset and Hall Handset" }));
    const again = await screen.findByRole("dialog", { name: "Who gets these changes?" });
    expect(again).toHaveTextContent("Porch phone");
    await expectRefusalThenClose(again, SHARE_SET_CHANGED, "Cancel");
  });

  it("shows a signed-out discard of an older draft", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    expect((await adapter.saveStepDraft({ flowId: FLOW, baseRevision: 1, stepId: "agent_entry", changes: { label: "Old" } })).ok).toBe(true);
    const read = await adapter.read();
    if (!read.ok) throw new Error("read");
    const flow = structuredClone(read.snapshot.flows.find((item) => item.flowId === FLOW));
    if (!flow) throw new Error("flow");
    flow.revision = 2;
    adapter.publishFlowForTest(flow);
    vi.spyOn(adapter, "discardStepDraft").mockResolvedValue({ ok: false, error: "adapter_failed", message: SIGNED_OUT });
    renderAt(adapter, `/phones/${DESK}/flow/steps/agent_entry`);
    await user.click(await screen.findByRole("button", { name: "Discard draft" }));
    expect(await screen.findByText(SIGNED_OUT)).toBeInTheDocument();
    expect(screen.queryByText("Draft discarded. Nothing was applied.")).not.toBeInTheDocument();
    await expectReasonOnPage(SIGNED_OUT);
  });

  it("refreshes the change sheet after the phone list is read again", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    let dropped = false;
    const real = adapter.read.bind(adapter);
    vi.spyOn(adapter, "read").mockImplementation(async (options) => {
      const result = await real(options);
      if (!dropped || !result.ok) return result;
      return { ok: true, snapshot: { ...result.snapshot, kits: result.snapshot.kits.filter((kit) => kit.kitId !== HALL) } };
    });
    vi.spyOn(adapter, "newPhoneFlow").mockImplementation(async () => {
      dropped = true;
      return { ok: false, error: "not_found", message: PHONE_GONE };
    });
    renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: "Change flow" }));
    const sheet = await screen.findByRole("dialog", { name: "Change flow" });
    await user.click(within(sheet).getByRole("button", { name: "New flow" }));
    const confirm = await screen.findByRole("dialog", { name: "Change what Desk Handset can call?" });
    const box = within(confirm).queryByRole("checkbox");
    if (box) await user.click(box);
    await user.click(within(confirm).getByRole("button", { name: "Use this flow" }));
    expect(await within(confirm).findByText(PHONE_GONE)).toBeInTheDocument();
    await expectRefusalThenClose(confirm, PHONE_GONE, "Keep current flow");
    const again = await screen.findByRole("dialog", { name: "Change flow" });
    await user.click(within(again).getByRole("button", { name: "Copy from…" }));
    expect(within(again).queryByRole("button", { name: "Hall Handset" })).not.toBeInTheDocument();
  });
});
