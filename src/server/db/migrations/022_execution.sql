-- Execution lifecycle, diagnostics and reference protection. Only adds to the schema, so version 1.0 still works with it.

-- ---------- Lifecycle ----------
-- `status` stays the coarse state the rest of the application asks about. `phase` says how far a running item is, so together
-- they give the ten states in shared/execution.ts. A scenario that ran out of time is no longer reported as a failed script.
ALTER TABLE run_items DROP CONSTRAINT run_items_status_check;
ALTER TABLE run_items ADD CONSTRAINT run_items_status_check
  CHECK (status IN ('queued', 'running', 'done', 'script_failure', 'infra_failure', 'timed_out', 'cancelled'));
ALTER TABLE run_items ADD COLUMN phase text CHECK (phase IN ('preparing', 'executing', 'stabilizing', 'comparing', 'finalizing'));
ALTER TABLE run_items ADD COLUMN current_step text;
-- One claim of an item. Every write of a worker names its lease, so a late write from an earlier claim changes nothing, even
-- when the same worker claimed the item again.
ALTER TABLE run_items ADD COLUMN lease_id uuid;
-- Not before this time: a retry waits a little, so a problem that lasts a moment does not use up every attempt.
ALTER TABLE run_items ADD COLUMN available_at timestamptz;
-- What the scenario used: {"peakMemoryMb", "cpuMs"}.
ALTER TABLE run_items ADD COLUMN resources jsonb;

-- A finished item keeps its result. Repeating it adds a new item (services/runs.ts).
CREATE FUNCTION keep_terminal_status() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'run item % is already %, it cannot become %', OLD.id, OLD.status, NEW.status;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER run_items_terminal_status BEFORE UPDATE OF status ON run_items FOR EACH ROW
  WHEN (OLD.status NOT IN ('queued', 'running') AND NEW.status IS DISTINCT FROM OLD.status) EXECUTE FUNCTION keep_terminal_status();

-- The same request sent twice, for example after a lost answer, starts one run.
ALTER TABLE runs ADD COLUMN idempotency_key text;
CREATE UNIQUE INDEX runs_idempotency_idx ON runs (project_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
-- {"number", "url"} of the pull request the run belongs to.
ALTER TABLE runs ADD COLUMN pull_request jsonb;

-- Every process that takes work from the queue. A row without a recent heartbeat is a worker that is gone.
CREATE TABLE workers (
  id           text PRIMARY KEY,
  host         text NOT NULL,
  pid          integer NOT NULL,
  slots        integer NOT NULL,
  sandbox      text NOT NULL,
  started_at   timestamptz NOT NULL DEFAULT now(),
  heartbeat_at timestamptz NOT NULL DEFAULT now(),
  stopped_at   timestamptz
);

-- ---------- Live events ----------
-- What happens during a run, in order. `seq` counts per run and is given out with the run's row locked, so a reader that has
-- seen number n has seen everything before it. For watching and for the retry history; the full record of a scenario is in
-- run_items.diagnostics. Not part of backups.
ALTER TABLE runs ADD COLUMN event_seq integer NOT NULL DEFAULT 0;
CREATE TABLE run_events (
  run_id   uuid NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  seq      integer NOT NULL,
  item_id  uuid REFERENCES run_items(id) ON DELETE CASCADE,
  at       timestamptz NOT NULL DEFAULT now(),
  kind     text NOT NULL,
  text     text NOT NULL,
  attempt  integer,
  worker   text,
  PRIMARY KEY (run_id, seq)
);
CREATE INDEX run_events_item_idx ON run_events (item_id);

-- ---------- Diagnostic files ----------
-- Kept for a while, then removed on their own (services/diagnostics.ts), long before the run they belong to.
CREATE TABLE run_artifacts (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id    uuid NOT NULL REFERENCES run_items(id) ON DELETE CASCADE,
  capture_id uuid REFERENCES captures(id) ON DELETE CASCADE,
  kind       text NOT NULL CHECK (kind IN ('step', 'dom', 'frame_before', 'frame_after', 'frame_diff')),
  name       text NOT NULL,
  position   integer NOT NULL DEFAULT 0,
  at_ms      integer,
  sha256     text NOT NULL REFERENCES artifacts(sha256),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX run_artifacts_item_idx ON run_artifacts (item_id);
CREATE INDEX run_artifacts_sha_idx ON run_artifacts (sha256);
CREATE INDEX run_artifacts_expiry_idx ON run_artifacts (expires_at);

-- ---------- Reference protection ----------
-- Everything that decides how a page is drawn (capture/environment.ts). Null for what was captured before this migration.
ALTER TABLE captures ADD COLUMN environment jsonb;
ALTER TABLE reference_revisions ADD COLUMN environment jsonb;

-- The current reference is always the newest revision of its history. No code path can replace it without leaving one.
CREATE FUNCTION check_reference_head() RETURNS trigger AS $$
BEGIN
  IF NEW.current_revision <> OLD.current_revision + 1 THEN
    RAISE EXCEPTION 'reference % must go from revision % to %, not %', OLD.id, OLD.current_revision, OLD.current_revision + 1, NEW.current_revision;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM reference_revisions v WHERE v.head_id = NEW.id AND v.revision = NEW.current_revision AND v.sha256 = NEW.current_sha256) THEN
    RAISE EXCEPTION 'reference % has no revision % with this image', NEW.id, NEW.current_revision;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER reference_heads_follow_history BEFORE UPDATE OF current_revision, current_sha256 ON reference_heads FOR EACH ROW
  WHEN (NEW.current_revision IS DISTINCT FROM OLD.current_revision OR NEW.current_sha256 IS DISTINCT FROM OLD.current_sha256)
  EXECUTE FUNCTION check_reference_head();

-- A revision made from a capture needs one that settled, in a scenario that finished. History without its capture (deleted by
-- retention, restored, imported) is left alone.
CREATE FUNCTION check_reference_source() RETURNS trigger AS $$
DECLARE c record;
BEGIN
  SELECT c2.status, c2.current_sha256, i.status AS item_status INTO c
    FROM captures c2 JOIN run_items i ON i.id = c2.run_item_id WHERE c2.id = NEW.source_capture_id;
  IF FOUND AND (c.status NOT IN ('visual_change', 'missing_reference') OR c.item_status <> 'done' OR c.current_sha256 IS DISTINCT FROM NEW.sha256) THEN
    RAISE EXCEPTION 'capture % (%, scenario %) cannot become a reference', NEW.source_capture_id, c.status, c.item_status;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER reference_revisions_source BEFORE INSERT ON reference_revisions FOR EACH ROW
  WHEN (NEW.kind = 'promote' AND NEW.source_capture_id IS NOT NULL) EXECUTE FUNCTION check_reference_source();

-- ---------- Access ----------
-- The projects a token is limited to. Null: all of them.
ALTER TABLE api_tokens ADD COLUMN project_ids uuid[];
