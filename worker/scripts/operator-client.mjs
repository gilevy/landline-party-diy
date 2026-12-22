// Owner-side HTTP client for the operator routes of the owner's own Worker. Used by setup-operator.mjs,
// kit-credential.mjs, manage-operators.mjs, and the local dev scripts. A secret is sent only to the URL the owner named: the URL must be
// https: (plain http: only for loopback), and a redirect is never followed.
import { resetTargetAllowed } from "./reset-operator-lib.mjs";

/** Printed by the credential scripts when a mint reports `earlierConnectionEnded: false`. */
export const EARLIER_CONNECTION_WARNING =
  "warning: the credential was replaced, but the Worker could not confirm that the kit's earlier connection was closed. A call in progress may run on until it ends. The old credential can no longer connect.";

/** `https://host` (or loopback http) with no path, query, credentials, or fragment. Returns the origin, or an error. */
export function workerOrigin(rawUrl) {
  const target = resetTargetAllowed(rawUrl);
  if (!target.ok) return target;
  if (target.url.pathname !== "/" && target.url.pathname !== "") return { ok: false, error: "invalid_url" };
  return { ok: true, origin: target.url.origin };
}

async function send(fetchImpl, url, init) {
  let response;
  try {
    response = await fetchImpl(url, { ...init, redirect: "manual" });
  } catch {
    return { ok: false, error: "request_failed" };
  }
  if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
    return { ok: false, error: "redirect_refused" };
  }
  return { ok: true, response };
}

/**
 * Creates the first operator with the bootstrap secret. It works only while the Worker has no operator; after that
 * the Worker refuses (401) and further operators are added by a signed-in operator (`addOperator`). `origin` is the
 * Worker's OPERATOR_ORIGIN (the Worker's own origin when it serves the dashboard). The password is chosen by the
 * caller and is never logged by the Worker.
 */
export async function createOperator({ workerUrl, origin, token, username, password, fetchImpl = fetch }) {
  const target = workerOrigin(workerUrl);
  if (!target.ok) return target;
  const sent = await send(fetchImpl, `${target.origin}/v0/setup/operator`, {
    method: "POST",
    headers: { origin: origin ?? target.origin, "X-YY-Request": "1", "x-yy-bootstrap": token, "content-type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  if (!sent.ok) return sent;
  if (sent.response.status === 201) return { ok: true };
  if (sent.response.status === 400) return { ok: false, error: "invalid_username_or_password" };
  if (sent.response.status === 429) return { ok: false, error: "rate_limited" };
  if (sent.response.status === 503) return { ok: false, error: "bootstrap_secret_not_configured" };
  // 401: wrong bootstrap secret, wrong origin, or an operator already exists. The Worker does not say which.
  return { ok: false, error: sent.response.status === 401 ? "refused" : `unexpected_status_${sent.response.status}` };
}

/**
 * The one piece of text the kit's setup page takes in place of the Worker host, credential generation and token:
 * "yy1:" HOST ":" GENERATION ":" TOKEN. It holds the token, so it is as secret as the token. The limits are the
 * kit's own (firmware/include/yy_portal.h); a Worker the kit could not be given, such as one on a port, has no code.
 */
export function kitSetupCode({ workerUrl, credentialGeneration, token }) {
  const target = workerOrigin(workerUrl);
  if (!target.ok) return target;
  const url = new URL(target.origin);
  const host = url.hostname;
  const labels = host.split(".");
  // The kit only ever dials https, and a name whose last label is digits is an address, not a Worker.
  const hostOk = url.protocol === "https:" && !/^[0-9]+$/.test(labels[labels.length - 1]) && url.port === "" && host.length <= 96 && labels.length >= 2 && labels.every((label) => /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label));
  if (!hostOk) return { ok: false, error: "worker_host_not_usable_by_kit" };
  if (!Number.isInteger(credentialGeneration) || credentialGeneration < 1 || credentialGeneration > 4294967295) return { ok: false, error: "generation_not_usable_by_kit" };
  if (typeof token !== "string" || !/^[\x21-\x7e]{16,256}$/.test(token)) return { ok: false, error: "token_not_usable_by_kit" };
  return { ok: true, setupCode: `yy1:${host}:${credentialGeneration}:${token}` };
}

/**
 * Signs in, mints (rotates) one kit's device credential, and signs out again. The token is returned, never logged.
 * `earlierConnectionEnded` is false when the Worker replaced the credential but could not confirm the kit's open
 * connection was closed.
 */
export async function mintKitCredential({ workerUrl, origin, username, password, kitId, fetchImpl = fetch }) {
  const session = await signIn({ workerUrl, origin, username, password, fetchImpl });
  if (!session.ok) return session;
  const { target, headers } = session;
  const minted = await send(fetchImpl, `${target.origin}/v0/kits/${kitId}/device-credential`, { method: "POST", headers, body: "{}" });
  await signOut(fetchImpl, session);
  if (!minted.ok) return minted;
  const body = await minted.response.json().catch(() => ({}));
  if (minted.response.status === 404) return { ok: false, error: "unknown_kit" };
  // 503 with a token: the credential was replaced but the kit could not be told at once. The old one is already
  // dead, so the new one is returned all the same; dropping it would leave the kit with none.
  const replaced = (minted.response.status === 201 || minted.response.status === 503) && typeof body.token === "string" && typeof body.generation === "number";
  if (!replaced) return { ok: false, error: `mint_refused_${minted.response.status}` };
  return { ok: true, workerUrl: target.origin, kitId, credentialGeneration: body.generation, token: body.token, earlierConnectionEnded: minted.response.status === 201 };
}

/** The Worker's username rule for operators, the same as `OPERATOR_ACCOUNTS.usernamePattern`. */
const OPERATOR_USERNAME = /^[a-z][a-z0-9_]{1,63}$/;
/** The Worker's password length rule for a new operator, inclusive. It has no other character rules. */
export const OPERATOR_PASSWORD_LENGTH = { min: 12, max: 128 };

/**
 * Signs in as one operator. Returns the target and the headers (Origin, CSRF, and the session cookie) for the calls
 * that follow; the caller signs out with `signOut`. The cookie is kept in memory only.
 */
async function signIn({ workerUrl, origin, username, password, fetchImpl }) {
  const target = workerOrigin(workerUrl);
  if (!target.ok) return target;
  if (!username || !password) return { ok: false, error: "missing_input" };
  const headers = { origin: origin ?? target.origin, "X-YY-Request": "1", "content-type": "application/json" };
  const login = await send(fetchImpl, `${target.origin}/v0/session`, { method: "POST", headers, body: JSON.stringify({ username, password }) });
  if (!login.ok) return login;
  if (login.response.status !== 200) return { ok: false, error: login.response.status === 429 ? "rate_limited" : "sign_in_refused" };
  const cookie = (login.response.headers.getSetCookie?.() ?? []).map((item) => item.split(";")[0]).join("; ");
  return { ok: true, target, headers: { ...headers, cookie } };
}

async function signOut(fetchImpl, session) {
  await send(fetchImpl, `${session.target.origin}/v0/session`, { method: "DELETE", headers: session.headers });
}

async function replyBody(response) {
  try {
    const body = await response.json();
    return body && typeof body === "object" && !Array.isArray(body) ? body : {};
  } catch {
    return {};
  }
}

/** Only the safe fields, so nothing else a Worker might send is carried along. */
function operatorRow(value) {
  if (!value || typeof value !== "object" || typeof value.username !== "string" || typeof value.operatorId !== "string") return null;
  return { operatorId: value.operatorId, username: value.username, createdAt: typeof value.createdAt === "string" ? value.createdAt : null, self: value.self === true };
}

/** A refusal common to the operator routes. A 404 with no `missing` is a Worker that has no such route yet. */
function operatorRouteFailure(status, body) {
  if (status === 401) return { ok: false, error: "refused" };
  if (status === 429) return { ok: false, error: "rate_limited" };
  if (status === 404 && body.missing !== "operator") return { ok: false, error: "not_supported" };
  return { ok: false, error: typeof body.error === "string" ? body.error : `unexpected_status_${status}` };
}

/** Signs in, reads `GET /v0/operators`, and signs out. Returns usernames, ids, creation times, and which one is you. */
export async function listOperators({ workerUrl, origin, username, password, fetchImpl = fetch }) {
  const session = await signIn({ workerUrl, origin, username, password, fetchImpl });
  if (!session.ok) return session;
  const read = await send(fetchImpl, `${session.target.origin}/v0/operators`, { method: "GET", headers: { cookie: session.headers.cookie } });
  await signOut(fetchImpl, session);
  if (!read.ok) return read;
  const body = await replyBody(read.response);
  if (read.response.status !== 200) return operatorRouteFailure(read.response.status, body);
  if (!Array.isArray(body.operators)) return { ok: false, error: "unexpected_reply" };
  return { ok: true, operators: body.operators.map(operatorRow).filter(Boolean) };
}

/**
 * Signs in and adds another operator with `newUsername` and `newPassword`, then signs out. The new password is
 * checked against the Worker's length rule here first, so an obviously short one is never sent, and it is never
 * returned or printed. A taken username is `username_taken`; the existing operator is not changed.
 */
export async function addOperator({ workerUrl, origin, username, password, newUsername, newPassword, fetchImpl = fetch }) {
  if (typeof newUsername !== "string" || !OPERATOR_USERNAME.test(newUsername)) return { ok: false, error: "invalid_username" };
  if (typeof newPassword !== "string" || newPassword.length < OPERATOR_PASSWORD_LENGTH.min || newPassword.length > OPERATOR_PASSWORD_LENGTH.max) {
    return { ok: false, error: "invalid_password" };
  }
  const session = await signIn({ workerUrl, origin, username, password, fetchImpl });
  if (!session.ok) return session;
  const added = await send(fetchImpl, `${session.target.origin}/v0/operators`, {
    method: "POST",
    headers: session.headers,
    body: JSON.stringify({ username: newUsername, password: newPassword }),
  });
  await signOut(fetchImpl, session);
  if (!added.ok) return added;
  const body = await replyBody(added.response);
  if (added.response.status === 400) return { ok: false, error: "invalid_username_or_password" };
  if (added.response.status !== 201) return operatorRouteFailure(added.response.status, body);
  const operator = operatorRow(body.operator);
  if (!operator) return { ok: false, error: "unexpected_reply" };
  return { ok: true, operator };
}

/**
 * Signs in and removes a different operator, then signs out. Removing the account you signed in with is refused here
 * (`cannot_delete_self`) without a request; the Worker refuses it too, and refuses removing the last operator. A
 * removed operator's sessions and trusted devices end at once.
 */
export async function removeOperator({ workerUrl, origin, username, password, targetUsername, fetchImpl = fetch }) {
  if (typeof targetUsername !== "string" || !OPERATOR_USERNAME.test(targetUsername)) return { ok: false, error: "invalid_username" };
  if (targetUsername === username) return { ok: false, error: "cannot_delete_self" };
  const session = await signIn({ workerUrl, origin, username, password, fetchImpl });
  if (!session.ok) return session;
  const removed = await send(fetchImpl, `${session.target.origin}/v0/operators/${targetUsername}/delete`, { method: "POST", headers: session.headers, body: "{}" });
  await signOut(fetchImpl, session);
  if (!removed.ok) return removed;
  const body = await replyBody(removed.response);
  if (removed.response.status === 200 && body.deleted === true) return { ok: true, username: targetUsername };
  if (removed.response.status === 404 && body.missing === "operator") return { ok: false, error: "unknown_operator" };
  return operatorRouteFailure(removed.response.status, body);
}

/** Signs in, makes one request under `/v0/agents` (a POST when there is a `body`), and signs out. */
export async function agentRequest({ workerUrl, origin, username, password, path, body, fetchImpl = fetch }) {
  const session = await signIn({ workerUrl, origin, username, password, fetchImpl });
  if (!session.ok) return session;
  const init = body === undefined ? { method: "GET", headers: { cookie: session.headers.cookie } } : { method: "POST", headers: session.headers, body: JSON.stringify(body) };
  const sent = await send(fetchImpl, `${session.target.origin}/v0/agents${path}`, init);
  await signOut(fetchImpl, session);
  if (!sent.ok) return sent;
  const reply = await replyBody(sent.response);
  if (sent.response.ok) return { ok: true, body: reply };
  if (sent.response.status === 401) return { ok: false, error: "refused" };
  return { ok: false, error: typeof reply.error === "string" ? reply.error : `unexpected_status_${sent.response.status}` };
}
