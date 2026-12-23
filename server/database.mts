import { readFile } from "node:fs/promises";
import pg from "pg";
import type { QueryResult } from "pg";
import { z } from "zod/mini";

const schema = (await Promise.all(["schema.sql", "identity.sql", "delivery.sql", "security.sql", "registry.sql", "performance.sql", "operations.sql", "workspace.sql"].map(
  file => readFile(new URL(file, import.meta.url), "utf8"),
))).join("\n");
const schemaVersion = 9;
const { Pool } = pg;

export interface DatabaseClient {
  query(text: string, params?: unknown[]): Promise<QueryResult<Record<string, unknown>>>;
}

interface CatalogueOptions {
  query?: string | null;
  providers?: string[] | null;
  architecture?: string | null;
  sort?: string;
  page?: unknown;
  limit?: unknown;
}

const storedArtifactSchema = z.looseObject({
  provider: z.string(),
  architecture: z.string(),
  bytes: z.number(),
  sha256: z.string(),
  defaultArchitecture: z.optional(z.nullable(z.boolean())),
});
const registryArtifactSchema = z.extend(storedArtifactSchema, { path: z.string() });
const registryReleaseSchema = z.looseObject({
  version: z.string(),
  notes: z.string(),
  releasedAt: z.nullable(z.string()),
  artifacts: z.array(registryArtifactSchema),
});
export const registryBoxSchema = z.looseObject({
  name: z.string(),
  description: z.string(),
  versions: z.array(registryReleaseSchema),
});
export type RegistryBox = z.infer<typeof registryBoxSchema>;
export type RegistryArtifact = z.infer<typeof registryArtifactSchema>;

const boxRowSchema = z.object({
  lifecycle: z.string(),
  replacement: z.nullable(z.string()),
  name: z.string(),
  description: z.string(),
  version: z.string(),
  notes: z.string(),
  released_at: z.nullable(z.date()),
  artifacts: z.nullable(z.array(storedArtifactSchema)),
});
const catalogueTotalSchema = z.union([z.string(), z.number()]);
const catalogueRowSchema = z.union([
  z.extend(boxRowSchema, { total: catalogueTotalSchema }),
  z.object({ name: z.null(), total: catalogueTotalSchema }),
]);

const catalogueQuery = `
  WITH matches AS MATERIALIZED (
    SELECT box.name, box.description, box.lifecycle, public_replacement(box.replacement) AS replacement, latest.version, latest.notes, latest.released_at
    FROM boxes AS box
    CROSS JOIN LATERAL (
      SELECT release.version, release.notes, release.released_at
      FROM releases AS release
      WHERE release.box_name = box.name AND release.status = 'published' AND release.revoked_at IS NULL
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
    WHERE box.lifecycle <> 'retired' AND ($1::text = '' OR strpos(lower(box.name || ' ' || box.description), $1) > 0)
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
  SELECT box.name, box.description, box.lifecycle, public_replacement(box.replacement) AS replacement, release.version, release.notes, release.released_at,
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
        'checksumOrigin', variant.checksum_origin,
        'defaultArchitecture', declared.default_architecture
      ) ORDER BY variant.provider COLLATE "C", variant.architecture COLLATE "C"
    ) AS artifacts
    FROM variants AS variant
    JOIN artifacts AS artifact USING (sha256)
    LEFT JOIN vagrant_providers AS declared USING (box_name, version, provider, architecture)
    WHERE variant.box_name = release.box_name AND variant.version = release.version
      AND (NOT variant.pending_publication OR release.version = $2)
  ) AS variants
  WHERE box.name = $1 AND ($3::boolean OR box.lifecycle <> 'retired') AND ($3::boolean OR release.revoked_at IS NULL) AND (
    release.status = 'published' OR (release.status = 'publishing' AND release.version = $2)
  )
  ORDER BY release.released_at DESC NULLS LAST, string_to_array(release.version, '.')::integer[] DESC
`;

function lifecycleFields(row: z.infer<typeof boxRowSchema>) {
  return row.lifecycle === "active" ? {} : { lifecycle: row.lifecycle, replacement: row.replacement };
}

function releaseFromRow(row: z.infer<typeof boxRowSchema>): z.infer<typeof registryReleaseSchema> {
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

function checkedNumber(value: unknown, defaultValue: number, maximum: number) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 1 ? Math.min(maximum, number) : defaultValue;
}

function databaseErrorCode(error: Error) {
  return "code" in error && typeof error.code === "string" && error.code ? error.code : error.name;
}

export async function openDatabase(connectionString: string | undefined) {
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
  cataloguePool.on("error", error => console.error("Idle catalogue connection closed", databaseErrorCode(error)));
  pool.on("error", error => console.error("Idle PostgreSQL connection closed", databaseErrorCode(error)));

  async function runTransaction<T>(operation: (client: DatabaseClient) => Promise<T>) {
    const client = await pool.connect();
    let discard: Error | boolean | undefined;
    try {
      await client.query("BEGIN");
      const result = await operation(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        discard = rollbackError instanceof Error ? rollbackError : true;
      }
      throw error;
    } finally {
      client.release(discard);
    }
  }

  let initialization: Promise<void> | undefined;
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

  async function query(text: string, params?: unknown[]) {
    await ensureSchema();
    return pool.query<Record<string, unknown>, unknown[]>(text, params);
  }

  // Cache the raw rows. Parsing a fresh copy prevents callers that rewrite
  // paths or facets from changing subsequent results.
  const pages = new Map<string, string>();
  async function catalogueRows(params: unknown[]): Promise<unknown[]> {
    const stamp = await cataloguePool.query<{ revision: string }>("SELECT revision FROM catalogue_revision WHERE singleton");
    const key = JSON.stringify([stamp.rows[0].revision, params]);
    const hit = pages.get(key);
    if (hit) return JSON.parse(hit, (name, value: unknown) =>
      name === "released_at" && typeof value === "string" ? new Date(value) : value) as unknown[];
    const { rows } = await cataloguePool.query<Record<string, unknown>>(catalogueQuery, params);
    const encoded = JSON.stringify(rows);
    if (encoded.length <= 131072 && key.length <= 2048) {
      if (pages.size >= 32) pages.delete(pages.keys().next().value ?? "");
      pages.set(key, encoded);
    }
    return rows;
  }

  return {
    query,
    close: () => Promise.all([pool.end(), cataloguePool.end()]),
    async transaction<T>(operation: (client: DatabaseClient) => Promise<T>) {
      await ensureSchema();
      return runTransaction(operation);
    },
    async catalogue({ query: search = "", providers = [], architecture = "", sort = "recent", page, limit }: CatalogueOptions = {}) {
      const selectedPage = checkedNumber(page, 1, 1000000);
      const selectedLimit = checkedNumber(limit, 25, 100);
      await ensureSchema();
      const rows = await catalogueRows([
        search?.trim().toLowerCase() ?? "", providers ?? [], architecture ?? "", sort === "name" ? "name" : "recent",
        selectedLimit, (selectedPage - 1) * selectedLimit,
      ]);
      const selection = rows.map(row => catalogueRowSchema.parse(row));
      return {
        boxes: selection.filter(row => row.name !== null).map(row => ({
          ...lifecycleFields(row), name: row.name, description: row.description, versions: [releaseFromRow(row)],
        })),
        total: Number(selection[0].total),
        page: selectedPage,
        limit: selectedLimit,
      };
    },
    async getBox(name: string, { client, includingPublishing = null, includeRevoked = false }: {
      client?: DatabaseClient;
      includingPublishing?: string | null;
      includeRevoked?: boolean;
    } = {}): Promise<RegistryBox | undefined> {
      const params = [name, includingPublishing, includeRevoked];
      const { rows } = await (client?.query(boxQuery, params) ?? query(boxQuery, params));
      const versions = rows.map(row => boxRowSchema.parse(row));
      const [box] = versions;
      if (!box) return undefined;
      return { ...lifecycleFields(box), name: box.name, description: box.description, versions: versions.map(releaseFromRow) };
    },
  };
}

export type Database = Awaited<ReturnType<typeof openDatabase>>;
