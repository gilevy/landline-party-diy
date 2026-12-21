-- Operational retention. No speech, transcript, or recording columns.

ALTER TABLE operator_session ADD COLUMN created_at INTEGER;

CREATE TABLE IF NOT EXISTS operational_record (
  record_id TEXT PRIMARY KEY,
  record_class TEXT NOT NULL,
  event_name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
