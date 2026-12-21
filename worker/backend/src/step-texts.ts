import type { TextStep } from "../../shared/contracts/flow";
import { readIntegrationFields } from "./integrations/key-store";
import { sendTwilioText } from "./integrations/twilio";
import { emergencyPhoneNumber, parseExtraEmergencyNumbers, textRecipient } from "../../shared/schema/flow";
import { recordOperational } from "./retention";

/** Texts the whole Worker sends in an hour, whatever the flows say. A loop or a stuck phone cannot run up a bill. */
export const TEXTS_PER_HOUR = 30;
const LOG_KEEP_MS = 2 * 24 * 60 * 60 * 1000;

type Outcome = "sent" | "failed" | "skipped";

const HOUR_MS = 60 * 60 * 1000;

async function pruneLog(env: Env, now: number): Promise<void> {
  await env.CONFIG_DB.prepare("DELETE FROM text_send_log WHERE sent_at < ?").bind(now - LOG_KEEP_MS).run();
}

/** Records a text that was not sent (no reservation was made). A missing table (0015 not applied) logs nothing. */
async function logSkipped(env: Env, kitId: string, stepId: string, now: number): Promise<void> {
  try {
    await env.CONFIG_DB.prepare("INSERT INTO text_send_log (send_id, kit_id, target_id, sent_at, outcome) VALUES (?, ?, ?, ?, 'skipped')")
      .bind(crypto.randomUUID(), kitId, stepId, now)
      .run();
    await pruneLog(env, now);
  } catch {
    // Nothing to do.
  }
}

/**
 * Takes one of the hour's texts, or returns null when the cap is reached. The count and the insert are one statement,
 * so two phones sending at once cannot both take the last one. A reservation that never settles (the Worker stopped
 * mid-send) keeps counting, which errs toward sending fewer. A missing table reserves nothing, so nothing is sent.
 */
async function reserveText(env: Env, kitId: string, stepId: string, now: number): Promise<string | null> {
  const sendId = crypto.randomUUID();
  try {
    const result = await env.CONFIG_DB.prepare(
      `INSERT INTO text_send_log (send_id, kit_id, target_id, sent_at, outcome)
       SELECT ?, ?, ?, ?, 'reserved'
       WHERE (SELECT COUNT(*) FROM text_send_log WHERE outcome IN ('reserved', 'sent') AND sent_at >= ?) < ?`,
    )
      .bind(sendId, kitId, stepId, now, now - HOUR_MS, TEXTS_PER_HOUR)
      .run();
    return (result.meta.changes ?? 0) === 1 ? sendId : null;
  } catch {
    return null;
  }
}

async function settleText(env: Env, sendId: string, outcome: "sent" | "failed", now: number): Promise<void> {
  try {
    await env.CONFIG_DB.prepare("UPDATE text_send_log SET outcome = ? WHERE send_id = ?").bind(outcome, sendId).run();
    await pruneLog(env, now);
  } catch {
    // The row stays 'reserved' and keeps counting toward the cap.
  }
}

/**
 * Sends a flow's Send a text steps, in order, through the saved Twilio account. Runs after the call has moved on,
 * inside `waitUntil`. Never throws. Each text is skipped, not sent, when Twilio is not set up or cannot be read, the
 * step's number is not a valid number or is an emergency number (checked again here, with the owner's extra
 * emergency numbers as they are now), or the hourly cap is reached. Nothing about the message body or the number is
 * logged; only the outcome, as a content-free audit event and a row in `text_send_log` that names the step.
 */
export async function sendStepTexts(env: Env, kitId: string, steps: readonly TextStep[], fetcher: typeof fetch = fetch): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  if (steps.length === 0) return outcomes;
  let account: { accountSid: string; authToken: string; callerNumber: string } | null = null;
  try {
    const saved = await readIntegrationFields(env, "twilio");
    if (saved.kind === "fields" && saved.settings.accountSid && saved.settings.callerNumber && saved.secrets.authToken) {
      account = { accountSid: saved.settings.accountSid, callerNumber: saved.settings.callerNumber, authToken: saved.secrets.authToken };
    }
  } catch {
    account = null;
  }
  const extraEmergency = parseExtraEmergencyNumbers((env as { EMERGENCY_EXTRA_NUMBERS?: unknown }).EMERGENCY_EXTRA_NUMBERS);
  for (const step of steps) {
    const now = Date.now();
    let outcome: Outcome = "skipped";
    try {
      const to = textRecipient(step.to);
      const target = to !== null && !emergencyPhoneNumber(to, extraEmergency) ? to : null;
      const sendId = account && target ? await reserveText(env, kitId, step.id, now) : null;
      if (account && target && sendId) {
        let result: Awaited<ReturnType<typeof sendTwilioText>> | null = null;
        try {
          result = await sendTwilioText(account, target, step.text, fetcher);
        } finally {
          outcome = result?.ok ? "sent" : "failed";
          // A send that timed out or got no clear answer may still have gone out, so its place stays taken.
          const answered = result !== null && (result.ok || result.problem !== "unreachable");
          if (answered) await settleText(env, sendId, outcome, now);
        }
      }
    } catch {
      outcome = "failed";
    }
    outcomes.push(outcome);
    if (outcome === "skipped") await logSkipped(env, kitId, step.id, now);
    await recordOperational(env.CONFIG_DB, outcome === "sent" ? "step_text_sent" : "step_text_not_sent").catch(() => undefined);
  }
  return outcomes;
}
