-- Where a run came from. A run with a repository and a commit gets a commit status (see services/commitStatus.ts).
ALTER TABLE runs ADD COLUMN repository text;
ALTER TABLE runs ADD COLUMN commit_sha text;
ALTER TABLE runs ADD COLUMN branch text;
ALTER TABLE runs ADD COLUMN build_url text;
-- The state last reported for the commit, and what is left to do. status_due asks for another look, for example
-- after its changes were approved. status_next_at is both the retry time and a short lease between servers.
ALTER TABLE runs ADD COLUMN status_reported text;
ALTER TABLE runs ADD COLUMN status_due boolean NOT NULL DEFAULT false;
ALTER TABLE runs ADD COLUMN status_attempts integer NOT NULL DEFAULT 0;
ALTER TABLE runs ADD COLUMN status_next_at timestamptz;
ALTER TABLE runs ADD COLUMN status_error text;
CREATE INDEX runs_commit_status_idx ON runs (status_next_at) WHERE commit_sha IS NOT NULL;

-- When each periodic task last ran, shared by every server on this database.
CREATE TABLE maintenance (
  task         text PRIMARY KEY,
  started_at   timestamptz NOT NULL,
  finished_at  timestamptz,
  succeeded_at timestamptz,
  error        text,
  result       text
);

-- Archived projects and scenarios keep their history but no longer run and are left out of lists.
ALTER TABLE projects ADD COLUMN archived_at timestamptz;
ALTER TABLE scenarios ADD COLUMN archived_at timestamptz;
