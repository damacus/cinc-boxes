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

CREATE TABLE IF NOT EXISTS account_identities (
  id text PRIMARY KEY CHECK (id ~ '^(github|gitlab):[0-9]+$'),
  user_id text NOT NULL REFERENCES accounts(id),
  login text NOT NULL,
  provider text GENERATED ALWAYS AS (split_part(id, ':', 1)) STORED,
  UNIQUE (user_id, provider)
);

-- Each pre-linking account was its own provider identity. Never recreate
-- a detached identity on a later schema upgrade or refresh an old session.
INSERT INTO account_identities(id, user_id, login)
SELECT id,id,login FROM accounts a WHERE id ~ '^(github|gitlab):[0-9]+$'
  AND NOT EXISTS (SELECT 1 FROM account_identities WHERE user_id=a.id)
ON CONFLICT DO NOTHING;
ALTER TABLE web_sessions ADD COLUMN IF NOT EXISTS identity_id text;
ALTER TABLE web_sessions ADD COLUMN IF NOT EXISTS authenticated_at timestamptz;
UPDATE web_sessions SET identity_id=user_id WHERE identity_id IS NULL;

CREATE TABLE IF NOT EXISTS oauth_states (
  state_sha256 text PRIMARY KEY,
  provider text NOT NULL,
  session_sha256 text REFERENCES web_sessions(token_sha256) ON DELETE CASCADE,
  connections boolean NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS oauth_states_expiry ON oauth_states(expires_at);
ALTER TABLE oauth_states ADD COLUMN IF NOT EXISTS expected_identity text;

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

-- A re-registered provider receives a UUID account. Preserve the original
-- sign-in for admin checks even if it has since been disconnected.
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS anchor_id text;
UPDATE accounts SET anchor_id=id WHERE anchor_id IS NULL AND id ~ '^(github|gitlab):[0-9]+$';
UPDATE accounts a SET anchor_id=(
  SELECT target FROM identity_events
  WHERE actor=a.id AND action='sign-in' ORDER BY id LIMIT 1
) WHERE anchor_id IS NULL;

-- Keep explicit legacy credentials independent of user-owned grants during migration.
CREATE OR REPLACE VIEW publisher_access AS
SELECT namespace, token_sha256, verified_at FROM namespace_maintainers
UNION ALL
SELECT namespace, token_sha256, granted_at FROM publisher_grants
JOIN cli_tokens USING (user_id) WHERE scope='publish' AND revoked_at IS NULL
UNION ALL
SELECT namespace, token_sha256, granted_at FROM publisher_grants
JOIN web_sessions USING (user_id) WHERE expires_at > statement_timestamp();
