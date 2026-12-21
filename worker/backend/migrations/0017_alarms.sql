-- Alarms and the household time zone (additive; Nov 25 2026).
--
-- `household_setting`: settings for the whole account that are not a step's own details. Today only `time_zone`, an
-- IANA name such as "America/New_York", used for alarm times and for the local time Talk to AI is told.
CREATE TABLE household_setting (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL
);

-- `alarm`: one phone rings at a local time. `minute_of_day` is 0..1439 in the household time zone; `days` is a
-- bitmask with bit 0 for Sunday, and 0 for a one-time alarm that switches itself off once it has rung. `flow_id` is the
-- behavior the call runs when the alarm is answered, or null for the phone's own behavior. `next_fire_at` (ms since
-- the epoch) is when it rings next, null while it is off; the per-minute cron claims a due alarm by moving it on in the
-- same statement that checks it, so a ring is never sent twice. `last_*` say how the last ring went.
CREATE TABLE alarm (
  alarm_id TEXT PRIMARY KEY,
  kit_id TEXT NOT NULL,
  label TEXT NOT NULL,
  minute_of_day INTEGER NOT NULL CHECK (minute_of_day BETWEEN 0 AND 1439),
  days INTEGER NOT NULL CHECK (days BETWEEN 0 AND 127),
  flow_id TEXT,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  next_fire_at INTEGER,
  last_fired_at INTEGER,
  last_outcome TEXT CHECK (last_outcome IS NULL OR last_outcome IN ('rang', 'busy', 'offline', 'missed')),
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL
);
CREATE INDEX alarm_due ON alarm (next_fire_at);
CREATE INDEX alarm_kit ON alarm (kit_id);
