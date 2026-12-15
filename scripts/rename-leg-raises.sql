-- One-off data migration: rename predefined exercise "Leg Raises" -> "Captain's Chair Leg Raises".
-- The video shows the movement on a captain's chair; the new name tells it apart from the new
-- floor exercises "Lying Leg Raises" and "Alternating Lying Leg Raises".
--
-- Same approach as scripts/rename-lat-pulldown.sql: the seed upserts on exercises.name, so it
-- CANNOT rename. Re-seeding with the new name would INSERT a fresh "Captain's Chair Leg Raises" row
-- and leave the old "Leg Raises" row orphaned. This UPDATE renames the existing row IN PLACE,
-- preserving its id (and every workout/template/set row that references it via exercise_id).
--
-- Run it BEFORE the first server start with the new seed data (startup re-seeds). Idempotent:
--   * no-op if there is no "Leg Raises" row (already migrated, or fresh DB)
--   * skips if a "Captain's Chair Leg Raises" row already exists (avoids unique-name collision)
--   * only touches the predefined row (is_custom = false), never a user's custom exercise

UPDATE exercises
SET name = 'Captain''s Chair Leg Raises'
WHERE name = 'Leg Raises'
  AND is_custom = false
  AND NOT EXISTS (SELECT 1 FROM exercises e2 WHERE e2.name = 'Captain''s Chair Leg Raises');

-- Verify (expect: Captain's Chair Leg Raises, Lying Leg Raises, Alternating Lying Leg Raises
-- after seeding, and no bare predefined "Leg Raises"):
-- SELECT name, is_custom FROM exercises WHERE name ILIKE '%leg raise%' ORDER BY name;
