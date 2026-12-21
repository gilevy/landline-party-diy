import { describe, expect, it, vi } from "vitest";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SamplePreviewAdapter } from "../preview/sample-adapter";
import {
  COPY_TOO_LARGE,
  DRAFT_CHANGED,
  NEW_FLOW_REFUSED,
  PHONE_GONE,
  PHONE_ON_ANOTHER,
  SHARE_SET_CHANGED,
  SHARED_FORK_TOO_LARGE,
} from "../src/port/flow-share";
import { expectDialogGone, expectReasonOnPage, expectRefusalThenClose } from "./refusal-close";
import { renderAt } from "./render";

const DESK = "kit_desk_handset";
const HALL = "kit_hall_handset";
const FLOW = "flow_agent_first_desk";
const SIGNED_OUT = "The operator session ended. Sign in again. Nothing was changed.";
const FORK_REFUSED = "The flow was refused (dangling_next). Nothing was changed.";
const TOO_LARGE_SAVE = "The draft was not saved. With it, this flow would be larger than the Worker stores.";
const SAVE_CONFLICT = "Another draft was saved on the Worker at the same moment. Nothing was saved. Reload to see it, then save again.";
const STEP_GONE = "That step is not in this flow. No draft was kept.";
const APPLY_CONFLICT = "Revision 1 is no longer current. Nothing was applied.";
const APPLY_FAILED = "Nothing was applied. The adapter failed before replying.";
const FORK_FAILED = "Nothing was changed. The request failed before the server replied.";
const DELETE_GONE = "That flow is not on the Worker. Nothing was deleted.";
const ASSIGN_GONE = "That flow was deleted. Reload.";
const ASSIGN_FAILED = "The flow was not changed. The request failed before the server replied.";
const COPY_FAILED = "Nothing was changed. The request failed before the server replied.";
const PASTE_FAILED = "Nothing was assigned. The adapter failed before replying.";
const STARTER_REFUSED = "That starter no longer passes today's checks (invalid_flow). Choose another. No phone was added.";
const NAME_REFUSED = "A phone name needs 1 to 40 characters, with no hidden or control characters. No phone was added.";

async function shared() {
  const adapter = new SamplePreviewAdapter({ scenario: "shared" });
  expect((await adapter.assignFlowToKit({ kitId: HALL, flowId: FLOW })).ok).toBe(true);
  return adapter;
}

async function flowWho(user: ReturnType<typeof userEvent.setup>, adapter: SamplePreviewAdapter) {
  expect((await adapter.saveStepDraft({ flowId: FLOW, baseRevision: 1, stepId: "agent_entry", changes: { label: "Desk" } })).ok).toBe(true);
  renderAt(adapter, `/phones/${DESK}/flow`);
  await user.click(await screen.findByRole("button", { name: /Apply 1 draft/ }));
  return screen.findByRole("dialog", { name: "Who gets these changes?" });
}

async function editorWho(user: ReturnType<typeof userEvent.setup>, adapter: SamplePreviewAdapter) {
  renderAt(adapter, `/phones/${DESK}/flow/steps/agent_entry`);
  await user.click(await screen.findByRole("button", { name: "Apply" }));
  return screen.findByRole("dialog", { name: "Who gets these changes?" });
}

describe("refusal matrix", () => {
  it("shows a signed-out read on the flow page", async () => {
    const adapter = await shared();
    vi.spyOn(adapter, "read").mockResolvedValue({
      ok: false,
      error: "adapter_failed",
      message: "The operator session ended. Sign in again. No kit assignment is shown.",
    });
    renderAt(adapter, `/phones/${DESK}/flow`);
    expect(await screen.findByRole("alert")).toHaveTextContent("The operator session ended. Sign in again.");
    await expectReasonOnPage("The operator session ended. Sign in again.");
  });

  it("shows a same-flow fork conflict on Just this phone", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    vi.spyOn(adapter, "forkFlow").mockResolvedValue({
      ok: false,
      error: "fork_conflict",
      message: DRAFT_CHANGED,
      currentFlowId: FLOW,
      currentRevision: 1,
      currentDraftRevision: 2,
    });
    const dialog = await flowWho(user, adapter);
    await user.click(within(dialog).getByRole("button", { name: "Just Desk Handset" }));
    await expectDialogGone("Who gets these changes?", DRAFT_CHANGED);
  });

  it("shows another-flow fork conflict on Just this phone", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    vi.spyOn(adapter, "forkFlow").mockResolvedValue({
      ok: false,
      error: "fork_conflict",
      message: PHONE_ON_ANOTHER,
      currentFlowId: "flow_schema_all_steps",
      currentRevision: 1,
      currentDraftRevision: null,
    });
    const dialog = await flowWho(user, adapter);
    await user.click(within(dialog).getByRole("button", { name: "Just Desk Handset" }));
    await expectDialogGone("Who gets these changes?", PHONE_ON_ANOTHER);
  });

  it("shows a fork validation refusal on Just this phone", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    vi.spyOn(adapter, "forkFlow").mockResolvedValue({ ok: false, error: "invalid_message", message: FORK_REFUSED });
    const dialog = await flowWho(user, adapter);
    await user.click(within(dialog).getByRole("button", { name: "Just Desk Handset" }));
    await expectDialogGone("Who gets these changes?", FORK_REFUSED);
    expect(screen.queryByText(/\u3164/)).not.toBeInTheDocument();
  });

  it("shows a shared-copy size refusal on Just this phone", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    vi.spyOn(adapter, "forkFlow").mockResolvedValue({ ok: false, error: "flow_too_large", message: SHARED_FORK_TOO_LARGE });
    const dialog = await flowWho(user, adapter);
    await user.click(within(dialog).getByRole("button", { name: "Just Desk Handset" }));
    const again = await screen.findByRole("dialog", { name: "Who gets these changes?" });
    expect(within(again).getByRole("button", { name: "Just Desk Handset" })).toBeDisabled();
    await expectRefusalThenClose(again, SHARED_FORK_TOO_LARGE, "Cancel", { staysOnPage: true });
  });

  it("shows a missing phone on Just this phone", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    let gone = false;
    const real = adapter.read.bind(adapter);
    vi.spyOn(adapter, "read").mockImplementation(async (options) => {
      const result = await real(options);
      if (!gone || !result.ok) return result;
      return { ok: true, snapshot: { ...result.snapshot, kits: result.snapshot.kits.filter((kit) => kit.kitId !== DESK) } };
    });
    vi.spyOn(adapter, "forkFlow").mockImplementation(async () => {
      gone = true;
      return { ok: false, error: "not_found", message: PHONE_GONE };
    });
    const dialog = await flowWho(user, adapter);
    await user.click(within(dialog).getByRole("button", { name: "Just Desk Handset" }));
    expect(await screen.findByRole("heading", { name: "Phone not in this household" })).toBeInTheDocument();
    await expectDialogGone();
  });

  it("shows a signed-out fork on Just this phone", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    vi.spyOn(adapter, "forkFlow").mockResolvedValue({ ok: false, error: "adapter_failed", message: SIGNED_OUT });
    const dialog = await flowWho(user, adapter);
    await user.click(within(dialog).getByRole("button", { name: "Just Desk Handset" }));
    await expectDialogGone("Who gets these changes?", SIGNED_OUT);
  });

  it("shows a failed fork request on Just this phone", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    vi.spyOn(adapter, "forkFlow").mockRejectedValue(new Error("down"));
    const dialog = await flowWho(user, adapter);
    await user.click(within(dialog).getByRole("button", { name: "Just Desk Handset" }));
    await expectDialogGone("Who gets these changes?", FORK_FAILED);
  });

  it("shows an apply conflict after All phones", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    vi.spyOn(adapter, "applyFlowDrafts").mockResolvedValue({
      ok: false,
      error: "conflict",
      message: APPLY_CONFLICT,
      overwritten: false,
      merged: false,
      currentRevision: 4,
    });
    const dialog = await flowWho(user, adapter);
    await user.click(within(dialog).getByRole("button", { name: "Desk Handset and Hall Handset" }));
    await expectDialogGone("Who gets these changes?", APPLY_CONFLICT);
  });

  it("shows a signed-out apply after All phones", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    vi.spyOn(adapter, "applyFlowDrafts").mockResolvedValue({
      ok: false,
      error: "adapter_failed",
      message: SIGNED_OUT,
      overwritten: false,
      merged: false,
    });
    const dialog = await flowWho(user, adapter);
    await user.click(within(dialog).getByRole("button", { name: "Desk Handset and Hall Handset" }));
    await expectDialogGone("Who gets these changes?", SIGNED_OUT);
  });

  it("shows a failed apply request after All phones", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    vi.spyOn(adapter, "applyFlowDrafts").mockRejectedValue(new Error("down"));
    const dialog = await flowWho(user, adapter);
    await user.click(within(dialog).getByRole("button", { name: "Desk Handset and Hall Handset" }));
    await expectDialogGone("Who gets these changes?", APPLY_FAILED);
  });

  it("shows a too-large draft save in the editor", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    vi.spyOn(adapter, "saveStepDraft").mockResolvedValue({
      ok: false,
      error: "validation_failed",
      applied: false,
      message: TOO_LARGE_SAVE,
    });
    renderAt(adapter, `/phones/${DESK}/flow/steps/agent_entry`);
    await user.type(await screen.findByLabelText("Step label"), "Porch");
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    expect(await screen.findByText(TOO_LARGE_SAVE)).toBeInTheDocument();
    await expectReasonOnPage(TOO_LARGE_SAVE);
  });

  it("shows a draft revision conflict in the editor", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    vi.spyOn(adapter, "saveStepDraft").mockResolvedValue({
      ok: false,
      error: "conflict",
      applied: false,
      message: SAVE_CONFLICT,
    });
    renderAt(adapter, `/phones/${DESK}/flow/steps/agent_entry`);
    await user.type(await screen.findByLabelText("Step label"), "Porch");
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    expect(await screen.findByText(new RegExp(SAVE_CONFLICT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))).toBeInTheDocument();
    await expectReasonOnPage(SAVE_CONFLICT);
  });

  it("shows a missing step on an editor save", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    vi.spyOn(adapter, "saveAgentPrompt").mockResolvedValue({
      ok: false,
      error: "not_found",
      applied: false,
      message: STEP_GONE,
    });
    renderAt(adapter, `/phones/${DESK}/flow/steps/agent_entry`);
    const prompt = await screen.findByLabelText("Agent prompt");
    await user.clear(prompt);
    await user.type(prompt, "A short prompt.");
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    expect(await screen.findByText(STEP_GONE)).toBeInTheDocument();
    await expectReasonOnPage(STEP_GONE);
  });

  it("shows a signed-out editor save", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    vi.spyOn(adapter, "saveStepDraft").mockResolvedValue({ ok: false, error: "adapter_failed", applied: false, message: SIGNED_OUT });
    renderAt(adapter, `/phones/${DESK}/flow/steps/agent_entry`);
    await user.type(await screen.findByLabelText("Step label"), "Porch");
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    expect(await screen.findByText(SIGNED_OUT)).toBeInTheDocument();
    await expectReasonOnPage(SIGNED_OUT);
  });

  it("shows a same-flow fork conflict from the editor", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    vi.spyOn(adapter, "forkFlow").mockResolvedValue({
      ok: false,
      error: "fork_conflict",
      message: DRAFT_CHANGED,
      currentFlowId: FLOW,
      currentRevision: 1,
      currentDraftRevision: 1,
    });
    const dialog = await editorWho(user, adapter);
    await user.click(within(dialog).getByRole("button", { name: "Just Desk Handset" }));
    await expectDialogGone("Who gets these changes?", DRAFT_CHANGED);
  });

  it("shows a fork validation refusal from the editor", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    vi.spyOn(adapter, "forkFlow").mockResolvedValue({ ok: false, error: "invalid_message", message: FORK_REFUSED });
    const dialog = await editorWho(user, adapter);
    await user.click(within(dialog).getByRole("button", { name: "Just Desk Handset" }));
    await expectDialogGone("Who gets these changes?", FORK_REFUSED);
  });

  it("shows a missing phone from the editor fork", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    let gone = false;
    const real = adapter.read.bind(adapter);
    vi.spyOn(adapter, "read").mockImplementation(async (options) => {
      const result = await real(options);
      if (!gone || !result.ok) return result;
      return { ok: true, snapshot: { ...result.snapshot, kits: result.snapshot.kits.filter((kit) => kit.kitId !== DESK) } };
    });
    vi.spyOn(adapter, "forkFlow").mockImplementation(async () => {
      gone = true;
      return { ok: false, error: "not_found", message: PHONE_GONE };
    });
    const dialog = await editorWho(user, adapter);
    await user.click(within(dialog).getByRole("button", { name: "Just Desk Handset" }));
    expect(await screen.findByRole("heading", { name: "Phone not in this household" })).toBeInTheDocument();
    await expectDialogGone();
  });

  it("shows a signed-out fork from the editor", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    vi.spyOn(adapter, "forkFlow").mockResolvedValue({ ok: false, error: "adapter_failed", message: SIGNED_OUT });
    const dialog = await editorWho(user, adapter);
    await user.click(within(dialog).getByRole("button", { name: "Just Desk Handset" }));
    await expectDialogGone("Who gets these changes?", SIGNED_OUT);
  });

  it("shows a failed fork request from the editor", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    vi.spyOn(adapter, "forkFlow").mockRejectedValue(new Error("down"));
    const dialog = await editorWho(user, adapter);
    await user.click(within(dialog).getByRole("button", { name: "Just Desk Handset" }));
    const open = await screen.findByRole("dialog", { name: "Who gets these changes?" });
    await expectRefusalThenClose(open, FORK_FAILED, "Cancel");
  });

  it("shows a share change after All phones leaves the editor", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    expect((await adapter.saveStepDraft({ flowId: FLOW, baseRevision: 1, stepId: "agent_entry", changes: { label: "Desk" } })).ok).toBe(true);
    renderAt(adapter, `/phones/${DESK}/flow/steps/agent_entry`);
    await user.click(await screen.findByRole("button", { name: "Apply" }));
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

  it("shows a too-large save inside All phones", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    vi.spyOn(adapter, "saveStepDraft").mockResolvedValue({ ok: false, error: "validation_failed", applied: false, message: TOO_LARGE_SAVE });
    renderAt(adapter, `/phones/${DESK}/flow/steps/agent_entry`);
    await user.type(await screen.findByLabelText("Step label"), "Porch");
    await user.click(screen.getByRole("button", { name: "Apply" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Who gets these changes?" })).getByRole("button", { name: "Desk Handset and Hall Handset" }));
    const dialog = await screen.findByRole("dialog", { name: "Who gets these changes?" });
    await expectRefusalThenClose(dialog, TOO_LARGE_SAVE, "Cancel");
  });

  it("shows a save conflict inside All phones", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    vi.spyOn(adapter, "saveStepDraft").mockResolvedValue({ ok: false, error: "conflict", applied: false, message: SAVE_CONFLICT });
    renderAt(adapter, `/phones/${DESK}/flow/steps/agent_entry`);
    await user.type(await screen.findByLabelText("Step label"), "Porch");
    await user.click(screen.getByRole("button", { name: "Apply" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Who gets these changes?" })).getByRole("button", { name: "Desk Handset and Hall Handset" }));
    const dialog = screen.getByRole("dialog", { name: "Who gets these changes?" });
    await expectRefusalThenClose(dialog, /Another draft was saved/, "Cancel");
  });

  it("shows a signed-out save inside All phones", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    vi.spyOn(adapter, "saveStepDraft").mockResolvedValue({ ok: false, error: "adapter_failed", applied: false, message: SIGNED_OUT });
    renderAt(adapter, `/phones/${DESK}/flow/steps/agent_entry`);
    await user.type(await screen.findByLabelText("Step label"), "Porch");
    await user.click(screen.getByRole("button", { name: "Apply" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Who gets these changes?" })).getByRole("button", { name: "Desk Handset and Hall Handset" }));
    const dialog = await screen.findByRole("dialog", { name: "Who gets these changes?" });
    await expectRefusalThenClose(dialog, SIGNED_OUT, "Cancel");
  });

  it("shows a failed save inside All phones", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    vi.spyOn(adapter, "saveStepDraft").mockRejectedValue(new Error("down"));
    renderAt(adapter, `/phones/${DESK}/flow/steps/agent_entry`);
    await user.type(await screen.findByLabelText("Step label"), "Porch");
    await user.click(screen.getByRole("button", { name: "Apply" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Who gets these changes?" })).getByRole("button", { name: "Desk Handset and Hall Handset" }));
    const open = await screen.findByRole("dialog", { name: "Who gets these changes?" });
    await expectRefusalThenClose(open, "The draft was not saved. The adapter failed before replying. Nothing was applied.", "Cancel");
  });

  it("shows a missing flow after Delete closes", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    vi.spyOn(adapter, "deleteFlow").mockResolvedValue({ ok: false, error: "not_found", message: DELETE_GONE });
    renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: "Change flow" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Change flow" })).getByRole("button", { name: "Delete" }));
    const confirm = await screen.findByRole("dialog", { name: /^Delete / });
    await user.click(within(confirm).getByRole("button", { name: "Delete" }));
    await expectDialogGone(/^Delete /);
    const sheet = await screen.findByRole("dialog", { name: "Change flow" });
    await expectRefusalThenClose(sheet, DELETE_GONE, "Close dialog", { staysOnPage: true });
  });

  it("shows a signed-out delete after the confirm closes", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    vi.spyOn(adapter, "deleteFlow").mockResolvedValue({ ok: false, error: "adapter_failed", message: SIGNED_OUT });
    renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: "Change flow" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Change flow" })).getByRole("button", { name: "Delete" }));
    await user.click(within(await screen.findByRole("dialog", { name: /^Delete / })).getByRole("button", { name: "Delete" }));
    await expectDialogGone(/^Delete /);
    await expectRefusalThenClose(screen.getByRole("dialog", { name: "Change flow" }), SIGNED_OUT, "Close dialog", { staysOnPage: true });
  });

  it("shows a failed delete request after the confirm closes", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    vi.spyOn(adapter, "deleteFlow").mockRejectedValue(new Error("down"));
    renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: "Change flow" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Change flow" })).getByRole("button", { name: "Delete" }));
    await user.click(within(await screen.findByRole("dialog", { name: /^Delete / })).getByRole("button", { name: "Delete" }));
    await expectDialogGone(/^Delete /);
    await expectRefusalThenClose(screen.getByRole("dialog", { name: "Change flow" }), "Nothing was deleted. The request failed before the server replied.", "Close dialog", { staysOnPage: true });
  });

  it("shows a generic new-flow refusal inside the confirm", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    vi.spyOn(adapter, "newPhoneFlow").mockResolvedValue({ ok: false, error: "invalid_message", message: NEW_FLOW_REFUSED });
    renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: "Change flow" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Change flow" })).getByRole("button", { name: "New flow" }));
    const confirm = await screen.findByRole("dialog", { name: "Change what Desk Handset can call?" });
    const box = within(confirm).queryByRole("checkbox");
    if (box) await user.click(box);
    await user.click(within(confirm).getByRole("button", { name: "Use this flow" }));
    expect(await within(confirm).findByText(NEW_FLOW_REFUSED)).toBeInTheDocument();
    await expectRefusalThenClose(confirm, NEW_FLOW_REFUSED, "Keep current flow");
  });

  it("shows a too-large copy inside the confirm", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    vi.spyOn(adapter, "newPhoneFlow").mockResolvedValue({ ok: false, error: "flow_too_large", message: COPY_TOO_LARGE });
    renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: "Change flow" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Change flow" })).getByRole("button", { name: "New flow" }));
    const confirm = await screen.findByRole("dialog", { name: "Change what Desk Handset can call?" });
    const box = within(confirm).queryByRole("checkbox");
    if (box) await user.click(box);
    await user.click(within(confirm).getByRole("button", { name: "Use this flow" }));
    expect(await within(confirm).findByText(COPY_TOO_LARGE)).toBeInTheDocument();
    await expectRefusalThenClose(confirm, COPY_TOO_LARGE, "Keep current flow");
  });

  it("shows a signed-out copy inside the confirm", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    vi.spyOn(adapter, "newPhoneFlow").mockResolvedValue({ ok: false, error: "adapter_failed", message: SIGNED_OUT });
    renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: "Change flow" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Change flow" })).getByRole("button", { name: "New flow" }));
    const confirm = await screen.findByRole("dialog", { name: "Change what Desk Handset can call?" });
    const box = within(confirm).queryByRole("checkbox");
    if (box) await user.click(box);
    await user.click(within(confirm).getByRole("button", { name: "Use this flow" }));
    expect(await within(confirm).findByText(SIGNED_OUT)).toBeInTheDocument();
    await expectRefusalThenClose(confirm, SIGNED_OUT, "Keep current flow");
  });

  it("shows a failed copy request inside the confirm", async () => {
    const user = userEvent.setup();
    const adapter = await shared();
    vi.spyOn(adapter, "newPhoneFlow").mockRejectedValue(new Error("down"));
    renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: "Change flow" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Change flow" })).getByRole("button", { name: "New flow" }));
    const confirm = await screen.findByRole("dialog", { name: "Change what Desk Handset can call?" });
    const box = within(confirm).queryByRole("checkbox");
    if (box) await user.click(box);
    await user.click(within(confirm).getByRole("button", { name: "Use this flow" }));
    expect(await within(confirm).findByText(COPY_FAILED)).toBeInTheDocument();
    await expectRefusalThenClose(confirm, COPY_FAILED, "Keep current flow");
  });

  it("shows a deleted flow on the change sheet", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    vi.spyOn(adapter, "assignFlowToKit").mockResolvedValue({
      ok: false,
      error: "unknown_flow",
      forked: false,
      message: ASSIGN_GONE,
    });
    renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: "Change flow" }));
    const sheet = await screen.findByRole("dialog", { name: "Change flow" });
    await user.click(within(sheet).getByRole("button", { name: "Schema sample all steps" }));
    expect(screen.queryByRole("dialog", { name: "Use the same shared flow?" })).not.toBeInTheDocument();
    await expectRefusalThenClose(sheet, ASSIGN_GONE, "Close dialog", { staysOnPage: true });
  });

  it("shows a signed-out assign on the change sheet", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    vi.spyOn(adapter, "assignFlowToKit").mockResolvedValue({ ok: false, error: "adapter_failed", forked: false, message: SIGNED_OUT });
    renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: "Change flow" }));
    const sheet = await screen.findByRole("dialog", { name: "Change flow" });
    await user.click(within(sheet).getByRole("button", { name: "Schema sample all steps" }));
    await expectRefusalThenClose(sheet, SIGNED_OUT, "Close dialog", { staysOnPage: true });
  });

  it("shows a failed assign on the change sheet", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    vi.spyOn(adapter, "assignFlowToKit").mockRejectedValue(new Error("down"));
    renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: "Change flow" }));
    const sheet = await screen.findByRole("dialog", { name: "Change flow" });
    await user.click(within(sheet).getByRole("button", { name: "Schema sample all steps" }));
    await expectRefusalThenClose(sheet, ASSIGN_FAILED, "Close dialog", { staysOnPage: true });
  });

  it("shows a generic starter refusal in Add Phone", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    vi.spyOn(adapter, "createKit").mockResolvedValue({ ok: false, error: "invalid_message", message: STARTER_REFUSED });
    renderAt(adapter);
    await user.click(await screen.findByRole("button", { name: "+ Add a phone" }));
    const form = await screen.findByRole("dialog", { name: "Add a phone" });
    await user.type(within(form).getByLabelText("Name"), "Porch phone");
    await user.click(within(form).getByRole("button", { name: "Add phone" }));
    expect(await within(form).findByText(STARTER_REFUSED)).toBeInTheDocument();
    await expectRefusalThenClose(form, STARTER_REFUSED, "Cancel");
  });

  it("shows a signed-out add in Add Phone", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    vi.spyOn(adapter, "createKit").mockResolvedValue({ ok: false, error: "signed_out", message: SIGNED_OUT });
    renderAt(adapter);
    await user.click(await screen.findByRole("button", { name: "+ Add a phone" }));
    const form = await screen.findByRole("dialog", { name: "Add a phone" });
    await user.type(within(form).getByLabelText("Name"), "Porch phone");
    await user.click(within(form).getByRole("button", { name: "Add phone" }));
    expect(await within(form).findByText(SIGNED_OUT)).toBeInTheDocument();
    await expectRefusalThenClose(form, SIGNED_OUT, "Cancel");
  });

  it("shows a name refusal in Add Phone", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    vi.spyOn(adapter, "createKit").mockResolvedValue({ ok: false, error: "invalid_kit_name", message: NAME_REFUSED });
    renderAt(adapter);
    await user.click(await screen.findByRole("button", { name: "+ Add a phone" }));
    const form = await screen.findByRole("dialog", { name: "Add a phone" });
    await user.type(within(form).getByLabelText("Name"), "Porch phone");
    await user.click(within(form).getByRole("button", { name: "Add phone" }));
    expect(await within(form).findByText(NAME_REFUSED)).toBeInTheDocument();
    await expectRefusalThenClose(form, NAME_REFUSED, "Cancel");
  });

  it("shows an emergency paste inside the confirm", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    const read = await adapter.read();
    if (!read.ok) throw new Error("read");
    const desk = read.snapshot.flows.find((flow) => flow.flowId === FLOW);
    if (!desk) throw new Error("flow");
    const next = structuredClone(desk);
    next.revision += 1;
    next.steps = [
      ...next.steps,
      { id: "out", type: "dial", targetId: "emergency_line", timeoutMs: 5000, onAnswerStepId: null, onNoAnswerStepId: null },
    ];
    adapter.publishFlowForTest(next);
    const view = renderAt(adapter, `/phones/${DESK}/settings`);
    await user.click(await screen.findByRole("button", { name: "Copy flow from Desk Handset" }));
    await view.router.navigate(`/phones/${HALL}/settings`);
    await user.click(await screen.findByRole("button", { name: "Paste flow from Desk Handset onto Hall Handset" }));
    const dialog = await screen.findByRole("dialog", { name: "Use the same shared flow?" });
    expect(within(dialog).getByText(/emergency_not_configurable_in_flow/)).toBeInTheDocument();
    await expectRefusalThenClose(dialog, /emergency_not_configurable_in_flow/, "Keep current flow");
  });

  it("shows a deleted flow after paste closes", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    vi.spyOn(adapter, "assignFlowToKit").mockResolvedValue({ ok: false, error: "unknown_flow", forked: false, message: ASSIGN_GONE });
    const view = renderAt(adapter, `/phones/${DESK}/settings`);
    await user.click(await screen.findByRole("button", { name: "Copy flow from Desk Handset" }));
    await view.router.navigate(`/phones/${HALL}/settings`);
    await user.click(await screen.findByRole("button", { name: "Paste flow from Desk Handset onto Hall Handset" }));
    const dialog = await screen.findByRole("dialog", { name: "Use the same shared flow?" });
    const box = within(dialog).queryByRole("checkbox");
    if (box) await user.click(box);
    await user.click(within(dialog).getByRole("button", { name: "Assign shared flow" }));
    await expectDialogGone("Use the same shared flow?", ASSIGN_GONE);
  });

  it("shows a signed-out paste after the confirm closes", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    vi.spyOn(adapter, "assignFlowToKit").mockResolvedValue({ ok: false, error: "adapter_failed", forked: false, message: SIGNED_OUT });
    const view = renderAt(adapter, `/phones/${DESK}/settings`);
    await user.click(await screen.findByRole("button", { name: "Copy flow from Desk Handset" }));
    await view.router.navigate(`/phones/${HALL}/settings`);
    await user.click(await screen.findByRole("button", { name: "Paste flow from Desk Handset onto Hall Handset" }));
    const dialog = await screen.findByRole("dialog", { name: "Use the same shared flow?" });
    const box = within(dialog).queryByRole("checkbox");
    if (box) await user.click(box);
    await user.click(within(dialog).getByRole("button", { name: "Assign shared flow" }));
    await expectDialogGone("Use the same shared flow?", SIGNED_OUT);
  });

  it("shows a failed paste request after the confirm closes", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    vi.spyOn(adapter, "assignFlowToKit").mockRejectedValue(new Error("down"));
    const view = renderAt(adapter, `/phones/${DESK}/settings`);
    await user.click(await screen.findByRole("button", { name: "Copy flow from Desk Handset" }));
    await view.router.navigate(`/phones/${HALL}/settings`);
    await user.click(await screen.findByRole("button", { name: "Paste flow from Desk Handset onto Hall Handset" }));
    const dialog = await screen.findByRole("dialog", { name: "Use the same shared flow?" });
    const box = within(dialog).queryByRole("checkbox");
    if (box) await user.click(box);
    await user.click(within(dialog).getByRole("button", { name: "Assign shared flow" }));
    await expectDialogGone("Use the same shared flow?", PASTE_FAILED);
  });

  it("refuses an emergency copy before the request", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    const created = vi.spyOn(adapter, "newPhoneFlow");
    const read = await adapter.read();
    if (!read.ok) throw new Error("read");
    const source = read.snapshot.flows.find((flow) => flow.flowId === "flow_schema_all_steps");
    if (!source) throw new Error("flow");
    const next = structuredClone(source);
    next.revision += 1;
    next.steps = [
      ...next.steps,
      { id: "out", type: "dial", targetId: "emergency_line", timeoutMs: 5000, onAnswerStepId: null, onNoAnswerStepId: null },
    ];
    adapter.publishFlowForTest(next);
    renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: "Change flow" }));
    const sheet = await screen.findByRole("dialog", { name: "Change flow" });
    await user.click(within(sheet).getByRole("button", { name: "Copy from…" }));
    await user.click(within(sheet).getByRole("button", { name: "Hall Handset" }));
    const confirm = await screen.findByRole("dialog", { name: "Change what Desk Handset can call?" });
    expect(confirm).not.toHaveTextContent("\u3164");
    expect(within(confirm).getByRole("button", { name: "Use this flow" })).toBeDisabled();
    expect(created).not.toHaveBeenCalled();
    await expectRefusalThenClose(confirm, /emergency_not_configurable_in_flow/, "Keep current flow");
  });
});
