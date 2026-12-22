import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import { createHash, randomInt, randomUUID } from "node:crypto";
import { createRegistry } from "../../server/index.mts";
import { openDatabase } from "../../server/database.mts";
import { provisionMaintainers } from "../../server/publishing.mts";

test("provider-bound accounts, grants, audit, token scope, one-time exchange and revocation", async t => {
  const db = await openDatabase(process.env.BOX_TEST_DATABASE_URL);
  const id = randomInt(1000000000);
  const namespace = "identity-" + randomUUID();
  const admin = "github:" + id;
  const userId = "gitlab:" + id;
  const legacy = randomUUID();
  const seed = JSON.stringify({ [namespace]: createHash("sha256").update(legacy).digest("hex") });
  const origin = "https://registry.example";
  const registry = createRegistry({
    DATABASE_URL: process.env.BOX_TEST_DATABASE_URL, BOX_PUBLIC_ORIGIN: origin,
    BOX_S3_BUCKET: "test", BOX_S3_ENDPOINT: "http://localhost:1", AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test",
    BOX_ADMIN_IDS: admin, BOX_NAMESPACE_MAINTAINERS: seed,
    BOX_GITHUB_CLIENT_ID: "gh", BOX_GITHUB_CLIENT_SECRET: "secret",
    BOX_GITLAB_CLIENT_ID: "gl", BOX_GITLAB_CLIENT_SECRET: "secret",
  });
  registry.server.listen(0, "127.0.0.1");
  await once(registry.server, "listening");
  const local = "http://127.0.0.1:" + registry.server.address().port;
  t.after(async () => {
    await registry.close();
    await db.query("DELETE FROM namespaces WHERE name=$1", [namespace]);
    await db.close();
  });
  const http = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async url => {
    if (url.endsWith("token")) return Response.json({ access_token: "fake" });
    assert.ok(["https://api.github.com/user", "https://gitlab.com/api/v4/user"].includes(url));
    return Response.json({ id, login: "sam", username: "sam" });
  });
  function call(path, cookie, data, from = origin) {
    return http(local + path, { redirect: "manual", headers: { cookie, origin: from, "Content-Type": "application/json" },
      ...(data && { method: "POST", body: JSON.stringify(data) }) });
  }
  async function login(provider) {
    const path = "/auth/" + provider;
    const begin = await call(path, "");
    const state = new URL(begin.headers.get("location")).searchParams.get("state");
    const callback = path + "/callback?code=test&state=" + state;
    assert.equal((await call(callback, "")).status, 400);
    const finish = await call(callback, begin.headers.get("set-cookie").split(";")[0]);
    assert.equal(finish.status, 303);
    const session = finish.headers.getSetCookie().find(value => value.startsWith("cinc_session="));
    assert.match(session, /HttpOnly; SameSite=Lax; Max-Age=43200; Secure/);
    return session.split(";")[0];
  }
  const owner = await login("github");
  const publisher = await login("gitlab");
  const account = async () => (await call("/api/account", publisher)).json();
  assert.deepEqual((await account()).user, { id: userId, login: "sam", admin: false });
  const grant = { userId, namespace, grant: true };
  const grants = "/api/admin/grants";
  assert.equal((await call(grants, publisher, grant)).status, 403);
  assert.equal((await call(grants, owner, grant, "https://elsewhere.example")).status, 403);
  assert.equal((await call(grants, owner, grant)).status, 200);
  assert.deepEqual((await account()).namespaces, [namespace]);
  const boxName = namespace + "/fixture";
  await db.query("INSERT INTO boxes(name,namespace,description) VALUES ($1,$2,'fixture')", [boxName, namespace]);
  await db.query("INSERT INTO releases(box_name,version) VALUES ($1,'1.0.0')", [boxName]);
  await db.query(`INSERT INTO upload_sessions(id,box_name,version,provider,architecture,staging_key,bytes,stock_upload)
    VALUES ($1,$3,'1.0.0','virtualbox','amd64',$1::uuid::text,42,true),
           ($2,$3,'1.0.0','virtualbox','arm64',$2::uuid::text,42,false)`, [randomUUID(), randomUUID(), boxName]);
  const { uploads } = await account();
  assert.equal(uploads.find(upload => upload.stockUpload).resumable, false);
  assert.equal(uploads.find(upload => !upload.stockUpload).resumable, true);
  assert.equal((await call("/api/publish/boxes", publisher)).status, 200);
  assert.equal((await call("/api/publish/boxes", publisher, {}, "https://other.example")).status, 403);
  const boxes = token => http(local + "/api/publish/boxes", { headers: { Authorization: "Bearer " + token } });
  const issue = async scope => (await (await call("/api/account/tokens", publisher, { scope, name: scope })).json()).token;
  const token = await issue("publish");
  assert.equal((await boxes(token)).status, 200);
  assert.equal((await boxes(await issue("download"))).status, 403);
  const newCode = async () => (await (await call("/api/account/code", publisher, {})).json()).code;
  const exchange = password => call("/api/v1/authenticate", "", { user: { login: userId, password } });
  const expired = await newCode();
  await db.query("UPDATE cli_codes SET expires_at=now() WHERE user_id=$1", [userId]);
  assert.equal((await exchange(expired)).status, 401);
  const code = await newCode();
  const replies = await Promise.all([exchange(code), exchange(code)]);
  assert.deepEqual(replies.map(reply => reply.status).sort(), [200, 401]);
  const cli = (await replies.find(reply => reply.ok).json()).token;
  assert.equal((await boxes(cli)).status, 200);
  const access = await (await call("/api/admin/access", owner)).json();
  const publishing = access.tokens.find(item => item.userId === userId && item.name === "publish");
  assert.equal((await call("/api/account/tokens/revoke", owner, { id: publishing.id })).status, 404);
  assert.equal((await call("/api/admin/tokens/revoke", owner, { id: publishing.id })).status, 200);
  assert.equal((await boxes(token)).status, 403);
  assert.equal((await call(grants, owner, { ...grant, grant: false })).status, 200);
  assert.equal((await boxes(cli)).status, 403);
  assert.equal((await call("/api/publish/boxes", publisher)).status, 403);
  const old = access.legacyGrants.find(item => item.namespace === namespace);
  assert.equal((await call("/api/admin/legacy/revoke", owner, { id: old.id })).status, 200);
  await provisionMaintainers(db, seed);
  assert.equal((await boxes(legacy)).status, 403);
  const { events } = await (await call("/api/admin/audit", owner)).json();
  assert.ok(events.some(event => event.actor === admin && event.action === "publisher.revoke"));
  for (const value of [token, cli, code, legacy]) assert.ok(!JSON.stringify([events, access]).includes(value));
  await db.query(`INSERT INTO identity_events (actor, action, target, reason, created_at)
    SELECT $1, 'fixture', $2, i::text, '2024-02-29T23:59:59.999Z' FROM generate_series(1,102) i`,
    [admin, namespace]);
  const history = "/api/admin/audit?from=2024-02-29&to=2024-02-29&action=FiX&actor=" +
    admin.toUpperCase() + "&target=" + namespace.toUpperCase();
  assert.equal((await call(history, publisher)).status, 403);
  const older = await (await call(history + "&page=3&limit=50", owner)).json();
  assert.equal(older.total, 102);
  assert.deepEqual(older.events.map(event => event.reason), ["2", "1"]);
  const empty = await (await call(history + "&page=3", owner)).json();
  assert.deepEqual(empty, { events: [], total: 102, page: 3, limit: 100 });
  assert.equal((await (await call(history.replace("FiX", "%25"), owner)).json()).total, 0);
  for (const invalid of ["from=2023-02-29", "from=2026-01-01&to=2025-01-01", "limit=101", "page=0"]) {
    assert.equal((await call("/api/admin/audit?" + invalid, owner)).status, 400);
  }
  assert.equal((await call("/api/account/logout", publisher, {})).status, 200);
  assert.equal((await account()).user, null);
  await db.query("UPDATE web_sessions SET expires_at=now() WHERE user_id=$1", [admin]);
  assert.equal((await call("/api/admin/audit", owner)).status, 401);
});
