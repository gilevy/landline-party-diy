-- Personal agents that connect over MCP, what each may reach, and what passed between them and the household (additive;
-- Dec 22 2026). A "personal agent" is someone's own assistant outside this Worker; the `agent` step of a flow is
-- something else (Talk to AI).
--
-- `personal_agent`: one grant. The token itself is never stored: `token_hash` is SHA-256 of "agent:" and the token, and
-- `token_hint` its last four characters, so the owner can tell two apart. `scopes` is a comma-separated list of
-- `messages` and `ring`. `paused_at` is set when someone says "stop calling" on the phone, until the owner resumes it.
CREATE TABLE personal_agent (
  agent_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_hint TEXT NOT NULL,
  scopes TEXT NOT NULL,
  share_answers INTEGER NOT NULL DEFAULT 0 CHECK (share_answers IN (0, 1)),
  rings_per_hour INTEGER NOT NULL,
  rings_per_day INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  paused_at INTEGER,
  revoked_at INTEGER
);

-- The phones a grant names. A phone must also be opened to agents in `agent_phone_setting`. `expiry_told_at` is when
-- someone on this phone heard that the agent's access has expired, so they hear it once. Renewing the agent clears it.
CREATE TABLE personal_agent_phone (
  agent_id TEXT NOT NULL,
  kit_id TEXT NOT NULL,
  expiry_told_at INTEGER,
  PRIMARY KEY (agent_id, kit_id)
);

-- What a phone takes from agents. No row means off. The minutes are household time, and `from_minute` later than
-- `to_minute` runs over midnight. They limit rings only: a message waits for the next pick-up.
CREATE TABLE agent_phone_setting (
  kit_id TEXT PRIMARY KEY,
  access TEXT NOT NULL CHECK (access IN ('off', 'messages', 'rings')),
  from_minute INTEGER NOT NULL CHECK (from_minute BETWEEN 0 AND 1439),
  to_minute INTEGER NOT NULL CHECK (to_minute BETWEEN 0 AND 1439),
  rings_per_hour INTEGER NOT NULL,
  rings_per_day INTEGER NOT NULL,
  share_answers INTEGER NOT NULL DEFAULT 0 CHECK (share_answers IN (0, 1)),
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL
);

-- The ring log, and each call's outcome. `answer_key` is the one key pressed; `answer_text` a spoken answer, kept only
-- when both the phone and the agent share answers. Deleted after 30 days.
CREATE TABLE agent_call (
  call_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  kit_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  question TEXT NOT NULL,
  choices_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('ringing', 'answered', 'no_answer', 'busy', 'offline', 'declined', 'ended')),
  end_reason TEXT,
  answer_key TEXT,
  answer_text TEXT,
  answer_withheld INTEGER NOT NULL DEFAULT 0,
  placed_at INTEGER NOT NULL,
  answered_at INTEGER,
  ended_at INTEGER
);
CREATE INDEX agent_call_by_agent ON agent_call (agent_id, placed_at);
CREATE INDEX agent_call_by_kit ON agent_call (kit_id, placed_at);
CREATE INDEX agent_call_by_time ON agent_call (placed_at);

-- Messages waiting in either direction. One for the household is deleted once it has played; one for an agent, 7 days
-- after the agent reads it. Either goes after 30 days. `seq` is the agent's cursor, and is never reused.
CREATE TABLE agent_message (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id TEXT NOT NULL UNIQUE,
  agent_id TEXT NOT NULL,
  kit_id TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('to_household', 'to_agent')),
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  read_at INTEGER
);
CREATE INDEX agent_message_by_agent ON agent_message (agent_id, direction, seq);
CREATE INDEX agent_message_by_kit ON agent_message (kit_id, direction, seq);

-- The id an agent chose for a request that rings or queues, and what it made. A repeat within a day gets the same id.
CREATE TABLE agent_request (
  agent_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  result_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (agent_id, request_id)
);
CREATE INDEX agent_request_by_time ON agent_request (created_at);
