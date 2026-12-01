import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { openDatabase } from "../../server/database.mjs";

const connectionString = process.env.BOX_TEST_DATABASE_URL || process.env.DATABASE_URL;
if (!connectionString) throw new Error("Set BOX_TEST_DATABASE_URL for registry integration tests.");

test("a new replica opens an up-to-date schema while another replica is writing", async () => {
  const writer = await openDatabase(connectionString);
  const newcomer = await openDatabase(connectionString);
  try {
    await writer.transaction(async client => {
      await client.query("UPDATE upload_sessions SET last_activity = last_activity WHERE false");
      const result = await newcomer.query("SELECT 1 AS ready");
      assert.equal(result.rows[0].ready, 1);
    });
  } finally {
    await Promise.all([writer.close(), newcomer.close()]);
  }
});

test("catalogue paginates published boxes and matches both facets on one variant", async () => {
  const db = await openDatabase(connectionString);
  const namespace = `catalogue-${randomUUID()}`;
  const first = `${namespace}/alpine`;
  const second = `${namespace}/debian`;
  const draft = `${namespace}/draft`;
  const digest = createHash("sha256").update(namespace).digest("hex");

  try {
    await db.transaction(async client => {
      await client.query("INSERT INTO namespaces(name) VALUES ($1)", [namespace]);
      await client.query("INSERT INTO boxes(name, namespace, description) SELECT unnest($1::text[]), $2, 'Linux guest'", [[first, second, draft], namespace]);
      await client.query(`
        INSERT INTO releases(box_name, version, status, released_at) VALUES
          ($1, '202510.26.0', 'published', '2025-10-26 00:00:00+00'),
          ($1, '202511.05.0', 'published', '2025-11-05 00:00:00+00'),
          ($2, '2.0.0', 'published', '2025-11-06 00:00:00+00'),
          ($2, '10.0.0', 'published', '2025-11-06 00:00:00+00'),
          ($3, '1.0.0', 'draft', NULL),
          ($3, '2.0.0', 'publishing', '2025-11-07 00:00:00+00')
      `, [first, second, draft]);
      await client.query("INSERT INTO artifacts(sha256, bytes) VALUES ($1, 42)", [digest]);
      await client.query(`
        INSERT INTO variants(box_name, version, provider, architecture, sha256) VALUES
          ($1, '202510.26.0', 'parallels', 'arm64', $4),
          ($1, '202511.05.0', 'parallels', 'amd64', $4),
          ($1, '202511.05.0', 'virtualbox', 'arm64', $4),
          ($2, '2.0.0', 'parallels', 'amd64', $4),
          ($2, '10.0.0', 'virtualbox', 'arm64', $4),
          ($3, '1.0.0', 'parallels', 'arm64', $4),
          ($3, '2.0.0', 'parallels', 'arm64', $4)
      `, [first, second, draft, digest]);
    });

    const query = `  ${namespace.toUpperCase()}/  `;
    const recent = await db.catalogue({ query, limit: 1, page: 1 });
    assert.deepEqual(recent.boxes.map(box => box.name), [second]);
    assert.equal(recent.total, 2);
    assert.equal(recent.boxes[0].versions[0].version, "10.0.0");
    assert.deepEqual((await db.catalogue({ query, limit: 1, page: 2 })).boxes.map(box => box.name), [first]);
    assert.deepEqual((await db.catalogue({ query, limit: 1, page: 1, sort: "name" })).boxes.map(box => box.name), [first]);
    assert.equal((await db.catalogue({ query, limit: 1, page: 3 })).total, 2);

    const filtered = await db.catalogue({ query, architecture: "arm64", providers: ["parallels"] });
    assert.equal(filtered.total, 1);
    assert.deepEqual(filtered.boxes, [{
      name: first,
      description: "Linux guest",
      versions: [{
        version: "202510.26.0", notes: "", releasedAt: "2025-10-26T00:00:00.000Z",
        artifacts: [{
          provider: "parallels", architecture: "arm64", bytes: 42,
          sha256: digest, path: `/artifacts/${digest}.box`,
        }],
      }],
    }]);
    assert.deepEqual((await db.getBox(first)).versions.map(release => release.version), ["202511.05.0", "202510.26.0"]);
    assert.deepEqual((await db.getBox(second)).versions.map(release => release.version), ["10.0.0", "2.0.0"]);
    assert.equal(await db.getBox(draft), undefined);
  } finally {
    await db.query("DELETE FROM namespaces WHERE name = $1", [namespace]);
    await db.query("DELETE FROM artifacts WHERE sha256 = $1", [digest]);
    await db.close();
  }
});

test("publication can build a transaction-local candidate without exposing it through public reads", async () => {
  const db = await openDatabase(connectionString);
  const namespace = `candidate-${randomUUID()}`;
  const name = `${namespace}/guest`;
  const digest = createHash("sha256").update(namespace).digest("hex");

  try {
    await db.transaction(async client => {
      await client.query("INSERT INTO namespaces(name) VALUES ($1)", [namespace]);
      await client.query("INSERT INTO boxes(name, namespace, description) VALUES ($1, $2, 'Linux guest')", [name, namespace]);
      await client.query("INSERT INTO releases(box_name, version) VALUES ($1, '1.0.0')", [name]);
      await client.query("INSERT INTO artifacts(sha256, bytes) VALUES ($1, 42)", [digest]);
      await client.query("INSERT INTO variants(box_name, version, provider, architecture, sha256) VALUES ($1, '1.0.0', 'parallels', 'arm64', $2)", [name, digest]);
    });

    await assert.rejects(db.transaction(async client => {
      await client.query("SELECT id FROM publication_state WHERE id = 1 FOR UPDATE");
      await client.query(
        "UPDATE releases SET status = 'publishing', released_at = now() WHERE box_name = $1 AND version = '1.0.0'",
        [name],
      );

      assert.equal(await db.getBox(name, { client }), undefined);
      assert.equal(await db.getBox(name), undefined);
      const candidate = await db.getBox(name, { client, includingPublishing: "1.0.0" });
      assert.equal(candidate.versions[0].version, "1.0.0");
      assert.equal(candidate.versions[0].artifacts[0].sha256, digest);
      throw new Error("storage unavailable");
    }), { message: "storage unavailable" });

    assert.equal(await db.getBox(name, { includingPublishing: "1.0.0" }), undefined);
    assert.equal((await db.catalogue({ query: name })).total, 0);
  } finally {
    await db.query("DELETE FROM namespaces WHERE name = $1", [namespace]);
    await db.query("DELETE FROM artifacts WHERE sha256 = $1", [digest]);
    await db.close();
  }
});

test("only one replica may commit an active upload session for a variant", async () => {
  const db = await openDatabase(connectionString);
  const replica = await openDatabase(connectionString);
  const namespace = `upload-${randomUUID()}`;
  const name = `${namespace}/guest`;
  const first = randomUUID();
  const second = randomUUID();
  const replacement = randomUUID();

  function beginUpload(database, id) {
    return database.transaction(client => client.query(
      `INSERT INTO upload_sessions(id, box_name, version, provider, architecture, staging_key, bytes)
       VALUES ($1, $2, '1.0.0', 'parallels', 'arm64', $3, 42)`,
      [id, name, `staging/${id}`],
    ));
  }

  try {
    await db.transaction(async client => {
      await client.query("INSERT INTO namespaces(name) VALUES ($1)", [namespace]);
      await client.query("INSERT INTO boxes(name, namespace, description) VALUES ($1, $2, 'Linux guest')", [name, namespace]);
      await client.query("INSERT INTO releases(box_name, version) VALUES ($1, '1.0.0')", [name]);
    });

    const attempts = await Promise.allSettled([beginUpload(db, first), beginUpload(replica, second)]);
    assert.equal(attempts.filter(attempt => attempt.status === "fulfilled").length, 1);
    assert.equal(attempts.find(attempt => attempt.status === "rejected").reason.code, "23505");

    const winner = attempts[0].status === "fulfilled" ? first : second;
    await db.query("UPDATE upload_sessions SET status = 'abandoned' WHERE id = $1", [winner]);
    assert.equal((await beginUpload(replica, replacement)).rowCount, 1);
  } finally {
    await db.query("DELETE FROM namespaces WHERE name = $1", [namespace]);
    await Promise.all([db.close(), replica.close()]);
  }
});
