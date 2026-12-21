-- Firmware builds for OTA updates (additive; Nov 28 2026). Step 2: upload and "update available".
--
-- `firmware_build`: one row per version ever uploaded. The bytes are in the FIRMWARE R2 bucket at `object_key`.
-- `status`:
--   staged   — row written, bytes being stored. Not listed. Cleaned up if it stays staged (a failed upload).
--   ready    — listed. The newest ready version is "latest" for every kit.
--   deleting — unpublished first, bytes being removed. Not listed. Retried until the bytes are gone.
--   deleted  — bytes gone. The row stays so that version can never come back with different bytes (`sha256`).
-- `firmware_catalog`: one row. `revision` moves on every publish and unpublish, so two uploads at once cannot
-- both pass the "newer than latest" check.
CREATE TABLE firmware_build (
  version TEXT PRIMARY KEY,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  object_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('staged', 'ready', 'deleting', 'deleted')),
  uploaded_at TEXT NOT NULL,
  uploaded_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE firmware_catalog (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  revision INTEGER NOT NULL
);

INSERT INTO firmware_catalog (id, revision) VALUES (1, 0);
