import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import { egressLimit } from "../../server/delivery.mts";
import { createRegistry } from "../../server/index.mts";
import { openDatabase } from "../../server/database.mts";
import { createObjectStore } from "../../server/object-store.mts";
import { artifactKey, metadataKey, publishedArtifactKey } from "../../server/publishing.mts";

const digest = value => createHash("sha256").update(value).digest("hex");

test("moderation protects each release independently even when versions share bytes", async t => {
  const namespace = "delivery-" + randomUUID();
  const name = namespace + "/fixture";
  const actor = "github:" + randomUUID();
  const session = "session_" + randomBytes(32).toString("base64url");
  const token = randomUUID();
  const env = { ...process.env, BOX_ADMIN_IDS: actor, DATABASE_URL: process.env.BOX_TEST_DATABASE_URL,
    BOX_REQUIRE_AUTH: "true", BOX_EGRESS_BYTES_PER_SECOND: "1024", BOX_S3_PREFIX: namespace, BOX_PUBLIC_ORIGIN: "" };
  const db = await openDatabase(env.DATABASE_URL);
  t.after(async () => {
    await db.query("DELETE FROM namespaces WHERE name=$1", [namespace]);
    await db.close();
  });
  const store = createObjectStore(env);
  t.after(() => store.close());
  const bytes = JSON.stringify({ value: randomUUID() });
  const checksum = digest(bytes);
  await store.writeJson(artifactKey(checksum), JSON.parse(bytes));
  await store.writeJson(publishedArtifactKey(checksum), { bytes: bytes.length });
  await db.query("INSERT INTO accounts VALUES ($1, 'owner')", [actor]);
  await db.query("INSERT INTO web_sessions VALUES ($1, $2, now()+interval '1 hour')", [digest(session), actor]);
  await db.query("INSERT INTO cli_tokens (id,user_id,name,scope,token_sha256) VALUES ($1,$2,'test','download',$3)",
    [randomUUID(), actor, digest(token)]);
  await db.query("INSERT INTO namespaces VALUES ($1)", [namespace]);
  await db.query("INSERT INTO boxes (name,namespace,description) VALUES ($1,$2,'fixture')", [name, namespace]);
  await db.query("INSERT INTO artifacts VALUES ($1,$2)", [checksum, bytes.length]);
  for (const version of ["1.0.0", "2.0.0"]) {
    await db.query("INSERT INTO releases (box_name,version,status,released_at) VALUES ($1,$2,'published',now())", [name, version]);
    await db.query("INSERT INTO variants (box_name,version,provider,architecture,sha256) VALUES ($1,$2,'parallels','arm64',$3)",
      [name, version, checksum]);
  }
  await store.writeJson(metadataKey(name), await db.getBox(name));
  await db.query("UPDATE boxes SET description='pending',metadata_dirty=true WHERE name=$1", [name]);
  const registry = createRegistry(env);
  registry.server.listen(0, "127.0.0.1");
  await once(registry.server, "listening");
  t.after(() => registry.close());
  const origin = "http://127.0.0.1:" + registry.server.address().port;
  const headers = { Authorization: "Bearer " + token };
  const cookie = "cinc_session=" + session;
  const releases = origin + "/api/admin/releases";
  const moderate = (version, action, reason = "test") => fetch(releases, {
    method: "POST", headers: { origin, cookie, "Content-Type": "application/json" },
    body: JSON.stringify({ name, version, action, reason }),
  });
  const details = origin + "/api/catalogue/" + name;
  const metadata = origin + "/metadata/" + name + ".json";
  assert.equal((await (await fetch(details)).json()).description, "fixture");
  for (const path of [metadata, origin + "/api/v1/box/" + name, origin + "/api/v2/vagrant/" + name]) {
    assert.equal((await fetch(path)).status, 401);
    assert.equal((await fetch(path, { headers: { cookie } })).status, 200);
  }
  assert.equal((await fetch(releases, { headers })).status, 401);
  const list = await (await fetch(releases + "?q=" + name, { headers: { cookie } })).json();
  assert.equal(list.releases.length, 2);
  const versions = async () => (await (await fetch(metadata, { headers })).json()).versions;
  const [newer, older] = (await versions()).map(version => version.providers[0].url);
  assert.notEqual(newer, older);
  assert.equal((await fetch(newer, { method: "HEAD" })).status, 401);
  assert.equal((await fetch(newer, { headers: { Range: "bytes=0-1" } })).status, 401);
  assert.equal((await fetch(origin + "/artifacts/" + checksum + ".box", { headers })).status, 404);
  assert.equal((await moderate("2.0.0", "revoke", " ")).status, 400);
  const mutations = await Promise.all([moderate("2.0.0", "revoke"), moderate("2.0.0", "revoke")]);
  assert.deepEqual(mutations.map(r => r.status).sort(), [200, 409]);
  assert.equal((await fetch(newer, { method: "HEAD", headers })).status, 404);
  assert.equal((await fetch(newer, { headers: { ...headers, Range: "bytes=0-1" } })).status, 404);
  const range = await fetch(older, { headers: { ...headers, Range: "bytes=0-1" } });
  assert.equal(range.status, 206);
  assert.equal(await range.text(), bytes.slice(0, 2));
  assert.deepEqual((await versions()).map(v => v.version), ["1.0.0"]);
  // A refresh while the newer release is revoked must not lose its restorable metadata.
  await db.query("UPDATE boxes SET metadata_dirty=true WHERE name=$1", [name]);
  await registry.maintenance();
  assert.deepEqual((await versions()).map(v => v.version), ["1.0.0"]);
  assert.equal((await moderate("1.0.0", "revoke")).status, 200);
  assert.equal((await fetch(details)).status, 404);
  assert.equal((await (await fetch(origin + "/api/catalogue?q=" + name)).json()).total, 0);
  assert.equal((await moderate("2.0.0", "restore")).status, 200);
  assert.deepEqual((await versions()).map(v => v.version), ["2.0.0"]);
  const restored = await fetch(newer, { headers });
  assert.match(restored.headers.get("cache-control"), /no-store/);
  assert.equal(digest(await restored.text()), checksum);
  assert.equal((await db.query("SELECT 1 FROM identity_events WHERE actor=$1", [actor])).rowCount, 3);
  await db.query("UPDATE cli_tokens SET revoked_at=now() WHERE user_id=$1", [actor]);
  assert.equal((await fetch(newer, { headers })).status, 401);
});

test("replicas share one archive budget and preserve bytes across windows", { timeout: 10000 }, async t => {
  const replicas = await Promise.all([openDatabase(process.env.BOX_TEST_DATABASE_URL), openDatabase(process.env.BOX_TEST_DATABASE_URL)]);
  t.after(() => Promise.all(replicas.map(db => db.close())));
  const windows = [];
  // Observe the actual PostgreSQL reservation windows without timing client responses.
  const transfer = async (db, bytes) => {
    const observe = {
      async query(sql, args) {
        if (!sql.includes("INSERT INTO download_budget")) return db.query(sql, args);
        const result = await db.query(sql + " RETURNING window_start", args);
        if (result.rowCount) windows.push(result.rows[0].window_start.getTime());
        return result;
      },
    };
    const chunks = [];
    for await (const part of egressLimit(observe, 4)([Buffer.from(bytes)])) chunks.push(part);
    assert.equal(Buffer.concat(chunks).toString(), bytes);
  };
  await Promise.all([transfer(replicas[0], "abcdefgh"), transfer(replicas[1], "1234")]);
  assert.equal(new Set(windows).size, 3);
});
