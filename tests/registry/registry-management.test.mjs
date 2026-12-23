import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID, createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { openDatabase } from "../../server/database.mts";
import { createRegistry } from "../../server/index.mts";

test("administrators control expiring CI grants, notices and reversible box lifecycle", async t => {
  const db = await openDatabase(process.env.BOX_TEST_DATABASE_URL);
  const namespace = "registry-" + randomUUID();
  const admin = "registry-admin-" + randomUUID();
  const session = "session_" + randomBytes(32).toString("base64url");
  const digest = value => createHash("sha256").update(value).digest("hex");
  const origin = "https://registry.example";
  const registry = createRegistry({
    BOX_PUBLIC_ORIGIN: origin, DATABASE_URL: process.env.BOX_TEST_DATABASE_URL, BOX_ADMIN_IDS: admin,
    BOX_S3_BUCKET: "test", BOX_S3_ENDPOINT: "http://localhost:1", AWS_ACCESS_KEY_ID: "test", AWS_SECRET_ACCESS_KEY: "test",
  });
  registry.server.listen(0, "127.0.0.1");
  await once(registry.server, "listening");
  const local = "http://127.0.0.1:" + registry.server.address().port;
  t.after(async () => {
    await registry.close();
    await db.query("DELETE FROM namespaces WHERE name=$1", [namespace]);
    await db.query("DELETE FROM web_sessions WHERE user_id=$1", [admin]);
    await db.query("DELETE FROM accounts WHERE id=$1", [admin]);
    await db.close();
  });
  await db.query("INSERT INTO namespaces(name) VALUES($1)", [namespace]);
  await db.query("INSERT INTO accounts(id,login) VALUES($1,$1)", [admin]);
  await db.query("INSERT INTO web_sessions(token_sha256,user_id,expires_at) VALUES($1,$2,now()+interval '5 minutes')",
    [digest(session),admin]);
  const call = (path, body) => fetch(local + "/api/admin/" + path, {
    headers: { origin, "content-type":"application/json", cookie:"cinc_session=" + session },
    method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
  });
  const status = async () => (await fetch(local + "/api/status")).json();
  assert.equal((await fetch(local + "/api/admin/services")).status,401);
  assert.equal((await call("services",{namespace,name:"ci",days:91})).status,400);
  const issue = async () => {
    const {token} = await (await call("services",{namespace,name:"ci",days:7})).json();
    assert.ok(token);
    const list = await (await call("services")).json();
    assert(!JSON.stringify(list).includes(token));
    const {id} = list.accounts.find(row => row.namespace === namespace && !row.revokedAt);
    return {id, token};
  };
  const publish = (token,name) => fetch(local + "/api/publish/boxes", {
    method:"POST", headers:{ authorization:"Bearer " + token, "content-type":"application/json" },
    body:JSON.stringify({name,description:"Test box"}),
  });
  const name = namespace + "/old", replacement = namespace + "/new";
  const first = await issue();
  assert.equal((await publish(first.token, "other/box")).status,403);
  const sendReport=(token,body)=>fetch(local+"/api/publish/bento-report",{
    method:"POST",headers:{authorization:"Bearer "+token,"content-type":"application/json"},body:JSON.stringify(body),
  });
  const report={name:"bento/"+namespace,failed:false,variants:[{version:"1.0.0",provider:"qemu",architecture:"arm64",held:true}]};
  assert.equal((await sendReport(first.token,report)).status,403);
  const bento=randomUUID();
  await db.query("INSERT INTO namespaces(name) VALUES ('bento') ON CONFLICT DO NOTHING");
  await db.query("INSERT INTO namespace_maintainers(namespace,token_sha256,verified_at) VALUES ('bento',$1,now())",[digest(bento)]);
  try {
    assert.equal((await sendReport(bento,{...report,name:"other/demo"})).status,400);
    const accepted=await sendReport(bento,report);
    assert.equal(accepted.status,200);
    assert.deepEqual(await accepted.json(),{recorded:true});
    const sync=(await (await call("operations")).json()).sync.find(row=>row.name===report.name);
    assert.equal(sync.changes[0].change,"held");
  } finally {
    await db.query("DELETE FROM namespace_maintainers WHERE token_sha256=$1",[digest(bento)]);
    await db.query("DELETE FROM bento_reports WHERE name=$1",[report.name]);
  }
  const used=async()=> (await db.query("SELECT last_used_at FROM service_accounts WHERE id=$1",[first.id])).rows[0].last_used_at;
  assert.equal(await used(),null);
  assert.equal((await fetch(local+"/api/v2/authenticate",{headers:{authorization:"Bearer "+first.token}})).status,200);
  assert.ok(await used());
  await db.query("UPDATE service_accounts SET last_used_at=NULL WHERE id=$1",[first.id]);
  assert((await publish(first.token, name)).ok);
  const inventory=await (await call("operations")).json();
  const service=inventory.credentials.find(item=>item.namespace===namespace);
  assert.equal(service.owner,admin);
  assert.ok(service.lastUsed && service.expires);
  assert.ok(!JSON.stringify(inventory).includes(first.token));
  assert.equal((await call("services/revoke",{id:first.id})).status,200);
  assert.equal((await publish(first.token, replacement)).status,403);
  const second = await issue();
  assert((await publish(second.token, replacement)).ok);
  await db.query("UPDATE service_accounts SET expires_at=now() WHERE id=$1",[second.id]);
  assert.equal((await publish(second.token, namespace + "/denied")).status,403);
  assert.equal((await call("maintenance",{message:"Maintenance tomorrow"})).status,200);
  assert.equal((await status()).message,"Maintenance tomorrow");
  assert.equal((await call("maintenance",{message:""})).status,200);
  assert.equal((await status()).message,"");
  const sha = digest(randomUUID());
  await db.query("INSERT INTO artifacts(sha256,bytes) VALUES($1,12)",[sha]);
  for (const box of [name,replacement]) {
    await db.query("INSERT INTO releases(box_name,version,status,released_at) VALUES($1,'1.0.0','published',now())",[box]);
    await db.query("INSERT INTO variants(box_name,version,provider,architecture,sha256) VALUES($1,'1.0.0','parallels','arm64',$2)",[box,sha]);
  }
  const lifecycle = (value, target = "") => call("lifecycle",{name,lifecycle:value,replacement:target});
  assert.equal((await lifecycle("deprecated",name)).status,400);
  assert.equal((await lifecycle("deprecated",replacement)).status,200);
  for (const revoked of [false, true, false]) {
    await db.query("UPDATE releases SET revoked_at=CASE WHEN $2 THEN now() END WHERE box_name=$1",[replacement,revoked]);
    const expected = revoked ? null : replacement;
    assert.equal((await db.getBox(name)).replacement,expected);
    assert.equal((await db.catalogue({query:name})).boxes[0].replacement,expected);
    assert.equal((await status()).notices.find(row => row.name === name).replacement,expected);
  }
  assert.equal((await fetch(local+"/api/admin/lifecycle")).status,401);
  await db.query("UPDATE releases SET revoked_at=now() WHERE box_name IN ($1,$2)",[name,replacement]);
  const editor = await (await call("lifecycle")).json();
  assert.equal(editor.notices.find(row=>row.name===name).replacement,replacement);
  assert.equal((await lifecycle("active")).status,200);
  assert.equal((await lifecycle("retired",replacement)).status,400);
  assert.equal((await lifecycle("retired")).status,200);
  await db.query("UPDATE releases SET revoked_at=NULL WHERE box_name IN ($1,$2)",[name,replacement]);
  assert.equal((await lifecycle("deprecated",replacement)).status,200);
  await db.query("UPDATE releases SET revoked_at=now() WHERE box_name=$1",[replacement]);
  assert.equal((await lifecycle("retired",replacement)).status,200);
  await db.query("UPDATE releases SET revoked_at=NULL WHERE box_name=$1",[replacement]);
  assert.equal((await status()).notices.find(row=>row.name===name).replacement,replacement);
  assert.equal(await db.getBox(name), undefined);
  assert.equal((await status()).notices.find(row => row.name === name).lifecycle,"retired");
  assert.equal((await lifecycle("active")).status,200);
  assert.equal((await db.getBox(name)).name,name);
  const actions = (await db.query("SELECT action FROM identity_events WHERE actor=$1",[admin])).rows.map(row => row.action);
  for (const action of ["service.issue","service.revoke","maintenance.update","box.deprecated","box.retired","box.active"]) {
    assert(actions.includes(action));
  }
});
