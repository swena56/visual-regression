-- Phase 3: access tokens, schedules, retention-safe provenance.
-- Provenance ids on reference revisions stay as plain ids: deleting a run must never rewrite the append-only history,
-- so retention decides what to keep instead of relying on a cascading foreign key.
ALTER TABLE reference_revisions DROP CONSTRAINT reference_revisions_source_run_fk;

CREATE TABLE api_tokens (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name         text NOT NULL UNIQUE CHECK (char_length(name) BETWEEN 1 AND 80),
  role         text NOT NULL CHECK (role IN ('viewer', 'editor', 'reviewer', 'admin')),
  token_hash   text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  created_by   text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at   timestamptz
);

CREATE TABLE schedules (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id       uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  environment      text NOT NULL,
  interval_minutes integer NOT NULL CHECK (interval_minutes BETWEEN 5 AND 10080),
  enabled          boolean NOT NULL DEFAULT true,
  next_run_at      timestamptz NOT NULL,
  last_run_id      uuid REFERENCES runs(id) ON DELETE SET NULL,
  created_by       text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX schedules_due_idx ON schedules (enabled, next_run_at);
