import type { WebhookCallEnded, WebhookStepEvent, WebhookTest } from "../../../shared/contracts/integrations";
import { readIntegrationFields } from "./key-store";

export const WEBHOOK_INTEGRATION_ID = "webhook";

/** Long enough for IFTTT or Zapier; short enough that a slow receiver does not hold a call's clean-up. */
const SEND_TIMEOUT_MS = 5_000;

export type WebhookCheck =
  | { ok: true }
  | { ok: false; problem: "refused" | "not_found" | "redirect" | "bad_status" | "unreachable" | "rate_limited" };

export interface WebhookTarget {
  url: string;
  signingSecret?: string;
  /** Sent as `Authorization: Bearer`, for a receiver with its own key. */
  bearer?: string;
  /** Any other headers a receiver asks for. */
  headers?: Record<string, string>;
}

/** Asks a personal agent to join a call that is waiting for it (agents/start.ts). */
export interface WebhookCallWaiting {
  event: "call.waiting";
  call_id: string;
  phone_name: string | null;
}

/** The same for a Claude Code scheduled task, which takes one text and hands it to the agent as it is. */
export interface RoutineFire {
  text: string;
}

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * `X-Yada-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`, the same shape Stripe uses, so a
 * receiver can refuse old or altered requests. Only sent when the user set a signing secret.
 */
export async function webhookSignature(secret: string, body: string, unixSeconds: number): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${unixSeconds}.${body}`));
  return `t=${unixSeconds},v1=${hex(mac)}`;
}

/**
 * One POST of a JSON event to the saved address. Redirects are not followed (a redirect could carry the request
 * somewhere the user never entered) and the response body is not read.
 */
export async function sendWebhook(target: WebhookTarget, event: WebhookCallEnded | WebhookTest | WebhookStepEvent | WebhookCallWaiting | RoutineFire, fetcher: typeof fetch = fetch): Promise<WebhookCheck> {
  const body = JSON.stringify(event);
  const headers: Record<string, string> = { "content-type": "application/json", "user-agent": "YadaYadaDIY-Webhook/1", ...target.headers };
  if (target.signingSecret) headers["x-yada-signature"] = await webhookSignature(target.signingSecret, body, Math.floor(Date.now() / 1000));
  if (target.bearer) headers.authorization = `Bearer ${target.bearer}`;
  let response: Response;
  try {
    response = await fetcher(target.url, { method: "POST", headers, body, redirect: "manual", signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
  } catch {
    return { ok: false, problem: "unreachable" };
  }
  await response.body?.cancel().catch(() => undefined);
  if (response.status >= 200 && response.status < 300) return { ok: true };
  if (response.status >= 300 && response.status < 400) return { ok: false, problem: "redirect" };
  if (response.status === 401 || response.status === 403) return { ok: false, problem: "refused" };
  if (response.status === 404 || response.status === 410) return { ok: false, problem: "not_found" };
  if (response.status === 429) return { ok: false, problem: "rate_limited" };
  return { ok: false, problem: "bad_status" };
}

export function checkWebhook(target: WebhookTarget, fetcher: typeof fetch = fetch): Promise<WebhookCheck> {
  return sendWebhook(target, { event: "integration.test", sentAt: new Date().toISOString() }, fetcher);
}

type WebhookEnv = { CONFIG_DB: D1Database; OPERATOR_BOOTSTRAP_TOKEN?: string };

/** The Webhook integration's signing secret, or null when none is saved or it cannot be read. */
export async function webhookSigningSecret(env: WebhookEnv): Promise<string | null> {
  try {
    const saved = await readIntegrationFields(env, WEBHOOK_INTEGRATION_ID);
    return saved.kind === "fields" && saved.secrets.signingSecret ? saved.secrets.signingSecret : null;
  } catch {
    return null;
  }
}

/** The saved address and signing secret, or null when the webhook is not set up or cannot be read. */
export async function webhookTarget(env: WebhookEnv): Promise<WebhookTarget | null> {
  const saved = await readIntegrationFields(env, WEBHOOK_INTEGRATION_ID);
  if (saved.kind !== "fields" || !saved.secrets.url) return null;
  return saved.secrets.signingSecret ? { url: saved.secrets.url, signingSecret: saved.secrets.signingSecret } : { url: saved.secrets.url };
}

/**
 * A phone's name as the webhook sees it. Names are free text, so a word that could be a phone number (three or more
 * digits) or an email address is left out: the event promises never to carry any number.
 */
export function webhookPhoneName(name: string | null | undefined): string | null {
  if (typeof name !== "string") return null;
  const kept = name
    .split(/\s+/)
    .filter((word) => word && !word.includes("@") && (word.match(/\p{Nd}/gu)?.length ?? 0) < 3)
    .join(" ")
    .trim();
  return kept || null;
}

export interface EndedCall {
  callId: string;
  kitId: string;
  startedAt: number;
  endedAt: number;
  direction: WebhookCallEnded["call"]["direction"];
  kind: WebhookCallEnded["call"]["kind"];
  outcome: WebhookCallEnded["call"]["outcome"];
}

/**
 * Tells the webhook that a call ended, if one is set up. Runs after the call, inside the caller's `waitUntil`. Never
 * throws and never retries: one attempt, and a failure is counted as a content-free operational record. The event
 * holds the phone's id and name, direction, kind, outcome and times; never audio, transcript text or any number.
 * Emergency calls are not reported at all.
 */
export async function notifyCallEnded(env: WebhookEnv, call: EndedCall, onFailure?: () => Promise<void>): Promise<void> {
  // An emergency call is never reported to an outside service, as the call log never keeps what was dialled.
  if (call.kind === "emergency") return;
  try {
    const target = await webhookTarget(env);
    if (!target) return;
    const kit = await env.CONFIG_DB.prepare("SELECT display_name FROM kit WHERE kit_id = ?")
      .bind(call.kitId)
      .first<{ display_name: string | null }>()
      .catch(() => null);
    const event: WebhookCallEnded = {
      event: "call.ended",
      sentAt: new Date().toISOString(),
      call: {
        callId: call.callId,
        phoneId: call.kitId,
        phoneName: webhookPhoneName(kit?.display_name),
        direction: call.direction,
        kind: call.kind,
        outcome: call.outcome,
        startedAt: new Date(call.startedAt).toISOString(),
        endedAt: new Date(call.endedAt).toISOString(),
        durationSeconds: Math.max(0, Math.round((call.endedAt - call.startedAt) / 1000)),
      },
    };
    const sent = await sendWebhook(target, event);
    if (!sent.ok) await onFailure?.();
  } catch {
    // The call has ended either way.
  }
}
