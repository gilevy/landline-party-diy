-- Kit firmware version (additive; Nov 28 2026). First step of OTA updates for DIY kits.
--
-- `firmware_version`: what the kit last reported in its `hello`, or NULL when it has never reported one (a kit
-- built before firmware reporting, or one that has not connected yet). Display only.
-- `firmware_reported_at`: ISO time of that report.
ALTER TABLE kit ADD COLUMN firmware_version TEXT;
ALTER TABLE kit ADD COLUMN firmware_reported_at TEXT;
