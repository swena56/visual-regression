-- Identifies what changed in a capture, so the same change on many pages can be reviewed as one. Null when unknown.
ALTER TABLE captures ADD COLUMN change_signature text;
