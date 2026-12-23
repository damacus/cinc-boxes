import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { z } from "zod/mini";
import { architectures, providers } from "../src/catalog.ts";
import { problem } from "./archives.mts";
import type { Database, DatabaseClient } from "./database.mts";
import type { PublishingBox, PublishingRelease } from "./publishing.mts";
import {
  isRecord, releaseRowSchema,
  type AllowArchive, type DatabaseProvider, type ReadJson, type ReleaseRow,
} from "./publishing-types.mts";

const variantRow = z.object({ box_name: z.string(), version: z.string(), provider: z.string(), architecture: z.string() });
const providerRow = z.extend(variantRow, {
  expected_sha256: z.nullable(z.string()), default_architecture: z.nullable(z.boolean()), created_at: z.date(),
});
const uploadGrantRow = z.extend(variantRow, { token_sha256: z.string(), expected_sha256: z.nullable(z.string()) });
const verifiedVariantRow = z.object({ sha256: z.string(), pending_publication: z.boolean() });

export type VagrantUploadGrant = z.infer<typeof uploadGrantRow>;
type ProviderRow = z.infer<typeof providerRow>;
type VagrantPublishingOptions = {
  database: DatabaseProvider;
  authorised: (client: DatabaseClient, namespace: string, digest: string) => Promise<void>;
  bearerDigest: (request: IncomingMessage) => string;
  list: (db: DatabaseClient, digest: string, filters: { namespace: string; name: string | null }) => Promise<PublishingBox[]>;
  createBox: (db: Database, digest: string, payload: Record<string, unknown>, options: { reuseExisting: boolean }) => Promise<{ status: number; value: PublishingBox }>;
  createVersion: (db: Database, digest: string, box: string, payload: Record<string, unknown>, options: { reuseExisting: boolean }) => Promise<{ status: number; value: PublishingRelease }>;
  requestRelease: (db: Database, digest: string, box: string, version: string, options: { allowStockUploads: boolean }) => Promise<PublishingRelease>;
  editMetadata: <T>(db: Database, name: string, edit: (client: DatabaseClient) => Promise<{ value: T; refresh: boolean }>) => Promise<T>;
  releaseRow: (client: DatabaseClient, name: string, version: string) => Promise<ReleaseRow>;
  reserveUpload: () => () => void;
  uploadStockArchive: (db: Database, grant: VagrantUploadGrant, request: IncomingMessage, allowArchive: AllowArchive) => Promise<void>;
};

const digestOf = (value: string) => createHash("sha256").update(value).digest("hex");
function success<T>(value: T, status = 200) {
  return { status, value };
}

function providerResponse(name: string, architecture: string, checksum: string | null,
  defaultArchitecture: boolean | null | undefined, createdAt: Date | string | undefined) {
  return {
    name, architecture, checksum, checksum_type: checksum ? "sha256" : null,
    default_architecture: defaultArchitecture, created_at: createdAt,
  };
}

function boxResponse(box: PublishingBox, declared: ProviderRow[]) {
  const [username, name] = box.name.split("/");
  return {
    username, name, tag: box.name, private: false, created_at: box.createdAt,
    short_description: box.description, description: box.description,
    versions: box.versions.filter(version => !version.revoked).map(version => {
      const providers = new Map(declared.filter(row => row.box_name === box.name && row.version === version.version)
        .map(row => [`${row.provider}/${row.architecture}`,
          providerResponse(row.provider, row.architecture, row.expected_sha256, row.default_architecture, row.created_at)]));
      for (const artifact of version.artifacts) {
        const key = `${artifact.provider}/${artifact.architecture}`;
        providers.set(key, providerResponse(artifact.provider, artifact.architecture, artifact.sha256,
          providers.get(key)?.default_architecture, artifact.createdAt));
      }
      return {
        version: version.version, description: version.notes, created_at: version.createdAt,
        status: version.state === "published" ? "active" : "unreleased",
        providers: [...providers.values()],
      };
    }),
  };
}

export function isVagrantPublishingPath(path: string) {
  return /^\/api\/v2\/(?:authenticate$|boxes$|user\/[^/]+$|box\/|upload\/)/.test(path);
}

async function resourcePayload(request: IncomingMessage, readJson: ReadJson, resource: "box" | "version" | "provider") {
  const payload = (await readJson(request))[resource];
  if (!isRecord(payload)) problem(400, `Send a ${resource} object.`);
  return payload;
}

function publicOnly(box: Record<string, unknown>) {
  if (box.is_private !== undefined && box.is_private !== false) problem(422, "This catalogue only accepts public boxes.");
}

export function vagrantPublishing({
  database, authorised, bearerDigest, list, createBox, createVersion, requestRelease, editMetadata, releaseRow, reserveUpload, uploadStockArchive,
}: VagrantPublishingOptions) {
  async function namespaceBoxes(db: Database, digest: string, namespace: string, name: string | null = null) {
    await authorised(db, namespace, digest);
    const { rows } = await db.query(`SELECT p.* FROM vagrant_providers p
      JOIN boxes b ON b.name=p.box_name WHERE b.namespace=$1 AND ($2::text IS NULL OR b.name=$2)`, [namespace, name]);
    const declared = rows.map(row => providerRow.parse(row));
    return (await list(db, digest, { namespace, name })).map(box => boxResponse(box, declared));
  }

  async function stockBox(db: Database, digest: string, namespace: string, name: string) {
    const [box] = await namespaceBoxes(db, digest, namespace, `${namespace}/${name}`);
    if (!box) problem(404, "Box not found.");
    return box;
  }

  return async function stockRoute(request: IncomingMessage, url: URL, readJson: ReadJson, uploadOrigin: URL | string, allowArchive: AllowArchive) {
    const db = await database();
    const [, , , resource, ...path] = url.pathname.split("/");
    const method = request.method;
    if (resource === "upload" && method === "PUT" && path.length === 1 && /^[a-f0-9]{64}$/.test(path[0])) {
      const grantDigest = digestOf(path[0]);
      const activeGrant = "digest=$1 AND expires_at > now()";
      const link = await db.query(`SELECT 1 FROM vagrant_upload_grants WHERE ${activeGrant}`, [grantDigest]);
      if (!link.rowCount) problem(404, "Upload link is invalid or has expired. Request a new link.");

      // Capacity errors are retryable with the same link. Once a slot is
      // available, the atomic DELETE still admits only one use of that link.
      const releaseSlot = reserveUpload();
      try {
        const { rows: [grant] } = await db.query(`DELETE FROM vagrant_upload_grants
          WHERE ${activeGrant} RETURNING *`, [grantDigest]);
        if (!grant) problem(404, "Upload link is invalid or has expired. Request a new link.");
        await uploadStockArchive(db, uploadGrantRow.parse(grant), request, allowArchive);
        return success({});
      } finally {
        releaseSlot();
      }
    }

    const digest = bearerDigest(request);
    if (resource === "authenticate" && method === "GET") {
      const { rows: [account] } = await db.query(`UPDATE cli_tokens SET last_used_at=now()
        FROM accounts WHERE accounts.id=cli_tokens.user_id AND revoked_at IS NULL
        AND token_sha256=$1 RETURNING accounts.login`, [digest]);
      if (account) return success({ user: { username: z.string().parse(account.login) } });
      const { rows: [maintainer] } = await db.query(`SELECT namespace FROM publisher_access
        WHERE token_sha256=$1 AND verified_at IS NOT NULL ORDER BY namespace LIMIT 1`, [digest]);
      if (!maintainer) problem(403, "Enter a verified namespace publishing token.");
      const namespace=z.string().parse(maintainer.namespace);
      await authorised(db,namespace,digest);
      return success({ user: { username: namespace } });
    }
    if (resource === "user" && method === "GET") {
      return success({ username: path[0], boxes: await namespaceBoxes(db, digest, path[0]) });
    }
    if (resource === "boxes" && method === "POST") {
      const box = await resourcePayload(request, readJson, "box");
      publicOnly(box);
      if (typeof box.username !== "string" || typeof box.name !== "string") problem(400, "Use a lowercase namespace/box name.");
      const name = `${box.username}/${box.name}`;
      const description = box.short_description || box.description || name;
      const { status, value } = await createBox(db, digest, { name, description }, { reuseExisting: true });
      if (status === 200) return success(await stockBox(db, digest, box.username, box.name));
      return success(boxResponse(value, []), status);
    }

    if (resource !== "box" || path.length < 2) problem(404, "Vagrant publishing route not found.");
    const [namespace, shortName, subresource, version, action, providerName, architecture, upload] = path;
    const name = `${namespace}/${shortName}`;
    await authorised(db, namespace, digest);
    if (path.length === 2 && (method === "GET" || method === "PUT")) {
      if (method === "PUT") {
        const box = await resourcePayload(request, readJson, "box");
        publicOnly(box);
        const description = box.short_description || box.description;
        if (description !== undefined) {
          if (typeof description !== "string" || !description.trim() || description.length > 250) problem(400, "Enter a description of up to 250 characters.");
          await editMetadata(db, name, async client => {
            await authorised(client, namespace, digest);
            await client.query("UPDATE boxes SET description=$2 WHERE name=$1", [name, description.trim()]);
            return { value: undefined, refresh: true };
          });
        }
      }
      return success(await stockBox(db, digest, namespace, shortName));
    }
    if (subresource === "versions" && path.length === 3 && method === "POST") {
      const data = await resourcePayload(request, readJson, "version");
      const { status, value } = await createVersion(db, digest, name,
        { version: data.version, notes: data.description }, { reuseExisting: true });
      if (status === 200) {
        const box = await stockBox(db, digest, namespace, shortName);
        const existing = box.versions.find(item => item.version === value.version);
        if (!existing) problem(404, "Version not found.");
        return success(existing);
      }
      return success({ version: value.version, status: "unreleased",
        description: value.notes, created_at: value.createdAt, providers: [] }, status);
    }
    if (subresource !== "version") problem(404, "Vagrant publishing route not found.");
    if (action === "release" && path.length === 5 && method === "PUT") {
      await requestRelease(db, digest, name, version, { allowStockUploads: true });
      return success({ version, status: "active" });
    }
    if (path.length === 4 && method === "PUT") {
      const { description } = await resourcePayload(request, readJson, "version");
      if (description !== undefined && (typeof description !== "string" || description.length > 2000)) problem(400, "Release notes must be at most 2,000 characters.");
      const release = await editMetadata(db, name, async client => {
        await releaseRow(client, name, version);
        await authorised(client, namespace, digest);
        const { rows: [row] } = await client.query(`UPDATE releases SET notes=COALESCE($3,notes)
          WHERE box_name=$1 AND version=$2 RETURNING *`, [name, version, description?.trim()]);
        if (!row) problem(404, "Version not found.");
        const updated = releaseRowSchema.parse(row);
        return { value: updated, refresh: updated.status === "published" };
      });
      return success({ version, status: release.status === "published" ? "active" : "unreleased", description: release.notes, created_at: release.created_at });
    }

    if ((action === "providers" && path.length === 5 && method === "POST")
        || (action === "provider" && path.length === 7 && method === "PUT")) {
      const provider = await resourcePayload(request, readJson, "provider");
      const providerKey = providerName ?? provider.name;
      const arch = architecture ?? provider.architecture;
      if (typeof providerKey !== "string" || !Object.hasOwn(providers, providerKey) || typeof arch !== "string" || !architectures.includes(arch)
          || (provider.architecture != null && provider.architecture !== arch)) problem(400, "Choose a valid provider and architecture.");
      if (provider.url) problem(422, "Upload a local archive to this catalogue.");
      const checksum = provider.checksum ?? null;
      if (checksum !== null && (provider.checksum_type !== "sha256" || typeof checksum !== "string" || !/^[a-f0-9]{64}$/.test(checksum))) problem(400, "Enter a valid SHA-256 checksum.");
      const defaultArchitecture = provider.default_architecture ?? null;
      if (defaultArchitecture !== null && typeof defaultArchitecture !== "boolean") problem(400, "Choose whether this is the default architecture.");
      const declared = await editMetadata(db, name, async client => {
        const release = await releaseRow(client, name, version);
        await authorised(client, namespace, digest);
        const { rows: [existing] } = await client.query(`SELECT sha256, pending_publication FROM variants
          WHERE box_name=$1 AND version=$2 AND provider=$3 AND architecture=$4`, [name, version, providerKey, arch]);
        const verified = existing ? verifiedVariantRow.parse(existing) : undefined;
        if (verified && checksum !== null && checksum !== verified.sha256) problem(409, "That variant already references different bytes.");
        const { rows: [row] } = await client.query(`INSERT INTO vagrant_providers
          (box_name,version,provider,architecture,expected_sha256,default_architecture)
          VALUES ($1,$2,$3,$4,$5,$6)
          ON CONFLICT (box_name,version,provider,architecture) DO UPDATE
            SET expected_sha256=COALESCE(EXCLUDED.expected_sha256,vagrant_providers.expected_sha256),
                default_architecture=COALESCE(EXCLUDED.default_architecture,vagrant_providers.default_architecture)
          RETURNING *`, [name, version, providerKey, arch, verified?.sha256 ?? checksum, defaultArchitecture]);
        return { value: providerRow.parse(row), refresh: release.status === "published" && verified?.pending_publication === false };
      });
      return success(providerResponse(providerKey, arch, declared.expected_sha256, declared.default_architecture, declared.created_at), method === "POST" ? 201 : 200);
    }
    if (action === "provider" && upload === "upload" && method === "GET"
        && (path.length === 8 || (path.length === 9 && path[8] === "direct"))) {
      const grant = randomBytes(32).toString("hex");
      const result = await db.query(`INSERT INTO vagrant_upload_grants
        (digest,token_sha256,box_name,version,provider,architecture,expected_sha256,expires_at)
        SELECT $1,$2,$3,$4,$5,$6,COALESCE(v.sha256,p.expected_sha256),now() + interval '15 minutes'
        FROM (SELECT * FROM variants WHERE box_name=$3 AND version=$4 AND provider=$5 AND architecture=$6) v
        FULL JOIN (SELECT * FROM vagrant_providers WHERE box_name=$3 AND version=$4 AND provider=$5 AND architecture=$6) p
          USING (box_name,version,provider,architecture)`,
      [digestOf(grant), digest, name, version, providerName, architecture]);
      if (!result.rowCount) problem(404, "Provider not found.");
      return success({ upload_path: new URL(`/api/v2/upload/${grant}`, uploadOrigin).href });
    }
    problem(404, "Vagrant publishing route not found.");
  };
}
