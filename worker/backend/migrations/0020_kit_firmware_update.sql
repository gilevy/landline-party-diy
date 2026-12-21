-- Kit firmware update progress (additive; Nov 28 2026). Third step of OTA updates for DIY kits.
--
-- The latest `firmware_status` the kit sent about an update an operator offered: the version it is about, the
-- state (waiting, downloading, restarting, failed, refused, rolled_back), the reason word or NULL, and the ISO time
-- it arrived. All NULL until the kit has reported on an update. Display only; the kit's running version stays in
-- `firmware_version` (migration 0018).
ALTER TABLE kit ADD COLUMN firmware_update_version TEXT;
ALTER TABLE kit ADD COLUMN firmware_update_state TEXT;
ALTER TABLE kit ADD COLUMN firmware_update_reason TEXT;
ALTER TABLE kit ADD COLUMN firmware_update_at TEXT;

-- Download grants: each build an operator offered a kit, for the credential generation it had then, until
-- `expires_at` (epoch ms). GET /v0/device/firmware/:version serves a build only to a kit and credential holding a
-- live grant for it. One row per offered version, so a later offer never takes away one being downloaded.
-- Written by the kit's Durable Object in the same turn that sends the offer, so offers never interleave.
CREATE TABLE firmware_grant (
  kit_id TEXT NOT NULL,
  version TEXT NOT NULL,
  credential_generation INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (kit_id, version)
);
