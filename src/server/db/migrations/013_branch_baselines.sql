-- Each branch can have its own reference for a checkpoint. The empty string is the project's default branch, so
-- everything approved before this migration belongs to it, and renaming the default branch changes nothing here.
ALTER TABLE reference_heads ADD COLUMN branch text NOT NULL DEFAULT '';
DO $$
DECLARE c text;
BEGIN
  SELECT conname INTO STRICT c FROM pg_constraint WHERE conrelid = 'reference_heads'::regclass AND contype = 'u';
  EXECUTE format('ALTER TABLE reference_heads DROP CONSTRAINT %I', c);
END $$;
ALTER TABLE reference_heads ADD CONSTRAINT reference_heads_checkpoint_branch_key UNIQUE (capture_definition_id, viewport, browser_key, branch);

-- The branch whose references a run uses ('' = default), decided when the run is created. base_commits is the merge
-- base with the default branch, followed by the commits before it, newest first.
ALTER TABLE runs ADD COLUMN baseline_branch text NOT NULL DEFAULT '';
ALTER TABLE runs ADD COLUMN base_commits text[];

-- Which reference a capture was compared with: default, branch, merge-base, default-now or carried-over.
ALTER TABLE captures ADD COLUMN baseline text;

-- merge: an approval made on a branch, carried over to the default branch.
ALTER TABLE reference_revisions DROP CONSTRAINT reference_revisions_kind_check;
ALTER TABLE reference_revisions ADD CONSTRAINT reference_revisions_kind_check CHECK (kind IN ('promote', 'rollback', 'merge'));
CREATE INDEX reference_revisions_sha_idx ON reference_revisions (sha256);
