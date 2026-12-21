-- Background noise filter strength per kit (additive; Dec 2 2026).
--
-- 0 (off) to 100, set by the owner on the dashboard's kit card and sent to the kit in `audio_settings` on every
-- connection and when changed (firmware 0.2.3 and later). NULL until the owner sets one: the kit gets the default,
-- 50 (ROOM_FILTER_DEFAULT in shared/contracts/firmware.ts).
ALTER TABLE kit ADD COLUMN room_filter INTEGER;
