import { readFile } from "node:fs/promises";
import pg from "pg";

const schema = await readFile(new URL("schema.sql", import.meta.url), "utf8");
const schemaVersion = 3;
const { Pool } = pg;

const catalogueQuery = `
  WITH matches AS MATERIALIZED (
    SELECT box.name, box.description, latest.version, latest.notes, latest.released_at
    FROM boxes AS box
    CROSS JOIN LATERAL (
      SELECT release.version, release.notes, release.released_at
      FROM releases AS release
      WHERE release.box_name = box.name AND release.status = 'published'
        AND EXISTS (
          SELECT 1
          FROM variants AS variant
          WHERE variant.box_name = release.box_name AND variant.version = release.version
            AND NOT variant.pending_publication
            AND (cardinality($2::text[]) = 0 OR variant.provider = ANY($2::text[]))
            AND ($3::text = '' OR variant.architecture = $3)
        )
      ORDER BY release.released_at DESC, string_to_array(release.version, '.')::integer[] DESC
      LIMIT 1
    ) AS latest
    WHERE $1::text = '' OR strpos(lower(box.name || ' ' || box.description), $1) > 0
  ), selection AS (
    SELECT *
    FROM matches
    ORDER BY CASE WHEN $4 = 'recent' THEN released_at END DESC, name COLLATE "C"
    LIMIT $5 OFFSET $6
  )
  SELECT totals.total, selection.*, variants.artifacts
  FROM (SELECT count(*) AS total FROM matches) AS totals
  LEFT JOIN selection ON true
  LEFT JOIN LATERAL (
    SELECT jsonb_agg(
      jsonb_build_object(
        'provider', variant.provider,
        'architecture', variant.architecture,
        'bytes', artifact.bytes,
        'sha256', artifact.sha256
      ) ORDER BY variant.provider COLLATE "C", variant.architecture COLLATE "C"
    ) AS artifacts
    FROM variants AS variant
    JOIN artifacts AS artifact USING (sha256)
    WHERE variant.box_name = selection.name AND variant.version = selection.version
      AND NOT variant.pending_publication
      AND (cardinality($2::text[]) = 0 OR variant.provider = ANY($2::text[]))
      AND ($3::text = '' OR variant.architecture = $3)
  ) AS variants ON true
  ORDER BY CASE WHEN $4 = 'recent' THEN selection.released_at END DESC, selection.name COLLATE "C"
`;

const boxQuery = `
  SELECT box.name, box.description, release.version, release.notes, release.released_at,
    variants.artifacts
  FROM boxes AS box
  JOIN releases AS release ON release.box_name = box.name
  CROSS JOIN LATERAL (
    SELECT jsonb_agg(
      jsonb_build_object(
        'provider', variant.provider,
        'architecture', variant.architecture,
        'bytes', artifact.bytes,
        'sha256', artifact.sha256,
        'defaultArchitecture', declared.default_architecture
      ) ORDER BY variant.provider COLLATE "C", variant.architecture COLLATE "C"
    ) AS artifacts
    FROM variants AS variant
    JOIN artifacts AS artifact USING (sha256)
    LEFT JOIN vagrant_providers AS declared USING (box_name, version, provider, architecture)
    WHERE variant.box_name = release.box_name AND variant.version = release.version
      AND (NOT variant.pending_publication OR release.version = $2)
  ) AS variants
  WHERE box.name = $1 AND (
    release.status = 'published' OR (release.status = 'publishing' AND release.version = $2)
  )
  ORDER BY release.released_at DESC NULLS LAST, string_to_array(release.version, '.')::integer[] DESC
`;

function releaseFromRow(row) {
  return {
    version: row.version,
    notes: row.notes,
    releasedAt: row.released_at?.toISOString() ?? null,
    artifacts: (row.artifacts ?? []).map(artifact => ({
      ...artifact,
      path: `/artifacts/${artifact.sha256}.box`,
    })),
  };
}

function checkedNumber(value, defaultValue, maximum) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 1 ? Math.min(maximum, number) : defaultValue;
}

export async function openDatabase(connectionString) {
  if (!connectionString) throw new Error("A PostgreSQL connection string is required.");
  const options = {
    connectionString,
    connectionTimeoutMillis: 2000,
    idleTimeoutMillis: 10000,
    statement_timeout: 10000,
    query_timeout: 12000,
  };
  const pool = new Pool({ ...options, max: 4 });
  const cataloguePool = new Pool({ ...options, max: 2 });
  cataloguePool.on("error", error => console.error("Idle catalogue connection closed", error.code || error.name));
  pool.on("error", error => console.error("Idle PostgreSQL connection closed", error.code || error.name));

  async function runTransaction(operation) {
    const client = await pool.connect();
    let discard;
    try {
      await client.query("BEGIN");
      const result = await operation(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        discard = rollbackError;
      }
      throw error;
    } finally {
      client.release(discard);
    }
  }

  let initialization;
  function ensureSchema() {
    initialization ??= runTransaction(async client => {
      await client.query("SELECT pg_advisory_xact_lock(634718216)");
      await client.query("CREATE TABLE IF NOT EXISTS cinc_boxes_schema_migrations (version integer PRIMARY KEY)");
      const applied = await client.query("SELECT 1 FROM cinc_boxes_schema_migrations WHERE version = $1", [schemaVersion]);
      if (applied.rowCount) return;
      await client.query(schema);
      await client.query("INSERT INTO cinc_boxes_schema_migrations (version) VALUES ($1)", [schemaVersion]);
    }).catch(error => {
      initialization = undefined;
      throw error;
    });
    return initialization;
  }

  async function query(text, params) {
    await ensureSchema();
    return pool.query(text, params);
  }

  return {
    query,
    close: () => Promise.all([pool.end(), cataloguePool.end()]),
    async transaction(operation) {
      await ensureSchema();
      return runTransaction(operation);
    },
    async catalogue({ query: search = "", providers = [], architecture = "", sort = "recent", page, limit } = {}) {
      const selectedPage = checkedNumber(page, 1, 1000000);
      const selectedLimit = checkedNumber(limit, 25, 100);
      await ensureSchema();
      const { rows } = await cataloguePool.query(catalogueQuery, [
        search?.trim().toLowerCase() ?? "", providers ?? [], architecture ?? "", sort === "name" ? "name" : "recent",
        selectedLimit, (selectedPage - 1) * selectedLimit,
      ]);
      return {
        boxes: rows.filter(row => row.name !== null).map(row => ({
          name: row.name, description: row.description, versions: [releaseFromRow(row)],
        })),
        total: Number(rows[0].total),
        page: selectedPage,
        limit: selectedLimit,
      };
    },
    async getBox(name, { client, includingPublishing = null } = {}) {
      const params = [name, includingPublishing];
      const { rows } = await (client ? client.query(boxQuery, params) : query(boxQuery, params));
      if (!rows.length) return undefined;
      return { name: rows[0].name, description: rows[0].description, versions: rows.map(releaseFromRow) };
    },
  };
}
