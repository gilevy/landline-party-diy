import { randomHex } from "../http/passwords";
import { ANSWER_TEXT_MAX, tidyTranscript } from "../speech/answer";
import { ttsConfigured } from "../speech/tts";
import { AGENT_ACTIVE, agentPhones, claimRequest, earlierResult, refused, releaseRequest, withoutDigitRuns, wordsToSpeak, type PersonalAgent, type Refused } from "./grants";

/**
 * Messages between a personal agent and the household. One for the household waits until the next pick-up of its phone
 * and is spoken before the phone's own flow; one for the agent waits until the agent asks for it. Nothing here rings.
 */

export const MESSAGE_TEXT_MAX = 500;
/** Messages one agent may have waiting on one phone. */
export const MESSAGES_WAITING_MAX = 5;
/** Messages spoken at one pick-up, oldest first. The rest wait for the next. */
export const MESSAGES_PER_PICKUP = 3;
const INBOX_PAGE = 20;

export interface HouseholdMessage {
  message_id: string;
  phone: string;
  left_at: string;
  household_speech: string;
}

export async function leaveMessage(
  env: Env,
  agent: PersonalAgent,
  input: { phone: string; text: string; requestId: string },
  now = Date.now(),
): Promise<{ ok: true; messageId: string } | Refused> {
  const earlier = await earlierResult(env, agent.agentId, input.requestId, now);
  if (earlier) return madeMessage(earlier);
  const text = wordsToSpeak(input.text, MESSAGE_TEXT_MAX);
  if (text === null) return refused("invalid_text", `Text must be 1 to ${MESSAGE_TEXT_MAX} characters of plain words, with no links.`);
  if (!(await agentPhones(env, agent, now)).some((phone) => phone.kitId === input.phone)) {
    return refused("phone_not_available", "This agent cannot reach that phone. Use an id from list_phones.");
  }
  if (!ttsConfigured(env)) return refused("not_configured", "This household's phones cannot speak: the owner has not set up speech.");
  const messageId = `msg_${randomHex(16)}`;
  await env.CONFIG_DB.batch([
    claimRequest(env, agent.agentId, input.requestId, messageId, now),
    env.CONFIG_DB.prepare(
      `INSERT INTO agent_message (message_id, agent_id, kit_id, direction, body, created_at)
       SELECT ?2, ?1, ?3, 'to_household', ?4, ?5
       WHERE EXISTS (SELECT 1 FROM agent_request WHERE result_id = ?2) AND ${AGENT_ACTIVE}
         AND (SELECT COUNT(*) FROM agent_message WHERE agent_id = ?1 AND kit_id = ?3 AND direction = 'to_household') < ?6`,
    ).bind(agent.agentId, messageId, input.phone, text, now, MESSAGES_WAITING_MAX),
    releaseRequest(env, "agent_message", messageId),
  ]);
  // The other copy of this request may have got there first; otherwise nothing holds the id.
  const made = await earlierResult(env, agent.agentId, input.requestId, now);
  if (made) return madeMessage(made);
  return refused("queue_full", `${MESSAGES_WAITING_MAX} messages are already waiting on that phone. They play when someone picks it up.`);
}

function madeMessage(id: string): { ok: true; messageId: string } | Refused {
  return id.startsWith("msg_") ? { ok: true, messageId: id } : refused("request_id_used", "That request_id was used for a call. Choose a new one.");
}

/** Queues an answer to one message the household left, for the phone it came from. */
export async function replyToMessage(
  env: Env,
  agent: PersonalAgent,
  input: { messageId: string; text: string; requestId: string },
  now = Date.now(),
): Promise<{ ok: true; messageId: string } | Refused> {
  const earlier = await earlierResult(env, agent.agentId, input.requestId, now);
  if (earlier) return madeMessage(earlier);
  const row = await env.CONFIG_DB.prepare("SELECT kit_id FROM agent_message WHERE message_id = ? AND agent_id = ? AND direction = 'to_agent'")
    .bind(input.messageId, agent.agentId)
    .first<{ kit_id: string }>();
  if (!row) return refused("message_not_found", "No message with that id. Use one from get_messages.");
  return leaveMessage(env, agent, { phone: row.kit_id, text: input.text, requestId: input.requestId }, now);
}

/** What the household left for this agent after `after`, oldest first. Reading one starts its 7 days. */
export async function readInbox(env: Env, agent: PersonalAgent, after: number, now = Date.now()): Promise<{ messages: HouseholdMessage[]; nextCursor: string }> {
  const rows = await env.CONFIG_DB.prepare(
    "SELECT seq, message_id, kit_id, body, created_at FROM agent_message WHERE agent_id = ? AND direction = 'to_agent' AND seq > ? ORDER BY seq LIMIT ?",
  )
    .bind(agent.agentId, after, INBOX_PAGE)
    .all<{ seq: number; message_id: string; kit_id: string; body: string; created_at: number }>();
  const last = rows.results.at(-1)?.seq ?? after;
  if (rows.results.length > 0) {
    await env.CONFIG_DB.prepare("UPDATE agent_message SET read_at = ? WHERE agent_id = ? AND direction = 'to_agent' AND read_at IS NULL AND seq > ? AND seq <= ?")
      .bind(now, agent.agentId, after, last)
      .run();
  }
  return {
    messages: rows.results.map((row) => ({
      message_id: row.message_id,
      phone: row.kit_id,
      left_at: new Date(row.created_at).toISOString(),
      household_speech: row.body,
    })),
    nextCursor: String(last),
  };
}

/**
 * Puts a household message in an agent's inbox: what someone said on a phone (agents/handset.ts), or the owner's own
 * words from their route. Null when the words are empty or too long, or the agent was revoked meanwhile.
 */
export async function addToInbox(env: Env, agentId: string, kitId: string, raw: string, now = Date.now()): Promise<string | null> {
  const text = tidyTranscript(raw);
  if (text === null || [...raw.trim()].length > ANSWER_TEXT_MAX) return null;
  const messageId = `msg_${randomHex(16)}`;
  const added = await env.CONFIG_DB.prepare(
    `INSERT INTO agent_message (message_id, agent_id, kit_id, direction, body, created_at)
     SELECT ?1, ?2, ?3, 'to_agent', ?4, ?5 WHERE EXISTS (SELECT 1 FROM personal_agent WHERE agent_id = ?2 AND revoked_at IS NULL)`,
  )
    .bind(messageId, agentId, kitId, withoutDigitRuns(text), now)
    .run();
  return (added.meta.changes ?? 0) === 1 ? messageId : null;
}

export interface WaitingMessage {
  /** The message, or the agent whose access has expired, when these words only say so. */
  id: string;
  /** Spoken in order: the Worker's own words naming the agent, then the agent's. */
  words: string[];
}

/**
 * What to speak at this pick-up. The messages of an agent whose access has expired stay where they are, in case the owner
 * renews it, and the person is told so once. Never throws: a call goes on without its messages.
 */
export async function waitingMessages(env: Env, kitId: string, now = Date.now()): Promise<WaitingMessage[]> {
  const from = `FROM agent_message m
       JOIN personal_agent a ON a.agent_id = m.agent_id AND a.revoked_at IS NULL AND a.paused_at IS NULL
       JOIN personal_agent_phone p ON p.agent_id = m.agent_id AND p.kit_id = m.kit_id
       JOIN agent_phone_setting s ON s.kit_id = m.kit_id AND s.access <> 'off'
       WHERE m.kit_id = ?1 AND m.direction = 'to_household'`;
  try {
    const [waiting, expired] = await env.CONFIG_DB.batch<{ id: string; name: string; body: string }>([
      env.CONFIG_DB.prepare(`SELECT m.message_id AS id, a.name, m.body ${from} AND a.expires_at > ?2 ORDER BY m.seq LIMIT ?3`).bind(kitId, now, MESSAGES_PER_PICKUP),
      env.CONFIG_DB.prepare(`SELECT DISTINCT a.agent_id AS id, a.name, '' AS body ${from} AND a.expires_at <= ?2 AND p.expiry_told_at IS NULL ORDER BY a.name LIMIT ?3`).bind(kitId, now, MESSAGES_PER_PICKUP),
    ]);
    return [
      ...(waiting?.results ?? []).map((row) => ({ id: row.id, words: [`You have a message from ${row.name}, an AI.`, row.body] })),
      ...(expired?.results ?? []).map((row) => ({ id: row.id, words: [`Messages from ${row.name}, an AI, were not played, because its access has expired.`] })),
    ];
  } catch {
    return [];
  }
}

/** The phone has played these words to the end. A message that was cut short stays, and plays again. */
export async function messagePlayed(env: Env, kitId: string, id: string): Promise<void> {
  await env.CONFIG_DB.batch([
    env.CONFIG_DB.prepare("DELETE FROM agent_message WHERE message_id = ?").bind(id),
    env.CONFIG_DB.prepare("UPDATE personal_agent_phone SET expiry_told_at = ? WHERE agent_id = ? AND kit_id = ?").bind(Date.now(), id, kitId),
  ]);
}
