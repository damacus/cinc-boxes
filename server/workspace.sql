ALTER TABLE releases ADD COLUMN IF NOT EXISTS scheduled_at timestamptz;
ALTER TABLE releases ADD COLUMN IF NOT EXISTS schedule_id uuid;
ALTER TABLE releases ADD COLUMN IF NOT EXISTS scheduled_by text;
ALTER TABLE releases ADD COLUMN IF NOT EXISTS schedule_failure text;
CREATE INDEX IF NOT EXISTS scheduled_releases ON releases(scheduled_at)
  WHERE scheduled_at IS NOT NULL AND status='draft';

CREATE TABLE IF NOT EXISTS daily_downloads (
  day date NOT NULL,
  box_name text NOT NULL,
  version text NOT NULL,
  downloads bigint NOT NULL,
  PRIMARY KEY(day,box_name,version)
);

ALTER TABLE namespaces ADD COLUMN IF NOT EXISTS webhook_events text[];
CREATE OR REPLACE FUNCTION filter_registry_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT FROM namespaces WHERE name=split_part(NEW.name,'/',1)
    AND webhook_events IS NOT NULL AND NOT (NEW.event=ANY(webhook_events))) THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER subscribed_events BEFORE INSERT ON registry_outbox
  FOR EACH ROW EXECUTE FUNCTION filter_registry_event();

CREATE TABLE IF NOT EXISTS webhook_attempts (
  id uuid NOT NULL, attempt integer NOT NULL, name text NOT NULL,
  version text, event text NOT NULL, delivered boolean NOT NULL,
  attempted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(id,attempt)
);
CREATE INDEX IF NOT EXISTS webhook_history ON webhook_attempts(split_part(name,'/',1),attempted_at DESC);
