import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import { openDatabase } from "../../server/database.mts";
import { createRegistry } from "../../server/index.mts";
import { downloadSlot } from "../../server/security.mts";

test("download reservations survive competing replicas and expired leases cannot be renewed", async t => {
  const db = await openDatabase(process.env.BOX_TEST_DATABASE_URL);
  const user = randomUUID();
  t.after(async () => {
    await db.query("DELETE FROM download_leases WHERE principal=$1", [user]);
    await db.close();
  });
  const slots = await Promise.allSettled([downloadSlot(db, user, 1), downloadSlot(db, user, 1)]);
  assert.equal(slots.filter(item => item.status === "fulfilled").length, 1);
  assert.equal(slots.find(item => item.status === "rejected").reason.status, 429);
  const first = slots.find(item => item.status === "fulfilled").value;
  assert.equal(await first.renew(), true);
  await db.query("UPDATE download_leases SET expires_at=now() WHERE principal=$1", [user]);
  assert.equal(await first.renew(), false);
  const next = await downloadSlot(db, user, 1);
  await first.release();
  await assert.rejects(downloadSlot(db, user, 1), { status: 429 });
  await next.release();
  await (await downloadSlot(db, user, 1)).release();
});

test("API budgets use actual peers, and simultaneous namespace reservations respect byte quotas", async t => {
  const db = await openDatabase(process.env.BOX_TEST_DATABASE_URL);
  const namespace = "limit-" + randomUUID();
  const token = randomUUID();
  const origin = "https://registry.example";
  const env = {
    DATABASE_URL: process.env.BOX_TEST_DATABASE_URL, BOX_PUBLIC_ORIGIN: origin,
    BOX_S3_BUCKET: "test", BOX_S3_ENDPOINT: "http://localhost:1", AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test",
    BOX_NAMESPACE_MAINTAINERS: JSON.stringify({ [namespace]: createHash("sha256").update(token).digest("hex") }),
    BOX_TOKEN_PER_MINUTE: "1", BOX_NAMESPACE_BYTES: "100", BOX_UPLOADS_PER_NAMESPACE: "2",
  };
  const registry = createRegistry(env);
  t.after(async () => {
    await registry.close();
    await db.query("DELETE FROM namespaces WHERE name=$1", [namespace]);
    await db.close();
  });
  registry.server.listen(0, "127.0.0.1");
  await once(registry.server, "listening");
  const base = "http://127.0.0.1:" + registry.server.address().port;
  const auth = base + "/api/v2/authenticate";
  const first = await fetch(auth, { headers: { authorization: "Bearer " + token } });
  assert.equal(first.status, 200);
  assert.match(first.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  const retry = await fetch(auth, { headers: { "x-forwarded-for": "192.0.2.55" } });
  assert.equal(retry.status, 429);
  assert.equal(retry.headers.get("retry-after"), "60");
  assert.equal(retry.headers.get("x-content-type-options"), "nosniff");
  const post = (path, data) => fetch(base + "/api/publish/" + path, {
    method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify(data),
  });
  const box = namespace + "/quota";
  assert.equal((await post("boxes", { name: box, description: "Quota" })).status, 201);
  for (const version of ["1.0.0", "2.0.0"]) {
    assert.equal((await post("versions?box=" + box, { version })).status, 201);
  }
  const upload = (version, bytes, architecture = "arm64") => post("uploads?box=" + box + "&version=" + version,
    { provider: "parallels", architecture, sha256: "a".repeat(64), bytes });
  const results = await Promise.all([upload("1.0.0", 60), upload("2.0.0", 60)]);
  assert.deepEqual(results.map(r => r.status).sort(), [201, 413]);
  const winner = results[0].status === 201 ? "1.0.0" : "2.0.0";
  const loser = winner === "1.0.0" ? "2.0.0" : "1.0.0";
  assert.equal((await upload(winner, 60)).status, 200);
  assert.equal((await upload(loser, 40)).status, 201);
  assert.equal((await upload(loser, 1, "amd64")).status, 429);
  await db.query("UPDATE boxes SET lifecycle='retired' WHERE name=$1", [box]);
  assert.equal((await post("versions?box=" + box, { version: "3.0.0" })).status, 409);
});
