-- Messages for the notification webhook (services/notifications.ts). Kept here until delivered, so a restart or an
-- unreachable receiver delays a message but does not lose it. next_at is both the retry time and a short lease between servers.
CREATE TABLE notifications (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event      text NOT NULL,
  payload    jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  attempts   integer NOT NULL DEFAULT 0,
  next_at    timestamptz NOT NULL DEFAULT now(),
  sent_at    timestamptz,
  error      text
);
CREATE INDEX notifications_unsent_idx ON notifications (next_at) WHERE sent_at IS NULL;

-- Whether a finished run has been looked at. Runs from before this migration never send anything.
ALTER TABLE runs ADD COLUMN notify_checked boolean NOT NULL DEFAULT false;
UPDATE runs SET notify_checked = true;
CREATE INDEX runs_notify_idx ON runs (finished_at) WHERE NOT notify_checked;

-- Whether the current problem has been reported. Cleared once it works again, so a problem is reported once, not every time.
ALTER TABLE schedules ADD COLUMN problem_notified boolean NOT NULL DEFAULT false;
ALTER TABLE maintenance ADD COLUMN problem_notified boolean NOT NULL DEFAULT false;
