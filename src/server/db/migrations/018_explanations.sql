-- The page behind a capture, as a compressed list of its visible elements (capture/snapshot.ts). A reference has none of its
-- own: its page is that of any capture of the same checkpoint with the identical image. So promoting, rolling back and carrying
-- over need nothing extra, and a reference from before this migration gets one with the next run that matches it.
ALTER TABLE captures ADD COLUMN snapshot_sha256 text REFERENCES artifacts(sha256);
CREATE INDEX captures_page_idx ON captures (capture_definition_id, current_sha256) WHERE snapshot_sha256 IS NOT NULL;

-- What differs in the page, how much it matters, and which part it belongs to (compare/pageDiff.ts). For review only: whether a
-- capture passes depends on its pixels alone. Null when it is not known.
ALTER TABLE captures ADD COLUMN explanation jsonb;
ALTER TABLE captures ADD COLUMN severity text CHECK (severity IN ('high', 'medium', 'low'));
ALTER TABLE captures ADD COLUMN component text;

-- The page at the moment a scenario failed.
ALTER TABLE run_items ADD COLUMN failure_sha256 text REFERENCES artifacts(sha256);

-- When a capture was decided on, to measure how long decisions take. Unknown for decisions made before this migration.
ALTER TABLE captures ADD COLUMN reviewed_at timestamptz;

-- Deleting an artifact checks every table that refers to it.
CREATE INDEX captures_snapshot_idx ON captures (snapshot_sha256) WHERE snapshot_sha256 IS NOT NULL;
CREATE INDEX run_items_failure_idx ON run_items (failure_sha256) WHERE failure_sha256 IS NOT NULL;
