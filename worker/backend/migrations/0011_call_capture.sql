-- Index of recorded calls. Follows
-- 0009_capture_switch; 0010 belongs to the AI opt-in change. One row per call on a phone whose recording switch
-- was on when the call started. No audio and no text is stored here: the audio is `audio.wav` in the CALL_CAPTURE
-- bucket, and `transcript.json` sits beside it when the call had a transcript. Deleting a recording deletes those
-- objects and this row.

CREATE TABLE call_capture (
  -- Random and unguessable. Never the session id, which the dashboard shows during a call.
  call_id TEXT PRIMARY KEY,
  kit_id TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  duration_ms INTEGER,
  -- 'recording' while the call is up; then 'saved' (the audio object exists) or 'not_saved' (it does not).
  status TEXT NOT NULL CHECK (status IN ('recording', 'saved', 'not_saved')),
  audio_bytes INTEGER,
  -- 30 days after the call ended (ms). The daily cron deletes the object and the row at this time.
  expires_at INTEGER NOT NULL
);

CREATE INDEX call_capture_by_kit ON call_capture (kit_id, started_at);
CREATE INDEX call_capture_by_expiry ON call_capture (expires_at);
-- The daily sweep closes stale `recording` rows by status and start time.
CREATE INDEX call_capture_by_status ON call_capture (status, started_at);
