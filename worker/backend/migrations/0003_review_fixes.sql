-- Proposed local columns. No remote migration is applied by this draft.

ALTER TABLE kit ADD COLUMN audience TEXT NOT NULL DEFAULT 'unknown';
UPDATE kit SET audience = 'adult' WHERE kit_id = 'kit_desk_handset';

CREATE TABLE IF NOT EXISTS login_throttle (
  subject TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  attempts INTEGER NOT NULL
);
