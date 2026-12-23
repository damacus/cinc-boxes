import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { problem } from "./archives.mts";
import type { Database, DatabaseClient } from "./database.mts";

export function securityLimits(env: NodeJS.ProcessEnv) {
  function setting(key: string, fallback: number) {
    const value = Number(env[key] ?? fallback);
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(key + " must be a positive integer.");
    return value;
  }
  return {
    login: setting("BOX_LOGIN_PER_MINUTE", 120),
    token: setting("BOX_TOKEN_PER_MINUTE", 120),
    api: setting("BOX_API_PER_MINUTE", 6000),
    downloads: setting("BOX_DOWNLOADS_PER_USER", 6),
    uploads: setting("BOX_UPLOADS_PER_NAMESPACE", 32),
    bytes: setting("BOX_NAMESPACE_BYTES", 512 * 1024 ** 3),
  };
}

type Limits = ReturnType<typeof securityLimits>;

export function browserHeaders(response: ServerResponse) {
  // hash-wasm computes upload digests in the publisher.
  response.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("X-Frame-Options", "DENY");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
}

// One set of token buckets per direct socket peer. Never trust forwarded
// addresses from clients. Cap cardinality and reclaim fully refilled buckets.
export function requestBudget(limits: Limits) {
  const peers = new Map<string, { balance: number; at: number }>();
  return (peer: string, path: string, now = performance.now()) => {
    const kind = path.startsWith("/auth/") || path === "/api/account/link" ? "login"
      : /^\/api\/(?:v[12]\/authenticate|account\/(?:tokens|code)|admin\/services)$/.test(path) ? "token"
      : path.startsWith("/api/") || path.startsWith("/feeds/") || path.startsWith("/artifacts/") || path.startsWith("/metadata/") ? "api" : null;
    if (!kind) return;
    const key = kind + ":" + peer;
    const capacity = limits[kind];
    const bucket = peers.get(key) ?? { balance: capacity, at: now };
    if (!peers.has(key) && peers.size >= 16384) {
      const first = peers.entries().next().value;
      if (first && first[1].at <= now - 60000) peers.delete(first[0]);
      else problem(429, "Too many active clients. Retry later.");
    }
    bucket.balance = Math.min(capacity, bucket.balance + (now - bucket.at) * capacity / 60000);
    bucket.at = now;
    peers.delete(key);
    peers.set(key, bucket);
    if (bucket.balance < 1) problem(429, "Too many requests. Retry later.");
    bucket.balance--;
  };
}

// This transaction serialises admissions across replicas. No pooled
// connection or database lock is held for the actual stream.
export async function downloadSlot(db: Database, principal: string, limit: number) {
  const id = randomUUID();
  await db.transaction(async client => {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 1))", ["download:" + principal]);
    const result = await client.query(`INSERT INTO download_leases(id,principal,expires_at)
      SELECT $1,$2,now()+interval '90 seconds'
      WHERE (SELECT count(*) FROM download_leases WHERE principal=$2 AND expires_at>now()) < $3`,
    [id, principal, limit]);
    if (!result.rowCount) problem(429, "Too many concurrent downloads. Retry later.");
  });
  return {
    renew: async () => !!(await db.query(`UPDATE download_leases SET expires_at=now()+interval '90 seconds'
      WHERE id=$1 AND expires_at>now()`, [id])).rowCount,
    release: async () => { await db.query("DELETE FROM download_leases WHERE id=$1", [id]); },
  };
}

// Count logical variant bytes (including revoked and pending variants) and
// outstanding reservations in one snapshot. A completing upload becomes a
// variant and loses its reservation in the same transaction.
export async function checkNamespaceQuota(client: DatabaseClient, namespace: string, bytes: number, limits: Limits) {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 1))", ["upload:" + namespace]);
  const { rows: [usage] } = await client.query(`SELECT count(*) AS sessions,
      coalesce(sum(u.bytes),0) + (SELECT coalesce(sum(a.bytes),0)
        FROM variants v JOIN boxes b ON b.name=v.box_name JOIN artifacts a USING (sha256)
        WHERE b.namespace=$1) AS bytes
    FROM upload_sessions u JOIN boxes b ON b.name=u.box_name
    WHERE b.namespace=$1 AND u.status IN ('open','completing')`, [namespace]);
  if (Number(usage.sessions) >= limits.uploads) problem(429, "Too many active namespace uploads.");
  if (Number(usage.bytes) + bytes > limits.bytes) problem(413, "Namespace storage quota exceeded.");
}
