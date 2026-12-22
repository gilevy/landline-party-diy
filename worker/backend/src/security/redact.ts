import { USAGE_COUNT_KEYS } from "../provider/gemini-live";

const SENSITIVE_KEYS = new Set([
  "authorization",
  "cookie",
  "token",
  "secret",
  "password",
  "apikey",
  "api_key",
  "prompt",
  "prompttext",
  "transcript",
  "audio",
  "data",
  "credential",
  "systeminstruction",
  "key",
  "bearer",
]);

const ALLOWED_EVENTS = new Set([
  "http_rejected",
  "auth_failed",
  "provider_frame_ignored",
  "provider_session_ended",
  "caller_turn_closed",
  "device_revoked",
  "opt_in_changed",
  "capture_changed",
  "audience_changed",
  "capture_saved",
  "capture_not_saved",
  "capture_deleted",
  "capture_sweep_failed",
  "capture_read",
  "capture_transcript_not_saved",
  "firmware_version_not_saved",
  "firmware_uploaded",
  "firmware_deleted",
  "firmware_update_offered",
  "firmware_update_failed",
  "firmware_update_refused",
  "firmware_update_rolled_back",
  "firmware_status_not_saved",
  "call_log_sweep_failed",
  "login_throttled",
  "device_minted",
  "login_succeeded",
  "logout",
  "operator_created",
  "operator_reset",
  "operator_added",
  "integration_key_saved",
  "integration_connected",
  "integration_key_removed",
  "integration_key_checked",
  "webhook_delivery_failed",
  "step_text_sent",
  "step_text_not_sent",
  "step_webhook_sent",
  "step_webhook_not_sent",
  "alarm_saved",
  "alarm_removed",
  "alarm_rang",
  "alarm_not_rung",
  "personal_agent_created",
  "personal_agent_revoked",
  "personal_agent_paused",
  "personal_agent_resumed",
  "personal_agent_renewed",
  "personal_agent_phone_saved",
  "personal_agent_rang",
  "personal_agent_not_rung",
  "personal_agent_started",
  "personal_agent_not_started",
  "personal_agent_joined",
  "personal_agent_start_saved",
  "time_zone_saved",
  "operator_removed",
  "operator_add_throttled",
  "retention_deleted",
  "flow_edited",
  "flow_applied",
  "flow_conflict",
  "flow_forked",
  "flow_fork_draft_reset",
  "flow_created_for_kit",
  "flow_deleted",
  "flow_delete_refused",
  "prompt_draft_saved",
  "group_created",
  "group_updated",
  "group_deleted",
  "kit_moved",
  "kit_created",
  "kit_renamed",
]);

export function redact(value: unknown, denylist: readonly string[] = []): unknown {
  const hidden = denylist.filter((item) => item.length > 0);
  return walk(value, hidden);
}

export function contentFreeEvent(name: string, fields?: Record<string, unknown>): { event: string } {
  const event = ALLOWED_EVENTS.has(name) ? name : "unknown_event";
  const rawKit = fields?.kitId;
  const kitId = typeof rawKit === "string" && /^[a-z][a-z0-9_]{1,63}$/.test(rawKit) ? rawKit : undefined;
  console.log(JSON.stringify({ event, at: new Date().toISOString(), ...(kitId ? { kitId } : {}) }));
  return { event };
}

const KIT_ID = /^[a-z][a-z0-9_]{1,63}$/;

export const KIT_LINK_EVENTS = [
  /** The kit sent a clean close frame (1000 or 1001). */
  "kit_link_closed",
  /** The kit answered the Worker's own refusal: 1008 (revoked, unauthorized, unsupported) or 4001 (stale frame). */
  "kit_link_refused",
  /** The link died under the kit: no close frame (1006), another code, or a transport error. */
  "kit_link_lost",
  /** The Worker hung up: no ping inside the presence window. */
  "kit_link_expired",
  /** A new socket from the same kit replaced a live one. */
  "kit_link_replaced",
  /** The kit came back while its last socket was never seen closing: the object most likely restarted. */
  "kit_link_unrecorded_drop",
] as const;
export type KitLinkEvent = (typeof KIT_LINK_EVENTS)[number];

/** How a kit's link ended: kit id, event, and the WebSocket close code when there is one. No address, token or speech. */
export function kitLinkEvent(kitId: string, event: KitLinkEvent, code?: number): void {
  const id = KIT_ID.test(kitId) ? kitId : "unknown";
  const name = (KIT_LINK_EVENTS as readonly string[]).includes(event) ? event : "unknown_event";
  const closeCode = Number.isInteger(code) && (code as number) >= 1000 && (code as number) <= 4999 ? code : undefined;
  console.log(JSON.stringify({ event: name, at: new Date().toISOString(), kitId: id, ...(closeCode !== undefined ? { code: closeCode } : {}) }));
}

/**
 * One kit's sockets are replacing each other. The line is a kit id and counts: no token, credential,
 * address, or speech. The caller decides when a flap is often enough to say so, and how often to repeat it.
 */
export function duplicateCredentialWarning(kitId: string, replaces: number, windowMs: number, lingering: number): void {
  const id = KIT_ID.test(kitId) ? kitId : "unknown";
  const count = Number.isInteger(replaces) && replaces > 0 && replaces < 1_000_000 ? replaces : 0;
  const window = Number.isInteger(windowMs) && windowMs > 0 && windowMs <= 86_400_000 ? windowMs : 0;
  const held = Number.isInteger(lingering) && lingering >= 0 && lingering < 1_000_000 ? lingering : 0;
  console.warn(
    JSON.stringify({ event: "duplicate_credential", level: "warn", kitId: id, replaces: count, windowMs: window, lingering: held }),
  );
}

const PROVIDER_DROP_REASONS = new Set([
  "not_current",
  "decode_error",
  "parse_error",
  "unsupported_frame",
  "handler_threw",
  "not_ready",
  "tool_call",
]);
const PROVIDER_END_REASONS = new Set([
  "closed",
  "error",
  "error_frame",
  "device_closed",
  "auth_failed",
  "going_away",
  "setup_timeout",
  "open_failed",
  "provider_missing",
  "duration_exceeded",
  "seq_exhausted",
  "consent_withdrawn",
  "revoked",
  "directory_unavailable",
  "unsupported",
  "device_reconnected",
  "local",
  "provider_unavailable",
]);

/**
 * One log line for a provider frame that was dropped or a provider session that ended, so a silent call can be
 * explained from the Worker's log. It carries a reason code from a fixed list, the WebSocket close code when there
 * is one, and the names of the frame's top-level keys. Never a value: no audio, text, prompt, key or token can
 * reach this line, because only key names that look like identifiers are kept and nothing else is read. There is
 * no timestamp: Workers Logs stamps every line.
 *
 * `suppressed` is a count the caller supplies: how many `unsupported_frame` lines a session left unprinted. The
 * limit itself is kept per session by the caller (device-link.ts), not here, so one kit's noisy provider cannot use
 * up another kit's lines, and the count appears on that session's own closing line.
 */
/** Why a setup was refused, for `provider_setup_refused`. Only one today; see `noteHintedSetupRefused`. */
const PROVIDER_SETUP_REFUSED_REASONS = new Set(["transcription_language_hint"]);

export function providerDiagnostic(
  event: "provider_frame_dropped" | "provider_session_closed" | "provider_setup_refused",
  reason: string,
  detail: { frame?: unknown; closeCode?: unknown; suppressed?: unknown } = {},
): void {
  const allowed =
    event === "provider_frame_dropped"
      ? PROVIDER_DROP_REASONS
      : event === "provider_setup_refused"
        ? PROVIDER_SETUP_REFUSED_REASONS
        : PROVIDER_END_REASONS;
  const line: Record<string, unknown> = { event, reason: allowed.has(reason) ? reason : "other" };
  if (typeof detail.suppressed === "number" && Number.isInteger(detail.suppressed) && detail.suppressed > 0) {
    line.suppressed = detail.suppressed;
  }
  if (typeof detail.closeCode === "number" && Number.isInteger(detail.closeCode) && detail.closeCode >= 1000 && detail.closeCode <= 4999) {
    line.closeCode = detail.closeCode;
  }
  if (isRecord(detail.frame)) {
    line.keys = Object.keys(detail.frame)
      .filter((key) => /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(key))
      .sort()
      .slice(0, 8);
  }
  console.log(JSON.stringify(line));
}

/** Why the post-call pass ended as it did, for `post_call_transcript`. See backend/src/post-call-transcript.ts. */
const POST_CALL_TRANSCRIPT_REASONS = new Set([
  "replaced",
  "speaker_missing",
  "no_api_key",
  "no_bucket",
  "not_saved",
  "too_long",
  "audio_unreadable",
  "timeout",
  "network_error",
  "http_error",
  "auth_failed",
  "blocked",
  "incomplete",
  "invalid_response",
  "empty",
  "too_large",
  "queued_out",
  "storage_error",
  "store_failed",
  "deleted",
]);

/**
 * One line per post-call transcription pass: whether the live transcript was replaced, and if not, why. Only fixed
 * reason names, the kit id, an HTTP status and whole-number counts reach the line: never audio, text, the prompt, the
 * model's reply, a key or a call id.
 */
export function postCallTranscriptEvent(
  outcome: "replaced" | "kept_live",
  reason: string,
  detail: { kitId?: unknown; status?: unknown; attempts?: unknown; promptTokens?: unknown; outputTokens?: unknown } = {},
): void {
  const line: Record<string, unknown> = {
    event: "post_call_transcript",
    outcome,
    reason: POST_CALL_TRANSCRIPT_REASONS.has(reason) ? reason : "other",
  };
  if (typeof detail.kitId === "string" && KIT_ID.test(detail.kitId)) line.kitId = detail.kitId;
  if (typeof detail.status === "number" && Number.isInteger(detail.status) && detail.status >= 100 && detail.status <= 599) {
    line.status = detail.status;
  }
  for (const name of ["attempts", "promptTokens", "outputTokens"] as const) {
    const value = detail[name];
    if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value < 100_000_000) line[name] = value;
  }
  console.log(JSON.stringify(line));
}

/** How a dashboard test call ended, for `test_call`. See backend/src/http/test-call.ts. */
export const TEST_CALL_END_REASONS = [
  "hung_up",
  "time_limit",
  "provider_error",
  "opt_in_required",
  "not_configured",
  "rate_limited",
  "bad_request",
  "busy",
  "signed_out",
] as const;
export type TestCallEndReason = (typeof TEST_CALL_END_REASONS)[number];
const TEST_CALL_REASONS = new Set<string>(TEST_CALL_END_REASONS);

/**
 * One line per dashboard test call: how it ended and how long it lasted, in whole seconds. A test call is never
 * recorded, and this line is all that is kept of it: no prompt, audio, text, key, token or address reaches it.
 */
export function testCallEvent(reason: string, durationMs: unknown): void {
  const line: Record<string, unknown> = { event: "test_call", reason: TEST_CALL_REASONS.has(reason) ? reason : "other" };
  if (typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0 && durationMs < 86_400_000) {
    line.seconds = Math.round(durationMs / 1000);
  }
  console.log(JSON.stringify(line));
}

const PROVIDER_METRIC_KEYS = [
  "setupSentMs",
  "promptChars",
  "setupMs",
  "firstAudioMs",
  "usageReports",
  "firstPromptTokenCount",
  ...USAGE_COUNT_KEYS,
] as const;

export type ProviderSessionMetrics = Partial<Record<(typeof PROVIDER_METRIC_KEYS)[number], number>>;

/**
 * One line for a provider session that sent its setup, printed when the session ends, so the cost of a long prompt
 * can be read from the Worker's log. Times are milliseconds from the session's start (`sessionStartedAt`, the same
 * start the setup timeout counts from). `promptChars` is the agent prompt's length in code points, so latency can be
 * compared across prompt sizes. Token counts are the largest Google reported in the session, plus the prompt
 * count of its first report. Only whole numbers under the names above are printed: no text, audio, prompt, key or
 * token can reach this line. No timestamp: Workers Logs stamps every line.
 */
export function providerSessionMetrics(metrics: Record<string, unknown>): void {
  const line: Record<string, unknown> = { event: "provider_session_metrics" };
  for (const key of PROVIDER_METRIC_KEYS) {
    const value = metrics[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) line[key] = value;
  }
  console.log(JSON.stringify(line));
}

function walk(value: unknown, denylist: readonly string[]): unknown {
  if (typeof value === "string") return containsSecret(value, denylist) ? "[redacted]" : value;
  if (Array.isArray(value)) return value.map((item) => walk(item, denylist));
  if (!isRecord(value)) return value;
  const output: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (SENSITIVE_KEYS.has(key.toLowerCase())) {
      output[key] = "[redacted]";
      continue;
    }
    output[key] = walk(child, denylist);
  }
  return output;
}

function containsSecret(value: string, denylist: readonly string[]): boolean {
  return denylist.some((secret) => secret.length > 0 && value.includes(secret));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
