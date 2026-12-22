import type { FlowRevision, WebhookStep } from "../../shared/contracts/flow";
import type { WebhookAnswer, WebhookStepEvent } from "../../shared/contracts/integrations";
import { checkAddress } from "../../shared/schema/address";
import type { FlowAnswer } from "./flow-runner";
import { sendWebhook, webhookPhoneName, webhookSigningSecret } from "./integrations/webhook";
import { recordOperational } from "./retention";

/** Webhook requests flow steps may make in an hour, whatever the flows say. Counted in this isolate's memory. */
export const STEP_WEBHOOKS_PER_HOUR = 60;

export interface StepWebhookCall {
  kitId: string;
  flow: Pick<FlowRevision, "flowId" | "name" | "revision">;
  answers: readonly FlowAnswer[];
}

/** One answer as the webhook sends it, with the question's label so the receiver can tell questions apart. */
export function answerFor(answer: FlowAnswer): WebhookAnswer {
  return { stepId: answer.stepId, label: answer.label ?? null, input: answer.input === "dtmf" ? "keypad" : "voice", value: answer.value };
}

export function stepWebhookEvent(step: WebhookStep, call: StepWebhookCall, phoneName: string | null, now = Date.now()): WebhookStepEvent {
  const answers = call.answers.map(answerFor);
  const answer = answers.at(-1) ?? null;
  return {
    event: "flow.step",
    sentAt: new Date(now).toISOString(),
    phoneId: call.kitId,
    phoneName,
    flow: { flowId: call.flow.flowId, name: call.flow.name, revision: call.flow.revision },
    stepId: step.id,
    answer,
    answers,
    value1: answer?.value ?? "",
    value2: answer ? (answer.label ?? answer.stepId) : "",
    value3: phoneName ?? "",
  };
}

/** This Worker's own host, which nothing it sends may go to. */
export function ownHost(env: unknown): string | null {
  try {
    const origin = (env as { OPERATOR_ORIGIN?: string }).OPERATOR_ORIGIN;
    return origin ? new URL(origin).hostname : null;
  } catch {
    return null;
  }
}

const sentAt: number[] = [];

/**
 * POSTs each Send to a webhook step, in order, with the call's answers so far. Runs inside `waitUntil`, after the call
 * has moved on. Never throws, never retries. The address is checked again here; a request is skipped when it fails
 * the rules or this isolate has made `STEP_WEBHOOKS_PER_HOUR` already. Only the outcome is recorded, as a content-free
 * event: never the address, the answer or the response.
 */
export async function sendStepWebhooks(
  env: Env,
  steps: readonly WebhookStep[],
  call: StepWebhookCall,
  fetcher: typeof fetch = fetch,
): Promise<("sent" | "failed" | "skipped")[]> {
  const outcomes: ("sent" | "failed" | "skipped")[] = [];
  if (steps.length === 0) return outcomes;
  const signingSecret = await webhookSigningSecret(env);
  const kit = await env.CONFIG_DB.prepare("SELECT display_name FROM kit WHERE kit_id = ?")
    .bind(call.kitId)
    .first<{ display_name: string | null }>()
    .catch(() => null);
  const phoneName = webhookPhoneName(kit?.display_name);
  for (const step of steps) {
    let outcome: "sent" | "failed" | "skipped" = "skipped";
    try {
      const now = Date.now();
      while (sentAt.length > 0 && now - sentAt[0]! > 3_600_000) sentAt.shift();
      const checked = checkAddress(step.address, "https", ownHost(env));
      if (checked.ok && sentAt.length < STEP_WEBHOOKS_PER_HOUR) {
        sentAt.push(now);
        const target = signingSecret ? { url: checked.url.href, signingSecret } : { url: checked.url.href };
        const result = await sendWebhook(target, stepWebhookEvent(step, call, phoneName, now), fetcher);
        outcome = result.ok ? "sent" : "failed";
      }
    } catch {
      outcome = "failed";
    }
    outcomes.push(outcome);
    await recordOperational(env.CONFIG_DB, outcome === "sent" ? "step_webhook_sent" : "step_webhook_not_sent").catch(() => undefined);
  }
  return outcomes;
}
