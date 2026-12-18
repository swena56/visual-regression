-- Phase 1 schema. Migrations are append-only: add 002_*.sql for changes.

CREATE TABLE projects (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL UNIQUE,
  -- environments, viewports, comparison and stability defaults (validated in code)
  settings    jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Scenario identity is the UUID, never the name or script path, so renames keep references attached.
CREATE TABLE scenarios (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id  uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name        text NOT NULL,
  script_path text NOT NULL,              -- relative to SCRIPTS_DIR
  tags        text[] NOT NULL DEFAULT '{}',
  viewports   text[] NOT NULL DEFAULT '{desktop}',
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, script_path)
);

-- A named screenshot checkpoint inside a scenario. Keys are stable identifiers.
CREATE TABLE capture_definitions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scenario_id uuid NOT NULL REFERENCES scenarios(id) ON DELETE CASCADE,
  key         text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (scenario_id, key)
);

-- Content-addressed image objects. The bytes live on disk at objects/<aa>/<bb>/<sha256>.
CREATE TABLE artifacts (
  sha256      text PRIMARY KEY CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  size_bytes  bigint NOT NULL CHECK (size_bytes >= 0),
  mime        text NOT NULL DEFAULT 'image/png',
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- One head per (capture checkpoint, viewport, browser). current_revision = 0 means no reference yet.
CREATE TABLE reference_heads (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  capture_definition_id uuid NOT NULL REFERENCES capture_definitions(id) ON DELETE CASCADE,
  viewport              text NOT NULL,
  browser_key           text NOT NULL,
  current_revision      integer NOT NULL DEFAULT 0 CHECK (current_revision >= 0),
  current_sha256        text REFERENCES artifacts(sha256),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  UNIQUE (capture_definition_id, viewport, browser_key),
  CHECK ((current_revision = 0) = (current_sha256 IS NULL))
);

-- Append-only revision history. Rollbacks create new revisions; nothing is ever updated or deleted.
CREATE TABLE reference_revisions (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  head_id             uuid NOT NULL REFERENCES reference_heads(id) ON DELETE CASCADE,
  revision            integer NOT NULL CHECK (revision >= 1),
  kind                text NOT NULL CHECK (kind IN ('promote', 'rollback')),
  sha256              text NOT NULL REFERENCES artifacts(sha256),
  previous_revision   integer NOT NULL CHECK (previous_revision >= 0),
  previous_sha256     text REFERENCES artifacts(sha256),
  rolled_back_to     integer,
  source_run_id      uuid,                         -- FK added after runs (see below)
  source_capture_id  uuid,
  reviewer            text NOT NULL,
  comment             text NOT NULL DEFAULT '',
  browser_key         text NOT NULL,
  viewport            text NOT NULL,
  script_revision     text NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (head_id, revision)
);

CREATE TABLE runs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id       uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  environment      text NOT NULL,
  base_url         text NOT NULL,
  status           text NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'cancelled')),
  cancel_requested boolean NOT NULL DEFAULT false,
  requested_by     text NOT NULL DEFAULT 'anonymous',
  priority         integer NOT NULL DEFAULT 0,
  created_at       timestamptz NOT NULL DEFAULT now(),
  started_at       timestamptz,
  finished_at      timestamptz
);

-- Each run item (scenario x viewport) is also the unit of work in the queue.
CREATE TABLE run_items (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id       uuid NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  scenario_id  uuid NOT NULL REFERENCES scenarios(id) ON DELETE CASCADE,
  viewport     text NOT NULL,
  browser_key  text NOT NULL,
  priority     integer NOT NULL DEFAULT 0,
  status       text NOT NULL CHECK (status IN ('queued', 'running', 'done', 'script_failure', 'infra_failure', 'cancelled')),
  attempts     integer NOT NULL DEFAULT 0,
  worker_id    text,
  heartbeat_at timestamptz,
  error        text,
  diagnostics  jsonb NOT NULL DEFAULT '{}'::jsonb,
  started_at   timestamptz,
  finished_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (run_id, scenario_id, viewport)
);
CREATE INDEX run_items_queue_idx ON run_items (status, priority DESC, created_at);

CREATE TABLE captures (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id                uuid NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  run_item_id           uuid NOT NULL REFERENCES run_items(id) ON DELETE CASCADE,
  capture_definition_id uuid NOT NULL REFERENCES capture_definitions(id) ON DELETE CASCADE,
  viewport              text NOT NULL,
  browser_key           text NOT NULL,
  status                text NOT NULL CHECK (status IN (
                          'passed', 'visual_change', 'missing_reference', 'unstable', 'script_failure', 'infra_failure')),
  reference_head_id     uuid REFERENCES reference_heads(id) ON DELETE SET NULL,
  reference_revision    integer NOT NULL DEFAULT 0,   -- revision this capture was compared against
  reference_sha256      text REFERENCES artifacts(sha256),
  current_sha256        text REFERENCES artifacts(sha256),
  diff_sha256           text REFERENCES artifacts(sha256),
  width                 integer,
  height                integer,
  reference_width       integer,
  reference_height      integer,
  mismatch_pixels       integer,
  mismatch_pct          double precision,
  masked_mismatch_pixels integer,
  regions               jsonb NOT NULL DEFAULT '[]'::jsonb,
  comparison            jsonb NOT NULL DEFAULT '{}'::jsonb,  -- exact comparison config used
  stability             jsonb NOT NULL DEFAULT '{}'::jsonb,  -- attempts, frame pair diffs, diagnostics
  duration_ms           integer,
  review_status         text NOT NULL DEFAULT 'pending' CHECK (review_status IN ('pending', 'approved', 'rejected', 'promoted')),
  review_comment        text NOT NULL DEFAULT '',
  reviewed_by           text,
  created_at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX captures_run_idx ON captures (run_id);
CREATE INDEX captures_status_idx ON captures (status, review_status);

CREATE TABLE audit_events (
  id          bigserial PRIMARY KEY,
  actor       text NOT NULL,
  action      text NOT NULL,
  target      text NOT NULL,
  details     jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE reference_revisions
  ADD CONSTRAINT reference_revisions_source_run_fk FOREIGN KEY (source_run_id) REFERENCES runs(id) ON DELETE SET NULL;

-- Enforce immutability of reference history at the database level.
CREATE FUNCTION reject_history_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'reference_revisions and audit_events are append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER reference_revisions_immutable
  BEFORE UPDATE OR DELETE ON reference_revisions
  FOR EACH ROW EXECUTE FUNCTION reject_history_mutation();

CREATE TRIGGER audit_events_immutable
  BEFORE UPDATE OR DELETE ON audit_events
  FOR EACH ROW EXECUTE FUNCTION reject_history_mutation();
