import { createHash, randomBytes } from "node:crypto";
import { architectures, providers } from "../src/catalog.js";
import { problem } from "./archives.mjs";

const digestOf = value => createHash("sha256").update(value).digest("hex");
const success = (value, status = 200) => ({ status, value });

function providerResponse(name, architecture, checksum, defaultArchitecture, createdAt) {
  return {
    name, architecture, checksum, checksum_type: checksum ? "sha256" : null,
    default_architecture: defaultArchitecture, created_at: createdAt,
  };
}

function boxResponse(box, declared) {
  const [username, name] = box.name.split("/");
  return {
    username, name, tag: box.name, private: false, created_at: box.createdAt,
    short_description: box.description, description: box.description,
    versions: box.versions.map(version => {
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

export function isVagrantPublishingPath(path) {
  return /^\/api\/v2\/(?:authenticate$|boxes$|user\/[^/]+$|box\/|upload\/)/.test(path);
}

async function resourcePayload(request, readJson, resource) {
  const payload = (await readJson(request))[resource];
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) problem(400, `Send a ${resource} object.`);
  return payload;
}

function publicOnly(box) {
  if (box.is_private !== undefined && box.is_private !== false) problem(422, "This catalogue only accepts public boxes.");
}

export function vagrantPublishing({
  database, authorised, bearerDigest, list, createBox, createVersion, requestRelease, editMetadata, releaseRow, reserveUpload, uploadStockArchive,
}) {
  async function namespaceBoxes(db, digest, namespace, name = null) {
    await authorised(db, namespace, digest);
    const { rows } = await db.query(`SELECT p.* FROM vagrant_providers p
      JOIN boxes b ON b.name=p.box_name WHERE b.namespace=$1 AND ($2::text IS NULL OR b.name=$2)`, [namespace, name]);
    return (await list(db, digest, { namespace, name })).map(box => boxResponse(box, rows));
  }

  async function stockBox(db, digest, namespace, name) {
    const [box] = await namespaceBoxes(db, digest, namespace, `${namespace}/${name}`);
    if (!box) problem(404, "Box not found.");
    return box;
  }

  return async function stockRoute(request, url, readJson, uploadOrigin, allowArchive) {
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
        await uploadStockArchive(db, grant, request, allowArchive);
        return success({});
      } finally {
        releaseSlot();
      }
    }

    const digest = bearerDigest(request);
    if (resource === "authenticate" && method === "GET") {
      const { rows: [maintainer] } = await db.query(`SELECT namespace FROM namespace_maintainers
        WHERE token_sha256=$1 AND verified_at IS NOT NULL ORDER BY namespace LIMIT 1`, [digest]);
      if (!maintainer) problem(403, "Enter a verified namespace publishing token.");
      return success({ user: { username: maintainer.namespace } });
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
    if (path.length === 2 && ["GET", "PUT"].includes(method)) {
      if (method === "PUT") {
        const box = await resourcePayload(request, readJson, "box");
        publicOnly(box);
        const description = box.short_description || box.description;
        if (description !== undefined) {
          if (typeof description !== "string" || !description.trim() || description.length > 250) problem(400, "Enter a description of up to 250 characters.");
          await editMetadata(db, name, async client => {
            await client.query("UPDATE boxes SET description=$2 WHERE name=$1", [name, description.trim()]);
            return { refresh: true };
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
        const { rows: [row] } = await client.query(`UPDATE releases SET notes=COALESCE($3,notes)
          WHERE box_name=$1 AND version=$2 RETURNING *`, [name, version, description?.trim()]);
        if (!row) problem(404, "Version not found.");
        return { value: row, refresh: row.status === "published" };
      });
      return success({ version, status: release.status === "published" ? "active" : "unreleased", description: release.notes, created_at: release.created_at });
    }

    if ((action === "providers" && path.length === 5 && method === "POST")
        || (action === "provider" && path.length === 7 && method === "PUT")) {
      const provider = await resourcePayload(request, readJson, "provider");
      const providerKey = providerName ?? provider.name;
      const arch = architecture ?? provider.architecture;
      if (!Object.hasOwn(providers, providerKey) || !architectures.includes(arch)
          || (provider.architecture != null && provider.architecture !== arch)) problem(400, "Choose a valid provider and architecture.");
      if (provider.url) problem(422, "Upload a local archive to this catalogue.");
      const checksum = provider.checksum ?? null;
      if (checksum !== null && (provider.checksum_type !== "sha256" || !/^[a-f0-9]{64}$/.test(checksum))) problem(400, "Enter a valid SHA-256 checksum.");
      const defaultArchitecture = provider.default_architecture ?? null;
      if (defaultArchitecture !== null && typeof defaultArchitecture !== "boolean") problem(400, "Choose whether this is the default architecture.");
      const declared = await editMetadata(db, name, async client => {
        const release = await releaseRow(client, name, version);
        const { rows: [verified] } = await client.query(`SELECT sha256, pending_publication FROM variants
          WHERE box_name=$1 AND version=$2 AND provider=$3 AND architecture=$4`, [name, version, providerKey, arch]);
        if (verified && checksum !== null && checksum !== verified.sha256) problem(409, "That variant already references different bytes.");
        const { rows: [row] } = await client.query(`INSERT INTO vagrant_providers
          (box_name,version,provider,architecture,expected_sha256,default_architecture)
          VALUES ($1,$2,$3,$4,$5,$6)
          ON CONFLICT (box_name,version,provider,architecture) DO UPDATE
            SET expected_sha256=COALESCE(EXCLUDED.expected_sha256,vagrant_providers.expected_sha256),
                default_architecture=COALESCE(EXCLUDED.default_architecture,vagrant_providers.default_architecture)
          RETURNING *`, [name, version, providerKey, arch, verified?.sha256 ?? checksum, defaultArchitecture]);
        return { value: row, refresh: release.status === "published" && verified && !verified.pending_publication };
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
