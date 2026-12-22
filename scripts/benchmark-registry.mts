import { randomUUID } from "node:crypto";
import { strict as assert } from "node:assert";
import { openDatabase } from "../server/database.mts";
import { egressLimit } from "../server/delivery.mts";

// Only run against a disposable local PostgreSQL server. This exercises the real
// catalogue pool and reservation SQL without issuing requests to a live service.
const connection = process.env.BOX_TEST_DATABASE_URL;
if (!connection || new URL(connection).hostname !== "127.0.0.1") throw new Error("Set BOX_TEST_DATABASE_URL to a disposable database on 127.0.0.1.");
const replicas = await Promise.all(Array.from({ length: 3 }, () => openDatabase(connection)));
const [db] = replicas;
const ns = randomUUID();
const sha = ns.replaceAll("-", "").repeat(2);
try {
  await db.transaction(async client => {
    await client.query("INSERT INTO namespaces(name) VALUES ($1)", [ns]);
    await client.query("INSERT INTO artifacts(sha256,bytes) VALUES ($1,1048576)", [sha]);
    await client.query(`INSERT INTO boxes(name,namespace,description)
      SELECT $1::text||'/'||n, $1, 'benchmark' FROM generate_series(1,300) n`, [ns]);
    await client.query(`INSERT INTO releases(box_name,version,status,released_at)
      SELECT name,'1.0.0','published',now() FROM boxes WHERE namespace=$1`, [ns]);
    await client.query(`INSERT INTO variants(box_name,version,provider,architecture,sha256)
      SELECT name,'1.0.0','qemu','amd64',$2 FROM boxes WHERE namespace=$1`, [ns, sha]);
  });
  for (const replica of replicas) await replica.catalogue({ query: ns, providers: ["qemu", "unused"] });
  for (const workers of [1, 6]) {
    for (const cached of [false, true]) {
      const latencies: number[] = [];
      const start = performance.now();
      await Promise.all(Array.from({ length: workers }, async (_, worker) => {
        for (let i = worker; i < 120; i += workers) {
          const before = performance.now();
          // Extra unmatched provider values yield equivalent rows and unique cache keys.
          const page = await replicas[worker % 3].catalogue({ query: ns, providers: ["qemu", cached ? "unused" : "unused" + i] });
          assert.equal(page.total, 300);
          latencies.push(performance.now() - before);
        }
      }));
      latencies.sort((a, b) => a - b);
      console.log({ workers, cached, queriesPerSecond: Math.round(120000 / (performance.now() - start)),
        p50ms: latencies[59].toFixed(2), p95ms: latencies[113].toFixed(2) });
    }
  }

  const mib = 1024 * 1024;
  const block = Buffer.alloc(65536);
  const size = process.argv.includes("--large") ? 2048 : 32;
  const start = performance.now();
  let reservations = 0;
  await Promise.all(replicas.map(async replica => {
    let transferred = 0;
    const limit = egressLimit(replica, 32 * mib);
    for await (const chunk of limit(Array<Buffer>(size * 16).fill(block))) {
      transferred += chunk.length;
      reservations++;
    }
    assert.equal(transferred, size * mib);
  }));
  console.log({ mib: size * 3, chunks: size * 48, reservations, elapsedMs: Math.round(performance.now() - start) });
} finally {
  try {
    await db.query("DELETE FROM namespaces WHERE name=$1", [ns]);
    await db.query("DELETE FROM artifacts WHERE sha256=$1", [sha]);
  } finally {
    await Promise.all(replicas.map(replica => replica.close()));
  }
}
