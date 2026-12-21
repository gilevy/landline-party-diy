-- Applied revisions are the only ones a later call may pin. Existing rows were already published.

ALTER TABLE flow_revision ADD COLUMN applied INTEGER NOT NULL DEFAULT 0;
UPDATE flow_revision SET applied = 1;
