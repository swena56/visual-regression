-- A scenario with a table runs once per row: {"columns": [...], "rows": [[...], ...]}. The first column names the row.
ALTER TABLE scenarios ADD COLUMN data jsonb;
-- Empty for a scenario without a table.
ALTER TABLE run_items ADD COLUMN row_key text NOT NULL DEFAULT '';
ALTER TABLE run_items DROP CONSTRAINT run_items_once_per_retry;
ALTER TABLE run_items ADD CONSTRAINT run_items_once_per_retry UNIQUE (run_id, scenario_id, viewport, row_key, retry);
-- Scenarios of which a run was asked for some rows only. It says nothing about the other rows.
ALTER TABLE runs ADD COLUMN partial_scenarios uuid[];
