import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { buildReadiness, type FlowStep } from "../../shared/contracts/index";
import { WorkerHttpAdapter, type WorkerDashboardBody } from "../live/http-adapter";
import { SamplePreviewAdapter } from "../preview/sample-adapter";
import { usualFlowId } from "@/components/add-phone";
import { reachesAgent } from "@/port/agent-reach";
import type { DashboardPort, DashboardSnapshot } from "@/port/types";
import { expectClosed, expectRefusalThenClose } from "./refusal-close";
import { renderAt } from "./render";
import { snapshotPort } from "./support";

/*
 * "Add a phone": the live adapter's `POST /v0/kits`, the never-linked versus
 * set-up signal it reads from presence, and the Phones page flow from the button to the new phone's setup code.
 */

const AGENT: FlowStep = { id: "agent_entry", type: "agent", promptId: "prompt_adult_desk", maxDurationMs: 300000, nextStepId: null };

type Scripted = { status: number; body: Record<string, unknown> };

function stubWorker(overrides: Partial<WorkerDashboardBody> = {}) {
  const calls: { path: string; body: unknown; csrf: string | null }[] = [];
  const replies = new Map<string, Scripted>();
  const body: WorkerDashboardBody = {
    contractVersion: "v0.2",
    contractRevision: 7,
    groups: [{ groupId: "group_front_room", displayName: "Front Room", ringPolicy: "all_idle_kits", ringSeconds: 30, version: 1, kitCount: 3 }],
    kits: [
      { kitId: "kit_desk", displayName: "Desk Handset", presence: { presence: "fresh", status: "idle" }, deviceCredential: true },
      { kitId: "kit_new", displayName: "Porch phone", presence: { presence: "never_observed", status: "unknown" }, deviceCredential: false },
      { kitId: "kit_quiet", displayName: "Attic phone", presence: { status: "unknown" }, deviceCredential: true },
    ].map((kit) => ({
      ...kit,
      groupId: "group_front_room",
      assignment: { flowId: "flow_agent_first_desk", revision: 1, entryStepId: "agent_entry", entryType: "agent" },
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

const NEW_KIT = { displayName: "Kitchen phone", groupId: "group_front_room", flowId: "flow_agent_first_desk", adultsOnly: false };

describe("live adapter: adding a phone", () => {
  it("offers adding a phone only when the Worker reports it", async () => {
    expect((await adapterOn(stubWorker())).snapshot.kitCreation).toBe(false);
    expect((await adapterOn(stubWorker({ kitCreation: true }))).snapshot.kitCreation).toBe(true);
  });

  it("reads never linked, linked and unknown from presence, and keeps whether a credential exists", async () => {
    const { snapshot } = await adapterOn(stubWorker());
    expect(snapshot.kits.map((kit) => [kit.kitId, kit.link, kit.deviceCredential])).toEqual([
      ["kit_desk", "linked", true],
      ["kit_new", "never_linked", false],
      ["kit_quiet", "unknown", true],
    ]);
  });

  it("sends the name, group, flow and audience with the request header, and returns the Worker's id", async () => {
    const worker = stubWorker({ kitCreation: true });
    worker.replies.set("/v0/kits", { status: 201, body: { kit: { kitId: "kit_0a1b2c3d4e5f6a7b", displayName: "Kitchen phone", groupId: "group_front_room", flowId: "flow_agent_first_desk", audience: "adult", deviceCredential: false } } });
    const { port } = await adapterOn(worker);
    const result = await port.createKit({ ...NEW_KIT, adultsOnly: true });
    expect(result).toEqual({ ok: true, kit: { kitId: "kit_0a1b2c3d4e5f6a7b", displayName: "Kitchen phone" }, message: "Added Kitchen phone." });
    expect(worker.calls).toEqual([{ path: "/v0/kits", body: { ...NEW_KIT, adultsOnly: true }, csrf: "1" }]);
  });

  it.each([
    [400, { error: "invalid_kit_name" }, "invalid_kit_name"],
    [409, { error: "kit_name_taken" }, "kit_name_taken"],
    [400, { error: "emergency_name_refused" }, "emergency_name_refused"],
    [409, { error: "group_full" }, "group_full"],
    [409, { error: "kit_limit" }, "kit_limit"],
    [409, { error: "conflict", retry: true }, "conflict"],
    [404, { error: "not_found", missing: "group" }, "unknown_group"],
    [404, { error: "not_found", missing: "flow" }, "unknown_flow"],
    [404, { error: "not_found" }, "adapter_failed"],
    [401, { error: "unauthorized" }, "signed_out"],
    [503, { error: "unsupported" }, "result_unknown"],
    [201, { surprise: true }, "result_unknown"],
  ] as const)("maps a %s %j reply to %s, in words, saying whether a phone was added", async (status, body, error) => {
    const worker = stubWorker({ kitCreation: true });
    worker.replies.set("/v0/kits", { status, body });
    const result = await (await adapterOn(worker)).port.createKit(NEW_KIT);
    expect(result).toMatchObject({ ok: false, error });
    if (result.ok) return;
    expect(result.message).toMatch(error === "result_unknown" ? /may or may not have been added|not known whether the phone was added/ : /No phone was added\./);
    if (error !== "adapter_failed") expect(result.message).not.toContain(String((body as { error?: string }).error ?? "surprise"));
  });
});

describe("live adapter: a setup code for a phone the page read as never linked", () => {
  const PATH = "/v0/kits/kit_new/device-credential";
  const deployed = { protocol: "https:", hostname: "yada.example.workers.dev", port: "" };

  async function codeOn(status: number, body: Record<string, unknown>, onlyIfNeverLinked: boolean) {
    const worker = stubWorker();
    worker.replies.set(PATH, { status, body });
    const port = new WorkerHttpAdapter({ fetchImpl: worker.fetchImpl, kitHostSource: deployed });
    await port.read();
    return { result: await port.createKitSetupCode("kit_new", { onlyIfNeverLinked }), calls: worker.calls };
  }

  it("asks the Worker to replace nothing if a kit has connected, and sends no condition otherwise", async () => {
    const conditional = await codeOn(201, { kitId: "kit_new", generation: 1, token: "a".repeat(64) }, true);
    expect(conditional.result.ok).toBe(true);
    expect(conditional.calls).toEqual([{ path: PATH, body: { onlyIfNeverConnected: true }, csrf: "1" }]);
    const plain = await codeOn(201, { kitId: "kit_new", generation: 2, token: "b".repeat(64) }, false);
    expect(plain.calls[0]?.body).toEqual({});
  });

  it("says a kit has connected since, and that nothing was replaced, on a 409", async () => {
    const { result } = await codeOn(409, { error: "kit_connected" }, true);
    expect(result).toEqual({ ok: false, replaced: false, error: "kit_connected", message: expect.stringContaining("Nothing was replaced") });
  });

  it("says nothing was replaced when the Worker could not check", async () => {
    const { result } = await codeOn(503, { error: "presence_unknown" }, true);
    expect(result).toMatchObject({ ok: false, replaced: false });
    if (!result.ok) expect(result.message).toMatch(/could not check.*Nothing was replaced/);
  });
});

async function sampleSnapshot(patch: Partial<DashboardSnapshot> = {}): Promise<DashboardSnapshot> {
  const result = await new SamplePreviewAdapter().read();
  if (!result.ok) throw new Error(result.message);
  return { ...result.snapshot, ...patch };
}

describe("Phones page: Add a phone", () => {
  it("names + New group only when that button can be shown", async () => {
    const user = userEvent.setup();
    const base = await sampleSnapshot({ kits: [], groups: [], kitCreation: true });
    const createKit = vi.fn();
    const createGroup = vi.fn();
    const shown = renderAt({ ...snapshotPort({ ...base, groupsEditable: true }), createKit, createGroup });
    expect(await screen.findByRole("button", { name: "+ New group" })).toBeInTheDocument();
    await user.click(await screen.findByRole("button", { name: "+ Add a phone" }));
    expect(within(await screen.findByRole("dialog", { name: "Add a phone" })).getByRole("alert")).toHaveTextContent(
      "There is no group to put a phone in. Make a group first with “+ New group”.",
    );
    shown.unmount();
    renderAt({ ...snapshotPort({ ...base, groupsEditable: false }), createKit, createGroup });
    expect(await screen.findByRole("button", { name: "+ Add a phone" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "+ New group" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "+ Add a phone" }));
    const hidden = within(await screen.findByRole("dialog", { name: "Add a phone" })).getByRole("alert");
    expect(hidden).toHaveTextContent("There is no group to put a phone in.");
    expect(hidden).not.toHaveTextContent("+ New group");
  });

  it("says there is no published flow when a group exists and nothing is published", async () => {
    const user = userEvent.setup();
    const base = await sampleSnapshot({ kits: [], flows: [], kitCreation: true });
    expect(base.groups.length).toBeGreaterThan(0);
    renderAt({ ...snapshotPort(base), createKit: vi.fn() });
    await user.click(await screen.findByRole("button", { name: "+ Add a phone" }));
    expect(within(await screen.findByRole("dialog", { name: "Add a phone" })).getByRole("alert")).toHaveTextContent(
      "There is no published flow for a phone to use yet.",
    );
  });

  it("mentions the missing flow before a missing group when both are empty", async () => {
    const user = userEvent.setup();
    const base = await sampleSnapshot({ kits: [], groups: [], flows: [], kitCreation: true, groupsEditable: true });
    renderAt({ ...snapshotPort(base), createKit: vi.fn(), createGroup: vi.fn() });
    await user.click(await screen.findByRole("button", { name: "+ Add a phone" }));
    const alert = within(await screen.findByRole("dialog", { name: "Add a phone" })).getByRole("alert");
    expect(alert).toHaveTextContent("There is no published flow for a phone to use yet.");
    expect(alert).not.toHaveTextContent(/group/i);
  });

  it("is always on the page, even with no phone or group, and says why when the Worker cannot add one", async () => {
    const user = userEvent.setup();
    const port: DashboardPort = { ...snapshotPort(await sampleSnapshot({ kits: [], groups: [], kitCreation: false })), createKit: vi.fn() };
    renderAt(port);
    const button = await screen.findByRole("button", { name: "+ Add a phone" });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveAccessibleDescription("This Worker is too old to add phones. Update it, then reload.");
    await user.click(button);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(port.createKit).not.toHaveBeenCalled();
  });

  it("starts the flow on the one most phones use", async () => {
    const snapshot = await sampleSnapshot();
    expect(usualFlowId(snapshot)).toBe(snapshot.kits[0]?.flowId);
    expect(usualFlowId({ ...snapshot, kits: [] })).toBe(snapshot.flows[0]?.flowId);
  });

  it("adds a phone, shows its card as not linked, and goes straight to a gentle setup-code question", async () => {
    const user = userEvent.setup();
    const sample = new SamplePreviewAdapter();
    const createKit = vi.spyOn(sample, "createKit");
    const createKitSetupCode = vi.spyOn(sample, "createKitSetupCode");
    renderAt(sample);
    await user.click(await screen.findByRole("button", { name: "+ Add a phone" }));
    const form = await screen.findByRole("dialog", { name: "Add a phone" });
    // One group: no group list to choose from.
    expect(within(form).queryByLabelText("Group")).not.toBeInTheDocument();
    expect(within(form).getByRole("button", { name: "Add phone" })).toHaveAttribute("aria-disabled", "true");
    await user.type(within(form).getByLabelText("Name"), "  Kitchen   phone ");
    // Who uses the phone is asked, and never locks anything (warn, don't block).
    expect(within(form).getByLabelText("Only adults use this phone")).toHaveAccessibleDescription(/does not limit AI calls/);
    await user.click(within(form).getByLabelText("Only adults use this phone"));
    await user.click(within(form).getByRole("button", { name: "Add phone" }));
    const added = await screen.findByRole("dialog", { name: "Kitchen phone is added" });
    expect(createKit).toHaveBeenCalledWith(expect.objectContaining({ displayName: "Kitchen phone", adultsOnly: true }));
    // The new card is on the page behind the dialog, with the prominent setup step.
    expect(screen.getByRole("heading", { name: /Kitchen phone/ })).toBeInTheDocument();
    expect(createKitSetupCode).not.toHaveBeenCalled();
    await user.click(within(added).getByRole("button", { name: "Create setup code" }));
    const question = await screen.findByRole("dialog", { name: "Create a setup code for Kitchen phone?" });
    expect(question).toHaveTextContent("No kit has connected as this phone yet.");
    expect(question).not.toHaveTextContent("cannot be undone");
    expect(within(question).getByRole("button", { name: "Not now" })).toBeInTheDocument();
    await user.click(within(question).getByRole("button", { name: "Create and show the code" }));
    const code = await screen.findByRole("dialog", { name: "Setup code for Kitchen phone" });
    expect(createKitSetupCode).toHaveBeenCalledTimes(1);
    expect(createKitSetupCode.mock.calls[0]?.[0]).toMatch(/^kit_sample_\d+$/);
    // The Worker is asked to replace nothing if a kit has connected since the page was read.
    expect(createKitSetupCode.mock.calls[0]?.[1]).toEqual({ onlyIfNeverLinked: true });
    // Focus goes back to "+ Add a phone", not to the page body: the Add dialog's button is gone.
    await user.click(within(code).getByRole("button", { name: "Done, forget the code" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "+ Add a phone" })).toHaveFocus());
  });

  it("keeps the name read-only while a phone is being added, then unlocks it", async () => {
    const user = userEvent.setup();
    const sample = new SamplePreviewAdapter();
    let finish: (value: Awaited<ReturnType<SamplePreviewAdapter["createKit"]>>) => void = () => undefined;
    vi.spyOn(sample, "createKit").mockImplementation(() => new Promise((resolve) => {
      finish = resolve;
    }));
    renderAt(sample);
    await user.click(await screen.findByRole("button", { name: "+ Add a phone" }));
    const form = within(await screen.findByRole("dialog", { name: "Add a phone" }));
    const name = form.getByLabelText("Name");
    expect(name).toHaveAttribute("aria-disabled", "false");
    await user.type(name, "Hallway phone");
    await user.click(form.getByRole("button", { name: "Add phone" }));
    await waitFor(() => expect(form.getByLabelText("Name")).toHaveAttribute("aria-disabled", "true"));
    expect(form.getByLabelText("Name")).toHaveAttribute("readonly");
    finish({ ok: false, error: "kit_name_taken", message: "Another phone already has that name. No phone was added." });
    await waitFor(() => expect(form.getByLabelText("Name")).toHaveAttribute("aria-disabled", "false"));
    expect(form.getByLabelText("Name")).not.toHaveAttribute("readonly");
  });

  it("says so when a group the owner chose is gone after a re-read, instead of switching quietly", async () => {
    const user = userEvent.setup();
    const base = await sampleSnapshot({ kitCreation: true });
    const garage = { ...base.groups[0]!, groupId: "group_garage", displayName: "Garage" };
    const before = { ...base, groups: [...base.groups, garage] };
    let current = before;
    const port: DashboardPort = {
      ...snapshotPort(before),
      async read() {
        return { ok: true, snapshot: current };
      },
      createKit: vi.fn(async () => {
        current = base;
        return { ok: false as const, error: "result_unknown" as const, message: "The Worker failed (503). The phone may or may not have been added." };
      }),
    };
    renderAt(port);
    await user.click(await screen.findByRole("button", { name: "+ Add a phone" }));
    const form = await screen.findByRole("dialog", { name: "Add a phone" });
    await user.selectOptions(within(form).getByLabelText("Group"), "group_garage");
    await user.type(within(form).getByLabelText("Name"), "Garage phone");
    await user.click(within(form).getByRole("button", { name: "Add phone" }));
    expect(await within(form).findByText(`The group you chose is gone, so ${base.groups[0]!.displayName} is chosen now.`)).toBeInTheDocument();
  });

  it("keeps the form open and says why when the Worker refuses, and Later leaves the setup step on the card", async () => {
    const user = userEvent.setup();
    renderAt(new SamplePreviewAdapter());
    await user.click(await screen.findByRole("button", { name: "+ Add a phone" }));
    const form = await screen.findByRole("dialog", { name: "Add a phone" });
    const desk = (await sampleSnapshot()).kits[0]!;
    await user.type(within(form).getByLabelText("Name"), desk.displayName.toUpperCase());
    await user.click(within(form).getByRole("button", { name: "Add phone" }));
    expect(await within(form).findByRole("alert")).toHaveTextContent("Another phone already has that name. No phone was added.");
    await user.clear(within(form).getByLabelText("Name"));
    await user.type(within(form).getByLabelText("Name"), "Porch phone");
    await user.click(within(form).getByRole("button", { name: "Add phone" }));
    const added = await screen.findByRole("dialog", { name: "Porch phone is added" });
    await user.click(within(added).getByRole("button", { name: "Later" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await user.click(screen.getByRole("link", { name: "Porch phone" }));
    // The call log says the phone still needs setting up, and links to the step in Settings.
    expect(await screen.findByText("This phone isn't linked to a kit yet.")).toBeInTheDocument();
    await user.click(screen.getByRole("link", { name: "Set it up in Settings" }));
    expect(await screen.findByText("This phone isn't linked to a kit yet.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create setup code for Porch phone" })).toBeInTheDocument();
  });
});

describe("phone card: never linked versus set up", () => {
  async function cardsWithPort(link: "linked" | "never_linked" | "unknown" | undefined, deviceCredential = false) {
    const snapshot = await sampleSnapshot();
    const kit = { ...snapshot.kits[0]!, link, deviceCredential };
    const port: DashboardPort = { ...snapshotPort({ ...snapshot, kits: [kit] }), createKitSetupCode: vi.fn() };
    renderAt(port, `/phones/${kit.kitId}/settings`);
    await screen.findByRole("heading", { name: kit.displayName, level: 1 });
    return { kit, port };
  }

  async function cardsFor(link: "linked" | "never_linked" | "unknown" | undefined, deviceCredential = false) {
    return (await cardsWithPort(link, deviceCredential)).kit;
  }

  it.each(["linked", "unknown", undefined] as const)("shows only the quiet Re-link for a phone whose link is %s", async (link) => {
    const kit = await cardsFor(link, true);
    expect(screen.queryByRole("button", { name: `Create setup code for ${kit.displayName}` })).not.toBeInTheDocument();
    expect(screen.queryByText("This phone isn't linked to a kit yet.")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: `Re-link ${kit.displayName}` })).toBeInTheDocument();
  });

  it("shows the prominent setup step, and no Re-link, for a phone that has never connected", async () => {
    const kit = await cardsFor("never_linked");
    expect(screen.getByText("This phone isn't linked to a kit yet.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: `Create setup code for ${kit.displayName}` })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: `Re-link ${kit.displayName}` })).not.toBeInTheDocument();
    expect(screen.queryByText(/A code was made earlier/)).not.toBeInTheDocument();
  });

  it("keeps the full replace warning when a never-connected phone already has a code", async () => {
    const user = userEvent.setup();
    const { kit, port } = await cardsWithPort("never_linked", true);
    expect(screen.getByText(/A code was made earlier, but no kit had connected with it when this page was read/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: `Create setup code for ${kit.displayName}` }));
    const question = await screen.findByRole("dialog", { name: `Create a setup code for ${kit.displayName}?` });
    expect(question).toHaveTextContent("A kit set up with the earlier code stops connecting");
    expect(question).toHaveTextContent("This cannot be undone.");
    // The page read it as never linked, so the Worker is still asked to replace nothing if a kit has connected.
    await user.click(within(question).getByRole("button", { name: "Replace and show the new code" }));
    expect(port.createKitSetupCode).toHaveBeenCalledWith(kit.kitId, { onlyIfNeverLinked: true });
  });

  it("says Re-link cuts off a kit only if one is linked, since the state may be unknown", async () => {
    await cardsFor("unknown", true);
    expect(screen.getByText(/If a kit is linked to this phone now, it stops connecting\./)).toBeInTheDocument();
    expect(screen.queryByText(/This phone is linked to a kit\./)).not.toBeInTheDocument();
  });

  it("does not cut off a kit that connected after the page was read: the Worker refuses, and the full warning follows", async () => {
    const user = userEvent.setup();
    const snapshot = await sampleSnapshot();
    const kit = { ...snapshot.kits[0]!, link: "never_linked" as const, deviceCredential: false };
    const createKitSetupCode = vi
      .fn<NonNullable<DashboardPort["createKitSetupCode"]>>()
      .mockResolvedValueOnce({
        ok: false,
        replaced: false,
        error: "kit_connected",
        message: "A kit has connected as this phone since this page was read. Nothing was replaced, and that kit still works.",
      })
      .mockResolvedValueOnce({ ok: true, setupCode: "yy1:sample.invalid:1:not-a-credential", generation: 2, earlierConnectionEnded: true });
    renderAt({ ...snapshotPort({ ...snapshot, kits: [kit] }), createKitSetupCode }, `/phones/${kit.kitId}/settings`);
    await user.click(await screen.findByRole("button", { name: `Create setup code for ${kit.displayName}` }));
    const question = await screen.findByRole("dialog", { name: `Create a setup code for ${kit.displayName}?` });
    expect(question).toHaveTextContent("No kit has connected as this phone yet.");
    await user.click(within(question).getByRole("button", { name: "Create and show the code" }));
    expect(await within(question).findByRole("alert")).toHaveTextContent("Nothing was replaced, and that kit still works.");
    expect(question).toHaveTextContent("A new code cuts off the kit that just connected");
    // Focus is on the safe choice, so a second Enter keeps the kit that just connected.
    expect(within(question).getByRole("button", { name: "Keep the current code" })).toHaveFocus();
    expect(createKitSetupCode).toHaveBeenNthCalledWith(1, kit.kitId, { onlyIfNeverLinked: true });
    // Going on is the owner's confirmed replace: no condition this time.
    await user.click(within(question).getByRole("button", { name: "Replace and show the new code" }));
    expect(await screen.findByRole("dialog", { name: `Setup code for ${kit.displayName}` })).toBeInTheDocument();
    expect(createKitSetupCode).toHaveBeenNthCalledWith(2, kit.kitId, {});
  });
});

describe("live adapter: switching AI calls on", () => {
  const PATH = "/v0/kits/kit_desk/ai-opt-in";

  it("sends the provider-terms tick, and says a 503 leaves it unknown when turning on", async () => {
    const worker = stubWorker();
    const { port } = await adapterOn(worker);
    worker.replies.set(PATH, { status: 503, body: { error: "unavailable" } });
    const on = await port.setAiOptIn("kit_desk", true, true);
    expect(worker.calls.at(-1)).toEqual({ path: PATH, body: { optedIn: true, providerTermsConfirmed: true }, csrf: "1" });
    expect(on).toMatchObject({ ok: false, unknown: true });
    if (!on.ok) expect(on.message).not.toMatch(/saved as off/);
    // Turning off keeps its own 503 meaning: saved off, call end not confirmed.
    const off = await port.setAiOptIn("kit_desk", false);
    expect(off).toMatchObject({ ok: false, message: expect.stringContaining("saved as off") });
    expect(off).not.toHaveProperty("unknown");
  });

  it("says it is not known whether the switch changed when the Worker cannot be reached", async () => {
    const worker = stubWorker();
    const port = new WorkerHttpAdapter({
      fetchImpl: async (input, init) => {
        if ((init?.method ?? "GET") !== "GET") throw new TypeError("network down");
        return worker.fetchImpl(input, init);
      },
    });
    await port.read();
    const result = await port.setAiOptIn("kit_desk", true, true);
    expect(result).toMatchObject({ ok: false, unknown: true, message: expect.stringContaining("not known whether the switch changed") });
  });

  it("keeps a stated refusal as a plain refusal", async () => {
    const worker = stubWorker();
    const { port } = await adapterOn(worker);
    worker.replies.set(PATH, { status: 400, body: { error: "provider_terms_required" } });
    const result = await port.setAiOptIn("kit_desk", true, false);
    expect(result).toEqual({ ok: false, message: expect.stringContaining("Not changed.") });
  });

  it("treats a 200 that does not say the switch is on as unknown, not as not changed", async () => {
    const worker = stubWorker();
    const { port } = await adapterOn(worker);
    worker.replies.set(PATH, { status: 200, body: { surprise: true } });
    expect(await port.setAiOptIn("kit_desk", true, true)).toMatchObject({ ok: false, unknown: true, message: expect.stringContaining("not known") });
    worker.replies.set(PATH, { status: 200, body: { optedIn: false } });
    expect(await port.setAiOptIn("kit_desk", true, true)).toMatchObject({ ok: false, unknown: true });
  });
});

describe("live adapter: the adults-only mark", () => {
  const PATH = "/v0/kits/kit_desk/audience";

  it("reads the mark from the audience, and leaves it out when the Worker reports none", async () => {
    const worker = stubWorker();
    const { snapshot } = await adapterOn(worker);
    expect(snapshot.kits.find((kit) => kit.kitId === "kit_desk")).not.toHaveProperty("adultsOnly");
    const marked = stubWorker({
      kits: [
        { kitId: "kit_desk", displayName: "Desk Handset", audience: "adult" },
        { kitId: "kit_new", displayName: "Porch phone", audience: "unknown" },
        { kitId: "kit_quiet", displayName: "Attic phone", audience: "kid" },
      ].map((kit) => ({
        ...kit,
        groupId: "group_front_room",
        presence: { presence: "fresh", status: "idle" },
        assignment: { flowId: "flow_agent_first_desk", revision: 1, entryStepId: "agent_entry", entryType: "agent" },
      })),
    });
    const read = await adapterOn(marked);
    expect(read.snapshot.kits.map((kit) => [kit.kitId, kit.adultsOnly])).toEqual([
      ["kit_desk", true],
      ["kit_new", false],
      ["kit_quiet", false],
    ]);
  });

  it("sends the mark with the request header, and accepts only a reply that says it is now as asked", async () => {
    const worker = stubWorker();
    const { port } = await adapterOn(worker);
    worker.replies.set(PATH, { status: 200, body: { kitId: "kit_desk", audience: "adult", adultsOnly: true } });
    expect(await port.setAudience("kit_desk", true)).toMatchObject({ ok: true, adultsOnly: true });
    expect(worker.calls.at(-1)).toEqual({ path: PATH, body: { adultsOnly: true }, csrf: "1" });
    worker.replies.set(PATH, { status: 200, body: { kitId: "kit_desk", audience: "unknown", adultsOnly: false } });
    expect(await port.setAudience("kit_desk", false)).toMatchObject({ ok: true, adultsOnly: false });
    expect(worker.calls.at(-1)?.body).toEqual({ adultsOnly: false });
  });

  it("treats no reply, a 5xx and a wrong-shape 2xx as unknown, and a stated refusal as not changed", async () => {
    const worker = stubWorker();
    const { port } = await adapterOn(worker);
    for (const reply of [
      { status: 500, body: { error: "internal" } },
      { status: 503, body: {} },
      { status: 200, body: { surprise: true } },
      { status: 200, body: { audience: "unknown", adultsOnly: false } },
    ]) {
      worker.replies.set(PATH, reply);
      expect(await port.setAudience("kit_desk", true)).toMatchObject({ ok: false, unknown: true, message: expect.stringContaining("not known whether the setting changed") });
    }
    worker.replies.set(PATH, { status: 400, body: { error: "invalid_message" } });
    const refused = await port.setAudience("kit_desk", true);
    expect(refused).toEqual({ ok: false, message: expect.stringContaining("Not changed.") });
    // An older Worker without the route answers the catch-all 404.
    worker.replies.delete(PATH);
    expect(await port.setAudience("kit_desk", true)).toEqual({ ok: false, message: expect.stringContaining("not_found") });
    const offline = new WorkerHttpAdapter({
      fetchImpl: async (input, init) => {
        if ((init?.method ?? "GET") !== "GET") throw new TypeError("network down");
        return worker.fetchImpl(input, init);
      },
    });
    await offline.read();
    expect(await offline.setAudience("kit_desk", true)).toMatchObject({ ok: false, unknown: true, message: expect.stringContaining("could not be reached") });
  });
});

describe("reachesAgent", () => {
  const play = (id: string, nextStepId: string | null): FlowStep => ({ id, type: "play", assetId: "asset_hello", nextStepId });
  const hangup: FlowStep = { id: "bye", type: "hangup", reason: "completed" };

  it("tells an agent at pickup from one reached later, and ignores one nothing leads to", () => {
    expect(reachesAgent({ entryStepId: "agent_entry", steps: [AGENT] })).toBe("entry");
    expect(reachesAgent({ entryStepId: "hello", steps: [play("hello", "agent_entry"), AGENT] })).toBe("later");
    expect(reachesAgent({ entryStepId: "hello", steps: [play("hello", "bye"), hangup, AGENT] })).toBeNull();
    const branch: FlowStep = { id: "pick", type: "branch", on: "gather_result", cases: [{ equals: "1", nextStepId: "bye" }], defaultStepId: "agent_entry" };
    const gather: FlowStep = { id: "keys", type: "gather", input: "dtmf", maxDigits: 1, timeoutMs: 5000, nextStepId: "pick" };
    expect(reachesAgent({ entryStepId: "keys", steps: [gather, branch, hangup, AGENT] })).toBe("later");
    // A loop does not hang it.
    expect(reachesAgent({ entryStepId: "a", steps: [play("a", "b"), play("b", "a")] })).toBeNull();
    // Either way out of a Dial step counts.
    const dial: FlowStep = { id: "call", type: "dial", targetId: "target_1", timeoutMs: 20000, onAnswerStepId: "bye", onNoAnswerStepId: "agent_entry" };
    expect(reachesAgent({ entryStepId: "call", steps: [dial, hangup, AGENT] })).toBe("later");
    // A branch with no default, and one from a newer Worker with no cases, do not throw.
    const noDefault: FlowStep = { id: "pick", type: "branch", on: "gather_result", cases: [{ equals: "1", nextStepId: "agent_entry" }], defaultStepId: null };
    expect(reachesAgent({ entryStepId: "pick", steps: [noDefault, AGENT] })).toBe("later");
    const noCases = { id: "pick", type: "branch", on: "gather_result", defaultStepId: null } as unknown as FlowStep;
    expect(reachesAgent({ entryStepId: "pick", steps: [noCases, AGENT] })).toBeNull();
    // An unknown step type ends the search there instead of throwing.
    const unknown = { id: "future", type: "record", nextStepId: "agent_entry" } as unknown as FlowStep;
    expect(reachesAgent({ entryStepId: "future", steps: [unknown, AGENT] })).toBeNull();
  });
});

describe("Add a phone: a flow that uses the AI agent", () => {
  const AI_BOX = /Switch AI calls on for this phone/;
  const NOT_SET_UP = /AI is not set up on the server yet/;

  type Options = {
    configured?: boolean;
    kits?: "none";
    setAiOptIn?: DashboardPort["setAiOptIn"] | null;
    flows?: (base: DashboardSnapshot["flows"][number]) => DashboardSnapshot["flows"];
    createKit?: DashboardPort["createKit"];
  };

  /** The sample phones with an agent-first flow, AI on the server set up or not, and a scripted AI switch. */
  async function openForm(options: Options = {}) {
    const user = userEvent.setup();
    const base = await sampleSnapshot({ kitCreation: true });
    const agentFirst = { ...base.flows[0]!, entryStepId: "agent_entry", steps: [AGENT] };
    const flows = options.flows ? options.flows(agentFirst) : [agentFirst];
    const snapshot: DashboardSnapshot = {
      ...base,
      flows,
      kits: options.kits === "none" ? [] : base.kits.map((kit) => ({ ...kit, flowId: agentFirst.flowId, revision: agentFirst.revision })),
      capability: { ...base.capability, configured: options.configured ?? true },
    };
    const setAiOptIn = options.setAiOptIn === null ? undefined : (options.setAiOptIn ?? vi.fn(async () => ({ ok: true as const, optedIn: true, message: "on" })));
    const createKit = options.createKit ?? vi.fn(async () => ({ ok: true as const, kit: { kitId: "kit_hallway", displayName: "Hallway phone" }, message: "Added Hallway phone." }));
    // Later reads return whatever `setCurrent` last set, so a test can change what the Worker reports.
    let current = snapshot;
    const setCurrent = (next: DashboardSnapshot) => {
      current = next;
    };
    renderAt({ ...snapshotPort(snapshot), read: async () => ({ ok: true as const, snapshot: current }), createKit, ...(setAiOptIn ? { setAiOptIn } : {}) });
    await user.click(await screen.findByRole("button", { name: "+ Add a phone" }));
    const form = await screen.findByRole("dialog", { name: "Add a phone" });
    await user.type(within(form).getByLabelText("Name"), "Hallway phone");
    const add = async () => {
      await user.click(within(form).getByRole("button", { name: "Add phone" }));
      return screen.findByRole("dialog", { name: "Hallway phone is added" });
    };
    return { user, form, add, setAiOptIn, createKit, setCurrent, snapshot };
  }

  it("says where callers' voices go before the box is ticked, and leaves AI off without the tick", async () => {
    const { form, add, setAiOptIn, createKit } = await openForm();
    const ai = within(form).getByLabelText(AI_BOX);
    expect(ai).not.toBeChecked();
    expect(ai).toHaveAccessibleDescription(/callers' voices on this phone go to the AI provider its Talk to AI step uses \(Gemini, OpenAI or xAI\), using your own account/);
    expect(ai).toHaveAccessibleDescription(/Until AI calls are on, picking up this phone plays nothing\./);
    expect(within(form).getByText(/Until AI calls are on/)).toHaveClass("alert");
    // Who uses the phone never locks the switch; a phone not marked adults-only gets the plain age warning.
    expect(ai).toHaveAttribute("aria-disabled", "false");
    expect(ai).toHaveAccessibleDescription(/Google's Gemini API terms say its users must be 18 or older/);
    expect(ai).toHaveAccessibleDescription(/not marked adults-only\. If anyone under 18 uses it, switching AI calls on goes against Google's terms/);
    expect(ai).toHaveAccessibleDescription(/The switch belongs to this phone/);
    const added = await add();
    expect(createKit).toHaveBeenCalledWith(expect.objectContaining({ adultsOnly: false }));
    expect(setAiOptIn).not.toHaveBeenCalled();
    expect(within(added).getByRole("alert")).toHaveTextContent(
      "AI calls are off for Hallway phone, so picking up Hallway phone plays nothing until you switch them on from its card or give it another flow.",
    );
  });

  it("switches AI calls on, with the provider-terms tick, only when the owner ticks the box", async () => {
    const { user, form, add, setAiOptIn } = await openForm();
    await user.click(within(form).getByLabelText("Only adults use this phone"));
    expect(within(form).getByLabelText(AI_BOX)).not.toHaveAccessibleDescription(/not marked adults-only/);
    await user.click(within(form).getByLabelText(AI_BOX));
    const help = within(form).getByText("AI calls will be switched on when the phone is added.");
    // No warning left, so the line shows as a hint, still announced politely.
    expect(help).toHaveClass("hint");
    expect(help).toHaveAttribute("role", "status");
    const added = await add();
    expect(setAiOptIn).toHaveBeenCalledWith("kit_hallway", true, true);
    expect(within(added).queryByRole("alert")).not.toBeInTheDocument();
  });

  it("does not bring an earlier tick back after the flow changes and changes back", async () => {
    const hangup = { id: "bye", type: "hangup", reason: "completed" } as FlowStep;
    const { user, form, add, setAiOptIn } = await openForm({
      flows: (agentFirst) => [agentFirst, { ...agentFirst, flowId: "flow_plain", name: "Plain goodbye", entryStepId: "bye", steps: [hangup] }],
    });
    const flow = within(form).getByLabelText("When someone picks up");
    await user.selectOptions(flow, "flow_plain");
    expect(within(form).queryByLabelText(AI_BOX)).not.toBeInTheDocument();
    const agentFlowId = (within(form).getByLabelText("When someone picks up") as HTMLSelectElement).options[0]!.value;
    await user.selectOptions(flow, agentFlowId);
    await user.click(within(form).getByLabelText(AI_BOX));
    await user.selectOptions(flow, "flow_plain");
    await user.selectOptions(flow, agentFlowId);
    expect(within(form).getByLabelText(AI_BOX)).not.toBeChecked();
    // Untick after tick also stays off.
    await user.click(within(form).getByLabelText(AI_BOX));
    await user.click(within(form).getByLabelText(AI_BOX));
    expect(within(form).getByLabelText(AI_BOX)).not.toBeChecked();
    await add();
    expect(setAiOptIn).not.toHaveBeenCalled();
  });

  it.each([
    ["a thrown request", async () => Promise.reject(new Error("boom"))],
    ["no clear answer", async () => ({ ok: false as const, unknown: true as const, message: "The Worker had an error (503). It is not known whether the switch changed." })],
  ])("says it is not known whether AI calls are on after %s, and points to the card", async (_label, impl) => {
    const { user, form, add } = await openForm({ setAiOptIn: vi.fn(impl) });
    await user.click(within(form).getByLabelText(AI_BOX));
    const note = within(await add()).getByRole("alert");
    expect(note).toHaveTextContent("It is not known whether AI calls were switched on for Hallway phone");
    expect(note).not.toHaveTextContent("not set up on the server");
    expect(note).toHaveTextContent("Check its card");
    expect(note).not.toHaveTextContent("plays nothing");
  });

  it("keeps the phone and says plainly when the Worker refused to switch AI calls on", async () => {
    const setAiOptIn = vi.fn(async () => ({ ok: false as const, message: "Not changed. Confirm you have checked your AI provider's terms first." }));
    const { user, form, add } = await openForm({ setAiOptIn });
    await user.click(within(form).getByLabelText(AI_BOX));
    const note = within(await add()).getByRole("alert");
    expect(note).toHaveTextContent(
      "AI calls were not switched on: Not changed. Confirm you have checked your AI provider's terms first. Until they are, picking up Hallway phone plays nothing. You can switch them on from its card.",
    );
  });

  it("offers no switch and no card dead end when this dashboard cannot switch AI calls", async () => {
    const { form, add } = await openForm({ setAiOptIn: null });
    expect(within(form).queryByLabelText(AI_BOX)).not.toBeInTheDocument();
    const help = within(form).getByText(/This dashboard cannot switch them on/);
    expect(help).toHaveTextContent("Choose another flow.");
    expect(help).toHaveClass("alert");
    const note = within(await add()).getByRole("alert");
    expect(note).toHaveTextContent("this dashboard cannot switch them on");
    expect(note).toHaveTextContent("Give it another flow.");
    expect(note).not.toHaveTextContent("its card");
  });

  it("says AI is not set up on the server even before the first phone, and keeps saying it after a switch-on", async () => {
    const { user, form, add, setAiOptIn } = await openForm({ configured: false, kits: "none" });
    expect(within(form).getByText(NOT_SET_UP)).toHaveClass("alert");
    await user.click(within(form).getByLabelText(AI_BOX));
    // Still a warning after the tick, so still alert style.
    expect(within(form).getByText(NOT_SET_UP)).toHaveClass("alert");
    const added = await add();
    expect(setAiOptIn).toHaveBeenCalledWith("kit_hallway", true, true);
    expect(within(added).getByRole("alert")).toHaveTextContent(/AI calls are on for Hallway phone\. AI is not set up on the server yet/);
  });

  it.each([
    ["off", null],
    ["refused", vi.fn(async () => ({ ok: false as const, message: "Not changed." }))],
    ["unknown", vi.fn(async () => ({ ok: false as const, unknown: true as const, message: "No answer." }))],
  ] as const)("repeats that AI is not set up on the server in the %s note too", async (label, impl) => {
    const { user, form, add } = await openForm({ configured: false, ...(impl ? { setAiOptIn: impl } : {}) });
    if (label !== "off") await user.click(within(form).getByLabelText(AI_BOX));
    expect(within(await add()).getByRole("alert")).toHaveTextContent(NOT_SET_UP);
  });

  it("starts unticked again when the form is opened again", async () => {
    const { user, form, setAiOptIn } = await openForm();
    await user.click(within(form).getByLabelText(AI_BOX));
    await user.click(within(form).getByRole("button", { name: "Cancel" }));
    await user.click(screen.getByRole("button", { name: "+ Add a phone" }));
    const again = await screen.findByRole("dialog", { name: "Add a phone" });
    expect(within(again).getByLabelText(AI_BOX)).not.toBeChecked();
    expect(within(again).getByLabelText("Only adults use this phone")).not.toBeChecked();
    expect(setAiOptIn).not.toHaveBeenCalled();
  });

  it.each([
    ["refused", { ok: false as const, error: "kit_name_taken" as const, message: "Another phone already has that name. No phone was added." }],
    ["result unknown", { ok: false as const, error: "result_unknown" as const, message: "The phone may or may not have been added." }],
  ])("never switches AI calls on when adding the phone was %s", async (_label, reply) => {
    const { user, form, setAiOptIn } = await openForm({ createKit: vi.fn(async () => reply) });
    await user.click(within(form).getByLabelText(AI_BOX));
    await user.click(within(form).getByRole("button", { name: "Add phone" }));
    expect(await within(form).findByRole("alert")).toHaveTextContent(reply.message);
    expect(setAiOptIn).not.toHaveBeenCalled();
  });

  it("adds the phone once, and switches AI on once, on a double submit", async () => {
    let finish: (value: { ok: true; kit: { kitId: string; displayName: string }; message: string }) => void = () => undefined;
    const createKit = vi.fn(() => new Promise<{ ok: true; kit: { kitId: string; displayName: string }; message: string }>((resolve) => (finish = resolve)));
    const { user, form, setAiOptIn } = await openForm({ createKit });
    await user.click(within(form).getByLabelText(AI_BOX));
    const submit = within(form).getByRole("button", { name: "Add phone" });
    await user.click(submit);
    await user.click(within(form).getByRole("button", { name: "Adding" }));
    finish({ ok: true, kit: { kitId: "kit_hallway", displayName: "Hallway phone" }, message: "Added." });
    await screen.findByRole("dialog", { name: "Hallway phone is added" });
    expect(createKit).toHaveBeenCalledTimes(1);
    expect(setAiOptIn).toHaveBeenCalledTimes(1);
  });

  /** An add whose result is unknown makes the form read the phones again, which is how a re-read reaches it. */
  const UNKNOWN_ADD = () => vi.fn(async () => ({ ok: false as const, error: "result_unknown" as const, message: "The phone may or may not have been added." }));

  it("clears the tick when a re-read drops the flow, and keeps it cleared when it comes back", async () => {
    const hangup = { id: "bye", type: "hangup", reason: "completed" } as FlowStep;
    const { user, form, setAiOptIn, setCurrent, snapshot } = await openForm({
      createKit: UNKNOWN_ADD(),
      flows: (agentFirst) => [{ ...agentFirst, flowId: "flow_plain", name: "Plain goodbye", entryStepId: "bye", steps: [hangup] }, agentFirst],
    });
    const [plainFlow, agentFlow] = snapshot.flows as [DashboardSnapshot["flows"][number], DashboardSnapshot["flows"][number]];
    await user.selectOptions(within(form).getByLabelText("When someone picks up"), agentFlow.flowId);
    await user.click(within(form).getByLabelText(AI_BOX));
    setCurrent({ ...snapshot, flows: [plainFlow] });
    await user.click(within(form).getByRole("button", { name: "Add phone" }));
    expect(await within(form).findByText(/The flow you chose is gone/)).toBeInTheDocument();
    setCurrent(snapshot);
    await user.click(within(form).getByRole("button", { name: "Add phone" }));
    await waitFor(() => expect(within(form).queryByText(/The flow you chose is gone/)).not.toBeInTheDocument());
    expect(within(form).getByLabelText(AI_BOX)).not.toBeChecked();
    expect(setAiOptIn).not.toHaveBeenCalled();
  });

  it("clears the tick when the flow gets a new revision", async () => {
    const { user, form, setAiOptIn, setCurrent, snapshot } = await openForm({ createKit: UNKNOWN_ADD() });
    await user.click(within(form).getByLabelText(AI_BOX));
    const flow = snapshot.flows[0]!;
    setCurrent({ ...snapshot, flows: [{ ...flow, revision: flow.revision + 1 }] });
    await user.click(within(form).getByRole("button", { name: "Add phone" }));
    await within(form).findByRole("alert");
    await waitFor(() => expect(within(form).getByLabelText(AI_BOX)).not.toBeChecked());
    expect(setAiOptIn).not.toHaveBeenCalled();
  });

  it("warns and offers the switch for a flow that reaches the agent after a greeting", async () => {
    const hello: FlowStep = { id: "hello", type: "play", assetId: "asset_hello", nextStepId: "agent_entry" };
    const { form, add } = await openForm({ flows: (agentFirst) => [{ ...agentFirst, entryStepId: "hello", steps: [hello, AGENT] }] });
    const ai = within(form).getByLabelText(AI_BOX);
    expect(ai).toHaveAccessibleDescription(/This flow reaches the AI agent/);
    expect(ai).toHaveAccessibleDescription(/Until AI calls are on, its AI agent step is refused\./);
    expect(within(await add()).getByRole("alert")).toHaveTextContent("so its AI agent step is refused until you switch them on");
  });

  it("says nothing about AI for a flow that never reaches the agent", async () => {
    const hangup = { id: "bye", type: "hangup", reason: "completed" } as FlowStep;
    const { form } = await openForm({ flows: (agentFirst) => [{ ...agentFirst, entryStepId: "bye", steps: [hangup, AGENT] }] });
    expect(within(form).queryByLabelText(AI_BOX)).not.toBeInTheDocument();
    expect(within(form).queryByText(/plays nothing|AI agent/)).not.toBeInTheDocument();
  });
});

describe("phone card: AI calls for a flow that reaches the agent later", () => {
  it("says the agent step is refused while AI calls are off", async () => {
    const base = await sampleSnapshot();
    const hello: FlowStep = { id: "hello", type: "play", assetId: "asset_hello", nextStepId: "agent_entry" };
    const flow = { ...base.flows[0]!, entryStepId: "hello", steps: [hello, AGENT] };
    const kit = { ...base.kits[0]!, flowId: flow.flowId, revision: flow.revision, entryStepId: "hello", entryType: "play" as const, ai: { optedIn: false, configured: true } };
    renderAt({ ...snapshotPort({ ...base, flows: [flow], kits: [kit] }), setAiOptIn: vi.fn() }, `/phones/${kit.kitId}/settings`);
    expect(await screen.findByText("AI calls are off for this phone, so its AI agent step is refused.")).toBeInTheDocument();
  });
});

describe("Add a phone: a refused starter", () => {
  it("pins the Open link to the refused starter", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    const read = await adapter.read();
    if (!read.ok) throw new Error("read");
    const starter = read.snapshot.flows.find((flow) => flow.flowId === "flow_agent_first_desk");
    if (!starter) throw new Error("starter");
    const next = structuredClone(starter);
    next.revision += 1;
    const step = next.steps.find((item) => item.type === "agent");
    if (step?.type !== "agent") throw new Error("agent");
    step.promptText = "Desk \u3164 line";
    (step as { label?: string }).label = "Front desk";
    adapter.publishFlowForTest(next);
    renderAt(adapter);
    await user.click(await screen.findByRole("button", { name: "+ Add a phone" }));
    const form = await screen.findByRole("dialog", { name: "Add a phone" });
    await user.type(within(form).getByLabelText("Name"), "Porch phone");
    await user.selectOptions(within(form).getByLabelText("When someone picks up"), "flow_agent_first_desk");
    await user.click(within(form).getByRole("button", { name: "Add phone" }));
    const link = await within(form).findByRole("link", { name: "Open Front desk" });
    expect(link).toHaveAttribute("href", "/phones/kit_desk_handset/flow/steps/agent_entry");
    expect(form).toHaveTextContent("a character that isn't allowed");
    expect(form).not.toHaveTextContent("\u3164");
    await user.selectOptions(within(form).getByLabelText("When someone picks up"), "flow_schema_all_steps");
    expect(within(form).queryByRole("link", { name: /^Open / })).not.toBeInTheDocument();
    expect(form).not.toHaveTextContent("a character that isn't allowed");
    await expectClosed(form, "Cancel");
  });

  it("clears the refusal when the group changes", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    const read = await adapter.read();
    if (!read.ok) throw new Error("read");
    const starter = read.snapshot.flows.find((flow) => flow.flowId === "flow_agent_first_desk");
    if (!starter) throw new Error("starter");
    const next = structuredClone(starter);
    next.revision += 1;
    const step = next.steps.find((item) => item.type === "agent");
    if (step?.type !== "agent") throw new Error("agent");
    step.promptText = "Desk \u3164 line";
    (step as { label?: string }).label = "Front desk";
    adapter.publishFlowForTest(next);
    renderAt(adapter);
    await user.click(await screen.findByRole("button", { name: "+ Add a phone" }));
    const form = await screen.findByRole("dialog", { name: "Add a phone" });
    await user.type(within(form).getByLabelText("Name"), "Porch phone");
    await user.selectOptions(within(form).getByLabelText("When someone picks up"), "flow_agent_first_desk");
    await user.click(within(form).getByRole("button", { name: "Add phone" }));
    expect(await within(form).findByRole("link", { name: "Open Front desk" })).toBeInTheDocument();
    expect(form).toHaveTextContent("a character that isn't allowed");
    const group = within(form).getByLabelText("Group");
    const other = within(group).getAllByRole("option").find((option) => option.getAttribute("value") !== (group as HTMLSelectElement).value);
    if (!other) throw new Error("group");
    await user.selectOptions(group, other);
    expect(within(form).queryByRole("link", { name: /^Open / })).not.toBeInTheDocument();
    expect(form).not.toHaveTextContent("a character that isn't allowed");
  });

  it("keeps an unknown add result when the group changes", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    const warning = "The Worker failed (500). The phone may or may not have been added. Reload to see the phones as they are now.";
    vi.spyOn(adapter, "createKit").mockResolvedValue({ ok: false, error: "result_unknown", message: warning });
    renderAt(adapter);
    await user.click(await screen.findByRole("button", { name: "+ Add a phone" }));
    const form = await screen.findByRole("dialog", { name: "Add a phone" });
    await user.type(within(form).getByLabelText("Name"), "Porch phone");
    await user.click(within(form).getByRole("button", { name: "Add phone" }));
    expect(await within(form).findByText(/may or may not have been added/)).toBeInTheDocument();
    const group = within(form).getByLabelText("Group");
    const other = within(group).getAllByRole("option").find((option) => option.getAttribute("value") !== (group as HTMLSelectElement).value);
    if (!other) throw new Error("group");
    await user.selectOptions(group, other);
    expect(form).toHaveTextContent("may or may not have been added");
    await expectRefusalThenClose(form, /may or may not have been added/, "Cancel");
  });

  it("keeps the Open link when a re-read changes the default flow", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    const read = await adapter.read();
    if (!read.ok) throw new Error("read");
    const starter = read.snapshot.flows.find((flow) => flow.flowId === "flow_agent_first_desk");
    if (!starter) throw new Error("starter");
    const next = structuredClone(starter);
    next.revision += 1;
    const step = next.steps.find((item) => item.type === "agent");
    if (step?.type !== "agent") throw new Error("agent");
    step.promptText = "Desk \u3164 line";
    (step as { label?: string }).label = "Front desk";
    adapter.publishFlowForTest(next);
    const loaded = await adapter.read();
    if (!loaded.ok) throw new Error("read");
    const snap = loaded.snapshot;
    vi.spyOn(adapter, "read").mockResolvedValue({ ok: true, snapshot: snap });
    const real = adapter.createKit.bind(adapter);
    vi.spyOn(adapter, "createKit").mockImplementation(async (input) => {
      const result = await real(input);
      const other = snap.flows.find((flow) => flow.flowId !== "flow_agent_first_desk");
      const donor = snap.kits.find((kit) => kit.flowId === other?.flowId);
      if (other && donor) snap.kits.push({ ...donor, kitId: "kit_extra", displayName: "Extra" });
      return result;
    });
    renderAt(adapter);
    await user.click(await screen.findByRole("button", { name: "+ Add a phone" }));
    const form = await screen.findByRole("dialog", { name: "Add a phone" });
    await user.type(within(form).getByLabelText("Name"), "Porch phone");
    await user.click(within(form).getByRole("button", { name: "Add phone" }));
    const link = await within(form).findByRole("link", { name: "Open Front desk" });
    expect(within(form).getByLabelText("When someone picks up")).toHaveValue("flow_schema_all_steps");
    expect(link).toHaveAttribute("href", "/phones/kit_desk_handset/flow/steps/agent_entry");
  });

  it("clears a full group when another group is chosen", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    vi.spyOn(adapter, "createKit").mockResolvedValue({
      ok: false,
      error: "group_full",
      message: "That group already has as many phones as it can hold. Choose another group.",
    });
    renderAt(adapter);
    await user.click(await screen.findByRole("button", { name: "+ Add a phone" }));
    const form = await screen.findByRole("dialog", { name: "Add a phone" });
    await user.type(within(form).getByLabelText("Name"), "Porch phone");
    await user.click(within(form).getByRole("button", { name: "Add phone" }));
    expect(await within(form).findByText(/Choose another group/)).toBeInTheDocument();
    const group = within(form).getByLabelText("Group");
    const other = within(group).getAllByRole("option").find((option) => option.getAttribute("value") !== (group as HTMLSelectElement).value);
    if (!other) throw new Error("group");
    await user.selectOptions(group, other);
    expect(form).not.toHaveTextContent("Choose another group");
  });

  it("clears a missing group when another group is chosen", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    vi.spyOn(adapter, "createKit").mockResolvedValue({
      ok: false,
      error: "unknown_group",
      message: "That group is not on the Worker. Choose another group.",
    });
    renderAt(adapter);
    await user.click(await screen.findByRole("button", { name: "+ Add a phone" }));
    const form = await screen.findByRole("dialog", { name: "Add a phone" });
    await user.type(within(form).getByLabelText("Name"), "Porch phone");
    await user.click(within(form).getByRole("button", { name: "Add phone" }));
    expect(await within(form).findByText(/Choose another group/)).toBeInTheDocument();
    const group = within(form).getByLabelText("Group");
    const other = within(group).getAllByRole("option").find((option) => option.getAttribute("value") !== (group as HTMLSelectElement).value);
    if (!other) throw new Error("group");
    await user.selectOptions(group, other);
    expect(form).not.toHaveTextContent("Choose another group");
    await expectClosed(form, "Cancel");
  });

  it("clears a too-large starter when another flow is chosen", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    vi.spyOn(adapter, "createKit").mockResolvedValue({
      ok: false,
      error: "flow_too_large",
      message: "That starter is too large to use. Choose another.",
    });
    renderAt(adapter);
    await user.click(await screen.findByRole("button", { name: "+ Add a phone" }));
    const form = await screen.findByRole("dialog", { name: "Add a phone" });
    await user.type(within(form).getByLabelText("Name"), "Porch phone");
    await user.click(within(form).getByRole("button", { name: "Add phone" }));
    expect(await within(form).findByText(/Choose another\./)).toBeInTheDocument();
    await user.selectOptions(within(form).getByLabelText("When someone picks up"), "flow_schema_all_steps");
    expect(form).not.toHaveTextContent("too large to use");
    await expectClosed(form, "Cancel");
  });

  it("clears a missing flow when another flow is chosen", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    vi.spyOn(adapter, "createKit").mockResolvedValue({
      ok: false,
      error: "unknown_flow",
      message: "That flow is not published on the Worker any more. Reload and choose another.",
    });
    renderAt(adapter);
    await user.click(await screen.findByRole("button", { name: "+ Add a phone" }));
    const form = await screen.findByRole("dialog", { name: "Add a phone" });
    await user.type(within(form).getByLabelText("Name"), "Porch phone");
    await user.click(within(form).getByRole("button", { name: "Add phone" }));
    expect(await within(form).findByText(/not published on the Worker/)).toBeInTheDocument();
    await user.selectOptions(within(form).getByLabelText("When someone picks up"), "flow_schema_all_steps");
    expect(form).not.toHaveTextContent("not published on the Worker");
    await expectClosed(form, "Cancel");
  });

  it("keeps an unknown add result when the flow changes", async () => {
    const user = userEvent.setup();
    const adapter = new SamplePreviewAdapter({ scenario: "shared" });
    vi.spyOn(adapter, "createKit").mockResolvedValue({
      ok: false,
      error: "result_unknown",
      message: "The Worker failed (500). The phone may or may not have been added. Reload to see the phones as they are now.",
    });
    renderAt(adapter);
    await user.click(await screen.findByRole("button", { name: "+ Add a phone" }));
    const form = await screen.findByRole("dialog", { name: "Add a phone" });
    await user.type(within(form).getByLabelText("Name"), "Porch phone");
    await user.click(within(form).getByRole("button", { name: "Add phone" }));
    expect(await within(form).findByText(/may or may not have been added/)).toBeInTheDocument();
    await user.selectOptions(within(form).getByLabelText("When someone picks up"), "flow_schema_all_steps");
    expect(form).toHaveTextContent("may or may not have been added");
    await expectRefusalThenClose(form, /may or may not have been added/, "Cancel");
  });
});
