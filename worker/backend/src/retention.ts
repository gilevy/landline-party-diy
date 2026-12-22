import { KIT_LINK_EVENTS } from "./security/redact";

export const OPERATIONAL_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const AUDIT_EVENTS = new Set([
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
  "kit_renamed",
  "flow_conflict",
  "ring_offered",
  "ring_answered",
  "ring_no_answer",
  "ring_cancelled",
  "ring_cancel_failed",
  "ring_withdrawn_elsewhere",
  "reset_throttled",
  ...KIT_LINK_EVENTS,
]);

export function retentionCutoff(now: number): number {
  return now - OPERATIONAL_RETENTION_MS;
}

export async function recordOperational(db: D1Database, eventName: string, now = Date.now()): Promise<void> {
  const event = AUDIT_EVENTS.has(eventName) ? eventName : "unknown_event";
  await db
    .prepare("INSERT INTO operational_record (record_id, record_class, event_name, created_at) VALUES (?, 'audit', ?, ?)")
    .bind(crypto.randomUUID(), event, now)
    .run();
}

export async function deleteExpiredOperationalRecords(
  db: D1Database,
  now: number,
): Promise<{ audit: number; sessions: number; throttle: number; trustedDevices: number }> {
  const cutoff = retentionCutoff(now);
  const audit = await db.prepare("DELETE FROM operational_record WHERE created_at <= ?").bind(cutoff).run();
  // Rows from before migration 0005 have NULL created_at. They, and any other session past its expiry, go too.
  const sessions = await db
    .prepare("DELETE FROM operator_session WHERE (created_at IS NOT NULL AND created_at <= ?) OR expires_at < ?")
    .bind(cutoff, new Date(now).toISOString())
    .run();
  const throttle = await db.prepare("DELETE FROM login_throttle WHERE window_start <= ?").bind(cutoff).run();
  const devices = await db
    .prepare("DELETE FROM operator_trusted_device WHERE created_at <= ? OR expires_at <= ?")
    .bind(cutoff, now)
    .run();
  return {
    audit: audit.meta.changes ?? 0,
    sessions: sessions.meta.changes ?? 0,
    throttle: throttle.meta.changes ?? 0,
    trustedDevices: devices.meta.changes ?? 0,
  };
}
