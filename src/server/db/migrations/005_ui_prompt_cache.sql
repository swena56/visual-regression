-- Claude-written UI clean-up prompts, one per capture, so reopening the dialog does not call (and bill) again.
CREATE TABLE ui_prompt_cache (
  capture_id  uuid PRIMARY KEY REFERENCES captures(id) ON DELETE CASCADE,
  prompt      text NOT NULL,
  model       text NOT NULL,
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
