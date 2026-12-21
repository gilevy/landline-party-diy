-- The number a Send a text step goes to now lives in the step itself (Nov 25 2026). Gilevy asked that a step's own
-- details be set in the behavior, not in general settings, so the saved-numbers list from 0015 is gone.
-- `text_send_log.target_id` now holds the id of the step that sent the text, never the number.
--
-- Revisions saved since 0015 hold text steps that name a saved number (`targetId`). Each one is rewritten here to
-- carry that number as `to`, so those behaviors keep validating and texting. A step whose saved number was already
-- removed gets an empty `to`: it sent nothing before and sends nothing now, the call still runs (a stored revision
-- accepts it), and the dashboard shows it as a text with no number to fill in.
UPDATE flow_revision
SET definition_json = json_set(
  definition_json,
  '$.steps',
  -- json(...) keeps the array an array: a subquery's result reaches json_set as plain text otherwise.
  json((
    SELECT json_group_array(
      CASE
        WHEN step.type = 'object' AND json_extract(step.value, '$.type') = 'text' AND json_type(step.value, '$.targetId') = 'text'
        THEN json_set(
          json_remove(step.value, '$.targetId'),
          '$.to',
          COALESCE((SELECT d.number_e164 FROM dial_target d WHERE d.target_id = json_extract(step.value, '$.targetId')), '')
        )
        WHEN step.type IN ('object', 'array') THEN json(step.value)
        ELSE step.value
      END
    )
    FROM (SELECT value, type FROM json_each(flow_revision.definition_json, '$.steps') ORDER BY key) AS step
  ))
)
WHERE json_valid(definition_json)
  AND json_type(definition_json, '$.steps') = 'array'
  AND definition_json LIKE '%"targetId"%';

DROP INDEX IF EXISTS dial_target_number;
DROP TABLE IF EXISTS dial_target;
