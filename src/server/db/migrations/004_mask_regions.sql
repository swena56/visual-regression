-- Mask rectangles painted during capture (page coordinates, full-page captures only).
-- Kept so reviewers can see which regions were excluded from comparison and why.
ALTER TABLE captures ADD COLUMN mask_regions jsonb NOT NULL DEFAULT '[]'::jsonb;
