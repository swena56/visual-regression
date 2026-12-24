-- Repeating what failed in a run adds new items next to the old ones. The old items and their captures stay as evidence but no
-- longer count: every question about how a run did leaves out what is superseded.
ALTER TABLE run_items ADD COLUMN retry integer NOT NULL DEFAULT 0;
ALTER TABLE run_items ADD COLUMN superseded boolean NOT NULL DEFAULT false;
ALTER TABLE captures ADD COLUMN superseded boolean NOT NULL DEFAULT false;
ALTER TABLE run_items DROP CONSTRAINT run_items_run_id_scenario_id_viewport_key;
ALTER TABLE run_items ADD CONSTRAINT run_items_once_per_retry UNIQUE (run_id, scenario_id, viewport, retry);

-- The run for a newer commit that made this one pointless, and what a run was asked to cover: only a run of the same selection
-- can stand in for it.
ALTER TABLE runs ADD COLUMN replaced_by uuid REFERENCES runs(id) ON DELETE SET NULL;
ALTER TABLE runs ADD COLUMN selection text;
CREATE INDEX runs_replaced_by_idx ON runs (replaced_by) WHERE replaced_by IS NOT NULL;
