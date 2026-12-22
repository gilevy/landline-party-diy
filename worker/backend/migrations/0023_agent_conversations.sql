-- Conversations a personal agent asks for (additive; Dec 22 2026). The phone's AI voice holds one from the agent's brief.
--
-- `brief` is what the agent wants the voice to know and do; NULL on a call that asks one question. `questions_json` and
-- `max_minutes` belong to it. `answers_json` and `notes_json` are what the voice understood, kept only when both the
-- phone and the agent share answers. The words said on the call are not kept.
ALTER TABLE agent_call ADD COLUMN brief TEXT;
ALTER TABLE agent_call ADD COLUMN questions_json TEXT;
ALTER TABLE agent_call ADD COLUMN max_minutes INTEGER;
ALTER TABLE agent_call ADD COLUMN answers_json TEXT;
ALTER TABLE agent_call ADD COLUMN notes_json TEXT;
