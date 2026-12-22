-- A committed mutation changes the cache key on every replica. Rolled-back
-- mutations leave it alone. Triggers also cover maintenance and SQL imports.
CREATE TABLE IF NOT EXISTS catalogue_revision (
  singleton boolean PRIMARY KEY CHECK (singleton),
  revision bigint NOT NULL DEFAULT 0
);
INSERT INTO catalogue_revision(singleton) VALUES(true) ON CONFLICT DO NOTHING;

CREATE OR REPLACE FUNCTION bump_catalogue_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE catalogue_revision SET revision = revision + 1;
  RETURN NULL;
END $$;

DO $$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['boxes','releases','variants','artifacts'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS refresh_catalogue ON %I', relation);
    -- Take the revision lock at commit, after publication and moderation
    -- have acquired their own row locks. Keep TRUNCATE statement-level.
    EXECUTE format('CREATE CONSTRAINT TRIGGER refresh_catalogue AFTER INSERT OR UPDATE OR DELETE ON %I
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION bump_catalogue_revision()', relation);
    EXECUTE format('DROP TRIGGER IF EXISTS truncate_catalogue ON %I', relation);
    EXECUTE format('CREATE TRIGGER truncate_catalogue AFTER TRUNCATE ON %I
      FOR EACH STATEMENT EXECUTE FUNCTION bump_catalogue_revision()', relation);
  END LOOP;
END $$;

CREATE TABLE IF NOT EXISTS variant_downloads (
  box_name text NOT NULL,
  version text NOT NULL,
  provider text NOT NULL,
  architecture text NOT NULL,
  downloads bigint NOT NULL,
  ranges bigint NOT NULL,
  bytes bigint NOT NULL,
  PRIMARY KEY (box_name, version, provider, architecture)
);
