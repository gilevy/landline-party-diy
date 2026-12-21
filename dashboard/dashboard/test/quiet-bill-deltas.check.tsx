import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { AddedTicker } from "@/components/quiet-mark";
import { setEventFeaturesForTest } from "@/config/event-features";
import type { CallListResult, CallSummary, DashboardPort, KitRow } from "@/port/types";
import { SamplePreviewAdapter } from "../preview/sample-adapter";
import { renderAt } from "./render";
import { snapshotPort } from "./support";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const NO_FLOW = "Does nothing when picked up until you pick a flow.";
const TRANSCRIPT_CAPTION = /A zip holds at most \d+ calls: audio\.wav and, when the call has one, transcript\.json\./;

function oneRecording(): CallSummary {
  return {
    callId: "call_00000000000000000000000000000001",
    startedAt: Date.UTC(2026, 10, 17, 16, 12),
    durationMs: 160_000,
    expiresAt: Date.UTC(2026, 11, 17, 16, 12),
  };
}

async function sample() {
  const result = await new SamplePreviewAdapter().read();
  if (!result.ok) throw new Error(result.message);
  return result.snapshot;
}

describe("Quiet Bill test deltas", () => {
  it("shows the no-flow sentence as a disabled stub and still requires a flow", async () => {
    const user = userEvent.setup();
    const snapshot = await sample();
    const createKit = vi.fn<NonNullable<DashboardPort["createKit"]>>();
    renderAt({ ...snapshotPort({ ...snapshot, kitCreation: true }), createKit });
    await user.click(await screen.findByRole("button", { name: "+ Add a phone" }));
    const dialog = await screen.findByRole("dialog", { name: "Add a phone" });
    expect(within(dialog).getByText(NO_FLOW)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Coming soon" })).toBeDisabled();
    const flow = within(dialog).getByLabelText("When someone picks up") as HTMLSelectElement;
    expect(flow.value.length).toBeGreaterThan(0);
    expect(createKit).not.toHaveBeenCalled();
  });

  it("hides the no-flow stub when the event flag is off", async () => {
    setEventFeaturesForTest(false);
    const user = userEvent.setup();
    const snapshot = await sample();
    renderAt({ ...snapshotPort({ ...snapshot, kitCreation: true }), createKit: vi.fn() });
    await user.click(await screen.findByRole("button", { name: "+ Add a phone" }));
    const dialog = await screen.findByRole("dialog", { name: "Add a phone" });
    expect(within(dialog).queryByText(NO_FLOW)).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Coming soon" })).not.toBeInTheDocument();
    expect(within(dialog).getByLabelText("When someone picks up")).toBeInTheDocument();
  });

  it("plays the phone-added ticker once, not on a loop and not on the next visit", async () => {
    const motion = readFileSync(join(root, "src/styles/anim.css"), "utf8");
    expect(motion).toContain(".qb-ticker .qb-track { animation: qb-marquee 4s linear calc(var(--t0) + 0.2s) 1; }");
    expect(motion).not.toContain("qb-curtain-lc");
    const first = render(<AddedTicker name="Patio" />);
    expect(screen.getAllByText(/Patio added/).length).toBeGreaterThan(0);
    await act(async () => {
      await Promise.resolve();
    });
    first.unmount();
    const again = render(<AddedTicker name="Patio" />);
    expect(screen.queryByText(/Patio added/)).not.toBeInTheDocument();
    again.unmount();
    const other = render(<AddedTicker name="Lobby" />);
    expect(screen.getAllByText(/Lobby added/).length).toBeGreaterThan(0);
    other.unmount();

    const snapshot = await sample();
    const view = renderAt(snapshotPort(snapshot));
    expect(await screen.findByRole("article", { name: "Desk Handset" })).toBeInTheDocument();
    expect(document.querySelector(".qb-ticker")).toBeNull();
    const user = userEvent.setup();
    await user.click(screen.getByRole("link", { name: "Desk Handset" }));
    await user.click(await screen.findByRole("link", { name: "Phones" }));
    expect(await screen.findByRole("article", { name: "Desk Handset" })).toBeInTheDocument();
    expect(view.container.querySelector(".qb-ticker")).toBeNull();
  });

  it("navigates as soon as the link is chosen, with no curtain delay", async () => {
    const user = userEvent.setup();
    const snapshot = await sample();
    renderAt(snapshotPort(snapshot));
    await screen.findByRole("heading", { name: "Phones" });
    const started = performance.now();
    await user.click(screen.getByRole("link", { name: "Desk Handset" }));
    expect(screen.getByRole("heading", { name: "Desk Handset", level: 1 })).toBeInTheDocument();
    expect(performance.now() - started).toBeLessThan(430);
    expect(document.querySelector(".leaving")).toBeNull();
    expect(document.body.classList.contains("leaving")).toBe(false);
  });

  it("hides Ring when the event flag is off and keeps each phone's call log", async () => {
    setEventFeaturesForTest(false);
    const snapshot = await sample();
    const view = renderAt(snapshotPort({ ...snapshot, groupRingAvailable: true }));
    expect(await screen.findByRole("article", { name: "Desk Handset" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Ring group/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Ring" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Calls" })).not.toBeInTheDocument();
    view.unmount();
    const kits = snapshot.kits.map((kit, index) => (index === 0 ? { ...kit, capture: { enabled: true, storesCalls: true } } : kit));
    renderAt(
      {
        ...snapshotPort({ ...snapshot, kits }),
        listCallLog: async () => ({ ok: true as const, calls: [], nextCursor: null }),
        listCalls: async (): Promise<CallListResult> => ({ ok: true, recording: true, calls: [oneRecording()] }),
        downloadCall: async () => ({ ok: false as const, message: "unused" }),
        downloadCalls: async () => ({ ok: false as const, message: "unused" }),
      },
      `/phones/${kits[0]!.kitId}`,
    );
    expect(await screen.findByText(/Recordings are kept 30 days\./)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Call log" })).toHaveAttribute("aria-current", "page");
  });

  it("captions a recording download with the transcript file and shows no transcript text", async () => {
    const user = userEvent.setup();
    const snapshot = await sample();
    const call = oneRecording();
    const capture: NonNullable<KitRow["capture"]> = { enabled: true, storesCalls: true };
    const listed = snapshot.kits.map((kit, n) => (n === 0 ? { ...kit, capture } : kit));
    const log = async () => ({ ok: true as const, nextCursor: null, calls: [{ callId: call.callId, startedAt: call.startedAt, endedAt: call.startedAt + 160_000, durationMs: 160_000, direction: "out" as const, kind: "ai" as const, otherParty: "AI", outcome: "answered" as const, recording: true }] });
    const withDownload = {
      ...snapshotPort({ ...snapshot, kits: listed }),
      listCallLog: log,
      listCalls: async (): Promise<CallListResult> => ({ ok: true, recording: true, calls: [call] }),
      downloadCall: async () => ({ ok: true as const, file: new Blob(["PK"]), filename: `${call.callId}.zip` }),
      downloadCalls: async () => ({ ok: true as const, file: new Blob(["PK"]), filename: "recordings.zip" }),
    };
    const view = renderAt(withDownload, `/phones/${listed[0]!.kitId}`);
    const row = within(await screen.findByRole("list", { name: "Call log" })).getByRole("listitem");
    expect(await screen.findByText(TRANSCRIPT_CAPTION)).toHaveClass("qb-caption");
    expect(within(row).getByRole("button", { name: /^Download / })).toBeInTheDocument();
    // The player's own italic notes are gone; the zip caption under Download selected names transcript.json.
    expect(screen.queryByText(/download includes transcript\.json/)).not.toBeInTheDocument();
    expect(row).not.toHaveTextContent(/"speaker"/);
    expect(row).not.toHaveTextContent("Sample line");
    view.unmount();

    const without = {
      ...snapshotPort({ ...snapshot, kits: listed }),
      listCallLog: log,
      listCalls: async (): Promise<CallListResult> => ({ ok: true, recording: false, calls: [] }),
      downloadCall: async () => ({ ok: false as const, message: "unused" }),
      downloadCalls: async () => ({ ok: false as const, message: "unused" }),
    };
    renderAt(without, `/phones/${listed[0]!.kitId}`);
    expect(await screen.findByText("Saved, but recording is off")).toBeInTheDocument();
    expect(screen.queryByText(TRANSCRIPT_CAPTION)).not.toBeInTheDocument();
  });

  it("puts the coming-soon reason next to the disabled Add step", async () => {
    renderAt(new SamplePreviewAdapter(), "/flows/flow_agent_first_desk");
    const add = await screen.findByRole("button", { name: "Add step" });
    expect(add).toBeDisabled();
    expect(add).toHaveClass("qb-add-step-btn");
    const reason = screen.getByText("More step types coming soon");
    expect(reason).toHaveClass("qb-caption");
    expect(add).toHaveAccessibleDescription(/More step types coming soon/);
  });

  it("says agent prompts can be edited only when the Worker reports prompt editing", async () => {
    const snapshot = await sample();
    const source = snapshot.flows[0];
    if (!source) throw new Error("missing flow");
    const editable = /You can edit agent prompts and step labels\. Numbers and the step order are read-only\./;
    const on = renderAt(snapshotPort({ ...snapshot, promptEditing: true }), `/flows/${source.flowId}`);
    expect(await screen.findByText(editable)).toBeInTheDocument();
    on.unmount();
    renderAt(snapshotPort({ ...snapshot, promptEditing: false }), `/flows/${source.flowId}`);
    expect(await screen.findByText(/Numbers and the step order are read-only\./)).toBeInTheDocument();
    expect(screen.queryByText(/You can edit agent prompts/)).not.toBeInTheDocument();
    expect(screen.queryByText(/prompts are read-only/i)).not.toBeInTheDocument();
  });

  it("keeps the added ticker through a parent re-render", async () => {
    const view = render(<AddedTicker kitId="kit_probe" name="ProbePatio" />);
    expect(view.container.querySelector(".qb-ticker")).not.toBeNull();
    await Promise.resolve();
    view.rerender(<AddedTicker kitId="kit_probe" name="ProbePatio" />);
    expect(view.container.querySelector(".qb-ticker")).not.toBeNull();
  });

  it("hides group assign when the event flag is off", async () => {
    setEventFeaturesForTest(false);
    const snapshot = await sample();
    renderAt(snapshotPort(snapshot), "/phones/kit_desk_handset/settings");
    expect(await screen.findByRole("heading", { name: "Front Room", level: 2 })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Use for every phone in this group" })).not.toBeInTheDocument();
  });

  it("assigns one flow to every phone in a group, and retries only the phones that failed", async () => {
    const user = userEvent.setup();
    const snapshot = await sample();
    const first = snapshot.kits[0];
    if (!first) throw new Error("need a phone");
    const flow = snapshot.flows[0];
    if (!flow) throw new Error("missing flow");
    const offThisFlow = snapshot.kits.map((kit) => ({ ...kit, flowId: "flow_not_this_one" }));
    const second = { ...first, kitId: "kit_second_handset", displayName: "Hall handset", flowId: "flow_not_this_one" };
    const already = { ...first, kitId: "kit_already_on_it", displayName: "Already on it", flowId: flow.flowId };
    const kits = [...offThisFlow, second, already];
    const groupId = first.groupId;
    const groupName = snapshot.groups.find((group) => group.groupId === groupId)?.displayName;
    if (!groupName) throw new Error("missing group");
    const phones = kits.filter((kit) => kit.groupId === groupId && kit.flowId !== flow.flowId);
    const failed = new Set([second.kitId]);
    const seen: string[] = [];
    const assignFlowToKit = vi.fn<DashboardPort["assignFlowToKit"]>(async ({ kitId, flowId }) => {
      seen.push(kitId);
      if (failed.has(kitId)) return { ok: false, error: "adapter_failed", forked: false, message: "The Worker refused this phone." };
      return { ok: true, flowId, revision: flow.revision, forked: false, unchanged: false, affects: "next_call_only", message: "Assigned." };
    });
    renderAt({ ...snapshotPort({ ...snapshot, kits }), assignFlowToKit }, "/phones/kit_desk_handset/settings");
    const heading = await screen.findByRole("heading", { name: groupName });
    const header = heading.closest("header");
    if (!header) throw new Error("missing group header");
    await user.click(within(header).getByRole("button", { name: "Use for every phone in this group" }));
    expect(await screen.findByText(new RegExp(`Changed:.*${first.displayName}`))).toBeInTheDocument();
    expect(screen.getByText(/Changed:/)).toHaveTextContent("now uses");
    expect(screen.getByText(/Changed:/)).toHaveTextContent("from the next call. A call in progress keeps the flow it started with.");
    expect(screen.getByText(new RegExp(`Did not change:.*${second.displayName}`))).toBeInTheDocument();
    expect(seen).toEqual(phones.map((kit) => kit.kitId));
    expect(seen).not.toContain(already.kitId);
    expect(screen.getByText(/Changed:/)).not.toHaveTextContent("Already on it");
    failed.delete(second.kitId);
    seen.length = 0;
    await user.click(screen.getByRole("button", { name: "Retry phones that did not change" }));
    expect(await screen.findByText(new RegExp(`Changed:.*${second.displayName}`))).toBeInTheDocument();
    expect(screen.queryByText(/Did not change/)).not.toBeInTheDocument();
    expect(seen).toEqual([second.kitId]);
    expect(screen.queryByRole("button", { name: "Retry phones that did not change" })).not.toBeInTheDocument();
  });

  it("clears a failed assign once every phone is already on the flow", async () => {
    const user = userEvent.setup();
    const snapshot = await sample();
    const flow = snapshot.flows[0];
    const first = snapshot.kits[0];
    if (!flow || !first) throw new Error("missing fixture");
    let onFlow = false;
    const kits = () => snapshot.kits.map((kit) => ({ ...kit, flowId: onFlow ? flow.flowId : "flow_not_this_one" }));
    const assignFlowToKit = vi.fn<DashboardPort["assignFlowToKit"]>(async () => {
      onFlow = true;
      return { ok: false, error: "adapter_failed", forked: false, message: "The reply was lost." };
    });
    const port = {
      ...snapshotPort({ ...snapshot, kits: kits() }),
      assignFlowToKit,
      read: async () => ({ ok: true as const, snapshot: { ...snapshot, kits: kits() } }),
    };
    renderAt(port, "/phones/kit_desk_handset/settings");
    const groupName = snapshot.groups.find((group) => group.groupId === first.groupId)?.displayName;
    if (!groupName) throw new Error("missing group");
    const heading = await screen.findByRole("heading", { name: groupName });
    const header = heading.closest("header");
    if (!header) throw new Error("missing group header");
    await user.click(within(header).getByRole("button", { name: "Use for every phone in this group" }));
    expect(await screen.findByText(/Did not change/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Retry phones that did not change" }));
    expect(await screen.findByText(new RegExp(`already uses ${flow.name}\\. That applies from the next call|already use ${flow.name}\\. That applies from the next call`))).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry phones that did not change" })).not.toBeInTheDocument();
    expect(screen.queryByText(/Did not change/)).not.toBeInTheDocument();
  });

  it("clears Retry when the failed phones have left the group", async () => {
    const user = userEvent.setup();
    const snapshot = await sample();
    const flow = snapshot.flows[0];
    const first = snapshot.kits[0];
    const other = snapshot.groups.find((group) => group.groupId !== first?.groupId) ?? { ...snapshot.groups[0]!, groupId: "group_elsewhere", displayName: "Elsewhere" };
    if (!flow || !first) throw new Error("missing fixture");
    const stayed = { ...first, kitId: "kit_stays", displayName: "Stays here", flowId: "flow_not_this_one" };
    let moved = false;
    const kits = () => [
      moved ? { ...first, groupId: other.groupId, flowId: "flow_not_this_one" } : { ...first, flowId: "flow_not_this_one" },
      stayed,
    ];
    const groups = snapshot.groups.some((group) => group.groupId === other.groupId) ? snapshot.groups : [...snapshot.groups, other];
    const port = {
      ...snapshotPort({ ...snapshot, groups, kits: kits() }),
      assignFlowToKit: vi.fn<DashboardPort["assignFlowToKit"]>(async ({ kitId }) => {
        if (kitId === first.kitId) {
          moved = true;
          return { ok: false as const, error: "adapter_failed" as const, forked: false, message: "The reply was lost." };
        }
        return { ok: true as const, kitId, flowId: flow.flowId, revision: flow.revision, forked: false, unchanged: false, affects: "next_call_only" as const, message: "Assigned." };
      }),
      read: async () => ({ ok: true as const, snapshot: { ...snapshot, groups, kits: kits() } }),
    };
    renderAt(port, "/phones/kit_stays/settings");
    const groupName = snapshot.groups.find((group) => group.groupId === first.groupId)?.displayName;
    if (!groupName) throw new Error("missing group");
    const heading = await screen.findByRole("heading", { name: groupName });
    const header = heading.closest("header");
    if (!header) throw new Error("missing group header");
    await user.click(within(header).getByRole("button", { name: "Use for every phone in this group" }));
    expect(await screen.findByText(/Did not change/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Retry phones that did not change" }));
    expect(await screen.findByText(new RegExp(`${first.displayName} is no longer in this group, so it was not retried`))).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry phones that did not change" })).not.toBeInTheDocument();
  });

  it("names a failed phone that left the group when the others are retried", async () => {
    const user = userEvent.setup();
    const snapshot = await sample();
    const flow = snapshot.flows[0];
    const alpha = snapshot.kits[0];
    const other = snapshot.groups.find((group) => group.groupId !== alpha?.groupId) ?? {
      ...snapshot.groups[0]!,
      groupId: "group_elsewhere",
      displayName: "Elsewhere",
    };
    if (!flow || !alpha) throw new Error("missing fixture");
    const bravo = { ...alpha, kitId: "kit_bravo", displayName: "Bravo", flowId: "flow_not_this_one" };
    const charlie = { ...alpha, kitId: "kit_charlie", displayName: "Charlie", flowId: "flow_not_this_one" };
    let moved = false;
    let charlieAttempts = 0;
    const kits = () => [
      { ...alpha, flowId: "flow_not_this_one" },
      { ...bravo, groupId: moved ? other.groupId : alpha.groupId },
      charlie,
    ];
    const groups = snapshot.groups.some((group) => group.groupId === other.groupId) ? snapshot.groups : [...snapshot.groups, other];
    const port = {
      ...snapshotPort({ ...snapshot, groups, kits: kits() }),
      assignFlowToKit: vi.fn<DashboardPort["assignFlowToKit"]>(async ({ kitId, flowId }) => {
        if (kitId === bravo.kitId) {
          moved = true;
          return { ok: false, error: "adapter_failed", forked: false, message: "The reply was lost." };
        }
        if (kitId === charlie.kitId) {
          charlieAttempts += 1;
          if (charlieAttempts === 1) return { ok: false, error: "adapter_failed", forked: false, message: "Not yet." };
        }
        return { ok: true, kitId, flowId, revision: flow.revision, forked: false, unchanged: false, affects: "next_call_only", message: "Assigned." };
      }),
      read: async () => ({ ok: true as const, snapshot: { ...snapshot, groups, kits: kits() } }),
    };
    renderAt(port, "/phones/kit_desk_handset/settings");
    const groupName = snapshot.groups.find((group) => group.groupId === alpha.groupId)?.displayName;
    if (!groupName) throw new Error("missing group");
    const heading = await screen.findByRole("heading", { name: groupName });
    const header = heading.closest("header");
    if (!header) throw new Error("missing group header");
    await user.click(within(header).getByRole("button", { name: "Use for every phone in this group" }));
    expect(await screen.findByText(/Did not change/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Retry phones that did not change" }));
    const report = await screen.findByText(/Changed:/);
    expect(report).toHaveTextContent("Charlie");
    expect(report).toHaveTextContent("Bravo is no longer in this group, so it was not retried.");
  });

  it("names a phone that was already on the flow when retry finishes the rest", async () => {
    const user = userEvent.setup();
    const snapshot = await sample();
    const flow = snapshot.flows[0];
    const alpha = snapshot.kits[0];
    if (!flow || !alpha) throw new Error("missing fixture");
    const bravo = { ...alpha, kitId: "kit_bravo", displayName: "Bravo", flowId: "flow_not_this_one" };
    const charlie = { ...alpha, kitId: "kit_charlie", displayName: "Charlie", flowId: "flow_not_this_one" };
    let bravoApplied = false;
    let charlieAttempts = 0;
    const kits = () => [
      { ...alpha, flowId: "flow_not_this_one" },
      { ...bravo, flowId: bravoApplied ? flow.flowId : "flow_not_this_one" },
      charlie,
    ];
    const port = {
      ...snapshotPort({ ...snapshot, kits: kits() }),
      assignFlowToKit: vi.fn<DashboardPort["assignFlowToKit"]>(async ({ kitId, flowId }) => {
        if (kitId === bravo.kitId) {
          bravoApplied = true;
          return { ok: false, error: "adapter_failed", forked: false, message: "The reply was lost." };
        }
        if (kitId === charlie.kitId) {
          charlieAttempts += 1;
          if (charlieAttempts === 1) return { ok: false, error: "adapter_failed", forked: false, message: "Not yet." };
        }
        return { ok: true, kitId, flowId, revision: flow.revision, forked: false, unchanged: false, affects: "next_call_only", message: "Assigned." };
      }),
      read: async () => ({ ok: true as const, snapshot: { ...snapshot, kits: kits() } }),
    };
    renderAt(port, "/phones/kit_desk_handset/settings");
    const groupName = snapshot.groups.find((group) => group.groupId === alpha.groupId)?.displayName;
    if (!groupName) throw new Error("missing group");
    const heading = await screen.findByRole("heading", { name: groupName });
    const header = heading.closest("header");
    if (!header) throw new Error("missing group header");
    await user.click(within(header).getByRole("button", { name: "Use for every phone in this group" }));
    expect(await screen.findByText(/Did not change/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Retry phones that did not change" }));
    const report = await screen.findByText(/Changed:/);
    expect(report).toHaveTextContent(alpha.displayName);
    expect(report).toHaveTextContent("Charlie");
    expect(report).toHaveTextContent("Bravo already uses");
  });

  it("says when every phone in the group already uses the chosen flow", async () => {
    const user = userEvent.setup();
    const snapshot = await sample();
    const flow = snapshot.flows[0];
    if (!flow) throw new Error("missing flow");
    const kits = snapshot.kits.map((kit) => ({ ...kit, flowId: flow.flowId }));
    const assignFlowToKit = vi.fn<DashboardPort["assignFlowToKit"]>();
    renderAt({ ...snapshotPort({ ...snapshot, kits }), assignFlowToKit }, "/phones/kit_desk_handset/settings");
    const groupName = snapshot.groups.find((group) => group.groupId === kits[0]?.groupId)?.displayName;
    if (!groupName) throw new Error("missing group");
    const heading = await screen.findByRole("heading", { name: groupName });
    const header = heading.closest("header");
    if (!header) throw new Error("missing group header");
    await user.click(within(header).getByRole("button", { name: "Use for every phone in this group" }));
    expect(await screen.findByText(`Every phone here already uses ${flow.name}. Nothing changed.`)).toBeInTheDocument();
    expect(assignFlowToKit).not.toHaveBeenCalled();
  });

  it("does not offer the group assign for a group with no phones", async () => {
    const snapshot = await sample();
    const empty = { ...snapshot.groups[0]!, groupId: "group_empty", displayName: "Empty room", kitCount: 0 };
    renderAt(snapshotPort({ ...snapshot, groups: [...snapshot.groups, empty] }), "/phones/kit_desk_handset/settings");
    const heading = await screen.findByRole("heading", { name: "Empty room" });
    const header = heading.closest("header");
    if (!header) throw new Error("missing group header");
    expect(within(header).queryByRole("button", { name: "Use for every phone in this group" })).not.toBeInTheDocument();
  });
});
