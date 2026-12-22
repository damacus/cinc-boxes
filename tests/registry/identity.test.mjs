import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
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
  const env = {
    DATABASE_URL: process.env.BOX_TEST_DATABASE_URL, BOX_PUBLIC_ORIGIN: origin,
    BOX_S3_BUCKET: "test", BOX_S3_ENDPOINT: "http://localhost:1", AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test",
    BOX_ADMIN_IDS: admin, BOX_NAMESPACE_MAINTAINERS: seed,
    BOX_GITHUB_CLIENT_ID: "gh", BOX_GITHUB_CLIENT_SECRET: "secret",
    BOX_GITLAB_CLIENT_ID: "gl", BOX_GITLAB_CLIENT_SECRET: "secret",
  };
  const registry = createRegistry(env);
  registry.server.listen(0, "127.0.0.1");
  await once(registry.server, "listening");
  const local = "http://127.0.0.1:" + registry.server.address().port;
  t.after(async () => {
    await registry.close();
    await db.query("DELETE FROM namespaces WHERE name=$1", [namespace]);
    await db.close();
  });
  const http = globalThis.fetch;
  let profileId = id;
  t.mock.method(globalThis, "fetch", async url => {
    if (url.endsWith("token")) return Response.json({ access_token: "fake" });
    assert.ok(["https://api.github.com/user", "https://gitlab.com/api/v4/user"].includes(url));
    return Response.json({ id: profileId, login: "sam", username: "sam" });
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
  async function link(session, provider) {
    const begin = await call("/api/account/link", session, { provider });
    assert.equal(begin.status, 200);
    const destination = new URL((await begin.json()).url);
    assert.equal(destination.searchParams.get("code_challenge_method"), "S256");
    const state = destination.searchParams.get("state");
    const cookie = begin.headers.get("set-cookie").split(";")[0];
    return (browser = session, code = "test") => call("/auth/" + provider + "/callback?state=" + state + "&code=" + code,
      browser + "; " + cookie);
  }
  const unlink = (session, provider) => call("/api/account/unlink", session, { provider });
  const view = async session => (await call("/api/account", session)).json();
  await t.test("link requires two proofs and cannot merge an existing account or detach an admin anchor", async () => {
    assert.equal((await call("/api/account/link", owner, { provider: "gitlab" }, "https://elsewhere.example")).status, 403);
    assert.equal((await unlink(owner, "github")).status, 409);
    const cancelled = await link(owner, "gitlab");
    assert.equal((await cancelled(owner, "")).headers.get("location"), "/account?view=connections&error=cancelled");
    const taken = await link(owner, "gitlab");
    assert.equal((await taken()).headers.get("location"), "/account?view=connections&error=conflict");
    assert.equal((await view(publisher)).user.id, userId);
    assert.equal((await view(owner)).identities.length, 1);
    profileId = id + 1;
    const finish = await link(owner, "gitlab");
    assert.equal((await finish(publisher)).status, 400);
    assert.equal((await finish()).headers.get("location"), "/account?view=connections&linked=gitlab");
    assert.equal((await finish()).status, 400);
    const viaLinked = await login("gitlab");
    const linkedAccount = await view(viaLinked);
    assert.equal(linkedAccount.user.id, admin);
    assert.equal(linkedAccount.user.admin, true);
    assert.equal(linkedAccount.identities.length, 2);
    assert.ok(linkedAccount.identities.every(identity => !identity.canUnlink));
    assert.equal((await unlink(viaLinked, "github")).status, 409);
    env.BOX_GITHUB_CLIENT_ID = "";
    assert.equal((await unlink(owner, "gitlab")).status, 409);
    env.BOX_GITHUB_CLIENT_ID = "gh";
    assert.equal((await unlink(owner, "gitlab")).status, 200);
    assert.equal((await view(viaLinked)).user, null);
    assert.ok((await view(owner)).recentProof);
    profileId = id;
  });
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
  await t.test("both providers use the same grants and CLI tokens, unlink revokes only affected sessions", async () => {
    profileId = id + 2;
    const finish = await link(publisher, "github");
    assert.equal((await finish()).headers.get("location"), "/account?view=connections&linked=github");
    const alternate = await login("github");
    const linkedAccount = await view(alternate);
    assert.equal(linkedAccount.user.id, userId);
    assert.ok(!linkedAccount.user.admin);
    assert.deepEqual(linkedAccount.namespaces, [namespace]);
    assert.deepEqual(linkedAccount.tokens, (await account()).tokens);
    assert.equal((await call("/api/publish/boxes", alternate)).status, 200);
    assert.equal((await unlink(publisher, "github")).status, 200);
    assert.equal((await view(alternate)).user, null);
    assert.equal((await boxes(token)).status, 200);
    profileId = id;
  });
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
  assert.ok(events.some(event => event.actor === userId && event.action === "identity.link"));
  assert.ok(events.some(event => event.actor === userId && event.action === "identity.unlink"));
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
  await t.test("concurrent disconnections leave one working sign-in", async () => {
    profileId = id + 4;
    const github = await login("github");
    const finish = await link(github, "gitlab");
    assert.equal((await finish()).status, 303);
    const gitlab = await login("gitlab");
    const attempts = await Promise.all([unlink(github, "gitlab"), unlink(gitlab, "github")]);
    assert.deepEqual(attempts.map(response => response.status).sort(), [200, 403]);
    const views = await Promise.all([view(github), view(gitlab)]);
    assert.deepEqual(views.map(item => item.identities.length).sort(), [0, 1]);
    profileId = id;
  });
  await t.test("re-registering a detached original ID cannot recover the original account", async () => {
    const initial = await login("gitlab");
    profileId = id + 3;
    const complete = await link(initial, "github");
    assert.equal((await complete()).status, 303);
    const alternate = await login("github");
    assert.equal((await unlink(alternate, "gitlab")).status, 200);
    assert.equal((await view(initial)).user, null);
    profileId = id;
    const detached = await view(await login("gitlab"));
    assert.notEqual(detached.user.id, userId);
    assert.deepEqual(detached.tokens, []);
    assert.equal((await view(alternate)).user.id, userId);
    assert.ok((await view(alternate)).tokens.length > 0);
    const { users } = await (await call("/api/admin/access", owner)).json();
    assert.deepEqual(users.find(user => user.id === userId).identities,
      [{ id: "github:" + (id + 3), login: "sam" }]);
    assert.deepEqual(users.find(user => user.id === detached.user.id).identities,
      [{ id: userId, login: "sam" }]);
  });
  const stale = await link(owner, "gitlab");
  await db.query("UPDATE web_sessions SET authenticated_at=now()-interval '11 minutes' WHERE user_id=$1", [admin]);
  assert.equal((await view(owner)).recentProof, false);
  assert.equal((await stale()).headers.get("location"), "/account?view=connections&error=expired");
  assert.equal((await call("/api/account/link", owner, { provider: "gitlab" })).status, 403);
  assert.equal((await unlink(owner, "github")).status, 403);
  await db.query("UPDATE web_sessions SET expires_at=now() WHERE user_id=$1", [admin]);
  assert.equal((await call("/api/admin/audit", owner)).status, 401);
});

test("schema upgrade preserves existing provider IDs, roles and sessions without claiming recent proof", async t => {
  const db = await openDatabase(process.env.BOX_TEST_DATABASE_URL);
  t.after(() => db.close());
  const sql = await readFile(new URL("../../server/identity.sql", import.meta.url), "utf8");
  await db.transaction(async client => {
    await client.query(`CREATE SCHEMA migration_fixture;
      SET LOCAL search_path=migration_fixture;
      CREATE TABLE namespaces (name text PRIMARY KEY);
      CREATE TABLE namespace_maintainers(namespace text, token_sha256 text, verified_at timestamptz);
      CREATE TABLE accounts(id text PRIMARY KEY, login text);
      CREATE TABLE web_sessions(token_sha256 text PRIMARY KEY,user_id text,expires_at timestamptz);
      INSERT INTO accounts VALUES ('github:11','same'),('gitlab:11','same');
      INSERT INTO web_sessions VALUES ('seed','github:11',now()+interval '1 hour')`);
    await client.query(sql);
    await client.query(sql);
    assert.deepEqual((await client.query("SELECT id,user_id FROM account_identities ORDER BY id")).rows,
      [{ id:"github:11", user_id:"github:11" }, { id:"gitlab:11", user_id:"gitlab:11" }]);
    assert.deepEqual((await client.query("SELECT identity_id,authenticated_at FROM web_sessions")).rows,
      [{ identity_id:"github:11", authenticated_at:null }]);
    await client.query("DROP SCHEMA migration_fixture CASCADE");
  });
});
