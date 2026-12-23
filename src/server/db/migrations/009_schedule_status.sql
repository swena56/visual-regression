-- Why the last scheduled start failed (environment removed, no scenarios, ...), shown on the dashboard.
ALTER TABLE schedules ADD COLUMN last_attempt_at timestamptz;
ALTER TABLE schedules ADD COLUMN last_error text;
