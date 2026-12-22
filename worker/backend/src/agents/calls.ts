import { FLOW_SCHEMA_VERSION, type FlowRevision, type GatherStep } from "../../../shared/contracts/flow";
import { RING_TIMEOUT_MS } from "../../../shared/contracts/group";
import { randomHex } from "../http/passwords";
import { recordOperational } from "../retention";
import type { DtmfListener, VoiceListener } from "../speech/answer";
import { ttsConfigured } from "../speech/tts";
import {
  AGENT_ACTIVE,
  agentPhones,
  asksForSecret,
  claimRequest,
  earlierResult,
  refused,
  releaseRequest,
  withoutDigitRuns,
  wordsToSpeak,
  type PersonalAgent,
  type Refused,
} from "./grants";

/**
 * A personal agent's call: it rings one phone, says who is calling in the Worker's own fixed words, waits for the person
 * to accept, asks one question and hangs up. The Worker runs all of it, with no AI voice and no computer actions.
 *
 * This file holds the call's record, its words and how an answer is read. `do/device-link.ts` rings the phone and runs
 * the call, as it does for an alarm.
 */

export const QUESTION_MAX = 300;
export const REASON_MAX = 120;
export const CHOICE_MAX = 35;
export const CHOICES_MAX = 9;
const DEFAULT_REASON = "one question";
const ACCEPT_WAIT_MS = 12_000;
const ANSWER_WAIT_MS = 20_000;
/** An open record older than these was lost (the Worker restarted mid-call), and is shown as over. */
const RING_LOST_MS = RING_TIMEOUT_MS + 15_000;
const CALL_LOST_MS = 10 * 60_000;
const HOUR_MS = 3_600_000;

export type CallStatus = "ringing" | "answered" | "no_answer" | "busy" | "offline" | "declined" | "ended";
/** Why a call that rang is over. `hung_up`: the person put the phone down. `stopped`: they said "stop calling". */
export type CallEnd = "completed" | "no_answer_given" | "hung_up" | "stopped" | "cancelled" | "failed";

interface CallRow {
  call_id: string;
  agent_id: string;
  kit_id: string;
  reason: string;
  question: string;
  choices_json: string;
  status: CallStatus;
  end_reason: CallEnd | null;
  answer_key: string | null;
  answer_text: string | null;
  answer_withheld: number;
  placed_at: number;
  answered_at: number | null;
  ended_at: number | null;
}

export interface CallView {
  call_id: string;
  phone: string;
  status: CallStatus;
  end_reason: CallEnd | null;
  placed_at: string;
  answered_at: string | null;
  ended_at: string | null;
  /** The key pressed and the choice it stands for, or null when no key was. */
  answer: { key: string; choice: string | null } | null;
  /** The words of a spoken answer, when the owner shares them. */
  household_speech: string | null;
  /** They answered aloud, and the owner does not share spoken answers with this agent. */
  spoken_answer_withheld: boolean;
}

/** The call an answered ring turns into. Kept in memory for the call; the kit's stored state holds only its id. */
export interface AgentCallPlan {
  callId: string;
  agentId: string;
  agentName: string;
  reason: string;
  question: string;
  choices: string[];
  sharesAnswers: boolean;
  stage: "accept" | "question";
  /** Goes up each time the call moves on, so words still being made when it was cancelled are dropped. */
  turn: number;
}

/** How a call ends, for its record. Kept on the kit's state, so a hang-up during the goodbye does not change it. */
export interface CallResult {
  status: Extract<CallStatus, "declined" | "ended">;
  end: CallEnd | null;
}

/** What was heard: a key (or `*9`), or words, or neither. */
export interface Heard {
  key: string | null;
  words: string | null;
}

export async function askHousehold(
  env: Env,
  agent: PersonalAgent,
  input: { phone: string; question: string; choices?: string[]; reason?: string; requestId: string },
  now = Date.now(),
): Promise<{ ok: true; call: CallView } | Refused> {
  const earlier = await earlierResult(env, agent.agentId, input.requestId, now);
  if (earlier) return madeCall(env, agent, earlier);
  const question = wordsToSpeak(input.question, QUESTION_MAX);
  const reason = wordsToSpeak(input.reason ?? DEFAULT_REASON, REASON_MAX);
  const choices = (input.choices ?? []).map((choice) => wordsToSpeak(choice, CHOICE_MAX));
  if (question === null || reason === null || choices.includes(null)) {
    return refused("invalid_text", "The question, reason and choices must be plain words within their length limits, with no links.");
  }
  if ([question, reason, ...choices].some((text) => asksForSecret(text ?? ""))) {
    return refused("asks_for_secret", "Calls may not ask for a PIN, password, code or account number. Ask something else.");
  }
  const phone = (await agentPhones(env, agent, now)).find((item) => item.kitId === input.phone);
  if (!phone) return refused("phone_not_available", "This agent cannot reach that phone. Use an id from list_phones.");
  if (phone.access !== "rings") return refused("rings_off", "That phone takes messages from agents, not calls. Use leave_message.");
  if (!phone.inHours) return refused("outside_allowed_hours", "The owner does not allow calls to that phone at this hour. Use leave_message, or try later.");
  if (!phone.sharesAnswers && choices.length === 0) {
    return refused("choices_required", "Spoken answers from that phone are not shared with this agent, so give choices that can be answered with a key.");
  }
  if (!ttsConfigured(env)) return refused("not_configured", "This household's phones cannot speak: the owner has not set up speech.");

  const callId = `acall_${randomHex(16)}`;
  await env.CONFIG_DB.batch([
    claimRequest(env, agent.agentId, input.requestId, callId, now),
    // One statement checks every budget and takes the place, so calls at once cannot share the last one. A phone that
    // was busy or offline did not ring, and is not counted.
    env.CONFIG_DB.prepare(
      `INSERT INTO agent_call (call_id, agent_id, kit_id, reason, question, choices_json, status, placed_at)
       SELECT ?2, ?1, ?3, ?4, ?5, ?6, 'ringing', ?7
       WHERE EXISTS (SELECT 1 FROM agent_request WHERE result_id = ?2) AND ${AGENT_ACTIVE}
         AND (SELECT COUNT(*) FROM agent_call WHERE kit_id = ?3 AND placed_at > ?8 AND status NOT IN ('busy', 'offline')) < ?10
         AND (SELECT COUNT(*) FROM agent_call WHERE kit_id = ?3 AND placed_at > ?9 AND status NOT IN ('busy', 'offline')) < ?11
         AND (SELECT COUNT(*) FROM agent_call WHERE agent_id = ?1 AND placed_at > ?8 AND status NOT IN ('busy', 'offline')) < ?12
         AND (SELECT COUNT(*) FROM agent_call WHERE agent_id = ?1 AND placed_at > ?9 AND status NOT IN ('busy', 'offline')) < ?13`,
    ).bind(
      agent.agentId,
      callId,
      phone.kitId,
      reason,
      question,
      JSON.stringify(choices),
      now,
      now - HOUR_MS,
      now - 24 * HOUR_MS,
      phone.ringsPerHour,
      phone.ringsPerDay,
      agent.ringsPerHour,
      agent.ringsPerDay,
    ),
    releaseRequest(env, "agent_call", callId),
  ]);
  const made = await earlierResult(env, agent.agentId, input.requestId, now);
  if (!made) return refused("ring_budget_used", "The owner's limit on calls has been reached for now. Use leave_message, or try later.");
  if (made === callId) {
    const outcome = await ringForAgent(env, phone.kitId, callId);
    if (outcome !== "rang") await closeCall(env, callId, outcome, null);
    await recordOperational(env.CONFIG_DB, outcome === "rang" ? "personal_agent_rang" : "personal_agent_not_rung").catch(() => undefined);
  }
  return madeCall(env, agent, made);
}

async function madeCall(env: Env, agent: PersonalAgent, id: string): Promise<{ ok: true; call: CallView } | Refused> {
  const call = await readCall(env, agent.agentId, id);
  return call ? { ok: true, call } : refused("request_id_used", "That request_id was used for a message. Choose a new one.");
}

/** Offers the ring to that one phone, with no peers, as an alarm's is. */
async function ringForAgent(env: Env, kitId: string, callId: string): Promise<"rang" | "busy" | "offline"> {
  try {
    const offered = await env.KIT_PRESENCE.getByName(kitId).operatorOfferRing(kitId, `ring_${randomHex(8)}`, Date.now() + RING_TIMEOUT_MS, [], undefined, undefined, callId);
    if (offered.ok) return "rang";
    return offered.error === "busy" ? "busy" : "offline";
  } catch {
    return "offline";
  }
}

export async function readCall(env: Env, agentId: string, callId: string, now = Date.now()): Promise<CallView | null> {
  const row = await env.CONFIG_DB.prepare("SELECT * FROM agent_call WHERE call_id = ? AND agent_id = ?").bind(callId, agentId).first<CallRow>();
  return row ? callView(row, now) : null;
}

export function callView(row: CallRow, now = Date.now()): CallView {
  let { status, end_reason: end } = row;
  if (status === "ringing" && now > row.placed_at + RING_LOST_MS) status = "no_answer";
  if (status === "answered" && now > (row.answered_at ?? row.placed_at) + CALL_LOST_MS) [status, end] = ["ended", "failed"];
  const iso = (at: number | null) => (at === null ? null : new Date(at).toISOString());
  return {
    call_id: row.call_id,
    phone: row.kit_id,
    status,
    end_reason: end,
    placed_at: new Date(row.placed_at).toISOString(),
    answered_at: iso(row.answered_at),
    ended_at: iso(row.ended_at),
    answer: row.answer_key === null ? null : { key: row.answer_key, choice: choicesOf(row.choices_json)[Number(row.answer_key) - 1] ?? null },
    household_speech: row.answer_text,
    spoken_answer_withheld: row.answer_withheld === 1,
  };
}

function choicesOf(json: string): string[] {
  const parsed: unknown = JSON.parse(json);
  return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
}

/** Stops a call's ring, or ends it with the fixed goodbye. A call already over is left as it was. */
export async function cancelCall(env: Env, agentId: string, callId: string): Promise<CallView | null> {
  const call = await readCall(env, agentId, callId);
  if (!call) return null;
  if (call.status === "ringing" || call.status === "answered") {
    await env.KIT_PRESENCE.getByName(call.phone).agentCancelCall(call.phone, callId);
    await closeCall(env, callId, "ended", "cancelled");
  }
  return readCall(env, agentId, callId);
}

/** Cancels every call an agent has open, but for the one named: it was revoked, or told to stop on another phone. */
export async function cancelOpenCalls(env: Env, agentId: string, except: string | null = null): Promise<void> {
  const rows = await env.CONFIG_DB.prepare("SELECT call_id FROM agent_call WHERE agent_id = ? AND status IN ('ringing', 'answered') AND placed_at > ?")
    .bind(agentId, Date.now() - CALL_LOST_MS)
    .all<{ call_id: string }>();
  await Promise.allSettled(rows.results.filter((row) => row.call_id !== except).map((row) => cancelCall(env, agentId, row.call_id)));
}

/** Ends a call's record. The first ending stands, so paths that both report one can each call this. */
export async function closeCall(env: Env, callId: string, status: CallStatus, end: CallEnd | null): Promise<void> {
  await env.CONFIG_DB.prepare("UPDATE agent_call SET status = ?, end_reason = ?, ended_at = ? WHERE call_id = ? AND status IN ('ringing', 'answered')")
    .bind(status, end, Date.now(), callId)
    .run();
}

/**
 * The call for a ring that was just picked up, marking it answered. Null when it was cancelled, or its agent paused or
 * revoked, or the phone closed to agents since: the phone then runs its own flow.
 */
export async function answerCall(env: Env, callId: string, kitId: string): Promise<AgentCallPlan | null> {
  const row = await env.CONFIG_DB.prepare(
    `SELECT c.agent_id, c.reason, c.question, c.choices_json, a.name, (a.share_answers = 1 AND s.share_answers = 1) AS shares
     FROM agent_call c
     JOIN personal_agent a ON a.agent_id = c.agent_id AND a.revoked_at IS NULL AND a.paused_at IS NULL
     JOIN agent_phone_setting s ON s.kit_id = c.kit_id AND s.access = 'rings'
     WHERE c.call_id = ? AND c.kit_id = ? AND c.status = 'ringing'`,
  )
    .bind(callId, kitId)
    .first<{ agent_id: string; reason: string; question: string; choices_json: string; name: string; shares: number }>();
  if (!row) {
    await closeCall(env, callId, "ended", "cancelled");
    return null;
  }
  const answered = await env.CONFIG_DB.prepare("UPDATE agent_call SET status = 'answered', answered_at = ? WHERE call_id = ? AND status = 'ringing'").bind(Date.now(), callId).run();
  if ((answered.meta.changes ?? 0) !== 1) return null;
  return {
    callId,
    agentId: row.agent_id,
    agentName: row.name,
    reason: row.reason,
    question: row.question,
    choices: choicesOf(row.choices_json),
    sharesAnswers: row.shares === 1,
    stage: "accept",
    turn: 0,
  };
}

/** Keeps the answer. Words the owner does not share are not stored at all, only that there were some. */
export async function saveAnswer(env: Env, plan: AgentCallPlan, answer: { key: string | null; words: string | null }): Promise<void> {
  const text = plan.sharesAnswers && answer.words !== null ? withoutDigitRuns(answer.words) : null;
  await env.CONFIG_DB.prepare("UPDATE agent_call SET answer_key = ?, answer_text = ?, answer_withheld = ? WHERE call_id = ? AND status = 'answered'")
    .bind(answer.key, text, answer.words !== null && !plan.sharesAnswers ? 1 : 0, plan.callId)
    .run();
}

/* The words. The agent's own always come after the Worker's fixed ones, which name it and say it is an AI. */

export function announcement(plan: AgentCallPlan): string {
  const reason = /[.!?]$/.test(plan.reason) ? plan.reason : `${plan.reason}.`;
  return `A call from ${plan.agentName}, an AI. It says it's about: ${reason}${plan.sharesAnswers ? ` What you answer is shared with ${plan.agentName}.` : ""}`;
}

/** What the kit is told it is running, and what the phone's call code walks: one question, asked by the Worker. */
export function agentCallFlow(plan: AgentCallPlan): FlowRevision {
  const accept = acceptPrompt();
  return { schemaVersion: FLOW_SCHEMA_VERSION, flowId: "agent_call", name: plan.agentName, revision: 1, entryStepId: accept.id, steps: [accept] };
}

export function acceptPrompt(): GatherStep {
  return {
    id: "agent_accept",
    type: "gather",
    input: "dtmf",
    maxDigits: 1,
    timeoutMs: ACCEPT_WAIT_MS,
    promptText: "To talk, press 1 or say yes. If not, just hang up. To stop its calls, say stop calling.",
    nextStepId: null,
  };
}

/** What to say for the question. Saying a choice aloud is offered only when the agent would get to hear of it. */
export function questionWords(plan: AgentCallPlan): string[] {
  const choices = plan.choices.map((choice, index) => `Press ${index + 1}${plan.sharesAnswers ? " or say" : " for"} ${choice}.`);
  return [plan.question, ...(choices.length > 0 ? [choices.join(" ")] : [])];
}

export function questionPrompt(): GatherStep {
  return { id: "agent_question", type: "gather", input: "dtmf", maxDigits: 1, timeoutMs: ANSWER_WAIT_MS, nextStepId: null };
}

export function goodbyeWords(end: CallEnd | null, agentName: string): string {
  if (end === "completed") return "Thank you. Goodbye.";
  if (end === "no_answer_given") return "I didn't catch an answer. Goodbye.";
  if (end === "stopped") return `Okay. ${agentName} is switched off now, and won't call again. Goodbye.`;
  if (end === "cancelled") return "This call is ending now. Goodbye.";
  return "Goodbye.";
}

/* Hearing an answer. */

/** Listens for a key or a voice at once: a touch tone may not get through a phone, and a rotary phone has no `*`. */
export interface EitherListener {
  kind: "either";
  keys: DtmfListener;
  voice: VoiceListener;
  digits: string;
}

/** True once there is an answer: one key, `*` and the key after it, or words and then quiet. */
export function hearEither(listener: EitherListener, bytes: Uint8Array, pulse?: string): boolean {
  for (const key of pulse ? [pulse] : listener.keys.push(bytes)) {
    if (key === "*") listener.digits = "*";
    else if (key !== "#") {
      listener.digits = listener.digits === "*" ? `*${key}` : key;
      return true;
    }
  }
  // The tone of a `*` is loud enough to pass for a voice.
  return listener.digits === "" && !pulse && listener.voice.push(bytes);
}

/** Longer than this is someone talking, not a command: "tell them to stop calling the plumber" must not pause anyone. */
const COMMAND_WORDS_MAX = 6;

function commandWords(words: string | null): string {
  const text = (words ?? "").toLowerCase().replace(/’/g, "'").replace(/[^a-z0-9' ]+/g, " ").trim();
  return text.split(/\s+/).length <= COMMAND_WORDS_MAX ? text : "";
}

export function wantsStop(heard: Heard): boolean {
  return heard.key === "*9" || /\bstop (calling|the calls|these calls)\b/.test(commandWords(heard.words));
}

export function accepts(heard: Heard): boolean {
  if (heard.key !== null) return heard.key === "1";
  const text = commandWords(heard.words);
  return /\b(yes|yeah|yep|yup|sure|ok|okay)\b/.test(text) && !/\b(no|nope|not|don't)\b/.test(text);
}

/** The answer in what was heard, or null when it holds none. A spoken choice counts as its key only when it is shared. */
export function answerFrom(plan: AgentCallPlan, heard: Heard): { key: string | null; words: string | null } | null {
  if (heard.key !== null) {
    const valid = plan.choices.length > 0 ? Number(heard.key) >= 1 && Number(heard.key) <= plan.choices.length : /^[0-9]$/.test(heard.key);
    return valid ? { key: heard.key, words: null } : null;
  }
  if (heard.words === null) return null;
  const said = ` ${plainWords(heard.words)} `;
  const matches = plan.sharesAnswers ? plan.choices.flatMap((choice, index) => (said.includes(` ${plainWords(choice)} `) ? [String(index + 1)] : [])) : [];
  return { key: matches.length === 1 ? (matches[0] ?? null) : null, words: heard.words };
}

function plainWords(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}
