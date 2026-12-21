/** Operator session calls for the `live/` entry. Same origin only; the dev server proxies `/v0` to the local Worker. */
export type SessionState = "checking" | "signed_in" | "signed_out" | "unreachable";

const MUTATION_HEADERS = { "content-type": "application/json", "x-yy-request": "1" };

export async function checkSession(fetchImpl: typeof fetch = fetch): Promise<SessionState> {
  try {
    const response = await fetchImpl("/v0/dashboard", { credentials: "same-origin", redirect: "error" });
    if (response.status === 200) return "signed_in";
    if (response.status === 401) return "signed_out";
    return "unreachable";
  } catch {
    return "unreachable";
  }
}

export async function signIn(
  username: string,
  password: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    const response = await fetchImpl("/v0/session", {
      method: "POST",
      credentials: "same-origin",
      redirect: "error",
      headers: MUTATION_HEADERS,
      body: JSON.stringify({ username, password }),
    });
    if (response.status === 200) return { ok: true };
    if (response.status === 429) {
      const wait = response.headers.get("retry-after");
      return { ok: false, message: wait ? `Too many attempts. Try again in ${wait} seconds.` : "Too many attempts. Wait a few minutes and try again." };
    }
    if (response.status === 401) {
      return { ok: false, message: "Sign-in was refused. Check the username and password. The Worker also refuses a page opened on an address other than its OPERATOR_ORIGIN." };
    }
    return { ok: false, message: `The Worker did not accept the sign-in (${response.status}).` };
  } catch {
    return { ok: false, message: "The Worker did not answer." };
  }
}

export async function signOut(fetchImpl: typeof fetch = fetch): Promise<void> {
  try {
    await fetchImpl("/v0/session", { method: "DELETE", credentials: "same-origin", redirect: "error", headers: MUTATION_HEADERS });
  } catch {
    // The page shows the sign-in form either way.
  }
}
