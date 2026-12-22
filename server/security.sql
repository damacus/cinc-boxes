CREATE TABLE IF NOT EXISTS download_leases (
  id uuid PRIMARY KEY,
  principal text NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS download_lease_expiry ON download_leases(expires_at);
CREATE INDEX IF NOT EXISTS download_lease_owner ON download_leases(principal);
