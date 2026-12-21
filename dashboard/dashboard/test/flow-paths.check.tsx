import { describe, expect, it, vi } from "vitest";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { buildReadiness, initialKitState, type KitMachineState } from "../../shared/contracts/index";
import { AGENT_PROMPT_LIMITS } from "../../shared/contracts/agent-prompt";
import { SamplePreviewAdapter } from "../preview/sample-adapter";
import { WorkerHttpAdapter } from "../live/http-adapter";
import { flowForkBody, flowForkPath } from "../live/flow-fork";
import {
  FLOW_APPLIED_AGAIN,
  CONFLICT_MESSAGE,
  COPY_TOO_LARGE,
  definitionForFork,
  EDITS_NOT_INCLUDED,
  FLOW_DEFINITION_MAX_BYTES,
  FORK_TOO_LARGE,
  SHARED_FORK_TOO_LARGE,
  DRAFTS_SEEN_BY_EVERY_PHONE,
  forkDropsEdits,
  NOT_SHARED_MESSAGE,
  promptStepMessage,
  pendingSourceDraftRevision,
  PHONE_GONE,
  PHONE_HAS_NO_FLOW,
  PHONE_ON_ANOTHER,
  publishedDefinition,
  SHARE_SET_CHANGED,
  FORK_UNAVAILABLE,
  NEW_FLOW_MINT_FAILED,
  NEW_FLOW_REFUSED,
  UNREADABLE_DRAFT,
} from "../src/port/flow-share";
import { formatCount } from "../src/port/flow-draft";
import { expectClosed, expectDialogGone, expectDialogLeavesPageReason, expectReasonOnPage, expectRefusalThenClose } from "./refusal-close";
import { renderAt } from "./render";

const DESK = "kit_desk_handset";
const HALL = "kit_hall_handset";
const FLOW = "flow_agent_first_desk";
const SENTINEL = "DRAFT-LEAK-SENTINEL";
const UNSAVED = "UNSAVED-EDITOR-DRAFT";

function ringing(): KitMachineState {
  return {
    ...initialKitState(),
    presence: "fresh",
    ring: { ringId: "ring_test", acknowledged: true },
  };
}

async function sharedAdapter() {
  const adapter = new SamplePreviewAdapter({ scenario: "shared" });
  const assigned = await adapter.assignFlowToKit({ kitId: HALL, flowId: FLOW });
  expect(assigned.ok).toBe(true);
  return adapter;
}

/** Copy from… through the live new-flow route. `same` conflicts twice with the flow that was sent. */
async function copyConflict(mode: "same" | "other" | "none") {
  const posts: { path: string; body: unknown }[] = [];
  let sameLeft = mode === "same" ? 2 : 0;
  const applied = {
    schemaVersion: "v0",
    flowId: FLOW,
    name: "Agent first desk",
    revision: 1,
    entryStepId: "agent_entry",
    steps: [{ id: "agent_entry", type: "agent", promptId: "prompt_adult_desk", maxDurationMs: 300000, nextStepId: null }],
  };
  const fetchImpl: typeof fetch = async (input, init) => {
    const path = String(input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
    if (method === "GET" && path === "/v0/dashboard") {
      return json(200, {
        contractVersion: "v0.2",
        contractRevision: 7,
        flowFork: true,
        groups: [{ groupId: "group_front_room", displayName: "Front Room", ringPolicy: "one_idle_kit", kitCount: 2 }],
        kits: [],
        flows: [{ flowId: FLOW, applied, draft: null }],
        prompts: [{ promptId: "prompt_adult_desk", text: "Desk prompt." }],
        readiness: buildReadiness({ secretPresent: false, kitOptedIn: false, modelSetting: "gemini-3.8-live" }),
      });
    }
    if (method === "POST" && path.endsWith("/flow/new")) {
      posts.push({ path, body });
      if (sameLeft > 0) {
        sameLeft -= 1;
        return json(409, { error: "fork_conflict", currentFlowId: (body as { expectedFlowId?: string }).expectedFlowId });
      }
      if (mode === "other") return json(409, { error: "fork_conflict", currentFlowId: "flow_menu" });
      return json(409, { error: "fork_conflict", currentFlowId: null });
    }
    return json(404, { error: "not_found" });
  };
  const worker = new WorkerHttpAdapter({ fetchImpl });
  const primed = await worker.read();
  if (!primed.ok) throw new Error(primed.message);
  const adapter = await sharedAdapter();
  const reads = vi.spyOn(adapter, "read");
  vi.spyOn(adapter, "newPhoneFlow").mockImplementation((input) => worker.newPhoneFlow(input));
  const user = userEvent.setup();
  renderAt(adapter, `/phones/${DESK}/flow`);
  await user.click(await screen.findByRole("button", { name: "Change flow" }));
  const sheet = await screen.findByRole("dialog", { name: "Change flow" });
  await user.click(within(sheet).getByRole("button", { name: "Copy from…" }));
  await user.click(within(sheet).getByRole("button", { name: "Hall Handset" }));
  const readsBefore = reads.mock.calls.length;
  await user.click(within(await screen.findByRole("dialog", { name: "Change what Desk Handset can call?" })).getByRole("button", { name: "Use this flow" }));
  return { posts, reads, readsBefore };
}

describe("flow fork client", () => {
  it("builds the fork request the contract describes and does not call the Worker while the route is absent", async () => {
    const fetchImpl = vi.fn();
    const port = new WorkerHttpAdapter({ fetchImpl });
    const definition = {
      schemaVersion: "v0" as const,
      flowId: FLOW,
      name: "Party host (Hallway)",
      revision: 1,
      entryStepId: "agent_entry",
      steps: [{ id: "agent_entry", type: "agent" as const, promptId: "prompt_adult_desk", maxDurationMs: 300000, nextStepId: null }],
    };
    expect(flowForkPath(DESK)).toBe(`/v0/kits/${DESK}/flow/fork`);
    expect(flowForkBody({ sourceFlowId: FLOW, baseRevision: 4, definition })).toEqual({
      sourceFlowId: FLOW,
      baseRevision: 4,
      definition,
    });
    expect(await port.forkFlow({ kitId: DESK, sourceFlowId: FLOW, baseRevision: 4, definition })).toEqual({
      ok: false,
      error: "not_available",
      message: FORK_UNAVAILABLE,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("copying a flow never takes a draft", () => {
  it("fails if draft text is copied, and leaves the applied revision untouched", async () => {
    const adapter = await sharedAdapter();
    const saved = await adapter.saveAgentPrompt({ flowId: FLOW, baseRevision: 1, stepId: "agent_entry", text: SENTINEL });
    if (!saved.ok) throw new Error(JSON.stringify(saved));
    const before = await adapter.read();
    if (!before.ok) throw new Error("read");
    const applied = before.snapshot.flows.find((flow) => flow.flowId === FLOW);
    if (!applied) throw new Error("flow");
    const definition = publishedDefinition(applied, "Party host (Hallway)");
    expect(JSON.stringify(definition)).not.toContain(SENTINEL);
    expect(JSON.stringify(applied)).not.toContain(SENTINEL);
    const copied = await adapter.forkFlow({
      kitId: HALL,
      sourceFlowId: FLOW,
      baseRevision: applied.revision,
      sourceDraftRevision: before.snapshot.draftRevisionByFlowId?.[FLOW],
      definition,
    });
    expect(copied.ok).toBe(true);
    const after = await adapter.read();
    if (!after.ok) throw new Error("read");
    expect(copied.ok && copied.sharedDraftDiscarded).toBe(true);
    expect(JSON.stringify(after.snapshot.flows)).not.toContain(SENTINEL);
    expect(after.snapshot.stepDrafts.some((draft) => draft.changes.promptText === SENTINEL)).toBe(false);
    const desk = after.snapshot.kits.find((kit) => kit.kitId === DESK);
    expect(desk?.flowId).toBe(FLOW);
    expect(desk?.revision).toBe(applied.revision);
  });

  it("carries the unsaved editor draft into Just this phone, and does not change the original", async () => {
    const adapter = await sharedAdapter();
    const before = await adapter.read();
    if (!before.ok) throw new Error("read");
    const applied = before.snapshot.flows.find((flow) => flow.flowId === FLOW);
    if (!applied) throw new Error("flow");
    const name = "Agent first desk (Desk Handset)";
    const definition = definitionForFork(applied, before.snapshot.currentDraftByFlowId?.[FLOW], name, {
      stepId: "agent_entry",
      text: UNSAVED,
    });
    expect(JSON.stringify(definition)).toContain(UNSAVED);
    const forked = await adapter.forkFlow({
      kitId: DESK,
      sourceFlowId: FLOW,
      baseRevision: applied.revision,
      ...(before.snapshot.draftRevisionByFlowId?.[FLOW] !== undefined
        ? { sourceDraftRevision: before.snapshot.draftRevisionByFlowId[FLOW] }
        : {}),
      definition,
    });
    expect(forked.ok).toBe(true);
    const after = await adapter.read();
    if (!after.ok) throw new Error("read");
    const original = after.snapshot.flows.find((flow) => flow.flowId === FLOW);
    const copy = after.snapshot.flows.find((flow) => flow.name === name);
    expect(JSON.stringify(original)).not.toContain(UNSAVED);
    expect(JSON.stringify(copy)).toContain(UNSAVED);
    expect(original?.revision).toBe(applied.revision);
    const hall = after.snapshot.kits.find((kit) => kit.kitId === HALL);
    const desk = after.snapshot.kits.find((kit) => kit.kitId === DESK);
    expect(hall?.flowId).toBe(FLOW);
    expect(desk?.flowId).not.toBe(FLOW);
  });

  it("returns the conflict sentence and changes nothing when the phone has moved", async () => {
    const adapter = new SamplePreviewAdapter();
    const before = await adapter.read();
    if (!before.ok) throw new Error("read");
    const applied = before.snapshot.flows[0];
    if (!applied) throw new Error("flow");
    adapter.publishExternalRevisionForTest(FLOW);
    const result = await adapter.forkFlow({
      kitId: DESK,
      sourceFlowId: FLOW,
      baseRevision: applied.revision,
      definition: publishedDefinition(applied, "Nope"),
    });
    expect(result).toMatchObject({
      ok: false,
      error: "fork_conflict",
      message: FLOW_APPLIED_AGAIN,
      currentFlowId: FLOW,
      currentRevision: applied.revision + 1,
    });
    const after = await adapter.read();
    if (!after.ok) throw new Error("read");
    expect(after.snapshot.kits[0]?.flowId).toBe(FLOW);
    expect(after.snapshot.flows.some((flow) => flow.name === "Nope")).toBe(false);
  });
});

describe("a new phone and deleting a flow", () => {
  it("creates a flow used by exactly one phone, without a draft from the starter", async () => {
    const adapter = new SamplePreviewAdapter();
    const drafted = await adapter.saveAgentPrompt({ flowId: FLOW, baseRevision: 1, stepId: "agent_entry", text: SENTINEL });
    expect(drafted.ok).toBe(true);
    const snapshot = await adapter.read();
    if (!snapshot.ok) throw new Error("read");
    const groupId = snapshot.snapshot.kits[0]?.groupId;
    if (!groupId) throw new Error("group");
    const created = await adapter.createKit({ displayName: "Porch phone", groupId, flowId: FLOW, adultsOnly: false });
    expect(created.ok).toBe(true);
    const after = await adapter.read();
    if (!after.ok) throw new Error("read");
    const porch = after.snapshot.kits.find((kit) => kit.displayName === "Porch phone");
    if (!porch) throw new Error("porch");
    const users = after.snapshot.kits.filter((kit) => kit.flowId === porch.flowId);
    expect(users).toHaveLength(1);
    expect(porch.flowId).not.toBe(FLOW);
    const flow = after.snapshot.flows.find((flow) => flow.flowId === porch.flowId);
    expect(flow?.name).toBe("Agent first desk");
    expect(JSON.stringify(flow)).not.toContain(SENTINEL);
  });

  it("blocks deleting a flow a phone uses", async () => {
    const adapter = new SamplePreviewAdapter();
    const refused = await adapter.deleteFlow(FLOW);
    expect(refused).toMatchObject({ ok: false, error: "flow_in_use", phoneCount: 1 });
    const after = await adapter.read();
    if (!after.ok) throw new Error("read");
    expect(after.snapshot.flows.some((flow) => flow.flowId === FLOW)).toBe(true);
    expect(after.snapshot.kits[0]?.flowId).toBe(FLOW);
  });
});

describe("phone list and phone page", () => {
  it("lists phones and status only, keeps Add a phone, and shows Ringing", async () => {
    const user = userEvent.setup();
    renderAt(new SamplePreviewAdapter({ initialMachine: ringing() }));
    expect(await screen.findByRole("button", { name: "+ Add a phone" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Desk Handset" })).toHaveAttribute("href", "/phones/kit_desk_handset");
    expect(screen.getByText("Ringing")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Settings for Desk Handset" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Ring group/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Turn recording/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Edit" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("link", { name: "Desk Handset" }));
    expect(await screen.findByRole("link", { name: "‹ Phones" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Desk Handset", level: 1 })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Flow" })).toHaveAttribute("href", "/phones/kit_desk_handset/flow");
    await user.click(screen.getByRole("link", { name: "Flow" }));
    expect(await screen.findByRole("button", { name: "Change flow" })).toBeInTheDocument();
  });

  it("opens a phone from its deep link, as a reload would", async () => {
    renderAt(new SamplePreviewAdapter(), "/phones/kit_desk_handset/flow");
    expect(await screen.findByRole("heading", { name: "Desk Handset", level: 1 })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Flow" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("button", { name: "Change flow" })).toBeInTheDocument();
    expect(screen.queryByText("Ringing")).not.toBeInTheDocument();
    expect(screen.getByText("Offline")).toBeInTheDocument();
  });

  it("shows Shared on the list and the card, and the 3-phone tag lists the others", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    const base = await adapter.read();
    if (!base.ok) throw new Error("read");
    const desk = base.snapshot.kits[0]!;
    const third = { ...desk, kitId: "kit_patio", displayName: "Patio" };
    const { snapshotPort } = await import("./support");
    renderAt(snapshotPort({ ...base.snapshot, kits: [...base.snapshot.kits, third], flowFork: true }));
    expect(await screen.findAllByText("Shared")).toHaveLength(3);
    await user.click(screen.getByRole("link", { name: "Desk Handset" }));
    await user.click(await screen.findByRole("link", { name: "Flow" }));
    const tag = await screen.findByRole("button", { name: "Shared with 2 other phones" });
    await user.click(tag);
    const list = screen.getByRole("list", { name: "Other phones on this flow" });
    expect(within(list).getByText("Hall Handset")).toBeInTheDocument();
    expect(within(list).getByText("Patio")).toBeInTheDocument();
  });

  it("names every phone in All N, and Just this phone toasts and leaves the other revision alone", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    await adapter.saveStepDraft({ flowId: FLOW, baseRevision: 1, stepId: "agent_entry", changes: { label: "Desk" } });
    const view = renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: /Apply 1 draft/ }));
    const dialog = await screen.findByRole("dialog", { name: "Who gets these changes?" });
    expect(within(dialog).getByRole("button", { name: "Just Desk Handset" })).toBeInTheDocument();
    expect(dialog).toHaveTextContent("Hall Handset keeps the applied version. Draft changes move to this phone.");
    expect(within(dialog).getByRole("button", { name: "Desk Handset and Hall Handset" })).toBeInTheDocument();
    expect(dialog).toHaveTextContent("Desk Handset and Hall Handset");
    await user.click(within(dialog).getByRole("button", { name: "Just Desk Handset" }));
    expect(await screen.findByText(/Desk Handset now has its own flow/)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Agent first desk (Desk Handset)" })).toBeInTheDocument();
    expect(screen.queryByText(/Shared with/)).not.toBeInTheDocument();
    const after = await adapter.read();
    if (!after.ok) throw new Error("read");
    const hall = after.snapshot.kits.find((kit) => kit.kitId === HALL);
    const original = after.snapshot.flows.find((flow) => flow.flowId === FLOW);
    expect(hall?.flowId).toBe(FLOW);
    expect(original?.revision).toBe(1);
    view.unmount();
  });

  it("says All 3 phones and names each of them", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    await adapter.saveStepDraft({ flowId: FLOW, baseRevision: 1, stepId: "agent_entry", changes: { label: "Desk" } });
    const read = await adapter.read();
    if (!read.ok) throw new Error("read");
    const desk = read.snapshot.kits.find((kit) => kit.kitId === DESK);
    if (!desk) throw new Error("desk");
    const { snapshotPort } = await import("./support");
    const port = snapshotPort({
      ...read.snapshot,
      flowFork: true,
      kits: [...read.snapshot.kits, { ...desk, kitId: "kit_patio", displayName: "Patio" }],
    });
    port.forkFlow = adapter.forkFlow.bind(adapter);
    renderAt(port, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: /Apply 1 draft/ }));
    const dialog = await screen.findByRole("dialog", { name: "Who gets these changes?" });
    expect(within(dialog).getByRole("button", { name: "All 3 phones" })).toBeInTheDocument();
    expect(dialog).toHaveTextContent("Desk Handset, Hall Handset and Patio");
  });

  it("shows No flow yet and blocks delete of a flow that is in use", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    const read = await adapter.read();
    if (!read.ok) throw new Error("read");
    const desk = read.snapshot.kits[0]!;
    const bare = { ...desk, kitId: "kit_patio", displayName: "Patio", flowId: "flow_missing" };
    const { snapshotPort } = await import("./support");
    renderAt(snapshotPort({ ...read.snapshot, kits: [...read.snapshot.kits, bare], flowFork: true }));
    await user.click(await screen.findByRole("link", { name: "Patio" }));
    await user.click(await screen.findByRole("link", { name: "Flow" }));
    expect(await screen.findByRole("heading", { name: "No flow yet" })).toBeInTheDocument();
    expect(screen.getByText(/This phone isn’t set up yet/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Set up flow" }));
    const sheet = await screen.findByRole("dialog", { name: "Change flow" });
    expect(within(sheet).queryByRole("button", { name: "New flow" })).not.toBeInTheDocument();
    expect(within(sheet).queryByRole("button", { name: "Copy from…" })).not.toBeInTheDocument();
    expect(within(sheet).getByRole("heading", { name: "Household flows" })).toBeInTheDocument();
    expect(within(sheet).queryByRole("button", { name: "Delete" })).not.toBeInTheDocument();
  });

  it("keeps the prompt counter on the constant", async () => {
    renderAt(new SamplePreviewAdapter(), `/phones/${DESK}/flow/steps/agent_entry`);
    expect(await screen.findByText(new RegExp(`/ ${formatCount(AGENT_PROMPT_LIMITS.maxChars)} characters`))).toBeInTheDocument();
    expect(AGENT_PROMPT_LIMITS.maxChars).toBe(30_000);
  });

  it("sends the newest draft revision when Just this phone forks", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    await adapter.saveStepDraft({ flowId: FLOW, baseRevision: 1, stepId: "agent_entry", changes: { label: "Desk" } });
    const spy = vi.spyOn(adapter, "forkFlow");
    renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: /Apply 1 draft/ }));
    await user.click(within(await screen.findByRole("dialog", { name: "Who gets these changes?" })).getByRole("button", { name: "Just Desk Handset" }));
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ sourceFlowId: FLOW, baseRevision: 1, sourceDraftRevision: 2 }));
  });

  it("does not fork an alone phone and never calls with an empty source", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter();
    await adapter.saveAgentPrompt({ flowId: FLOW, baseRevision: 1, stepId: "agent_entry", text: "ALONE-DRAFT-STAYS" });
    const fork = vi.spyOn(adapter, "forkFlow");
    const created = vi.spyOn(adapter, "newPhoneFlow");
    renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: "Change flow" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Change flow" })).getByRole("button", { name: "New flow" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Change what Desk Handset can call?" })).getByRole("button", { name: "Use this flow" }));
    expect(await screen.findByText("Desk Handset now has its own flow.")).toBeInTheDocument();
    expect(fork).not.toHaveBeenCalled();
    expect(created).toHaveBeenCalledWith(expect.objectContaining({ kitId: DESK, expectedFlowId: FLOW }));
    const after = await adapter.read();
    if (!after.ok) throw new Error("read");
    expect(after.snapshot.stepDrafts.some((draft) => draft.changes.promptText === "ALONE-DRAFT-STAYS")).toBe(true);
    expect(after.snapshot.flows.find((flow) => flow.flowId === FLOW)?.revision).toBe(1);
  });

  it("keeps a step label on the definition and on the phone's copy", async () => {
    const adapter = await sharedAdapter();
    await adapter.saveStepDraft({ flowId: FLOW, baseRevision: 1, stepId: "agent_entry", changes: { label: "Front desk v2" } });
    const before = await adapter.read();
    if (!before.ok) throw new Error("read");
    const applied = before.snapshot.flows.find((flow) => flow.flowId === FLOW);
    if (!applied) throw new Error("flow");
    const definition = definitionForFork(applied, before.snapshot.currentDraftByFlowId?.[FLOW], "Labeled");
    expect(definition.steps[0]).toMatchObject({ label: "Front desk v2" });
    const forked = await adapter.forkFlow({
      kitId: DESK,
      sourceFlowId: FLOW,
      baseRevision: 1,
      sourceDraftRevision: before.snapshot.draftRevisionByFlowId?.[FLOW],
      definition,
    });
    expect(forked.ok).toBe(true);
    const after = await adapter.read();
    if (!after.ok) throw new Error("read");
    const copy = after.snapshot.flows.find((flow) => flow.name === "Labeled");
    expect(copy?.steps[0]).toMatchObject({ label: "Front desk v2" });
  });

  it("asks before Copy from changes what the phone can call", async () => {
    const user = userEvent.setup();
    renderAt(new SamplePreviewAdapter({ scenario: "shared" }), `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: "Change flow" }));
    const sheet = await screen.findByRole("dialog", { name: "Change flow" });
    await user.click(within(sheet).getByRole("button", { name: "Copy from…" }));
    await user.click(within(sheet).getByRole("button", { name: "Hall Handset" }));
    const confirm = await screen.findByRole("dialog", { name: "Change what Desk Handset can call?" });
    expect(confirm).toHaveTextContent("Dial targets gained: target_front_desk");
    const use = within(confirm).getByRole("button", { name: "Use this flow" });
    expect(use).toBeDisabled();
    await user.click(within(confirm).getByRole("checkbox", { name: "I confirm this change to what Desk Handset can call." }));
    expect(use).toBeEnabled();
  });

  it("refuses a stale draft lock, an alone phone, and an unknown phone", async () => {
    const shared = await sharedAdapter();
    await shared.saveAgentPrompt({ flowId: FLOW, baseRevision: 1, stepId: "agent_entry", text: "DRAFT-LOCK" });
    const read = await shared.read();
    if (!read.ok) throw new Error("read");
    const applied = read.snapshot.flows.find((flow) => flow.flowId === FLOW);
    if (!applied) throw new Error("flow");
    const stale = await shared.forkFlow({ kitId: DESK, sourceFlowId: FLOW, baseRevision: 1, definition: publishedDefinition(applied, "Stale") });
    expect(stale).toMatchObject({ ok: false, error: "fork_conflict", currentFlowId: FLOW, currentRevision: 1, currentDraftRevision: 2 });
    expect(read.snapshot.stepDrafts.some((draft) => JSON.stringify(draft).includes("DRAFT-LOCK"))).toBe(true);
    const alone = new SamplePreviewAdapter();
    const aloneRead = await alone.read();
    if (!aloneRead.ok) throw new Error("read");
    const aloneFlow = aloneRead.snapshot.flows[0];
    if (!aloneFlow) throw new Error("flow");
    expect(await alone.forkFlow({ kitId: DESK, sourceFlowId: aloneFlow.flowId, baseRevision: aloneFlow.revision, definition: aloneFlow })).toMatchObject({
      ok: false,
      error: "not_shared",
      message: NOT_SHARED_MESSAGE,
    });
    expect(await alone.forkFlow({ kitId: "kit_missing", sourceFlowId: aloneFlow.flowId, baseRevision: 1, definition: aloneFlow })).toMatchObject({
      ok: false,
      error: "not_found",
      message: PHONE_GONE,
    });
  });

  it("keeps the other draft field and refuses the deleted revision number", async () => {
    const adapter = await sharedAdapter();
    await adapter.saveStepDraft({ flowId: FLOW, baseRevision: 1, stepId: "agent_entry", changes: { label: "Front desk v2" } });
    await adapter.saveAgentPrompt({ flowId: FLOW, baseRevision: 1, stepId: "agent_entry", text: "SHARED-PROMPT" });
    const before = await adapter.read();
    if (!before.ok) throw new Error("read");
    const applied = before.snapshot.flows.find((flow) => flow.flowId === FLOW);
    if (!applied) throw new Error("flow");
    const head = before.snapshot.draftRevisionByFlowId?.[FLOW];
    const definition = publishedDefinition(applied, "Prompt only");
    const step = definition.steps[0];
    if (step?.type === "agent") step.promptText = "ONLY-THIS-PHONE";
    const forked = await adapter.forkFlow({
      kitId: DESK,
      sourceFlowId: FLOW,
      baseRevision: 1,
      sourceDraftRevision: head,
      definition,
    });
    expect(forked.ok).toBe(true);
    const after = await adapter.read();
    if (!after.ok) throw new Error("read");
    expect(forked.ok && forked.sharedDraftDiscarded).toBe(true);
    expect(after.snapshot.draftRevisionByFlowId?.[FLOW]).toBe((head ?? 0) + 1);
    expect(after.snapshot.stepDrafts.some((draft) => draft.changes.label === "Front desk v2")).toBe(false);
    expect(after.snapshot.stepDrafts.some((draft) => draft.changes.promptText === "SHARED-PROMPT")).toBe(false);
    const reused = await adapter.saveAgentPrompt({ flowId: FLOW, baseRevision: head ?? 0, stepId: "agent_entry", text: "LATER" });
    expect(reused).toMatchObject({ ok: false, message: expect.stringContaining("Reload to see the drafts") });
    const again = await adapter.saveStepDraft({ flowId: FLOW, baseRevision: 1, stepId: "agent_entry", changes: { label: "Front desk v3" } });
    expect(again.ok).toBe(true);
    const later = await adapter.read();
    if (!later.ok) throw new Error("read");
    expect(later.snapshot.draftRevisionByFlowId?.[FLOW]).toBe((head ?? 0) + 2);
  });

  it("says saved drafts are seen by every phone until they are applied", async () => {
    renderAt(await sharedAdapter(), `/phones/${DESK}/flow`);
    expect(await screen.findByText(DRAFTS_SEEN_BY_EVERY_PHONE)).toBeInTheDocument();
  });

  it("shows only this phone's ring group", async () => {
    renderAt(new SamplePreviewAdapter({ scenario: "shared" }), `/phones/${DESK}/settings`);
    expect(await screen.findByRole("button", { name: "Edit group Front Room" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit group Hall" })).not.toBeInTheDocument();
  });

  it("asks again when the phones that share the flow change", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    await adapter.saveStepDraft({ flowId: FLOW, baseRevision: 1, stepId: "agent_entry", changes: { label: "Desk" } });
    const fork = vi.spyOn(adapter, "forkFlow");
    renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: /Apply 1 draft/ }));
    await screen.findByRole("dialog", { name: "Who gets these changes?" });
    const created = await adapter.createKit({ displayName: "Porch phone", groupId: "group_front_room", flowId: FLOW, adultsOnly: false });
    if (!created.ok) throw new Error(created.message);
    await adapter.assignFlowToKit({ kitId: created.kit.kitId, flowId: FLOW });
    await user.click(screen.getByRole("button", { name: "Just Desk Handset" }));
    const dialog = await screen.findByRole("dialog", { name: "Who gets these changes?" });
    expect(within(dialog).getByText(SHARE_SET_CHANGED)).toBeInTheDocument();
    expect(fork).not.toHaveBeenCalled();
    const apply = vi.spyOn(adapter, "applyFlowDrafts");
    await user.click(within(dialog).getByRole("button", { name: "All 3 phones" }));
    expect(apply).toHaveBeenCalled();
    await expectDialogGone("Who gets these changes?");
  });
});

describe("editor fork", () => {
  it("carries unsaved editor text into Just this phone and shows the toast", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    renderAt(adapter, `/phones/${DESK}/flow/steps/agent_entry`);
    const prompt = await screen.findByLabelText("Agent prompt");
    await user.clear(prompt);
    await user.type(prompt, "UNSAVED-EDITOR-DRAFT");
    await user.click(screen.getByRole("button", { name: "Apply" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Who gets these changes?" })).getByRole("button", { name: "Just Desk Handset" }));
    expect(await screen.findByText("Desk Handset now has its own flow.")).toBeInTheDocument();
    const after = await adapter.read();
    if (!after.ok) throw new Error("read");
    expect(JSON.stringify(after.snapshot.flows)).toContain("UNSAVED-EDITOR-DRAFT");
  });

  it("saves unsaved edits before All phones opens the apply dialog", async () => {
    const user = userEvent.setup();
    renderAt(await sharedAdapter(), `/phones/${DESK}/flow/steps/agent_entry`);
    const label = await screen.findByLabelText("Step label");
    await user.type(label, "Lobby line");
    await user.click(screen.getByRole("button", { name: "Apply" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Who gets these changes?" })).getByRole("button", { name: "Desk Handset and Hall Handset" }));
    expect(await screen.findByRole("dialog", { name: "Who gets these changes?" })).toBeInTheDocument();
    expect(screen.getByText(/Draft label: Lobby line/)).toBeInTheDocument();
  });
});

describe("fork definition is the current draft", () => {
  const ALL = "flow_schema_all_steps";

  async function sharedAllSteps() {
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    expect((await adapter.assignFlowToKit({ kitId: DESK, flowId: ALL })).ok).toBe(true);
    expect((await adapter.assignFlowToKit({ kitId: HALL, flowId: ALL })).ok).toBe(true);
    expect((await adapter.saveStepDraft({ flowId: ALL, baseRevision: 1, stepId: "play_notice", changes: { label: "Other step edit" } })).ok).toBe(true);
    adapter.setPendingRenameForTest(ALL, "Renamed flow");
    return adapter;
  }

  it("puts another step's saved edit and a pending rename in the flow page fork", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAllSteps();
    const fork = vi.spyOn(adapter, "forkFlow");
    renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: /Apply 1 draft/ }));
    await user.click(within(await screen.findByRole("dialog", { name: "Who gets these changes?" })).getByRole("button", { name: "Just Desk Handset" }));
    expect(fork).toHaveBeenCalled();
    const definition = fork.mock.calls[0]?.[0].definition;
    expect(definition?.name).toBe("Renamed flow (Desk Handset)");
    expect(definition?.steps.find((step) => step.id === "play_notice")).toMatchObject({ label: "Other step edit" });
  });

  it("adds unsaved editor text on top of the current draft", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAllSteps();
    const fork = vi.spyOn(adapter, "forkFlow");
    renderAt(adapter, `/phones/${DESK}/flow/steps/agent_entry`);
    const prompt = await screen.findByLabelText("Agent prompt");
    await user.clear(prompt);
    await user.type(prompt, "UNSAVED-ON-DRAFT");
    await user.click(screen.getByRole("button", { name: "Apply" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Who gets these changes?" })).getByRole("button", { name: "Just Desk Handset" }));
    const definition = fork.mock.calls[0]?.[0].definition;
    expect(definition?.name).toBe("Renamed flow (Desk Handset)");
    expect(definition?.steps.find((step) => step.id === "play_notice")).toMatchObject({ label: "Other step edit" });
    expect(definition?.steps.find((step) => step.id === "agent_entry")).toMatchObject({ promptText: "UNSAVED-ON-DRAFT" });
  });

  it("says unsaved shared changes were moved when sharedDraftDiscarded is true, and stays quiet when it is false", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    await adapter.saveStepDraft({ flowId: FLOW, baseRevision: 1, stepId: "agent_entry", changes: { label: "Desk" } });
    vi.spyOn(adapter, "forkFlow").mockResolvedValue({
      ok: true,
      flowId: "flow_moved",
      revision: 1,
      kitId: DESK,
      sharedDraftDiscarded: true,
      message: "moved",
    });
    const view = renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: /Apply 1 draft/ }));
    await user.click(within(await screen.findByRole("dialog", { name: "Who gets these changes?" })).getByRole("button", { name: "Just Desk Handset" }));
    expect(await screen.findByText("Desk Handset now has its own flow. Draft changes to the shared flow moved to Desk Handset.")).toBeInTheDocument();
    view.unmount();
    vi.spyOn(adapter, "forkFlow").mockResolvedValue({
      ok: true,
      flowId: "flow_kept",
      revision: 1,
      kitId: DESK,
      sharedDraftDiscarded: false,
      message: "kept",
    });
    renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: /Apply 1 draft/ }));
    await user.click(within(await screen.findByRole("dialog", { name: "Who gets these changes?" })).getByRole("button", { name: "Just Desk Handset" }));
    const toast = await screen.findByText(/Desk Handset now has its own flow/);
    expect(toast.textContent).toBe("Desk Handset now has its own flow.");
  });
});

describe("fork too large and the shared name", () => {
  it("refuses a definition over 261,888 bytes and leaves the shared flow", async () => {
    const adapter = await sharedAdapter();
    const before = await adapter.read();
    if (!before.ok) throw new Error("read");
    const applied = before.snapshot.flows.find((flow) => flow.flowId === FLOW);
    if (!applied) throw new Error("flow");
    const definition = publishedDefinition(applied, "n".repeat(FLOW_DEFINITION_MAX_BYTES));
    const result = await adapter.forkFlow({ kitId: DESK, sourceFlowId: FLOW, baseRevision: applied.revision, definition });
    expect(result).toEqual({ ok: false, error: "flow_too_large", message: FORK_TOO_LARGE });
    const after = await adapter.read();
    if (!after.ok) throw new Error("read");
    expect(after.snapshot.kits.find((kit) => kit.kitId === DESK)?.flowId).toBe(FLOW);
    expect(after.snapshot.flows.find((flow) => flow.flowId === FLOW)?.name).toBe(applied.name);
  });

  it("keeps the shared flow's name when the copy is named for this phone", async () => {
    const adapter = await sharedAdapter();
    await adapter.saveStepDraft({ flowId: FLOW, baseRevision: 1, stepId: "agent_entry", changes: { label: "Kept" } });
    const before = await adapter.read();
    if (!before.ok) throw new Error("read");
    const applied = before.snapshot.flows.find((flow) => flow.flowId === FLOW);
    if (!applied) throw new Error("flow");
    const definition = publishedDefinition(applied, "Hallway only");
    expect(definition.name).toBe("Hallway only");
    const forked = await adapter.forkFlow({
      kitId: DESK,
      sourceFlowId: FLOW,
      baseRevision: applied.revision,
      sourceDraftRevision: before.snapshot.draftRevisionByFlowId?.[FLOW],
      definition,
    });
    expect(forked.ok).toBe(true);
    const after = await adapter.read();
    if (!after.ok) throw new Error("read");
    expect(after.snapshot.flows.find((flow) => flow.flowId === FLOW)?.name).toBe(applied.name);
    expect(after.snapshot.flows.find((flow) => flow.name === "Hallway only")).toBeTruthy();
    expect(after.snapshot.stepDrafts.some((draft) => draft.flowId === FLOW && draft.changes.label === "Kept")).toBe(false);
    expect(forked.ok && forked.sharedDraftDiscarded).toBe(true);
  });

  it("says a Just this phone copy is too large and keeps the editor text", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    vi.spyOn(adapter, "forkFlow").mockResolvedValue({ ok: false, error: "flow_too_large", message: FORK_TOO_LARGE });
    renderAt(adapter, `/phones/${DESK}/flow/steps/agent_entry`);
    const prompt = await screen.findByLabelText("Agent prompt");
    await user.clear(prompt);
    await user.type(prompt, "KEEP-THIS-EDIT");
    await user.click(screen.getByRole("button", { name: "Apply" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Who gets these changes?" })).getByRole("button", { name: "Just Desk Handset" }));
    const dialog = await screen.findByRole("dialog", { name: "Who gets these changes?" });
    await expectRefusalThenClose(dialog, FORK_TOO_LARGE, "Cancel");
    expect(screen.getByLabelText("Agent prompt")).toHaveValue("KEEP-THIS-EDIT");
    expect(screen.getByRole("heading", { name: /Agent step/ })).toBeInTheDocument();
  });

  it("says a Just this phone copy is too large on the flow page and does not leave", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    await adapter.saveStepDraft({ flowId: FLOW, baseRevision: 1, stepId: "agent_entry", changes: { label: "Desk" } });
    vi.spyOn(adapter, "forkFlow").mockResolvedValue({ ok: false, error: "flow_too_large", message: FORK_TOO_LARGE });
    renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: /Apply 1 draft/ }));
    await user.click(within(await screen.findByRole("dialog", { name: "Who gets these changes?" })).getByRole("button", { name: "Just Desk Handset" }));
    const dialog = await screen.findByRole("dialog", { name: "Who gets these changes?" });
    expect(within(dialog).getByRole("button", { name: "Just Desk Handset" })).toBeDisabled();
    await expectRefusalThenClose(dialog, FORK_TOO_LARGE, "Cancel", { staysOnPage: true });
    expect(screen.getByRole("heading", { level: 2, name: "Agent first desk" })).toBeInTheDocument();
    expect(screen.queryByText("Desk Handset now has its own flow.")).not.toBeInTheDocument();
  });

  it("says the shared flow is too large to split, and keeps the editor text", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    vi.spyOn(adapter, "forkFlow").mockResolvedValue({ ok: false, error: "flow_too_large", message: SHARED_FORK_TOO_LARGE });
    renderAt(adapter, `/phones/${DESK}/flow/steps/agent_entry`);
    const prompt = await screen.findByLabelText("Agent prompt");
    await user.clear(prompt);
    await user.type(prompt, "KEEP-THIS-EDIT");
    await user.click(screen.getByRole("button", { name: "Apply" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Who gets these changes?" })).getByRole("button", { name: "Just Desk Handset" }));
    const dialog = await screen.findByRole("dialog", { name: "Who gets these changes?" });
    expect(within(dialog).getByRole("button", { name: "Just Desk Handset" })).toBeDisabled();
    await expectRefusalThenClose(dialog, SHARED_FORK_TOO_LARGE, "Cancel");
    expect(screen.getByLabelText("Agent prompt")).toHaveValue("KEEP-THIS-EDIT");
  });

  it("says the shared flow is too large to split on the flow page and does not leave", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    await adapter.saveStepDraft({ flowId: FLOW, baseRevision: 1, stepId: "agent_entry", changes: { label: "Desk" } });
    vi.spyOn(adapter, "forkFlow").mockResolvedValue({ ok: false, error: "flow_too_large", message: SHARED_FORK_TOO_LARGE });
    renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: /Apply 1 draft/ }));
    await user.click(within(await screen.findByRole("dialog", { name: "Who gets these changes?" })).getByRole("button", { name: "Just Desk Handset" }));
    const dialog = await screen.findByRole("dialog", { name: "Who gets these changes?" });
    expect(within(dialog).getByRole("button", { name: "Just Desk Handset" })).toBeDisabled();
    await expectRefusalThenClose(dialog, SHARED_FORK_TOO_LARGE, "Cancel", { staysOnPage: true });
    expect(screen.getByRole("heading", { level: 2, name: "Agent first desk" })).toBeInTheDocument();
    expect(screen.getByText(/Draft label: Desk/)).toBeInTheDocument();
  });
});

describe("a new flow for this phone", () => {
  const ALL = "flow_schema_all_steps";

  it("leaves the shared drafts in place after Copy from and after New flow", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    expect((await adapter.saveAgentPrompt({ flowId: FLOW, baseRevision: 1, stepId: "agent_entry", text: "SHARED-STAYS" })).ok).toBe(true);
    const created = vi.spyOn(adapter, "newPhoneFlow");
    const fork = vi.spyOn(adapter, "forkFlow");
    const view = renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: "Change flow" }));
    let sheet = await screen.findByRole("dialog", { name: "Change flow" });
    await user.click(within(sheet).getByRole("button", { name: "Copy from…" }));
    await user.click(within(sheet).getByRole("button", { name: "Hall Handset" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Change what Desk Handset can call?" })).getByRole("button", { name: "Use this flow" }));
    expect(await screen.findByText("Desk Handset now has its own flow.")).toBeInTheDocument();
    expect(fork).not.toHaveBeenCalled();
    expect(created).toHaveBeenCalledWith(expect.objectContaining({ kitId: DESK, expectedFlowId: FLOW }));
    view.unmount();
    created.mockClear();
    renderAt(adapter, `/phones/${HALL}/flow`);
    await user.click(await screen.findByRole("button", { name: "Change flow" }));
    sheet = await screen.findByRole("dialog", { name: "Change flow" });
    await user.click(within(sheet).getByRole("button", { name: "New flow" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Change what Hall Handset can call?" })).getByRole("button", { name: "Use this flow" }));
    expect(await screen.findByText("Hall Handset now has its own flow.")).toBeInTheDocument();
    expect(fork).not.toHaveBeenCalled();
    const after = await adapter.read();
    if (!after.ok) throw new Error("read");
    expect(after.snapshot.stepDrafts.some((draft) => draft.flowId === FLOW && draft.changes.promptText === "SHARED-STAYS")).toBe(true);
    expect(after.snapshot.flows.find((flow) => flow.flowId === FLOW)?.revision).toBe(1);
  });

  it("copies step labels and keeps the dial confirmation", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    const read = await adapter.read();
    if (!read.ok) throw new Error("read");
    const { snapshotPort } = await import("./support");
    const port = snapshotPort({
      ...read.snapshot,
      stepAnnotations: read.snapshot.stepAnnotations.map((item) =>
        item.flowId === FLOW ? { ...item, steps: { ...item.steps, agent_entry: { label: "Copied label" } } } : item,
      ),
    });
    const created = vi.fn().mockResolvedValue({ ok: true, flowId: "flow_labeled", revision: 1 as const, kitId: DESK, message: "ok" });
    port.newPhoneFlow = created;
    renderAt(port, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: "Change flow" }));
    const sheet = await screen.findByRole("dialog", { name: "Change flow" });
    await user.click(within(sheet).getByRole("button", { name: "Copy from…" }));
    await user.click(within(sheet).getByRole("button", { name: "Hall Handset" }));
    const confirm = await screen.findByRole("dialog", { name: "Change what Desk Handset can call?" });
    expect(within(confirm).getByRole("button", { name: "Use this flow" })).toBeEnabled();
    await user.click(within(confirm).getByRole("button", { name: "Use this flow" }));
    const definition = created.mock.calls[0]?.[0].definition;
    expect(definition?.steps.find((step: { id: string }) => step.id === "agent_entry")).toMatchObject({ label: "Copied label" });
  });

  it("posts a self-contained definition, with the prompt and label inline", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    const read = await adapter.read();
    if (!read.ok) throw new Error("read");
    const source = read.snapshot.flows.find((flow) => flow.flowId === FLOW);
    if (!source) throw new Error("flow");
    const stripped = {
      ...source,
      steps: source.steps.map((step) => {
        if (step.type !== "agent") return step;
        const { promptText: _omit, ...rest } = step;
        return rest;
      }),
    };
    expect(JSON.stringify(stripped)).not.toContain("SELF-CONTAINED-PROMPT");
    const { snapshotPort } = await import("./support");
    const port = snapshotPort({
      ...read.snapshot,
      flows: read.snapshot.flows.map((flow) => (flow.flowId === FLOW ? stripped : flow)),
      prompts: [{ promptId: "prompt_adult_desk", text: "SELF-CONTAINED-PROMPT", authority: "inert_data_not_operator_authorization", sourcePath: null }],
      stepAnnotations: read.snapshot.stepAnnotations.map((item) =>
        item.flowId === FLOW ? { ...item, steps: { ...item.steps, agent_entry: { label: "Inline label" } } } : item,
      ),
    });
    const created = vi.fn().mockResolvedValue({ ok: true, flowId: "flow_inline", revision: 1 as const, kitId: DESK, message: "ok" });
    port.newPhoneFlow = created;
    renderAt(port, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: "Change flow" }));
    const sheet = await screen.findByRole("dialog", { name: "Change flow" });
    await user.click(within(sheet).getByRole("button", { name: "Copy from…" }));
    await user.click(within(sheet).getByRole("button", { name: "Hall Handset" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Change what Desk Handset can call?" })).getByRole("button", { name: "Use this flow" }));
    const definition = created.mock.calls[0]?.[0].definition;
    const step = definition?.steps.find((item: { id: string }) => item.id === "agent_entry");
    expect(step).toMatchObject({ label: "Inline label", promptText: "SELF-CONTAINED-PROMPT" });
    expect(JSON.stringify(definition)).toContain("SELF-CONTAINED-PROMPT");
    expect(JSON.stringify(definition)).toContain("Inline label");
  });

  it("shows a mint failure after Copy from gets the same flow conflict twice and does not reload", async () => {
    const seen = await copyConflict("same");
    expect(seen.posts).toHaveLength(2);
    expect(seen.posts[0]?.body).toEqual(seen.posts[1]?.body);
    expect(seen.posts[0]?.body).toMatchObject({ expectedFlowId: FLOW });
    const confirm = await screen.findByRole("dialog", { name: "Change what Desk Handset can call?" });
    expect(within(confirm).queryByText(CONFLICT_MESSAGE)).not.toBeInTheDocument();
    expect(seen.reads).toHaveBeenCalledTimes(seen.readsBefore);
    await expectRefusalThenClose(confirm, NEW_FLOW_MINT_FAILED, "Keep current flow");
    expect(seen.reads).toHaveBeenCalledTimes(seen.readsBefore);
  });

  it("reloads when Copy from finds the phone on a different flow", async () => {
    const seen = await copyConflict("other");
    expect(seen.posts).toHaveLength(1);
    const confirm = await screen.findByRole("dialog", { name: "Change what Desk Handset can call?" });
    expect(seen.reads).toHaveBeenCalledTimes(seen.readsBefore + 1);
    await expectRefusalThenClose(confirm, PHONE_ON_ANOTHER, "Keep current flow");
    expect(seen.reads).toHaveBeenCalledTimes(seen.readsBefore + 1);
  });

  it("reloads when Copy from finds the phone has no flow", async () => {
    const seen = await copyConflict("none");
    expect(seen.posts).toHaveLength(1);
    const confirm = await screen.findByRole("dialog", { name: "Change what Desk Handset can call?" });
    expect(await within(confirm).findByText(PHONE_HAS_NO_FLOW)).toBeInTheDocument();
    expect(seen.reads).toHaveBeenCalledTimes(seen.readsBefore + 1);
  });

  it("hides Copy from and New flow when flowFork is absent and does not call", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    const read = await adapter.read();
    if (!read.ok) throw new Error("read");
    const { flowFork: _omit, ...withoutFork } = read.snapshot;
    const { snapshotPort } = await import("./support");
    const created = vi.fn();
    const port = snapshotPort(withoutFork);
    port.newPhoneFlow = created;
    renderAt(port, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: "Change flow" }));
    const sheet = await screen.findByRole("dialog", { name: "Change flow" });
    expect(within(sheet).queryByRole("button", { name: "New flow" })).not.toBeInTheDocument();
    expect(within(sheet).queryByRole("button", { name: "Copy from…" })).not.toBeInTheDocument();
    expect(within(sheet).getByText(FORK_UNAVAILABLE)).toBeInTheDocument();
    expect(within(sheet).queryByRole("button", { name: "Delete" })).not.toBeInTheDocument();
    expect(within(sheet).getByRole("heading", { name: "Household flows" })).toBeInTheDocument();
    expect(created).not.toHaveBeenCalled();
  });

  it("shows a copy failure inside the open dialog", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    vi.spyOn(adapter, "newPhoneFlow").mockResolvedValue({ ok: false, error: "not_found", message: PHONE_GONE });
    const reads = vi.spyOn(adapter, "read");
    renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: "Change flow" }));
    const sheet = await screen.findByRole("dialog", { name: "Change flow" });
    await user.click(within(sheet).getByRole("button", { name: "New flow" }));
    const confirm = await screen.findByRole("dialog", { name: "Change what Desk Handset can call?" });
    const before = reads.mock.calls.length;
    await user.click(within(confirm).getByRole("button", { name: "Use this flow" }));
    expect(within(confirm).queryByRole("link", { name: "Apply" })).not.toBeInTheDocument();
    expect(reads.mock.calls.length).toBeGreaterThan(before);
    const reloaded = reads.mock.calls.length;
    await expectRefusalThenClose(confirm, PHONE_GONE, "Keep current flow");
    expect(reads.mock.calls.length).toBe(reloaded);
  });

  it("maps fork_conflict, not_found, flowErrors, and flow_too_large, and an alone draft still succeeds", async () => {
    const alone = new SamplePreviewAdapter();
    expect((await alone.saveAgentPrompt({ flowId: FLOW, baseRevision: 1, stepId: "agent_entry", text: "ALONE-DRAFT" })).ok).toBe(true);
    const read = await alone.read();
    if (!read.ok) throw new Error("read");
    const applied = read.snapshot.flows[0];
    if (!applied) throw new Error("flow");
    const made = await alone.newPhoneFlow({ kitId: DESK, expectedFlowId: FLOW, definition: publishedDefinition(applied, "Next") });
    expect(made).toMatchObject({ ok: true, revision: 1, kitId: DESK });
    const stayed = await alone.read();
    if (!stayed.ok) throw new Error("read");
    expect(stayed.snapshot.stepDrafts.some((draft) => draft.changes.promptText === "ALONE-DRAFT")).toBe(true);
    expect(await alone.newPhoneFlow({ kitId: DESK, expectedFlowId: FLOW, definition: applied })).toMatchObject({
      ok: false,
      error: "fork_conflict",
      message: PHONE_ON_ANOTHER,
    });
    expect(await alone.newPhoneFlow({ kitId: "kit_missing", expectedFlowId: FLOW, definition: applied })).toMatchObject({
      ok: false,
      error: "not_found",
      message: PHONE_GONE,
    });
    const emergency = structuredClone(applied);
    emergency.steps = [{ id: "out", type: "dial", targetId: "emergency_line", timeoutMs: 5000, onAnswerStepId: null, onNoAnswerStepId: null }];
    emergency.entryStepId = "out";
    const refused = await alone.newPhoneFlow({ kitId: DESK, expectedFlowId: stayed.snapshot.kits[0]?.flowId ?? "", definition: emergency });
    expect(refused).toEqual({ ok: false, error: "invalid_message", message: NEW_FLOW_REFUSED });
    expect(refused.ok ? "" : refused.message).not.toContain("emergency_not_configurable_in_flow");
    const huge = publishedDefinition(applied, "Next copy");
    const labeled = huge.steps[0] as { label?: string } | undefined;
    if (labeled) labeled.label = "n".repeat(FLOW_DEFINITION_MAX_BYTES);
    expect(await alone.newPhoneFlow({ kitId: DESK, expectedFlowId: stayed.snapshot.kits[0]?.flowId ?? "", definition: huge })).toEqual({
      ok: false,
      error: "flow_too_large",
      message: COPY_TOO_LARGE,
    });
    expect(PHONE_HAS_NO_FLOW).toContain("no flow now");
  });

  it("starts New flow from the seeded flow and hides Delete only for that flow", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    expect((await adapter.assignFlowToKit({ kitId: DESK, flowId: ALL })).ok).toBe(true);
    expect((await adapter.assignFlowToKit({ kitId: HALL, flowId: ALL })).ok).toBe(true);
    const read = await adapter.read();
    if (!read.ok) throw new Error("read");
    const seeded = read.snapshot.flows.find((flow) => flow.flowId === FLOW);
    if (!seeded) throw new Error("seed");
    const { snapshotPort } = await import("./support");
    const port = snapshotPort({
      ...read.snapshot,
      flows: [...read.snapshot.flows, { ...seeded, flowId: "flow_spare", name: "Spare flow" }],
    });
    const created = vi.fn().mockResolvedValue({ ok: true, flowId: "flow_made", revision: 1 as const, kitId: HALL, message: "ok" });
    port.newPhoneFlow = created;
    port.deleteFlow = vi.fn();
    renderAt(port, `/phones/${HALL}/flow`);
    await user.click(await screen.findByRole("button", { name: "Change flow" }));
    const sheet = await screen.findByRole("dialog", { name: "Change flow" });
    const unused = within(sheet).getByRole("heading", { name: "Not on any phone" }).parentElement;
    if (!unused) throw new Error("unused");
    expect(within(unused).getByText("Agent first desk")).toBeInTheDocument();
    expect(within(unused).getByText("Spare flow")).toBeInTheDocument();
    expect(within(unused).getAllByRole("button", { name: "Delete" })).toHaveLength(1);
    await user.click(within(sheet).getByRole("button", { name: "New flow" }));
    const confirm = await screen.findByRole("dialog", { name: "Change what Hall Handset can call?" });
    const box = within(confirm).queryByRole("checkbox");
    if (box) await user.click(box);
    await user.click(within(confirm).getByRole("button", { name: "Use this flow" }));
    expect(created.mock.calls[0]?.[0].definition.name).toMatch(/^Agent first desk/);
    expect(created.mock.calls[0]?.[0].definition.name).not.toContain("Schema sample");
  });
});

describe("fork guards", () => {
  it("sends the draft head when no step draft is listed, and refuses a prompt on a branch", () => {
    expect(pendingSourceDraftRevision([], { [FLOW]: 3 }, FLOW, 1)).toEqual({ pending: true, revision: 3 });
    expect(pendingSourceDraftRevision([], { [FLOW]: 1 }, FLOW, 1)).toEqual({ pending: false });
    expect(forkDropsEdits({ id: "menu_branch", type: "branch", on: "gather_result", cases: [], defaultStepId: "menu_branch" }, { stepId: "menu_branch", text: "nope" })).toBe(true);
    expect(forkDropsEdits({ id: "agent_entry", type: "agent", promptId: "prompt_adult_desk", maxDurationMs: 1, nextStepId: null }, { stepId: "agent_entry", text: "ok", label: "Desk" })).toBe(false);
    expect(EDITS_NOT_INCLUDED).toContain("Nothing was changed");
  });

  it("locks Just this phone to the draft the editor showed", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    expect((await adapter.saveAgentPrompt({ flowId: FLOW, baseRevision: 1, stepId: "agent_entry", text: "SHOWN-PROMPT" })).ok).toBe(true);
    const real = adapter.read.bind(adapter);
    let reads = 0;
    vi.spyOn(adapter, "read").mockImplementation(async (options) => {
      const result = await real(options);
      reads += 1;
      if (reads > 1 && result.ok) {
        const draft = result.snapshot.currentDraftByFlowId?.[FLOW];
        if (!draft) return result;
        const copy = structuredClone(draft);
        const step = copy.steps.find((item) => item.id === "agent_entry");
        if (step?.type === "agent") step.promptText = "FRESH-ONLY";
        return { ok: true, snapshot: { ...result.snapshot, currentDraftByFlowId: { [FLOW]: copy } } };
      }
      return result;
    });
    const fork = vi.spyOn(adapter, "forkFlow");
    renderAt(adapter, `/phones/${DESK}/flow/steps/agent_entry`);
    await user.click(await screen.findByRole("button", { name: "Apply" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Who gets these changes?" })).getByRole("button", { name: "Just Desk Handset" }));
    expect(fork).toHaveBeenCalledWith(expect.objectContaining({ sourceDraftRevision: 2 }));
    expect(JSON.stringify(fork.mock.calls[0]?.[0].definition)).toContain("SHOWN-PROMPT");
    expect(JSON.stringify(fork.mock.calls[0]?.[0].definition)).not.toContain("FRESH-ONLY");
  });

  it("stops when a newer draft arrives and does not send the fresh lock", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    expect((await adapter.saveStepDraft({ flowId: FLOW, baseRevision: 1, stepId: "agent_entry", changes: { label: "Shown" } })).ok).toBe(true);
    const real = adapter.read.bind(adapter);
    let reads = 0;
    vi.spyOn(adapter, "read").mockImplementation(async (options) => {
      const result = await real(options);
      reads += 1;
      if (reads > 1 && result.ok) {
        return { ok: true, snapshot: { ...result.snapshot, draftRevisionByFlowId: { ...result.snapshot.draftRevisionByFlowId, [FLOW]: 9 } } };
      }
      return result;
    });
    const fork = vi.spyOn(adapter, "forkFlow");
    renderAt(adapter, `/phones/${DESK}/flow/steps/agent_entry`);
    await user.click(await screen.findByRole("button", { name: "Apply" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Who gets these changes?" })).getByRole("button", { name: "Just Desk Handset" }));
    expect(fork).not.toHaveBeenCalled();
    expect(await screen.findByText(/A newer draft is on the Worker/)).toBeInTheDocument();
  });

  it("says the flow was applied somewhere else", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    expect((await adapter.saveStepDraft({ flowId: FLOW, baseRevision: 1, stepId: "agent_entry", changes: { label: "Shown" } })).ok).toBe(true);
    const real = adapter.read.bind(adapter);
    let reads = 0;
    vi.spyOn(adapter, "read").mockImplementation(async (options) => {
      const result = await real(options);
      reads += 1;
      if (reads > 1 && result.ok) {
        const heads = { ...result.snapshot.draftRevisionByFlowId };
        delete heads[FLOW];
        return { ok: true, snapshot: { ...result.snapshot, draftRevisionByFlowId: heads } };
      }
      return result;
    });
    const fork = vi.spyOn(adapter, "forkFlow");
    renderAt(adapter, `/phones/${DESK}/flow/steps/agent_entry`);
    await user.click(await screen.findByRole("button", { name: "Apply" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Who gets these changes?" })).getByRole("button", { name: "Just Desk Handset" }));
    const dialog = await screen.findByRole("dialog", { name: "Who gets these changes?" });
    expect(fork).not.toHaveBeenCalled();
    expect(within(dialog).getByRole("alert")).toHaveTextContent("The flow was applied somewhere else. Reload to see it. Nothing was changed.");
    expect(within(dialog).queryByText(/A newer draft is on the Worker/)).not.toBeInTheDocument();
  });

  it("sends the hidden draft head from the editor", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    const read = await adapter.read();
    if (!read.ok) throw new Error("read");
    const { snapshotPort } = await import("./support");
    const port = snapshotPort({ ...read.snapshot, stepDrafts: [], currentDraftByFlowId: {}, draftRevisionByFlowId: { [FLOW]: 4 } });
    const fork = vi.fn().mockResolvedValue({ ok: true, flowId: "flow_hidden", revision: 1 as const, kitId: DESK, sharedDraftDiscarded: false, message: "ok" });
    port.forkFlow = fork;
    renderAt(port, `/phones/${DESK}/flow/steps/agent_entry`);
    await user.click(await screen.findByRole("button", { name: "Apply" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Who gets these changes?" })).getByRole("button", { name: "Just Desk Handset" }));
    expect(fork).toHaveBeenCalledWith(expect.objectContaining({ sourceDraftRevision: 4 }));
  });

  it("asks again in the editor when the phones that share the flow change", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    const fork = vi.spyOn(adapter, "forkFlow");
    renderAt(adapter, `/phones/${DESK}/flow/steps/agent_entry`);
    await user.click(await screen.findByRole("button", { name: "Apply" }));
    await screen.findByRole("dialog", { name: "Who gets these changes?" });
    const created = await adapter.createKit({ displayName: "Porch phone", groupId: "group_front_room", flowId: FLOW, adultsOnly: false });
    if (!created.ok) throw new Error(created.message);
    await adapter.assignFlowToKit({ kitId: created.kit.kitId, flowId: FLOW });
    await user.click(screen.getByRole("button", { name: "Just Desk Handset" }));
    const dialog = await screen.findByRole("dialog", { name: "Who gets these changes?" });
    expect(fork).not.toHaveBeenCalled();
    await expectRefusalThenClose(dialog, SHARE_SET_CHANGED, "Cancel");
  });

  it("does not retry a draft the screen has not shown", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    expect((await adapter.saveStepDraft({ flowId: FLOW, baseRevision: 1, stepId: "agent_entry", changes: { label: "Shown" } })).ok).toBe(true);
    vi.spyOn(adapter, "forkFlow").mockResolvedValue({
      ok: false,
      error: "fork_conflict",
      message: "stale",
      currentFlowId: FLOW,
      currentRevision: 1,
      currentDraftRevision: 9,
    });
    renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: /Apply 1 draft/ }));
    await user.click(within(await screen.findByRole("dialog", { name: "Who gets these changes?" })).getByRole("button", { name: "Just Desk Handset" }));
    expect(await screen.findByText(/A newer draft is on the Worker/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
  });

  it("stops Apply when a newer draft arrives and keeps the draft that was shown", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    expect((await adapter.saveStepDraft({ flowId: FLOW, baseRevision: 1, stepId: "agent_entry", changes: { label: "Shown" } })).ok).toBe(true);
    const real = adapter.read.bind(adapter);
    vi.spyOn(adapter, "read").mockImplementation(async (options) => {
      const result = await real(options);
      if (options?.keepShownDraft && result.ok) {
        return { ok: true, snapshot: { ...result.snapshot, draftRevisionByFlowId: { ...result.snapshot.draftRevisionByFlowId, [FLOW]: 9 } } };
      }
      return result;
    });
    const fork = vi.spyOn(adapter, "forkFlow");
    const apply = vi.spyOn(adapter, "applyFlowDrafts");
    renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: /Apply 1 draft/ }));
    await user.click(within(await screen.findByRole("dialog", { name: "Who gets these changes?" })).getByRole("button", { name: "Just Desk Handset" }));
    expect(await screen.findByText(/The drafts changed after this page loaded them/)).toBeInTheDocument();
    expect(fork).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /Apply 1 draft/, hidden: true })).toBeInTheDocument();
  });

  it("puts an unsaved step label into Just this phone", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    const fork = vi.spyOn(adapter, "forkFlow");
    renderAt(adapter, `/phones/${DESK}/flow/steps/agent_entry`);
    const label = await screen.findByLabelText("Step label");
    await user.type(label, "Porch label");
    await user.click(screen.getByRole("button", { name: "Apply" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Who gets these changes?" })).getByRole("button", { name: "Just Desk Handset" }));
    const definition = fork.mock.calls[0]?.[0].definition;
    expect(definition?.steps.find((step) => step.id === "agent_entry")).toMatchObject({ label: "Porch label" });
  });
});

describe("recheck 2", () => {
  function agentStep(label?: string, next: string | null = null) {
    return {
      id: "agent_entry",
      type: "agent" as const,
      ...(label ? { label } : {}),
      promptId: "prompt_adult_desk",
      maxDurationMs: 300000,
      nextStepId: next,
    };
  }

  function liveDashboard(flows: { flowId: string; applied: Record<string, unknown>; draft: Record<string, unknown> | null }[]) {
    const posts: { path: string; body: unknown }[] = [];
    const assignment = (flowId: string, entryStepId: string) => ({ flowId, revision: 1, entryStepId, entryType: "agent" });
    const fetchImpl: typeof fetch = async (input, init) => {
      const path = String(input);
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
      if (method === "GET" && path === "/v0/dashboard") {
        return json(200, {
          contractVersion: "v0.2",
          contractRevision: 7,
          flowFork: true,
          promptEditing: true,
          groups: [{ groupId: "group_front_room", displayName: "Front Room", ringPolicy: "one_idle_kit", kitCount: 2 }],
          kits: [
            {
              kitId: DESK,
              displayName: "Desk Handset",
              groupId: "group_front_room",
              assignment: assignment(FLOW, "agent_entry"),
              presence: { presence: "never_observed" },
            },
            {
              kitId: HALL,
              displayName: "Hall Handset",
              groupId: "group_front_room",
              assignment: assignment(FLOW, "agent_entry"),
              presence: { presence: "never_observed" },
            },
          ],
          flows,
          prompts: [{ promptId: "prompt_adult_desk", text: "Desk prompt." }],
          readiness: buildReadiness({ secretPresent: false, kitOptedIn: false, modelSetting: "gemini-3.8-live" }),
        });
      }
      if (method === "POST" && (path.endsWith("/flow/fork") || path.endsWith("/flow/new"))) {
        posts.push({ path, body });
        return json(201, { flowId: "flow_made", revision: 1, kitId: DESK, sharedDraftDiscarded: false });
      }
      return json(404, { error: "not_found" });
    };
    return { posts, port: new WorkerHttpAdapter({ fetchImpl }) };
  }

  it("refuses an unreadable draft on Just this phone", async () => {
    const user = userEvent.setup();
    const applied = {
      schemaVersion: "v0",
      flowId: FLOW,
      name: "Agent first desk",
      revision: 1,
      entryStepId: "agent_entry",
      steps: [agentStep("Front desk")],
    };
    const draft = {
      ...applied,
      revision: 2,
      steps: [
        agentStep("Front desk"),
        { id: "out", type: "dial", targetId: "UNSEEN-DIAL-TARGET", timeoutMs: 5000, onAnswerStepId: null, onNoAnswerStepId: null },
      ],
    };
    const { posts, port } = liveDashboard([{ flowId: FLOW, applied, draft }]);
    const read = await port.read();
    if (!read.ok) throw new Error(read.message);
    expect(read.snapshot.unreadableDraftFlowIds).toContain(FLOW);
    expect(JSON.stringify(read.snapshot.currentDraftByFlowId?.[FLOW])).toContain("UNSEEN-DIAL-TARGET");
    renderAt(port, `/phones/${DESK}/flow/steps/agent_entry`);
    await screen.findByRole("button", { name: "Apply" });
    expect(screen.queryByText("UNSEEN-DIAL-TARGET")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Apply" }));
    const dialog = await screen.findByRole("dialog", { name: "Who gets these changes?" });
    await user.click(within(dialog).getByRole("button", { name: "Just Desk Handset" }));
    expect(posts).toEqual([]);
    expect(JSON.stringify(posts)).not.toContain("UNSEEN-DIAL-TARGET");
    await expectRefusalThenClose(dialog, UNREADABLE_DRAFT, "Cancel");
  });

  it("keeps every applied label when Just this phone has no draft", async () => {
    const user = userEvent.setup();
    const applied = {
      schemaVersion: "v0",
      flowId: FLOW,
      name: "Agent first desk",
      revision: 1,
      entryStepId: "agent_entry",
      steps: [agentStep("Front desk", "bye"), { id: "bye", type: "hangup", label: "APPLIED-GOODBYE-LABEL", reason: "completed" }],
    };
    const { posts, port } = liveDashboard([{ flowId: FLOW, applied, draft: null }]);
    const read = await port.read();
    if (!read.ok) throw new Error(read.message);
    expect(read.snapshot.flows.find((flow) => flow.flowId === FLOW)?.steps.find((step) => step.id === "bye")).not.toHaveProperty("label");
    renderAt(port, `/phones/${DESK}/flow/steps/agent_entry`);
    await user.click(await screen.findByRole("button", { name: "Apply" }));
    expect(await screen.findByRole("dialog", { name: "Who gets these changes?" })).toHaveTextContent("Hall Handset keeps the applied version.");
    expect(screen.getByRole("dialog", { name: "Who gets these changes?" })).not.toHaveTextContent("Draft changes move to this phone.");
    await user.click(within(screen.getByRole("dialog", { name: "Who gets these changes?" })).getByRole("button", { name: "Just Desk Handset" }));
    const body = posts[0]?.body as { definition?: { steps: { id: string; label?: string }[] } };
    expect(body.definition?.steps.find((step) => step.id === "agent_entry")?.label).toBe("Front desk");
    expect(body.definition?.steps.find((step) => step.id === "bye")?.label).toBe("APPLIED-GOODBYE-LABEL");
  });

  it("says draft changes moved only when a shown draft was discarded", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    vi.spyOn(adapter, "forkFlow").mockResolvedValue({
      ok: true,
      flowId: "flow_placeholder",
      revision: 1,
      kitId: DESK,
      sharedDraftDiscarded: true,
      message: "moved",
    });
    renderAt(adapter, `/phones/${DESK}/flow/steps/agent_entry`);
    await user.click(await screen.findByRole("button", { name: "Apply" }));
    const dialog = await screen.findByRole("dialog", { name: "Who gets these changes?" });
    expect(dialog).toHaveTextContent("Hall Handset keeps the applied version.");
    expect(dialog).not.toHaveTextContent("Draft changes move to this phone.");
    await user.click(within(dialog).getByRole("button", { name: "Just Desk Handset" }));
    const toast = await screen.findByText(/Desk Handset now has its own flow/);
    expect(toast.textContent).toBe("Desk Handset now has its own flow.");
  });

  it("keeps a live starter label on New flow", async () => {
    const user = userEvent.setup();
    const starter = {
      schemaVersion: "v0",
      flowId: FLOW,
      name: "Agent first desk",
      revision: 1,
      entryStepId: "agent_entry",
      steps: [agentStep("Front desk")],
    };
    const other = {
      schemaVersion: "v0",
      flowId: "flow_menu",
      name: "Menu",
      revision: 1,
      entryStepId: "agent_entry",
      steps: [agentStep()],
    };
    const { port } = liveDashboard([
      { flowId: FLOW, applied: starter, draft: null },
      { flowId: "flow_menu", applied: other, draft: null },
    ]);
    const read = await port.read();
    if (!read.ok) throw new Error(read.message);
    const { snapshotPort } = await import("./support");
    const created = vi.fn().mockResolvedValue({ ok: true, flowId: "flow_made", revision: 1 as const, kitId: DESK, message: "ok" });
    const view = snapshotPort({
      ...read.snapshot,
      kits: read.snapshot.kits.map((kit) => (kit.kitId === DESK ? { ...kit, flowId: "flow_menu", entryStepId: "agent_entry" } : kit)),
    });
    view.newPhoneFlow = created;
    renderAt(view, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: "Change flow" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Change flow" })).getByRole("button", { name: "New flow" }));
    const confirm = await screen.findByRole("dialog", { name: "Change what Desk Handset can call?" });
    const box = within(confirm).queryByRole("checkbox");
    if (box) await user.click(box);
    await user.click(within(confirm).getByRole("button", { name: "Use this flow" }));
    const steps = created.mock.calls[0]?.[0].definition.steps as { id: string; label?: string }[];
    expect(steps.find((step) => step.id === "agent_entry")?.label).toBe("Front desk");
  });

  it("validates a new flow before the size check", async () => {
    const adapter = new SamplePreviewAdapter();
    const read = await adapter.read();
    if (!read.ok) throw new Error("read");
    const applied = read.snapshot.flows.find((flow) => flow.flowId === FLOW);
    if (!applied) throw new Error("flow");
    const huge = structuredClone(applied);
    huge.name = "n".repeat(FLOW_DEFINITION_MAX_BYTES);
    const step = huge.steps[0];
    if (step?.type === "agent") step.nextStepId = "missing_step";
    const result = await adapter.newPhoneFlow({ kitId: DESK, expectedFlowId: FLOW, definition: huge });
    expect(result).toMatchObject({ ok: false, error: "invalid_message" });
  });

  it("does not keep reviseOwnFlow", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    for (const file of ["src/port/types.ts", "live/http-adapter.ts", "preview/sample-adapter.ts"]) {
      expect(readFileSync(resolve(process.cwd(), file), "utf8")).not.toContain("reviseOwnFlow");
    }
    expect("reviseOwnFlow" in new SamplePreviewAdapter()).toBe(false);
    expect("reviseOwnFlow" in new WorkerHttpAdapter({ fetchImpl: vi.fn() })).toBe(false);
  });

  it("keeps the publish hook's note above the function", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const text = readFileSync(resolve(process.cwd(), "preview/sample-adapter.ts"), "utf8");
    const rename = text.indexOf("setPendingRenameForTest");
    const note = text.indexOf("publishes an unchanged revision");
    const publish = text.indexOf("publishExternalRevisionForTest");
    expect(rename).toBeGreaterThan(-1);
    expect(note).toBeGreaterThan(rename);
    expect(publish).toBeGreaterThan(note);
    expect(text.slice(note, publish)).not.toContain("setPendingRenameForTest");
  });
});

describe("recheck 3", () => {
  it("hides Delete when flowFork is absent", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    const read = await adapter.read();
    if (!read.ok) throw new Error("read");
    const { flowFork: _omit, ...withoutFork } = read.snapshot;
    const { snapshotPort } = await import("./support");
    const port = snapshotPort(withoutFork);
    port.deleteFlow = vi.fn();
    renderAt(port, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: "Change flow" }));
    const sheet = await screen.findByRole("dialog", { name: "Change flow" });
    expect(within(sheet).queryByRole("button", { name: "Delete" })).not.toBeInTheDocument();
    expect(port.deleteFlow).not.toHaveBeenCalled();
  });

  it("refuses an unreadable draft on the flow page", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    expect((await adapter.saveStepDraft({ flowId: FLOW, baseRevision: 1, stepId: "agent_entry", changes: { label: "Desk" } })).ok).toBe(true);
    const read = await adapter.read();
    if (!read.ok) throw new Error("read");
    const current = read.snapshot.currentDraftByFlowId?.[FLOW] ?? read.snapshot.flows.find((item) => item.flowId === FLOW);
    if (!current) throw new Error("draft");
    const draft = structuredClone(current);
    draft.steps.push({ id: "out", type: "dial", targetId: "UNSEEN-DIAL-TARGET", timeoutMs: 5000, onAnswerStepId: null, onNoAnswerStepId: null });
    const { snapshotPort } = await import("./support");
    const fork = vi.fn();
    const port = snapshotPort({
      ...read.snapshot,
      unreadableDraftFlowIds: [FLOW],
      currentDraftByFlowId: { ...read.snapshot.currentDraftByFlowId, [FLOW]: draft },
    });
    port.forkFlow = fork;
    renderAt(port, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: /Apply 1 draft/ }));
    const dialog = await screen.findByRole("dialog", { name: "Who gets these changes?" });
    await user.click(within(dialog).getByRole("button", { name: "Just Desk Handset" }));
    expect(fork).not.toHaveBeenCalled();
    expect(dialog).not.toHaveTextContent("UNSEEN-DIAL-TARGET");
    await expectRefusalThenClose(dialog, UNREADABLE_DRAFT, "Cancel", { staysOnPage: true });
  });

  it("links a refused copy to the source step", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    vi.spyOn(adapter, "newPhoneFlow").mockResolvedValue({
      ok: false,
      error: "invalid_message",
      stepIds: ["agent_entry"],
      message: "The prompt in Front desk has a character that isn't allowed. Open it, remove it, and try again.",
    });
    renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: "Change flow" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Change flow" })).getByRole("button", { name: "New flow" }));
    const confirm = await screen.findByRole("dialog", { name: "Change what Desk Handset can call?" });
    const box = within(confirm).queryByRole("checkbox");
    if (box) await user.click(box);
    await user.click(within(confirm).getByRole("button", { name: "Use this flow" }));
    const link = await within(confirm).findByRole("link", { name: /^Open / });
    expect(link).toHaveAttribute("href", `/phones/${DESK}/flow/steps/agent_entry`);
  });

  it("refuses a banned character on a sample starter", async () => {
    const adapter = new SamplePreviewAdapter();
    const read = await adapter.read();
    if (!read.ok) throw new Error("read");
    const applied = read.snapshot.flows.find((flow) => flow.flowId === FLOW);
    if (!applied) throw new Error("flow");
    const next = structuredClone(applied);
    next.revision += 1;
    const step = next.steps.find((item) => item.type === "agent");
    if (step?.type !== "agent") throw new Error("agent");
    step.promptText = "Desk \u3164 line";
    (step as { label?: string }).label = "Front desk";
    adapter.publishFlowForTest(next);
    const created = await adapter.createKit({
      displayName: "Porch phone",
      groupId: read.snapshot.kits[0]?.groupId ?? "",
      flowId: FLOW,
      adultsOnly: false,
    });
    expect(created).toMatchObject({ ok: false, error: "invalid_message", stepIds: ["agent_entry"] });
    expect(created.ok ? "" : created.message).toContain("Front desk");
    expect(created.ok ? "" : created.message).toContain("a character that isn't allowed");
    expect(created.ok ? "" : created.message).toContain("No phone was added.");
    expect(created.ok ? "" : created.message).not.toContain("\u3164");
    expect(created.ok ? "" : created.message).not.toContain("Desk line");
    const after = await adapter.read();
    expect(after.ok && after.snapshot.kits).toHaveLength(read.snapshot.kits.length);
  });

  it("refuses a banned character on a sample new flow", async () => {
    const adapter = new SamplePreviewAdapter();
    const read = await adapter.read();
    if (!read.ok) throw new Error("read");
    const applied = read.snapshot.flows.find((flow) => flow.flowId === FLOW);
    if (!applied) throw new Error("flow");
    const banned = structuredClone(applied);
    const step = banned.steps.find((item) => item.type === "agent");
    if (step?.type !== "agent") throw new Error("agent");
    step.promptText = "Desk \u3164 line";
    (step as { label?: string }).label = "Front desk";
    const refused = await adapter.newPhoneFlow({ kitId: DESK, expectedFlowId: FLOW, definition: banned });
    expect(refused).toMatchObject({ ok: false, error: "invalid_message", stepIds: ["agent_entry"] });
    expect(refused.ok ? "" : refused.message).toContain("Front desk");
    expect(refused.ok ? "" : refused.message).toContain("Open it, remove it, and try again.");
    expect(refused.ok ? "" : refused.message).not.toContain("\u3164");
    expect(refused.ok ? "" : refused.message).not.toContain("Desk line");
    const stayed = await adapter.read();
    expect(stayed.ok && stayed.snapshot.kits.find((kit) => kit.kitId === DESK)?.flowId).toBe(FLOW);
  });

  it("names a too-long prompt and an empty prompt", async () => {
    const adapter = new SamplePreviewAdapter();
    const read = await adapter.read();
    if (!read.ok) throw new Error("read");
    const applied = read.snapshot.flows.find((flow) => flow.flowId === FLOW);
    if (!applied) throw new Error("flow");
    const long = structuredClone(applied);
    const longStep = long.steps.find((item) => item.type === "agent");
    if (longStep?.type !== "agent") throw new Error("agent");
    longStep.promptText = "a".repeat(30001);
    (longStep as { label?: string }).label = "Front desk";
    const tooLong = await adapter.newPhoneFlow({ kitId: DESK, expectedFlowId: FLOW, definition: long });
    expect(tooLong.ok ? "" : tooLong.message).toContain("The prompt in Front desk is too long.");
    expect(tooLong.ok ? "" : tooLong.message).not.toContain("character that isn't allowed");
    const blank = structuredClone(applied);
    const blankStep = blank.steps.find((item) => item.type === "agent");
    if (blankStep?.type !== "agent") throw new Error("agent");
    blankStep.promptText = "   ";
    (blankStep as { label?: string }).label = "Front desk";
    const empty = await adapter.newPhoneFlow({ kitId: DESK, expectedFlowId: FLOW, definition: blank });
    expect(empty.ok ? "" : empty.message).toContain("The prompt in Front desk is empty.");
    expect(empty.ok ? "" : empty.message).not.toContain("character that isn't allowed");
  });

  it("says choose another flow when no phone can open the step", async () => {
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    expect((await adapter.assignFlowToKit({ kitId: HALL, flowId: FLOW })).ok).toBe(true);
    const read = await adapter.read();
    if (!read.ok) throw new Error("read");
    const unused = read.snapshot.flows.find((flow) => flow.flowId === "flow_schema_all_steps");
    if (!unused) throw new Error("unused");
    const next = structuredClone(unused);
    next.revision += 1;
    const step = next.steps.find((item) => item.type === "agent");
    if (step?.type !== "agent") throw new Error("agent");
    step.promptText = "Spare \u3164 agent";
    (step as { label?: string }).label = "Spare agent";
    adapter.publishFlowForTest(next);
    const created = await adapter.createKit({
      displayName: "Porch phone",
      groupId: read.snapshot.kits[0]?.groupId ?? "",
      flowId: unused.flowId,
      adultsOnly: false,
    });
    expect(created.ok ? "" : created.message).toContain("The prompt in Spare agent has a character that isn't allowed. Choose another flow.");
    expect(created.ok ? "" : created.message).toContain("No phone was added.");
    expect(created.ok ? "" : created.message).not.toContain("Open it");
    expect(created.ok ? "" : created.message).not.toContain("\u3164");
    const copy = structuredClone(read.snapshot.flows.find((flow) => flow.flowId === FLOW)!);
    const copyStep = copy.steps.find((item) => item.type === "agent");
    if (copyStep?.type !== "agent") throw new Error("agent");
    copyStep.promptText = "Desk \u3164 line";
    (copyStep as { label?: string }).label = "Front desk";
    copy.flowId = "flow_unused";
    const refused = await adapter.newPhoneFlow({ kitId: DESK, expectedFlowId: FLOW, definition: copy });
    expect(refused.ok ? "" : refused.message).toContain("Choose another flow.");
    expect(refused.ok ? "" : refused.message).not.toContain("Open it");
  });

  it("documents the fork refusals in the client doc", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const doc = readFileSync(resolve(process.cwd(), "../docs/flow-fork-client.md"), "utf8");
    expect(doc).toContain("This phone has no flow now. Reload to see the phones.");
    expect(doc).toContain("Choose another flow.");
    expect(doc).toContain("too long");
  });
});

describe("fork client doc", () => {
  it("matches the aca05464 contract", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const text = readFileSync(resolve(process.cwd(), "../docs/flow-fork-client.md"), "utf8");
    expect(text).toContain("aca05464ea5d88cac8386fa9748946530e8f4957");
    expect(text).toContain("37cde368e931dd8e6ddbddcc5987c33aa9ba930c");
    expect(text).toContain("measured with `revision` set to 0");
    expect(text).toContain("#73 is merged.");
    expect(text).not.toContain("It is in review and is not merged.");
    expect(text).toContain("9ea2274ff3b0f69f0479761fe48ff83f97aece3b");
    expect(text).toContain("/flow/fork");
    expect(text).toContain("/flow/new");
    expect(text).toContain("expectedFlowId");
    expect(text).toContain("sourceDraftRevision");
    expect(text).toContain("not_shared");
    expect(text).toContain("currentDraftRevision");
    expect(text).toContain("262,144");
    expect(text).toContain("261,888");
    expect(text).toContain("flow_too_large");
    expect(text).toContain("part: \"shared\"");
    expect(text).toContain("The shared flow is too large to split. Shorten it first. Nothing was changed.");
    expect(text).toContain("Draft changes to the shared flow moved to <Phone>.");
    expect(text).toContain("That starter is too large to use. Choose another.");
    expect(text).toContain("stores only the posted");
    expect(text).toContain("before the phone is looked up");
    expect(text).toContain("definition.flowId");
    expect(text).toContain("Saved-prompt carry-over does not apply");
    expect(text).toContain("This flow doesn't pass today's checks. Open it, fix it, and try again.");
    expect(text).toContain("does not include `currentRevision` or `currentDraftRevision`");
    expect(text).toContain("stepIds");
    expect(text).toContain("Couldn't make a new flow. Nothing was changed. Try again.");
    expect(text).toContain("POST /v0/flows/:flowId/delete");
    expect(text).toContain("only signal");
    expect(text).not.toContain("Unsaved changes to the shared flow were moved");
    expect(text).toContain("sharedDraftDiscarded");
    expect(text).toContain("saved drafts included");
    expect(text).toContain("flowErrors");
    expect(text).toContain("no flow now");
    expect(text).toContain("does not offer another try");
    expect(text).not.toContain("does not block the fork");
    expect(text).not.toContain("named after the phone");
    expect(text).not.toContain("64 KiB");
    expect(text).not.toContain("only the fields this phone");
  });
});

describe("recheck 4", () => {
  it("shows a draft-head refusal inside the plain Apply dialog", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter();
    expect((await adapter.saveStepDraft({ flowId: FLOW, baseRevision: 1, stepId: "agent_entry", changes: { label: "Desk" } })).ok).toBe(true);
    const real = adapter.read.bind(adapter);
    vi.spyOn(adapter, "read").mockImplementation(async (options) => {
      const result = await real(options);
      if (options?.keepShownDraft && result.ok) {
        return { ok: true, snapshot: { ...result.snapshot, draftRevisionByFlowId: { ...result.snapshot.draftRevisionByFlowId, [FLOW]: 9 } } };
      }
      return result;
    });
    const apply = vi.spyOn(adapter, "applyFlowDrafts");
    renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: /Apply 1 draft/ }));
    const dialog = await screen.findByRole("dialog", { name: "Apply as revision 2?" });
    await user.click(within(dialog).getByRole("button", { name: "Apply as revision 2" }));
    expect(apply).not.toHaveBeenCalled();
    await expectRefusalThenClose(dialog, /The drafts changed after this page loaded them/, "Keep drafts", { staysOnPage: true });
  });

  it("shows a not-shared refusal inside the plain Apply dialog", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    expect((await adapter.saveStepDraft({ flowId: FLOW, baseRevision: 1, stepId: "agent_entry", changes: { label: "Desk" } })).ok).toBe(true);
    vi.spyOn(adapter, "forkFlow").mockImplementation(async () => {
      await adapter.assignFlowToKit({ kitId: HALL, flowId: "flow_schema_all_steps" });
      return { ok: false, error: "not_shared", message: NOT_SHARED_MESSAGE };
    });
    renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: /Apply 1 draft/ }));
    await user.click(within(await screen.findByRole("dialog", { name: "Who gets these changes?" })).getByRole("button", { name: "Just Desk Handset" }));
    const plain = await screen.findByRole("dialog", { name: /Apply as revision/ });
    expect(plain).not.toHaveTextContent("Hall Handset");
    expect(within(plain).getByRole("button", { name: /Apply as revision/ })).toBeInTheDocument();
    await expectRefusalThenClose(plain, NOT_SHARED_MESSAGE, "Keep drafts");
    expect(screen.getByText("This phone is the only one on this flow.")).toBeInTheDocument();
    expect(screen.queryByText(/Apply it to this phone/)).not.toBeInTheDocument();
  });

  it("shows a long label error inside Who gets these changes", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    const apply = vi.spyOn(adapter, "applyFlowDrafts");
    renderAt(adapter, `/phones/${DESK}/flow/steps/agent_entry`);
    await user.type(await screen.findByLabelText("Step label"), "x".repeat(45));
    await user.click(screen.getByRole("button", { name: "Apply" }));
    const dialog = await screen.findByRole("dialog", { name: "Who gets these changes?" });
    await user.click(within(dialog).getByRole("button", { name: "Desk Handset and Hall Handset" }));
    expect(apply).not.toHaveBeenCalled();
    expect(document.getElementById("step-errors")).not.toBeInTheDocument();
    await expectRefusalThenClose(dialog, "Step label is longer than 40 characters.", "Cancel", { staysOnPage: true });
  });

  it("does not carry a save failure into Who gets these changes", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    vi.spyOn(adapter, "saveStepDraft").mockRejectedValue(new Error("down"));
    renderAt(adapter, `/phones/${DESK}/flow/steps/agent_entry`);
    await user.type(await screen.findByLabelText("Step label"), "Porch");
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    expect(await screen.findByText(/The draft was not saved/)).toBeInTheDocument();
    await expectReasonOnPage(/The draft was not saved/);
    await user.click(screen.getByRole("button", { name: "Apply" }));
    const dialog = await screen.findByRole("dialog", { name: "Who gets these changes?" });
    await expectDialogLeavesPageReason(dialog, /The draft was not saved/, "Cancel", { staysOnPage: false });
  });

  it("hides Delete when deleteFlow is absent", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    const read = await adapter.read();
    if (!read.ok) throw new Error("read");
    const { snapshotPort } = await import("./support");
    const port = snapshotPort({ ...read.snapshot, flowFork: true });
    renderAt(port, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: "Change flow" }));
    const sheet = await screen.findByRole("dialog", { name: "Change flow" });
    expect(within(sheet).queryByRole("button", { name: "Delete" })).not.toBeInTheDocument();
  });

  it("shows a not-shared refusal inside the editor dialog", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    expect((await adapter.saveStepDraft({ flowId: FLOW, baseRevision: 1, stepId: "agent_entry", changes: { label: "Desk" } })).ok).toBe(true);
    vi.spyOn(adapter, "forkFlow").mockImplementation(async () => {
      await adapter.assignFlowToKit({ kitId: HALL, flowId: "flow_schema_all_steps" });
      return { ok: false, error: "not_shared", message: NOT_SHARED_MESSAGE };
    });
    renderAt(adapter, `/phones/${DESK}/flow/steps/agent_entry`);
    await user.click(await screen.findByRole("button", { name: "Apply" }));
    const dialog = await screen.findByRole("dialog", { name: "Who gets these changes?" });
    await user.click(within(dialog).getByRole("button", { name: "Just Desk Handset" }));
    expect(dialog).not.toHaveTextContent("Hall Handset");
    expect(within(dialog).getByRole("button", { name: "Apply to Desk Handset" })).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Just Desk Handset" })).not.toBeInTheDocument();
    await expectRefusalThenClose(dialog, NOT_SHARED_MESSAGE, "Cancel");
    expect(screen.getByRole("heading", { name: /Agent step/ })).toBeInTheDocument();
    expect(screen.queryByText(/Apply it to this phone/)).not.toBeInTheDocument();
  });

  it("says the phone moved before forking from the editor", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    const real = adapter.read.bind(adapter);
    let moved = false;
    vi.spyOn(adapter, "read").mockImplementation(async (options) => {
      const result = await real(options);
      if (!moved || !result.ok) return result;
      return {
        ok: true,
        snapshot: {
          ...result.snapshot,
          kits: result.snapshot.kits.map((kit) => (kit.kitId === DESK ? { ...kit, flowId: "flow_schema_all_steps" } : kit)),
        },
      };
    });
    const fork = vi.spyOn(adapter, "forkFlow");
    renderAt(adapter, `/phones/${DESK}/flow/steps/agent_entry`);
    await user.click(await screen.findByRole("button", { name: "Apply" }));
    moved = true;
    await user.click(within(await screen.findByRole("dialog", { name: "Who gets these changes?" })).getByRole("button", { name: "Just Desk Handset" }));
    expect(await screen.findByRole("heading", { level: 1, name: "Desk Handset" })).toBeInTheDocument();
    await expectDialogGone(undefined, PHONE_ON_ANOTHER);
    expect(fork).not.toHaveBeenCalled();
  });

  it("offers Who gets these changes again after another phone joins", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    expect((await adapter.saveStepDraft({ flowId: FLOW, baseRevision: 1, stepId: "agent_entry", changes: { label: "Desk" } })).ok).toBe(true);
    vi.spyOn(adapter, "forkFlow").mockImplementation(async () => {
      await adapter.assignFlowToKit({ kitId: HALL, flowId: "flow_schema_all_steps" });
      return { ok: false, error: "not_shared", message: NOT_SHARED_MESSAGE };
    });
    renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: /Apply 1 draft/ }));
    await user.click(within(await screen.findByRole("dialog", { name: "Who gets these changes?" })).getByRole("button", { name: "Just Desk Handset" }));
    const plain = await screen.findByRole("dialog", { name: /Apply as revision/ });
    await user.click(within(plain).getByRole("button", { name: "Keep drafts" }));
    expect((await adapter.assignFlowToKit({ kitId: HALL, flowId: FLOW })).ok).toBe(true);
    await user.click(screen.getByRole("button", { name: /Apply 1 draft/ }));
    const reopened = await screen.findByRole("dialog", { name: /Apply as revision/ });
    await user.click(within(reopened).getByRole("button", { name: /Apply as revision/ }));
    const again = await screen.findByRole("dialog", { name: "Who gets these changes?" });
    expect(within(again).getByRole("button", { name: "Just Desk Handset" })).toBeInTheDocument();
    await expectRefusalThenClose(again, SHARE_SET_CHANGED, "Cancel");
  });

  it("does not carry a discard failure into Who gets these changes", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    expect((await adapter.saveStepDraft({ flowId: FLOW, baseRevision: 1, stepId: "agent_entry", changes: { label: "Desk" } })).ok).toBe(true);
    vi.spyOn(adapter, "discardStepDraft").mockResolvedValue({ ok: false, error: "adapter_failed", message: "The draft was not discarded. Try again." });
    renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: /Discard draft/ }));
    expect(await screen.findByText("The draft was not discarded. Try again.")).toBeInTheDocument();
    await expectReasonOnPage("The draft was not discarded. Try again.");
    await user.click(screen.getByRole("button", { name: /Apply 1 draft/ }));
    const dialog = await screen.findByRole("dialog", { name: "Who gets these changes?" });
    await expectDialogLeavesPageReason(dialog, "The draft was not discarded. Try again.", "Cancel", { staysOnPage: false });
  });

  it("does not open Who gets these changes with a stale label error", async () => {
    const user = userEvent.setup();
    renderAt(await sharedAdapter(), `/phones/${DESK}/flow/steps/agent_entry`);
    await user.type(await screen.findByLabelText("Step label"), "x".repeat(45));
    await user.click(screen.getByRole("button", { name: "Save draft" }));
    expect(await screen.findByText("Step label is longer than 40 characters.")).toBeInTheDocument();
    await expectReasonOnPage("Step label is longer than 40 characters.");
    await user.click(screen.getByRole("button", { name: "Apply" }));
    const dialog = await screen.findByRole("dialog", { name: "Who gets these changes?" });
    await expectDialogLeavesPageReason(dialog, "Step label is longer than 40 characters.", "Cancel", { staysOnPage: false });
  });

  it("keeps the Open link after Copy from closes", async () => {
    const user = userEvent.setup();
    const adapter = await sharedAdapter();
    const marker = "SECRET-PROMPT";
    const banned = "\u3164";
    const message = promptStepMessage([{ name: "Front desk", text: `Hello ${marker} ${banned} line` }], true);
    expect(message).not.toContain(marker);
    expect(message).not.toContain(banned);
    vi.spyOn(adapter, "newPhoneFlow").mockResolvedValue({
      ok: false,
      error: "invalid_message",
      stepIds: ["agent_entry"],
      message,
    });
    renderAt(adapter, `/phones/${DESK}/flow`);
    await user.click(await screen.findByRole("button", { name: "Change flow" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Change flow" })).getByRole("button", { name: "New flow" }));
    const confirm = await screen.findByRole("dialog", { name: "Change what Desk Handset can call?" });
    const box = within(confirm).queryByRole("checkbox");
    if (box) await user.click(box);
    await user.click(within(confirm).getByRole("button", { name: "Use this flow" }));
    expect(confirm).not.toHaveTextContent(banned);
    expect(confirm).not.toHaveTextContent(marker);
    expect(await within(confirm).findByRole("link", { name: /^Open / })).toBeInTheDocument();
    await expectRefusalThenClose(confirm, message, "Keep current flow", { staysOnPage: true });
    const sheet = await screen.findByRole("dialog", { name: "Change flow" });
    expect(sheet).not.toHaveTextContent(banned);
    expect(sheet).not.toHaveTextContent(marker);
    expect(within(sheet).getByRole("link", { name: /^Open / })).toHaveAttribute("href", `/phones/${DESK}/flow/steps/agent_entry`);
    await expectClosed(sheet, "Close dialog");
    expect(screen.getByRole("link", { name: /^Open / })).toHaveAttribute("href", `/phones/${DESK}/flow/steps/agent_entry`);
    expect(document.body).not.toHaveTextContent(banned);
    expect(document.body).not.toHaveTextContent(marker);
  });

  it("catches a banned character inside a longer refusal", () => {
    const node = document.createElement("div");
    node.textContent = "The prompt says SECRET-PROMPT \u3164 here";
    document.body.append(node);
    expect(screen.queryByText("\u3164")).not.toBeInTheDocument();
    expect(node).toHaveTextContent("\u3164");
    expect(node).toHaveTextContent("SECRET-PROMPT");
    node.remove();
  });
});
