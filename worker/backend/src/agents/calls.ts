import { FLOW_SCHEMA_VERSION, type FlowRevision, type GatherStep } from "../../../shared/contracts/flow";
import { RING_TIMEOUT_MS } from "../../../shared/contracts/group";
import { randomHex } from "../http/passwords";
import { recordOperational } from "../retention";
import { transcribeAnswer, type DtmfListener, type VoiceListener } from "../speech/answer";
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
  type AgentPhone,
  type PersonalAgent,
  type Refused,
} from "./grants";
import { MINUTES, briefText, phoneVoice } from "./conversation";
import { endLiveCalls } from "./live";

/**
 * A personal agent's call: it rings one phone, says who is calling in the Worker's own fixed words and waits for the
 * person to accept. Then it asks one question and hangs up, with no AI voice, or the phone's AI voice talks from the
 * agent's brief (`conversation.ts`). Neither has computer actions.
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
const CALL_LOST_MS = 15 * 60_000;
const HOUR_MS = 3_600_000;

export type CallStatus = "ringing" | "answered" | "no_answer" | "busy" | "offline" | "declined" | "ended";
/** Why a call that rang is over. `hung_up`: the person put the phone down. `stopped`: they said "stop calling". */
export type CallEnd = "completed" | "no_answer_given" | "hung_up" | "stopped" | "time_limit" | "cancelled" | "failed";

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
  /** Set on a conversation (migration 0023). */
  brief?: string | null;
  questions_json?: string | null;
  max_minutes?: number | null;
  answers_json?: string | null;
  notes_json?: string | null;
}

/** What the voice understood: an answer for each question, null until there is one, and anything else to pass on. */
export interface CallNotes {
  answers: (string | null)[];
  notes: string[];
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
  /** A conversation's questions and what the phone's AI understood the answers to be. Empty for one question. */
  answers: { question: string; household_speech: string | null }[];
  /** Anything else the person wanted passed on, as the phone's AI understood it. */
  notes: string[];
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
  /** Set when the phone's AI voice holds the call, instead of the Worker asking one question. */
  talk: { brief: string; questions: string[]; maxMinutes: number } | null;
  stage: "accept" | "question";
  /** The reply to "press 1 or say yes" was unclear, so it was asked again. Once is enough. */
  askedAgain: boolean;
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
  const phone = await phoneToRing(env, agent, input.phone, now);
  if ("error" in phone) return phone;
  if (!phone.sharesAnswers && choices.length === 0) {
    return refused("choices_required", "Spoken answers from that phone are not shared with this agent, so give choices that can be answered with a key.");
  }
  return placeCall(env, agent, phone, input.requestId, { reason: reason ?? "", question: question ?? "", choices: choices.map((choice) => choice ?? ""), talk: null }, now);
}

export async function ringPhone(
  env: Env,
  agent: PersonalAgent,
  input: { phone: string; reason: string; brief: string; questions?: string[]; maxMinutes?: number; requestId: string },
  now = Date.now(),
): Promise<{ ok: true; call: CallView } | Refused> {
  const earlier = await earlierResult(env, agent.agentId, input.requestId, now);
  if (earlier) return madeCall(env, agent, earlier);
  const reason = wordsToSpeak(input.reason, REASON_MAX);
  const brief = briefText(input.brief);
  const questions = (input.questions ?? []).flatMap((question) => wordsToSpeak(question, QUESTION_MAX) ?? []);
  if (reason === null || brief === null || questions.length !== (input.questions ?? []).length) {
    return refused("invalid_text", "The reason and questions must be plain words within their length limits, with no links, and the brief plain text.");
  }
  if ([reason, brief, ...questions].some(asksForSecret)) {
    return refused("asks_for_secret", "Calls may not ask for a PIN, password, code or account number, and a brief may not mention one.");
  }
  const phone = await phoneToRing(env, agent, input.phone, now);
  if ("error" in phone) return phone;
  if (!phone.sharesAnswers && questions.length > 0) {
    return refused("answers_not_shared", "Spoken answers from that phone are not shared with this agent. Leave the questions out, or use ask_household with choices.");
  }
  if (!(await phoneVoice(env, phone.kitId))) return refused("no_ai_voice", "That phone has no AI voice to talk with: its AI is off or not set up. Use ask_household or leave_message.");
  return placeCall(env, agent, phone, input.requestId, { reason, question: "", choices: [], talk: { brief, questions, maxMinutes: input.maxMinutes ?? MINUTES.default } }, now);
}

/** The phone, when this agent may ring it now. */
async function phoneToRing(env: Env, agent: PersonalAgent, kitId: string, now: number): Promise<AgentPhone | Refused> {
  const phone = (await agentPhones(env, agent, now)).find((item) => item.kitId === kitId);
  if (!phone) return refused("phone_not_available", "This agent cannot reach that phone. Use an id from list_phones.");
  if (phone.access !== "rings") return refused("rings_off", "That phone takes messages from agents, not calls. Use leave_message.");
  if (!phone.inHours) return refused("outside_allowed_hours", "The owner does not allow calls to that phone at this hour. Use leave_message, or try later.");
  if (!ttsConfigured(env)) return refused("not_configured", "This household's phones cannot speak: the owner has not set up speech.");
  return phone;
}

/** Records the call, if every budget has room for it, and rings. */
async function placeCall(
  env: Env,
  agent: PersonalAgent,
  phone: AgentPhone,
  requestId: string,
  call: Pick<AgentCallPlan, "reason" | "question" | "choices" | "talk">,
  now: number,
): Promise<{ ok: true; call: CallView } | Refused> {
  const callId = `acall_${randomHex(16)}`;
  await env.CONFIG_DB.batch([
    claimRequest(env, agent.agentId, requestId, callId, now),
    // One statement checks every budget and takes the place, so calls at once cannot share the last one. A phone that
    // was busy or offline did not ring, and is not counted.
    env.CONFIG_DB.prepare(
      `INSERT INTO agent_call (call_id, agent_id, kit_id, reason, question, choices_json, status, placed_at, brief, questions_json, max_minutes)
       SELECT ?2, ?1, ?3, ?4, ?5, ?6, 'ringing', ?7, ?14, ?15, ?16
       WHERE EXISTS (SELECT 1 FROM agent_request WHERE result_id = ?2) AND ${AGENT_ACTIVE}
         AND (SELECT COUNT(*) FROM agent_call WHERE kit_id = ?3 AND placed_at > ?8 AND status NOT IN ('busy', 'offline')) < ?10
         AND (SELECT COUNT(*) FROM agent_call WHERE kit_id = ?3 AND placed_at > ?9 AND status NOT IN ('busy', 'offline')) < ?11
         AND (SELECT COUNT(*) FROM agent_call WHERE agent_id = ?1 AND placed_at > ?8 AND status NOT IN ('busy', 'offline')) < ?12
         AND (SELECT COUNT(*) FROM agent_call WHERE agent_id = ?1 AND placed_at > ?9 AND status NOT IN ('busy', 'offline')) < ?13`,
    ).bind(
      agent.agentId,
      callId,
      phone.kitId,
      call.reason,
      call.question,
      JSON.stringify(call.choices),
      now,
      now - HOUR_MS,
      now - 24 * HOUR_MS,
      phone.ringsPerHour,
      phone.ringsPerDay,
      agent.ringsPerHour,
      agent.ringsPerDay,
      call.talk?.brief ?? null,
      call.talk ? JSON.stringify(call.talk.questions) : null,
      call.talk?.maxMinutes ?? null,
    ),
    releaseRequest(env, "agent_call", callId),
  ]);
  const made = await earlierResult(env, agent.agentId, requestId, now);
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
    answer: row.answer_key === null ? null : { key: row.answer_key, choice: textsOf(row.choices_json)[Number(row.answer_key) - 1] ?? null },
    household_speech: row.answer_text,
    spoken_answer_withheld: row.answer_withheld === 1,
    answers: textsOf(row.questions_json).map((question, index) => ({ question, household_speech: textsOf(row.answers_json)[index] || null })),
    notes: textsOf(row.notes_json),
  };
}

/** The strings in a stored list, each in its place: anything else there is an empty one. */
function textsOf(json: string | null | undefined): string[] {
  const parsed: unknown = JSON.parse(json ?? "[]");
  return Array.isArray(parsed) ? parsed.map((item) => (typeof item === "string" ? item : "")) : [];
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

/** Cancels every call an agent has open, and takes it off any it joined, but for the one named: it was revoked, or told to stop on another phone. */
export async function cancelOpenCalls(env: Env, agentId: string, except: string | null = null): Promise<void> {
  const rows = await env.CONFIG_DB.prepare("SELECT call_id FROM agent_call WHERE agent_id = ? AND status IN ('ringing', 'answered') AND placed_at > ?")
    .bind(agentId, Date.now() - CALL_LOST_MS)
    .all<{ call_id: string }>();
  await Promise.allSettled([...rows.results.filter((row) => row.call_id !== except).map((row) => cancelCall(env, agentId, row.call_id)), endLiveCalls(env, agentId, except)]);
}

/** Cancels every call open on a phone that was just closed to agents' calls. */
export async function cancelPhoneCalls(env: Env, kitId: string): Promise<void> {
  const rows = await env.CONFIG_DB.prepare("SELECT call_id, agent_id FROM agent_call WHERE kit_id = ? AND status IN ('ringing', 'answered') AND placed_at > ?")
    .bind(kitId, Date.now() - CALL_LOST_MS)
    .all<{ call_id: string; agent_id: string }>();
  await Promise.allSettled(rows.results.map((row) => cancelCall(env, row.agent_id, row.call_id)));
}

/** Ends a call's record. The first ending stands, so paths that both report one can each call this. */
export async function closeCall(env: Env, callId: string, status: CallStatus, end: CallEnd | null): Promise<void> {
  await env.CONFIG_DB.prepare("UPDATE agent_call SET status = ?, end_reason = ?, ended_at = ? WHERE call_id = ? AND status IN ('ringing', 'answered')")
    .bind(status, end, Date.now(), callId)
    .run();
}

/** A call that its agent and its phone both still allow. */
const ALLOWED_CALL = `agent_call c
     JOIN personal_agent a ON a.agent_id = c.agent_id AND a.revoked_at IS NULL AND a.paused_at IS NULL
     JOIN agent_phone_setting s ON s.kit_id = c.kit_id AND s.access = 'rings'`;

/** Whether a call may still ring its phone. The phone asks just before it rings, since a cancel can overtake the ring. */
export async function mayStillRing(env: Env, callId: string, kitId: string): Promise<boolean> {
  return (await env.CONFIG_DB.prepare(`SELECT 1 FROM ${ALLOWED_CALL} WHERE c.call_id = ? AND c.kit_id = ? AND c.status = 'ringing'`).bind(callId, kitId).first()) !== null;
}

/**
 * The call for a ring that was just picked up, marking it answered. Null when it was cancelled, or its agent paused or
 * revoked, or the phone closed to agents since. Null too when it was answered already: the Worker restarted before it
 * could speak, and what the person has heard is not known.
 */
export async function answerCall(env: Env, callId: string, kitId: string): Promise<AgentCallPlan | null> {
  const row = await env.CONFIG_DB.prepare(
    `SELECT c.agent_id, c.reason, c.question, c.choices_json, c.brief, c.questions_json, c.max_minutes, a.name, (a.share_answers = 1 AND s.share_answers = 1) AS shares
     FROM ${ALLOWED_CALL} WHERE c.call_id = ? AND c.kit_id = ? AND c.status = 'ringing'`,
  )
    .bind(callId, kitId)
    .first<{ agent_id: string; reason: string; question: string; choices_json: string; brief: string | null; questions_json: string | null; max_minutes: number | null; name: string; shares: number }>();
  if (!row) {
    await env.CONFIG_DB.prepare(
      `UPDATE agent_call SET status = 'ended', end_reason = CASE status WHEN 'answered' THEN 'failed' ELSE 'cancelled' END, ended_at = ?
       WHERE call_id = ? AND status IN ('ringing', 'answered')`,
    )
      .bind(Date.now(), callId)
      .run();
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
    choices: textsOf(row.choices_json),
    sharesAnswers: row.shares === 1,
    talk: row.brief === null ? null : { brief: row.brief, questions: textsOf(row.questions_json), maxMinutes: row.max_minutes ?? MINUTES.default },
    stage: "accept",
    askedAgain: false,
    turn: 0,
  };
}

/**
 * Whether this call's spoken answers are shared at this moment, or null when the call is not allowed any more. Read as
 * an answer is kept, because the owner may have changed either since the call began.
 */
export async function sharesNow(env: Env, plan: AgentCallPlan): Promise<boolean | null> {
  const row = await env.CONFIG_DB.prepare(`SELECT (a.share_answers = 1 AND s.share_answers = 1) AS shares FROM ${ALLOWED_CALL} WHERE c.call_id = ?`)
    .bind(plan.callId)
    .first<{ shares: number }>();
  return row ? row.shares === 1 : null;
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
  return `A call from ${plan.agentName}, an AI. It says it's about: ${reason}${plan.sharesAnswers ? ` What you ${plan.talk ? "say" : "answer"} is shared with ${plan.agentName}.` : ""}`;
}

/** What the kit is told it is running, and what the phone's call code walks: one question, asked by the Worker. */
export function agentCallFlow(plan: AgentCallPlan): FlowRevision {
  const accept = acceptPrompt(plan);
  return { schemaVersion: FLOW_SCHEMA_VERSION, flowId: "agent_call", name: plan.agentName, revision: 1, entryStepId: accept.id, steps: [accept] };
}

/** Names the agent and says it is an AI once more: someone who spoke over the announcement may not have heard it. */
export function acceptPrompt(plan: AgentCallPlan): GatherStep {
  return {
    id: "agent_accept",
    type: "gather",
    input: "dtmf",
    maxDigits: 1,
    timeoutMs: ACCEPT_WAIT_MS,
    promptText: `To talk to ${plan.agentName}, an AI, press 1 or say yes. If not, just hang up. To stop its calls, say stop calling.`,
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
  if (end === "time_limit") return "That's all the time for this call. Goodbye.";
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

/** What a listener has: a key it was given, or the words in the voice it kept. */
export async function heardBy(env: Env, listener: EitherListener): Promise<Heard> {
  const key = /[0-9]$/.test(listener.digits) ? listener.digits : null;
  return { key, words: key === null && listener.voice.heard() ? await transcribeAnswer(env, listener.voice.audio()) : null };
}

/** Longer than this is someone talking, not a command: "tell them to stop calling the plumber" must not pause anyone. */
const COMMAND_WORDS_MAX = 6;

function commandWords(words: string | null): string {
  const text = (words ?? "").toLowerCase().replace(/’/g, "'").replace(/[^a-z0-9']+/g, " ").trim();
  return text.split(" ").length <= COMMAND_WORDS_MAX ? text : "";
}

export function wantsStop(heard: Heard): boolean {
  return heard.key === "*9" || /\bstop (calling|the calls|these calls)\b/.test(commandWords(heard.words));
}

/** A yes and nothing else. "Why should I say yes?" and "okay, goodbye" hold the same words and are not one. */
const PLAIN_YES = /^((uh|um|oh|well|hi|hello) )*(yes|yeah|yep|yup|sure|ok|okay|go ahead)( (yes|yeah|sure|ok|okay|please|thanks|thank you|go ahead|that's fine))*$/;

export function accepts(heard: Heard): boolean {
  if (heard.key !== null) return heard.key === "1";
  return !(heard.words ?? "").includes("?") && PLAIN_YES.test(commandWords(heard.words));
}

/** Something was said that is neither a yes nor a no. Another key, or silence, is a no. */
export function unclear(heard: Heard): boolean {
  return heard.key === null && heard.words !== null && !accepts(heard) && !/\b(no|nope|nah|not|don't|bye|goodbye)\b/.test(commandWords(heard.words));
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
