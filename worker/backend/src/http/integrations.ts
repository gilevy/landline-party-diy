import {
  INTEGRATIONS,
  fieldValueValid,
  integrationForInstance,
  normalizeFieldValue,
  type IntegrationEntry,
  type IntegrationStatus,
} from "../../../shared/contracts/integrations";
import { CONTRACT_REVISION, CONTRACT_VERSION } from "../../../shared/contracts/version";
import { adapterFor } from "../integrations/adapters";
import { ADDRESS_PROBLEMS, checkAddress } from "../integrations/endpoint";
import { problemText } from "../integrations/problems";
import {
  GOOGLE_CALENDAR_INTEGRATION_ID,
  GOOGLE_CALLBACK_PATH,
  OAUTH_NONCE_COOKIE,
  OAUTH_STATE_TTL_MS,
  authorizationUrl,
  oauthNonce,
  exchangeCode,
  savedGoogle,
  signOAuthState,
  verifyOAuthState,
} from "../integrations/google-calendar";
import {
  integrationStatus,
  readIntegrationFields,
  keyStoreReady,
  normalizeKey,
  recordCheck,
  savedInstanceIds,
  savedMarker,
  removeIntegrationKey,
  saveIntegrationFields,
  saveIntegrationKey,
} from "../integrations/key-store";

/**
 * The Integrations page's routes. All need a signed-in operator; the writes also need the dashboard's Origin and CSRF
 * header, like every other owner mutation.
 *
 * - `GET /v0/integrations`: one status row per catalog entry. No key material in any field.
 * - `POST /v0/integrations/:id/key` `{ apiKey }` or `{ fields: { … } }`: save or replace the key (or, for an integration
 *   with several fields such as Twilio, every field at once), then check once. Secret fields are write-only.
 * - `POST /v0/integrations/:id/check`: check the key in use again.
 * - `POST /v0/integrations/:id/key/delete`: remove what the dashboard saved. A server secret, if any, applies again.
 * - `POST /v0/integrations/:id/add` `{ fields }`: for an entry that allows several (SIP lines), set up one more. The
 *   first is stored under the entry's id, later ones under a new `<id>_<8 hex>` instance id, up to `multiple`.
 *   `:id` in the three routes above may be an instance id, which must already be saved.
 *
 * - `POST /v0/integrations/google_calendar/connect`: the Google sign-in address for Connect Google account, once the
 *   OAuth client is saved. `GET /v0/integrations/google_calendar/callback` is where Google sends the owner back; it
 *   needs no session cookie (that cookie is SameSite=Strict and does not come back from Google), only the signed
 *   `state` the connect route made, and it redirects to the dashboard's Integrations page.
 *
 * Only `available` entries take a key; anything else is 404 `not_available`. A request body over 2 KB is refused.
 */

interface Identity {
  operatorId: string;
  username: string;
}

export interface IntegrationDeps {
  operatorSession(request: Request, env: Env): Promise<Identity | null>;
  mutationAllowed(request: Request, env: Env): boolean;
  readBody(request: Request, max?: number): Promise<unknown>;
  json(body: unknown, status: number): Response;
  unauthorized(): Response;
  note(env: Env, name: string): Promise<void>;
}

const KEY_BODY_MAX = 2048;
/** Checks reach the provider. This many per operator per minute, held in memory per isolate. */
const CHECKS_PER_MINUTE = 6;
const checkTimes = new Map<string, number[]>();

/** Tests only: forget every recorded check, so one test's checks do not count against the next. */
export function resetCheckLimitForTests(): void {
  checkTimes.clear();
}

function checkAllowed(operatorId: string): boolean {
  const now = Date.now();
  const recent = (checkTimes.get(operatorId) ?? []).filter((at) => now - at < 60_000);
  if (recent.length >= CHECKS_PER_MINUTE) {
    checkTimes.set(operatorId, recent);
    return false;
  }
  recent.push(now);
  checkTimes.set(operatorId, recent);
  if (checkTimes.size > 256) checkTimes.delete(checkTimes.keys().next().value ?? "");
  return true;
}

function envelope(body: Record<string, unknown>): Record<string, unknown> {
  return { contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, ...body };
}

function serverSecretFor(env: Env, integrationId: string): boolean {
  return adapterFor(integrationId)?.serverSecret(env) ?? false;
}

async function statusOf(env: Env, integrationId: string): Promise<IntegrationStatus> {
  return integrationStatus(env, integrationId, serverSecretFor(env, integrationId));
}

/** Runs one check against what is in use (saved fields first, else a server secret) and records it if saved. */
async function runCheck(env: Env, integrationId: string): Promise<{ ok: boolean; status: IntegrationStatus }> {
  const adapter = adapterFor(integrationId);
  const marker = await savedMarker(env, integrationId);
  const run = adapter ? await adapter.check(env, integrationId) : { ran: false as const };
  if (!run.ran) return { ok: false, status: await statusOf(env, integrationId) };
  const { result } = run;
  if (run.fromSaved) await recordCheck(env, integrationId, result.ok, result.ok ? null : result.problem, marker);
  const status = await statusOf(env, integrationId);
  // A server secret has no stored row to hold the result, so it is reported on this response only.
  if (!run.fromSaved) {
    return {
      ok: result.ok,
      status: {
        ...status,
        state: result.ok ? "server_secret" : "not_working",
        checkedAt: new Date().toISOString(),
        problem: result.ok ? null : problemText(integrationId, result.problem),
      },
    };
  }
  return { ok: result.ok, status };
}

type ParsedFields = { secrets: Record<string, string>; settings: Record<string, string> };
type FieldsResult = ParsedFields | { refused: "invalid_fields" } | { refused: "invalid_address"; field: string; problem: string };

/** This Worker's own host names, which no saved address may point at. */
function ownHosts(request: Request, env: Env): string[] {
  const hosts = [new URL(request.url).hostname];
  try {
    const origin = (env as { OPERATOR_ORIGIN?: string }).OPERATOR_ORIGIN;
    if (origin) hosts.push(new URL(origin).hostname);
  } catch {
    // An unparseable origin setting names no host.
  }
  return hosts;
}

/**
 * Every field of a multi-field integration, tidied and tested against the catalog, and any address against the
 * address rules. Refused when any field is missing, malformed, or not one of its fields. Secret and setting values
 * never mix: a secret goes only into `secrets`. An empty optional field is left out. A `showHost` address adds its host
 * name to the settings.
 */
function parseFields(entry: IntegrationEntry, raw: unknown, hosts: string[]): FieldsResult {
  const invalid = { refused: "invalid_fields" } as const;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return invalid;
  const fields = entry.fields ?? [];
  const given = raw as Record<string, unknown>;
  if (Object.keys(given).some((name) => !fields.some((field) => field.id === name))) return invalid;
  const out: ParsedFields = { secrets: {}, settings: {} };
  for (const field of fields) {
    const value = given[field.id] ?? (field.optional ? "" : undefined);
    if (typeof value !== "string" || value.length > 512) return invalid;
    const tidy = normalizeFieldValue(field, value);
    if (!fieldValueValid(field, tidy)) return invalid;
    if (tidy === "") continue;
    if (field.address) {
      for (const host of hosts) {
        // A bare host name (a SIP server) is held to the same host rules as an address.
        const checked = field.address === "host" ? checkAddress(`https://${tidy}/`, "https", host) : checkAddress(tidy, field.address, host);
        if (!checked.ok) return { refused: "invalid_address", field: field.id, problem: ADDRESS_PROBLEMS[checked.reason] };
      }
      if (field.showHost) out.settings[`${field.id}Host`] = new URL(tidy).host;
    }
    (field.secret ? out.secrets : out.settings)[field.id] = tidy;
  }
  return out;
}

/** The address Google sends the owner back to: this Worker's own, as the browser reached it. */
function googleReturnAddress(request: Request): string {
  return `${new URL(request.url).origin}${GOOGLE_CALLBACK_PATH}`;
}

/** The dashboard's Integrations page, with what happened, for the end of a Google sign-in. */
function cookieValue(request: Request, name: string): string | null {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return null;
}

/** The connect nonce cookie: Lax, so it comes back on Google's top-level redirect, and only to the callback. */
function nonceCookie(value: string, maxAgeSeconds: number): string {
  return `${OAUTH_NONCE_COOKIE}=${value}; HttpOnly; Secure; SameSite=Lax; Path=${GOOGLE_CALLBACK_PATH}; Max-Age=${maxAgeSeconds}`;
}

function backToDashboard(request: Request, env: Env, outcome: string): Response {
  let origin = new URL(request.url).origin;
  try {
    const configured = (env as { OPERATOR_ORIGIN?: string }).OPERATOR_ORIGIN;
    if (configured) origin = new URL(configured).origin;
  } catch {
    // An unparseable origin setting: this Worker's own origin.
  }
  return new Response(null, {
    status: 303,
    headers: {
      location: `${origin}/integrations?google=${encodeURIComponent(outcome)}`,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      // Spent either way: the next Connect starts afresh.
      "set-cookie": nonceCookie("", 0),
    },
  });
}

/**
 * Google's redirect after Connect Google account. The signed `state` says which owner asked and for which save of the
 * OAuth client; the code is traded for a refresh token, which is sealed with the client secret, and the account checked.
 */
async function googleCallback(request: Request, env: Env, deps: IntegrationDeps): Promise<Response> {
  const url = new URL(request.url);
  const state = url.searchParams.get("state") ?? "";
  const code = url.searchParams.get("code") ?? "";
  const marker = await savedMarker(env, GOOGLE_CALENDAR_INTEGRATION_ID);
  const operatorId = await verifyOAuthState(env, state, marker, Date.now(), cookieValue(request, OAUTH_NONCE_COOKIE));
  if (!operatorId) return backToDashboard(request, env, "expired");
  // The owner pressed Cancel on Google's screen, or Google refused.
  if (url.searchParams.has("error") || !code || code.length > 2048) return backToDashboard(request, env, "cancelled");
  const saved = await savedGoogle(env);
  if (!saved) return backToDashboard(request, env, "expired");
  const traded = await exchangeCode(saved.client, code, googleReturnAddress(request));
  // A failed sign-in leaves any earlier connection, and its last check, as they were.
  if (!traded.ok) {
    return backToDashboard(request, env, traded.problem === "not_connected" ? "no_calendar" : "failed");
  }
  const fields = await readIntegrationFields(env, GOOGLE_CALENDAR_INTEGRATION_ID);
  if (fields.kind !== "fields" || marker === null) return backToDashboard(request, env, "expired");
  const written = await saveIntegrationFields(
    env,
    GOOGLE_CALENDAR_INTEGRATION_ID,
    { clientSecret: saved.client.clientSecret, refreshToken: traded.refreshToken },
    { clientId: saved.client.clientId, connectedAt: new Date().toISOString() },
    operatorId,
    "update",
    // Only onto the save the sign-in started from: a client saved again meanwhile is not overwritten.
    marker,
  );
  if (!written || "refused" in written) return backToDashboard(request, env, "failed");
  await deps.note(env, "integration_connected");
  const checked = await runCheck(env, GOOGLE_CALENDAR_INTEGRATION_ID);
  return backToDashboard(request, env, checked.ok ? "connected" : "check_failed");
}

export async function integrationsRoute(request: Request, env: Env, pathname: string, deps: IntegrationDeps): Promise<Response> {
  if (pathname === GOOGLE_CALLBACK_PATH && request.method === "GET") return googleCallback(request, env, deps);
  const caller = await deps.operatorSession(request, env);
  if (!caller) return deps.unauthorized();

  if (pathname === "/v0/integrations") {
    if (request.method !== "GET") return deps.json(envelope({ error: "not_found" }), 404);
    const integrations = await Promise.all(INTEGRATIONS.map((entry) => statusOf(env, entry.id)));
    // Every saved instance of an entry that allows several, oldest first, each with its own status.
    const instances: Record<string, IntegrationStatus[]> = {};
    for (const entry of INTEGRATIONS) {
      if (!entry.multiple || entry.availability !== "available") continue;
      const ids = await savedInstanceIds(env, entry.id);
      instances[entry.id] = await Promise.all(ids.map((id) => statusOf(env, id)));
    }
    // Where each sign-in-connected account returns to, for the owner to register with the provider.
    const returnAddresses = { [GOOGLE_CALENDAR_INTEGRATION_ID]: googleReturnAddress(request) };
    return deps.json(envelope({ integrations, instances, keyStoreReady: keyStoreReady(env), returnAddresses }), 200);
  }

  if (pathname === `/v0/integrations/${GOOGLE_CALENDAR_INTEGRATION_ID}/connect`) {
    if (request.method !== "POST") return deps.json(envelope({ error: "not_found" }), 404);
    if (!deps.mutationAllowed(request, env)) return deps.unauthorized();
    const saved = await savedGoogle(env);
    const marker = await savedMarker(env, GOOGLE_CALENDAR_INTEGRATION_ID);
    if (!saved || marker === null) return deps.json(envelope({ error: "not_set_up" }), 409);
    const nonce = oauthNonce();
    const state = await signOAuthState(env, caller.operatorId, marker, Date.now(), nonce);
    if (!state) return deps.json(envelope({ error: "not_configured" }), 503);
    const response = deps.json(envelope({ url: authorizationUrl(saved.client, googleReturnAddress(request), state) }), 200);
    const headers = new Headers(response.headers);
    headers.append("set-cookie", nonceCookie(nonce, Math.floor(OAUTH_STATE_TTL_MS / 1000)));
    return new Response(response.body, { status: response.status, headers });
  }

  const match = pathname.match(/^\/v0\/integrations\/([a-z][a-z0-9_]{1,31})\/(key|check|key\/delete|add)$/);
  if (!match || request.method !== "POST") return deps.json(envelope({ error: "not_found" }), 404);
  if (!deps.mutationAllowed(request, env)) return deps.unauthorized();
  let integrationId = match[1] ?? "";
  const action = match[2];
  const entry = integrationForInstance(integrationId);
  if (!entry || entry.availability !== "available") return deps.json(envelope({ error: "not_available" }), 404);
  const instance = integrationId !== entry.id;
  // An added instance is only ever created by `add`, so the limit holds; the other routes need it to exist already.
  if (instance && (await savedMarker(env, integrationId)) === null) return deps.json(envelope({ error: "not_found" }), 404);

  let adding = false;
  let existingBase = false;
  if (action === "add") {
    if (instance || !entry.multiple) return deps.json(envelope({ error: "not_found" }), 404);
    const existing = await savedInstanceIds(env, entry.id);
    if (existing.length >= entry.multiple) return deps.json(envelope({ error: "limit_reached", max: entry.multiple }), 409);
    integrationId = existing.includes(entry.id) ? `${entry.id}_${randomHex(4)}` : entry.id;
    adding = true;
  } else if (action === "key" && entry.multiple && !instance) {
    // Setting up the entry's own id again counts toward the limit too, when it is not saved yet.
    const existing = await savedInstanceIds(env, entry.id);
    existingBase = existing.includes(entry.id);
    if (!existingBase && existing.length >= entry.multiple) {
      return deps.json(envelope({ error: "limit_reached", max: entry.multiple }), 409);
    }
  }

  if (action === "key" || action === "add") {
    const body = await deps.readBody(request, KEY_BODY_MAX);
    const record = typeof body === "object" && body !== null ? (body as { apiKey?: unknown; fields?: unknown }) : null;
    const multi = (entry.fields?.length ?? 1) > 1;
    let save: () => Promise<{ savedAt: string } | { refused: "taken" | "limit" | "missing" } | null>;
    if (multi) {
      const parsed = parseFields(entry, record?.fields, ownHosts(request, env));
      if ("refused" in parsed) {
        if (parsed.refused === "invalid_address") return deps.json(envelope({ error: "invalid_address", field: parsed.field, problem: parsed.problem }), 400);
        return deps.json(envelope({ error: "invalid_fields" }), 400);
      }
      save = async () => {
        const write = (only?: { baseId: string; max: number } | "update") =>
          saveIntegrationFields(env, integrationId, parsed.secrets, parsed.settings, caller.operatorId, only);
        if (!entry.multiple) return write();
        // An added line is changed in place only, so a line removed meanwhile is not written back past the limit.
        if (instance) return write("update");
        const addOnly = { baseId: entry.id, max: entry.multiple };
        if (!adding) {
          // The entry's own id: change it when saved, otherwise add it under the limit, like `add` does.
          if (existingBase) {
            const changed = await write("update");
            if (changed === null || !("refused" in changed)) return changed;
          }
          const first = await write(addOnly);
          if (first === null || !("refused" in first) || first.refused !== "taken") return first;
          // Another save added the entry's own id in the same moment: this one changes it.
          return write("update");
        }
        const first = await write(addOnly);
        if (first === null || !("refused" in first) || first.refused !== "taken") return first;
        // Another add took that id in the same moment: this one takes a new id.
        integrationId = `${entry.id}_${randomHex(4)}`;
        return write(addOnly);
      };
    } else {
      const single = record?.fields && typeof record.fields === "object" ? (record.fields as { apiKey?: unknown }).apiKey : record?.apiKey;
      const key = normalizeKey(single);
      if (key === null) return deps.json(envelope({ error: "invalid_key" }), 400);
      save = () => saveIntegrationKey(env, integrationId, key, caller.operatorId);
    }
    if (!checkAllowed(caller.operatorId)) return deps.json(envelope({ error: "rate_limited" }), 429);
    let saved: { savedAt: string } | { refused: "taken" | "limit" | "missing" } | null;
    try {
      saved = await save();
    } catch (error) {
      // A Worker deployed before its migrations were applied has no settings columns yet.
      if (String(error).includes("no such column") || String(error).includes("no such table")) {
        return deps.json(envelope({ error: "not_migrated" }), 503);
      }
      throw error;
    }
    if (saved === null) return deps.json(envelope({ error: "not_configured" }), 503);
    if ("refused" in saved) {
      // The line was removed while this save was on its way, or the base row was removed after "update" was chosen.
      if (saved.refused === "missing") return deps.json(envelope({ error: "not_found" }), 404);
      return deps.json(envelope({ error: "limit_reached", max: entry.multiple }), 409);
    }
    await deps.note(env, "integration_key_saved");
    const checked = await runCheck(env, integrationId);
    return deps.json(envelope({ integration: checked.status }), 200);
  }

  if (action === "check") {
    if (!checkAllowed(caller.operatorId)) return deps.json(envelope({ error: "rate_limited" }), 429);
    const checked = await runCheck(env, integrationId);
    await deps.note(env, "integration_key_checked");
    return deps.json(envelope({ integration: checked.status }), 200);
  }

  await removeIntegrationKey(env, integrationId);
  await deps.note(env, "integration_key_removed");
  return deps.json(envelope({ integration: await statusOf(env, integrationId) }), 200);
}

function randomHex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
