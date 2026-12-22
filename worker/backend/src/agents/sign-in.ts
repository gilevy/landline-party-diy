import { randomHex } from "../http/passwords";
import { AGENT_LIMITS, AGENT_SCOPES, scopesOf, secretHash, wordsToSpeak, type AgentScope } from "./grants";

/**
 * OAuth 2.1 sign-in for agents that cannot take a pasted token (ChatGPT, for one). The Worker is its own authorization
 * server: an app registers, sends the owner to the dashboard's `/agents/connect` page to approve it, and trades the code
 * it gets back for tokens that work on `/mcp` and nowhere else. The owner's side is in routes.ts.
 *
 *   GET  /.well-known/oauth-protected-resource[/mcp] | /.well-known/oauth-authorization-server
 *   POST /oauth/register      an app's name and return addresses; gives it a client id
 *   POST /oauth/token         a code or a refresh token, for an access token and the next refresh token
 *
 * The Worker never fetches anything an app names. That is why it takes registrations and not client metadata documents,
 * which it would have to read from an address a stranger chose.
 */

const CODE_MS = 10 * 60_000;
const ACCESS_MS = 60 * 60_000;
/** The grant's own expiry decides sooner. This outlasts it, so that an agent the owner renews need not sign in again. */
const REFRESH_MS = 400 * 86_400_000;
/** How long a traded refresh token is remembered, to notice someone else using it. */
const TRADED_MS = 7 * 86_400_000;
/** A refresh whose response was lost, or two at once, may be tried again for this long. */
const RETRY_MS = 60_000;
const DAY_MS = 86_400_000;

const BODY_MAX = 8 * 1024;
const CLIENT_ID_MAX = 2_048;
const CLIENT_NAME_MAX = 60;
const ADDRESSES_MAX = 10;
const STATE_MAX = 2_048;
/** Refused trades per address in 10 minutes before the answer is 429. A good code or token is never held up by these. */
const BAD_TRADE_LIMIT = 20;
const CLIENT_PREFIX = "llp_client_";
const LOOPBACK = ["localhost", "127.0.0.1", "[::1]"];

interface SignInDeps {
  deviceLookupAllowed(ip: string): boolean;
  throttleExceeded(env: Env, subject: string, limit: number): Promise<boolean>;
  json(body: unknown, status: number): Response;
  note(env: Env, name: string): Promise<void>;
}

/** An app as it described itself. Anyone can register any name, so only the return address says where a code goes. */
export interface AgentClient {
  name: string;
  addresses: string[];
}

export interface GrantInput {
  name: string;
  kitIds: string[];
  scopes: string[];
  shareAnswers: boolean;
  days: number;
  ringsPerHour: number;
  ringsPerDay: number;
}

/** What an app asked for, after every check that does not need the owner. */
export interface ConnectRequest {
  client: AgentClient;
  clientId: string;
  redirectUri: string;
  challenge: string;
  state: string | null;
  scopes: AgentScope[];
}

/** What a code stands for until it is traded. */
interface Approved {
  clientId: string;
  redirectUri: string;
  challenge: string;
  operatorId: string;
  grant: GrantInput;
}

export function mcpAddress(env: Env): string {
  return `${env.OPERATOR_ORIGIN}/mcp`;
}

/** What a 401 from `/mcp` says, so that an app knows where to sign in. */
export function signInChallenge(env: Env, badToken: boolean): string {
  const error = badToken ? 'error="invalid_token", ' : "";
  return `Bearer ${error}resource_metadata="${env.OPERATOR_ORIGIN}/.well-known/oauth-protected-resource/mcp", scope="${AGENT_SCOPES.join(" ")}"`;
}

/** The answer for a sign-in path, or null when the path is not one. */
export async function signInRoute(request: Request, env: Env, pathname: string, deps: SignInDeps): Promise<Response | null> {
  if (pathname === "/.well-known/oauth-protected-resource" || pathname === "/.well-known/oauth-protected-resource/mcp") {
    return request.method === "GET" ? deps.json({ resource: mcpAddress(env), authorization_servers: [env.OPERATOR_ORIGIN], scopes_supported: AGENT_SCOPES, bearer_methods_supported: ["header"] }, 200) : refusal(deps, "invalid_request", 405);
  }
  if (pathname === "/.well-known/oauth-authorization-server") {
    return request.method === "GET" ? deps.json(serverMetadata(env), 200) : refusal(deps, "invalid_request", 405);
  }
  if (pathname !== "/oauth/register" && pathname !== "/oauth/token") return null;
  if (request.method !== "POST") return refusal(deps, "invalid_request", 405);
  const ip = request.headers.get("cf-connecting-ip") ?? "local";
  if (!deps.deviceLookupAllowed(ip)) return refusal(deps, "temporarily_unavailable", 429);
  const body = await readText(request);
  if (pathname === "/oauth/register") return register(body, deps);
  const form = body === null ? null : single(new URLSearchParams(body));
  const traded = form ? await trade(env, form, deps) : ({ error: "invalid_request" } as const);
  if (!("error" in traded)) return deps.json(traded, 200);
  if (await deps.throttleExceeded(env, `oauth:${await secretHash(ip)}`, BAD_TRADE_LIMIT)) return refusal(deps, "temporarily_unavailable", 429);
  return refusal(deps, traded.error, 400);
}

function serverMetadata(env: Env): Record<string, unknown> {
  const origin = env.OPERATOR_ORIGIN;
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/agents/connect`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: AGENT_SCOPES,
    authorization_response_iss_parameter_supported: true,
  };
}

function refusal(deps: SignInDeps, error: string, status: number): Response {
  return deps.json({ error }, status);
}

async function readText(request: Request): Promise<string | null> {
  if (Number(request.headers.get("content-length") ?? "0") > BODY_MAX) return null;
  const text = await request.text();
  return text.length <= BODY_MAX ? text : null;
}

/** The parameters, or null when one is given twice: two readers could each take a different one. */
function single(params: URLSearchParams): URLSearchParams | null {
  const names = [...params.keys()];
  return new Set(names).size === names.length ? params : null;
}

function register(body: string | null, deps: SignInDeps): Response {
  let raw: Record<string, unknown> | null = null;
  try {
    raw = JSON.parse(body ?? "") as Record<string, unknown> | null;
  } catch {
    // Not JSON: refused below.
  }
  const addresses = raw?.redirect_uris;
  if (!Array.isArray(addresses) || addresses.length < 1 || addresses.length > ADDRESSES_MAX || !addresses.every(returnAddress)) {
    return refusal(deps, "invalid_redirect_uri", 400);
  }
  const client: AgentClient = { name: clientName(raw?.client_name), addresses };
  const clientId = clientIdFor(client);
  if (clientId.length > CLIENT_ID_MAX) return refusal(deps, "invalid_client_metadata", 400);
  return deps.json(
    {
      client_id: clientId,
      client_name: client.name,
      redirect_uris: addresses,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
    201,
  );
}

function clientName(raw: unknown): string {
  const text = typeof raw === "string" ? raw.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim() : "";
  return [...text].slice(0, CLIENT_NAME_MAX).join("") || "An app";
}

/** https anywhere, or this computer over http, which is how a command line app gets its code. */
function returnAddress(value: unknown): value is string {
  if (typeof value !== "string" || !URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.hash || value.includes("#") || url.username || url.password) return false;
  return url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.includes(url.hostname));
}

/**
 * A client id is the registration itself, encoded, so registering stores nothing and strangers cannot fill the database.
 * It needs no signature: registering is open to anyone, so a made-up id says no more than a registered one.
 */
function clientIdFor(client: AgentClient): string {
  const bytes = new TextEncoder().encode(JSON.stringify([client.name, ...client.addresses]));
  return CLIENT_PREFIX + base64Url(bytes);
}

function readClient(clientId: string): AgentClient | null {
  if (!clientId.startsWith(CLIENT_PREFIX) || clientId.length > CLIENT_ID_MAX) return null;
  try {
    const binary = atob(clientId.slice(CLIENT_PREFIX.length).replace(/-/g, "+").replace(/_/g, "/"));
    const parts = JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)))) as unknown;
    if (!Array.isArray(parts)) return null;
    const [name, ...addresses] = parts as unknown[];
    if (addresses.length < 1 || addresses.length > ADDRESSES_MAX || !addresses.every(returnAddress)) return null;
    const client = { name: clientName(name), addresses };
    // One registration has one id, and nothing that registering would have refused.
    return clientIdFor(client) === clientId ? client : null;
  } catch {
    return null;
  }
}

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The address as registered. An app on this computer picks a new port each time, so there the port is not compared. */
function registered(client: AgentClient, address: string): boolean {
  if (!returnAddress(address)) return false;
  const withoutPort = (value: string) => {
    const url = new URL(value);
    if (url.protocol === "http:") url.port = "";
    return url.href;
  };
  return client.addresses.some((known) => known === address || (address.startsWith("http:") && withoutPort(known) === withoutPort(address)));
}

/** Tokens are for `/mcp` on this Worker only. An app that names no resource gets the same. */
function ownResource(env: Env, resource: string | null): boolean {
  return resource === null || (URL.canParse(resource) && new URL(resource).href.replace(/\/$/, "") === mcpAddress(env));
}

/**
 * Checks what an app put in the address of the connect page. `redirect` is set when the app can be told what was wrong;
 * without it the app or its return address is not to be trusted, and only the owner is told.
 */
export function readConnectRequest(env: Env, query: string): { ok: true; request: ConnectRequest } | { ok: false; error: string; redirect?: string } {
  const params = single(new URLSearchParams(query));
  if (!params) return { ok: false, error: "invalid_request" };
  const clientId = params.get("client_id") ?? "";
  const client = readClient(clientId);
  if (!client) return { ok: false, error: "invalid_client" };
  const redirectUri = params.get("redirect_uri") ?? "";
  if (!registered(client, redirectUri)) return { ok: false, error: "invalid_redirect_uri" };
  const state = params.get("state");
  if (state !== null && state.length > STATE_MAX) return { ok: false, error: "invalid_request" };
  const back = (error: string) => ({ ok: false as const, error, redirect: returnTo(env, { redirectUri, state }, { error }) });
  if (params.get("response_type") !== "code") return back("unsupported_response_type");
  const challenge = params.get("code_challenge") ?? "";
  if (params.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) return back("invalid_request");
  if (!ownResource(env, params.get("resource"))) return back("invalid_target");
  const asked = scopesOf((params.get("scope") ?? "").split(" ").join(","));
  return { ok: true, request: { client, clientId, redirectUri, challenge, state, scopes: asked.length ? asked : [...AGENT_SCOPES] } };
}

/** Back to the app, with its `state` and with this Worker named, so an app that uses several servers can tell them apart. */
export function returnTo(env: Env, request: Pick<ConnectRequest, "redirectUri" | "state">, result: { code: string } | { error: string }): string {
  const url = new URL(request.redirectUri);
  for (const [name, value] of Object.entries(result)) url.searchParams.set(name, value);
  if (request.state !== null) url.searchParams.set("state", request.state);
  url.searchParams.set("iss", env.OPERATOR_ORIGIN);
  return url.href;
}

/** The name to offer for the agent: the app's own, when it can be said aloud. */
export function suggestedName(client: AgentClient): string {
  return wordsToSpeak(client.name, AGENT_LIMITS.nameMax) ?? "";
}

/** The agent that approving would give a new sign-in: same app, same name. */
export function agentFor(env: Env, clientId: string, name: string): Promise<{ agent_id: string } | null> {
  return secretHash(clientId).then((hash) =>
    env.CONFIG_DB.prepare("SELECT agent_id FROM personal_agent WHERE client_hash = ? AND name = ? COLLATE NOCASE AND revoked_at IS NULL").bind(hash, name).first<{ agent_id: string }>(),
  );
}

/** The owner said yes: a code for the app to trade. The agent is made when it does. */
export async function approve(env: Env, request: ConnectRequest, grant: GrantInput, operatorId: string, now = Date.now()): Promise<string> {
  const code = `llp_code_${randomHex(32)}`;
  const { clientId, redirectUri, challenge } = request;
  const detail: Approved = { clientId, redirectUri, challenge, operatorId, grant };
  await env.CONFIG_DB.prepare("INSERT INTO agent_token (token_hash, kind, detail_json, expires_at) VALUES (?, 'code', ?, ?)")
    .bind(await secretHash(code), JSON.stringify(detail), now + CODE_MS)
    .run();
  return code;
}

type Traded = { access_token: string; token_type: "Bearer"; expires_in: number; refresh_token: string; scope: string } | { error: string };

async function trade(env: Env, form: URLSearchParams, deps: SignInDeps): Promise<Traded> {
  const clientId = form.get("client_id") ?? "";
  if (!readClient(clientId)) return { error: "invalid_client" };
  if (!ownResource(env, form.get("resource"))) return { error: "invalid_target" };
  if (form.get("grant_type") === "authorization_code") return tradeCode(env, form, clientId, deps);
  if (form.get("grant_type") === "refresh_token") return tradeRefresh(env, form, clientId, deps);
  return { error: "unsupported_grant_type" };
}

async function tradeCode(env: Env, form: URLSearchParams, clientId: string, deps: SignInDeps): Promise<Traded> {
  const now = Date.now();
  const hash = await secretHash(form.get("code") ?? "");
  // Taken before anything about it is checked, so a code gets one try, right or wrong.
  const taken = await env.CONFIG_DB.prepare("UPDATE agent_token SET used_at = ?2 WHERE token_hash = ?1 AND kind = 'code' AND used_at IS NULL AND expires_at > ?2 RETURNING detail_json")
    .bind(hash, now)
    .first<{ detail_json: string }>();
  if (!taken) {
    const used = await env.CONFIG_DB.prepare("SELECT agent_id FROM agent_token WHERE token_hash = ? AND kind = 'code' AND agent_id IS NOT NULL").bind(hash).first<{ agent_id: string }>();
    if (used) await signOut(env, used.agent_id, deps);
    return { error: "invalid_grant" };
  }
  const approved = JSON.parse(taken.detail_json) as Approved;
  const verifier = form.get("code_verifier") ?? "";
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || base64Url(digest) !== approved.challenge) return { error: "invalid_grant" };
  if (approved.clientId !== clientId || (form.get("redirect_uri") ?? approved.redirectUri) !== approved.redirectUri) return { error: "invalid_grant" };
  const agentId = await saveAgent(env, approved, now);
  if (!agentId) return { error: "invalid_grant" };
  await env.CONFIG_DB.prepare("UPDATE agent_token SET agent_id = ?, detail_json = NULL WHERE token_hash = ?").bind(agentId, hash).run();
  await deps.note(env, "personal_agent_connected");
  return issue(env, agentId, approved.grant.scopes, now);
}

/** Makes the agent the owner approved, or gives the one this app already has under that name its new grant. */
async function saveAgent(env: Env, approved: Approved, now: number): Promise<string | null> {
  const { clientId, grant, operatorId } = approved;
  const existing = await agentFor(env, clientId, grant.name);
  const client = { hash: await secretHash(clientId), name: readClient(clientId)?.name ?? "" };
  if (!existing) return insertAgent(env, grant, operatorId, { hash: `none:${randomHex(16)}`, hint: "" }, client, now);
  const agentId = existing.agent_id;
  // A pause stays: someone in the house asked for it, and signing in again must not undo that.
  await env.CONFIG_DB.batch([
    env.CONFIG_DB.prepare("UPDATE personal_agent SET scopes = ?, share_answers = ?, expires_at = ? WHERE agent_id = ? AND revoked_at IS NULL").bind(grant.scopes.join(","), grant.shareAnswers ? 1 : 0, now + grant.days * DAY_MS, agentId),
    env.CONFIG_DB.prepare("DELETE FROM personal_agent_phone WHERE agent_id = ?").bind(agentId),
    ...grant.kitIds.map((kitId) => env.CONFIG_DB.prepare("INSERT INTO personal_agent_phone (agent_id, kit_id) VALUES (?, ?)").bind(agentId, kitId)),
    env.CONFIG_DB.prepare("DELETE FROM agent_token WHERE agent_id = ?").bind(agentId),
  ]);
  return agentId;
}

/** Stores a new agent and its phones. Null when the owner already has as many as the Worker allows. */
export async function insertAgent(env: Env, input: GrantInput, operatorId: string, token: { hash: string; hint: string }, client: { hash: string; name: string } | null, now = Date.now()): Promise<string | null> {
  const agentId = `agt_${randomHex(8)}`;
  // One statement checks the limit and inserts, so two adds at once cannot both take the last place.
  const [inserted] = await env.CONFIG_DB.batch([
    env.CONFIG_DB.prepare(
      `INSERT INTO personal_agent (agent_id, name, token_hash, token_hint, scopes, share_answers, rings_per_hour, rings_per_day, created_at, created_by, expires_at, client_hash, client_name)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM personal_agent WHERE revoked_at IS NULL) < ?`,
    ).bind(
      agentId,
      input.name,
      token.hash,
      token.hint,
      input.scopes.join(","),
      input.shareAnswers ? 1 : 0,
      input.ringsPerHour,
      input.ringsPerDay,
      now,
      operatorId,
      now + input.days * DAY_MS,
      client?.hash ?? null,
      client?.name ?? null,
      AGENT_LIMITS.maxAgents,
    ),
    ...input.kitIds.map((kitId) =>
      env.CONFIG_DB.prepare("INSERT INTO personal_agent_phone (agent_id, kit_id) SELECT ?1, ?2 WHERE EXISTS (SELECT 1 FROM personal_agent WHERE agent_id = ?1)").bind(agentId, kitId),
    ),
  ]);
  return (inserted?.meta.changes ?? 0) === 1 ? agentId : null;
}

async function tradeRefresh(env: Env, form: URLSearchParams, clientId: string, deps: SignInDeps): Promise<Traded> {
  const now = Date.now();
  const hash = await secretHash(form.get("refresh_token") ?? "");
  const agent = await env.CONFIG_DB.prepare(
    `SELECT a.agent_id, a.scopes FROM agent_token t JOIN personal_agent a ON a.agent_id = t.agent_id
     WHERE t.token_hash = ? AND t.kind = 'refresh' AND t.expires_at > ? AND a.client_hash = ? AND a.revoked_at IS NULL AND a.expires_at > ?`,
  )
    .bind(hash, now, await secretHash(clientId), now)
    .first<{ agent_id: string; scopes: string }>();
  if (!agent) return { error: "invalid_grant" };
  const taken = await env.CONFIG_DB.prepare("UPDATE agent_token SET used_at = COALESCE(used_at, ?2), expires_at = MIN(expires_at, ?3) WHERE token_hash = ?1 RETURNING used_at")
    .bind(hash, now, now + TRADED_MS)
    .first<{ used_at: number }>();
  if (!taken) return { error: "invalid_grant" };
  if (now - taken.used_at > RETRY_MS) {
    // Its owner has moved on to a newer one, so two parties hold this grant. Neither keeps it: the real one signs in again.
    await signOut(env, agent.agent_id, deps);
    return { error: "invalid_grant" };
  }
  // An agent in use stays signed in. One left alone runs out like a pasted token.
  await env.CONFIG_DB.prepare("UPDATE personal_agent SET expires_at = MAX(expires_at, ?) WHERE agent_id = ? AND revoked_at IS NULL")
    .bind(now + AGENT_LIMITS.tokenDays.default * DAY_MS, agent.agent_id)
    .run();
  return issue(env, agent.agent_id, scopesOf(agent.scopes), now);
}

async function issue(env: Env, agentId: string, scopes: readonly string[], now: number): Promise<Traded> {
  const access = `llp_access_${randomHex(32)}`;
  const refresh = `llp_refresh_${randomHex(32)}`;
  const insert = env.CONFIG_DB.prepare("INSERT INTO agent_token (token_hash, kind, agent_id, expires_at) VALUES (?, ?, ?, ?)");
  await env.CONFIG_DB.batch([insert.bind(await secretHash(access), "access", agentId, now + ACCESS_MS), insert.bind(await secretHash(refresh), "refresh", agentId, now + REFRESH_MS)]);
  return { access_token: access, token_type: "Bearer", expires_in: ACCESS_MS / 1000, refresh_token: refresh, scope: scopes.join(" ") };
}

/** Ends every sign-in of this agent. The owner's grant stays, for the agent to sign in to again. */
async function signOut(env: Env, agentId: string, deps: SignInDeps): Promise<void> {
  await env.CONFIG_DB.prepare("DELETE FROM agent_token WHERE agent_id = ?").bind(agentId).run();
  await deps.note(env, "personal_agent_signed_out");
}
