-- Script revision history: every saved script body is kept, append-only.
CREATE TABLE script_revisions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scenario_id  uuid NOT NULL REFERENCES scenarios(id) ON DELETE CASCADE,
  revision     integer NOT NULL CHECK (revision >= 1),
  mode         text NOT NULL CHECK (mode IN ('visual', 'code')),
  content      text NOT NULL,
  sha256       text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  actor        text NOT NULL,
  comment      text NOT NULL DEFAULT '',
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (scenario_id, revision)
);

CREATE TRIGGER script_revisions_immutable
  BEFORE UPDATE OR DELETE ON script_revisions
  FOR EACH ROW EXECUTE FUNCTION reject_history_mutation();
