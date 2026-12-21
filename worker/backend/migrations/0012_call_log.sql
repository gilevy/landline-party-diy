-- A call log for every call on a phone, recorded or not (additive; Nov 18 2026).
-- One row per call. No audio and no transcript text. A phone number is never stored in full:
-- other_party is a contact name, or the last 4 digits, or null. Recording audio stays in
-- call_capture and is linked by call_id. Rows are kept 30 days (expires_at) and removed by the
-- daily sweep. Deleting a phone deletes its rows (the trigger below).

CREATE TABLE call_log (
  call_id TEXT PRIMARY KEY,
  kit_id TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  duration_ms INTEGER,
  -- 'in' or 'out'.
  direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  -- 'phone', 'ai', 'in_network', or 'emergency'.
  kind TEXT NOT NULL CHECK (kind IN ('phone', 'ai', 'in_network', 'emergency')),
  -- Contact name, or the last 4 digits. Never a full number. Null when neither is known.
  other_party TEXT,
  -- Null while the call is still open (crash recovery). Then one of the four outcomes.
  outcome TEXT CHECK (outcome IS NULL OR outcome IN ('answered', 'missed', 'rejected', 'failed')),
  -- 30 days after the call ended (ms). An open row uses the start time until it is closed.
  expires_at INTEGER NOT NULL
);

CREATE INDEX call_log_by_kit ON call_log (kit_id, started_at DESC, call_id DESC);
CREATE INDEX call_log_by_expiry ON call_log (expires_at);
-- The daily sweep closes rows left open after a crash.
CREATE INDEX call_log_open ON call_log (started_at) WHERE ended_at IS NULL;

-- There is no delete-phone route yet. This trigger is what removes the log when a kit row is deleted,
-- including a later route and a manual DELETE. DROP TABLE call_log does not drop the trigger; a kit
-- delete after that fails until call_log exists again. Wrangler's splitter keeps this through END.
CREATE TRIGGER call_log_kit_delete
AFTER DELETE ON kit
FOR EACH ROW
BEGIN
  DELETE FROM call_log WHERE kit_id = OLD.kit_id;
END;
