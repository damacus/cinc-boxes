import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import test from "node:test";
import { createObjectStore } from "../server/object-store.mjs";

test("multipart content can be resumed, published byte-for-byte and read by range", {
  skip: !process.env.BOX_TEST_S3,
}, async (context) => {
  const env = { ...process.env, BOX_S3_PREFIX: `test/${randomUUID()}` };
  const store = createObjectStore(env);
  const replica = createObjectStore(env);
  const draft = "uploads/draft";
  const artifact = "objects/digest";
  const snapshot = "published/metadata.json";
  context.after(async () => {
    await Promise.all([draft, artifact, snapshot].map(key => store.delete(key)));
    store.close();
    replica.close();
  });

  assert.equal(await store.stat(draft), null);
  assert.equal(await store.readJson(snapshot), null);

  const first = Buffer.alloc(5 * 1024 ** 2, "x");
  const final = Buffer.from("tail");
  const uploadId = await store.createMultipart(draft);
  const firstTag = await store.uploadPart(draft, uploadId, 1, Readable.from([first]), first.length);
  const tailTag = await replica.uploadPart(draft, uploadId, 2, Readable.from([final]), final.length);
  assert.equal(await replica.stat(draft), null);
  await replica.finishMultipart(draft, uploadId, [
    { partNumber: 1, etag: firstTag }, { partNumber: 2, etag: tailTag },
  ]);

  await store.promote(draft, artifact);
  await replica.promote(draft, artifact);
  await store.delete(draft);
  await replica.promote(draft, artifact);
  const { body, bytes, contentRange } = await replica.open(artifact, "bytes=5242878-5242883");
  assert.equal(bytes, 6);
  assert.equal(contentRange, "bytes 5242878-5242883/5242884");
  assert.equal(await body.transformToString(), "xxtail");

  const whole = await store.open(artifact);
  assert.deepEqual(Buffer.from(await whole.body.transformToByteArray()), Buffer.concat([first, final]));
  await store.writeJson(snapshot, { version: "202510.26.0" });
  await replica.writeJson(snapshot, { version: "202511.26.0" });
  assert.deepEqual(await store.readJson(snapshot), { version: "202511.26.0" });
});

test("a multipart upload can be abandoned repeatedly without publishing any bytes", {
  skip: !process.env.BOX_TEST_S3,
}, async (context) => {
  const store = createObjectStore({ ...process.env, BOX_S3_PREFIX: `test/${randomUUID()}` });
  context.after(() => store.close());
  const key = "uploads/abandoned";
  const uploadId = await store.createMultipart(key);
  await store.uploadPart(key, uploadId, 1, Readable.from([Buffer.from("draft")]), 5);
  assert.deepEqual(await store.listMultipart(key), [uploadId]);
  await store.abortMultipart(key, uploadId);
  await store.abortMultipart(key, uploadId);
  assert.deepEqual(await store.listMultipart(key), []);
  assert.equal(await store.stat(key), null);
});

test("an old publisher cannot replace a newer Vagrant metadata snapshot", {
  skip: !process.env.BOX_TEST_S3,
}, async context => {
  const store = createObjectStore({ ...process.env, BOX_S3_PREFIX: `test/${randomUUID()}` });
  const key = "published/metadata.json";
  context.after(async () => { await store.delete(key); store.close(); });
  await store.writeJson(key, { versions: ["1.0.0"] }, { etag: null });
  const stale = await store.readJson(key, { withEtag: true });
  await store.writeJson(key, { versions: ["1.0.1", "1.0.0"] }, { etag: stale.etag });
  await assert.rejects(store.writeJson(key, { versions: ["1.0.2", "1.0.0"] }, { etag: stale.etag }),
    error => error.$metadata?.httpStatusCode === 412);
  await assert.rejects(store.writeJson(key, { versions: ["1.0.2"] }, { etag: null }),
    error => error.$metadata?.httpStatusCode === 412);
  assert.deepEqual(await store.readJson(key), { versions: ["1.0.1", "1.0.0"] });
});
