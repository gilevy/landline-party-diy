import { act, fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { DashboardPort, DashboardSnapshot, KitRow } from "@/port/types";
import { SamplePreviewAdapter } from "../preview/sample-adapter";
import { renderAt } from "./render";
import { snapshotPort } from "./support";

async function sample(): Promise<DashboardSnapshot> {
  const result = await new SamplePreviewAdapter().read();
  if (!result.ok) throw new Error(result.message);
  return result.snapshot;
}

function withKit(snapshot: DashboardSnapshot, kit: KitRow): DashboardSnapshot {
  return { ...snapshot, kits: snapshot.kits.map((item) => (item.kitId === kit.kitId ? kit : item)) };
}

describe("flow inside phone setup", () => {
  it("drops the Flows tab and sends an old flow address to the one phone that uses it", async () => {
    const snapshot = await sample();
    const flow = snapshot.flows[0]!;
    const users = snapshot.kits.filter((kit) => kit.flowId === flow.flowId);
    expect(users).toHaveLength(1);
    renderAt(snapshotPort(snapshot), `/flows/${flow.flowId}`);
    expect(await screen.findByRole("heading", { name: flow.name })).toBeInTheDocument();
    expect(within(screen.getByRole("navigation", { name: "Dashboard" })).getByRole("link", { name: "Phones" })).toHaveAttribute("aria-current", "true");
    expect(screen.getByRole("link", { name: "Flows" })).not.toHaveAttribute("aria-current");
    // Calls moved into each phone's page; the Dashboard nav has no Calls link.
    expect(screen.queryByRole("link", { name: "Calls" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Call log" })).toBeInTheDocument();
  });

  it("sends a shared flow address to the phone named in the query", async () => {
    const snapshot = await sample();
    const flow = snapshot.flows[0]!;
    const extra: KitRow = { ...snapshot.kits[0]!, kitId: "kit_second_handset", displayName: "Kitchen", flowId: flow.flowId };
    renderAt(snapshotPort({ ...snapshot, kits: [...snapshot.kits, extra] }), `/flows/${flow.flowId}?phone=${extra.kitId}`);
    expect(await screen.findByText("Kitchen · when someone picks up")).toBeInTheDocument();
  });

  it("sends an old flow address to Phones when the flow is shared or unused", async () => {
    const snapshot = await sample();
    const flow = snapshot.flows[0]!;
    const extra: KitRow = { ...snapshot.kits[0]!, kitId: "kit_second_handset", displayName: "Kitchen", flowId: flow.flowId };
    const shared = renderAt(snapshotPort({ ...snapshot, kits: [...snapshot.kits, extra] }), `/flows/${flow.flowId}/preview`);
    expect(await screen.findByRole("heading", { name: "Phones" })).toBeInTheDocument();
    shared.unmount();
    const unused = snapshot.flows.find((item) => snapshot.kits.every((kit) => kit.flowId !== item.flowId)) ?? {
      ...flow,
      flowId: "flow_unused_sample",
      name: "Unused",
    };
    renderAt(snapshotPort({ ...snapshot, flows: [...snapshot.flows, unused] }), `/flows/${unused.flowId}`);
    expect(await screen.findByRole("heading", { name: "Phones" })).toBeInTheDocument();
  });

  it("names the other phones that share this flow", async () => {
    const snapshot = await sample();
    const phone = snapshot.kits[0]!;
    const other: KitRow = { ...phone, kitId: "kit_second_handset", displayName: "Kitchen" };
    renderAt(snapshotPort({ ...snapshot, kits: [phone, other] }), `/phones/${phone.kitId}/flow`);
    expect(await screen.findByText("Shared with Kitchen")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Make a copy for this phone" })).not.toBeInTheDocument();
  });

  it("confirms before an apply that would change a shared flow", async () => {
    const user = userEvent.setup();
    const snapshot = await sample();
    const phone = snapshot.kits[0]!;
    const flow = snapshot.flows.find((item) => item.flowId === phone.flowId)!;
    const other: KitRow = { ...phone, kitId: "kit_second_handset", displayName: "Kitchen" };
    const asked = { apply: 0 };
    const finish = { run: (): void => undefined };
    const port = {
      ...snapshotPort({
        ...snapshot,
        kits: [phone, other],
        stepDrafts: [{ flowId: flow.flowId, baseRevision: flow.revision, stepId: flow.entryStepId, changes: { label: "Desk" } }],
      }),
      applyFlowDrafts: vi.fn<DashboardPort["applyFlowDrafts"]>(
        () =>
          new Promise((resolve) => {
            asked.apply += 1;
            finish.run = () =>
              resolve({ ok: true, flowId: flow.flowId, revision: flow.revision + 1, reachedKit: false, affects: "next_call_only", message: "Published." });
          }),
      ),
    };
    renderAt(port, `/phones/${phone.kitId}/flow`);
    await user.click(await screen.findByRole("button", { name: /Apply 1 draft/ }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Who gets these changes?");
    expect(dialog).toHaveTextContent("Desk Handset and Kitchen");
    expect(dialog).toHaveTextContent("next call only");
    expect(dialog).toHaveTextContent("No phone is in a call on this flow.");
    expect(screen.queryByRole("button", { name: "Make a copy instead" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Start a new flow" })).not.toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(asked.apply).toBe(0);
    await user.click(screen.getByRole("button", { name: /Apply 1 draft/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Desk Handset and Kitchen" }));
    expect(await screen.findByRole("button", { name: "Applying" })).toBeInTheDocument();
    expect(asked.apply).toBe(1);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    finish.run();
    expect(await screen.findByText(/is published for this flow/)).toBeInTheDocument();
  });

  it("offers the household flows and no new-flow editor", async () => {
    const user = userEvent.setup();
    const snapshot = await sample();
    const phone = snapshot.kits[0]!;
    const choice = {
      ...snapshot.flows[0]!,
      flowId: "flow_other_sample",
      name: "Other flow",
    };
    const assigned: string[] = [];
    const port = {
      ...snapshotPort({ ...snapshot, flows: [...snapshot.flows, choice] }),
      assignFlowToKit: vi.fn<DashboardPort["assignFlowToKit"]>(async (input) => {
        assigned.push(input.flowId);
        return { ok: true, kitId: phone.kitId, flowId: input.flowId, revision: 1, forked: false, unchanged: false, affects: "next_call_only", message: "Assigned." };
      }),
    };
    renderAt(port, `/phones/${phone.kitId}/flow`);
    expect(screen.queryByRole("button", { name: "Start a new flow" })).not.toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: "Use a different flow" }));
    const list = await screen.findByRole("list", { name: "Household flows" });
    expect(list).not.toHaveTextContent("Start a new flow");
    const pick = screen.getByRole("button", { name: choice.name });
    pick.focus();
    fireEvent.click(pick);
    fireEvent.click(pick);
    expect(assigned).toEqual([choice.flowId]);
    expect(await screen.findByText(`${choice.name} is the flow for this phone from the next call. A call in progress keeps the flow it started with.`)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Use a different flow" })).toHaveFocus();
  });

  it("clears the success note when the next pick is refused", async () => {
    const user = userEvent.setup();
    const snapshot = await sample();
    const phone = snapshot.kits[0]!;
    const base = snapshot.flows[0]!;
    const first = { ...base, flowId: "flow_other_a", name: "Flow A" };
    const second = { ...base, flowId: "flow_other_b", name: "Flow B" };
    const port = {
      ...snapshotPort({ ...snapshot, flows: [...snapshot.flows, first, second] }),
      assignFlowToKit: vi.fn<DashboardPort["assignFlowToKit"]>(async (input) => {
        if (input.flowId === second.flowId) return { ok: false, error: "adapter_failed", forked: false, message: "The Worker refused the request (400, bad). Nothing was changed." };
        return { ok: true, kitId: phone.kitId, flowId: input.flowId, revision: 1, forked: false, unchanged: false, affects: "next_call_only", message: "Assigned." };
      }),
    };
    renderAt(port, `/phones/${phone.kitId}/flow`);
    await user.click(await screen.findByRole("button", { name: "Use a different flow" }));
    await user.click(screen.getByRole("button", { name: first.name }));
    const success = `${first.name} is the flow for this phone from the next call. A call in progress keeps the flow it started with.`;
    expect(await screen.findByText(success)).toBeInTheDocument();
    const region = document.getElementById("flow-assigned-note");
    expect(screen.getByRole("button", { name: "Use a different flow" })).toHaveAccessibleDescription(success);
    await user.click(screen.getByRole("button", { name: "Use a different flow" }));
    await user.click(screen.getByRole("button", { name: second.name }));
    expect(await screen.findByText("The Worker refused the request (400, bad). Nothing was changed.")).toBeInTheDocument();
    expect(screen.queryByText(success)).not.toBeInTheDocument();
    expect(document.getElementById("flow-assigned-note")).toBe(region);
    expect(region).toHaveTextContent("");
    expect(screen.getByRole("button", { name: "Use a different flow" })).not.toHaveAttribute("aria-describedby");
  });

  it("clears the success note when the address changes to another phone", async () => {
    const user = userEvent.setup();
    const snapshot = await sample();
    const first = snapshot.kits[0]!;
    const second = { ...first, kitId: "kit_second_handset", displayName: "Kitchen" };
    const choice = { ...snapshot.flows[0]!, flowId: "flow_other_sample", name: "Other flow" };
    const port = {
      ...snapshotPort({ ...snapshot, kits: [first, second], flows: [...snapshot.flows, choice] }),
      assignFlowToKit: vi.fn<DashboardPort["assignFlowToKit"]>(async () => ({
        ok: true,
        kitId: first.kitId,
        flowId: choice.flowId,
        revision: 1,
        forked: false,
        unchanged: false,
        affects: "next_call_only",
        message: "Assigned.",
      })),
    };
    const view = renderAt(port, `/phones/${first.kitId}/flow`);
    const success = `${choice.name} is the flow for this phone from the next call. A call in progress keeps the flow it started with.`;
    await user.click(await screen.findByRole("button", { name: "Use a different flow" }));
    await user.click(screen.getByRole("button", { name: choice.name }));
    expect(await screen.findByText(success)).toBeInTheDocument();
    await act(() => view.router.navigate(`/phones/${second.kitId}/flow`));
    expect(await screen.findByText(/Kitchen · when someone picks up/)).toBeInTheDocument();
    expect(screen.queryByText(success)).not.toBeInTheDocument();
    expect(document.getElementById("flow-assigned-note")).toHaveTextContent("");
  });

  it("drops a refused pick and its open list when the phone changes", async () => {
    const user = userEvent.setup();
    const snapshot = await sample();
    const first = snapshot.kits[0]!;
    const second = { ...first, kitId: "kit_second_handset", displayName: "Kitchen" };
    const choice = { ...snapshot.flows[0]!, flowId: "flow_other_sample", name: "Other flow" };
    const port = {
      ...snapshotPort({ ...snapshot, kits: [first, second], flows: [...snapshot.flows, choice] }),
      assignFlowToKit: vi.fn<DashboardPort["assignFlowToKit"]>(async () => ({
        ok: false as const,
        error: "adapter_failed" as const,
        forked: false,
        message: "The Worker refused the request (400, bad). Nothing was changed.",
      })),
    };
    const view = renderAt(port, `/phones/${first.kitId}/flow`);
    await user.click(await screen.findByRole("button", { name: "Use a different flow" }));
    await user.click(screen.getByRole("button", { name: choice.name }));
    expect(await screen.findByText("The Worker refused the request (400, bad). Nothing was changed.")).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Household flows" })).toBeInTheDocument();
    await act(() => view.router.navigate(`/phones/${second.kitId}/flow`));
    expect(await screen.findByText(/Kitchen · when someone picks up/)).toBeInTheDocument();
    expect(screen.queryByText("The Worker refused the request (400, bad). Nothing was changed.")).not.toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Household flows" })).not.toBeInTheDocument();
  });

  it("says when a phone has no flow and still offers the picker", async () => {
    const snapshot = await sample();
    const phone = { ...snapshot.kits[0]!, flowId: "" };
    renderAt(snapshotPort(withKit(snapshot, phone)), `/phones/${phone.kitId}/flow`);
    // One heading says so: the flow card's. The flow below adds only the picker.
    expect(await screen.findByRole("heading", { name: "No flow yet" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "No flow yet. Set one up." })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Use a different flow" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Start a new flow" })).not.toBeInTheDocument();
  });

  it("keeps the success note when a phone with no flow gets one", async () => {
    const user = userEvent.setup();
    const snapshot = await sample();
    const choice = snapshot.flows[0]!;
    const phone = { ...snapshot.kits[0]!, flowId: "" };
    let saved = false;
    const kits = () => [{ ...phone, flowId: saved ? choice.flowId : "" }];
    const port = {
      ...snapshotPort({ ...snapshot, kits: kits() }),
      assignFlowToKit: vi.fn<DashboardPort["assignFlowToKit"]>(async () => {
        saved = true;
        return { ok: true as const, kitId: phone.kitId, flowId: choice.flowId, revision: 1, forked: false, unchanged: false, affects: "next_call_only" as const, message: "Assigned." };
      }),
      read: async () => ({ ok: true as const, snapshot: { ...snapshot, kits: kits() } }),
    };
    renderAt(port, `/phones/${phone.kitId}/flow`);
    await user.click(await screen.findByRole("button", { name: "Use a different flow" }));
    await user.click(await screen.findByRole("button", { name: choice.name }));
    expect(await screen.findByRole("heading", { name: choice.name })).toBeInTheDocument();
    expect(screen.getByText(`${choice.name} is the flow for this phone from the next call. A call in progress keeps the flow it started with.`)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Use a different flow" })).toHaveFocus();
  });

  it("keeps the preview when an old preview address has a trailing slash", async () => {
    const snapshot = await sample();
    const phone = snapshot.kits[0]!;
    renderAt(snapshotPort(snapshot), `/flows/${phone.flowId}/preview/`);
    expect(await screen.findByRole("heading", { name: `Preview: ${snapshot.flows.find((flow) => flow.flowId === phone.flowId)?.name}` })).toBeInTheDocument();
  });

  it("does not call prompts read-only", async () => {
    const snapshot = await sample();
    const phone = snapshot.kits[0]!;
    const off = renderAt(snapshotPort({ ...snapshot, promptEditing: false }), `/phones/${phone.kitId}/flow`);
    expect(await screen.findByRole("heading", { name: snapshot.flows.find((item) => item.flowId === phone.flowId)!.name })).toBeInTheDocument();
    expect(screen.queryByText(/prompts are read-only/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/currently read-only/i)).not.toBeInTheDocument();
    off.unmount();
    renderAt(snapshotPort({ ...snapshot, promptEditing: true }), `/phones/${phone.kitId}/flow`);
    expect(await screen.findByText(/You can edit agent prompts and step labels/)).toBeInTheDocument();
  });
});
