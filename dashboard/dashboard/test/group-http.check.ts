import { describe, expect, it } from "vitest";
import { buildReadiness, type FlowStep } from "../../shared/contracts/index";
import { WorkerHttpAdapter, type WorkerDashboardBody } from "../live/http-adapter";

const AGENT: FlowStep = { id: "agent_entry", type: "agent", promptId: "prompt_adult_desk", maxDurationMs: 300000, nextStepId: null };

type Scripted = { status: number; body: Record<string, unknown> };

/** Answers the dashboard read from `body` and every POST from `replies[path]`, recording what was sent. */
function stubWorker(overrides: Partial<WorkerDashboardBody> = {}) {
  const calls: { method: string; path: string; body: unknown; csrf: string | null; credentials: string | null }[] = [];
  const replies = new Map<string, Scripted>();
  const body: WorkerDashboardBody = {
    contractVersion: "v0.2",
    contractRevision: 7,
    groups: [
      { groupId: "group_kitchen", displayName: "Kitchen", ringPolicy: "all_idle_kits", ringSeconds: 30, version: 3, kitCount: 2 },
      { groupId: "group_upstairs", displayName: "Upstairs", ringPolicy: "all_idle_kits", ringSeconds: 15, version: 1, kitCount: 0 },
    ],
    kits: ["kit_wall", "kit_candlestick"].map((kitId, index) => ({
      kitId,
      displayName: index === 0 ? "Wall phone" : "Candlestick",
      groupId: "group_kitchen",
      assignment: { flowId: "flow_agent_first_desk", revision: 1, entryStepId: "agent_entry", entryType: "agent" },
      presence: { status: "unknown" },
    })),
    flows: [{ flowId: "flow_agent_first_desk", applied: { schemaVersion: "v0", flowId: "flow_agent_first_desk", name: "Agent first desk", revision: 1, entryStepId: "agent_entry", steps: [AGENT] }, draft: null }],
    prompts: [{ promptId: "prompt_adult_desk", text: "Operator-authored desk prompt." }],
    readiness: buildReadiness({ secretPresent: false, kitOptedIn: false, modelSetting: "gemini-3.8-live" }) as unknown as Record<string, unknown>,
    ...overrides,
  };
  const fetchImpl: typeof fetch = async (input, init) => {
    const path = String(input);
    const reply = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
    if ((init?.method ?? "GET") === "GET") return reply(200, body);
    calls.push({
      method: init?.method ?? "GET",
      path,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      csrf: new Headers(init?.headers).get("x-yy-request"),
      credentials: init?.credentials ?? null,
    });
    const scripted = replies.get(path);
    return scripted ? reply(scripted.status, scripted.body) : reply(404, { error: "not_found" });
  };
  return { calls, replies, fetchImpl };
}

async function adapterOn(worker: ReturnType<typeof stubWorker>) {
  const port = new WorkerHttpAdapter({ fetchImpl: worker.fetchImpl });
  const read = await port.read();
  if (!read.ok) throw new Error(read.message);
  return { port, snapshot: read.snapshot };
}

const KITCHEN = { groupId: "group_kitchen", displayName: "Kitchen", ringPolicy: "all_idle_kits", ringSeconds: 30, version: 3, kitCount: 2 };

describe("live adapter: what the Worker can do", () => {
  it("shows groups read-only against a Worker that has the columns but not the routes", async () => {
    const { snapshot } = await adapterOn(stubWorker());
    expect(snapshot.groupsEditable).toBe(false);
    expect(snapshot.groupRingAvailable).toBe(false);
    expect(snapshot.groups[0]).toEqual(KITCHEN);
  });

  it("offers editing and group ring only when the Worker reports each", async () => {
    expect((await adapterOn(stubWorker({ groupEditing: true }))).snapshot).toMatchObject({ groupsEditable: true, groupRingAvailable: false });
    expect((await adapterOn(stubWorker({ groupRing: true }))).snapshot).toMatchObject({ groupsEditable: false, groupRingAvailable: true });
  });

  it("reads an older Worker's groups, which carry no ring time or version", async () => {
    const { snapshot } = await adapterOn(stubWorker({ groups: [{ groupId: "group_kitchen", displayName: "Kitchen", ringPolicy: "one_idle_kit", kitCount: 2 }] }));
    expect(snapshot.groups).toEqual([{ groupId: "group_kitchen", displayName: "Kitchen", ringPolicy: "one_idle_kit", kitCount: 2 }]);
  });
});

describe("live adapter: group edits", () => {
  it("creates a group and sends only the name, with the request header", async () => {
    const worker = stubWorker();
    worker.replies.set("/v0/groups", { status: 201, body: { group: { groupId: "group_3f9a", displayName: "Garage", ringPolicy: "all_idle_kits", ringSeconds: 30, version: 1, kitCount: 0 } } });
    const { port } = await adapterOn(worker);
    const result = await port.createGroup("Garage");
    expect(result).toMatchObject({ ok: true, group: { groupId: "group_3f9a", displayName: "Garage", kitCount: 0 } });
    expect(worker.calls).toEqual([{ method: "POST", path: "/v0/groups", body: { displayName: "Garage" }, csrf: "1", credentials: "same-origin" }]);
  });

  it.each([
    ["invalid_group_name", 400],
    ["group_name_taken", 409],
    ["emergency_name_refused", 400],
    ["group_limit", 409],
  ] as const)("reports %s from the Worker and says no group was created", async (error, status) => {
    const worker = stubWorker();
    worker.replies.set("/v0/groups", { status, body: { error } });
    const result = await (await adapterOn(worker)).port.createGroup("Whatever");
    expect(result).toMatchObject({ ok: false, error });
    if (result.ok) return;
    expect(result.message).toContain("No group was created.");
    expect(result.message).not.toContain(error);
  });

  it("applies a rename and ring time in one request made on the version that was open", async () => {
    const worker = stubWorker();
    worker.replies.set("/v0/groups/group_kitchen", { status: 200, body: { group: { ...KITCHEN, displayName: "Kitchen phones", ringSeconds: 15, version: 4 }, unchanged: false } });
    const { port } = await adapterOn(worker);
    const result = await port.updateGroup({ groupId: "group_kitchen", baseVersion: 3, displayName: "Kitchen phones", ringSeconds: 15 });
    expect(result).toMatchObject({ ok: true, unchanged: false, affects: "next_ring_only", group: { displayName: "Kitchen phones", ringSeconds: 15, version: 4 } });
    expect(worker.calls[0]?.body).toEqual({ baseVersion: 3, displayName: "Kitchen phones", ringSeconds: 15 });
  });

  it("leaves out a field the form did not change", async () => {
    const worker = stubWorker();
    worker.replies.set("/v0/groups/group_kitchen", { status: 200, body: { group: { ...KITCHEN, ringSeconds: 20, version: 4 }, unchanged: false } });
    await (await adapterOn(worker)).port.updateGroup({ groupId: "group_kitchen", baseVersion: 3, ringSeconds: 20 });
    expect(worker.calls[0]?.body).toEqual({ baseVersion: 3, ringSeconds: 20 });
  });

  it("reports an edit made on an old version with the version the group has now", async () => {
    const worker = stubWorker();
    worker.replies.set("/v0/groups/group_kitchen", { status: 409, body: { error: "version_conflict", currentVersion: 5 } });
    const result = await (await adapterOn(worker)).port.updateGroup({ groupId: "group_kitchen", baseVersion: 3, ringSeconds: 20 });
    expect(result).toMatchObject({ ok: false, error: "version_conflict", currentVersion: 5 });
  });

  it("reports a ring time the Worker refuses, a group that is gone, and a 200 without a group", async () => {
    const worker = stubWorker();
    const { port } = await adapterOn(worker);
    worker.replies.set("/v0/groups/group_kitchen", { status: 400, body: { error: "ring_seconds_out_of_range" } });
    expect(await port.updateGroup({ groupId: "group_kitchen", baseVersion: 3, ringSeconds: 45 })).toMatchObject({ ok: false, error: "ring_seconds_out_of_range" });
    worker.replies.set("/v0/groups/group_gone", { status: 404, body: { error: "not_found", missing: "group" } });
    expect(await port.updateGroup({ groupId: "group_gone", baseVersion: 1, ringSeconds: 20 })).toMatchObject({ ok: false, error: "unknown_group" });
    worker.replies.set("/v0/groups/group_kitchen", { status: 200, body: {} });
    const unknown = await port.updateGroup({ groupId: "group_kitchen", baseVersion: 3, ringSeconds: 20 });
    expect(unknown).toMatchObject({ ok: false, error: "result_unknown" });
    // Not "nothing changed": the Worker said yes, so the change may have been made.
    expect(!unknown.ok && unknown.message).not.toMatch(/Nothing changed/);
    expect(!unknown.ok && unknown.message).toMatch(/Reload/);
  });

  it("reports a success reply it cannot read as unknown on delete and move too", async () => {
    const worker = stubWorker();
    const { port } = await adapterOn(worker);
    worker.replies.set("/v0/groups/group_upstairs/delete", { status: 200, body: { deleted: "yes" } });
    expect(await port.deleteGroup("group_upstairs", 1)).toMatchObject({ ok: false, error: "result_unknown" });
    worker.replies.set("/v0/kits/kit_wall/group", { status: 200, body: {} });
    expect(await port.moveKitToGroup("kit_wall", "group_upstairs")).toMatchObject({ ok: false, error: "result_unknown" });
  });

  it("does not read a 404 on create, or a 404 without not_found, as a group that is gone", async () => {
    const worker = stubWorker();
    const { port } = await adapterOn(worker);
    worker.replies.set("/v0/groups", { status: 404, body: { error: "not_found" } });
    expect(await port.createGroup("Garage")).toMatchObject({ ok: false, error: "adapter_failed" });
    worker.replies.set("/v0/groups/group_kitchen", { status: 404, body: {} });
    expect(await port.updateGroup({ groupId: "group_kitchen", baseVersion: 3, ringSeconds: 20 })).toMatchObject({ ok: false, error: "adapter_failed" });
    worker.replies.set("/v0/kits/kit_wall/group", { status: 404, body: { error: "not_found" } });
    expect(await port.moveKitToGroup("kit_wall", "group_upstairs")).toMatchObject({ ok: false, error: "adapter_failed" });
    // The catch-all 404 of a Worker without the group routes, exactly as it sends it: not a group that is gone.
    const catchAll = { contractVersion: "v0.2", contractRevision: 7, error: "not_found" };
    worker.replies.set("/v0/groups/group_kitchen", { status: 404, body: catchAll });
    const update = await port.updateGroup({ groupId: "group_kitchen", baseVersion: 3, ringSeconds: 20 });
    expect(update).toMatchObject({ ok: false, error: "adapter_failed" });
    expect(!update.ok && update.message).not.toMatch(/not on the Worker any more/);
    worker.replies.set("/v0/groups/group_kitchen/delete", { status: 404, body: catchAll });
    expect(await port.deleteGroup("group_kitchen", 3)).toMatchObject({ ok: false, error: "adapter_failed" });
    worker.replies.set("/v0/groups/group_kitchen/delete", { status: 404, body: { ...catchAll, missing: "group" } });
    expect(await port.deleteGroup("group_kitchen", 3)).toMatchObject({ ok: false, error: "unknown_group" });
  });

  it("passes on an error code it does not know with the code in the message, and nothing changed", async () => {
    const worker = stubWorker();
    const { port } = await adapterOn(worker);
    worker.replies.set("/v0/groups/group_kitchen", { status: 409, body: { error: "group_frozen" } });
    const result = await port.updateGroup({ groupId: "group_kitchen", baseVersion: 3, ringSeconds: 20 });
    expect(result).toMatchObject({ ok: false, error: "adapter_failed" });
    expect(!result.ok && result.message).toMatch(/group_frozen/);
    expect(!result.ok && result.message).toMatch(/Nothing changed\./);
  });

  it("reports a signed-out session and tells the screen to sign in again", async () => {
    const worker = stubWorker();
    let signedOut = 0;
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetchImpl, onSignedOut: () => (signedOut += 1) });
    await port.read();
    worker.replies.set("/v0/groups", { status: 401, body: { error: "unauthorized" } });
    const result = await port.createGroup("Garage");
    expect(result).toMatchObject({ ok: false, error: "adapter_failed" });
    expect(signedOut).toBe(1);
  });

  it("encodes ids in the path", async () => {
    const worker = stubWorker();
    const { port } = await adapterOn(worker);
    await port.updateGroup({ groupId: "group/../x", baseVersion: 1, ringSeconds: 20 });
    expect(worker.calls[0]?.path).toBe("/v0/groups/group%2F..%2Fx");
  });

  it("deletes a group, and passes on the Worker's refusals", async () => {
    const worker = stubWorker();
    const { port } = await adapterOn(worker);
    worker.replies.set("/v0/groups/group_upstairs/delete", { status: 200, body: { groupId: "group_upstairs", deleted: true } });
    expect(await port.deleteGroup("group_upstairs", 1)).toEqual({ ok: true, groupId: "group_upstairs", message: "Deleted Upstairs." });
    expect(worker.calls[0]).toMatchObject({ path: "/v0/groups/group_upstairs/delete", body: { baseVersion: 1 } });
    worker.replies.set("/v0/groups/group_kitchen/delete", { status: 409, body: { error: "group_not_empty" } });
    expect(await port.deleteGroup("group_kitchen", 3)).toMatchObject({ ok: false, error: "group_not_empty" });
    worker.replies.set("/v0/groups/group_kitchen/delete", { status: 409, body: { error: "last_group" } });
    expect(await port.deleteGroup("group_kitchen", 3)).toMatchObject({ ok: false, error: "last_group" });
  });

  it("moves a phone by sending only the group id, and names both in the message", async () => {
    const worker = stubWorker();
    const { port } = await adapterOn(worker);
    worker.replies.set("/v0/kits/kit_candlestick/group", { status: 200, body: { kitId: "kit_candlestick", groupId: "group_upstairs", unchanged: false } });
    const moved = await port.moveKitToGroup("kit_candlestick", "group_upstairs");
    expect(moved).toMatchObject({ ok: true, unchanged: false, affects: "next_ring_only" });
    if (!moved.ok) return;
    expect(moved.message).toBe("Candlestick now rings with Upstairs, from the next ring. Its flow did not change.");
    // No flow id is sent: a move cannot change a phone's flow.
    expect(worker.calls[0]).toEqual({ method: "POST", path: "/v0/kits/kit_candlestick/group", body: { groupId: "group_upstairs" }, csrf: "1", credentials: "same-origin" });
  });

  it("says which of the phone or the group was not found on a move", async () => {
    const worker = stubWorker();
    const { port } = await adapterOn(worker);
    worker.replies.set("/v0/kits/kit_gone/group", { status: 404, body: { error: "not_found", missing: "kit" } });
    expect(await port.moveKitToGroup("kit_gone", "group_upstairs")).toMatchObject({ ok: false, error: "unknown_kit" });
    worker.replies.set("/v0/kits/kit_wall/group", { status: 404, body: { error: "not_found", missing: "group" } });
    expect(await port.moveKitToGroup("kit_wall", "group_gone")).toMatchObject({ ok: false, error: "unknown_group" });
  });

  it("does not report a change when the Worker cannot be reached", async () => {
    const port = new WorkerHttpAdapter({
      fetchImpl: async () => {
        throw new Error("offline");
      },
    });
    for (const result of [
      await port.createGroup("Garage"),
      await port.updateGroup({ groupId: "group_kitchen", baseVersion: 3, ringSeconds: 20 }),
      await port.deleteGroup("group_kitchen", 3),
      await port.moveKitToGroup("kit_wall", "group_upstairs"),
    ]) {
      expect(result).toMatchObject({ ok: false, error: "adapter_failed" });
    }
    expect(await port.ringGroup("group_kitchen")).toMatchObject({ ok: false, error: "ring_unavailable", statusUnchanged: true });
  });
});

describe("live adapter: ring a whole group", () => {
  it("names the phones that rang and the one skipped because it is in use", async () => {
    const worker = stubWorker();
    worker.replies.set("/v0/groups/group_kitchen/ring", {
      status: 200,
      body: { outcome: "ringing", ringId: "ring_1", deadline: 1, rang: ["kit_wall"], skipped: [{ kitId: "kit_candlestick", why: "in_use" }] },
    });
    const result = await (await adapterOn(worker)).port.ringGroup("group_kitchen");
    expect(result).toEqual({
      ok: true,
      outcome: "ringing",
      rang: ["kit_wall"],
      skipped: [{ kitId: "kit_candlestick", why: "in_use" }],
      retry: false,
      message: "Rang Wall phone. Candlestick is in use. The first phone picked up answers and the rest stop. Nothing retries.",
    });
  });

  it("still names a phone skipped for a reason it does not know, instead of dropping it", async () => {
    const worker = stubWorker();
    worker.replies.set("/v0/groups/group_kitchen/ring", {
      status: 200,
      body: { outcome: "no_answer", rang: [], skipped: [{ kitId: "kit_wall", why: "asleep" }] },
    });
    const result = await (await adapterOn(worker)).port.ringGroup("group_kitchen");
    expect(result).toMatchObject({ ok: true, outcome: "no_answer", skipped: [] });
    if (!result.ok) return;
    expect(result.message).toBe("No phone in Kitchen rang. Wall phone did not ring. Nothing retries.");
  });

  it("says a group created in this session has no phones when ringing it rings nothing", async () => {
    const worker = stubWorker();
    const { port } = await adapterOn(worker);
    worker.replies.set("/v0/groups", { status: 201, body: { group: { groupId: "group_new", displayName: "Garage", ringPolicy: "all_idle_kits", ringSeconds: 30, version: 1, kitCount: 0 } } });
    expect((await port.createGroup("Garage")).ok).toBe(true);
    worker.replies.set("/v0/groups/group_new/ring", { status: 200, body: { outcome: "no_answer", rang: [], skipped: [] } });
    const result = await port.ringGroup("group_new");
    expect(result.ok && result.message).toBe("Garage has no phones, so nothing rang. Nothing retries.");
  });

  it("says nothing rang when every phone is in use or offline", async () => {
    const worker = stubWorker();
    worker.replies.set("/v0/groups/group_kitchen/ring", {
      status: 200,
      body: { outcome: "no_answer", rang: [], skipped: [{ kitId: "kit_wall", why: "offline" }, { kitId: "kit_candlestick", why: "in_use" }] },
    });
    const result = await (await adapterOn(worker)).port.ringGroup("group_kitchen");
    expect(result).toMatchObject({ ok: true, outcome: "no_answer", rang: [], retry: false });
    if (!result.ok) return;
    expect(result.message).toBe("Every phone in Kitchen is in use or offline, so nothing rang. Wall phone is offline. Candlestick is in use. Nothing retries.");
  });

  it("says an empty group rang nothing, and treats an unknown reply as not sent", async () => {
    const worker = stubWorker();
    const { port } = await adapterOn(worker);
    worker.replies.set("/v0/groups/group_upstairs/ring", { status: 200, body: { outcome: "no_answer", rang: [], skipped: [] } });
    const empty = await port.ringGroup("group_upstairs");
    expect(empty.ok && empty.message).toBe("Upstairs has no phones, so nothing rang. Nothing retries.");
    worker.replies.set("/v0/groups/group_kitchen/ring", { status: 200, body: { outcome: "maybe" } });
    expect(await port.ringGroup("group_kitchen")).toMatchObject({ ok: false, error: "result_unknown", statusUnchanged: false });
    worker.replies.set("/v0/groups/group_kitchen/ring", { status: 200, body: { outcome: "ringing" } });
    expect(await port.ringGroup("group_kitchen")).toMatchObject({ ok: false, error: "result_unknown" });
    worker.replies.set("/v0/groups/group_kitchen/ring", { status: 409, body: { error: "group_too_large" } });
    expect(await port.ringGroup("group_kitchen")).toMatchObject({ ok: false, error: "ring_unavailable", statusUnchanged: true });
  });

  it("does not call a group with phones empty when the reply leaves out who was skipped", async () => {
    const worker = stubWorker();
    const { port } = await adapterOn(worker);
    worker.replies.set("/v0/groups/group_kitchen/ring", { status: 200, body: { outcome: "no_answer" } });
    const result = await port.ringGroup("group_kitchen");
    expect(result.ok && result.message).toBe("Nothing rang in Kitchen, and the Worker did not say why. Reload to see its phones as they are now. Nothing retries.");
  });

  it("rings a group with POST, an empty body, the request header and the session cookie", async () => {
    const worker = stubWorker();
    worker.replies.set("/v0/groups/group_kitchen/ring", {
      status: 200,
      body: { outcome: "ringing", ringId: "ring_1", deadline: 1, rang: ["kit_wall"], skipped: [] },
    });
    const { port } = await adapterOn(worker);
    expect((await port.ringGroup("group_kitchen")).ok).toBe(true);
    expect(worker.calls).toEqual([{ method: "POST", path: "/v0/groups/group_kitchen/ring", body: {}, csrf: "1", credentials: "same-origin" }]);
    worker.replies.set("/v0/groups/group_kitchen/ring", { status: 401, body: { error: "unauthorized" } });
    expect(await port.ringGroup("group_kitchen")).toMatchObject({ ok: false, error: "ring_unavailable" });
    worker.replies.set("/v0/groups/group_kitchen/ring", { status: 403, body: { error: "forbidden" } });
    const forbidden = await port.ringGroup("group_kitchen");
    expect(forbidden.ok).toBe(false);
    if (forbidden.ok) return;
    expect(forbidden.message).toContain("Ring was not sent");
  });

  it("cancels a group ring on the Worker's cancel route", async () => {
    const worker = stubWorker();
    worker.replies.set("/v0/groups/group_kitchen/ring/cancel", { status: 200, body: { groupId: "group_kitchen", cancelled: ["kit_wall"] } });
    const { port } = await adapterOn(worker);
    const result = await port.cancelGroupRing("group_kitchen");
    expect(result).toMatchObject({ ok: true, cancelled: ["kit_wall"] });
    expect(result.ok && result.message).toContain("Wall phone");
    expect(worker.calls).toEqual([{ method: "POST", path: "/v0/groups/group_kitchen/ring/cancel", body: {}, csrf: "1", credentials: "same-origin" }]);
    worker.replies.set("/v0/groups/group_kitchen/ring/cancel", { status: 404, body: { error: "not_found", missing: "group" } });
    expect(await port.cancelGroupRing("group_kitchen")).toMatchObject({ ok: false, error: "unknown_group" });
    worker.replies.set("/v0/groups/group_kitchen/ring/cancel", { status: 401, body: { error: "unauthorized" } });
    const signedOut = await port.cancelGroupRing("group_kitchen");
    expect(signedOut.ok).toBe(false);
    if (!signedOut.ok) expect(signedOut.message).toContain("not sent");
    worker.replies.set("/v0/groups/group_kitchen/ring/cancel", { status: 403, body: { error: "forbidden" } });
    const forbidden = await port.cancelGroupRing("group_kitchen");
    expect(forbidden.ok).toBe(false);
    if (!forbidden.ok) expect(forbidden.message).toContain("not sent");
    worker.replies.set("/v0/groups/group_kitchen/ring/cancel", { status: 503, body: { error: "unavailable" } });
    const unconfirmed = await port.cancelGroupRing("group_kitchen");
    expect(unconfirmed.ok).toBe(false);
    if (!unconfirmed.ok) expect(unconfirmed.message).toContain("not confirmed");
    worker.replies.set("/v0/groups/group_kitchen/ring/cancel", { status: 200, body: { groupId: "group_kitchen" } });
    const unreadable = await port.cancelGroupRing("group_kitchen");
    expect(unreadable.ok).toBe(false);
    if (!unreadable.ok) expect(unreadable.message).toContain("not confirmed");
  });
});
