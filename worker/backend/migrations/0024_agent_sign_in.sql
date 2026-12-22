-- Sign-in for personal agents that cannot take a pasted token (additive; Dec 22 2026). The Worker is its own OAuth
-- authorization server: the owner approves an agent on the dashboard, and the agent gets short-lived tokens.
--
-- `personal_agent.client_hash` and `client_name`: the app the agent signed in from; null for a pasted token. An app that
-- signs in again under the same agent name gets its old grant back instead of a second one.
ALTER TABLE personal_agent ADD COLUMN client_hash TEXT;
ALTER TABLE personal_agent ADD COLUMN client_name TEXT;

-- Codes and tokens, as hashes only, like `personal_agent.token_hash`. A code is traded once for an access and a refresh
-- token, and `detail_json` holds what the owner approved until then. `used_at` marks a code or refresh token that has
-- been traded, so a second try at an old one shows that it leaked.
CREATE TABLE agent_token (
  token_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('code', 'access', 'refresh')),
  agent_id TEXT,
  detail_json TEXT,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX agent_token_by_agent ON agent_token (agent_id);
