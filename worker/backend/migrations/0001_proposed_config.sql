-- Proposed local schema. The Worker reads these tables. No remote database is provisioned.
-- No remote database is provisioned. database_id in wrangler.jsonc is a placeholder.
-- A stored revision number does not decide copy versus shared-reference semantics.

CREATE TABLE IF NOT EXISTS flow_revision (
  flow_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  definition_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (flow_id, revision)
);

CREATE TABLE IF NOT EXISTS kit (
  kit_id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  group_id TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS kit_group (
  group_id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  ring_policy TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS kit_credential (
  kit_id TEXT PRIMARY KEY,
  secret_hash TEXT NOT NULL,
  generation INTEGER NOT NULL,
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS flow_assignment (
  kit_id TEXT PRIMARY KEY,
  flow_id TEXT NOT NULL,
  revision INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS operator_session (
  session_hash TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);
