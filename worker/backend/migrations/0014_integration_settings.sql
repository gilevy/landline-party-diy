-- Integrations with more than one field (additive; Nov 25 2026).
-- `settings_json` holds the non-secret fields (for Twilio, the Account SID and phone number) as a JSON object, shown
-- back on the dashboard. `secret_format` says what the ciphertext holds:
--   1: one API key as typed (Gemini, migration 0013). Associated data is the integration id.
--   2: a JSON object of every secret field. Associated data is the integration id, a newline, then `settings_json`,
--      so a secret decrypts only next to the settings it was saved with. Editing the settings without saving the
--      secrets again leaves the row unreadable, and nothing is sent anywhere.

ALTER TABLE integration_credential ADD COLUMN settings_json TEXT;
ALTER TABLE integration_credential ADD COLUMN secret_format INTEGER NOT NULL DEFAULT 1 CHECK (secret_format IN (1, 2));
