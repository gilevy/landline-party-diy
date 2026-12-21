import { describe, expect, it, vi } from "vitest";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SamplePreviewAdapter } from "../preview/sample-adapter";
import {
  FLOW_APPLIED_AGAIN,
  DRAFT_CHANGED,
  FORK_TOO_LARGE,
  NOT_SHARED_MESSAGE,
  PHONE_ON_ANOTHER,
  SHARE_SET_CHANGED,
  SHARED_FORK_TOO_LARGE,
} from "../src/port/flow-share";
import { ALONE_ON_FLOW } from "../src/port/refusal-recovery";
import { expectDialogGone, expectRefusalThenClose } from "./refusal-close";
import { renderAt } from "./render";

const DESK = "kit_desk_handset";
const HALL = "kit_hall_handset";
const FLOW = "flow_agent_first_desk";
const SIGNED_OUT = "The operator session ended. Sign in again. Nothing was changed.";
const FORK_FAILED = "Nothing was changed. The request failed before the server replied.";
const KEPT = "KEEP-UNSAVED";

async function shared() {
  const adapter = new SamplePreviewAdapter({ scenario: "shared" });
  expect((await adapter.assignFlowToKit({ kitId: HALL, flowId: FLOW })).ok).toBe(true);
  return adapter;
}

describe("recheck 6", () => {
  it("shows a too-large fork from a clean editor", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    vi.spyOn(adapter, "forkFlow").mockResolvedValue({ ok: false, error: "flow_too_large", message: FORK_TOO_LARGE });
    renderAt(adapter, `/phones/${DESK}/flow/steps/agent_entry`);
    await user.click(await screen.findByRole("button", { name: "Apply" }));
    const dialog = await screen.findByRole("dialog", { name: "Who gets these changes?" });
    await user.click(within(dialog).getByRole("button", { name: "Just Desk Handset" }));
    expect(within(dialog).getByRole("button", { name: "Just Desk Handset" })).toBeDisabled();
    await expectRefusalThenClose(dialog, FORK_TOO_LARGE, "Cancel", { staysOnPage: true });
  });

  it("keeps unsaved editor text when this phone is now alone", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    const fork = vi.spyOn(adapter, "forkFlow").mockImplementation(async () => {
      expect((await adapter.assignFlowToKit({ kitId: HALL, flowId: "flow_schema_all_steps" })).ok).toBe(true);
      return { ok: false, error: "not_shared", message: NOT_SHARED_MESSAGE };
    });
    renderAt(adapter, `/phones/${DESK}/flow/steps/agent_entry`);
    const prompt = await screen.findByLabelText("Agent prompt");
    await user.clear(prompt);
    await user.type(prompt, KEPT);
    await user.click(screen.getByRole("button", { name: "Apply" }));
    const dialog = await screen.findByRole("dialog", { name: "Who gets these changes?" });
    await user.click(within(dialog).getByRole("button", { name: "Just Desk Handset" }));
    expect(prompt).toHaveValue(KEPT);
    expect(dialog).not.toHaveTextContent("Hall Handset");
    expect(within(dialog).getByRole("button", { name: "Save and apply to Desk Handset" })).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Just Desk Handset" })).not.toBeInTheDocument();
    expect(fork).toHaveBeenCalledTimes(1);
    await expectRefusalThenClose(dialog, NOT_SHARED_MESSAGE, "Cancel");
    expect(prompt).toHaveValue(KEPT);
    expect(screen.queryByText(/Apply it to this phone/)).not.toBeInTheDocument();
    expect(screen.getByText(ALONE_ON_FLOW)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: /Agent step/ })).toBeInTheDocument();
  });

  it("keeps a typed edit on top of a saved draft when this phone is now alone", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    expect((await adapter.saveStepDraft({ flowId: FLOW, baseRevision: 1, stepId: "agent_entry", changes: { label: "Desk" } })).ok).toBe(true);
    vi.spyOn(adapter, "forkFlow").mockImplementation(async () => {
      expect((await adapter.assignFlowToKit({ kitId: HALL, flowId: "flow_schema_all_steps" })).ok).toBe(true);
      return { ok: false, error: "not_shared", message: NOT_SHARED_MESSAGE };
    });
    renderAt(adapter, `/phones/${DESK}/flow/steps/agent_entry`);
    const prompt = await screen.findByLabelText("Agent prompt");
    await user.clear(prompt);
    await user.type(prompt, KEPT);
    await user.click(screen.getByRole("button", { name: "Apply" }));
    const dialog = await screen.findByRole("dialog", { name: "Who gets these changes?" });
    await user.click(within(dialog).getByRole("button", { name: "Just Desk Handset" }));
    expect(prompt).toHaveValue(KEPT);
    expect(within(dialog).getByRole("button", { name: "Save and apply to Desk Handset" })).toBeInTheDocument();
    await expectRefusalThenClose(dialog, NOT_SHARED_MESSAGE, "Cancel");
    expect(prompt).toHaveValue(KEPT);
    expect(screen.queryByText(/Apply it to this phone/)).not.toBeInTheDocument();
  });

  it("drops the Copy Open link when a later note replaces that refusal", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    vi.spyOn(adapter, "newPhoneFlow").mockResolvedValue({
      ok: false,
      error: "invalid_message",
      stepIds: ["agent_entry"],
      message: "The prompt in Front desk has a character that isn't allowed. Open it, remove it, and try again.",
    });
    vi.spyOn(adapter, "assignFlowToKit").mockResolvedValue({
      ok: false,
      error: "adapter_failed",
      forked: false,
      message: "The flow was not changed. The request failed before the server replied.",
    });
    renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: "Change flow" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Change flow" })).getByRole("button", { name: "New flow" }));
    const confirm = await screen.findByRole("dialog", { name: "Change what Desk Handset can call?" });
    const box = within(confirm).queryByRole("checkbox");
    if (box) await user.click(box);
    await user.click(within(confirm).getByRole("button", { name: "Use this flow" }));
    await expectRefusalThenClose(confirm, /Open it, remove it/, "Keep current flow");
    const sheet = await screen.findByRole("dialog", { name: "Change flow" });
    await user.click(within(sheet).getByRole("button", { name: "Schema sample all steps" }));
    expect(await within(sheet).findByText(/The flow was not changed/)).toBeInTheDocument();
    expect(within(sheet).queryByRole("link", { name: /^Open / })).not.toBeInTheDocument();
    await expectRefusalThenClose(sheet, /The flow was not changed/, "Close dialog", { staysOnPage: true });
    expect(screen.queryByRole("link", { name: /^Open / })).not.toBeInTheDocument();
  });

  it("does not reopen Apply with the old not-shared reason", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    vi.spyOn(adapter, "forkFlow").mockImplementation(async () => {
      expect((await adapter.assignFlowToKit({ kitId: HALL, flowId: "flow_schema_all_steps" })).ok).toBe(true);
      return { ok: false, error: "not_shared", message: NOT_SHARED_MESSAGE };
    });
    const view = renderAt(adapter, `/phones/${DESK}/flow/steps/agent_entry`);
    await user.type(await screen.findByLabelText("Step label"), "Porch");
    await user.click(screen.getByRole("button", { name: "Apply" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Who gets these changes?" })).getByRole("button", { name: "Just Desk Handset" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Who gets these changes?" })).getByRole("button", { name: "Save and apply to Desk Handset" }));
    const apply = await screen.findByRole("dialog", { name: /Apply as revision/ });
    await user.click(within(apply).getByRole("button", { name: "Keep drafts" }));
    await view.router.navigate(`/phones/${DESK}`);
    await view.router.navigate(-1);
    expect(await screen.findByRole("heading", { level: 2, name: "Agent first desk" })).toBeInTheDocument();
    expect(view.router.state.location.state).toBeNull();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByText(NOT_SHARED_MESSAGE)).not.toBeInTheDocument();
  });

  it("shows a not-shared refusal when Try again runs", async () => {
    const user = userEvent.setup();
    const { click, adapter } = await tryAgain(user, async () => {
      expect((await adapter.assignFlowToKit({ kitId: HALL, flowId: "flow_schema_all_steps" })).ok).toBe(true);
      return { ok: false as const, error: "not_shared" as const, message: NOT_SHARED_MESSAGE };
    });
    await click();
    const dialog = await screen.findByRole("dialog", { name: /Apply as revision/ });
    expect(dialog).not.toHaveTextContent("Hall Handset");
    expect(within(dialog).getByRole("button", { name: /Apply as revision/ })).toBeInTheDocument();
    await expectRefusalThenClose(dialog, NOT_SHARED_MESSAGE, "Keep drafts");
    expect(screen.getByText(ALONE_ON_FLOW)).toBeInTheDocument();
    expect(screen.queryByText(/Apply it to this phone/)).not.toBeInTheDocument();
  });

  it("shows a too-large refusal when Try again runs", async () => {
    const user = userEvent.setup();
    const { click } = await tryAgain(user, async () => ({ ok: false as const, error: "flow_too_large" as const, message: SHARED_FORK_TOO_LARGE }));
    await click();
    const dialog = await screen.findByRole("dialog", { name: "Who gets these changes?" });
    expect(within(dialog).getByRole("button", { name: "Just Desk Handset" })).toBeDisabled();
    await expectRefusalThenClose(dialog, SHARED_FORK_TOO_LARGE, "Cancel", { staysOnPage: true });
  });

  it("shows a signed-out refusal when Try again runs", async () => {
    const user = userEvent.setup();
    const { click } = await tryAgain(user, async () => ({ ok: false as const, error: "adapter_failed" as const, message: SIGNED_OUT }));
    await click();
    await expectDialogGone("Who gets these changes?", SIGNED_OUT);
  });

  it("shows another same-flow conflict when Try again runs", async () => {
    const user = userEvent.setup();
    const { click, fork } = await tryAgain(user, async () => ({
      ok: false as const,
      error: "fork_conflict" as const,
      message: "stale",
      currentFlowId: FLOW,
      currentRevision: 2,
      currentDraftRevision: 2,
    }));
    await click();
    expect(fork).toHaveBeenCalledTimes(2);
    expect(fork.mock.calls[1]?.[0]).toMatchObject({ sourceDraftRevision: 2 });
    expect(await screen.findByRole("alert")).toHaveTextContent(FLOW_APPLIED_AGAIN);
    await expectDialogGone("Who gets these changes?", FLOW_APPLIED_AGAIN);
  });

  it("shows a fork validation refusal when Try again runs", async () => {
    const user = userEvent.setup();
    const { click } = await tryAgain(user, async () => ({ ok: false as const, error: "invalid_message" as const, message: "The flow was refused (dangling_next). Nothing was changed." }));
    await click();
    await expectDialogGone("Who gets these changes?", /dangling_next/);
  });

  it("shows a failed request when Try again runs", async () => {
    const user = userEvent.setup();
    const { click } = await tryAgain(user, async () => {
      throw new Error("down");
    });
    await click();
    await expectDialogGone("Who gets these changes?", FORK_FAILED);
  });

  it("shows an emergency refusal on the change sheet", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    const read = await adapter.read();
    if (!read.ok) throw new Error("read");
    const source = read.snapshot.flows.find((flow) => flow.flowId === "flow_schema_all_steps");
    if (!source) throw new Error("flow");
    const next = structuredClone(source);
    next.revision += 1;
    next.steps = [...next.steps, { id: "out", type: "dial", targetId: "emergency_line", timeoutMs: 5000, onAnswerStepId: null, onNoAnswerStepId: null }];
    adapter.publishFlowForTest(next);
    renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: "Change flow" }));
    const sheet = await screen.findByRole("dialog", { name: "Change flow" });
    await user.click(within(sheet).getByRole("button", { name: "Schema sample all steps" }));
    await expectRefusalThenClose(sheet, /emergency_not_configurable_in_flow/, "Close dialog", { staysOnPage: true });
  });

  it("says the phone moved after the editor fork conflicts", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    vi.spyOn(adapter, "forkFlow").mockImplementation(async () => {
      expect((await adapter.assignFlowToKit({ kitId: DESK, flowId: "flow_schema_all_steps" })).ok).toBe(true);
      return {
        ok: false,
        error: "fork_conflict",
        message: "moved",
        currentFlowId: "flow_schema_all_steps",
        currentRevision: 1,
        currentDraftRevision: null,
      };
    });
    renderAt(adapter, `/phones/${DESK}/flow/steps/agent_entry`);
    await user.click(await screen.findByRole("button", { name: "Apply" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Who gets these changes?" })).getByRole("button", { name: "Just Desk Handset" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Desk Handset" })).toBeInTheDocument();
    await expectDialogGone(undefined, PHONE_ON_ANOTHER);
  });

  it("shows an emergency refusal after Paste confirms", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    vi.spyOn(adapter, "assignFlowToKit").mockResolvedValue({
      ok: false,
      error: "emergency_not_configurable_in_flow",
      forked: false,
      message: "That flow has a Dial step with an emergency number (emergency_not_configurable_in_flow). Nothing was assigned.",
    });
    const view = renderAt(adapter, `/phones/${DESK}/settings`);
    await user.click(await screen.findByRole("button", { name: "Copy flow from Desk Handset" }));
    await view.router.navigate(`/phones/${HALL}/settings`);
    await user.click(await screen.findByRole("button", { name: "Paste flow from Desk Handset onto Hall Handset" }));
    const dialog = await screen.findByRole("dialog", { name: "Use the same shared flow?" });
    const box = within(dialog).queryByRole("checkbox");
    if (box) await user.click(box);
    await user.click(within(dialog).getByRole("button", { name: "Assign shared flow" }));
    await expectDialogGone("Use the same shared flow?", /emergency_not_configurable_in_flow/);
  });

  it("asks again when All phones finds the share set changed", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    expect((await adapter.saveStepDraft({ flowId: FLOW, baseRevision: 1, stepId: "agent_entry", changes: { label: "Desk" } })).ok).toBe(true);
    const apply = vi.spyOn(adapter, "applyFlowDrafts");
    renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: /Apply 1 draft/ }));
    const dialog = await screen.findByRole("dialog", { name: "Who gets these changes?" });
    const created = await adapter.createKit({ displayName: "Porch phone", groupId: "group_front_room", flowId: FLOW, adultsOnly: false });
    if (!created.ok) throw new Error(created.message);
    expect((await adapter.assignFlowToKit({ kitId: created.kit.kitId, flowId: FLOW })).ok).toBe(true);
    await user.click(within(dialog).getByRole("button", { name: "Desk Handset and Hall Handset" }));
    const again = await screen.findByRole("dialog", { name: "Who gets these changes?" });
    expect(apply).not.toHaveBeenCalled();
    expect(again).toHaveTextContent("Porch phone");
    await expectRefusalThenClose(again, SHARE_SET_CHANGED, "Cancel");
  });
});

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
