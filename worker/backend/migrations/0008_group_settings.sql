-- Group settings. No speech, transcript, or recording columns.

-- How long a group rings, in whole seconds. 10 to 30; the kit stops a ring by itself at 35 s. See RING_SECONDS.
ALTER TABLE kit_group ADD COLUMN ring_seconds INTEGER NOT NULL DEFAULT 30;

-- Bumped on every edit of the group. An edit names the version it was made on, so two editors cannot overwrite each other.
ALTER TABLE kit_group ADD COLUMN version INTEGER NOT NULL DEFAULT 1;

-- Existing groups whose names match ignoring case would make the unique index below fail, and the whole migration
-- with it. The group with the lowest id keeps its name; each later one is renamed, so nothing is lost and the user
-- can rename it again. A renamed group becomes "<name> (n)", n counting from 2, shortened so it stays within the
-- 40-character limit. If that name is already used by any group, or comes out the same as another renamed group's,
-- the group's row number is added ("<name> (2-17)"); row numbers are unique, so renamed groups never clash with
-- each other. Worked out in a helper table first, so the renames cannot change the counts.
-- Read-only pre-checks. The first lists every group in a set of names that match ignoring case, including the one
-- that keeps its name; no rows means nothing is renamed. The second lists names that already look like "<name> (n)";
-- if both return rows, read them together before applying.
--   SELECT group_id, display_name FROM kit_group g WHERE EXISTS (SELECT 1 FROM kit_group o
--     WHERE lower(o.display_name) = lower(g.display_name) AND o.group_id <> g.group_id) ORDER BY lower(display_name), group_id;
--   SELECT group_id, display_name FROM kit_group WHERE display_name LIKE '% (%)';
-- dedupe:begin
CREATE TABLE group_name_fix_0008 AS
  SELECT g.group_id AS group_id,
         g.rowid AS rid,
         g.display_name AS base,
         (SELECT COUNT(*) FROM kit_group o WHERE lower(o.display_name) = lower(g.display_name) AND o.group_id < g.group_id) AS earlier,
         CAST(NULL AS TEXT) AS new_name,
         0 AS clash
  FROM kit_group g;
DELETE FROM group_name_fix_0008 WHERE earlier = 0;
UPDATE group_name_fix_0008
  SET new_name = rtrim(substr(base, 1, 40 - length(' (' || (earlier + 1) || ')'))) || ' (' || (earlier + 1) || ')';
UPDATE group_name_fix_0008
  SET clash = 1
  WHERE EXISTS (SELECT 1 FROM kit_group k WHERE lower(k.display_name) = lower(group_name_fix_0008.new_name))
     OR EXISTS (SELECT 1 FROM group_name_fix_0008 o WHERE o.rid <> group_name_fix_0008.rid AND lower(o.new_name) = lower(group_name_fix_0008.new_name));
UPDATE group_name_fix_0008
  SET new_name = rtrim(substr(base, 1, 40 - length(' (' || (earlier + 1) || '-' || rid || ')'))) || ' (' || (earlier + 1) || '-' || rid || ')'
  WHERE clash = 1;
UPDATE kit_group
  SET display_name = (SELECT f.new_name FROM group_name_fix_0008 f WHERE f.group_id = kit_group.group_id)
  WHERE group_id IN (SELECT group_id FROM group_name_fix_0008);
DROP TABLE group_name_fix_0008;

-- Group names are unique, ignoring case. SQLite's lower() folds only A to Z; the routes compare names themselves.
CREATE UNIQUE INDEX IF NOT EXISTS kit_group_name ON kit_group (lower(display_name));
-- dedupe:end

-- Every group rings all of its phones that are not in use. The ring route does not read this column until the group
-- ring route is built, and until then the Worker's reads report the rule it really applies (one idle kit), so this
-- line changes nothing a user sees by itself.
UPDATE kit_group SET ring_policy = 'all_idle_kits';
