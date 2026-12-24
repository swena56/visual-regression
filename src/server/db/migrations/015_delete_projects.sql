-- Deleting a project takes its reference and script history with it. History stays append-only everywhere else: a row can
-- only be deleted in a transaction that has announced a project deletion (services/projects.ts), and never updated.
-- Audit events cannot be deleted at all.
CREATE OR REPLACE FUNCTION reject_history_mutation() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' AND TG_TABLE_NAME IN ('reference_revisions', 'script_revisions')
     AND current_setting('vr.deleting_project', true) = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'reference_revisions, script_revisions and audit_events are append-only';
END;
$$ LANGUAGE plpgsql;

-- Without these, each deleted row scans whole tables to find what depends on it.
CREATE INDEX captures_item_idx ON captures (run_item_id);
CREATE INDEX captures_definition_idx ON captures (capture_definition_id);
CREATE INDEX captures_head_idx ON captures (reference_head_id);
CREATE INDEX run_items_scenario_idx ON run_items (scenario_id);
CREATE INDEX runs_project_idx ON runs (project_id);
