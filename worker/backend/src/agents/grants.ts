import { sha256Hex } from "../../../shared/contracts/auth";
import { speechText } from "../../../shared/schema/flow";
import { randomHex } from "../http/passwords";
import { householdTimeZone, localParts } from "../local-time";

/**
 * Personal agents: someone's own assistant (Claude, say) that connects to this Worker over MCP. The owner makes a grant
 * for each, naming its phones and what it may do, and separately opens each phone to agents. Both must allow a thing for
 * it to happen. "Agent" elsewhere in the Worker means a flow's Talk to AI step; everything here says personal agent, or
 * lives in this directory.
 */

export const AGENT_SCOPES = ["messages", "ring"] as const;
export type AgentScope = (typeof AGENT_SCOPES)[number];

export const PHONE_ACCESS = ["off", "messages", "rings"] as const;
export type PhoneAccess = (typeof PHONE_ACCESS)[number];

export const AGENT_LIMITS = {
  maxAgents: 20,
  nameMax: 40,
  tokenDays: { min: 1, max: 365, default: 90 },
  ringsPerHour: { min: 1, max: 20, default: 3 },
  ringsPerDay: { min: 1, max: 100, default: 10 },
  /** Household time, in minutes: 09:00 to 20:00. */
  hours: { from: 9 * 60, to: 20 * 60 },
} as const;

const DAY_MS = 86_400_000;
export const AGENT_RECORD_MS = 30 * DAY_MS;
const READ_MESSAGE_MS = 7 * DAY_MS;
export const REQUEST_REPEAT_MS = DAY_MS;

/** Fixed, so a leaked token can be recognized by a secret scanner. */
export const AGENT_TOKEN_PREFIX = "llp_agent_";
/** A token the owner pasted, or one the agent got by signing in (sign-in.ts). */
const AGENT_TOKEN = /^llp_(agent|access)_[0-9a-f]{64}$/;

export interface PersonalAgent {
  agentId: string;
  name: string;
  scopes: AgentScope[];
  shareAnswers: boolean;
  ringsPerHour: number;
  ringsPerDay: number;
  paused: boolean;
}

export interface AgentPhone {
  kitId: string;
  name: string;
  room: string;
  access: Exclude<PhoneAccess, "off">;
  /** Whether a ring is allowed at this moment, by the phone's hours. */
  inHours: boolean;
  ringsPerHour: number;
  ringsPerDay: number;
  /** Spoken answers are sent to this agent from this phone: both the phone and the agent share them. */
  sharesAnswers: boolean;
}

/** A refusal the agent is told about, as a stable code and a sentence it can act on. */
export type Refused = { ok: false; error: string; message: string };

export function refused(error: string, message: string): Refused {
  return { ok: false, error, message };
}

/** Hashed apart from every other credential, as a paired computer's token is. */
export function secretHash(token: string): Promise<string> {
  return sha256Hex(`agent:${token}`);
}

export async function mintAgentToken(): Promise<{ token: string; hash: string; hint: string }> {
  const token = `${AGENT_TOKEN_PREFIX}${randomHex(32)}`;
  return { token, hash: await secretHash(token), hint: token.slice(-4) };
}

/** The agent an `Authorization: Bearer` header belongs to; null for a missing, unknown, expired or revoked token. */
export async function agentForBearer(env: Env, header: string | null, now = Date.now()): Promise<PersonalAgent | null> {
  const token = /^Bearer +(\S+)$/i.exec(header ?? "")?.[1] ?? "";
  if (!AGENT_TOKEN.test(token)) return null;
  const which = token.startsWith("llp_access_") ? "agent_id = (SELECT agent_id FROM agent_token WHERE token_hash = ?1 AND kind = 'access' AND expires_at > ?2)" : "token_hash = ?1";
  const row = await env.CONFIG_DB.prepare(
    `SELECT agent_id, name, scopes, share_answers, rings_per_hour, rings_per_day, paused_at
     FROM personal_agent WHERE ${which} AND revoked_at IS NULL AND expires_at > ?2`,
  )
    .bind(await secretHash(token), now)
    .first<{ agent_id: string; name: string; scopes: string; share_answers: number; rings_per_hour: number; rings_per_day: number; paused_at: number | null }>();
  if (!row) return null;
  return {
    agentId: row.agent_id,
    name: row.name,
    scopes: scopesOf(row.scopes),
    shareAnswers: row.share_answers === 1,
    ringsPerHour: row.rings_per_hour,
    ringsPerDay: row.rings_per_day,
    paused: row.paused_at !== null,
  };
}

export function scopesOf(stored: string): AgentScope[] {
  return AGENT_SCOPES.filter((scope) => stored.split(",").includes(scope));
}

/** Whether a minute of the day is inside the hours. `from` later than `to` runs over midnight. */
export function withinHours(minute: number, from: number, to: number): boolean {
  return from <= to ? minute >= from && minute < to : minute >= from || minute < to;
}

/** The phones this agent may reach: named in its grant, and opened to agents. In name order. */
export async function agentPhones(env: Env, agent: PersonalAgent, now = Date.now()): Promise<AgentPhone[]> {
  const rows = await env.CONFIG_DB.prepare(
    `SELECT k.kit_id, k.display_name, g.display_name AS room, s.access, s.from_minute, s.to_minute, s.rings_per_hour, s.rings_per_day, s.share_answers
     FROM personal_agent_phone p
     JOIN kit k ON k.kit_id = p.kit_id
     JOIN agent_phone_setting s ON s.kit_id = p.kit_id AND s.access <> 'off'
     LEFT JOIN kit_group g ON g.group_id = k.group_id
     WHERE p.agent_id = ? ORDER BY k.display_name, k.kit_id`,
  )
    .bind(agent.agentId)
    .all<{
      kit_id: string;
      display_name: string;
      room: string | null;
      access: "messages" | "rings";
      from_minute: number;
      to_minute: number;
      rings_per_hour: number;
      rings_per_day: number;
      share_answers: number;
    }>();
  const local = localParts(now, await householdTimeZone(env));
  const minute = local.hour * 60 + local.minute;
  return rows.results.map((row) => ({
    kitId: row.kit_id,
    name: row.display_name,
    room: row.room ?? "",
    access: row.access,
    inHours: withinHours(minute, row.from_minute, row.to_minute),
    ringsPerHour: row.rings_per_hour,
    ringsPerDay: row.rings_per_day,
    sharesAnswers: agent.shareAnswers && row.share_answers === 1,
  }));
}

/** Someone said "stop calling": nothing this agent asks for rings or plays until the owner resumes it. */
export async function pauseAgent(env: Env, agentId: string, now = Date.now()): Promise<boolean> {
  const result = await env.CONFIG_DB.prepare("UPDATE personal_agent SET paused_at = COALESCE(paused_at, ?) WHERE agent_id = ? AND revoked_at IS NULL")
    .bind(now, agentId)
    .run();
  return (result.meta.changes ?? 0) === 1;
}

/** What an earlier request with this id made, if it was within a day. */
export async function earlierResult(env: Env, agentId: string, requestId: string, now: number): Promise<string | null> {
  const row = await env.CONFIG_DB.prepare("SELECT result_id FROM agent_request WHERE agent_id = ? AND request_id = ? AND created_at > ?")
    .bind(agentId, requestId, now - REQUEST_REPEAT_MS)
    .first<{ result_id: string }>();
  return row?.result_id ?? null;
}

/**
 * Takes `requestId` for `resultId`, unless a request within a day already has it. Run it first in the batch (one
 * transaction) that makes the result, and `releaseRequest` last, so of two copies of a request only one makes anything.
 */
export function claimRequest(env: Env, agentId: string, requestId: string, resultId: string, now: number): D1PreparedStatement {
  return env.CONFIG_DB.prepare(
    `INSERT INTO agent_request (agent_id, request_id, result_id, created_at) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT (agent_id, request_id) DO UPDATE SET result_id = ?3, created_at = ?4 WHERE agent_request.created_at <= ?5`,
  ).bind(agentId, requestId, resultId, now, now - REQUEST_REPEAT_MS);
}

/** Gives the id back when nothing was made (a ring over its budget), so the agent can try it again later. */
export function releaseRequest(env: Env, table: "agent_call" | "agent_message", resultId: string): D1PreparedStatement {
  const column = table === "agent_call" ? "call_id" : "message_id";
  return env.CONFIG_DB.prepare(`DELETE FROM agent_request WHERE result_id = ?1 AND NOT EXISTS (SELECT 1 FROM ${table} WHERE ${column} = ?1)`).bind(resultId);
}

/** SQL that is true while the agent in `?1` may still act: its grant can be paused or revoked during a request. */
export const AGENT_ACTIVE = "EXISTS (SELECT 1 FROM personal_agent WHERE agent_id = ?1 AND revoked_at IS NULL AND paused_at IS NULL)";

/** An agent's words made fit to speak: one line, within `max` characters, no links or control characters. */
export function wordsToSpeak(raw: string, max: number): string | null {
  const text = speechText(raw.replace(/\s+/g, " "));
  return text !== undefined && [...text].length <= max ? text : null;
}

/** Whether a question asks for a secret. A rough check on plain wording; the household is still told never to answer one. */
export function asksForSecret(text: string): boolean {
  return /\b(your (secret )?codes?|numbers? on (your|the) (\w+ )?card|pins?|pin codes?|pass ?codes?|pass ?words?|cvv|cvc|(security|verification|access|door|alarm|gate) codes?|(social security|card|account) numbers?)\b/i.test(text);
}

const TEENS = "ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen";
const TENS = "twenty|thirty|forty|fourty|fifty|sixty|seventy|eighty|ninety";
const UNITS = "one|two|three|four|five|six|seven|eight|nine";
const NUMBER = new RegExp(`\\p{Nd}|\\b(?:(?:${TENS})[\\s-]*(?:${UNITS})|${TEENS}|${TENS}|${UNITS}|zero|oh)\\b`, "giu");
/** What may stand between two numbers of one code: marks, and the small words people join them with. */
const BETWEEN = /^(?:[^\p{L}\p{Nd}]|\b(?:and|then|next|after|that|dash|hyphen|slash|dot|point|space|comma|hundred|thousand|double|triple|uh|um)\b)*$/iu;
const DIGITS_MAX = 3;

/**
 * What a person said, before it is stored for an agent: numbers that together have four or more digits, as figures or as
 * words, are taken out ("48/213", "forty-eight, then two thirteen"). A PIN has five. It costs years and phone numbers
 * too, which is the safer mistake. Best effort: digits said far apart, or in another language, get by.
 */
export function withoutDigitRuns(text: string): string {
  const runs: { from: number; to: number; digits: number }[] = [];
  for (const match of text.matchAll(NUMBER)) {
    const from = match.index;
    const to = from + match[0].length;
    const digits = new RegExp(`^(?:${TEENS}|${TENS})`, "i").test(match[0]) ? 2 : 1;
    const run = runs.at(-1);
    if (run && BETWEEN.test(text.slice(run.to, from))) {
      run.to = to;
      run.digits += digits;
    } else runs.push({ from, to, digits });
  }
  let out = text;
  for (const run of runs.reverse()) if (run.digits > DIGITS_MAX) out = `${out.slice(0, run.from)}[digits removed]${out.slice(run.to)}`;
  return out;
}

/** Deletes what has passed its time. One batch, from the per-minute cron once an hour. */
export async function sweepAgentRecords(env: Env, now = Date.now()): Promise<void> {
  try {
    await env.CONFIG_DB.batch([
      env.CONFIG_DB.prepare("DELETE FROM agent_call WHERE placed_at <= ?").bind(now - AGENT_RECORD_MS),
      env.CONFIG_DB.prepare("DELETE FROM agent_message WHERE created_at <= ? OR read_at <= ?").bind(now - AGENT_RECORD_MS, now - READ_MESSAGE_MS),
      env.CONFIG_DB.prepare("DELETE FROM agent_request WHERE created_at <= ?").bind(now - REQUEST_REPEAT_MS),
    ]);
    await env.CONFIG_DB.prepare("DELETE FROM agent_token WHERE expires_at <= ?").bind(now).run();
  } catch {
    // Not migrated yet, or the database is away: the next hour tries again.
  }
}
