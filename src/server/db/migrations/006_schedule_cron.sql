-- Schedules can follow a cron expression in a time zone instead of a fixed interval.
ALTER TABLE schedules ALTER COLUMN interval_minutes DROP NOT NULL;
ALTER TABLE schedules ADD COLUMN cron text;
ALTER TABLE schedules ADD COLUMN timezone text NOT NULL DEFAULT 'UTC';
ALTER TABLE schedules ADD CONSTRAINT schedules_interval_or_cron
  CHECK ((interval_minutes IS NULL) <> (cron IS NULL));
