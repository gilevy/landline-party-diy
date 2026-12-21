export const TWILIO_INTEGRATION_ID = "twilio";

/** Twilio's REST API. US1 only for now: a region would select another fixed host, never a typed address. */
const TWILIO_API = "https://api.twilio.com/2010-04-01";
/** A phone-number lookup answers with one small page; anything larger than this is not read. */
const BODY_MAX_BYTES = 64 * 1024;

export interface TwilioAccount {
  accountSid: string;
  authToken: string;
  callerNumber: string;
}

export type TwilioCheck =
  | { ok: true }
  | { ok: false; problem: "key_refused" | "account_inactive" | "number_missing" | "unreachable" | "rate_limited" };

function basicAuth(account: TwilioAccount): string {
  return `Basic ${btoa(`${account.accountSid}:${account.authToken}`)}`;
}

async function readJson(response: Response): Promise<unknown> {
  const length = Number(response.headers.get("content-length") ?? "0");
  if (length > BODY_MAX_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  try {
    const text = await response.text();
    return text.length > BODY_MAX_BYTES ? null : JSON.parse(text);
  } catch {
    return null;
  }
}

function failure(status: number): TwilioCheck {
  if (status === 401 || status === 403 || status === 404) return { ok: false, problem: "key_refused" };
  if (status === 429) return { ok: false, problem: "rate_limited" };
  return { ok: false, problem: "unreachable" };
}

/**
 * Two read-only requests, nothing sent to any phone and nothing charged:
 * 1. `GET Accounts/{sid}.json`: the credentials work and the account is active.
 * 2. `GET Accounts/{sid}/IncomingPhoneNumbers.json?PhoneNumber=…`: the number is one this account owns, so calls and
 *    texts can come from it.
 * The auth token goes only in the Authorization header, to Twilio's own fixed host, and redirects are not followed.
 * Only the account status and the count of matching numbers are read from the responses; nothing is kept.
 */
export async function checkTwilioAccount(account: TwilioAccount, fetcher: typeof fetch = fetch): Promise<TwilioCheck> {
  const headers = { authorization: basicAuth(account), accept: "application/json" };
  const base = `${TWILIO_API}/Accounts/${encodeURIComponent(account.accountSid)}`;
  const get = (url: string) => fetcher(url, { method: "GET", headers, redirect: "manual", signal: AbortSignal.timeout(10_000) });

  let response: Response;
  try {
    response = await get(`${base}.json`);
  } catch {
    return { ok: false, problem: "unreachable" };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return failure(response.status);
  }
  const accountBody = await readJson(response);
  const status = typeof accountBody === "object" && accountBody !== null ? (accountBody as { status?: unknown }).status : undefined;
  if (status !== "active") return { ok: false, problem: status === undefined ? "unreachable" : "account_inactive" };

  try {
    response = await get(`${base}/IncomingPhoneNumbers.json?PhoneNumber=${encodeURIComponent(account.callerNumber)}&PageSize=1`);
  } catch {
    return { ok: false, problem: "unreachable" };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return failure(response.status);
  }
  const numbers = await readJson(response);
  const list = typeof numbers === "object" && numbers !== null ? (numbers as { incoming_phone_numbers?: unknown }).incoming_phone_numbers : undefined;
  if (!Array.isArray(list)) return { ok: false, problem: "unreachable" };
  const owned = list.some((item) => typeof item === "object" && item !== null && (item as { phone_number?: unknown }).phone_number === account.callerNumber);
  return owned ? { ok: true } : { ok: false, problem: "number_missing" };
}

/** Twilio's own limit is 1,600 characters; a step's text is at most 500. */
export type TwilioSend = { ok: true } | { ok: false; problem: "refused" | "rejected" | "unreachable" | "rate_limited" };

/**
 * Sends one SMS: `POST Accounts/{sid}/Messages.json` with `To`, `From` (the saved Twilio number) and `Body`. The auth
 * token goes only in the Authorization header, to Twilio's fixed host. Redirects are not followed and the response
 * body is not kept. Callers check the number against the emergency list first.
 */
export async function sendTwilioText(account: TwilioAccount, to: string, body: string, fetcher: typeof fetch = fetch): Promise<TwilioSend> {
  const form = new URLSearchParams({ To: to, From: account.callerNumber, Body: body });
  let response: Response;
  try {
    response = await fetcher(`${TWILIO_API}/Accounts/${encodeURIComponent(account.accountSid)}/Messages.json`, {
      method: "POST",
      headers: { authorization: basicAuth(account), accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return { ok: false, problem: "unreachable" };
  }
  await response.body?.cancel().catch(() => undefined);
  if (response.status === 201 || response.status === 200) return { ok: true };
  if (response.status === 401 || response.status === 403) return { ok: false, problem: "refused" };
  if (response.status === 429) return { ok: false, problem: "rate_limited" };
  if (response.status === 400) return { ok: false, problem: "rejected" };
  return { ok: false, problem: "unreachable" };
}
