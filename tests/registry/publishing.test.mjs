import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { request } from "node:http";
import { setTimeout as wait } from "node:timers/promises";
import { openDatabase } from "../../server/database.mts";
import { createObjectStore } from "../../server/object-store.mts";
import { createRegistry } from "../../server/index.mts";
import { metadataKey } from "../../server/publishing.mts";
import {
  catalogueSchema, decodeResponse, publishedBoxSchema, publishingBoxSchema, publishingBoxesSchema,
  publishingReleaseSchema, uploadSessionSchema,
} from "../../src/api.ts";

const database = process.env.BOX_TEST_DATABASE_URL;
if (!database) throw new Error("Set BOX_TEST_DATABASE_URL for publishing integration tests.");
const digest = value => createHash("sha256").update(value).digest("hex");

test("a resumed upload publishes immutable bytes and protects them during database failure", async t => {
  const working = mkdtempSync(join(tmpdir(), "cinc-box-test-"));
  const token = randomUUID();
  const env = { ...process.env, BOX_REQUIRE_AUTH: "false", DATABASE_URL: database, BOX_S3_PREFIX: `http-test-${randomUUID()}`,
    BOX_NAMESPACE_MAINTAINERS: JSON.stringify({ smoke: digest(token) }) };
  t.after(() => rmSync(working, { recursive: true, force: true }));
  writeFileSync(join(working, "metadata.json"), '{"provider":"parallels","architecture":"arm64"}');
  writeFileSync(join(working, "disk.img"), Buffer.alloc(8 * 1024 ** 2, 23));
  const archive = execFileSync("tar", ["-cf", "-", "-C", working, "metadata.json", "disk.img"], { maxBuffer: 16 * 1024 ** 2 });
  const checksum = digest(archive);
  const name = `smoke/box-${randomUUID()}`;

  const replicas = new Map();
  async function start(overrides = {}, options) {
    const registry = createRegistry({ ...env, ...overrides }, options);
    registry.server.listen(0, "127.0.0.1");
    await once(registry.server, "listening");
    t.after(() => registry.close());
    const origin = `http://127.0.0.1:${registry.server.address().port}`;
    replicas.set(origin, registry);
    return origin;
  }

  function api(base, path, method = "GET", payload, authorization = token) {
    const headers = { Authorization: `Bearer ${authorization}` };
    if (payload !== undefined) headers["Content-Type"] = Buffer.isBuffer(payload) ? "application/octet-stream" : "application/json";
    return fetch(base + path, { method, headers, body: Buffer.isBuffer(payload) ? payload : JSON.stringify(payload) });
  }
  async function expect(response, status) {
    assert.equal(response.status, status, response.ok ? undefined : await response.clone().text());
    return response;
  }

  const first = await start({}, { requestBodyTimeoutMs: 300 });
  const second = await start();
  const box = new URLSearchParams({ box: name });
  const release = new URLSearchParams({ box: name, version: "1.0.0" });
  const protectedPath = "/api/publish/boxes";
  await expect(await api(first, protectedPath, "POST", { name, description: "Smoke fixture" }, "invalid"), 403);
  const newBox = await expect(await api(first, protectedPath, "POST", { name, description: "Smoke fixture" }), 201);
  assert.equal(decodeResponse(publishingBoxSchema, await newBox.json(), "Box creation response does not match the client contract").name, name);
  const draft = await expect(await api(first, `/api/publish/versions?${box}`, "POST", { version: "1.0.0" }), 201);
  assert.equal(decodeResponse(publishingReleaseSchema, await draft.json(), "Draft response does not match the client contract").state, "draft");
  const metadataPath = `/api/v2/vagrant/${name}`;
  await expect(await fetch(first + metadataPath), 404);

  const parameters = { provider: "parallels", architecture: "arm64", bytes: archive.length, sha256: checksum };
  const startUpload = `/api/publish/uploads?${release}`;
  await expect(await api(first, startUpload, "POST", { ...parameters, sha256: undefined }), 400);
  const created = decodeResponse(uploadSessionSchema,
    await (await expect(await api(first, startUpload, "POST", parameters), 201)).json(),
    "Upload session does not match the client contract");
  assert.equal(created.state, "open");
  const upload = `/api/publish/uploads/${created.id}`;
  // Give the stock fixture its own digest so the resumed browser upload
  // must promote its own archive instead of finding an existing object.
  writeFileSync(join(working, "disk.img"), Buffer.alloc(8 * 1024 ** 2, 24));
  const stockArchive = execFileSync("tar", ["-cf", "-", "-C", working, "metadata.json", "disk.img"], { maxBuffer: 16 * 1024 ** 2 });
  const stockName = `capacity-${randomUUID()}`;
  const stockPath = `/api/v2/box/smoke/${stockName}`;
  await expect(await api(first, "/api/v2/boxes", "POST", { box: { username: "smoke", name: stockName } }), 201);
  await expect(await api(first, `${stockPath}/versions`, "POST", { version: { version: "1.0.0" } }), 201);
  await expect(await api(first, `${stockPath}/version/1.0.0/providers`, "POST", {
    provider: { name: "parallels", architecture: "arm64" },
  }), 201);
  const grant = await expect(await api(first, `${stockPath}/version/1.0.0/provider/parallels/arm64/upload`), 200);
  const stockUpload = new URL((await grant.json()).upload_path).pathname;

  function startPart() {
    const stream = request(first + `${upload}/parts/1`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/octet-stream", "Content-Length": created.partSize },
    });
    stream.setTimeout(3000, () => stream.destroy(new Error("Archive part did not complete")));
    const response = once(stream, "response");
    void response.catch(() => {});
    stream.write(archive.subarray(0, 512));
    return { stream, response };
  }

  const paused = Array.from({ length: 8 }, startPart);
  try {
    await wait(400); // All parts outlive the ordinary 300 ms deadline.
    const list = await fetch(first + protectedPath, {
      headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(1000),
    });
    assert.equal(list.status, 200, "paused clients leave publishing connections available");
    await list.json();

    const extra = startPart();
    try {
      const [overCapacity] = await extra.response;
      assert.equal(overCapacity.statusCode, 503);
      overCapacity.resume();
    } finally {
      extra.stream.destroy();
    }
    await expect(await api(first, stockUpload, "PUT", stockArchive), 503);

    paused[0].stream.end(archive.subarray(512, created.partSize));
    const [receivedPart] = await paused[0].response;
    receivedPart.resume();
    assert.equal(receivedPart.statusCode, 200);
  } finally {
    paused.forEach(({ stream }) => stream.destroy());
  }
  await expect(await api(first, stockUpload, "PUT", stockArchive), 200);
  await expect(await api(first, stockUpload, "PUT", stockArchive), 404);
  const resumed = await (await expect(await api(second, startUpload, "POST", parameters), 200)).json();
  assert.equal(resumed.id, created.id);
  assert.deepEqual(resumed.parts, [{ partNumber: 1, bytes: created.partSize }]);
  await expect(await api(second, `${upload}/parts/2`, "PUT", archive.subarray(created.partSize)), 200);
  await expect(await api(second, `${upload}/complete`, "POST"), 200);
  await expect(await api(first, `${upload}/complete`, "POST"), 200);
  await expect(await api(first, startUpload, "POST", { ...parameters, sha256: "a".repeat(64) }), 409);
  await expect(await fetch(`${first}/artifacts/${checksum}.box`), 404);
  const publication = await expect(await api(second, `/api/publish/release?${release}`, "POST"), 200);
  assert.equal(decodeResponse(publishingReleaseSchema, await publication.json(),
    "Publication response does not match the client contract").state, "published");

  const newer = new URLSearchParams({ box: name, version: "1.0.1" });
  await expect(await api(first, `/api/publish/versions?${box}`, "POST", { version: "1.0.1" }), 201);
  const newSession = await (await expect(await api(first, `/api/publish/uploads?${newer}`, "POST", parameters), 201)).json();
  const newUpload = `/api/publish/uploads/${newSession.id}`;
  await expect(await api(first, `${newUpload}/parts/1`, "PUT", archive.subarray(0, created.partSize)), 200);
  await expect(await api(second, `${newUpload}/parts/2`, "PUT", archive.subarray(created.partSize)), 200);
  await expect(await api(second, `${newUpload}/complete`, "POST"), 200);
  const failedStorage = await start({ BOX_S3_ENDPOINT: "http://127.0.0.1:1" });
  await expect(await api(failedStorage, `/api/publish/release?${newer}`, "POST"), 503);
  const managed = decodeResponse(publishingBoxesSchema, await (await api(first, protectedPath)).json(),
    "Managed boxes do not match the client contract");
  const pending = managed.find(item => item.name === name);
  assert.equal(pending.versions.find(version => version.version === "1.0.1").state, "publishing");
  const lastPublished = await (await expect(await fetch(second + metadataPath), 200)).json();
  assert.deepEqual(lastPublished.versions.map(version => version.version), ["1.0.0"]);
  await expect(await api(second, `/api/publish/release?${newer}`, "POST"), 200);

  const expiredRelease = new URLSearchParams({ box: name, version: "1.0.2" });
  await expect(await api(first, `/api/publish/versions?${box}`, "POST", { version: "1.0.2" }), 201);
  const expiredRoute = `/api/publish/uploads?${expiredRelease}`;
  const expiring = await (await expect(await api(first, expiredRoute, "POST", parameters), 201)).json();
  const expiredUpload = `/api/publish/uploads/${expiring.id}`;
  await expect(await api(first, `${expiredUpload}/parts/1`, "PUT", archive.subarray(0, created.partSize)), 200);
  const db = await openDatabase(database);
  t.after(() => db.close());
  await db.query("UPDATE upload_sessions SET last_activity=now()-interval '25 hours' WHERE id=$1", [expiring.id]);
  await expect(await api(second, expiredUpload), 410);
  await replicas.get(first).maintenance();
  const objectStore = createObjectStore(env);
  t.after(() => objectStore.close());
  assert.deepEqual(await objectStore.listMultipart(`staging/${expiring.id}.box`), []);
  const replacement = await (await expect(await api(second, expiredRoute, "POST", parameters), 201)).json();
  assert.notEqual(replacement.id, expiring.id);

  // Older published snapshots predate the explicit default-architecture field.
  const key = metadataKey(name);
  const stored = await objectStore.readJson(key);
  for (const version of stored.versions) {
    for (const artifact of version.artifacts) delete artifact.defaultArchitecture;
  }
  await objectStore.writeJson(key, stored);

  const unavailable = await start({ DATABASE_URL: "postgres://127.0.0.1:1/unavailable" });
  await expect(await fetch(unavailable + metadataPath), 503);
  const metadata = await (await expect(await fetch(first + metadataPath), 200)).json();
  assert.deepEqual(metadata.versions.map(version => version.version), ["1.0.1", "1.0.0"]);
  assert.equal(metadata.versions[0].providers[0].checksum, checksum);
  const file = metadata.versions[0].providers[0].url;
  await expect(await fetch(unavailable + new URL(file).pathname, { method: "HEAD" }), 503);
  const result = await expect(await fetch(file, { headers: { Range: "bytes=0-63" } }), 206);
  assert.deepEqual(Buffer.from(await result.arrayBuffer()), archive.subarray(0, 64));
  assert.equal(digest(Buffer.from(await (await fetch(file)).arrayBuffer())), checksum);

  const params = new URLSearchParams({ q: name, provider: "parallels", arch: "arm64", limit: "1" });
  const catalogue = await expect(await fetch(`${first}/api/catalogue?${params}`), 200);
  const page = decodeResponse(catalogueSchema, await catalogue.json(), "Catalogue does not match the client contract");
  assert.equal(page.total, 1);
  assert.equal(page.boxes[0].name, name);
  const details = await expect(await fetch(`${first}/api/catalogue/${name}`), 200);
  assert.deepEqual(decodeResponse(publishedBoxSchema, await details.json(),
    "Box detail does not match the client contract").versions.map(version => version.version), ["1.0.1", "1.0.0"]);
});

async function stockFixture(t, options) {
  const token = randomUUID();
  const namespace = `stock-${randomUUID()}`;
  const name = `${namespace}/fixture`;
  const working = mkdtempSync(join(tmpdir(), "cinc-stock-test-"));
  t.after(() => rmSync(working, { recursive: true, force: true }));

  function archive(architecture, diskSize) {
    writeFileSync(join(working, "metadata.json"), JSON.stringify({ provider: "virtualbox", architecture }));
    writeFileSync(join(working, "disk.img"), Buffer.alloc(diskSize));
    return execFileSync("tar", ["-cf", "-", "-C", working, "metadata.json", "disk.img"], { maxBuffer: 16 * 1024 ** 2 });
  }

  const downloadOrigin = "https://boxes.example.test";
  const env = { ...process.env, BOX_REQUIRE_AUTH: "false", DATABASE_URL: database, BOX_S3_PREFIX: `stock-test-${randomUUID()}`,
    BOX_NAMESPACE_MAINTAINERS: JSON.stringify({ [namespace]: digest(token) }),
    BOX_PUBLIC_ORIGIN: downloadOrigin, BOX_UPLOAD_ORIGIN: "http://localhost" };
  const verifier = join(working, "verify-archive");
  writeFileSync(verifier, '#!/bin/sh\ntest ! -f "$0.disabled" || exit 1\nexec bsdtar "$@"\n', { mode: 0o700 });
  env.BOX_TAR = verifier;
  const registry = createRegistry(env, options);
  registry.server.listen(0, "127.0.0.1");
  await once(registry.server, "listening");
  t.after(() => registry.close());
  const origin = `http://127.0.0.1:${registry.server.address().port}`;

  async function api(path, expected, method = "GET", body, auth = true) {
    const headers = auth ? { Authorization: `Bearer ${token}` } : {};
    if (body && !Buffer.isBuffer(body)) headers["Content-Type"] = "application/json";
    const response = await fetch(origin + path, { method, headers, body: Buffer.isBuffer(body) ? body : JSON.stringify(body) });
    assert.equal(response.status, expected, response.ok ? undefined : await response.clone().text());
    return response;
  }

  return { api, archive, downloadOrigin, env, name, namespace, origin, registry, token, verifier };
}

test("stock publishing can append an architecture, retry an upload and preserve immutable bytes", async t => {
  const { api, archive, downloadOrigin, env, name, namespace, origin, registry, token } =
    await stockFixture(t, { requestBodyTimeoutMs: 300 });
  const box = `/api/v2/box/${name}`;
  const version = `${box}/version/1.0.0`;
  const publicMetadata = `/api/v2/vagrant/${name}`;
  const identity = await (await api("/api/v2/authenticate", 200)).json();
  assert.equal(identity.user.username, namespace);
  const unverified = await api("/api/v2/authenticate", 401, "GET", undefined, false);
  assert.deepEqual(await unverified.json(), { errors: ["Enter a publishing token."] });
  const slowJson = request(origin + "/api/v2/boxes", {
    method: "POST",
    headers: { Authorization: "Bearer unverified", "Content-Type": "application/json", "Content-Length": 20 },
  });
  slowJson.setTimeout(3000, () => slowJson.destroy(new Error("No body deadline was enforced")));
  const timeout = once(slowJson, "response");
  slowJson.write("{");
  const [timedOut] = await timeout;
  assert.equal(timedOut.statusCode, 408);
  timedOut.resume();
  slowJson.destroy();
  const db = await openDatabase(database);
  t.after(() => db.close());
  const boxAttributes = { username: namespace, name: "fixture" };
  await api("/api/v2/boxes", 422, "POST", { box: { ...boxAttributes, is_private: true } });
  const created = await (await api("/api/v2/boxes", 201, "POST", { box: boxAttributes })).json();
  assert.ok(created.created_at);
  const reused = await (await api("/api/v2/boxes", 200, "POST", { box: boxAttributes })).json();
  assert.equal(reused.created_at, created.created_at);
  const versionAttributes = { version: { version: "1.0.0" } };
  await api(`${box}/versions`, 201, "POST", versionAttributes);
  await api(`${box}/versions`, 200, "POST", versionAttributes);

  async function uploadLink(architecture, target = version, mode = "") {
    const grant = await (await api(`${target}/provider/virtualbox/${architecture}/upload${mode}`, 200)).json();
    const { upload_path: url } = grant;
    assert.equal(grant.callback, undefined);
    assert.equal(new URL(url).origin, "http://localhost");
    return new URL(url).pathname;
  }
  async function upload(architecture, bytes, expected, target, mode) {
    const link = await uploadLink(architecture, target, mode);
    await api(link, expected, "PUT", bytes, false);
    await api(link, 404, "PUT", bytes, false);
  }

  async function withStreamingUpload(architecture, bytes, target, use) {
    const link = await uploadLink(architecture, `${box}/version/${target}`);
    const stream = request(origin + link, { method: "PUT", agent: false, headers: { "Content-Length": bytes.length } });
    const responseStatus = new Promise((resolve, reject) => {
      stream.once("response", response => {
        response.resume();
        resolve(response.statusCode);
      });
      stream.once("error", reject);
    });
    // A failed assertion may close the request before awaiting its response.
    void responseStatus.catch(() => {});
    const firstChunk = 512;
    stream.write(bytes.subarray(0, firstChunk));
    try {
      const deadline = performance.now() + 5_000;
      let session;
      do {
        const response = await db.query(`SELECT id FROM upload_sessions WHERE box_name=$1 AND version=$2
          AND architecture=$3 AND stock_upload AND status='open'`, [name, target, architecture]);
        [session] = response.rows;
        if (session) break;
        await wait(25);
      } while (performance.now() < deadline);
      assert.ok(session, "the streaming upload acquired its session");
      await use(session.id, async () => {
        stream.end(bytes.subarray(firstChunk));
        return responseStatus;
      });
    } finally {
      stream.destroy();
    }
  }

  const arm = archive("arm64", 1024);
  const amd = archive("amd64", 9 * 1024 ** 2);
  await api(`${version}/providers`, 201, "POST", { provider: { name: "virtualbox", architecture: "arm64", default_architecture: false } });
  await api(`${version}/providers`, 201, "POST", { provider: { name: "virtualbox", architecture: "amd64", default_architecture: true } });
  await withStreamingUpload("amd64", amd, "1.0.0", async (_id, finish) => {
    await upload("arm64", arm, 200, version, "/direct");
    await api(publicMetadata, 404, "GET", undefined, false);
    const releaseParameters = new URLSearchParams({ box: name, version: "1.0.0" });
    await api(`/api/publish/release?${releaseParameters}`, 409, "POST");
    await api(`${version}/release`, 200, "PUT");
    const { versions: [first] } = await (await api(publicMetadata, 200, "GET", undefined, false)).json();
    assert.deepEqual(first.providers.map(provider => provider.architecture), ["arm64"]);
    await api(box, 200, "PUT", { box: { description: "Updated fixture description" } });
    const edited = await (await api(publicMetadata, 200, "GET", undefined, false)).json();
    assert.equal(edited.description, "Updated fixture description");
    assert.deepEqual(edited.versions[0].providers.map(provider => provider.architecture), ["arm64"]);
    await wait(400); // A valid grant allows the body to outlive the ordinary 300 ms deadline.
    assert.equal(await finish(), 200);
    await api(`${version}/release`, 200, "PUT");
  });
  await upload("arm64", arm, 200);
  const replacement = archive("arm64", 8192);
  await upload("arm64", replacement, 409);
  const armProvider = `${version}/provider/virtualbox/arm64`;
  const rejected = await api(armProvider, 409, "PUT", {
    provider: { checksum: digest(replacement), checksum_type: "sha256" },
  });
  assert.deepEqual(await rejected.json(), { errors: ["That variant already references different bytes."] });
  // A grant must still use the verified digest even if an older server left a stale declaration.
  await db.query("UPDATE vagrant_providers SET expected_sha256=$2 WHERE box_name=$1 AND architecture='arm64'",
    [name, digest(replacement)]);
  await upload("arm64", arm, 200);
  const { versions: [release] } = await (await api(publicMetadata, 200, "GET", undefined, false)).json();
  assert.deepEqual(release.providers.map(provider => [provider.architecture, provider.default_architecture, provider.checksum]),
    [["amd64", true, digest(amd)], ["arm64", false, digest(arm)]]);
  for (const provider of release.providers) {
    assert.equal(provider.url, `${downloadOrigin}/artifacts/${name}/${release.version}/${provider.name}/${provider.architecture}/${provider.checksum}.box`);
    const downloaded = await api(new URL(provider.url).pathname, 200, "GET", undefined, false);
    assert.equal(digest(Buffer.from(await downloaded.arrayBuffer())), provider.checksum);
  }

  await api(version, 200, "PUT", { version: { description: "Corrected release notes" } });
  await api(armProvider, 200, "PUT", { provider: { default_architecture: true } });
  await api(`${version}/provider/virtualbox/amd64`, 200, "PUT", { provider: { default_architecture: false } });
  const snapshot = await (await api(publicMetadata, 200, "GET", undefined, false)).json();
  assert.equal(snapshot.versions[0].description, "Corrected release notes");
  assert.deepEqual(snapshot.versions[0].providers.map(provider => [provider.architecture, provider.default_architecture]),
    [["amd64", false], ["arm64", true]]);

  const duplicateBox = await (await api("/api/v2/boxes", 200, "POST", { box: boxAttributes })).json();
  const duplicateVersion = await (await api(`${box}/versions`, 200, "POST", versionAttributes)).json();
  assert.deepEqual(duplicateBox.versions, [duplicateVersion]);
  assert.equal(duplicateVersion.status, "active");
  assert.deepEqual(duplicateVersion.providers.map(({ architecture, checksum }) => [architecture, checksum]).sort(),
    [["amd64", digest(amd)], ["arm64", digest(arm)]]);

  const next = `${box}/version/1.0.1`;
  await api(`${box}/versions`, 201, "POST", { version: { version: "1.0.1" } });
  await api(`${next}/providers`, 201, "POST", { provider: { name: "virtualbox", architecture: "arm64" } });
  await withStreamingUpload("arm64", arm, "1.0.1", async (id, finish) => {
    await upload("arm64", arm, 409, next);
    // Simulate the heartbeat loss from a dead replica without delaying CI.
    await db.query("UPDATE upload_sessions SET last_activity=clock_timestamp()-interval '91 seconds' WHERE id=$1", [id]);
    await upload("arm64", arm, 200, next);
    assert.equal(await finish(), 410, "a late writer cannot complete an expired session");
    await api(`${next}/release`, 200, "PUT");
    const { rows: [abandoned] } = await db.query("SELECT status FROM upload_sessions WHERE id=$1", [id]);
    assert.equal(abandoned.status, "abandoned");
  });

  const unavailable = createRegistry({ ...env, BOX_S3_ENDPOINT: "http://127.0.0.1:1" });
  unavailable.server.listen(0, "127.0.0.1");
  await once(unavailable.server, "listening");
  t.after(() => unavailable.close());
  const failedEdit = await fetch(`http://127.0.0.1:${unavailable.server.address().port}${version}`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ version: { description: "Recovered metadata edit" } }),
  });
  assert.equal(failedEdit.status, 503);
  const duringOutage = await (await api(publicMetadata, 200, "GET", undefined, false)).json();
  assert.equal(duringOutage.versions.find(item => item.version === "1.0.0").description, "Corrected release notes");
  await registry.maintenance();
  const recovered = await (await api(publicMetadata, 200, "GET", undefined, false)).json();
  assert.equal(recovered.versions.find(item => item.version === "1.0.0").description, "Recovered metadata edit");
  await db.query("UPDATE releases SET revoked_at=now() WHERE box_name=$1 AND version='1.0.0'", [name]);
  await api(version, 409, "PUT", { version: { description: "Disallowed" } });
  const moderated = await (await api(box, 200)).json();
  assert.ok(!moderated.versions.some(entry => entry.version === "1.0.0"));
  const listed = await (await api("/api/publish/boxes", 200)).json();
  assert.equal(listed.find(entry => entry.name === name).versions.find(entry => entry.version === "1.0.0").revoked, true);
});

test("stock archive uploads have separate total and idle deadlines", async t => {
  const archiveBodyTimeoutMs = 400;
  const stockUploadTimeoutMs = 4000;
  const { api, archive, env, name, namespace, origin, registry, token, verifier } =
    await stockFixture(t, { archiveBodyTimeoutMs, stockUploadTimeoutMs });
  const box = `/api/v2/box/${name}`;
  const metadata = `/api/v2/vagrant/${name}`;
  const bytes = archive("arm64", 4096);
  const idleTimeout = 1000;
  registry.server.setTimeout(idleTimeout);

  await api("/api/v2/boxes", 201, "POST", { box: { username: namespace, name: "fixture" } });
  for (const version of ["1.0.0", "1.0.1", "1.0.2", "1.0.3"]) {
    await api(`${box}/versions`, 201, "POST", { version: { version } });
    await api(`${box}/version/${version}/providers`, 201, "POST",
      { provider: { name: "virtualbox", architecture: "arm64" } });
  }

  async function uploadLink(version) {
    const response = await api(`${box}/version/${version}/provider/virtualbox/arm64/upload`, 200);
    return origin + new URL((await response.json()).upload_path).pathname;
  }

  function openUpload(url, headers = {}, length = bytes.length) {
    const stream = request(url, {
      method: "PUT", agent: false, headers: { ...headers, "Content-Length": length },
    });
    t.after(() => stream.destroy());
    const response = once(stream, "response").then(([message]) => {
      message.resume();
      return message.statusCode;
    });
    // Callers can check the socket error after a delay without an unhandled rejection.
    void response.catch(() => {});
    stream.write(bytes.subarray(0, 512));
    return { stream, response };
  }

  const parameters = new URLSearchParams({ box: name, version: "1.0.3" });
  const browserSession = await api(`/api/publish/uploads?${parameters}`, 201, "POST", {
    provider: "virtualbox", architecture: "arm64", bytes: bytes.length, sha256: digest(bytes),
  });
  const { id } = await browserSession.json();
  const browser = openUpload(`${origin}/api/publish/uploads/${id}/parts/1`, {
    Authorization: `Bearer ${token}`, "Content-Type": "application/octet-stream",
  });
  assert.equal(await browser.response, 408, "browser parts still have the original archive deadline");

  const slow = openUpload(await uploadLink("1.0.0"));
  await wait(archiveBodyTimeoutMs + 100);
  slow.stream.end(bytes.subarray(512));
  assert.equal(await slow.response, 200, "the stock upload outlives the browser archive deadline");
  await api(`${box}/version/1.0.0/release`, 200, "PUT");
  const snapshot = await (await api(metadata, 200, "GET", undefined, false)).json();

  writeFileSync(`${verifier}.disabled`, "");
  try {
    const retry = openUpload(await uploadLink("1.0.0"));
    await wait(archiveBodyTimeoutMs + 100);
    retry.stream.end(bytes.subarray(512));
    assert.equal(await retry.response, 200, "a verified retry streams without invoking tar");
  } finally {
    rmSync(`${verifier}.disabled`);
  }


  const db = await openDatabase(database);
  t.after(() => db.close());
  const storage = createObjectStore(env);
  t.after(() => storage.close());
  const partSize = 8 * 1024 ** 2;
  const active = openUpload(await uploadLink("1.0.1"), {}, partSize * 2);
  active.stream.write(Buffer.alloc(partSize - 512));
  let bytesSent = 512;
  const activity = setInterval(() => {
    active.stream.write(bytes.subarray(bytesSent, ++bytesSent));
  }, idleTimeout / 4);
  const safety = setTimeout(() => active.stream.destroy(new Error("No total deadline was enforced")), 8000);
  let storedPart;
  try {
    const partDeadline = performance.now() + 3000;
    do {
      const { rows: [part] } = await db.query(`SELECT s.staging_key, s.upload_id
        FROM upload_sessions s JOIN upload_parts p ON s.id=p.session_id
        WHERE s.box_name=$1 AND s.version='1.0.1' AND p.part_number=1`, [name]);
      if (part) {
        storedPart = part;
        break;
      }
      await wait(25);
    } while (performance.now() < partDeadline);
    assert.ok(storedPart, "the active upload stores a full part before timing out");
    assert.ok((await storage.listMultipart(storedPart.staging_key)).includes(storedPart.upload_id));
    assert.equal(await active.response, 408, "active progress does not reset the total deadline");
  } finally {
    clearTimeout(safety);
    clearInterval(activity);
  }
  assert.deepEqual(await (await api(metadata, 200, "GET", undefined, false)).json(), snapshot);

  // The stock error can reach the client while the server is still abandoning staging.
  const retryDeadline = performance.now() + 5000;
  let retried = false;
  do {
    const response = await fetch(await uploadLink("1.0.1"), { method: "PUT", body: bytes });
    if (response.status === 200) {
      await response.body.cancel();
      retried = true;
      break;
    }
    assert.equal(response.status, 409, await response.text());
    await wait(25);
  } while (performance.now() < retryDeadline);
  assert.ok(retried, "the expired upload releases the Variant for a fresh grant");

  await registry.maintenance();
  assert.deepEqual(await storage.listMultipart(storedPart.staging_key), []);
  assert.equal(await storage.stat(storedPart.staging_key), null);

  const idle = openUpload(await uploadLink("1.0.2"));
  await assert.rejects(idle.response, { code: "ECONNRESET" }, "an idle upload disconnects before the total deadline");
});

test("an explicit sync fills missing architectures without replacing published bytes",async t=>{
  const {importVariant,publishRelease}=await import("../../scripts/import-boxes.mts");
  const {origin,token,name,archive}=await stockFixture(t);
  const dir=mkdtempSync(join(tmpdir(),"cinc-import-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const release={origin,token,name,version:"1.0.0"};
  async function upload(architecture,appendVariant=false,size=512){
    const file=join(dir,architecture+".box");
    writeFileSync(file,archive(architecture,size));
    const record={name,version:release.version,provider:"virtualbox",architecture,file,source_url:"https://example.org/fixture"};
    return importVariant({origin,token,record,appendVariant});
  }
  await upload("arm64");
  await publishRelease(release);
  await assert.rejects(upload("amd64"),{status:409});
  await upload("amd64",true);
  await publishRelease(release);
  const metadata=await (await fetch(origin+"/api/v2/vagrant/"+name)).json();
  assert.deepEqual(metadata.versions[0].providers.map(p=>p.architecture).sort(),["amd64","arm64"]);
  await assert.rejects(upload("arm64",true,2048),{status:409});
});

test("Bento validates local evidence and holds known provider conflicts",async t=>{
  const {prepare,eligible}=await import("../../scripts/sync-bento.mts");
  const {archive}=await stockFixture(t);
  const dir=mkdtempSync(join(tmpdir(),"cinc-evidence-"));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file="sample.box";
  const bytes=archive("arm64",1024);
  writeFileSync(join(dir,file),bytes);
  const item={name:"bento/sample",version:"1.0.0",provider:"virtualbox",architecture:"arm64",file,source_url:"https://example.org/test"};
  assert.deepEqual(eligible([{file:"fedora-43-202511.16.0-qemu-arm64.box"},item]),[item]);
  assert.equal((await prepare(item,dir,digest(bytes))).verified.sha256,digest(bytes));
  await assert.rejects(prepare(item,dir,"0".repeat(64)),/Checksum mismatch/);
  await assert.rejects(prepare({...item,provider:"qemu"},dir),/provider/);
});
