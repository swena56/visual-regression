-- Parts of a screenshot that a reviewer excluded from comparison: for one checkpoint at one screen size, on every branch.
-- In image pixels. The areas a capture was really compared with are stored on the capture itself (comparison.ignoreRegions).
CREATE TABLE ignored_areas (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  capture_definition_id uuid NOT NULL REFERENCES capture_definitions(id) ON DELETE CASCADE,
  viewport              text NOT NULL,
  x                     integer NOT NULL CHECK (x >= 0),
  y                     integer NOT NULL CHECK (y >= 0),
  width                 integer NOT NULL CHECK (width > 0),
  height                integer NOT NULL CHECK (height > 0),
  reason                text NOT NULL DEFAULT '',
  created_by            text NOT NULL,
  created_at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ignored_areas_checkpoint_idx ON ignored_areas (capture_definition_id, viewport);
