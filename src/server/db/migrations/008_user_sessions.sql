-- Sign-ins through single sign-on (OIDC). The cookie holds a random secret; only its hash is stored.
CREATE TABLE user_sessions (
  token_hash  text PRIMARY KEY CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  actor       text NOT NULL,
  role        text NOT NULL CHECK (role IN ('viewer', 'editor', 'reviewer', 'admin')),
  method      text NOT NULL,
  subject     text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL
);
CREATE INDEX user_sessions_expires_idx ON user_sessions (expires_at);
