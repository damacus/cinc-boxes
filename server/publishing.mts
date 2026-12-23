import { recordBento } from "./dashboard.mts";
import { checkNamespaceQuota, securityLimits } from "./security.mts";
import { checkOrigin, sessionDigest } from "./identity.mts";
import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { z } from "zod/mini";
import { vagrantPublishing, type VagrantUploadGrant } from "./vagrant-publishing.mts";
import { architectures, providers } from "../src/catalog.ts";
import { namespaceReport, setEvents } from "./workspace.mts";
import { HttpError, inspectArchive, problem } from "./archives.mts";
import { registryBoxSchema, type Database, type DatabaseClient, type RegistryBox } from "./database.mts";
import type { ObjectStore } from "./object-store.mts";
import {
  isRecord, releaseRowSchema, releaseStatus,
  type AllowArchive, type DatabaseProvider, type ReadJson, type ReleaseRow,
} from "./publishing-types.mts";

const identifier = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const versionPattern = /^\d{1,9}\.\d{1,9}\.\d{1,9}$/;
const checksumPattern = /^[a-f0-9]{64}$/;
const uploadLimit = 32 * 1024 ** 3;
const partSize = 8 * 1024 ** 2;
const maxStreamingUploads = 8;
const stockHeartbeatMs = 15_000;
const activeSince = "statement_timestamp() - CASE WHEN stock_upload THEN interval '90 seconds' ELSE interval '24 hours' END";
const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/;

const scheduleTime = z.nullable(z.iso.datetime({ offset: true }));
const checksumRow = z.object({ sha256: z.string() });
const boxRow = z.object({ name: z.string(), description: z.string(), created_at: z.date() });
const publishingArtifacts = z.array(z.object({
  provider: z.string(), architecture: z.string(), sha256: z.string(), bytes: z.number(), createdAt: z.string(),
}));
// PostgreSQL reports bigint columns as strings and JSON aggregates carry numbers.
const databaseBytes = z.union([z.string(), z.number()]);
const releaseIdentityRow = z.object({ box_name: z.string(), version: z.string() });
const uploadSessionRow = z.extend(releaseIdentityRow, {
  id: z.string(), provider: z.string(), architecture: z.string(),
  staging_key: z.string(), upload_id: z.nullable(z.string()), bytes: databaseBytes, expected_sha256: z.nullable(z.string()),
  status: z.enum(["open", "completing", "completed", "abandoned"]), sha256: z.nullable(z.string()),
  checksum_origin: z.enum(["local", "upstream"]), source_url: z.nullable(z.string()), attestation: z.unknown(),
  stock_upload: z.boolean(), append_variant: z.boolean(),
});
const activeUploadSessionRow = z.extend(uploadSessionRow, { active: z.boolean() });
const staleUploadSessionRow = z.pick(uploadSessionRow, { id: true, staging_key: true, upload_id: true });
const uploadPartRow = z.object({ part_number: z.number(), etag: z.string(), bytes: databaseBytes });

type UploadSession = z.infer<typeof activeUploadSessionRow>;
type UploadPart = { partNumber: number; etag: string; bytes: number };
type PublishingArtifact = { provider: string; architecture: string; sha256: string; bytes: number; createdAt?: string };
export type PublishingRelease = ReturnType<typeof versionState>;
export type PublishingBox = { name: string; lifecycle?: string; description: string; createdAt: Date; versions: PublishingRelease[] };

export const artifactKey = (checksum: string) => `artifacts/${checksum}.box`;
export const metadataKey = (name: string) => `published/metadata/${name}.json`;
export const publishedArtifactKey = (checksum: string) => `published/artifacts/${checksum}.json`;

function boxIdentity(name: unknown) {
  if (typeof name !== "string") problem(400, "Use a lowercase namespace/box name.");
  const parts = name.split("/");
  if (parts.length !== 2 || !parts.every(part => identifier.test(part))) problem(400, "Use a lowercase namespace/box name.");
  return { name, namespace: parts[0] };
}

export function namespaceOf(name: unknown) {
  return boxIdentity(name).namespace;
}

async function* archiveChunks(request: IncomingMessage) {
  const body: AsyncIterable<unknown> = request;
  for await (const chunk of body) {
    if (!Buffer.isBuffer(chunk)) problem(400, "Upload an archive.");
    yield chunk;
  }
}

function bearerDigest(request: IncomingMessage) {
  const match = /^Bearer (\S{1,512})$/.exec(request.headers.authorization || "");
  if (!match || match[1].startsWith("session_")) problem(401, "Enter a publishing token.");
  return createHash("sha256").update(match[1]).digest("hex");
}

async function recordTokenUse(client: DatabaseClient, digest: string) {
  await client.query(`WITH touched AS (UPDATE service_accounts SET last_used_at=clock_timestamp()
    WHERE token_sha256=$1 AND revoked_at IS NULL AND expires_at>now()
    AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute'))
    UPDATE cli_tokens SET last_used_at=clock_timestamp()
    WHERE token_sha256=$1 AND revoked_at IS NULL
    AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`, [digest]);
}

async function authorised(client: DatabaseClient, namespace: string, digest: string) {
  const result = await client.query(
    "SELECT 1 FROM publisher_access WHERE namespace = $1 AND token_sha256 = $2 AND verified_at IS NOT NULL",
    [namespace, digest],
  );
  if (!result.rowCount) problem(403, "A verified maintainer of this namespace must perform this action.");
  await recordTokenUse(client, digest);
}

export async function provisionMaintainers(database: Database, config: string | undefined) {
  const namespaces: unknown = JSON.parse(config || "{}");
  if (!isRecord(namespaces)) throw new Error("Invalid BOX_NAMESPACE_MAINTAINERS");
  await database.transaction(async client => {
    for (const [name, value] of Object.entries(namespaces).sort(([a], [b]) => a.localeCompare(b))) {
      const digests: unknown[] = Array.isArray(value) ? value : [value];
      if (!identifier.test(name) || !digests.every(digest => typeof digest === "string" && checksumPattern.test(digest))) {
        throw new Error("Invalid namespace maintainer configuration");
      }
      await client.query("INSERT INTO namespaces (name) VALUES ($1) ON CONFLICT DO NOTHING", [name]);
      for (const digest of new Set(digests)) {
        await client.query(`INSERT INTO namespace_maintainers (namespace, token_sha256, verified_at)
          VALUES ($1,$2,now()) ON CONFLICT DO NOTHING`, [name, digest]);
      }
    }
  });
}

function versionState(row: ReleaseRow, artifacts: PublishingArtifact[] = []) {
  return {
    version: row.version,
    notes: row.notes,
    createdAt: row.created_at,
    state: row.status,
    ...(row.revoked_at && { revoked: true }),
    releasedAt: row.status === "published" ? row.released_at : undefined,
    artifacts,
  };
}

export function publishing({ database, storage, tar, origin, limits = securityLimits({}) }: { limits?: ReturnType<typeof securityLimits>; origin?: string; database: DatabaseProvider; storage: ObjectStore; tar: string }) {
  let streamingUploads = 0;

  function reserveUpload() {
    if (streamingUploads >= maxStreamingUploads) problem(503, "Too many uploads in progress. Try again shortly.");
    streamingUploads++;
    return () => { streamingUploads--; };
  }

  async function list(db: DatabaseClient, digest: string, { namespace = null, name = null }: { namespace?: string | null; name?: string | null } = {}) {
    const verified = await db.query("SELECT 1 FROM publisher_access WHERE token_sha256=$1 AND verified_at IS NOT NULL LIMIT 1", [digest]);
    if (!verified.rowCount) problem(403, "Enter a verified namespace publishing token.");
    await recordTokenUse(db, digest);
    const { rows } = await db.query(`
      SELECT b.name, b.description, b.lifecycle, b.created_at AS box_created_at, r.version, r.notes, r.status, r.revoked_at, r.released_at, r.created_at,
        COALESCE((SELECT json_agg(json_build_object(
          'provider', v.provider, 'architecture', v.architecture, 'sha256', v.sha256, 'bytes', a.bytes, 'createdAt', v.created_at
        ) ORDER BY v.provider, v.architecture)
        FROM variants v JOIN artifacts a USING (sha256)
        WHERE v.box_name=b.name AND v.version=r.version), '[]') AS artifacts
      FROM boxes b JOIN publisher_access m ON m.namespace=b.namespace
      LEFT JOIN releases r ON r.box_name=b.name
      WHERE m.token_sha256=$1 AND m.verified_at IS NOT NULL
        AND ($2::text IS NULL OR b.namespace=$2) AND ($3::text IS NULL OR b.name=$3)
      ORDER BY b.name, r.released_at DESC NULLS FIRST, r.version DESC`, [digest, namespace, name]);
    const boxes = new Map<string, PublishingBox>();
    for (const row of rows) {
      const { name, description, created_at: createdAt } = boxRow.parse({ ...row, created_at: row.box_created_at });
      let box = boxes.get(name);
      if (!box) {
        box = { name, description, createdAt, lifecycle: z.enum(["active", "deprecated", "retired"]).parse(row.lifecycle), versions: [] };
        boxes.set(name, box);
      }
      if (row.version !== null) box.versions.push(versionState(releaseRowSchema.parse(row), publishingArtifacts.parse(row.artifacts)));
    }
    return [...boxes.values()];
  }

  async function allowPublishing(client: DatabaseClient, name: string) {
    const { rows: [box] } = await client.query("SELECT lifecycle FROM boxes WHERE name=$1 FOR SHARE", [name]);
    if (box?.lifecycle === "retired") problem(409, "This box has been retired.");
    return box;
  }

  async function releaseRow(client: DatabaseClient, name: string, version: string | null) {
    await allowPublishing(client, name);
    const { rows } = await client.query("SELECT * FROM releases WHERE box_name=$1 AND version=$2 FOR UPDATE", [name, version]);
    if (!rows[0]) problem(404, "Version not found.");
    if (rows[0].revoked_at) problem(409, "Restore this release before changing it.");
    return releaseRowSchema.parse(rows[0]);
  }

  async function getSession(client: DatabaseClient, id: string, digest: string, lock = false) {
    if (!uuid.test(id)) problem(404, "Upload session not found.");
    const { rows } = await client.query(
      `SELECT *, last_activity >= ${activeSince} AS active FROM upload_sessions WHERE id=$1${lock ? " FOR UPDATE" : ""}`, [id],
    );
    if (!rows[0]) problem(404, "Upload session not found.");
    const session = activeUploadSessionRow.parse(rows[0]);
    await authorised(client, namespaceOf(session.box_name), digest);
    return session;
  }

  async function partList(client: DatabaseClient, id: string): Promise<UploadPart[]> {
    const { rows } = await client.query("SELECT part_number, etag, bytes FROM upload_parts WHERE session_id=$1 ORDER BY part_number", [id]);
    return rows.map(row => {
      const { part_number: partNumber, etag, bytes } = uploadPartRow.parse(row);
      return { partNumber, etag, bytes: Number(bytes) };
    });
  }

  function sessionInfo(session: { id: string | null; status: UploadSession["status"]; sha256?: string | null }, parts: UploadPart[] = []) {
    return { id: session.id, partSize, state: session.status, sha256: session.sha256,
      parts: parts.map(({ partNumber, bytes }) => ({ partNumber, bytes })) };
  }

  async function startUpload(db: Database, digest: string, box: string | null, version: string | null, payload: Record<string, unknown>, stockUpload = false) {
    const { name, namespace } = boxIdentity(box);
    const { provider, architecture, bytes, sha256, checksumOrigin = "local", sourceUrl = null, attestation = null } = payload;
    const expected = sha256;
    if (typeof provider !== "string" || !Object.hasOwn(providers, provider)
      || typeof architecture !== "string" || !architectures.includes(architecture)) problem(400, "Choose a valid provider and architecture.");
    if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 1 || bytes > uploadLimit) problem(400, "Box must be between 1 byte and 32 GiB.");
    if (!(stockUpload && expected === null) && (typeof expected !== "string" || !checksumPattern.test(expected))) problem(400, "A valid SHA-256 is required to resume an upload.");
    if (checksumOrigin !== "local" && checksumOrigin !== "upstream") problem(400, "Choose a valid checksum origin.");
    if (sourceUrl !== null && (typeof sourceUrl !== "string" || sourceUrl.length > 2048 || !/^https?:\/\//.test(sourceUrl))) {
      problem(400, "Provide an HTTP or HTTPS provenance URL.");
    }
    if (attestation !== null && (!isRecord(attestation)
      || JSON.stringify(attestation).length > 4096)) problem(400, "Provide a compact attestation record.");
    return db.transaction(async client => {
      await authorised(client, namespace, digest);
      const release = await releaseRow(client, name, version);
      const identity = [name, version, provider, architecture];
      const match = "box_name=$1 AND version=$2 AND provider=$3 AND architecture=$4";
      const existing = (await client.query(`SELECT sha256 FROM variants WHERE ${match}`, identity)).rows[0];
      if (existing) {
        const { sha256 } = checksumRow.parse(existing);
        if (expected !== null && expected !== sha256) problem(409, "That variant already references different bytes.");
        return { status: 200, value: sessionInfo({ id: null, status: "completed", sha256 }) };
      }
      const append = release.status === "published" && payload.appendVariant === true;
      if (release.status !== "draft" && !stockUpload && !append) problem(409, "This release can no longer accept variants.");
      const { rows: [row] } = await client.query(`SELECT * FROM upload_sessions WHERE ${match}
        AND status IN ('open','completing') AND last_activity >= ${activeSince} FOR UPDATE`, identity);
      if (row) {
        const current = uploadSessionRow.parse(row);
        if (stockUpload || current.stock_upload) problem(409, "An upload for this variant is in progress. Try again after it completes or expires.");
        if (Number(current.bytes) !== bytes || current.expected_sha256 !== expected) problem(409, "An upload for a different archive is in progress.");
        await client.query("UPDATE upload_sessions SET last_activity=clock_timestamp() WHERE id=$1", [current.id]);
        return { status: 200, value: sessionInfo(current, await partList(client, current.id)) };
      }
      await client.query(`UPDATE upload_sessions SET status='abandoned' WHERE ${match}
        AND status IN ('open','completing') AND last_activity < ${activeSince}`, identity);
      const id = randomUUID();
      await checkNamespaceQuota(client, namespace, bytes, limits);
      const key = `staging/${id}.box`;
      await client.query(`INSERT INTO upload_sessions
        (id, box_name, version, provider, architecture, staging_key, bytes, expected_sha256, checksum_origin, source_url, attestation, stock_upload, append_variant)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [id, ...identity, key, bytes, expected, checksumOrigin, sourceUrl, attestation, stockUpload, append]);
      return { status: 201, value: sessionInfo({ id, status: "open" }) };
    });
  }

  function ensureActive(session: UploadSession) {
    if (session.status === "abandoned" || !session.active) {
      problem(410, "This upload session has expired. Start a new upload.");
    }
  }

  function checkPart(session: UploadSession, number: number, length: number) {
    ensureActive(session);
    if (session.status !== "open") problem(409, "This upload is no longer accepting parts.");
    const bytes = Math.min(partSize, Number(session.bytes) - (number - 1) * partSize);
    if (number < 1 || bytes < 1 || length !== bytes) problem(400, "Part length does not match the upload session.");
  }

  async function storePart(db: Database, digest: string, id: string, number: number, body: Buffer) {
    return db.transaction(async client => {
      const session = await getSession(client, id, digest, true);
      checkPart(session, number, body.length);
      if (!session.upload_id) {
        const [existing] = await storage.listMultipart(session.staging_key);
        session.upload_id = existing ?? await storage.createMultipart(session.staging_key);
      }
      const etag = await storage.uploadPart(session.staging_key, session.upload_id, number, body, body.length);
      await client.query(`INSERT INTO upload_parts (session_id, part_number, etag, bytes) VALUES ($1,$2,$3,$4)
        ON CONFLICT (session_id, part_number) DO UPDATE SET etag=EXCLUDED.etag, bytes=EXCLUDED.bytes`, [id, number, etag, body.length]);
      await client.query("UPDATE upload_sessions SET upload_id=$2, last_activity=clock_timestamp() WHERE id=$1", [id, session.upload_id]);
      return { partNumber: number, bytes: body.length };
    });
  }

  async function uploadPart(db: Database, digest: string, id: string, number: number, request: IncomingMessage, allowArchive: AllowArchive) {
    if (request.headers["content-type"]?.split(";")[0] !== "application/octet-stream") problem(415, "Upload an archive part.");
    const length = Number(request.headers["content-length"]);
    checkPart(await getSession(db, id, digest), number, length);
    const releaseSlot = reserveUpload();
    try {
      allowArchive();
      // The client can take minutes to send a part. Hold no database
      // connection or session lock while receiving its bytes.
      const body = Buffer.allocUnsafe(length);
      let received = 0;
      for await (const chunk of archiveChunks(request)) {
        if (received + chunk.length > length) problem(400, "Part length does not match the upload session.");
        received += chunk.copy(body, received);
      }
      if (received !== length) problem(400, "Part length does not match the upload session.");
      return await storePart(db, digest, id, number, body);
    } finally {
      releaseSlot();
    }
  }

  async function complete(db: Database, digest: string, id: string) {
    const identity = await getSession(db, id, digest);
    if (identity.status === "completed") return sessionInfo(identity);
    await db.transaction(async client => {
      const session = await getSession(client, id, digest, true);
      if (session.status === "completed") return;
      ensureActive(session);
      const parts = await partList(client, id);
      if (parts.length !== Math.ceil(Number(session.bytes) / partSize)) problem(409, "Upload all parts before completing.");
      await client.query("UPDATE upload_sessions SET status='completing', last_activity=clock_timestamp() WHERE id=$1", [id]);
    });
    try {
      return await db.transaction(async client => {
        const release = await releaseRow(client, identity.box_name, identity.version);
        const session = await getSession(client, id, digest, true);
        if (session.status === "completed") return sessionInfo(session);
        ensureActive(session);
        if (release.status !== "draft" && !session.stock_upload && !(session.append_variant && release.status === "published")) problem(409, "This release can no longer accept variants.");
        const parts = await partList(client, id);
        if (!await storage.stat(session.staging_key)) {
          if (!session.upload_id) throw new Error("Upload session has no multipart upload ID.");
          await storage.finishMultipart(session.staging_key, session.upload_id, parts);
        }
        const stream = await storage.open(session.staging_key);
        const verified = await inspectArchive(stream.body, session.provider, session.architecture, tar);
        if (verified.bytes !== Number(session.bytes) || (session.expected_sha256 && verified.sha256 !== session.expected_sha256)) {
          problem(422, "Box size or SHA-256 does not match the upload session.");
        }
        const target = artifactKey(verified.sha256);
        await storage.promote(session.staging_key, target);
        const stored = await storage.stat(target);
        if (!stored || stored.bytes !== verified.bytes) problem(503, "The verified archive is not yet readable.");
        await authorised(client, namespaceOf(session.box_name), digest);
        await client.query("INSERT INTO artifacts (sha256,bytes) VALUES ($1,$2) ON CONFLICT DO NOTHING", [verified.sha256, verified.bytes]);
        await client.query(`INSERT INTO variants
          (box_name,version,provider,architecture,sha256,checksum_origin,source_url,attestation,pending_publication)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [session.box_name, session.version, session.provider, session.architecture,
          verified.sha256, session.checksum_origin, session.source_url, session.attestation, release.status === "published"]);
        await client.query("UPDATE upload_sessions SET status='completed', sha256=$2, last_activity=clock_timestamp() WHERE id=$1", [id, verified.sha256]);
        return sessionInfo({ ...session, status: "completed", sha256: verified.sha256 });
      });
    } catch (error) {
      if (isRecord(error) && error.status === 422) {
        await db.query("UPDATE upload_sessions SET status='abandoned' WHERE id=$1 AND status='completing'", [id]);
      }
      throw error;
    }
  }

  async function writeSnapshot(client: DatabaseClient, candidate: RegistryBox) {
    const { name } = candidate;
    const key = metadataKey(name);
    for (let attempt = 0; ; attempt++) {
      const previous = await storage.readJson(key, { withEtag: true });
      if (previous && !previous.etag) problem(503, "The object store did not supply a metadata version.");
      const prior = previous ? registryBoxSchema.parse(previous.value) : null;
      const versions = new Map(prior?.versions.map(item => [item.version, item]));
      candidate.versions.forEach(item => versions.set(item.version, item));
      const snapshot = { ...candidate, versions: [...versions.values()].sort((a, b) =>
        (b.releasedAt ?? "").localeCompare(a.releasedAt ?? "") || b.version.localeCompare(a.version, "en", { numeric: true })) };
      try {
        await storage.writeJson(key, snapshot, { etag: previous?.etag ?? null });
        break;
      } catch (error) {
        const metadata = isRecord(error) ? error.$metadata : undefined;
        const status = isRecord(metadata) ? metadata.httpStatusCode : undefined;
        if ((status !== 409 && status !== 412) || attempt >= 3) throw error;
      }
    }
    await client.query("UPDATE boxes SET metadata_dirty=false WHERE name=$1", [name]);
    await client.query("UPDATE publication_state SET revision=revision+1 WHERE id=1");
  }

  async function refreshMetadata(db: Database, name: string) {
    await db.transaction(async client => {
      await client.query("SELECT revision FROM publication_state WHERE id=1 FOR UPDATE");
      const { rows: [box] } = await client.query("SELECT metadata_dirty FROM boxes WHERE name=$1 FOR UPDATE", [name]);
      if (!box || !z.boolean().parse(box.metadata_dirty)) return;
      const candidate = await db.getBox(name, { client, includeRevoked: true });
      if (candidate) await writeSnapshot(client, candidate);
      else await client.query("UPDATE boxes SET metadata_dirty=false WHERE name=$1", [name]);
    });
  }

  async function editMetadata<T>(db: Database, name: string, edit: (client: DatabaseClient) => Promise<{ value: T; refresh: boolean }>) {
    const result = await db.transaction(async client => {
      const box = await client.query("SELECT 1 FROM boxes WHERE name=$1 FOR UPDATE", [name]);
      if (!box.rowCount) problem(404, "Box not found.");
      const { value, refresh } = await edit(client);
      if (refresh) await client.query("UPDATE boxes SET metadata_dirty=true WHERE name=$1", [name]);
      return { value, refresh };
    });
    if (result.refresh) await refreshMetadata(db, name);
    return result.value;
  }

  async function publish(db: Database, name: string, version: string | null) {
    return db.transaction(async client => {
      await client.query("SELECT revision FROM publication_state WHERE id=1 FOR UPDATE");
      await client.query("SELECT 1 FROM boxes WHERE name=$1 FOR UPDATE", [name]);
      const release = await releaseRow(client, name, version);
      if (release.status === "published") {
        const pending = await client.query("SELECT 1 FROM variants WHERE box_name=$1 AND version=$2 AND pending_publication LIMIT 1", [name, version]);
        if (!pending.rowCount) return versionState(release);
      } else if (release.status !== "publishing") problem(409, "This release has no publication request.");
      const candidate = await db.getBox(name, { client, includingPublishing: version, includeRevoked: true });
      const pending = candidate?.versions.find(item => item.version === version);
      if (!candidate || !pending?.artifacts.length) problem(409, "Upload and verify at least one variant before publishing.");
      for (const artifact of pending.artifacts) {
        const stored = await storage.stat(artifactKey(artifact.sha256));
        if (!stored || stored.bytes !== artifact.bytes) problem(503, "A verified archive is not yet downloadable.");
        await storage.writeJson(publishedArtifactKey(artifact.sha256), { bytes: artifact.bytes });
      }
      await writeSnapshot(client, candidate);
      await client.query("UPDATE variants SET pending_publication=false WHERE box_name=$1 AND version=$2 AND pending_publication", [name, version]);
      await client.query("UPDATE releases SET status='published' WHERE box_name=$1 AND version=$2", [name, version]);
      return versionState({ ...release, status: "published" }, pending.artifacts);
    });
  }

  async function requestRelease(db: Database, digest: string, box: string | null, version: string | null, { allowStockUploads = false, scheduleId = "" } = {}) {
    const { name, namespace } = boxIdentity(box);
    await db.transaction(async client => {
      await authorised(client, namespace, digest);
      const release = await releaseRow(client, name, version);
      if (scheduleId) {
        const current = await client.query(`SELECT 1 FROM releases WHERE box_name=$1 AND version=$2
          AND schedule_id=$3 AND scheduled_at<=now() AND scheduled_by=$4 AND status='draft'`,[name,version,scheduleId,digest]);
        if (!current.rowCount) problem(409,"Schedule changed.");
      }
      if (release.status !== "draft") return;
      const identity = [name, version];
      const result = await client.query("SELECT 1 FROM variants WHERE box_name=$1 AND version=$2 LIMIT 1", identity);
      if (!result.rowCount) problem(409, "Upload and verify at least one variant before publishing.");
      // Verified variants can go live while other stock uploads are still streaming.
      // Those uploads append their variants after verification under the same release lock.
      const active = await client.query(`SELECT 1 FROM upload_sessions WHERE box_name=$1 AND version=$2
        AND status IN ('open','completing') AND last_activity >= ${activeSince}
        AND (NOT $3::boolean OR NOT stock_upload) LIMIT 1`, [...identity, allowStockUploads]);
      if (active.rowCount) problem(409, "Complete active uploads before publishing.");
      await client.query("UPDATE releases SET status='publishing', released_at=now(),scheduled_at=NULL,scheduled_by=NULL,schedule_id=NULL,schedule_failure=NULL WHERE box_name=$1 AND version=$2", identity);
    });
    return publish(db, name, version);
  }

  async function maintenance() {
    const db = await database();
    await db.query("DELETE FROM webhook_attempts WHERE attempted_at < now()-interval '7 days'");
    await db.query("DELETE FROM daily_downloads WHERE day < (now() AT TIME ZONE 'UTC')::date-6");
    const due = await db.query(`SELECT box_name,version,scheduled_by,schedule_id FROM releases
      WHERE scheduled_at<=now() AND status='draft' ORDER BY scheduled_at LIMIT 10`);
    for (const row of due.rows) {
      // The release lock and schedule ID distinguish this job from a replacement or cancellation.
      try {
        await requestRelease(db,String(row.scheduled_by),String(row.box_name),String(row.version),
          {scheduleId:String(row.schedule_id)});
      } catch (error) {
        if (!(error instanceof HttpError) || error.status >= 500) {
          console.error("Scheduled publication failed. Maintenance will retry.");
          continue;
        }
        await db.query(`UPDATE releases SET scheduled_at=NULL,scheduled_by=NULL,schedule_id=NULL,schedule_failure=$1
          WHERE schedule_id=$2 AND status='draft'`,[error.message,row.schedule_id]);
      }
    }
    await db.query("DELETE FROM registry_outbox WHERE occurred_at <= now() - interval '7 days'");
    await db.query("DELETE FROM download_leases WHERE expires_at <= now()");
    await db.query("DELETE FROM web_sessions WHERE expires_at <= now()");
    await db.query("DELETE FROM cli_codes WHERE expires_at <= now()");
    await db.query("DELETE FROM vagrant_upload_grants WHERE expires_at <= now()");
    const pending = await db.query(`SELECT r.box_name,r.version FROM releases r
      JOIN boxes b ON b.name=r.box_name WHERE b.lifecycle <> 'retired' AND (status='publishing'
      OR (status='published' AND revoked_at IS NULL AND EXISTS (SELECT 1 FROM variants v WHERE v.box_name=r.box_name AND v.version=r.version
        AND v.pending_publication))) ORDER BY released_at LIMIT 10`);
    for (const row of pending.rows) {
      try {
        const { box_name: name, version } = releaseIdentityRow.parse(row);
        await publish(db, name, version);
      } catch (error) {
        console.error("Publication retry failed:", error instanceof Error ? error.message : error);
      }
    }
    const dirty = await db.query("SELECT name FROM boxes WHERE metadata_dirty ORDER BY name LIMIT 10");
    for (const row of dirty.rows) {
      try {
        await refreshMetadata(db, z.string().parse(row.name));
      } catch (error) {
        console.error("Metadata refresh failed:", error instanceof Error ? error.message : error);
      }
    }
    for (let count = 0; count < 20; count++) {
      const found = await db.transaction(async client => {
        const { rows } = await client.query(`SELECT * FROM upload_sessions WHERE cleaned_at IS NULL
          AND (status IN ('completed','abandoned') OR last_activity < ${activeSince})
          ORDER BY last_activity LIMIT 1 FOR UPDATE SKIP LOCKED`);
        if (!rows[0]) return false;
        const stale = staleUploadSessionRow.parse(rows[0]);
        const multipartIds = await storage.listMultipart(stale.staging_key);
        if (stale.upload_id) multipartIds.push(stale.upload_id);
        for (const id of new Set(multipartIds)) await storage.abortMultipart(stale.staging_key, id);
        await storage.delete(stale.staging_key);
        await client.query(`UPDATE upload_sessions SET cleaned_at=now(),
          status=CASE WHEN status='completed' THEN status ELSE 'abandoned' END WHERE id=$1`, [stale.id]);
        return true;
      });
      if (!found) break;
    }
  }

  async function createBox(db: Database, digest: string, payload: Record<string, unknown>, { reuseExisting = false } = {}): Promise<{ status: number; value: PublishingBox }> {
    const { name, namespace } = boxIdentity(payload.name);
    const { description } = payload;
    if (typeof description !== "string" || !description.trim() || description.length > 250) problem(400, "Enter a description of up to 250 characters.");
    return db.transaction(async client => {
      await authorised(client, namespace, digest);
      const result = await client.query(`INSERT INTO boxes (name,namespace,description) VALUES ($1,$2,$3)
        ON CONFLICT DO NOTHING RETURNING name,description,created_at`, [name, namespace, description.trim()]);
      const [row] = reuseExisting && !result.rowCount
        ? (await client.query("SELECT name,description,created_at FROM boxes WHERE name=$1", [name])).rows
        : result.rows;
      if (!row) problem(409, "That box already exists.");
      const created = boxRow.parse(row);
      return { status: result.rowCount ? 201 : 200,
        value: { name: created.name, description: created.description, createdAt: created.created_at, versions: [] } };
    });
  }

  async function createVersion(db: Database, digest: string, box: string | null, payload: Record<string, unknown>, { reuseExisting = false } = {}) {
    const { name, namespace } = boxIdentity(box);
    const { version, notes = "" } = payload;
    if (typeof version !== "string" || !versionPattern.test(version)) problem(400, "Use a three-component numeric Vagrant version.");
    if (typeof notes !== "string" || notes.length > 2000) problem(400, "Release notes must be at most 2,000 characters.");
    return db.transaction(async client => {
      await authorised(client, namespace, digest);
      if (!await allowPublishing(client, name)) problem(404, "Box not found.");
      const { rows } = await client.query(`INSERT INTO releases (box_name,version,notes) VALUES ($1,$2,$3)
        ON CONFLICT DO NOTHING RETURNING *`, [name, version, notes.trim()]);
      const [row] = reuseExisting && !rows.length
        ? (await client.query("SELECT * FROM releases WHERE box_name=$1 AND version=$2", [name, version])).rows
        : rows;
      if (!row) problem(409, "That version already exists.");
      return { status: rows.length ? 201 : 200, value: versionState(releaseRowSchema.parse(row)) };
    });
  }

  async function route(request: IncomingMessage, url: URL, readJson: ReadJson, allowArchive: AllowArchive) {
    const session = request.headers.authorization === undefined ? sessionDigest(request) : null;
    if (session && request.method !== "GET") checkOrigin(request, origin ?? `http://${request.headers.host}`);
    const digest = session ?? bearerDigest(request);
    const db = await database();
    const { pathname, searchParams } = url;
    const name = searchParams.get("box");
    const version = searchParams.get("version");
    const method = request.method;
    if (pathname === "/api/publish/bento-report" && method === "POST") {
      const body=await readJson(request);
      await db.transaction(async client=>{
        await authorised(client,"bento",digest);
        await recordBento(client,body);
      });
      return {status:200,value:{recorded:true}};
    }
    if (pathname === "/api/publish/namespace" && (method === "GET" || method === "POST")) {
      const namespace = searchParams.get("namespace") ?? "";
      const body = method === "POST" ? await readJson(request) : null;
      const value = await db.transaction(async client => {
        await authorised(client,namespace,digest);
        if (body) await setEvents(client,namespace,body.events);
        return namespaceReport(client,namespace,activeSince);
      });
      return {status:200,value};
    }
    if (pathname === "/api/publish/description" && method === "POST") {
      const target = boxIdentity(name);
      const {description,previous} = await readJson(request);
      if (typeof description !== "string" || !description.trim() || description.length>250 || typeof previous !== "string") {
        problem(400,"Provide the previous description and a new one of up to 250 characters.");
      }
      await authorised(db,target.namespace,digest);
      return {status:200,value:await editMetadata(db,target.name,async client=>{
        await authorised(client,target.namespace,digest);
        await allowPublishing(client,target.name);
        const change = await client.query("UPDATE boxes SET description=$2 WHERE name=$1 AND description=$3",
          [target.name,description.trim(),previous]);
        if (!change.rowCount) problem(409,"The description has changed. Refresh and try again.");
        return {value:{updated:true},refresh:true};
      })};
    }
    if (pathname === "/api/publish/schedule" && method === "POST") {
      const target = boxIdentity(name);
      const parsed = scheduleTime.safeParse((await readJson(request)).at);
      if (!parsed.success) problem(400,"Include a valid date, time and UTC offset or Z.");
      const at = parsed.data;
      if (at !== null && !(Date.parse(at) > Date.now())) problem(400,"Choose a future date and time.");
      await db.transaction(async client=>{
        await authorised(client,target.namespace,digest);
        const release = await releaseRow(client,target.name,version);
        if (release.status !== "draft") problem(409,"Only drafts can be scheduled.");
        if (at !== null) {
          const ready = await client.query("SELECT FROM variants WHERE box_name=$1 AND version=$2 LIMIT 1",[name,version]);
          if (!ready.rowCount) problem(409,"Upload a verified variant before scheduling.");
        }
        await client.query(`UPDATE releases SET scheduled_at=$3,scheduled_by=$4,schedule_id=$5,schedule_failure=NULL
          WHERE box_name=$1 AND version=$2`,[name,version,at === null ? null : new Date(at),at === null ? null : digest,at === null ? null : randomUUID()]);
      });
      return {status:200,value:{at}};
    }
    if (pathname === "/api/publish/boxes") {
      if (method === "GET") return { status: 200, value: await list(db, digest) };
      if (method === "POST") return createBox(db, digest, await readJson(request));
    }
    if (pathname === "/api/publish/versions" && method === "POST") {
      return createVersion(db, digest, name, await readJson(request));
    }
    if (pathname === "/api/publish/release" && method === "POST") {
      return { status: 200, value: await requestRelease(db, digest, name, version) };
    }
    if (pathname === "/api/publish/uploads" && method === "POST") {
      return startUpload(db, digest, name, version, await readJson(request));
    }
    const match = /^\/api\/publish\/uploads\/([^/]+)(?:(\/complete)|\/parts\/(\d{1,5}))?$/.exec(pathname);
    if (match) {
      const [, id, completion, part] = match;
      if (completion && method === "POST") return { status: 200, value: await complete(db, digest, id) };
      if (part && method === "PUT") return { status: 200, value: await uploadPart(db, digest, id, Number(part), request, allowArchive) };
      if (!completion && !part && method === "GET") {
        const session = await getSession(db, id, digest);
        if (session.status !== "completed") ensureActive(session);
        return { status: 200, value: sessionInfo(session, await partList(db, id)) };
      }
    }
    problem(404, "Publishing route not found.");
  }
  async function uploadStockArchive(db: Database, grant: VagrantUploadGrant, request: IncomingMessage, allowArchive: AllowArchive) {
    const { token_sha256: digest, box_name: name, version, provider, architecture, expected_sha256: sha256 } = grant;
    const bytes = Number(request.headers["content-length"]);
    // Even on a retry, verify the bytes Vagrant sends rather than trusting its declared checksum.
    const { value: { id, sha256: existingChecksum } } = await startUpload(db, digest, name, version, { provider, architecture, bytes, sha256 }, true);
    try {
      allowArchive();
      if (id === null) {
        // The stored digest identifies bytes that already passed archive verification.
        const hash = createHash("sha256");
        let received = 0;
        for await (const chunk of archiveChunks(request)) {
          received += chunk.length;
          if (received > bytes) problem(422, "Box size does not match.");
          hash.update(chunk);
        }
        if (received !== bytes) problem(422, "Box size does not match.");
        if (hash.digest("hex") !== existingChecksum) problem(409, "That variant already references different bytes.");
      } else {
        let buffer = Buffer.allocUnsafe(Math.min(bytes, partSize));
        let offset = 0;
        let number = 1;
        let received = 0;
        let heartbeat = performance.now();
        for await (const chunk of archiveChunks(request)) {
          // Slow connections can take longer than a lease to fill a storage part.
          if (performance.now() - heartbeat >= stockHeartbeatMs) {
            const renewed = await db.query(`UPDATE upload_sessions SET last_activity=clock_timestamp()
              WHERE id=$1 AND status='open' AND last_activity >= ${activeSince}`, [id]);
            if (!renewed.rowCount) problem(410, "This upload session has expired. Start a new upload.");
            heartbeat = performance.now();
          }
          received += chunk.length;
          if (received > bytes) problem(400, "Upload exceeds the declared length.");
          let cursor = 0;
          while (cursor < chunk.length) {
            const copied = chunk.copy(buffer, offset, cursor, cursor + buffer.length - offset);
            cursor += copied;
            offset += copied;
            if (offset !== buffer.length) continue;
            await storePart(db, digest, id, number++, buffer);
            heartbeat = performance.now();
            offset = 0;
            const remaining = bytes - (number - 1) * partSize;
            if (remaining > 0) buffer = Buffer.allocUnsafe(Math.min(partSize, remaining));
          }
        }
        if (received !== bytes) problem(400, "Upload ended before the declared length.");
        await complete(db, digest, id);
      }
    } catch (error) {
      if (id !== null) await db.query("UPDATE upload_sessions SET status='abandoned' WHERE id=$1 AND status IN ('open','completing')", [id]);
      throw error;
    }
    const { rows: [release] } = await db.query("SELECT status FROM releases WHERE box_name=$1 AND version=$2", [name, version]);
    if (release && releaseStatus.parse(release.status) !== "draft") await publish(db, name, version);
  }

  const stockRoute = vagrantPublishing({
    database, authorised, bearerDigest, list, createBox, createVersion, requestRelease, editMetadata, releaseRow, reserveUpload, uploadStockArchive,
  });
  return { route, stockRoute, maintenance };
}
