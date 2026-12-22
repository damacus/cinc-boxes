ALTER TABLE namespace_maintainers ADD COLUMN IF NOT EXISTS legacy_id uuid NOT NULL DEFAULT gen_random_uuid();
CREATE UNIQUE INDEX IF NOT EXISTS legacy_grant_id ON namespace_maintainers(legacy_id);

CREATE TABLE IF NOT EXISTS accounts (
  id text PRIMARY KEY,
  login text NOT NULL
);

CREATE TABLE IF NOT EXISTS web_sessions (
  token_sha256 text PRIMARY KEY,
  user_id text NOT NULL REFERENCES accounts(id),
  expires_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS cli_codes (
  token_sha256 text PRIMARY KEY,
  user_id text UNIQUE NOT NULL REFERENCES accounts(id),
  expires_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS cli_tokens (
  id uuid PRIMARY KEY,
  user_id text NOT NULL REFERENCES accounts(id),
  name text NOT NULL,
  scope text NOT NULL CHECK (scope IN ('download', 'publish')),
  token_sha256 text UNIQUE NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
CREATE INDEX IF NOT EXISTS cli_tokens_by_user ON cli_tokens(user_id);

CREATE TABLE IF NOT EXISTS publisher_grants (
  namespace text NOT NULL REFERENCES namespaces(name),
  user_id text NOT NULL REFERENCES accounts(id),
  granted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(namespace,user_id)
);

CREATE TABLE IF NOT EXISTS identity_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor text NOT NULL,
  action text NOT NULL,
  target text NOT NULL,
  reason text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- Keep explicit legacy credentials independent of user-owned grants during migration.
CREATE OR REPLACE VIEW publisher_access AS
SELECT namespace, token_sha256, verified_at FROM namespace_maintainers
UNION ALL
SELECT namespace, token_sha256, granted_at FROM publisher_grants
JOIN cli_tokens USING (user_id) WHERE scope='publish' AND revoked_at IS NULL
UNION ALL
SELECT namespace, token_sha256, granted_at FROM publisher_grants
JOIN web_sessions USING (user_id) WHERE expires_at > statement_timestamp();
