-- R7. Login backoff, trusted operator devices, and flow storage cleanup. No speech, transcript, or recording columns.

-- Per-username backoff: a blocked username skips password verification until this time (ms). See LOGIN_BACKOFF.
ALTER TABLE login_throttle ADD COLUMN blocked_until INTEGER;

-- Trusted-device cookie hashes. A device row bypasses only the per-username backoff. Deleted at 30 days.
CREATE TABLE IF NOT EXISTS operator_trusted_device (
  device_hash TEXT PRIMARY KEY,
  operator_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

-- Publication state lives only in flow_revision.applied. Drop any copy stored inside the definition.
UPDATE flow_revision SET definition_json = json_remove(definition_json, '$.applied');

-- A kit is assigned a flow, not a revision. The next call pins the latest applied revision of that flow.
ALTER TABLE flow_assignment DROP COLUMN revision;
