import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { buildReadiness, type FlowStep } from "../../shared/contracts/index";
import { WorkerHttpAdapter, type WorkerDashboardBody } from "../live/http-adapter";
import { SamplePreviewAdapter } from "../preview/sample-adapter";
import type { DashboardPort, DashboardSnapshot, RenameKitResult } from "@/port/types";
import { renderAt } from "./render";
import { snapshotPort } from "./support";

/* Renaming a phone: the live adapter's `POST /v0/kits/:kitId/name`, the sample, and the card's Rename. */

const AGENT: FlowStep = { id: "agent_entry", type: "agent", promptId: "prompt_adult_desk", maxDurationMs: 300000, nextStepId: null };
const PATH = "/v0/kits/kit_desk/name";

function stubWorker(overrides: Partial<WorkerDashboardBody> = {}) {
  const calls: { path: string; body: unknown; csrf: string | null }[] = [];
  const replies = new Map<string, { status: number; body: Record<string, unknown> }>();
  const body: WorkerDashboardBody = {
    contractVersion: "v0.2",
    contractRevision: 7,
    groups: [{ groupId: "group_front_room", displayName: "Front Room", ringPolicy: "all_idle_kits", ringSeconds: 30, version: 1, kitCount: 1 }],
    kits: [
      {
        kitId: "kit_desk",
        displayName: "Desk Handset",
        groupId: "group_front_room",
        presence: { presence: "fresh", status: "idle" },
        deviceCredential: true,
        assignment: { flowId: "flow_agent_first_desk", revision: 1, entryStepId: "agent_entry", entryType: "agent" },
      },
    ],
    flows: [{ flowId: "flow_agent_first_desk", applied: { schemaVersion: "v0", flowId: "flow_agent_first_desk", name: "Agent first desk", revision: 1, entryStepId: "agent_entry", steps: [AGENT] }, draft: null }],
    prompts: [{ promptId: "prompt_adult_desk", text: "Operator-authored desk prompt." }],
    readiness: buildReadiness({ secretPresent: false, kitOptedIn: false, modelSetting: "gemini-3.8-live" }) as unknown as Record<string, unknown>,
    ...overrides,
  };
  const fetchImpl: typeof fetch = async (input, init) => {
    const path = String(input);
    const reply = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
    if ((init?.method ?? "GET") === "GET") return reply(200, body);
    calls.push({ path, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined, csrf: new Headers(init?.headers).get("x-yy-request") });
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

describe("live adapter: renaming a phone", () => {
  it("offers renaming only when the Worker reports it", async () => {
    expect((await adapterOn(stubWorker())).snapshot.kitRename).toBe(false);
    expect((await adapterOn(stubWorker({ kitRename: true }))).snapshot.kitRename).toBe(true);
  });

  it("sends the name with the request header and accepts only a reply that says what the name is now", async () => {
    const worker = stubWorker({ kitRename: true });
    const { port } = await adapterOn(worker);
    worker.replies.set(PATH, { status: 200, body: { kitId: "kit_desk", displayName: "Study desk", unchanged: false } });
    expect(await port.renameKit("kit_desk", "Study desk")).toEqual({ ok: true, displayName: "Study desk", unchanged: false, message: "Renamed to Study desk." });
    expect(worker.calls.at(-1)).toEqual({ path: PATH, body: { displayName: "Study desk" }, csrf: "1" });
    worker.replies.set(PATH, { status: 200, body: { kitId: "kit_desk", displayName: "Study desk", unchanged: true } });
    expect(await port.renameKit("kit_desk", "Study desk")).toMatchObject({ ok: true, unchanged: true, message: expect.stringContaining("Nothing changed") });
  });

  it("says each name refusal in plain words", async () => {
    const worker = stubWorker({ kitRename: true });
    const { port } = await adapterOn(worker);
    const cases: [number, string, RegExp][] = [
      [400, "invalid_kit_name", /A phone name needs 1 to \d+ characters/],
      [409, "kit_name_taken", /Another phone already has that name/],
      [400, "emergency_name_refused", /cannot be named after an emergency service/],
    ];
    for (const [status, error, text] of cases) {
      worker.replies.set(PATH, { status, body: { error } });
      const result = await port.renameKit("kit_desk", "Whatever");
      expect(result, error).toEqual({ ok: false, message: expect.stringMatching(text) });
      expect(result.message).toContain("The name was not changed.");
      expect(result.message).not.toContain(error);
    }
    worker.replies.set(PATH, { status: 404, body: { error: "not_found", missing: "kit" } });
    expect(await port.renameKit("kit_desk", "Whatever")).toEqual({ ok: false, gone: true, message: expect.stringContaining("not on the Worker any more") });
    worker.replies.set(PATH, { status: 401, body: { error: "unauthorized" } });
    expect(await port.renameKit("kit_desk", "Whatever")).toEqual({ ok: false, message: expect.stringContaining("Sign in again") });
  });

  it("treats no reply, a 5xx and a wrong-shape 2xx as unknown", async () => {
    const worker = stubWorker({ kitRename: true });
    const { port } = await adapterOn(worker);
    for (const reply of [
      { status: 500, body: { error: "internal" } },
      { status: 503, body: {} },
      { status: 200, body: { surprise: true } },
      { status: 200, body: { kitId: "kit_other", displayName: "Study desk", unchanged: false } },
      { status: 200, body: { kitId: "kit_desk", displayName: "Study desk" } },
      { status: 201, body: { kitId: "kit_desk", displayName: "Study desk", unchanged: false } },
    ]) {
      worker.replies.set(PATH, reply);
      expect(await port.renameKit("kit_desk", "Study desk"), JSON.stringify(reply)).toMatchObject({
        ok: false,
        unknown: true,
        message: expect.stringContaining("not known whether the name changed"),
      });
    }
    const offline = new WorkerHttpAdapter({
      fetchImpl: async (input, init) => {
        if ((init?.method ?? "GET") !== "GET") throw new TypeError("network down");
        return worker.fetchImpl(input, init);
      },
    });
    await offline.read();
    expect(await offline.renameKit("kit_desk", "Study desk")).toMatchObject({ ok: false, unknown: true, message: expect.stringContaining("could not be reached") });
  });
});

describe("sample adapter: renaming a phone", () => {
  it("renames in memory with the add-phone name rules, allowing the phone's own name in another case", async () => {
    const port = new SamplePreviewAdapter();
    const read = await port.read();
    if (!read.ok) throw new Error(read.message);
    expect(read.snapshot.kitRename).toBe(true);
    const [first, second] = read.snapshot.kits;
    expect(await port.renameKit(first!.kitId, "  Study   desk ")).toMatchObject({ ok: true, displayName: "Study desk", unchanged: false });
    expect(await port.renameKit(first!.kitId, "STUDY DESK")).toMatchObject({ ok: true, displayName: "STUDY DESK" });
    expect(await port.renameKit(first!.kitId, "STUDY DESK")).toMatchObject({ ok: true, unchanged: true });
    if (second) expect(await port.renameKit(first!.kitId, second.displayName.toLowerCase())).toMatchObject({ ok: false, message: expect.stringContaining("Another phone") });
    expect(await port.renameKit(first!.kitId, "911")).toMatchObject({ ok: false, message: expect.stringContaining("emergency") });
    expect(await port.renameKit(first!.kitId, "   ")).toMatchObject({ ok: false, message: expect.stringContaining("A phone name needs") });
    expect(await port.renameKit("kit_missing", "Anything")).toMatchObject({ ok: false, gone: true });
    const after = await port.read();
    if (!after.ok) throw new Error(after.message);
    expect(after.snapshot.kits.find((kit) => kit.kitId === first!.kitId)?.displayName).toBe("STUDY DESK");
  });
});

async function sampleSnapshot(): Promise<DashboardSnapshot> {
  const result = await new SamplePreviewAdapter().read();
  if (!result.ok) throw new Error(result.message);
  return result.snapshot;
}

describe("Rename on the phone card", () => {
  /** A port whose reads report the name the last successful rename stored, as the Worker would. */
  async function renamePort(reply?: (name: string) => RenameKitResult) {
    const snapshot = await sampleSnapshot();
    const kit = snapshot.kits[0]!;
    let stored = kit.displayName;
    let reads = 0;
    const calls: { kitId: string; displayName: string }[] = [];
    const current = (): DashboardSnapshot => ({ ...snapshot, kitRename: true, kits: [{ ...kit, displayName: stored }] });
    const port: DashboardPort = {
      ...snapshotPort(current()),
      read: async () => {
        reads += 1;
        return { ok: true as const, snapshot: current() };
      },
      renameKit: async (kitId, displayName) => {
        calls.push({ kitId, displayName });
        const result = reply ? reply(displayName) : { ok: true as const, displayName, unchanged: false, message: `Renamed to ${displayName}.` };
        if (result.ok) stored = result.displayName;
        return result;
      },
    };
    return { port, calls, kit, reads: () => reads };
  }

  it("renames, sends the tidied name, and reads again so the new name shows", async () => {
    const user = userEvent.setup();
    const { port, calls, kit, reads } = await renamePort();
    renderAt(port, `/phones/${kit.kitId}/settings`);
    await user.click(await screen.findByRole("button", { name: `Rename ${kit.displayName}` }));
    const dialog = await screen.findByRole("dialog");
    const field = within(dialog).getByLabelText("Name");
    expect(field).toHaveValue(kit.displayName);
    await user.clear(field);
    await user.type(field, "  Study   desk ");
    const before = reads();
    await user.click(within(dialog).getByRole("button", { name: "Save name" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(calls).toEqual([{ kitId: kit.kitId, displayName: "Study desk" }]);
    expect(reads()).toBeGreaterThan(before);
    expect(await screen.findByRole("article", { name: "Study desk" })).toBeInTheDocument();
    expect(screen.getByText("Renamed to Study desk.")).toBeInTheDocument();
  });

  it("keeps the dialog open with the refusal in plain words, and changes nothing", async () => {
    const user = userEvent.setup();
    const { port, kit } = await renamePort(() => ({ ok: false, message: "Another phone already has that name. The name was not changed." }));
    renderAt(port, `/phones/${kit.kitId}/settings`);
    await user.click(await screen.findByRole("button", { name: `Rename ${kit.displayName}` }));
    const dialog = await screen.findByRole("dialog");
    await user.clear(within(dialog).getByLabelText("Name"));
    await user.type(within(dialog).getByLabelText("Name"), "Taken");
    await user.click(within(dialog).getByRole("button", { name: "Save name" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Another phone already has that name. The name was not changed.");
    // The card sits behind the open dialog, so it is hidden from the accessibility tree.
    expect(screen.getByRole("article", { name: kit.displayName, hidden: true })).toBeInTheDocument();
  });

  it("closes and says on the card when the result is unknown", async () => {
    const user = userEvent.setup();
    const { port, kit } = await renamePort(() => ({ ok: false, unknown: true, message: "The Worker had an error (500). It is not known whether the name changed." }));
    renderAt(port, `/phones/${kit.kitId}/settings`);
    await user.click(await screen.findByRole("button", { name: `Rename ${kit.displayName}` }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText("Name"), " two");
    await user.click(within(dialog).getByRole("button", { name: "Save name" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.getByText(/It is not known whether the name changed/)).toBeInTheDocument();
  });

  it("does not send an empty name", async () => {
    const user = userEvent.setup();
    const { port, calls, kit } = await renamePort();
    renderAt(port, `/phones/${kit.kitId}/settings`);
    await user.click(await screen.findByRole("button", { name: `Rename ${kit.displayName}` }));
    const dialog = await screen.findByRole("dialog");
    await user.clear(within(dialog).getByLabelText("Name"));
    await user.type(within(dialog).getByLabelText("Name"), "   ");
    await user.click(within(dialog).getByRole("button", { name: "Save name" }));
    expect(calls).toEqual([]);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("shows no Rename on an adapter without it, or on a Worker that does not report it", async () => {
    const snapshot = await sampleSnapshot();
    const kit = snapshot.kits[0]!;
    const plain = renderAt(snapshotPort({ ...snapshot, kitRename: true }), `/phones/${kit.kitId}/settings`);
    await screen.findByRole("article", { name: kit.displayName });
    expect(screen.queryByRole("button", { name: `Rename ${kit.displayName}` })).not.toBeInTheDocument();
    plain.unmount();
    const { port } = await renamePort();
    renderAt({ ...port, read: async () => ({ ok: true as const, snapshot: { ...snapshot, kitRename: false } }) }, `/phones/${kit.kitId}/settings`);
    await screen.findByRole("article", { name: kit.displayName });
    expect(screen.queryByRole("button", { name: `Rename ${kit.displayName}` })).not.toBeInTheDocument();
  });
});
