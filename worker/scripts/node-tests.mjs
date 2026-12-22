// Node tests (not Vitest: the name keeps them out of its pattern) for the owner-side scripts that touch the file system or need a fake Worker. They run outside the
// Workers test pool, which has no file system: `npm run test:scripts`. Every token here is made up.
import assert from "node:assert/strict";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { addOperator, agentRequest, listOperators, mintKitCredential, removeOperator } from "./operator-client.mjs";
import { requestOperatorReset } from "./reset-operator-lib.mjs";
import { writeSecretFile } from "./secret-file.mjs";
// Registers the recording-export tests in this same `node --test` run.
import "./export-recordings-checks.mjs";

const dir = mkdtempSync(join(tmpdir(), "yy-scripts-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const mode = (path) => statSync(path).mode & 0o777;
const temps = () => readdirSync(dir).filter((name) => name.endsWith(".tmp"));

describe("writeSecretFile", () => {
  it("makes a new file readable by its owner only", () => {
    const path = join(dir, "new.json");
    writeSecretFile(path, "secret\n");
    assert.equal(readFileSync(path, "utf8"), "secret\n");
    assert.equal(mode(path), 0o600);
  });

  it("replaces a file that was readable by others, without ever writing into it", () => {
    const path = join(dir, "old.json");
    writeFileSync(path, "old\n");
    chmodSync(path, 0o644);
    writeSecretFile(path, "secret\n");
    assert.equal(readFileSync(path, "utf8"), "secret\n");
    assert.equal(mode(path), 0o600);
  });

  it("replaces a symlink itself and leaves what it pointed at alone", () => {
    const target = join(dir, "victim.txt");
    const link = join(dir, "link.json");
    writeFileSync(target, "keep\n");
    symlinkSync(target, link);
    writeSecretFile(link, "secret\n");
    assert.equal(lstatSync(link).isSymbolicLink(), false);
    assert.equal(mode(link), 0o600);
    assert.equal(readFileSync(target, "utf8"), "keep\n");
  });

  it("throws for a directory and leaves no temp file behind", () => {
    const target = join(dir, "a-directory");
    mkdirSync(target);
    assert.throws(() => writeSecretFile(target, "secret\n"));
    assert.deepEqual(temps(), []);
  });

  it("throws for a missing directory", () => {
    assert.throws(() => writeSecretFile(join(dir, "missing", "x.json"), "secret\n"), { code: "ENOENT" });
    assert.deepEqual(temps(), []);
  });
});

/** A stand-in Worker: sign-in succeeds, and the mint answers `status` with a made-up token. */
function fakeWorker(status, body = { token: "f".repeat(64), generation: 3 }) {
  return async (url, init) => {
    const reply = (code, json, headers = {}) => new Response(JSON.stringify(json), { status: code, headers });
    if (init.method === "POST" && url.endsWith("/v0/session")) return reply(200, {}, { "set-cookie": "s=1; Path=/" });
    if (init.method === "POST" && url.endsWith("/device-credential")) return reply(status, body);
    return new Response(null, { status: 204 });
  };
}

describe("mintKitCredential", () => {
  const input = { workerUrl: "https://a.example", username: "operator", password: "made-up", kitId: "kit_desk_handset" };

  it("reports the earlier connection closed on 201", async () => {
    const result = await mintKitCredential({ ...input, fetchImpl: fakeWorker(201) });
    assert.equal(result.ok, true);
    assert.equal(result.earlierConnectionEnded, true);
    assert.equal(result.credentialGeneration, 3);
  });

  it("keeps the token on a 503 that carries one, and says the earlier connection was not confirmed closed", async () => {
    const result = await mintKitCredential({ ...input, fetchImpl: fakeWorker(503) });
    assert.equal(result.ok, true);
    assert.equal(result.earlierConnectionEnded, false);
    assert.equal(result.token, "f".repeat(64));
  });

  it("refuses a 503 with no token", async () => {
    const result = await mintKitCredential({ ...input, fetchImpl: fakeWorker(503, {}) });
    assert.deepEqual(result, { ok: false, error: "mint_refused_503" });
  });

  it("reports an unknown kit on 404", async () => {
    const result = await mintKitCredential({ ...input, fetchImpl: fakeWorker(404, {}) });
    assert.deepEqual(result, { ok: false, error: "unknown_kit" });
  });
});

/**
 * A stand-in Worker with operator accounts. Sign-in checks a username and password and sets a made-up cookie that
 * names the operator; the operator routes follow the real Worker's rules (no self-delete, never the last operator,
 * taken names refused). `requests` records every call, so a test can see what was and was not sent.
 */
function fakeOperatorWorker({ operators = [{ username: "first_op", password: "made-up-password-1" }], routes = true } = {}) {
  const accounts = new Map(operators.map((item, index) => [item.username, { ...item, operatorId: `op-${index}`, createdAt: `2026-11-0${index + 1}T00:00:00.000Z` }]));
  const requests = [];
  const reply = (code, json, headers = {}) => new Response(JSON.stringify(json), { status: code, headers });
  const fetchImpl = async (url, init) => {
    const path = new URL(url).pathname;
    const headers = new Headers(init.headers);
    const body = typeof init.body === "string" && init.body.length > 0 ? JSON.parse(init.body) : null;
    requests.push({ method: init.method, path, body, redirect: init.redirect, csrf: headers.get("x-yy-request"), origin: headers.get("origin"), cookie: headers.get("cookie") });
    const caller = [...accounts.values()].find((item) => headers.get("cookie") === `s=${item.username}`) ?? null;
    if (init.method === "POST" && path === "/v0/session") {
      const account = accounts.get(body?.username);
      if (!account || account.password !== body?.password) return reply(401, { error: "unauthorized" });
      return reply(200, { authenticated: true }, { "set-cookie": `s=${account.username}; Path=/; HttpOnly` });
    }
    if (init.method === "DELETE" && path === "/v0/session") return reply(200, { authenticated: false });
    if (!routes) return reply(404, { error: "not_found" });
    const safe = (item) => ({ operatorId: item.operatorId, username: item.username, createdAt: item.createdAt, self: item === caller, passwordHash: "never-read" });
    if (path === "/v0/operators" && init.method === "GET") {
      if (!caller) return reply(401, { error: "unauthorized" });
      return reply(200, { operators: [...accounts.values()].map(safe) });
    }
    if (!caller || headers.get("x-yy-request") !== "1") return reply(401, { error: "unauthorized" });
    if (path === "/v0/operators" && init.method === "POST") {
      if (typeof body?.password !== "string" || body.password.length < 12 || body.password.length > 128) return reply(400, { error: "invalid_message" });
      if (accounts.has(body.username)) return reply(409, { error: "username_taken" });
      const added = { username: body.username, password: body.password, operatorId: `op-${accounts.size}`, createdAt: "2026-11-23T00:00:00.000Z" };
      accounts.set(body.username, added);
      return reply(201, { operator: safe(added) });
    }
    const removing = path.match(/^\/v0\/operators\/([a-z][a-z0-9_]{1,63})\/delete$/);
    if (removing && init.method === "POST") {
      const name = removing[1];
      if (name === caller.username) return reply(409, { error: "cannot_delete_self" });
      if (!accounts.has(name)) return reply(404, { error: "not_found", missing: "operator" });
      if (accounts.size <= 1) return reply(409, { error: "last_operator" });
      accounts.delete(name);
      return reply(200, { username: name, deleted: true });
    }
    return reply(404, { error: "not_found" });
  };
  return { fetchImpl, requests, accounts };
}

describe("operator management client", () => {
  const owner = { workerUrl: "https://a.example", username: "first_op", password: "made-up-password-1" };

  it("lists operators with safe fields only and marks the signed-in one", async () => {
    const worker = fakeOperatorWorker({ operators: [owner, { username: "second_op", password: "made-up-password-2" }] });
    const result = await listOperators({ ...owner, fetchImpl: worker.fetchImpl });
    assert.equal(result.ok, true);
    assert.deepEqual(
      result.operators.map((item) => [item.username, item.self]),
      [["first_op", true], ["second_op", false]],
    );
    assert.equal(JSON.stringify(result).includes("passwordHash"), false);
    assert.equal(JSON.stringify(result).includes("never-read"), false);
    // Signed in, read, signed out, and never followed a redirect.
    assert.deepEqual(worker.requests.map((item) => `${item.method} ${item.path}`), ["POST /v0/session", "GET /v0/operators", "DELETE /v0/session"]);
    assert.ok(worker.requests.every((item) => item.redirect === "manual"));
  });

  it("adds an operator with Origin and CSRF headers, and never returns the new password", async () => {
    const worker = fakeOperatorWorker();
    const result = await addOperator({ ...owner, newUsername: "second_op", newPassword: "made-up-password-2", fetchImpl: worker.fetchImpl });
    assert.equal(result.ok, true);
    assert.equal(result.operator.username, "second_op");
    assert.equal(result.operator.self, false);
    assert.equal(JSON.stringify(result).includes("made-up-password-2"), false);
    const add = worker.requests.find((item) => item.method === "POST" && item.path === "/v0/operators");
    assert.equal(add.csrf, "1");
    assert.equal(add.origin, "https://a.example");
    assert.equal(add.cookie, "s=first_op");
    // The new account signs in on its own.
    const second = await listOperators({ workerUrl: owner.workerUrl, username: "second_op", password: "made-up-password-2", fetchImpl: worker.fetchImpl });
    assert.equal(second.ok, true);
    assert.equal(second.operators.find((item) => item.self).username, "second_op");
  });

  it("refuses a new password outside 12 to 128 characters without sending anything", async () => {
    const worker = fakeOperatorWorker();
    for (const newPassword of ["short6", "x".repeat(11), "x".repeat(129)]) {
      assert.deepEqual(await addOperator({ ...owner, newUsername: "second_op", newPassword, fetchImpl: worker.fetchImpl }), { ok: false, error: "invalid_password" });
    }
    assert.deepEqual(await addOperator({ ...owner, newUsername: "Bad-Name", newPassword: "x".repeat(12), fetchImpl: worker.fetchImpl }), { ok: false, error: "invalid_username" });
    assert.equal(worker.requests.length, 0);
    assert.equal((await addOperator({ ...owner, newUsername: "edge_op", newPassword: "x".repeat(12), fetchImpl: worker.fetchImpl })).ok, true);
    assert.equal((await addOperator({ ...owner, newUsername: "edge_two", newPassword: "x".repeat(128), fetchImpl: worker.fetchImpl })).ok, true);
  });

  it("reports a taken username and leaves the existing account alone", async () => {
    const worker = fakeOperatorWorker();
    const result = await addOperator({ ...owner, newUsername: "first_op", newPassword: "another-password-9", fetchImpl: worker.fetchImpl });
    assert.deepEqual(result, { ok: false, error: "username_taken" });
    assert.equal(worker.accounts.get("first_op").password, "made-up-password-1");
  });

  it("refuses to send a self-delete, and surfaces the Worker's own refusals", async () => {
    const worker = fakeOperatorWorker({ operators: [owner, { username: "second_op", password: "made-up-password-2" }] });
    assert.deepEqual(await removeOperator({ ...owner, targetUsername: "first_op", fetchImpl: worker.fetchImpl }), { ok: false, error: "cannot_delete_self" });
    assert.equal(worker.requests.length, 0);
    assert.deepEqual(await removeOperator({ ...owner, targetUsername: "nobody_here", fetchImpl: worker.fetchImpl }), { ok: false, error: "unknown_operator" });
    assert.deepEqual(await removeOperator({ ...owner, targetUsername: "second_op", fetchImpl: worker.fetchImpl }), { ok: true, username: "second_op" });
    assert.equal(worker.accounts.has("second_op"), false);
    const removal = worker.requests.find((item) => item.path === "/v0/operators/second_op/delete");
    assert.equal(removal.csrf, "1");
    // A Worker that answers cannot_delete_self anyway (say, the same account under another session) is reported as such.
    const sameAccount = fakeOperatorWorker({ operators: [owner, { username: "second_op", password: "made-up-password-2" }] });
    const viaWorker = await removeOperator({
      ...owner,
      targetUsername: "second_op",
      fetchImpl: async (url, init) => (url.endsWith("/delete") ? new Response(JSON.stringify({ error: "cannot_delete_self" }), { status: 409 }) : sameAccount.fetchImpl(url, init)),
    });
    assert.deepEqual(viaWorker, { ok: false, error: "cannot_delete_self" });
  });

  it("surfaces last_operator from the Worker", async () => {
    const worker = fakeOperatorWorker();
    const result = await removeOperator({
      ...owner,
      targetUsername: "second_op",
      fetchImpl: async (url, init) => (url.endsWith("/delete") ? new Response(JSON.stringify({ error: "last_operator" }), { status: 409 }) : worker.fetchImpl(url, init)),
    });
    assert.deepEqual(result, { ok: false, error: "last_operator" });
  });

  it("reports a wrong sign-in, an older Worker, and a redirect", async () => {
    const worker = fakeOperatorWorker();
    assert.deepEqual(await listOperators({ ...owner, password: "wrong-password-0", fetchImpl: worker.fetchImpl }), { ok: false, error: "sign_in_refused" });
    const older = fakeOperatorWorker({ routes: false });
    assert.deepEqual(await listOperators({ ...owner, fetchImpl: older.fetchImpl }), { ok: false, error: "not_supported" });
    assert.deepEqual(
      await addOperator({ ...owner, newUsername: "second_op", newPassword: "made-up-password-2", fetchImpl: older.fetchImpl }),
      { ok: false, error: "not_supported" },
    );
    const redirecting = async () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example/" } });
    assert.deepEqual(await listOperators({ ...owner, fetchImpl: redirecting }), { ok: false, error: "redirect_refused" });
    assert.deepEqual(await listOperators({ ...owner, workerUrl: "http://a.example", fetchImpl: worker.fetchImpl }), { ok: false, error: "https_required" });
  });
});

describe("agentRequest", () => {
  it("signs in, sends one request with the session, signs out, and passes a refusal on", async () => {
    const seen = [];
    const fetchImpl = async (url, init) => {
      const path = new URL(url).pathname;
      seen.push(`${init.method} ${path}`);
      assert.equal(init.redirect, "manual");
      if (path === "/v0/session") return new Response("{}", { status: 200, headers: { "set-cookie": "s=1; HttpOnly" } });
      assert.equal(init.headers.cookie, "s=1");
      return path === "/v0/agents" ? Response.json({ agents: [] }) : Response.json({ error: "not_found" }, { status: 404 });
    };
    const owner = { workerUrl: "https://a.example", username: "op", password: "made-up-password", fetchImpl };
    assert.deepEqual(await agentRequest({ ...owner, path: "" }), { ok: true, body: { agents: [] } });
    assert.deepEqual(await agentRequest({ ...owner, path: "/agt_1/revoke", body: {} }), { ok: false, error: "not_found" });
    assert.deepEqual(seen, ["POST /v0/session", "GET /v0/agents", "DELETE /v0/session", "POST /v0/session", "POST /v0/agents/agt_1/revoke", "DELETE /v0/session"]);
  });
});

describe("requestOperatorReset with a username", () => {
  const base = { token: "t".repeat(40), url: "https://a.example/v0/setup/operator-reset", origin: "https://a.example" };

  it("sends no body without a username, and a JSON username when given", async () => {
    const seen = [];
    const fetchImpl = async (url, init) => {
      seen.push(init);
      return new Response(JSON.stringify({ username: "second_op", password: "made-up-new-password" }), { status: 200 });
    };
    assert.equal((await requestOperatorReset({ ...base, fetchImpl })).ok, true);
    assert.equal(seen[0].body, undefined);
    const named = await requestOperatorReset({ ...base, username: "second_op", fetchImpl });
    assert.deepEqual(named, { ok: true, password: "made-up-new-password", username: "second_op" });
    assert.deepEqual(JSON.parse(seen[1].body), { username: "second_op" });
    assert.equal(seen[1].headers["content-type"], "application/json");
    assert.equal(seen[1].redirect, "manual");
  });

  it("refuses a reset of a different account than the one named, as from a Worker that ignores the body", async () => {
    const sent = [];
    const ignoring = async (url, init) => {
      sent.push(init);
      return new Response(JSON.stringify({ username: "owner_op", password: "made-up-owner-password" }), { status: 200 });
    };
    const result = await requestOperatorReset({ ...base, username: "second_op", fetchImpl: ignoring });
    assert.deepEqual(result, { ok: false, error: "reset_wrong_account" });
    assert.equal(JSON.stringify(result).includes("made-up-owner-password"), false);
    assert.equal(sent.length, 1);
    const silent = async () => new Response(JSON.stringify({ password: "made-up-owner-password" }), { status: 200 });
    assert.deepEqual(await requestOperatorReset({ ...base, username: "second_op", fetchImpl: silent }), { ok: false, error: "reset_wrong_account" });
  });

  it("says a username is required when the Worker has several operators", async () => {
    const fetchImpl = async () => new Response(JSON.stringify({ error: "username_required" }), { status: 400 });
    assert.deepEqual(await requestOperatorReset({ ...base, fetchImpl }), { ok: false, error: "username_required" });
  });

  it("reports an unknown operator, and refuses a malformed username without sending", async () => {
    const fetchImpl = async () => new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
    assert.deepEqual(await requestOperatorReset({ ...base, username: "nobody_here", fetchImpl }), { ok: false, error: "unknown_operator" });
    let sent = 0;
    const counting = async () => {
      sent += 1;
      return new Response("{}", { status: 200 });
    };
    assert.deepEqual(await requestOperatorReset({ ...base, username: "Not Valid", fetchImpl: counting }), { ok: false, error: "invalid_username" });
    assert.equal(sent, 0);
  });
});
