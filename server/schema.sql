CREATE TABLE IF NOT EXISTS namespaces (
  name text PRIMARY KEY CHECK (name ~ '^[a-z0-9][a-z0-9._-]{0,79}$')
);

CREATE TABLE IF NOT EXISTS namespace_maintainers (
  namespace text NOT NULL REFERENCES namespaces(name) ON DELETE CASCADE,
  token_sha256 text NOT NULL CHECK (token_sha256 ~ '^[0-9a-f]{64}$'),
  verified_at timestamptz,
  PRIMARY KEY (namespace, token_sha256)
);

CREATE INDEX IF NOT EXISTS verified_maintainers_by_token ON namespace_maintainers(token_sha256)
  WHERE verified_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS boxes (
  name text PRIMARY KEY CHECK (name ~ '^[a-z0-9][a-z0-9._-]{0,79}/[a-z0-9][a-z0-9._-]{0,79}$'),
  namespace text NOT NULL REFERENCES namespaces(name) ON DELETE CASCADE,
  description text NOT NULL CHECK (char_length(description) BETWEEN 1 AND 250),
  CHECK (split_part(name, '/', 1) = namespace)
);

CREATE INDEX IF NOT EXISTS boxes_by_namespace ON boxes(namespace);

CREATE TABLE IF NOT EXISTS releases (
  box_name text NOT NULL REFERENCES boxes(name) ON DELETE CASCADE,
  version text NOT NULL CHECK (version ~ '^[0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9}$'),
  notes text NOT NULL DEFAULT '' CHECK (char_length(notes) <= 2000),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'publishing', 'published')),
  released_at timestamptz,
  CHECK (status <> 'published' OR released_at IS NOT NULL),
  PRIMARY KEY (box_name, version)
);

-- Vagrant compares numeric version components, but metadata keeps the original spelling.
CREATE UNIQUE INDEX IF NOT EXISTS releases_by_vagrant_version ON releases(
  box_name,
  (split_part(version, '.', 1)::integer),
  (split_part(version, '.', 2)::integer),
  (split_part(version, '.', 3)::integer)
);

CREATE INDEX IF NOT EXISTS published_releases_by_box ON releases(box_name, released_at DESC, version DESC)
  WHERE status = 'published';

CREATE TABLE IF NOT EXISTS artifacts (
  sha256 text PRIMARY KEY CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  bytes bigint NOT NULL CHECK (bytes > 0)
);

CREATE TABLE IF NOT EXISTS variants (
  box_name text NOT NULL,
  version text NOT NULL,
  provider text NOT NULL CHECK (provider <> ''),
  architecture text NOT NULL CHECK (architecture <> ''),
  sha256 text NOT NULL REFERENCES artifacts(sha256),
  checksum_origin text NOT NULL DEFAULT 'local' CHECK (checksum_origin IN ('local', 'upstream')),
  source_url text,
  PRIMARY KEY (box_name, version, provider, architecture),
  FOREIGN KEY (box_name, version) REFERENCES releases(box_name, version) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS variants_by_sha256 ON variants(sha256);
CREATE INDEX IF NOT EXISTS variants_by_facets ON variants(provider, architecture, box_name, version);

CREATE TABLE IF NOT EXISTS upload_sessions (
  id uuid PRIMARY KEY,
  box_name text NOT NULL,
  version text NOT NULL,
  provider text NOT NULL CHECK (provider <> ''),
  architecture text NOT NULL CHECK (architecture <> ''),
  staging_key text NOT NULL UNIQUE,
  upload_id text,
  bytes bigint NOT NULL CHECK (bytes > 0),
  expected_sha256 text CHECK (expected_sha256 ~ '^[0-9a-f]{64}$'),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'completing', 'completed', 'abandoned')),
  last_activity timestamptz NOT NULL DEFAULT now(),
  cleaned_at timestamptz,
  sha256 text CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  checksum_origin text NOT NULL DEFAULT 'local' CHECK (checksum_origin IN ('local', 'upstream')),
  source_url text,
  FOREIGN KEY (box_name, version) REFERENCES releases(box_name, version) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS one_active_upload_per_variant
  ON upload_sessions(box_name, version, provider, architecture) WHERE status IN ('open', 'completing');

CREATE INDEX IF NOT EXISTS pending_upload_cleanup
  ON upload_sessions(last_activity) WHERE cleaned_at IS NULL;

CREATE TABLE IF NOT EXISTS upload_parts (
  session_id uuid NOT NULL REFERENCES upload_sessions(id) ON DELETE CASCADE,
  part_number integer NOT NULL CHECK (part_number BETWEEN 1 AND 10000),
  etag text NOT NULL CHECK (etag <> ''),
  bytes bigint NOT NULL CHECK (bytes > 0),
  PRIMARY KEY (session_id, part_number)
);

CREATE TABLE IF NOT EXISTS publication_state (
  id integer PRIMARY KEY CHECK (id = 1),
  revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0)
);

INSERT INTO publication_state(id) VALUES (1) ON CONFLICT DO NOTHING;

ALTER TABLE variants ADD COLUMN IF NOT EXISTS attestation jsonb;
ALTER TABLE upload_sessions ADD COLUMN IF NOT EXISTS attestation jsonb;

ALTER TABLE variants ADD COLUMN IF NOT EXISTS pending_publication boolean NOT NULL DEFAULT false;
ALTER TABLE upload_sessions ADD COLUMN IF NOT EXISTS stock_upload boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS vagrant_providers (
  box_name text NOT NULL,
  version text NOT NULL,
  provider text NOT NULL,
  architecture text NOT NULL,
  expected_sha256 text CHECK (expected_sha256 ~ '^[0-9a-f]{64}$'),
  default_architecture boolean,
  PRIMARY KEY (box_name, version, provider, architecture),
  FOREIGN KEY (box_name, version) REFERENCES releases(box_name, version) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS vagrant_upload_grants (
  digest text PRIMARY KEY,
  token_sha256 text NOT NULL,
  box_name text NOT NULL,
  version text NOT NULL,
  provider text NOT NULL,
  architecture text NOT NULL,
  expected_sha256 text,
  expires_at timestamptz NOT NULL,
  FOREIGN KEY (box_name, version) REFERENCES releases(box_name, version) ON DELETE CASCADE
);

ALTER TABLE boxes ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE releases ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE vagrant_providers ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE variants ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();

ALTER TABLE boxes ADD COLUMN IF NOT EXISTS metadata_dirty boolean NOT NULL DEFAULT false;
