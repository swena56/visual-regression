-- A checkpoint's own limits, for all its screen sizes. Null: the project's setting applies.
ALTER TABLE capture_definitions ADD COLUMN max_mismatch_pct double precision CHECK (max_mismatch_pct BETWEEN 0 AND 100);
ALTER TABLE capture_definitions ADD COLUMN color_threshold double precision CHECK (color_threshold BETWEEN 0 AND 1);
ALTER TABLE capture_definitions ADD COLUMN limits_reason text;
ALTER TABLE capture_definitions ADD COLUMN limits_by text;

-- A checkpoint known to be unreliable, set aside up to and including a day (UTC). It is captured but does not decide a run.
ALTER TABLE capture_definitions ADD COLUMN aside_until date;
ALTER TABLE capture_definitions ADD COLUMN aside_reason text;
ALTER TABLE capture_definitions ADD COLUMN aside_by text;

-- {"reason", "until", "by"} when the checkpoint was set aside as this was captured. Kept here so that the result of a past run
-- does not change when the day passes or someone changes their mind.
ALTER TABLE captures ADD COLUMN aside jsonb;
