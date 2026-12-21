-- Integration keys saved from the dashboard (additive; Nov 24 2026).
-- One row per integration. The key is stored only as AES-GCM ciphertext under a key the Worker derives from its own
-- secret; the plaintext is never stored, logged or returned. The integration id is the cipher's associated data, so a
-- row's ciphertext cannot be moved onto another integration. Removing a key deletes the row.

CREATE TABLE integration_credential (
  integration_id TEXT PRIMARY KEY,
  ciphertext TEXT NOT NULL,
  iv TEXT NOT NULL,
  saved_at TEXT NOT NULL,
  saved_by TEXT NOT NULL,
  -- Null until a check has run since the key was saved.
  checked_at TEXT,
  check_ok INTEGER CHECK (check_ok IS NULL OR check_ok IN (0, 1)),
  -- A fixed reason code from the Worker, never a provider's response text.
  check_problem TEXT
);
