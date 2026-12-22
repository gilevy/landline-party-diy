import type { AgentMessageStep, GatherStep } from "../../../shared/contracts/flow";
import { scopesOf } from "./grants";
import { addToInbox } from "./messages";

/**
 * Leave a message for an agent, from the phone: the PIN when the step asks for one, then the message. Each part is put
 * to the caller as a question (a GatherStep), so the call listens as it does for any other. The PIN is checked by the
 * household's CompanionRoom and goes nowhere else: it is not an answer on the call, so no webhook or agent gets it.
 */

const PIN_TRIES = 3;
const PIN_WAIT_MS = 20_000;
const MESSAGE_MAX_MS = 60_000;
/** People pause while they talk to a machine: a message takes a longer silence to end than an answer. */
export const MESSAGE_QUIET_MS = 3_000;
/** How long the caller has to begin. */
export const MESSAGE_START_MS = 10_000;

export interface MessagePlan {
  stage: "pin" | "message";
  agentId: string;
  agentName: string;
  tries: number;
  /** Where the flow goes on, whatever comes of the message. */
  nextStepId: string | null;
}

/** What comes next: something to ask, or the last words of this step before the flow goes on. */
export type MessageTurn = { ask: GatherStep } | { say: string };

export const CANNOT_LEAVE = "Sorry, that agent can't take a message right now.";

/** The step's first question on this phone; null when the agent cannot take a message here, or its PIN is not set. */
export async function openMessage(env: Env, kitId: string, step: AgentMessageStep, now = Date.now()): Promise<{ plan: MessagePlan; ask: GatherStep } | null> {
  try {
    const agent = await env.CONFIG_DB.prepare(
      `SELECT a.name, a.scopes FROM personal_agent a
       JOIN personal_agent_phone p ON p.agent_id = a.agent_id AND p.kit_id = ?2
       JOIN agent_phone_setting s ON s.kit_id = p.kit_id AND s.access <> 'off'
       WHERE a.agent_id = ?1 AND a.revoked_at IS NULL AND a.paused_at IS NULL AND a.expires_at > ?3`,
    )
      .bind(step.agentId, kitId, now)
      .first<{ name: string; scopes: string }>();
    if (!agent || !scopesOf(agent.scopes).includes("messages")) return null;
    if (step.requirePin && !(await env.COMPANIONS.getByName("household").pinConfigured())) return null;
    const plan: MessagePlan = { stage: step.requirePin ? "pin" : "message", agentId: step.agentId, agentName: agent.name, tries: 0, nextStepId: step.nextStepId };
    return { plan, ask: step.requirePin ? pinQuestion(`To leave a message for ${agent.name}, dial your PIN.`) : messageQuestion(plan) };
  } catch {
    return null;
  }
}

export function pinQuestion(promptText: string): GatherStep {
  return { id: "agent_message_pin", type: "gather", input: "dtmf", maxDigits: 5, timeoutMs: PIN_WAIT_MS, promptText, nextStepId: null };
}

function messageQuestion(plan: MessagePlan): GatherStep {
  const promptText = `Your message goes to ${plan.agentName}, an AI. Go ahead. When you're done, stop talking or hang up.`;
  return { id: "agent_message_words", type: "gather", input: "speech", timeoutMs: MESSAGE_MAX_MS, promptText, nextStepId: null };
}

/** The step's next part, from what was dialed or said. A message is put in the inbox even if the caller has hung up. */
export async function messageTurn(env: Env, kitId: string, plan: MessagePlan, heard: string | null): Promise<MessageTurn> {
  if (plan.stage === "message") {
    const sent = heard !== null && (await addToInbox(env, plan.agentId, kitId, heard).catch(() => null)) !== null;
    return { say: sent ? `Your message is waiting for ${plan.agentName}.` : "Sorry, I didn't get that. No message was left." };
  }
  const next = await pinTurn(env, plan, heard);
  if (next !== "verified") return "say" in next ? { say: `${next.say}No message was left.` } : next;
  plan.stage = "message";
  return { ask: messageQuestion(plan) };
}

/** Checks a PIN that was dialed: verified, another try, or what to say before giving up ("" when there is nothing). */
export async function pinTurn(env: Env, plan: { tries: number }, heard: string | null): Promise<"verified" | MessageTurn> {
  if (heard === null) return { say: "" };
  plan.tries += 1;
  const status = await env.COMPANIONS.getByName("household")
    .checkPin(heard)
    .catch(() => "unavailable");
  if (status === "verified") return "verified";
  if (status === "denied" && plan.tries < PIN_TRIES) return { ask: pinQuestion("That PIN isn't right. Try again.") };
  return { say: status === "locked" ? "Too many wrong PINs. Try again later. " : "" };
}
