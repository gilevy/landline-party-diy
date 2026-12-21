import { describe, expect, it } from "vitest";
import { chooseRingTargets, validateGroupName } from "../../shared/contracts/group";
import { UnconfiguredAdapter } from "@/port/unconfigured-adapter";
import type { DashboardPort, DashboardSnapshot } from "@/port/types";
import { SamplePreviewAdapter } from "../preview/sample-adapter";

async function snapshotOf(adapter: DashboardPort): Promise<DashboardSnapshot> {
  const result = await adapter.read();
  if (!result.ok) throw new Error(result.message);
  return result.snapshot;
}

describe("group rules (dashboard copy)", () => {
  it("rings every phone not in use and skips the one in use", () => {
    const phones = [
      { kitId: "kit_a", idle: false },
      { kitId: "kit_b", idle: true },
      { kitId: "kit_c", idle: true },
    ];
    expect(chooseRingTargets("all_idle_kits", phones)).toEqual({ ok: true, kitIds: ["kit_b", "kit_c"], retry: false });
    expect(chooseRingTargets("one_idle_kit", phones)).toEqual({ ok: true, kitIds: ["kit_b"], retry: false });
    expect(chooseRingTargets("all_idle_kits", [{ kitId: "kit_a", idle: false }]).ok).toBe(false);
  });

  it("refuses emergency-like names and leaves ordinary ones alone", () => {
    for (const name of ["911", "9-1-1", "Emergency", "Police", "Fire Department"]) {
      expect(validateGroupName(name), name).toEqual({ ok: false, error: "emergency_name_refused" });
    }
    for (const name of ["Sosa's room", "Room 1120", "Fireplace", "Room 101", "Rooms 1-10"]) expect(validateGroupName(name).ok, name).toBe(true);
    expect(validateGroupName("101")).toEqual({ ok: false, error: "emergency_name_refused" });
  });

  it("reads through invisible characters and full-width or other-script digits", () => {
    const refused = { ok: false, error: "emergency_name_refused" };
    for (const name of [`Pol${String.fromCodePoint(0x200d)}ice`, "\uff19\uff11\uff11", "\u0669\u0661\u0661", "P\u00f3lice"]) {
      expect(validateGroupName(name), name).toEqual(refused);
    }
    for (const code of [0x200b, 0x202e, 0xfeff]) {
      expect(validateGroupName(`Pol${String.fromCodePoint(code)}ice`), code.toString(16)).toEqual({ ok: false, error: "invalid_group_name" });
    }
  });
});

describe("group name rules kept in step with the Worker copy", () => {
  it("reads letters and digits written together apart, and joins numbers split by a hyphen, dot or slash", () => {
    for (const name of ["Police911", "Call911", "SOS999", "9-11", "9.11", "Room911"]) {
      expect(validateGroupName(name), name).toEqual({ ok: false, error: "emergency_name_refused" });
    }
  });

  it("refuses 000 and 911911 anywhere, and any emergency number right after call or dial, but not room numbers", () => {
    for (const name of ["Call 000", "Den 000", "Call 911911", "Dial 110", "Call 101"]) {
      expect(validateGroupName(name), name).toEqual({ ok: false, error: "emergency_name_refused" });
    }
    for (const name of ["Room 110", "Room 1-10", "Desk 9 11", "Dial room 110", "Rooms 1-12", "Floors 9-11", "Phone 101", "Ring 100"]) {
      expect(validateGroupName(name), name).toEqual({ ok: true, name });
    }
  });

  it("treats names that only look the same as taken", () => {
    const taken = { ok: false, error: "group_name_taken" };
    expect(validateGroupName(`Kit${String.fromCodePoint(0x200d)}chen`, { taken: ["Kitchen"] })).toEqual(taken);
    expect(validateGroupName("\uff2b\uff49\uff54\uff43\uff48\uff45\uff4e", { taken: ["Kitchen"] })).toEqual(taken);
    for (const blank of [0xfe0f, 0x3164, 0x115f, 0xffa0, 0x2800]) {
      expect(validateGroupName(`Kitchen${String.fromCodePoint(blank)}`, { taken: ["Kitchen"] }), blank.toString(16)).toEqual(taken);
    }
    expect(validateGroupName("Kitchen 2", { taken: ["Kitchen"] }).ok).toBe(true);
  });
});

describe("sample adapter groups", () => {
  it("reports groups as editable, with a ring time and a version", async () => {
    const snapshot = await snapshotOf(new SamplePreviewAdapter());
    expect(snapshot.groupsEditable).toBe(true);
    expect(snapshot.groups).toEqual([
      { groupId: "group_front_room", displayName: "Front Room", ringPolicy: "one_idle_kit", ringSeconds: 30, version: 1, kitCount: 1 },
    ]);
  });

  it("creates an empty group that rings every phone not in use for 30 seconds", async () => {
    const adapter = new SamplePreviewAdapter();
    const created = await adapter.createGroup("  Kitchen  ");
    expect(created).toMatchObject({ ok: true, group: { displayName: "Kitchen", ringPolicy: "all_idle_kits", ringSeconds: 30, version: 1, kitCount: 0 } });
    if (!created.ok) return;
    // The id is made by the adapter, never from the name.
    expect(created.group.groupId).toMatch(/^group_sample_\d+$/);
    const snapshot = await snapshotOf(adapter);
    expect(snapshot.groups.map((group) => group.displayName)).toEqual(["Front Room", "Kitchen"]);
    // The phone-first path is untouched: the phone still has its group and flow.
    expect(snapshot.kits[0]).toMatchObject({ kitId: "kit_desk_handset", groupId: "group_front_room", flowId: "flow_agent_first_desk" });
  });

  it("refuses a bad, taken, or emergency-like name and creates nothing", async () => {
    const adapter = new SamplePreviewAdapter();
    expect(await adapter.createGroup("   ")).toMatchObject({ ok: false, error: "invalid_group_name" });
    expect(await adapter.createGroup("front room")).toMatchObject({ ok: false, error: "group_name_taken" });
    expect(await adapter.createGroup("Call 911")).toMatchObject({ ok: false, error: "emergency_name_refused" });
    expect((await snapshotOf(adapter)).groups).toHaveLength(1);
  });

  it("stops at twelve groups", async () => {
    const adapter = new SamplePreviewAdapter();
    for (let index = 2; index <= 12; index += 1) expect((await adapter.createGroup(`Room ${index + 20}`)).ok).toBe(true);
    expect(await adapter.createGroup("One too many")).toMatchObject({ ok: false, error: "group_limit" });
    expect((await snapshotOf(adapter)).groups).toHaveLength(12);
  });

  it("applies a rename and ring time together, for the next ring only", async () => {
    const adapter = new SamplePreviewAdapter();
    const updated = await adapter.updateGroup({ groupId: "group_front_room", baseVersion: 1, displayName: "Living room", ringSeconds: 15 });
    expect(updated).toMatchObject({ ok: true, unchanged: false, affects: "next_ring_only", group: { displayName: "Living room", ringSeconds: 15, version: 2 } });
    const snapshot = await snapshotOf(adapter);
    expect(snapshot.groups[0]).toMatchObject({ displayName: "Living room", ringSeconds: 15, version: 2 });
    expect(snapshot.kits[0]?.groupDisplayName).toBe("Living room");
  });

  it("keeps the version when nothing differs, and lets a group keep its own name", async () => {
    const adapter = new SamplePreviewAdapter();
    const same = await adapter.updateGroup({ groupId: "group_front_room", baseVersion: 1, displayName: "Front Room", ringSeconds: 30 });
    expect(same).toMatchObject({ ok: true, unchanged: true, group: { version: 1 } });
  });

  it("refuses an edit made on an old version, a ring time out of range, and an unknown group", async () => {
    const adapter = new SamplePreviewAdapter();
    await adapter.updateGroup({ groupId: "group_front_room", baseVersion: 1, ringSeconds: 20 });
    expect(await adapter.updateGroup({ groupId: "group_front_room", baseVersion: 1, displayName: "Late edit" })).toMatchObject({
      ok: false,
      error: "version_conflict",
      currentVersion: 2,
    });
    for (const ringSeconds of [9, 31, 45, 12.5]) {
      expect(await adapter.updateGroup({ groupId: "group_front_room", baseVersion: 2, ringSeconds })).toMatchObject({ ok: false, error: "ring_seconds_out_of_range" });
    }
    expect(await adapter.updateGroup({ groupId: "group_nowhere", baseVersion: 1, ringSeconds: 20 })).toMatchObject({ ok: false, error: "unknown_group" });
    expect((await snapshotOf(adapter)).groups[0]).toMatchObject({ displayName: "Front Room", ringSeconds: 20, version: 2 });
  });

  it("moves a phone to another group without touching its flow", async () => {
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    const before = await snapshotOf(adapter);
    const hall = before.kits.find((kit) => kit.kitId === "kit_hall_handset");
    const moved = await adapter.moveKitToGroup("kit_hall_handset", "group_front_room");
    expect(moved).toMatchObject({ ok: true, unchanged: false, affects: "next_ring_only", groupId: "group_front_room" });
    const after = await snapshotOf(adapter);
    expect(after.kits.find((kit) => kit.kitId === "kit_hall_handset")).toMatchObject({
      groupId: "group_front_room",
      groupDisplayName: "Front Room",
      flowId: hall?.flowId,
      revision: hall?.revision,
    });
    expect(after.groups.map((group) => [group.groupId, group.kitCount])).toEqual([
      ["group_front_room", 2],
      ["group_hall", 0],
    ]);
    expect(await adapter.moveKitToGroup("kit_hall_handset", "group_front_room")).toMatchObject({ ok: true, unchanged: true });
    expect(await adapter.moveKitToGroup("kit_nowhere", "group_hall")).toMatchObject({ ok: false, error: "unknown_kit" });
    expect(await adapter.moveKitToGroup("kit_hall_handset", "group_nowhere")).toMatchObject({ ok: false, error: "unknown_group" });
  });

  it("deletes only an empty group, never the last one, and only on the current version", async () => {
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    expect(await adapter.deleteGroup("group_hall", 1)).toMatchObject({ ok: false, error: "group_not_empty" });
    await adapter.moveKitToGroup("kit_hall_handset", "group_front_room");
    expect(await adapter.deleteGroup("group_hall", 7)).toMatchObject({ ok: false, error: "version_conflict", currentVersion: 1 });
    expect(await adapter.deleteGroup("group_hall", 1)).toMatchObject({ ok: true, groupId: "group_hall" });
    expect((await snapshotOf(adapter)).groups.map((group) => group.groupId)).toEqual(["group_front_room"]);
    expect(await adapter.deleteGroup("group_hall", 1)).toMatchObject({ ok: false, error: "unknown_group" });

    const single = new SamplePreviewAdapter();
    const empty = await single.createGroup("Spare");
    if (!empty.ok) throw new Error(empty.message);
    await single.moveKitToGroup("kit_desk_handset", empty.group.groupId);
    expect(await single.deleteGroup("group_front_room", 1)).toMatchObject({ ok: true });
    // The one group left holds the phone. While any phone exists the last group is never empty, so this is the
    // refusal a reader meets; `last_group` is the guard behind it for a sample with no phones.
    expect(await single.deleteGroup(empty.group.groupId, 1)).toMatchObject({ ok: false, error: "group_not_empty" });
  });
});

describe("adapters that cannot edit groups", () => {
  it("leaves the group methods off the unconfigured adapter", () => {
    const port: DashboardPort = new UnconfiguredAdapter();
    expect(port.createGroup).toBeUndefined();
    expect(port.updateGroup).toBeUndefined();
    expect(port.deleteGroup).toBeUndefined();
    expect(port.moveKitToGroup).toBeUndefined();
    expect(port.ringGroup).toBeUndefined();
  });

  it("does not offer a group ring from the sample, which has no phones to ring", () => {
    const port: DashboardPort = new SamplePreviewAdapter();
    expect(port.ringGroup).toBeUndefined();
  });
});
