ALTER TABLE operator_session ADD COLUMN operator_id TEXT;
DELETE FROM operator_session WHERE operator_id IS NULL;
