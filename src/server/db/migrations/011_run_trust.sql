-- Differing pixels before ignored areas are taken out. (masked_mismatch_pixels has always held a copy of
-- mismatch_pixels and is no longer written.)
ALTER TABLE captures ADD COLUMN raw_mismatch_pixels integer;
-- The exact browser build, so a change of browser under existing references can be told from a change of the page.
ALTER TABLE captures ADD COLUMN browser_version text;
ALTER TABLE reference_revisions ADD COLUMN browser_version text;
