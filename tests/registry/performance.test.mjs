import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { openDatabase } from "../../server/database.mts";
import { checkArchive } from "../../server/delivery.mts";
import { createMetrics } from "../../server/performance.mts";

test("catalogue entries refresh across replicas on moderation, metadata changes and retirement", async t => {
  const replica = () => openDatabase(process.env.BOX_TEST_DATABASE_URL);
  const reader = await replica(), writer = await replica();
  const ns = randomUUID(), name = ns + "/example", hash = createHash("sha256").update(ns).digest("hex");
  t.after(async () => {
    await writer.query("DELETE FROM namespaces WHERE name=$1", [ns]);
    await writer.query("DELETE FROM artifacts WHERE sha256=$1", [hash]);
    await Promise.all([reader.close(), writer.close()]);
  });
  const page = () => reader.catalogue({ query: name });
  assert.equal((await page()).total, 0);
  await writer.transaction(async db => {
    await db.query("INSERT INTO namespaces(name) VALUES ($1)", [ns]);
    await db.query("INSERT INTO boxes(name,namespace,description) VALUES ($1,$2,'Demo')", [name,ns]);
    await db.query("INSERT INTO releases(box_name,version,status,released_at) VALUES ($1,'1.0.0','published',now())",[name]);
    await db.query("INSERT INTO artifacts(sha256,bytes) VALUES ($1,123)", [hash]);
    await db.query("INSERT INTO variants(box_name,version,provider,architecture,sha256) VALUES ($1,'1.0.0','parallels','arm64',$2)", [name,hash]);
  });
  const first = await page();
  assert.equal(first.total, 1);
  first.boxes[0].versions[0].artifacts.length = 0;
  const hit = (await page()).boxes[0].versions[0];
  assert.equal(hit.artifacts[0].bytes, 123);
  assert.equal(hit.releasedAt, first.boxes[0].versions[0].releasedAt);
  await writer.query("UPDATE artifacts SET bytes=456 WHERE sha256=$1", [hash]);
  assert.equal((await page()).boxes[0].versions[0].artifacts[0].bytes, 456);
  await writer.query("UPDATE releases SET revoked_at=now() WHERE box_name=$1", [name]);
  assert.equal((await page()).total, 0);
  await writer.query("UPDATE releases SET revoked_at=NULL WHERE box_name=$1", [name]);
  await writer.query("UPDATE boxes SET lifecycle='deprecated' WHERE name=$1", [name]);
  assert.equal((await page()).boxes[0].lifecycle, "deprecated");
  await writer.query("UPDATE boxes SET lifecycle='retired' WHERE name=$1", [name]);
  assert.equal((await page()).total, 0);
  assert.equal(await reader.getBox(name), undefined);
  await assert.rejects(checkArchive(reader,hash,[name,"1.0.0","parallels","arm64"]), { status:404 });
  await assert.rejects(checkArchive(reader,hash), { status:404 });
});

test("completed ranges contribute bytes separately from full downloads across replicas", async t => {
  const db = await openDatabase(process.env.BOX_TEST_DATABASE_URL);
  const scope = [randomUUID()+"/demo","1.0.0","qemu","amd64"];
  const replicas = [createMetrics({}),createMetrics({})];
  t.after(async () => {
    await db.query("DELETE FROM variant_downloads WHERE box_name=$1",[scope[0]]);
    await db.close();
  });
  await Promise.all(replicas.map(async (metrics,i)=>{
    metrics.start();
    await metrics.finish(db,scope,i ? 23 : 100,i > 0);
  }));
  replicas[0].start();
  replicas[0].abort();
  const stats = await replicas[0].statistics(db);
  assert.equal(stats.active,0);
  assert.deepEqual(stats.variants.find(v=>v.name===scope[0]),{
    name:scope[0],version:scope[1],provider:scope[2],architecture:scope[3],downloads:1,ranges:1,bytes:123,
  });
  const text = await replicas[0].scrape(db);
  assert.match(text,/cinc_boxes_aborted_transfers_total 1\n/);
  assert(!text.includes(scope[0]));
});
