import { createHash, createHmac } from "node:crypto";
import { openDatabase, type DatabaseClient } from "./database.mts";
import { createObjectStore, type ObjectStore } from "./object-store.mts";
import { artifactKey } from "./publishing.mts";

export async function checkArtifacts(db: DatabaseClient, storage: Pick<ObjectStore, "open">, batch: number) {
  const { rows } = await db.query(`SELECT a.sha256, a.bytes FROM artifacts a
    LEFT JOIN artifact_checks c USING(sha256)
    WHERE c.checked_at IS NULL OR c.checked_at < now() - interval '7 days'
      OR (NOT c.ok AND c.checked_at < now() - interval '1 hour')
    ORDER BY c.checked_at NULLS FIRST, a.sha256 LIMIT $1`, [batch]);
  let failures = 0;
  for (const row of rows) {
    const digest = String(row.sha256);
    let ok = false;
    let result = "unreadable";
    try {
      const { body } = await storage.open(artifactKey(digest));
      const hash = createHash("sha256");
      let bytes = 0;
      for await (const chunk of body) {
        if (!Buffer.isBuffer(chunk)) throw new Error("Invalid object body");
        bytes += chunk.length;
        hash.update(chunk);
      }
      ok = bytes === Number(row.bytes) && hash.digest("hex") === digest;
      result = ok ? "verified" : "mismatch";
    } catch (error) {
      if (error instanceof Error && ["NotFound","NoSuchKey"].includes(error.name)) result = "missing";
    }
    if (!ok) {
      failures++;
      console.error("Artifact check failed", digest);
    }
    await db.query(`WITH recorded AS (INSERT INTO integrity_history(sha256,checked_at,result)
      VALUES ($1,now(),$3)) INSERT INTO artifact_checks(sha256,checked_at,ok) VALUES ($1,now(),$2)
      ON CONFLICT (sha256) DO UPDATE SET checked_at=now(),ok=excluded.ok`, [digest,ok,result]);
  }
  return { checked: rows.length, failures };
}

export async function dispatch(db: DatabaseClient, target: string, secret: string, send = fetch) {
  const url = new URL(target);
  if (url.protocol !== "https:" || url.username || url.password || url.hash || secret.length < 32) {
    throw new Error("Configure an HTTPS webhook and a signing key of at least 32 characters.");
  }
  let failures = 0;
  let delivered = 0;
  for (let i = 0; i < 25; i++) {
    // Claim one event without holding a connection while the receiver responds.
    const { rows: [row] } = await db.query(`UPDATE registry_outbox SET attempts=attempts+1,
      available_at=now()+interval '1 minute' * power(2,attempts)
      WHERE id=(SELECT id FROM registry_outbox WHERE available_at <= now() AND attempts < 8
        AND occurred_at > now()-interval '7 days'
        ORDER BY occurred_at,id LIMIT 1 FOR UPDATE SKIP LOCKED)
      RETURNING id,event,name,version,occurred_at,attempts`);
    if (!row) break;
    const body = JSON.stringify({ id: row.id, event: row.event, name: row.name, version: row.version, occurredAt: row.occurred_at });
    const timestamp = String(Math.floor(Date.now()/1000));
    const signature = createHmac("sha256",secret).update(timestamp + "." + body).digest("hex");
    let ok = false;
    try {
      const result = await send(url, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(10000), body,
        headers: { "Content-Type": "application/json", "X-Cinc-Timestamp": timestamp, "X-Cinc-Signature": "sha256=" + signature },
      });
      await result.body?.cancel();
      ok = result.ok;
    } catch {
      // Record transport failures without retaining endpoint details.
    }
    await db.query(`WITH recorded AS (
      INSERT INTO webhook_attempts(id,attempt,name,version,event,delivered)
      VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING
    ) DELETE FROM registry_outbox WHERE id=$1 AND $6::boolean`,
      [row.id,row.attempts,row.name,row.version,row.event,ok]);
    if (!ok) {
      console.error("Webhook delivery failed", row.id, row.attempts);
      failures++;
      continue;
    }
    delivered++;
  }
  return { delivered, failures };
}

async function run() {
  const mode = process.argv[2];
  const db = await openDatabase(process.env.DATABASE_URL);
  try {
    await db.query("DELETE FROM registry_outbox WHERE occurred_at <= now()-interval '7 days'");
    if (mode === "integrity") {
      await db.query(`INSERT INTO storage_samples SELECT (now() AT TIME ZONE 'UTC')::date,coalesce(sum(bytes),0) FROM artifacts
        ON CONFLICT(day) DO UPDATE SET bytes=excluded.bytes`);
      const batch = Number(process.env.BOX_CHECK_BATCH ?? 5);
      if (!Number.isSafeInteger(batch) || batch < 1 || batch > 100) throw new Error("Invalid integrity batch");
      const result = await checkArtifacts(db,createObjectStore(),batch);
      console.log(result);
      if (result.failures) process.exitCode = 1;
    } else if (mode === "webhooks") {
      const result = await dispatch(db,process.env.BOX_WEBHOOK_URL ?? "",process.env.BOX_WEBHOOK_SECRET ?? "");
      console.log(result);
      if (result.failures) process.exitCode = 1;
    } else throw new Error("Choose integrity or webhooks");
  } finally { await db.close(); }
}

if (import.meta.main) void run().catch(() => { console.error("Registry maintenance failed"); process.exitCode = 1; });
