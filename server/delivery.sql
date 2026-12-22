-- Moderation is independent of publication and must survive publication retries.
ALTER TABLE releases ADD COLUMN IF NOT EXISTS revoked_at timestamptz;
ALTER TABLE releases ADD COLUMN IF NOT EXISTS revocation_reason text;

CREATE TABLE IF NOT EXISTS download_budget (
  singleton boolean PRIMARY KEY CHECK (singleton),
  window_start timestamptz NOT NULL,
  used bigint NOT NULL CHECK (used >= 0)
);
