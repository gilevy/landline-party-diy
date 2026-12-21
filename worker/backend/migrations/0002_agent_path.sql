-- Local proposed rows for the named desk kit. No credential material.

ALTER TABLE kit ADD COLUMN ai_opt_in INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS prompt (
  prompt_id TEXT PRIMARY KEY,
  body TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS operator (
  operator_id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  created_at TEXT NOT NULL
);

INSERT OR IGNORE INTO kit_group (group_id, display_name, ring_policy)
VALUES ('group_front_room', 'Front Room', 'one_idle_kit');

INSERT OR IGNORE INTO kit (kit_id, display_name, group_id, ai_opt_in)
VALUES ('kit_desk_handset', 'Desk Handset', 'group_front_room', 0);

INSERT OR IGNORE INTO prompt (prompt_id, body)
VALUES (
  'prompt_adult_desk',
  'Synthetic adult desk assistant for an offline contract test. Stay on ordinary front-desk questions.'
);

INSERT OR IGNORE INTO flow_revision (flow_id, revision, definition_json, created_at)
VALUES (
  'flow_agent_first_desk',
  1,
  '{"schemaVersion":"v0","flowId":"flow_agent_first_desk","name":"Agent first desk","revision":1,"entryStepId":"agent_entry","steps":[{"id":"agent_entry","type":"agent","promptId":"prompt_adult_desk","maxDurationMs":300000,"nextStepId":null}]}',
  '2026-11-09T00:00:00.000Z'
);

INSERT OR IGNORE INTO flow_assignment (kit_id, flow_id, revision)
VALUES ('kit_desk_handset', 'flow_agent_first_desk', 1);
