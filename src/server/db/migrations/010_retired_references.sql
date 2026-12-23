-- A retired reference is kept with its history, but runs are no longer expected to capture it.
ALTER TABLE reference_heads ADD COLUMN retired_at timestamptz;
ALTER TABLE reference_heads ADD COLUMN retired_by text;
-- The viewports a run was limited to, or NULL when it covers all of them. Tells a page that went missing
-- from one the run was never asked to capture.
ALTER TABLE runs ADD COLUMN requested_viewports text[];
