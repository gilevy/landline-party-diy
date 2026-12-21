import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { DashboardPort, DashboardSnapshot, GroupRingResult } from "@/port/types";
import { SamplePreviewAdapter } from "../preview/sample-adapter";
import { renderAt } from "./render";
import { snapshotPort } from "./support";

/** Ring groups live on the phone page. These tests open Desk Handset. */
function renderGroups(port: DashboardPort) {
  return renderAt(port, "/phones/kit_desk_handset/settings");
}

async function snapshotOf(adapter: DashboardPort): Promise<DashboardSnapshot> {
  const result = await adapter.read();
  if (!result.ok) throw new Error(result.message);
  return result.snapshot;
}

async function groupCard(name: string): Promise<HTMLElement> {
  const heading = await screen.findByRole("heading", { name, level: 2 });
  const card = heading.closest("section");
  if (!card) throw new Error(`no group card for ${name}`);
  return card;
}

describe("Phones page: group header", () => {
  it("says how a group rings in plain words and keeps the phone-first path", async () => {
    renderGroups(new SamplePreviewAdapter({ scenario: "shared" }));
    await screen.findByRole("heading", { name: "Desk Handset", level: 1 });
    expect(within(await groupCard("Front Room")).getByText("1 phone · Rings one phone that is not in use, for 30 seconds")).toBeInTheDocument();
    // The phone page is the way in. Its Flow section opens this phone's flow.
    expect(screen.getByRole("link", { name: "Flow" })).toHaveAttribute("href", "/phones/kit_desk_handset/flow");
    expect(screen.getByText("In group").parentElement).toHaveTextContent("In group Front Room");
  });

  it("shows groups read-only when the adapter cannot edit them", async () => {
    const snapshot = await snapshotOf(new SamplePreviewAdapter({ scenario: "shared" }));
    renderGroups(snapshotPort({ ...snapshot, groupsEditable: false }));
    expect(within(await groupCard("Front Room")).getByText(/1 phone/)).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Hall", level: 2 })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Edit group/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "+ New group" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Move .* to another group/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Ring group/ })).not.toBeInTheDocument();
  });

  it("shows groups read-only when the source reports editing but has no edit methods", async () => {
    const snapshot = await snapshotOf(new SamplePreviewAdapter({ scenario: "shared" }));
    // snapshotPort has no group methods.
    renderGroups(snapshotPort({ ...snapshot, groupsEditable: true, groupRingAvailable: true }));
    expect(await screen.findByRole("heading", { name: "Front Room", level: 2 })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Edit group/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "+ New group" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Move .* to another group/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Ring group/ })).not.toBeInTheDocument();
  });

  it("describes each group by the ring rule reported for it, in the header and in Edit", async () => {
    const base = await snapshotOf(new SamplePreviewAdapter());
    const adapter = new SamplePreviewAdapter();
    const groups = [...base.groups, { groupId: "group_all", displayName: "Everyone", ringPolicy: "all_idle_kits", ringSeconds: 20, version: 1, kitCount: 0 }];
    vi.spyOn(adapter, "read").mockResolvedValue({ ok: true, snapshot: { ...base, groups } });
    renderGroups(adapter);
    // The sample's Front Room is reported as ringing one phone.
    await userEvent.click(await screen.findByRole("button", { name: "Edit group Front Room" }));
    let dialog = within(await screen.findByRole("dialog", { name: "Edit group" }));
    expect(dialog.getByText("Ringing this group rings one phone in it that is not in use.")).toBeInTheDocument();
    expect(dialog.queryByText(/rings every phone/)).not.toBeInTheDocument();
    await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(within(await groupCard("Everyone")).getByText("0 phones · Rings every phone not in use, for 20 seconds")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Edit group Everyone" }));
    dialog = within(await screen.findByRole("dialog", { name: "Edit group" }));
    expect(dialog.getByText(/rings every phone in it that is not in use/)).toBeInTheDocument();
  });

  it("does not offer Move when there is only one group", async () => {
    renderGroups(new SamplePreviewAdapter());
    expect(await screen.findByRole("button", { name: "Edit group Front Room" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Move .* to another group/ })).not.toBeInTheDocument();
  });
});

describe("Phones page: ring a group", () => {
  async function ringPort(result: GroupRingResult) {
    const base = await snapshotOf(new SamplePreviewAdapter({ scenario: "shared" }));
    const ringGroup = vi.fn(async (_groupId: string) => result);
    const ring = vi.fn();
    const port: DashboardPort = { ...snapshotPort({ ...base, ringAvailable: true, groupRingAvailable: true, groupsEditable: false }), ringGroup };
    return { port: { ...port, ring: ring as unknown as DashboardPort["ring"] }, ringGroup, ring };
  }

  it("rings from the group header, names who rang and who was skipped, and has no Ring on the phone card", async () => {
    const { port, ringGroup, ring } = await ringPort({
      ok: true,
      outcome: "ringing",
      rang: ["kit_desk_handset"],
      skipped: [],
      retry: false,
      message: "Rang Desk Handset. The first phone picked up answers and the rest stop. Nothing retries.",
    });
    renderGroups(port);
    expect(await screen.findByRole("button", { name: "Ring group Front Room" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Ring" })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Ring group Front Room" }));
    expect(await within(await groupCard("Front Room")).findByText(/Rang Desk Handset\./)).toBeInTheDocument();
    expect(ringGroup).toHaveBeenCalledExactlyOnceWith("group_front_room");
    expect(ring).not.toHaveBeenCalled();
  });

  it("says nothing rang when every phone is in use or offline", async () => {
    const { port } = await ringPort({
      ok: true,
      outcome: "no_answer",
      rang: [],
      skipped: [{ kitId: "kit_desk_handset", why: "in_use" }],
      retry: false,
      message: "Every phone in Front Room is in use or offline, so nothing rang. Desk Handset is in use. Nothing retries.",
    });
    renderGroups(port);
    await userEvent.click(await screen.findByRole("button", { name: "Ring group Front Room" }));
    expect(await screen.findByText(/so nothing rang\. Desk Handset is in use\./)).toBeInTheDocument();
  });

  it("shows the group's ring time and no per-phone Ring", async () => {
    // Quiet Bill v9 dropped the card's Ring (it rings the first idle phone in the group, not that phone).
    // The group header still reports the group's own ring time.
    const base = await snapshotOf(new SamplePreviewAdapter());
    const groups = base.groups.map((group) => ({ ...group, ringSeconds: 15 }));
    renderGroups(snapshotPort({ ...base, groups, ringAvailable: true, groupRingAvailable: false }));
    expect(await screen.findByText(/for 15 seconds/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Ring" })).not.toBeInTheDocument();
    expect(screen.queryByText(/does not use the group's ring time/)).not.toBeInTheDocument();
  });

  it("offers neither a per-phone Ring nor Ring group until the adapter can ring the group", async () => {
    // Same decision: no per-phone Ring, and no Ring group until the adapter can ring the whole group.
    const base = await snapshotOf(new SamplePreviewAdapter());
    renderGroups(snapshotPort({ ...base, ringAvailable: true }));
    expect(await screen.findByRole("heading", { name: "Front Room", level: 2 })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Ring" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Ring group/ })).not.toBeInTheDocument();
  });
});

describe("Phones page: edit a group", () => {
  it("changes nothing until Apply, then applies name and ring time together", async () => {
    const adapter = new SamplePreviewAdapter();
    const update = vi.spyOn(adapter, "updateGroup");
    renderGroups(adapter);
    await userEvent.click(await screen.findByRole("button", { name: "Edit group Front Room" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Edit group" }));
    expect(dialog.getByText("Ringing this group rings one phone in it that is not in use.")).toBeInTheDocument();
    const name = dialog.getByLabelText("Name");
    await userEvent.clear(name);
    await userEvent.type(name, "Living room");
    await userEvent.selectOptions(dialog.getByLabelText("Ring for"), "15");
    expect(update).not.toHaveBeenCalled();
    expect(dialog.getByText("Changes apply to the next ring.")).toBeInTheDocument();
    await userEvent.click(dialog.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(update).toHaveBeenCalledExactlyOnceWith({ groupId: "group_front_room", baseVersion: 1, displayName: "Living room", ringSeconds: 15 });
    expect(await screen.findByRole("heading", { name: "Living room", level: 2 })).toBeInTheDocument();
    expect(screen.getByText("1 phone · Rings one phone that is not in use, for 15 seconds")).toBeInTheDocument();
    expect(screen.getByText("Living room is updated in preview memory. It affects the next ring only.")).toBeInTheDocument();
  });

  it("discards the edits on Cancel and sends nothing", async () => {
    const adapter = new SamplePreviewAdapter();
    const update = vi.spyOn(adapter, "updateGroup");
    renderGroups(adapter);
    await userEvent.click(await screen.findByRole("button", { name: "Edit group Front Room" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Edit group" }));
    await userEvent.type(dialog.getByLabelText("Name"), " changed");
    await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(update).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { name: "Front Room", level: 2 })).toBeInTheDocument();
  });

  it("closes without a request when Apply is pressed with nothing changed", async () => {
    const adapter = new SamplePreviewAdapter();
    const update = vi.spyOn(adapter, "updateGroup");
    renderGroups(adapter);
    await userEvent.click(await screen.findByRole("button", { name: "Edit group Front Room" }));
    await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(update).not.toHaveBeenCalled();
  });

  it("keeps the form open and says why when a name is refused", async () => {
    renderGroups(new SamplePreviewAdapter());
    await userEvent.click(await screen.findByRole("button", { name: "Edit group Front Room" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Edit group" }));
    const name = dialog.getByLabelText("Name");
    await userEvent.clear(name);
    await userEvent.type(name, "Police");
    await userEvent.click(dialog.getByRole("button", { name: "Apply" }));
    expect(await dialog.findByRole("alert")).toHaveTextContent("A group cannot be named after an emergency service or number");
    // The page behind an open dialog is hidden from assistive tech, so it is read with `hidden`.
    expect(screen.getByRole("heading", { name: "Front Room", level: 2, hidden: true })).toBeInTheDocument();
  });

  it("shows the group as it is now when someone else changed it first", async () => {
    const adapter = new SamplePreviewAdapter();
    renderGroups(adapter);
    await userEvent.click(await screen.findByRole("button", { name: "Edit group Front Room" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Edit group" }));
    // Another editor applies a change while this form is open.
    await adapter.updateGroup({ groupId: "group_front_room", baseVersion: 1, displayName: "Den", ringSeconds: 20 });
    await userEvent.selectOptions(dialog.getByLabelText("Ring for"), "10");
    await userEvent.click(dialog.getByRole("button", { name: "Apply" }));
    expect(await dialog.findByRole("alert")).toHaveTextContent("This group changed since you opened it, so nothing was changed.");
    await waitFor(() => expect(dialog.getByLabelText("Name")).toHaveValue("Den"));
    expect(dialog.getByLabelText("Ring for")).toHaveValue("20");
  });

  it("keeps the name read-only while an edit is in flight, then unlocks it", async () => {
    const adapter = new SamplePreviewAdapter();
    let finish: (value: Awaited<ReturnType<SamplePreviewAdapter["updateGroup"]>>) => void = () => undefined;
    vi.spyOn(adapter, "updateGroup").mockImplementation(() => new Promise((resolve) => {
      finish = resolve;
    }));
    renderGroups(adapter);
    await userEvent.click(await screen.findByRole("button", { name: "Edit group Front Room" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Edit group" }));
    const name = dialog.getByLabelText("Name");
    expect(name).toHaveAttribute("aria-disabled", "false");
    await userEvent.type(name, " changed");
    await userEvent.click(dialog.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(dialog.getByLabelText("Name")).toHaveAttribute("aria-disabled", "true"));
    expect(dialog.getByLabelText("Name")).toHaveAttribute("readonly");
    finish({ ok: false, error: "adapter_failed", message: "The request failed. Nothing changed." });
    await waitFor(() => expect(dialog.getByLabelText("Name")).toHaveAttribute("aria-disabled", "false"));
    expect(dialog.getByLabelText("Name")).not.toHaveAttribute("readonly");
  });
});

describe("Phones page: new group and delete", () => {
  it("creates an empty group and says it rings nothing yet", async () => {
    renderGroups(new SamplePreviewAdapter());
    await userEvent.click(await screen.findByRole("button", { name: "+ New group" }));
    const dialog = within(await screen.findByRole("dialog", { name: "New group" }));
    expect(dialog.getByRole("button", { name: "Create group" })).toHaveAttribute("aria-disabled", "true");
    await userEvent.type(dialog.getByLabelText("Name"), "Kitchen");
    await userEvent.click(dialog.getByRole("button", { name: "Create group" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    const card = within(await groupCard("Kitchen"));
    expect(card.getByText("0 phones · Rings every phone not in use, for 30 seconds")).toBeInTheDocument();
    expect(card.getByText(/No phones yet\. Use Move in a phone's details to put it here\./)).toBeInTheDocument();
    expect(screen.getByText(/Created Kitchen in preview memory/)).toBeInTheDocument();
  });

  it("keeps the name read-only while a new group is being created, then unlocks it", async () => {
    const adapter = new SamplePreviewAdapter();
    let finish: (value: Awaited<ReturnType<SamplePreviewAdapter["createGroup"]>>) => void = () => undefined;
    vi.spyOn(adapter, "createGroup").mockImplementation(() => new Promise((resolve) => {
      finish = resolve;
    }));
    renderGroups(adapter);
    await userEvent.click(await screen.findByRole("button", { name: "+ New group" }));
    const dialog = within(await screen.findByRole("dialog", { name: "New group" }));
    const name = dialog.getByLabelText("Name");
    expect(name).toHaveAttribute("aria-disabled", "false");
    await userEvent.type(name, "Kitchen");
    await userEvent.click(dialog.getByRole("button", { name: "Create group" }));
    await waitFor(() => expect(dialog.getByLabelText("Name")).toHaveAttribute("aria-disabled", "true"));
    expect(dialog.getByLabelText("Name")).toHaveAttribute("readonly");
    finish({ ok: false, error: "adapter_failed", message: "The request failed. No group was created." });
    await waitFor(() => expect(dialog.getByLabelText("Name")).toHaveAttribute("aria-disabled", "false"));
    expect(dialog.getByLabelText("Name")).not.toHaveAttribute("readonly");
  });

  it("refuses an emergency-like or taken name in the dialog and creates nothing", async () => {
    renderGroups(new SamplePreviewAdapter());
    await userEvent.click(await screen.findByRole("button", { name: "+ New group" }));
    const dialog = within(await screen.findByRole("dialog", { name: "New group" }));
    // Submitted from the keyboard, as someone typing a name would.
    await userEvent.type(dialog.getByLabelText("Name"), "911{Enter}");
    expect(await dialog.findByRole("alert")).toHaveTextContent("No group was created.");
    // Focus stays in the name field after a refusal from the keyboard, so the name can be corrected straight away.
    expect(dialog.getByLabelText("Name")).toHaveFocus();
    await userEvent.clear(dialog.getByLabelText("Name"));
    await userEvent.type(dialog.getByLabelText("Name"), "front room");
    await userEvent.click(dialog.getByRole("button", { name: "Create group" }));
    await waitFor(() => expect(dialog.getByRole("alert")).toHaveTextContent("Another group already has that name."));
    expect(document.querySelectorAll(".group-card")).toHaveLength(1);
  });

  it("will not delete a group that has phones, and says to move them first", async () => {
    renderAt(new SamplePreviewAdapter({ scenario: "shared" }), "/phones/kit_hall_handset/settings");
    await userEvent.click(await screen.findByRole("button", { name: "Edit group Hall" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Edit group" }));
    expect(dialog.getByRole("button", { name: "Delete group" })).toHaveAttribute("aria-disabled", "true");
    expect(dialog.getByText("Move its 1 phone to another group first.")).toBeInTheDocument();
  });

  it("will not delete the only group, and says why", async () => {
    const base = await snapshotOf(new SamplePreviewAdapter());
    const adapter = new SamplePreviewAdapter();
    const remove = vi.spyOn(adapter, "deleteGroup");
    vi.spyOn(adapter, "read").mockResolvedValue({ ok: true, snapshot: { ...base, groups: base.groups.map((group) => ({ ...group, kitCount: 0 })) } });
    renderGroups(adapter);
    await userEvent.click(await screen.findByRole("button", { name: "Edit group Front Room" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Edit group" }));
    expect(dialog.getByText("This is the only group, and every phone needs one.")).toBeInTheDocument();
    const button = dialog.getByRole("button", { name: "Delete group" });
    expect(button).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(button);
    expect(remove).not.toHaveBeenCalled();
  });

  it("closes the edit form and says so on the page when the group is gone", async () => {
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    vi.spyOn(adapter, "updateGroup").mockResolvedValue({ ok: false, error: "unknown_group", message: "That group is not on the Worker any more. Nothing changed." });
    renderAt(adapter, "/phones/kit_hall_handset/settings");
    await userEvent.click(await screen.findByRole("button", { name: "Edit group Hall" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Edit group" }));
    await userEvent.clear(dialog.getByLabelText("Name"));
    await userEvent.type(dialog.getByLabelText("Name"), "Hallway{Enter}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.getByText("That group is not on the Worker any more. Nothing changed.")).toBeInTheDocument();
  });

  it("keeps focus on Create while a refused name is shown", async () => {
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    renderGroups(adapter);
    await userEvent.click(await screen.findByRole("button", { name: "+ New group" }));
    const dialog = within(await screen.findByRole("dialog", { name: "New group" }));
    await userEvent.type(dialog.getByLabelText("Name"), "Police");
    const create = dialog.getByRole("button", { name: "Create group" });
    await userEvent.click(create);
    expect(await dialog.findByRole("alert")).toBeInTheDocument();
    expect(create).toHaveFocus();
    expect(create).not.toBeDisabled();
  });

  it("sends a new group's name trimmed with single spaces, as an edit does", async () => {
    const adapter = new SamplePreviewAdapter();
    const create = vi.spyOn(adapter, "createGroup");
    renderGroups(adapter);
    await userEvent.click(await screen.findByRole("button", { name: "+ New group" }));
    const dialog = within(await screen.findByRole("dialog", { name: "New group" }));
    await userEvent.type(dialog.getByLabelText("Name"), "  Back   porch ");
    await userEvent.click(dialog.getByRole("button", { name: "Create group" }));
    await waitFor(() => expect(create).toHaveBeenCalledExactlyOnceWith("Back porch"));
  });

  it("keeps focus on Delete group when the Worker refuses the delete because a phone arrived meanwhile", async () => {
    const adapter = new SamplePreviewAdapter();
    const spare = await adapter.createGroup("Spare");
    if (!spare.ok) throw new Error("the sample did not create the group");
    // Someone else moves a phone into the group while the confirm is open, so the Worker refuses the delete.
    vi.spyOn(adapter, "deleteGroup").mockImplementation(async () => {
      await adapter.moveKitToGroup("kit_desk_handset", spare.group.groupId);
      return { ok: false, error: "group_not_empty", message: "Spare has phones now. Nothing was deleted." };
    });
    renderGroups(adapter);
    await userEvent.click(await screen.findByRole("button", { name: "Edit group Spare" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Edit group" }));
    await userEvent.click(dialog.getByRole("button", { name: "Delete group" }));
    await userEvent.click(dialog.getByRole("button", { name: "Delete Spare" }));
    expect(await dialog.findByText("Spare has phones now. Nothing was deleted.")).toBeInTheDocument();
    const blocked = dialog.getByRole("button", { name: "Delete group" });
    expect(blocked).toHaveAttribute("aria-disabled", "true");
    expect(blocked).toHaveFocus();
  });

  it("deletes an empty group only after a second confirmation", async () => {
    const adapter = new SamplePreviewAdapter();
    await adapter.createGroup("Spare");
    const remove = vi.spyOn(adapter, "deleteGroup");
    renderGroups(adapter);
    await userEvent.click(await screen.findByRole("button", { name: "Edit group Spare" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Edit group" }));
    await userEvent.click(dialog.getByRole("button", { name: "Delete group" }));
    expect(remove).not.toHaveBeenCalled();
    expect(dialog.getByText("Delete Spare? It has no phones. This cannot be undone.")).toBeInTheDocument();
    // The pressed button is gone; focus moves to the confirm's Keep, and back to Delete group when kept.
    expect(dialog.getByRole("button", { name: "Keep group" })).toHaveFocus();
    await userEvent.click(dialog.getByRole("button", { name: "Keep group" }));
    expect(dialog.getByRole("button", { name: "Delete group" })).toHaveFocus();
    await userEvent.click(dialog.getByRole("button", { name: "Delete group" }));
    await userEvent.click(dialog.getByRole("button", { name: "Delete Spare" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(remove).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^group_sample_/), 1);
    expect(screen.queryByRole("heading", { name: "Spare", level: 2 })).not.toBeInTheDocument();
    expect(screen.getByText("Deleted Spare from preview memory.")).toBeInTheDocument();
  });
});

describe("Phones page: move a phone", () => {
  it("moves a phone to another group, says its flow does not change, and leaves the flow alone", async () => {
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    const move = vi.spyOn(adapter, "moveKitToGroup");
    const assign = vi.spyOn(adapter, "assignFlowToKit");
    renderAt(adapter, "/phones/kit_hall_handset/settings");
    await userEvent.click(await screen.findByRole("button", { name: "Move Hall Handset to another group" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Move Hall Handset" }));
    expect(dialog.getByRole("button", { name: "Move" })).toHaveAttribute("aria-disabled", "true");
    expect(dialog.getByRole("radio", { name: /^Hall.*current$/ })).toBeChecked();
    await userEvent.click(dialog.getByRole("radio", { name: /Front Room/ }));
    expect(dialog.getByText("It will ring with Front Room from the next ring. Its flow does not change.")).toBeInTheDocument();
    expect(move).not.toHaveBeenCalled();
    await userEvent.click(dialog.getByRole("button", { name: "Move" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(move).toHaveBeenCalledExactlyOnceWith("kit_hall_handset", "group_front_room");
    expect(assign).not.toHaveBeenCalled();
    expect(within(await groupCard("Front Room")).getByText(/^2 phones/)).toBeInTheDocument();
    expect(within(await groupCard("Hall")).getByText(/No phones yet\./)).toBeInTheDocument();
    expect(screen.getByText("Hall Handset now rings with Front Room, from the next ring. Its flow did not change.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Flow" })).toHaveAttribute("href", "/phones/kit_hall_handset/flow");
  });

  it("moves nothing on Cancel", async () => {
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    const move = vi.spyOn(adapter, "moveKitToGroup");
    renderAt(adapter, "/phones/kit_hall_handset/settings");
    await userEvent.click(await screen.findByRole("button", { name: "Move Hall Handset to another group" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Move Hall Handset" }));
    await userEvent.click(dialog.getByRole("radio", { name: /Front Room/ }));
    await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(move).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { name: "Hall Handset", level: 1 })).toBeInTheDocument();
    expect(within(await groupCard("Hall")).getByText(/1 phone/)).toBeInTheDocument();
  });
});
