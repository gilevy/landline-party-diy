// Owner lockout recovery client. This command is the only recovery path.
// The bootstrap secret travels only to the URL the owner named: redirects are never followed, and the
// URL must be https:. Plain http: is accepted only for a loopback host (local `wrangler dev`).

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function resetTargetAllowed(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, error: "invalid_url" };
  }
  if (url.username || url.password || url.search || url.hash) return { ok: false, error: "invalid_url" };
  if (url.protocol === "https:") return { ok: true, url };
  if (url.protocol === "http:" && LOOPBACK.has(url.hostname)) return { ok: true, url };
  return { ok: false, error: "https_required" };
}

/**
 * Resets one operator's password with the bootstrap secret and returns the new one. `username` names the operator;
 * it may be left out only while the Worker has a single operator. With more than one, the Worker refuses an unnamed
 * reset (`username_required`) instead of picking one. Only the named operator is signed out. If the Worker reports
 * resetting a different account than the one named, the result is `reset_wrong_account` and no password is returned.
 */
export async function requestOperatorReset({ token, url, origin, username, fetchImpl = fetch }) {
  if (!token || !url) return { ok: false, error: "missing_input" };
  if (username !== undefined && username !== null && username !== "" && !/^[a-z][a-z0-9_]{1,63}$/.test(username)) {
    return { ok: false, error: "invalid_username" };
  }
  const target = resetTargetAllowed(url);
  if (!target.ok) return target;
  const named = typeof username === "string" && username.length > 0;
  let response;
  try {
    response = await fetchImpl(target.url.toString(), {
      method: "POST",
      redirect: "manual",
      headers: {
        origin,
        "X-YY-Request": "1",
        "x-yy-bootstrap": token,
        ...(named ? { "content-type": "application/json" } : {}),
      },
      ...(named ? { body: JSON.stringify({ username }) } : {}),
    });
  } catch {
    return { ok: false, error: "request_failed" };
  }
  if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
    return { ok: false, error: "redirect_refused" };
  }
  let body = {};
  try {
    body = await response.json();
  } catch {
    body = {};
  }
  if (response.status === 400 && body?.error === "username_required") return { ok: false, error: "username_required" };
  if (response.status === 404) return { ok: false, error: "unknown_operator" };
  if (response.status === 429) return { ok: false, error: "rate_limited" };
  if (!response.ok || typeof body.password !== "string" || body.password.length === 0) {
    return { ok: false, error: "reset_failed" };
  }
  // A Worker deployed before targeted reset ignores the body and resets its first operator. Never report that
  // password as the named account's.
  if (named && body.username !== username) return { ok: false, error: "reset_wrong_account" };
  return { ok: true, password: body.password, ...(typeof body.username === "string" ? { username: body.username } : {}) };
}
