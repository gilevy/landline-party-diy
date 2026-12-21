import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import migration1 from "../backend/migrations/0001_proposed_config.sql?raw";
import migration2 from "../backend/migrations/0002_agent_path.sql?raw";
import migration3 from "../backend/migrations/0003_review_fixes.sql?raw";
import migration4 from "../backend/migrations/0004_operator_binding.sql?raw";
import migration5 from "../backend/migrations/0005_operational_retention.sql?raw";
import migration6 from "../backend/migrations/0006_flow_publication.sql?raw";
import migration7 from "../backend/migrations/0007_r7_login_and_flow_storage.sql?raw";
import migration8 from "../backend/migrations/0008_group_settings.sql?raw";
import migration9 from "../backend/migrations/0009_capture_switch.sql?raw";
import migration10 from "../backend/migrations/0010_ai_opt_in_needs_provider_terms.sql?raw";
import apiSource from "../backend/src/http/api.ts?raw";
import worker from "../backend/src/index";
import { hashPassword } from "../backend/src/http/passwords";
import { AUTH_BOUNDARY, CSRF_HEADER, OPERATOR_ACCOUNTS, TRUSTED_DEVICE_COOKIE, sha256Hex } from "../shared/contracts/auth";

/*
 * More than one operator account (multi-operator admin). The first operator still comes only from the one-shot
 * bootstrap; every later one is added by a signed-in operator. Each operator has its own sessions and trusted devices,
 * a removal or reset touches only its own, nobody can remove themselves, and the Worker never ends up with none.
 * Every password and token here is made up.
 */

const ORIGIN = "https://operators.invalid";
/** Synthetic placeholder from vitest.config.ts. At least 32 bytes. */
const BOOTSTRAP = "local-test-bootstrap-token-0123456789abcdef";
const ADA = "ada_operator";
const PASSWORD = "synthetic-operator-pass";
const BOB = "bob_operator";
const BOB_PASSWORD = "synthetic-bob-password";
const CAROL = "carol_operator";
const CAROL_PASSWORD = "synthetic-carol-password";

let adaHash = "";
let adaSalt = "";
let ipCounter = 0;

/** A fresh documentation address per request, so per-address throttles never couple two tests. */
function nextIp(): string {
  ipCounter += 1;
  return `198.18.${Math.floor(ipCounter / 250) % 250}.${(ipCounter % 250) + 1}`;
}

async function applySql(sql: string): Promise<void> {
  const text = sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");
  for (const statement of text.split(";")) {
    const trimmed = statement.trim();
    if (!trimmed) continue;
    await env.CONFIG_DB.prepare(trimmed).run();
  }
}

async function workerFetch(path: string, init?: RequestInit): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request(`https://operators.invalid${path}`, init), env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

interface Send {
  cookie?: string;
  origin?: string | null;
  csrf?: string | null;
  ip?: string;
  headers?: Record<string, string>;
}

function post(path: string, body: unknown, send: Send = {}): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json", "cf-connecting-ip": send.ip ?? nextIp(), ...send.headers };
  if (send.origin !== null) headers.origin = send.origin ?? ORIGIN;
  if (send.csrf !== null) headers[CSRF_HEADER] = send.csrf ?? "1";
  if (send.cookie) headers.cookie = send.cookie;
  return workerFetch(path, { method: "POST", headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

function get(path: string, cookie?: string): Promise<Response> {
  return workerFetch(path, { headers: cookie ? { cookie } : {} });
}

function setup(username: string, password: string): Promise<Response> {
  return post("/v0/setup/operator", { username, password }, { headers: { "x-yy-bootstrap": BOOTSTRAP } });
}

/** `POST /v0/setup/operator-reset`. `body` undefined sends no body at all, as the reset command does with no username. */
function reset(body?: unknown, ip = nextIp()): Promise<Response> {
  return post("/v0/setup/operator-reset", body, { ip, headers: { "x-yy-bootstrap": BOOTSTRAP } });
}

interface SignedIn {
  status: number;
  /** The session cookie as a Cookie header value. */
  cookie: string;
  /** The trusted-device cookie as a Cookie header value. */
  trusted: string;
}

async function login(username: string, password: string, extraCookie?: string): Promise<SignedIn> {
  const response = await post("/v0/session", { username, password }, extraCookie ? { cookie: extraCookie } : {});
  const cookies = response.headers.getSetCookie().map((item) => item.split(";")[0] ?? "");
  return {
    status: response.status,
    cookie: cookies.find((item) => item.startsWith("__Host-yy_session=")) ?? "",
    trusted: cookies.find((item) => item.startsWith(`${TRUSTED_DEVICE_COOKIE.name}=`)) ?? "",
  };
}

function addOperator(cookie: string, username: string, password: string, send: Send = {}): Promise<Response> {
  return post("/v0/operators", { username, password }, { cookie, ...send });
}

function removeOperator(cookie: string, username: string, send: Send = {}): Promise<Response> {
  return post(`/v0/operators/${username}/delete`, {}, { cookie, ...send });
}

async function operatorRow(username: string) {
  return env.CONFIG_DB.prepare("SELECT operator_id, username, password_hash, password_salt, created_at FROM operator WHERE username = ?")
    .bind(username)
    .first<{ operator_id: string; username: string; password_hash: string; password_salt: string; created_at: string }>();
}

async function operatorCount(): Promise<number> {
  const row = await env.CONFIG_DB.prepare("SELECT COUNT(*) AS count FROM operator").first<{ count: number }>();
  return row?.count ?? 0;
}

async function liveSessions(operatorId: string): Promise<number> {
  const row = await env.CONFIG_DB.prepare("SELECT COUNT(*) AS count FROM operator_session WHERE operator_id = ? AND revoked_at IS NULL")
    .bind(operatorId)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

async function trustedDevices(operatorId: string): Promise<number> {
  const row = await env.CONFIG_DB.prepare("SELECT COUNT(*) AS count FROM operator_trusted_device WHERE operator_id = ?")
    .bind(operatorId)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

/** True while `cookie` still authorizes an operator read. */
async function authorizes(cookie: string): Promise<boolean> {
  const status = (await get("/v0/dashboard", cookie)).status;
  expect([200, 401]).toContain(status);
  return status === 200;
}

/** Makes sure the bootstrap operator exists with its usual password, whatever ran before. */
async function ensureAda(): Promise<void> {
  if (!(await operatorRow(ADA))) {
    if ((await operatorCount()) === 0) expect((await setup(ADA, PASSWORD)).status).toBe(201);
    else {
      await env.CONFIG_DB.prepare("INSERT INTO operator (operator_id, username, password_hash, password_salt, created_at) VALUES (?, ?, ?, ?, ?)")
        .bind(crypto.randomUUID(), ADA, adaHash, adaSalt, "2026-01-01T00:00:00.000Z")
        .run();
    }
  }
  await env.CONFIG_DB.prepare("UPDATE operator SET password_hash = ?, password_salt = ? WHERE username = ?").bind(adaHash, adaSalt, ADA).run();
}

beforeAll(async () => {
  for (const sql of [migration1, migration2, migration3, migration4, migration5, migration6, migration7, migration8, migration9, migration10]) {
    await applySql(sql);
  }
  const salt = crypto.getRandomValues(new Uint8Array(16));
  adaHash = await hashPassword(PASSWORD, salt);
  adaSalt = [...salt].map((byte) => byte.toString(16).padStart(2, "0")).join("");
});

describe("first operator bootstrap (unchanged)", () => {
  it("creates the first operator only while the table is empty, then fails closed", async () => {
    expect(await operatorCount()).toBe(0);
    // A reset with no operator at all is still not_found.
    const nobody = await reset();
    expect(nobody.status).toBe(404);
    expect(await nobody.json()).toMatchObject({ error: "not_found" });
    // Setup still enforces 12 to 128 characters.
    for (const password of ["short6", "x".repeat(11), "x".repeat(129)]) {
      const refused = await setup(ADA, password);
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ error: "invalid_message" });
    }
    expect((await setup("Bad-Name", PASSWORD)).status).toBe(400);
    expect(await operatorCount()).toBe(0);
    expect((await setup(ADA, PASSWORD)).status).toBe(201);
    // Once any operator exists the bootstrap refuses, for the same name or a new one, with the same 401 as before.
    const again = await setup(ADA, PASSWORD);
    expect(again.status).toBe(401);
    expect(await again.json()).toMatchObject({ error: "unauthorized" });
    expect((await setup(BOB, BOB_PASSWORD)).status).toBe(401);
    expect(await operatorCount()).toBe(1);
    expect(AUTH_BOUNDARY.openRegistration).toBe(false);
    expect((await login(ADA, PASSWORD)).status).toBe(200);
  });
});

describe("operator accounts", () => {
  let ada: SignedIn;

  beforeEach(async () => {
    await ensureAda();
    ada = await login(ADA, PASSWORD);
    expect(ada.status).toBe(200);
  });

  afterEach(async () => {
    const extra = await env.CONFIG_DB.prepare("SELECT operator_id FROM operator WHERE username != ?").bind(ADA).all<{ operator_id: string }>();
    for (const row of extra.results) {
      await env.CONFIG_DB.prepare("DELETE FROM operator_trusted_device WHERE operator_id = ?").bind(row.operator_id).run();
      await env.CONFIG_DB.prepare("DELETE FROM operator_session WHERE operator_id = ?").bind(row.operator_id).run();
    }
    await env.CONFIG_DB.prepare("DELETE FROM operator WHERE username != ?").bind(ADA).run();
    await env.CONFIG_DB.prepare("DELETE FROM login_throttle").run();
  });

  it("lets a signed-in operator add another, and each signs in on its own", async () => {
    const added = await addOperator(ada.cookie, BOB, BOB_PASSWORD);
    expect(added.status).toBe(201);
    const body = (await added.json()) as { operator: Record<string, unknown> };
    expect(Object.keys(body.operator).sort()).toEqual(["createdAt", "operatorId", "self", "username"]);
    expect(body.operator).toMatchObject({ username: BOB, self: false });
    const stored = await operatorRow(BOB);
    expect(stored?.operator_id).toBe(body.operator.operatorId);
    expect(stored?.password_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(stored?.password_salt).toMatch(/^[0-9a-f]{32}$/);
    const text = JSON.stringify(body);
    expect(text).not.toContain(BOB_PASSWORD);
    expect(text).not.toContain(stored?.password_hash ?? "missing");
    expect(text).not.toContain(stored?.password_salt ?? "missing");

    const bob = await login(BOB, BOB_PASSWORD);
    expect(bob.status).toBe(200);
    expect(bob.cookie).not.toBe(ada.cookie);
    expect(await authorizes(ada.cookie)).toBe(true);
    expect(await authorizes(bob.cookie)).toBe(true);
    // Each operator's session and trusted device are bound to it.
    const adaRow = await operatorRow(ADA);
    const bobSession = await env.CONFIG_DB.prepare("SELECT operator_id FROM operator_session WHERE session_hash = ?")
      .bind(await sha256Hex(bob.cookie.split("=")[1] ?? ""))
      .first<{ operator_id: string }>();
    expect(bobSession?.operator_id).toBe(stored?.operator_id);
    expect(await trustedDevices(stored?.operator_id ?? "")).toBe(1);
    expect(await trustedDevices(adaRow?.operator_id ?? "")).toBeGreaterThanOrEqual(1);
    // The other operator's password does not open this account.
    expect((await login(BOB, PASSWORD)).status).toBe(401);
    expect((await login(ADA, BOB_PASSWORD)).status).toBe(401);
    // The audit record names the event only.
    const events = await env.CONFIG_DB.prepare("SELECT event_name FROM operational_record").all<{ event_name: string }>();
    expect(events.results.some((row) => row.event_name === "operator_added")).toBe(true);
    expect(JSON.stringify(events.results)).not.toContain(BOB_PASSWORD);
  });

  it("lists operators with safe fields only, in a stable order, marking self", async () => {
    expect((await addOperator(ada.cookie, BOB, BOB_PASSWORD)).status).toBe(201);
    // Two accounts made in the same instant sort by username.
    for (const name of ["zed_operator", "amy_operator"]) {
      await env.CONFIG_DB.prepare("INSERT INTO operator (operator_id, username, password_hash, password_salt, created_at) VALUES (?, ?, ?, ?, ?)")
        .bind(crypto.randomUUID(), name, "ab".repeat(32), "cd".repeat(16), "2099-01-01T00:00:00.000Z")
        .run();
    }
    const listed = await get("/v0/operators", ada.cookie);
    expect(listed.status).toBe(200);
    const body = (await listed.json()) as { contractVersion: string; operators: Record<string, unknown>[] };
    expect(body.contractVersion).toBeTruthy();
    expect(body.operators.map((item) => item.username)).toEqual([ADA, BOB, "amy_operator", "zed_operator"]);
    expect(body.operators.map((item) => item.self)).toEqual([true, false, false, false]);
    for (const item of body.operators) expect(Object.keys(item).sort()).toEqual(["createdAt", "operatorId", "self", "username"]);
    const text = JSON.stringify(body);
    expect(text).not.toMatch(/hash|salt|password"|token/i);
    expect(text).not.toContain("ab".repeat(32));
    expect(text).not.toContain(adaHash);
    expect(text).not.toContain(adaSalt);

    const bob = await login(BOB, BOB_PASSWORD);
    const asBob = (await (await get("/v0/operators", bob.cookie)).json()) as { operators: { username: string; self: boolean }[] };
    expect(asBob.operators.filter((item) => item.self).map((item) => item.username)).toEqual([BOB]);

    // A session is required; a revoked or expired one is refused the same way.
    const anonymous = await get("/v0/operators");
    expect(anonymous.status).toBe(401);
    expect(await anonymous.json()).toMatchObject({ error: "unauthorized" });
    await workerFetch("/v0/session", { method: "DELETE", headers: { origin: ORIGIN, [CSRF_HEADER]: "1", cookie: bob.cookie } });
    expect((await get("/v0/operators", bob.cookie)).status).toBe(401);
    expect((await get("/v0/operators", "__Host-yy_session=" + "0".repeat(64))).status).toBe(401);
    // The dashboard read says this Worker has the operator routes.
    expect(((await (await get("/v0/dashboard", ada.cookie)).json()) as { operatorAdmin?: boolean }).operatorAdmin).toBe(true);
  });

  it("refuses a taken username with 409 and leaves the existing account as it was", async () => {
    const before = await operatorRow(ADA);
    const taken = await addOperator(ada.cookie, ADA, "a-different-password");
    expect(taken.status).toBe(409);
    expect(await taken.json()).toMatchObject({ error: "username_taken" });
    expect(await operatorRow(ADA)).toEqual(before);
    expect((await login(ADA, PASSWORD)).status).toBe(200);
    expect((await login(ADA, "a-different-password")).status).toBe(401);

    expect((await addOperator(ada.cookie, BOB, BOB_PASSWORD)).status).toBe(201);
    const bobBefore = await operatorRow(BOB);
    expect((await addOperator(ada.cookie, BOB, "yet-another-password")).status).toBe(409);
    expect(await operatorRow(BOB)).toEqual(bobBefore);

    // Two adds of one name at once: the unique index settles it, one 201 and one 409, one row.
    const raced = await Promise.all([addOperator(ada.cookie, CAROL, CAROL_PASSWORD), addOperator(ada.cookie, CAROL, "carol-other-password")]);
    expect(raced.map((response) => response.status).sort()).toEqual([201, 409]);
    const carols = await env.CONFIG_DB.prepare("SELECT COUNT(*) AS count FROM operator WHERE username = ?").bind(CAROL).first<{ count: number }>();
    expect(carols?.count).toBe(1);
    expect(apiSource).toMatch(/UNIQUE constraint failed: operator\\\.username/);
  });

  it("applies the setup rules to a new operator: username pattern and 12 to 128 characters", async () => {
    const count = await operatorCount();
    for (const password of ["short6", "x".repeat(OPERATOR_ACCOUNTS.passwordMinLength - 1), "x".repeat(OPERATOR_ACCOUNTS.passwordMaxLength + 1)]) {
      const refused = await addOperator(ada.cookie, BOB, password);
      expect(refused.status).toBe(400);
      expect(await refused.json()).toMatchObject({ error: "invalid_message" });
    }
    for (const username of ["Bob", "b", "1bob", "bob-operator", "x".repeat(65)]) {
      expect((await addOperator(ada.cookie, username, BOB_PASSWORD)).status).toBe(400);
    }
    expect((await post("/v0/operators", { username: BOB }, { cookie: ada.cookie })).status).toBe(400);
    expect((await post("/v0/operators", { username: BOB, password: 123456789012 }, { cookie: ada.cookie })).status).toBe(400);
    expect((await post("/v0/operators", [BOB, BOB_PASSWORD], { cookie: ada.cookie })).status).toBe(400);
    expect(await operatorCount()).toBe(count);
    // The edges are allowed, with no character-class rules.
    expect((await addOperator(ada.cookie, "edge_low", "x".repeat(12))).status).toBe(201);
    expect((await addOperator(ada.cookie, "edge_high", "y".repeat(128))).status).toBe(201);
    expect((await login("edge_low", "x".repeat(12))).status).toBe(200);
  });

  it("still signs in an operator whose stored password predates the length rule", async () => {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const hash = await hashPassword("short8pw", salt);
    await env.CONFIG_DB.prepare("INSERT INTO operator (operator_id, username, password_hash, password_salt, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind(crypto.randomUUID(), "legacy_op", hash, [...salt].map((byte) => byte.toString(16).padStart(2, "0")).join(""), new Date().toISOString())
      .run();
    expect((await login("legacy_op", "short8pw")).status).toBe(200);
  });

  it("refuses the new mutating routes without a session or without Origin and CSRF", async () => {
    expect((await addOperator(ada.cookie, BOB, BOB_PASSWORD)).status).toBe(201);
    const count = await operatorCount();
    const variants: [string, Send][] = [
      ["no session", { cookie: "" }],
      ["unknown session", { cookie: "__Host-yy_session=" + "f".repeat(64) }],
      ["no origin", { cookie: ada.cookie, origin: null }],
      ["wrong origin", { cookie: ada.cookie, origin: "https://elsewhere.invalid" }],
      ["no csrf", { cookie: ada.cookie, csrf: null }],
      ["wrong csrf", { cookie: ada.cookie, csrf: "0" }],
    ];
    for (const [label, send] of variants) {
      const add = await post("/v0/operators", { username: CAROL, password: CAROL_PASSWORD }, send);
      expect(add.status, `add: ${label}`).toBe(401);
      expect(await add.json()).toMatchObject({ error: "unauthorized" });
      const removal = await post(`/v0/operators/${BOB}/delete`, {}, send);
      expect(removal.status, `delete: ${label}`).toBe(401);
      expect(await removal.json()).toMatchObject({ error: "unauthorized" });
    }
    // The reset also still needs Origin and CSRF.
    expect((await post("/v0/setup/operator-reset", { username: BOB }, { csrf: null, headers: { "x-yy-bootstrap": BOOTSTRAP } })).status).toBe(401);
    expect((await post("/v0/setup/operator-reset", { username: BOB }, { origin: "https://elsewhere.invalid", headers: { "x-yy-bootstrap": BOOTSTRAP } })).status).toBe(401);
    expect(await operatorCount()).toBe(count);
    expect(await operatorRow(CAROL)).toBeNull();
    // Only GET and POST exist on the list path.
    expect((await workerFetch("/v0/operators", { method: "DELETE", headers: { origin: ORIGIN, [CSRF_HEADER]: "1", cookie: ada.cookie } })).status).toBe(404);
  });

  it("throttles adds per operator and caps the number of operators", async () => {
    const statuses: number[] = [];
    for (let index = 0; index < 9; index += 1) {
      statuses.push((await addOperator(ada.cookie, `burst_${index}x`, `burst-password-${index}x`)).status);
    }
    expect(statuses.slice(0, 8)).toEqual([201, 201, 201, 201, 201, 201, 201, 201]);
    expect(statuses[8]).toBe(429);
    // Recorded as its own event, not as login throttling.
    expect(await env.CONFIG_DB.prepare("SELECT 1 FROM operational_record WHERE event_name = 'operator_add_throttled'").first()).not.toBeNull();
    await env.CONFIG_DB.prepare("DELETE FROM login_throttle").run();
    // Fill to the cap directly, then the next add is refused and nothing is inserted.
    while ((await operatorCount()) < OPERATOR_ACCOUNTS.maxOperators) {
      await env.CONFIG_DB.prepare("INSERT INTO operator (operator_id, username, password_hash, password_salt, created_at) VALUES (?, ?, ?, ?, ?)")
        .bind(crypto.randomUUID(), `fill_${randomSuffix()}`, "ab".repeat(32), "cd".repeat(16), new Date().toISOString())
        .run();
    }
    const capped = await addOperator(ada.cookie, CAROL, CAROL_PASSWORD);
    expect(capped.status).toBe(409);
    expect(await capped.json()).toMatchObject({ error: "operator_limit" });
    expect(await operatorCount()).toBe(OPERATOR_ACCOUNTS.maxOperators);
  });

  it("resets only the named operator: its sessions, devices, and backoff end, and the other stays signed in", async () => {
    expect((await addOperator(ada.cookie, BOB, BOB_PASSWORD)).status).toBe(201);
    const bob = await login(BOB, BOB_PASSWORD);
    expect(bob.status).toBe(200);
    const adaId = (await operatorRow(ADA))?.operator_id ?? "";
    const bobId = (await operatorRow(BOB))?.operator_id ?? "";
    const adaDevices = await trustedDevices(adaId);
    expect(await trustedDevices(bobId)).toBe(1);
    // Backoff counters for Bob and for an unrelated name, Bob's and Ada's pair counters from the reset address, and
    // per-address counters for the reset address and for another address.
    const resetIp = nextIp();
    const otherIp = nextIp();
    const bobName = `name:${await sha256Hex(`name\n${BOB}`)}`;
    const otherName = `name:${await sha256Hex("name\nsomebody_else")}`;
    const bobPair = `pair:${await sha256Hex(`pair\n${BOB}\n${resetIp}`)}`;
    const adaPair = `pair:${await sha256Hex(`pair\n${ADA}\n${resetIp}`)}`;
    const resetAddress = `ip:${await sha256Hex(`ip\n${resetIp}`)}`;
    const otherAddress = `ip:${await sha256Hex(`ip\n${otherIp}`)}`;
    for (const subject of [bobName, otherName, bobPair, adaPair, resetAddress, otherAddress]) {
      await env.CONFIG_DB.prepare("INSERT INTO login_throttle (subject, window_start, attempts, blocked_until) VALUES (?, ?, 12, ?)")
        .bind(subject, Date.now(), Date.now() + 60_000)
        .run();
    }

    const lines: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    let password = "";
    try {
      const response = await reset({ username: BOB }, resetIp);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { username: string; password: string };
      expect(body.username).toBe(BOB);
      password = body.password;
      expect(password.length).toBeGreaterThanOrEqual(12);
    } finally {
      console.log = original;
    }
    expect(lines.join("\n")).not.toContain(password);

    // Bob is signed out everywhere and loses his trusted devices; Ada is untouched.
    expect(await authorizes(bob.cookie)).toBe(false);
    expect(await liveSessions(bobId)).toBe(0);
    expect(await trustedDevices(bobId)).toBe(0);
    expect(await authorizes(ada.cookie)).toBe(true);
    expect(await liveSessions(adaId)).toBeGreaterThanOrEqual(1);
    expect(await trustedDevices(adaId)).toBe(adaDevices);
    // Only Bob's backoff and the reset address's own counter were cleared.
    const throttled = async (subject: string) => env.CONFIG_DB.prepare("SELECT 1 FROM login_throttle WHERE subject = ?").bind(subject).first();
    expect(await throttled(bobName)).toBeNull();
    expect(await throttled(bobPair)).toBeNull();
    expect(await throttled(resetAddress)).toBeNull();
    expect(await throttled(otherName)).not.toBeNull();
    expect(await throttled(adaPair)).not.toBeNull();
    expect(await throttled(otherAddress)).not.toBeNull();
    await env.CONFIG_DB.prepare("DELETE FROM login_throttle WHERE subject IN (?, ?, ?)").bind(otherName, adaPair, otherAddress).run();
    // Bob's new password works and his old one does not; Ada's password did not change.
    expect((await login(BOB, BOB_PASSWORD)).status).toBe(401);
    const bobAgain = await login(BOB, password);
    expect(bobAgain.status).toBe(200);
    expect((await login(ADA, PASSWORD)).status).toBe(200);

    // The other way round: resetting Ada leaves Bob's new session alone.
    const adaReset = await reset({ username: ADA });
    expect(adaReset.status).toBe(200);
    expect(await authorizes(ada.cookie)).toBe(false);
    expect(await authorizes(bobAgain.cookie)).toBe(true);
    expect(await trustedDevices(bobId)).toBe(1);

    // An unknown or malformed username names nobody.
    const unknown = await reset({ username: "nobody_here" });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ error: "not_found" });
    expect((await reset({ username: "Not Valid" })).status).toBe(400);
    expect((await reset({ username: 7 })).status).toBe(400);
    expect((await reset(["bob"])).status).toBe(400);
  });

  it("refuses an unnamed reset when there are several operators, and keeps the one-operator form working", async () => {
    expect((await addOperator(ada.cookie, BOB, BOB_PASSWORD)).status).toBe(201);
    const bob = await login(BOB, BOB_PASSWORD);
    const before = [await operatorRow(ADA), await operatorRow(BOB)];
    for (const body of [undefined, {}]) {
      const refused = await reset(body);
      expect(refused.status).toBe(400);
      const text = await refused.text();
      expect(JSON.parse(text)).toMatchObject({ error: "username_required" });
      expect(text).not.toContain("password");
    }
    // Nothing changed and nobody was signed out.
    expect([await operatorRow(ADA), await operatorRow(BOB)]).toEqual(before);
    expect(await authorizes(ada.cookie)).toBe(true);
    expect(await authorizes(bob.cookie)).toBe(true);

    expect((await removeOperator(ada.cookie, BOB)).status).toBe(200);
    const single = await reset();
    expect(single.status).toBe(200);
    const body = (await single.json()) as { username: string; password: string };
    expect(body.username).toBe(ADA);
    expect((await login(ADA, body.password)).status).toBe(200);
    expect(await authorizes(ada.cookie)).toBe(false);
  });

  it("refuses removing yourself; you stay an operator and stay signed in", async () => {
    // Alone: the only operator is also the caller.
    const alone = await removeOperator(ada.cookie, ADA);
    expect(alone.status).toBe(409);
    expect(await alone.json()).toMatchObject({ error: "cannot_delete_self" });
    expect(await operatorCount()).toBe(1);
    expect(await authorizes(ada.cookie)).toBe(true);
    // With company.
    expect((await addOperator(ada.cookie, BOB, BOB_PASSWORD)).status).toBe(201);
    const self = await removeOperator(ada.cookie, ADA);
    expect(self.status).toBe(409);
    expect(await self.json()).toMatchObject({ error: "cannot_delete_self" });
    expect(await operatorRow(ADA)).not.toBeNull();
    expect(await authorizes(ada.cookie)).toBe(true);
  });

  it("never removes the last operator, even when removals race", async () => {
    // The guard is in the DELETE itself, beside the caller and self checks.
    const statement = apiSource.match(/const OPERATOR_DELETE_SQL = `([^`]*)`/)?.[1] ?? "";
    expect(statement).toMatch(/^DELETE FROM operator/);
    expect(statement).toContain("(SELECT COUNT(*) FROM operator) > 1");
    expect(statement).toContain("operator_id != ?2");
    expect(statement).toContain("EXISTS (SELECT 1 FROM operator WHERE operator_id = ?2)");
    // The statement alone refuses to empty a one-row table, whatever ids it is given.
    const onlyId = (await operatorRow(ADA))?.operator_id ?? "";
    const direct = await env.CONFIG_DB.prepare(statement).bind(onlyId, crypto.randomUUID()).run();
    expect(direct.meta.changes).toBe(0);
    // And the count guard on its own, with the caller clauses taken out, still keeps the last row.
    const countOnly = statement.replace(/\n\s*AND operator_id != \?2/, "").replace(/\n\s*AND EXISTS \(SELECT 1 FROM operator WHERE operator_id = \?2\)/, "");
    expect(countOnly).not.toContain("?2");
    expect((await env.CONFIG_DB.prepare(countOnly).bind(onlyId).run()).meta.changes).toBe(0);
    expect(await operatorCount()).toBe(1);

    // Two operators removing each other at the same moment: exactly one removal lands.
    expect((await addOperator(ada.cookie, BOB, BOB_PASSWORD)).status).toBe(201);
    const bob = await login(BOB, BOB_PASSWORD);
    const crossed = await Promise.all([removeOperator(ada.cookie, BOB), removeOperator(bob.cookie, ADA)]);
    const statuses = crossed.map((response) => response.status);
    expect(statuses.filter((status) => status === 200)).toHaveLength(1);
    expect(statuses.filter((status) => status !== 200).every((status) => status === 401 || status === 409)).toBe(true);
    expect(await operatorCount()).toBe(1);

    // Three in a ring, all at once: at least one is always left.
    const survivor = (await env.CONFIG_DB.prepare("SELECT username FROM operator").first<{ username: string }>())?.username ?? "";
    const survivorPassword = survivor === ADA ? PASSWORD : BOB_PASSWORD;
    const first = await login(survivor, survivorPassword);
    const others = ["ring_one", "ring_two"];
    for (const name of others) expect((await addOperator(first.cookie, name, `${name}-password`)).status).toBe(201);
    const ringOne = await login("ring_one", "ring_one-password");
    const ringTwo = await login("ring_two", "ring_two-password");
    const ring = await Promise.all([
      removeOperator(first.cookie, "ring_one"),
      removeOperator(ringOne.cookie, "ring_two"),
      removeOperator(ringTwo.cookie, survivor),
    ]);
    // Every outcome is a defined refusal or success, never a 500.
    for (const response of ring) expect([200, 401, 404, 409]).toContain(response.status);
    expect(await operatorCount()).toBeGreaterThanOrEqual(1);
    await ensureAda();
  });

  it("removes a different operator and ends its sessions and trusted devices at once", async () => {
    expect((await addOperator(ada.cookie, BOB, BOB_PASSWORD)).status).toBe(201);
    const bob = await login(BOB, BOB_PASSWORD);
    const bobId = (await operatorRow(BOB))?.operator_id ?? "";
    const adaId = (await operatorRow(ADA))?.operator_id ?? "";
    const adaDevices = await trustedDevices(adaId);
    expect(await authorizes(bob.cookie)).toBe(true);

    const removed = await removeOperator(ada.cookie, BOB);
    expect(removed.status).toBe(200);
    const body = await removed.json();
    expect(body).toMatchObject({ username: BOB, deleted: true });
    expect(JSON.stringify(body)).not.toMatch(/password|hash|salt|token/i);

    expect(await operatorRow(BOB)).toBeNull();
    expect(await liveSessions(bobId)).toBe(0);
    expect(await trustedDevices(bobId)).toBe(0);
    // The leftover cookie authorizes nothing: no read, no add, no removal.
    expect(await authorizes(bob.cookie)).toBe(false);
    expect((await get("/v0/operators", bob.cookie)).status).toBe(401);
    expect((await addOperator(bob.cookie, CAROL, CAROL_PASSWORD)).status).toBe(401);
    expect((await removeOperator(bob.cookie, ADA)).status).toBe(401);
    expect((await login(BOB, BOB_PASSWORD)).status).toBe(401);
    // Ada is untouched.
    expect(await authorizes(ada.cookie)).toBe(true);
    expect(await trustedDevices(adaId)).toBe(adaDevices);

    // Removing again is not_found; the name can be added again as a new account the old cookie does not reach.
    const again = await removeOperator(ada.cookie, BOB);
    expect(again.status).toBe(404);
    expect(await again.json()).toMatchObject({ error: "not_found", missing: "operator" });
    expect((await addOperator(ada.cookie, BOB, "bob-new-password")).status).toBe(201);
    expect(await authorizes(bob.cookie)).toBe(false);
    const events = await env.CONFIG_DB.prepare("SELECT event_name FROM operational_record WHERE event_name = 'operator_removed'").first();
    expect(events).not.toBeNull();
  });
});

function randomSuffix(): string {
  return [...crypto.getRandomValues(new Uint8Array(6))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
