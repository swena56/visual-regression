-- Tokens can expire. An expired token no longer signs anyone in, but still counts as existing, so expiry
-- never switches the server back to open local mode.
ALTER TABLE api_tokens ADD COLUMN expires_at timestamptz;
