import type { IncomingMessage } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { HttpError, problem } from "./archives.mts";
import type { Database, DatabaseClient, RegistryBox } from "./database.mts";
import { audit, checkOrigin, downloadPrincipal, lockAccount, requireAdmin } from "./identity.mts";

export async function moderate(db: Database, request: IncomingMessage, env: NodeJS.ProcessEnv, origin: string,
  url: URL, readJson: (request: IncomingMessage) => Promise<Record<string, unknown>>) {
  if (request.method === "GET") {
    await requireAdmin(db, request, env);
    const search = url.searchParams.get("q")?.trim() || "";
    if (search.length > 200) problem(400, "Search is too long.");
    const { rows } = await db.query(`
      SELECT r.box_name AS name, r.version, r.revoked_at IS NOT NULL AS revoked, r.revocation_reason AS reason,
        (SELECT jsonb_agg(jsonb_build_object('provider', provider, 'architecture', architecture, 'sha256', sha256)
          ORDER BY provider, architecture) FROM variants v
          WHERE v.box_name=r.box_name AND v.version=r.version AND NOT v.pending_publication) AS variants
      FROM releases r WHERE r.status='published' AND strpos(lower(r.box_name || ' ' || r.version), lower($1)) > 0
      ORDER BY r.released_at DESC, r.box_name, r.version LIMIT 100`, [search]);
    return { releases: rows };
  }
  if (request.method !== "POST") problem(405, "Method not allowed.");
  checkOrigin(request, origin);
  const { name, version, action, reason } = await readJson(request);
  if (typeof name !== "string" || typeof version !== "string" || (action !== "revoke" && action !== "restore")
    || typeof reason !== "string" || !reason.trim() || reason.length > 1000) {
    problem(400, "Specify a release, a moderation action and a reason of up to 1000 characters.");
  }
  return db.transaction(async client => {
    await lockAccount(client, request);
    const actor = await requireAdmin(client, request, env);
    const changed = await client.query(`
      UPDATE releases SET revoked_at=CASE WHEN $3 THEN now() END, revocation_reason=CASE WHEN $3 THEN $4::text END
      WHERE box_name=$1 AND version=$2 AND status='published' AND (revoked_at IS NULL)=$3`,
    [name, version, action === "revoke", reason.trim()]);
    if (!changed.rowCount) problem(409, "Release unavailable or already changed. Refresh the list.");
    await audit(client, actor, `release.${action}`, `${name}@${version}`, reason.trim());
    return { ok: true };
  });
}

// Object-store snapshots can be stale. Check current membership and moderation
// before every metadata, detail and archive response, including range and HEAD.
export async function authorisedRead<T>(database: () => Promise<Database>, request: IncomingMessage,
  protectedRead: boolean, operation: (db: Database, principal: string | null) => Promise<T>) {
  try {
    const db = await database();
    const principal = protectedRead ? await downloadPrincipal(db, request) : null;
    if (protectedRead && !principal) problem(401, "Sign in or provide a Cinc download token.");
    return await operation(db, principal);
  } catch (error) {
    if (error instanceof HttpError && error.status < 500) throw error;
    problem(503, "Download authorisation is unavailable. Try again.");
  }
}

export function scopePaths(box: RegistryBox) {
  for (const release of box.versions) {
    for (const variant of release.artifacts) {
      variant.path = `/artifacts/${box.name}/${release.version}/${encodeURIComponent(variant.provider)}/${encodeURIComponent(variant.architecture)}/${variant.sha256}.box`;
    }
  }
  return box;
}

export async function checkArchive(db: DatabaseClient, checksum: string, scope?: string[]) {
  const result = scope ? await db.query(`
    SELECT 1 FROM variants JOIN releases USING (box_name, version) JOIN boxes ON boxes.name=box_name
    WHERE boxes.lifecycle <> 'retired' AND status='published' AND revoked_at IS NULL AND NOT pending_publication
    AND sha256=$1 AND box_name=$2 AND version=$3 AND provider=$4 AND architecture=$5`, [checksum, ...scope])
    : await db.query(`
      SELECT 1 FROM variants JOIN releases USING (box_name, version) JOIN boxes ON boxes.name=box_name
      WHERE status='published' AND NOT pending_publication AND sha256=$1
      HAVING bool_and(revoked_at IS NULL AND boxes.lifecycle <> 'retired')`, [checksum]);
  if (!result.rowCount) problem(404, "Archive is unavailable. Refresh the box metadata.");
}

// Coalesce small object-store chunks before reserving bytes. Never reserve
// capacity for a future read that could stall across a window boundary.
async function* batches(source: AsyncIterable<unknown> | Iterable<unknown>, size: number) {
  let buffer: Buffer | undefined;
  let used = 0;
  for await (const value of source) {
    if (!(value instanceof Uint8Array)) throw new Error("Invalid archive stream.");
    let offset = 0;
    while (offset < value.length) {
      if (!used && value.length - offset >= size) {
        yield value.subarray(offset, offset + size);
        offset += size;
        continue;
      }
      buffer ??= Buffer.allocUnsafe(size);
      const bytes = Math.min(size - used, value.length - offset);
      buffer.set(value.subarray(offset, offset + bytes), used);
      used += bytes;
      offset += bytes;
      if (used === size) {
        yield buffer;
        buffer = undefined;
        used = 0;
      }
    }
  }
  if (buffer && used) yield buffer.subarray(0, used);
}

// All replicas share a fixed one-second window using the PostgreSQL clock.
// Never hold a connection during backpressure or while waiting for a window.
export function egressLimit(db: DatabaseClient, bytesPerSecond: number) {
  return async function* limit(source: AsyncIterable<unknown> | Iterable<unknown>, { signal }: { signal?: AbortSignal } = {}) {
    const size = Math.min(512 * 1024, bytesPerSecond);
    for await (const part of batches(source, size)) {
      let offset = 0;
      let amount = part.length;
      while (offset < part.length) {
        signal?.throwIfAborted();
        const result = await db.query(`
          INSERT INTO download_budget AS b (singleton, window_start, used)
          VALUES (true, date_trunc('second', clock_timestamp()), $1)
          ON CONFLICT (singleton) DO UPDATE SET
            used=CASE WHEN b.window_start < excluded.window_start THEN excluded.used ELSE b.used + excluded.used END,
            window_start=greatest(b.window_start, excluded.window_start)
          WHERE b.window_start < excluded.window_start OR b.used + excluded.used <= $2`, [amount, bytesPerSecond]);
        if (result.rowCount) {
          yield part.subarray(offset, offset + amount);
          offset += amount;
          amount = part.length - offset;
          continue;
        }
        // Ask for the available tail of this window. The next atomic
        // reservation rechecks capacity in case another replica won it.
        const { rows } = await db.query(`SELECT $1::bigint - used AS remaining, ceil(1000 * extract(epoch FROM window_start + interval '1 second' - clock_timestamp())) AS wait
          FROM download_budget WHERE singleton`, [bytesPerSecond]);
        const remaining = Number(rows[0]?.remaining);
        if (remaining > 0) {
          amount = Math.min(remaining, part.length - offset);
          continue;
        }
        amount = part.length - offset;
        await delay(Math.max(1, Number(rows[0]?.wait)), undefined, { signal });
      }
    }
  };
}
