-- Per-phone capture switch. Follows the phone-groups migration 0008_group_settings. The switch and its notice confirmation only: no call content is stored
-- by this migration or by any code that reads these columns yet. Off by default for every kit.

ALTER TABLE kit ADD COLUMN capture_opt_in INTEGER NOT NULL DEFAULT 0;

-- When the owner ticked "I've put the notice next to this phone" (ms). NULL while the switch is off.
ALTER TABLE kit ADD COLUMN capture_notice_confirmed_at INTEGER;
