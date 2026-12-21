import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { buildReadiness, type FlowStep } from "../../shared/contracts/index";
import { WorkerHttpAdapter, type WorkerDashboardBody } from "../live/http-adapter";
import { OperatorsPage } from "../live/operators-page";
import { SignIn } from "../live/sign-in";
import { SamplePreviewAdapter } from "../preview/sample-adapter";
import { renderAt } from "./render";

/* Operator accounts (multi-operator admin): the live adapter's three operator routes, and the Operators page. */

/** The live entry's pages, as live/main.tsx passes them to the router. */
const LIVE = { operators: <OperatorsPage /> };

const AGENT: FlowStep = { id: "agent_entry", type: "agent", promptId: "prompt_adult_desk", maxDurationMs: 300000, nextStepId: null };

interface Account {
  operatorId: string;
  username: string;
  createdAt: string;
}

/**
 * A stand-in Worker. The dashboard read reports `operatorAdmin` as given; the operator routes keep a small account
 * list with the Worker's rules (the caller is `self`, no self-removal, never the last one, a taken name is refused).
 * `script` replaces one route's reply. Every made-up password stays in this file.
 */
function fakeWorker(options: { operatorAdmin?: boolean; accounts?: string[] } = {}) {
  const accounts: Account[] = (options.accounts ?? ["ada_operator", "bob_operator"]).map((username, index) => ({
    operatorId: `op-${index}`,
    username,
    createdAt: `2026-11-0${index + 1}T12:00:00.000Z`,
  }));
  const self = accounts[0]?.username ?? "";
  const calls: { method: string; path: string; body: unknown; csrf: string | null; contentType: string | null }[] = [];
  const script = new Map<string, { status: number; body: Record<string, unknown> }>();
  const dashboard: WorkerDashboardBody = {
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
    ...(options.operatorAdmin === false ? {} : { operatorAdmin: true }),
  };
  const view = (account: Account) => ({ ...account, self: account.username === self });
  const fetchImpl: typeof fetch = async (input, init) => {
    const path = String(input);
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const reply = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
    if (method === "GET" && path === "/v0/dashboard") return reply(200, dashboard);
    calls.push({ method, path, body, csrf: headers.get("x-yy-request"), contentType: headers.get("content-type") });
    const scripted = script.get(`${method} ${path}`);
    if (scripted) return reply(scripted.status, scripted.body);
    if (options.operatorAdmin === false) return reply(404, { error: "not_found" });
    if (method === "GET" && path === "/v0/operators") return reply(200, { operators: accounts.map(view) });
    if (method === "POST" && path === "/v0/operators") {
      if (typeof body?.password !== "string" || body.password.length < 12 || body.password.length > 128) return reply(400, { error: "invalid_message" });
      if (accounts.some((item) => item.username === body.username)) return reply(409, { error: "username_taken" });
      const added = { operatorId: `op-${accounts.length}`, username: String(body.username), createdAt: "2026-11-23T12:00:00.000Z" };
      accounts.push(added);
      return reply(201, { operator: view(added) });
    }
    const removing = path.match(/^\/v0\/operators\/([^/]+)\/delete$/);
    if (method === "POST" && removing) {
      const name = decodeURIComponent(removing[1] ?? "");
      if (name === self) return reply(409, { error: "cannot_delete_self" });
      const index = accounts.findIndex((item) => item.username === name);
      if (index < 0) return reply(404, { error: "not_found", missing: "operator" });
      if (accounts.length <= 1) return reply(409, { error: "last_operator" });
      accounts.splice(index, 1);
      return reply(200, { username: name, deleted: true });
    }
    return reply(404, { error: "not_found" });
  };
  return { fetchImpl, calls, script, accounts };
}

async function adapterOn(worker: ReturnType<typeof fakeWorker>, onSignedOut?: () => void) {
  const port = new WorkerHttpAdapter({ fetchImpl: worker.fetchImpl, onSignedOut });
  const read = await port.read();
  if (!read.ok) throw new Error(read.message);
  return { port, snapshot: read.snapshot };
}

describe("live adapter: operator accounts", () => {
  it("reports operatorAdmin only when the Worker does", async () => {
    expect((await adapterOn(fakeWorker())).snapshot.operatorAdmin).toBe(true);
    expect((await adapterOn(fakeWorker({ operatorAdmin: false }))).snapshot.operatorAdmin).toBe(false);
  });

  it("lists accounts with only the safe fields", async () => {
    const worker = fakeWorker();
    worker.script.set("GET /v0/operators", {
      status: 200,
      body: { operators: [{ operatorId: "op-0", username: "ada_operator", createdAt: "2026-11-01T12:00:00.000Z", self: true, passwordHash: "ab".repeat(32) }, { bogus: true }] },
    });
    const { port } = await adapterOn(worker);
    const listed = await port.listOperators();
    expect(listed).toEqual({ ok: true, operators: [{ operatorId: "op-0", username: "ada_operator", createdAt: "2026-11-01T12:00:00.000Z", self: true }] });
    expect(JSON.stringify(listed)).not.toContain("ab".repeat(32));
  });

  it("adds with the CSRF header and a JSON body, and keeps no password in the result", async () => {
    const worker = fakeWorker();
    const { port } = await adapterOn(worker);
    const added = await port.addOperator("carol_operator", "made-up-carol-password");
    expect(added.ok).toBe(true);
    expect(JSON.stringify(added)).not.toContain("made-up-carol-password");
    const call = worker.calls.find((item) => item.method === "POST" && item.path === "/v0/operators");
    expect(call).toMatchObject({ csrf: "1", contentType: "application/json", body: { username: "carol_operator", password: "made-up-carol-password" } });
  });

  it("explains a taken username, a refused password, and the operator cap", async () => {
    const worker = fakeWorker();
    const { port } = await adapterOn(worker);
    const taken = await port.addOperator("bob_operator", "made-up-bob-password-2");
    expect(taken).toMatchObject({ ok: false, error: "username_taken" });
    if (!taken.ok) expect(taken.message).toMatch(/already has that username.*No operator was added/);
    const short = await port.addOperator("carol_operator", "short6");
    expect(short).toMatchObject({ ok: false, error: "invalid_message" });
    if (!short.ok) expect(short.message).toContain("12 to 128 characters");
    worker.script.set("POST /v0/operators", { status: 409, body: { error: "operator_limit" } });
    expect(await port.addOperator("dave_operator", "made-up-dave-password")).toMatchObject({ ok: false, error: "operator_limit" });
    worker.script.set("POST /v0/operators", { status: 429, body: { error: "rate_limited" } });
    expect(await port.addOperator("dave_operator", "made-up-dave-password")).toMatchObject({ ok: false, error: "rate_limited" });
  });

  it("removes another operator, and explains self, last, and gone", async () => {
    const worker = fakeWorker({ accounts: ["ada_operator", "bob_operator", "carol_operator"] });
    const { port } = await adapterOn(worker);
    expect(await port.removeOperator("bob_operator")).toMatchObject({ ok: true, username: "bob_operator" });
    expect(worker.calls.at(-1)).toMatchObject({ method: "POST", path: "/v0/operators/bob_operator/delete", csrf: "1" });
    expect(await port.removeOperator("ada_operator")).toMatchObject({ ok: false, error: "cannot_delete_self" });
    expect(await port.removeOperator("bob_operator")).toMatchObject({ ok: false, error: "not_found" });
    worker.script.set("POST /v0/operators/carol_operator/delete", { status: 409, body: { error: "last_operator" } });
    const last = await port.removeOperator("carol_operator");
    expect(last).toMatchObject({ ok: false, error: "last_operator" });
    if (!last.ok) expect(last.message).toContain("always keeps one");
  });

  it("signs out on a 401 from any operator route", async () => {
    let signedOut = 0;
    const worker = fakeWorker();
    const { port } = await adapterOn(worker, () => (signedOut += 1));
    worker.script.set("GET /v0/operators", { status: 401, body: { error: "unauthorized" } });
    worker.script.set("POST /v0/operators", { status: 401, body: { error: "unauthorized" } });
    worker.script.set("POST /v0/operators/bob_operator/delete", { status: 401, body: { error: "unauthorized" } });
    expect((await port.listOperators()).ok).toBe(false);
    expect(await port.addOperator("carol_operator", "made-up-carol-password")).toMatchObject({ ok: false, error: "signed_out" });
    expect(await port.removeOperator("bob_operator")).toMatchObject({ ok: false, error: "signed_out" });
    expect(signedOut).toBe(3);
  });

  it("says an older Worker has no operator routes", async () => {
    const worker = fakeWorker({ operatorAdmin: false });
    const { port } = await adapterOn(worker);
    const listed = await port.listOperators();
    expect(listed.ok).toBe(false);
    if (!listed.ok) expect(listed.message).toContain("does not have operator accounts");
    expect(await port.addOperator("carol_operator", "made-up-carol-password")).toMatchObject({ ok: false, error: "not_available" });
    expect(await port.removeOperator("bob_operator")).toMatchObject({ ok: false, error: "not_available" });
  });
});

describe("Operators page", () => {
  it("is in the nav and lists accounts with a self marker and no remove for yourself", async () => {
    const worker = fakeWorker();
    const { port } = await adapterOn(worker);
    renderAt(port, "/operators", 0, undefined, LIVE);
    const nav = await screen.findByRole("navigation", { name: "Dashboard" });
    expect(within(nav).getByRole("link", { name: "Operators" })).toHaveAttribute("href", "/operators");
    await screen.findByRole("heading", { name: "Operators", level: 1 });
    const table = await screen.findByRole("table", { name: "Operator accounts" });
    const ada = within(table).getByText("ada_operator").closest("tr") as HTMLElement;
    const bob = within(table).getByText("bob_operator").closest("tr") as HTMLElement;
    expect(within(ada).getByText("(you)")).toBeInTheDocument();
    expect(within(ada).queryByRole("button")).toBeNull();
    expect(within(ada).getByText(/Another operator has to remove this account/)).toBeInTheDocument();
    expect(within(bob).queryByText("(you)")).toBeNull();
    expect(within(bob).getByRole("button", { name: "Remove bob_operator" })).toBeInTheDocument();
    expect(screen.getByText(/There is no public sign-up/)).toBeInTheDocument();
  });

  it("offers no remove at all when only one operator remains", async () => {
    const { port } = await adapterOn(fakeWorker({ accounts: ["ada_operator"] }));
    renderAt(port, "/operators", 0, undefined, LIVE);
    const table = await screen.findByRole("table", { name: "Operator accounts" });
    expect(within(table).queryByRole("button", { name: /Remove/ })).toBeNull();
  });

  it("adds an operator, clears the password field, and shows the new row", async () => {
    const user = userEvent.setup();
    const worker = fakeWorker();
    const { port } = await adapterOn(worker);
    renderAt(port, "/operators", 0, undefined, LIVE);
    await screen.findByRole("table", { name: "Operator accounts" });
    await user.type(screen.getByLabelText("Username"), "carol_operator");
    const password = screen.getByLabelText("Password");
    await user.type(password, "made-up-carol-password");
    await user.click(screen.getByRole("button", { name: "Add operator" }));
    await screen.findByText(/Added carol_operator/);
    expect(password).toHaveValue("");
    expect(screen.getByLabelText("Username")).toHaveValue("");
    const table = screen.getByRole("table", { name: "Operator accounts" });
    await waitFor(() => expect(within(table).getByText("carol_operator")).toBeInTheDocument());
    expect(document.body.textContent).not.toContain("made-up-carol-password");
  });

  it("hints at the 12-character minimum and does not send a short password", async () => {
    const user = userEvent.setup();
    const worker = fakeWorker();
    const { port } = await adapterOn(worker);
    renderAt(port, "/operators", 0, undefined, LIVE);
    await screen.findByRole("table", { name: "Operator accounts" });
    await user.type(screen.getByLabelText("Username"), "carol_operator");
    await user.type(screen.getByLabelText("Password"), "short6");
    expect(screen.getByText(/6 more characters needed \(at least 12\)/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Add operator" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The password needs 12 to 128 characters.");
    expect(worker.calls.some((item) => item.method === "POST" && item.path === "/v0/operators")).toBe(false);
  });

  it("shows the Worker's refusal of a taken username", async () => {
    const user = userEvent.setup();
    const { port } = await adapterOn(fakeWorker());
    renderAt(port, "/operators", 0, undefined, LIVE);
    await screen.findByRole("table", { name: "Operator accounts" });
    await user.type(screen.getByLabelText("Username"), "bob_operator");
    await user.type(screen.getByLabelText("Password"), "made-up-bob-password-2");
    await user.click(screen.getByRole("button", { name: "Add operator" }));
    expect(await screen.findByText(/Another operator already has that username/)).toBeInTheDocument();
  });

  it("removes another operator only after confirming", async () => {
    const user = userEvent.setup();
    const worker = fakeWorker();
    const { port } = await adapterOn(worker);
    renderAt(port, "/operators", 0, undefined, LIVE);
    const table = await screen.findByRole("table", { name: "Operator accounts" });
    await user.click(within(table).getByRole("button", { name: "Remove bob_operator" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove bob_operator?" });
    expect(within(dialog).getByText(/signed out everywhere at once/)).toBeInTheDocument();
    // Keeping sends nothing.
    await user.click(within(dialog).getByRole("button", { name: "Keep bob_operator" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(worker.calls.some((item) => item.path.endsWith("/delete"))).toBe(false);
    await user.click(within(table).getByRole("button", { name: "Remove bob_operator" }));
    const again = await screen.findByRole("dialog", { name: "Remove bob_operator?" });
    await user.click(within(again).getByRole("button", { name: "Remove bob_operator" }));
    await screen.findByText(/Removed bob_operator/);
    await waitFor(() => expect(within(screen.getByRole("table", { name: "Operator accounts" })).queryByText("bob_operator")).toBeNull());
    expect(worker.accounts.map((item) => item.username)).toEqual(["ada_operator"]);
  });

  it("keeps the dialog open with the Worker's reason when a removal is refused", async () => {
    const user = userEvent.setup();
    const worker = fakeWorker();
    worker.script.set("POST /v0/operators/bob_operator/delete", { status: 409, body: { error: "last_operator" } });
    const { port } = await adapterOn(worker);
    renderAt(port, "/operators", 0, undefined, LIVE);
    const table = await screen.findByRole("table", { name: "Operator accounts" });
    await user.click(within(table).getByRole("button", { name: "Remove bob_operator" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove bob_operator?" });
    await user.click(within(dialog).getByRole("button", { name: "Remove bob_operator" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("the Worker always keeps one");
  });

  it("is only a notice where the live page is not passed in, as in the client-only build", async () => {
    const { port } = await adapterOn(fakeWorker());
    renderAt(port, "/operators");
    expect(await screen.findByRole("heading", { name: "Operators unavailable" })).toBeInTheDocument();
    expect(screen.queryByLabelText("Password")).toBeNull();
  });

  it("is not offered on a Worker without the routes, or in the sample preview", async () => {
    const { port } = await adapterOn(fakeWorker({ operatorAdmin: false }));
    const first = renderAt(port, "/operators", 0, undefined, LIVE);
    expect(await screen.findByRole("heading", { name: "Operators unavailable" })).toBeInTheDocument();
    expect(within(screen.getByRole("navigation", { name: "Dashboard" })).queryByRole("link", { name: "Operators" })).toBeNull();
    first.unmount();
    renderAt(new SamplePreviewAdapter(), "/operators", 0, undefined, LIVE);
    expect(await screen.findByRole("heading", { name: "Operators unavailable" })).toBeInTheDocument();
    expect(within(screen.getByRole("navigation", { name: "Dashboard" })).queryByRole("link", { name: "Operators" })).toBeNull();
  });
});

describe("sign-in copy", () => {
  it("allows for more than one operator, with no sign-up and no email recovery", () => {
    render(<SignIn onSignedIn={() => undefined} unreachable={false} />);
    const text = document.body.textContent ?? "";
    expect(text).not.toMatch(/the operator account|single operator|only operator/i);
    expect(text).toMatch(/an operator account|your operator account/);
    expect(text).toMatch(/add more|adds the others/);
  });
});
