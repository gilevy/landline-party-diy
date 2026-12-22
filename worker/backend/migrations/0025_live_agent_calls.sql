-- Live calls with a personal agent (additive; Dec 22 2026). Someone on the phone asks for their agent; the Worker starts it
-- by webhook, and the agent joins the call over MCP.
--
-- One row for each time the Worker asked for an agent. It counts the starts of the last hour, and says which phone a call
-- id belongs to. What was said is never stored. Deleted after 30 days. An agent's start address and key are sealed in
-- `integration_credential`, like every other key the Worker has to send.
CREATE TABLE agent_live_call (
  call_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  kit_id TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  joined_at INTEGER,
  ended_at INTEGER
);
CREATE INDEX agent_live_call_by_agent ON agent_live_call (agent_id, started_at);
CREATE INDEX agent_live_call_by_time ON agent_live_call (started_at);
