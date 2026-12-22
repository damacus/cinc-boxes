ALTER TABLE boxes ADD COLUMN IF NOT EXISTS lifecycle text NOT NULL DEFAULT 'active'
  CHECK (lifecycle IN ('active','deprecated','retired'));
ALTER TABLE boxes ADD COLUMN IF NOT EXISTS replacement text REFERENCES boxes(name) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS registry_notice (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  message text NOT NULL CHECK (char_length(message) <= 500)
);

CREATE TABLE IF NOT EXISTS service_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  namespace text NOT NULL REFERENCES namespaces(name) ON DELETE CASCADE,
  name text NOT NULL,
  token_sha256 text NOT NULL UNIQUE,
  created_by text NOT NULL REFERENCES accounts(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);

-- Service accounts never confer browser, administrator or download access.
CREATE OR REPLACE VIEW publisher_access AS
SELECT namespace, token_sha256, verified_at FROM namespace_maintainers
UNION ALL
SELECT namespace, token_sha256, granted_at FROM publisher_grants
JOIN cli_tokens USING (user_id) WHERE scope='publish' AND revoked_at IS NULL
UNION ALL
SELECT namespace, token_sha256, granted_at FROM publisher_grants
JOIN web_sessions USING (user_id) WHERE expires_at > statement_timestamp()
UNION ALL
SELECT namespace, token_sha256, created_at FROM service_accounts
WHERE revoked_at IS NULL AND expires_at > statement_timestamp();

-- A replacement may temporarily have no available release. Preserve the
-- recommendation internally and show it again when moderation restores it.
CREATE OR REPLACE FUNCTION public_replacement(target text) RETURNS text
LANGUAGE sql STABLE STRICT AS $$
  SELECT name FROM boxes b WHERE name=target AND lifecycle='active' AND EXISTS (
    SELECT FROM releases r WHERE r.box_name=b.name AND r.status='published' AND r.revoked_at IS NULL
  )
$$;
