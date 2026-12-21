-- Saved outside numbers and the texts sent to them (additive; Nov 25 2026).
--
-- `dial_target`: numbers outside the account's own phones, saved once on the dashboard and named by id from a
-- behavior's steps, so a behavior never holds a raw phone number. Emergency numbers are refused when a number is saved
-- and again when a text is sent.
CREATE TABLE dial_target (
  target_id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  number_e164 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL
);
CREATE UNIQUE INDEX dial_target_number ON dial_target (number_e164);

-- One row per text the step runner tried to send. No message body and no number: the target id, the phone, when, and
-- how it went. Used to cap texts per hour: a row is written as 'reserved' in the same statement that checks the cap,
-- before Twilio is asked, then set to 'sent' or 'failed'. Rows older than two days are deleted as new ones are written.
CREATE TABLE text_send_log (
  send_id TEXT PRIMARY KEY,
  kit_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  sent_at INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('reserved', 'sent', 'failed', 'skipped'))
);
CREATE INDEX text_send_log_sent_at ON text_send_log (sent_at);
