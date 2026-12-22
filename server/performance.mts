import { createHash, timingSafeEqual } from "node:crypto";
import type { DatabaseClient } from "./database.mts";

export function createMetrics(env: NodeJS.ProcessEnv) {
  const capacity = Number(env.BOX_ARTIFACT_CAPACITY_BYTES ?? 0);
  if (!Number.isSafeInteger(capacity) || capacity < 0) throw new Error("Invalid BOX_ARTIFACT_CAPACITY_BYTES.");
  const token = env.BOX_METRICS_TOKEN;
  if (token && (token.length < 32 || /\s/.test(token))) throw new Error("Use a metrics token of at least 32 non-whitespace characters.");
  const digest = (value: string) => createHash("sha256").update(value).digest();
  let active = 0, completed = 0, bytes = 0, failed = 0, requests = 0, errors = 0, dropped = 0, publishingErrors = 0;
  return {
    authorised(header?: string) {
      return !!token && timingSafeEqual(digest(header ?? ""), digest("Bearer " + token));
    },
    observe(pathname: string, status: number) {
      requests++;
      if (status >= 500) {
        errors++;
        if (pathname.startsWith("/api/publish/") || pathname.startsWith("/api/v2/") && !pathname.startsWith("/api/v2/vagrant/")) publishingErrors++;
      }
    },
    start() { active++; },
    abort() { active--; failed++; },
    async finish(db: DatabaseClient, scope: string[] | undefined, length: number, range: boolean) {
      active--;
      completed++;
      bytes += length;
      if (!scope) return;
      try {
        await db.query(`
          WITH daily AS (
            INSERT INTO daily_downloads AS activity(day,box_name,version,downloads)
              SELECT (now() AT TIME ZONE 'UTC')::date,$1,$2,1 WHERE $5::bigint=1
              ON CONFLICT(day,box_name,version) DO UPDATE SET downloads=activity.downloads+1
          )
          INSERT INTO variant_downloads AS d (box_name,version,provider,architecture,downloads,ranges,bytes)
          VALUES ($1,$2,$3,$4,$5,$6,$7)
          ON CONFLICT (box_name,version,provider,architecture) DO UPDATE SET
            downloads=d.downloads+excluded.downloads, ranges=d.ranges+excluded.ranges, bytes=d.bytes+excluded.bytes`,
        [...scope, range ? 0 : 1, range ? 1 : 0, length]);
      } catch {
        // The response has finished. Do not retry a possibly committed increment.
        dropped++;
      }
    },
    async statistics(db: DatabaseClient) {
      const { rows } = await db.query(`
        SELECT box_name AS name,version,provider,architecture,downloads::float8,ranges::float8,bytes::float8
        FROM variant_downloads ORDER BY bytes DESC,box_name,version,provider,architecture LIMIT 100`);
      const totals = await db.query(`
        SELECT COALESCE(sum(downloads),0) AS downloads, COALESCE(sum(bytes),0) AS bytes,
          (SELECT COALESCE(sum(bytes),0) FROM artifacts) AS storage FROM variant_downloads`);
      const row = totals.rows[0];
      return { storageBytes: Number(row.storage), bytes: Number(row.bytes), downloads: Number(row.downloads), active, variants: rows };
    },
    async scrape(db: DatabaseClient) {
      const { rows } = await db.query(`SELECT COALESCE(sum(bytes),0) AS storage,
        (SELECT count(*) FROM artifact_checks WHERE NOT ok) AS corrupt FROM artifacts`);
      const gauges = {
        active_downloads: active,
        artifact_capacity_bytes: capacity,
        artifact_bytes: Number(rows[0].storage),
        integrity_failures: Number(rows[0].corrupt),
      };
      const counters = {
        http_requests_total: requests, http_errors_total: errors, publishing_errors_total: publishingErrors,
        transfers_total: completed, transfer_bytes_total: bytes, aborted_transfers_total: failed, lost_statistics_total: dropped,
      };
      const encode = (values: Record<string, number>, type: string) => Object.entries(values)
        .map(([key, value]) => `# TYPE cinc_boxes_${key} ${type}\ncinc_boxes_${key} ${value}\n`).join("");
      return encode(gauges, "gauge") + encode(counters, "counter");
    },
  };
}
