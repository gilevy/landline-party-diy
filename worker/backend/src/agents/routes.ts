import { CONTRACT_REVISION, CONTRACT_VERSION } from "../../../shared/contracts/version";
import { householdTimeZone } from "../local-time";
import { callView, cancelOpenCalls, cancelPhoneCalls } from "./calls";
import { AGENT_LIMITS, AGENT_SCOPES, PHONE_ACCESS, mintAgentToken, pauseAgent, scopesOf, wordsToSpeak, type PhoneAccess } from "./grants";
import { addToInbox } from "./messages";
import { agentFor, approve, insertAgent, readConnectRequest, returnTo, suggestedName, type GrantInput } from "./sign-in";

/**
 * The owner's side of personal agents: make a grant and its token, open phones to agents, see what each agent did, and
 * pause or revoke it. Signed-in operators only, like every other setting. A token is in one reply, the one that made it.
 *
 *   GET  /v0/agents                       agents, every phone's agent settings, and the household time zone
 *   POST /v0/agents                       { name, kitIds, scopes, shareAnswers?, expiresInDays?, ringsPerHour?, ringsPerDay? }
 *   GET  /v0/agents/:id                   one agent, its calls (the ring log) and its messages
 *   POST /v0/agents/:id/pause | /resume | /revoke
 *   POST /v0/agents/:id/renew             { expiresInDays? }: the same token works for that long from now
 *   POST /v0/agents/connect               { query }: what an app that wants to sign in asks for, and the phones to choose from
 *   POST /v0/agents/connect/approve       { query, name, kitIds, scopes, shareAnswers? }: where to send the browser
 *   POST /v0/agents/connect/deny          { query }: the same, with a no
 *   POST /v0/agents/:id/messages          { kitId, text }: a household message for the agent to read
 *   POST /v0/agents/phones/:kitId         { access, from?, to?, ringsPerHour?, ringsPerDay?, shareAnswers? }
 */

const KIT_ID = /^[a-z][a-z0-9_]{1,63}$/;
const DAY_MS = 86_400_000;
const LOG_ROWS = 100;

interface AgentRouteDeps {
  operatorSession(request: Request, env: Env): Promise<{ operatorId: string } | null>;
  mutationAllowed(request: Request, env: Env): boolean;
  readBody(request: Request, max?: number): Promise<unknown>;
  json(body: unknown, status: number): Response;
  unauthorized(): Response;
  note(env: Env, name: string): Promise<void>;
}

interface AgentRow {
  agent_id: string;
  name: string;
  token_hint: string;
  scopes: string;
  share_answers: number;
  rings_per_hour: number;
  rings_per_day: number;
  created_at: number;
  expires_at: number;
  paused_at: number | null;
  revoked_at: number | null;
  client_name: string | null;
}

interface PhoneSettingRow {
  kit_id: string;
  display_name: string;
  access: PhoneAccess | null;
  from_minute: number | null;
  to_minute: number | null;
  rings_per_hour: number | null;
  rings_per_day: number | null;
  share_answers: number | null;
}

function envelope(body: Record<string, unknown>): Record<string, unknown> {
  return { contractVersion: CONTRACT_VERSION, contractRevision: CONTRACT_REVISION, ...body };
}

export async function agentsRoute(request: Request, env: Env, pathname: string, deps: AgentRouteDeps): Promise<Response> {
  const caller = await deps.operatorSession(request, env);
  if (!caller) return deps.unauthorized();
  try {
    return await agentsRouteBody(request, env, pathname, deps, caller.operatorId);
  } catch (error) {
    if (String(error).includes("no such table") || String(error).includes("no such column")) return deps.json(envelope({ error: "not_migrated" }), 503);
    throw error;
  }
}

async function agentsRouteBody(request: Request, env: Env, pathname: string, deps: AgentRouteDeps, operatorId: string): Promise<Response> {
  const reply = (body: Record<string, unknown>, status = 200) => deps.json(envelope(body), status);
  const one = /^\/v0\/agents\/(agt_[0-9a-f]{16})(\/pause|\/resume|\/revoke|\/renew|\/messages)?$/.exec(pathname);
  const agentId = one?.[1] ?? "";
  if (request.method === "GET") {
    if (pathname === "/v0/agents") {
      return reply({ agents: await listAgents(env), phones: await listPhoneSettings(env), timeZone: await householdTimeZone(env) });
    }
    const agent = one && !one[2] ? (await listAgents(env, agentId))[0] : undefined;
    return agent ? reply({ agent, ...(await agentLog(env, agentId)) }) : reply({ error: "not_found" }, 404);
  }
  if (request.method !== "POST") return reply({ error: "not_found" }, 404);
  if (!deps.mutationAllowed(request, env)) return deps.unauthorized();

  if (pathname === "/v0/agents") {
    const input = parseAgent(await deps.readBody(request, 4096));
    if (!input) return reply({ error: "invalid_agent" }, 400);
    if (!(await phonesExist(env, input.kitIds))) return reply({ error: "not_found", missing: "kit" }, 404);
    const made = await createAgent(env, input, operatorId);
    if (!made) return reply({ error: "limit_reached", max: AGENT_LIMITS.maxAgents }, 409);
    await deps.note(env, "personal_agent_created");
    return reply({ agent: (await listAgents(env, made.agentId))[0], token: made.token }, 201);
  }

  if (pathname === "/v0/agents/connect" || pathname === "/v0/agents/connect/approve" || pathname === "/v0/agents/connect/deny") {
    return await connectRoute(env, pathname, record(await deps.readBody(request, 8192)), operatorId, reply);
  }

  const phone = /^\/v0\/agents\/phones\/([^/]{1,64})$/.exec(pathname);
  if (phone) {
    const kitId = phone[1] ?? "";
    if (!KIT_ID.test(kitId) || !(await env.CONFIG_DB.prepare("SELECT 1 FROM kit WHERE kit_id = ?").bind(kitId).first())) {
      return reply({ error: "not_found", missing: "kit" }, 404);
    }
    const saved = await savePhoneSetting(env, kitId, await deps.readBody(request, 1024), operatorId);
    if (!saved) return reply({ error: "invalid_phone_setting" }, 400);
    const phoneSetting = (await listPhoneSettings(env, kitId))[0];
    if (phoneSetting?.access !== "rings") await cancelPhoneCalls(env, kitId);
    await deps.note(env, "personal_agent_phone_saved");
    return reply({ phone: phoneSetting });
  }

  if (!one?.[2] || !(await env.CONFIG_DB.prepare("SELECT 1 FROM personal_agent WHERE agent_id = ? AND revoked_at IS NULL").bind(agentId).first())) {
    return reply({ error: "not_found" }, 404);
  }
  if (one[2] === "/messages") {
    const body = record(await deps.readBody(request, 4096));
    const allowed =
      typeof body?.kitId === "string" &&
      (await env.CONFIG_DB.prepare("SELECT 1 FROM personal_agent_phone WHERE agent_id = ? AND kit_id = ?").bind(agentId, body.kitId).first());
    const messageId = allowed && typeof body?.text === "string" ? await addToInbox(env, agentId, String(body.kitId), body.text) : null;
    return messageId ? reply({ messageId }, 201) : reply({ error: "invalid_message" }, 400);
  }
  if (one[2] === "/renew") {
    const days = within(record(await deps.readBody(request, 1024))?.expiresInDays, AGENT_LIMITS.tokenDays);
    if (days === null) return reply({ error: "invalid_agent" }, 400);
    await env.CONFIG_DB.batch([
      env.CONFIG_DB.prepare("UPDATE personal_agent SET expires_at = ? WHERE agent_id = ? AND revoked_at IS NULL").bind(Date.now() + days * DAY_MS, agentId),
      env.CONFIG_DB.prepare("UPDATE personal_agent_phone SET expiry_told_at = NULL WHERE agent_id = ?").bind(agentId),
    ]);
    await deps.note(env, "personal_agent_renewed");
  } else if (one[2] === "/resume") {
    await env.CONFIG_DB.prepare("UPDATE personal_agent SET paused_at = NULL WHERE agent_id = ? AND revoked_at IS NULL").bind(agentId).run();
    await deps.note(env, "personal_agent_resumed");
  } else if (one[2] === "/pause") {
    await pauseAgent(env, agentId);
    await cancelOpenCalls(env, agentId);
    await deps.note(env, "personal_agent_paused");
  } else {
    // The token stops working with this first write, whatever happens to the calls after it.
    await env.CONFIG_DB.batch([
      env.CONFIG_DB.prepare("UPDATE personal_agent SET revoked_at = ? WHERE agent_id = ?").bind(Date.now(), agentId),
      env.CONFIG_DB.prepare("DELETE FROM agent_message WHERE agent_id = ?").bind(agentId),
      env.CONFIG_DB.prepare("DELETE FROM agent_token WHERE agent_id = ?").bind(agentId),
    ]);
    await cancelOpenCalls(env, agentId);
    await deps.note(env, "personal_agent_revoked");
  }
  return reply({ agent: (await listAgents(env, agentId))[0] });
}

async function phonesExist(env: Env, kitIds: string[]): Promise<boolean> {
  const known = await env.CONFIG_DB.prepare(`SELECT COUNT(*) AS n FROM kit WHERE kit_id IN (${kitIds.map(() => "?").join(", ")})`)
    .bind(...kitIds)
    .first<{ n: number }>();
  return known?.n === kitIds.length;
}

/** The connect page: an app sent the owner here to approve it. Everything it asked for is read again at each step. */
async function connectRoute(env: Env, pathname: string, body: Record<string, unknown> | null, operatorId: string, reply: (body: Record<string, unknown>, status?: number) => Response): Promise<Response> {
  const asked = readConnectRequest(env, typeof body?.query === "string" ? body.query : "");
  if (!asked.ok) return reply({ error: asked.error, ...(asked.redirect ? { redirect: asked.redirect } : {}) }, 400);
  const { client, clientId, redirectUri, scopes } = asked.request;
  if (pathname.endsWith("/deny")) return reply({ redirect: returnTo(env, asked.request, { error: "access_denied" }) });
  if (pathname.endsWith("/connect")) {
    const phones = await listPhoneSettings(env);
    return reply({ clientName: client.name, suggestedName: suggestedName(client), returnsTo: new URL(redirectUri).host, scopes, phones });
  }
  const input = parseAgent({ name: body?.name, kitIds: body?.kitIds, scopes: body?.scopes, shareAnswers: body?.shareAnswers });
  if (!input) return reply({ error: "invalid_agent" }, 400);
  if (!(await phonesExist(env, input.kitIds))) return reply({ error: "not_found", missing: "kit" }, 404);
  const held = await env.CONFIG_DB.prepare("SELECT COUNT(*) AS n FROM personal_agent WHERE revoked_at IS NULL").first<{ n: number }>();
  if ((held?.n ?? 0) >= AGENT_LIMITS.maxAgents && !(await agentFor(env, clientId, input.name))) return reply({ error: "limit_reached", max: AGENT_LIMITS.maxAgents }, 409);
  const code = await approve(env, asked.request, input, operatorId);
  // The page says that a phone still closed to agents opens with this. One the owner set already keeps its setting.
  const access: PhoneAccess = input.scopes.includes("ring") ? "rings" : "messages";
  const { hours, ringsPerHour, ringsPerDay } = AGENT_LIMITS;
  await env.CONFIG_DB.batch(
    input.kitIds.map((kitId) =>
      env.CONFIG_DB.prepare(
        `INSERT INTO agent_phone_setting (kit_id, access, from_minute, to_minute, rings_per_hour, rings_per_day, share_answers, updated_at, updated_by)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT (kit_id) DO UPDATE SET access = ?2, share_answers = ?7, updated_at = ?8, updated_by = ?9 WHERE access = 'off'`,
      ).bind(kitId, access, hours.from, hours.to, ringsPerHour.default, ringsPerDay.default, input.shareAnswers ? 1 : 0, Date.now(), operatorId),
    ),
  );
  return reply({ redirect: returnTo(env, asked.request, { code }) });
}

type Limits = { ringsPerHour: number; ringsPerDay: number };

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** A whole number in the limits, the default when left out, or null. */
function within(value: unknown, limits: { min: number; max: number; default: number }): number | null {
  if (value === undefined) return limits.default;
  return typeof value === "number" && Number.isInteger(value) && value >= limits.min && value <= limits.max ? value : null;
}

function ringLimits(body: Record<string, unknown>): Limits | null {
  const ringsPerHour = within(body.ringsPerHour, AGENT_LIMITS.ringsPerHour);
  const ringsPerDay = within(body.ringsPerDay, AGENT_LIMITS.ringsPerDay);
  return ringsPerHour === null || ringsPerDay === null ? null : { ringsPerHour, ringsPerDay };
}

function parseAgent(raw: unknown): GrantInput | null {
  const body = record(raw);
  if (!body || typeof body.name !== "string") return null;
  // The name is spoken on every call, so it is held to what can be said aloud.
  const name = wordsToSpeak(body.name, AGENT_LIMITS.nameMax);
  const limits = ringLimits(body);
  const days = within(body.expiresInDays, AGENT_LIMITS.tokenDays);
  const kitIds = Array.isArray(body.kitIds) ? [...new Set(body.kitIds)] : [];
  const scopes = Array.isArray(body.scopes) ? body.scopes : [];
  if (name === null || !limits || days === null) return null;
  if (kitIds.length < 1 || kitIds.length > 50 || !kitIds.every((id): id is string => typeof id === "string" && KIT_ID.test(id))) return null;
  if (scopes.length < 1 || !scopes.every((scope) => (AGENT_SCOPES as readonly unknown[]).includes(scope))) return null;
  if (body.shareAnswers !== undefined && typeof body.shareAnswers !== "boolean") return null;
  return { name, kitIds, scopes: AGENT_SCOPES.filter((scope) => scopes.includes(scope)), shareAnswers: body.shareAnswers === true, days, ...limits };
}

async function createAgent(env: Env, input: GrantInput, operatorId: string): Promise<{ agentId: string; token: string } | null> {
  const minted = await mintAgentToken();
  const agentId = await insertAgent(env, input, operatorId, minted, null);
  return agentId ? { agentId, token: minted.token } : null;
}

async function listAgents(env: Env, only?: string): Promise<Record<string, unknown>[]> {
  const rows = await env.CONFIG_DB.prepare(
    "SELECT agent_id, name, token_hint, scopes, share_answers, rings_per_hour, rings_per_day, created_at, expires_at, paused_at, revoked_at, client_name FROM personal_agent WHERE ?1 IS NULL OR agent_id = ?1 ORDER BY created_at DESC",
  )
    .bind(only ?? null)
    .all<AgentRow>();
  const phones = await env.CONFIG_DB.prepare("SELECT agent_id, kit_id FROM personal_agent_phone ORDER BY kit_id").all<{ agent_id: string; kit_id: string }>();
  const now = Date.now();
  return rows.results.map((row) => ({
    agentId: row.agent_id,
    name: row.name,
    tokenHint: row.token_hint,
    /** The app it signed in from, by that app's own account; null for a pasted token. */
    signedInFrom: row.client_name,
    kitIds: phones.results.filter((phone) => phone.agent_id === row.agent_id).map((phone) => phone.kit_id),
    scopes: scopesOf(row.scopes),
    shareAnswers: row.share_answers === 1,
    ringsPerHour: row.rings_per_hour,
    ringsPerDay: row.rings_per_day,
    createdAt: new Date(row.created_at).toISOString(),
    expiresAt: new Date(row.expires_at).toISOString(),
    state: row.revoked_at !== null ? "revoked" : row.expires_at <= now ? "expired" : row.paused_at !== null ? "paused" : "active",
  }));
}

/** The ring log and the messages still held, newest first. The owner sees everything the agent sent or was sent. */
async function agentLog(env: Env, agentId: string): Promise<Record<string, unknown>> {
  const calls = await env.CONFIG_DB.prepare("SELECT * FROM agent_call WHERE agent_id = ? ORDER BY placed_at DESC LIMIT ?")
    .bind(agentId, LOG_ROWS)
    .all<Parameters<typeof callView>[0]>();
  const messages = await env.CONFIG_DB.prepare("SELECT message_id, kit_id, direction, body, created_at FROM agent_message WHERE agent_id = ? ORDER BY seq DESC LIMIT ?")
    .bind(agentId, LOG_ROWS)
    .all<{ message_id: string; kit_id: string; direction: string; body: string; created_at: number }>();
  return {
    calls: calls.results.map((row) => ({ ...callView(row), reason: row.reason, question: row.question, brief: row.brief ?? null })),
    messages: messages.results.map((row) => ({
      messageId: row.message_id,
      kitId: row.kit_id,
      to: row.direction === "to_agent" ? "agent" : "household",
      text: row.body,
      createdAt: new Date(row.created_at).toISOString(),
    })),
  };
}

function clock(minute: number): string {
  return `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
}

function minuteOf(value: unknown, fallback: number): number | null {
  if (value === undefined) return fallback;
  const match = typeof value === "string" ? /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value) : null;
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

async function listPhoneSettings(env: Env, only?: string): Promise<Record<string, unknown>[]> {
  const rows = await env.CONFIG_DB.prepare(
    `SELECT k.kit_id, k.display_name, s.access, s.from_minute, s.to_minute, s.rings_per_hour, s.rings_per_day, s.share_answers
     FROM kit k LEFT JOIN agent_phone_setting s ON s.kit_id = k.kit_id WHERE ?1 IS NULL OR k.kit_id = ?1 ORDER BY k.display_name, k.kit_id`,
  )
    .bind(only ?? null)
    .all<PhoneSettingRow>();
  return rows.results.map((row) => ({
    kitId: row.kit_id,
    name: row.display_name,
    access: row.access ?? "off",
    from: clock(row.from_minute ?? AGENT_LIMITS.hours.from),
    to: clock(row.to_minute ?? AGENT_LIMITS.hours.to),
    ringsPerHour: row.rings_per_hour ?? AGENT_LIMITS.ringsPerHour.default,
    ringsPerDay: row.rings_per_day ?? AGENT_LIMITS.ringsPerDay.default,
    shareAnswers: row.share_answers === 1,
  }));
}

/** Saves the whole setting: a field left out goes back to its default. False when any of it is not valid. */
async function savePhoneSetting(env: Env, kitId: string, raw: unknown, operatorId: string): Promise<boolean> {
  const body = record(raw);
  if (!body || !(PHONE_ACCESS as readonly unknown[]).includes(body.access)) return false;
  if (body.shareAnswers !== undefined && typeof body.shareAnswers !== "boolean") return false;
  const limits = ringLimits(body);
  const from = minuteOf(body.from, AGENT_LIMITS.hours.from);
  const to = minuteOf(body.to, AGENT_LIMITS.hours.to);
  if (!limits || from === null || to === null || from === to) return false;
  await env.CONFIG_DB.prepare(
    `INSERT INTO agent_phone_setting (kit_id, access, from_minute, to_minute, rings_per_hour, rings_per_day, share_answers, updated_at, updated_by)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
     ON CONFLICT (kit_id) DO UPDATE SET access = ?2, from_minute = ?3, to_minute = ?4, rings_per_hour = ?5, rings_per_day = ?6, share_answers = ?7, updated_at = ?8, updated_by = ?9`,
  )
    .bind(kitId, body.access, from, to, limits.ringsPerHour, limits.ringsPerDay, body.shareAnswers === true ? 1 : 0, Date.now(), operatorId)
    .run();
  return true;
}
