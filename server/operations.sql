ALTER TABLE upload_sessions ADD COLUMN IF NOT EXISTS append_variant boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS artifact_checks (
  sha256 text PRIMARY KEY REFERENCES artifacts(sha256) ON DELETE CASCADE,
  checked_at timestamptz NOT NULL,
  ok boolean NOT NULL
);

-- Enqueue in the transaction that makes the release visible. The recipient
-- receives only identifiers, never moderation notes, credentials or user data.
CREATE TABLE IF NOT EXISTS registry_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event text NOT NULL,
  name text NOT NULL,
  version text,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  available_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS registry_outbox_due ON registry_outbox(available_at) WHERE attempts < 8;

CREATE OR REPLACE FUNCTION registry_release_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE kind text;
BEGIN
  IF NEW.status = 'published' AND OLD.status IS DISTINCT FROM NEW.status THEN
    kind := 'release.published';
  ELSIF NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
    kind := CASE WHEN NEW.revoked_at IS NULL THEN 'release.restored' ELSE 'release.revoked' END;
  ELSE
    RETURN NEW;
  END IF;
  INSERT INTO registry_outbox(event,name,version) VALUES (kind,NEW.box_name,NEW.version);
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER registry_release_changed AFTER INSERT OR UPDATE ON releases
  FOR EACH ROW EXECUTE FUNCTION registry_release_event();

CREATE OR REPLACE FUNCTION registry_box_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.lifecycle IS DISTINCT FROM OLD.lifecycle THEN
    INSERT INTO registry_outbox(event,name) VALUES ('box.' || NEW.lifecycle,NEW.name);
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER registry_box_changed AFTER UPDATE OF lifecycle ON boxes
  FOR EACH ROW EXECUTE FUNCTION registry_box_event();
