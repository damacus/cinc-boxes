import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID,createHash} from "node:crypto";
import {once} from "node:events";
import {openDatabase} from "../../server/database.mts";
import {createRegistry} from "../../server/index.mts";
import {createMetrics} from "../../server/performance.mts";
import {createObjectStore} from "../../server/object-store.mts";
import {artifactKey} from "../../server/publishing.mts";

test("namespace permissions, scheduling, history, subscriptions and public discovery",async t=>{
  const ns=randomUUID(), name=ns+"/demo", token=randomUUID();
  const hash=value=>createHash("sha256").update(value).digest("hex");
  const env={...process.env,DATABASE_URL:process.env.BOX_TEST_DATABASE_URL,BOX_S3_PREFIX:"work-"+ns,
    BOX_NAMESPACE_MAINTAINERS:JSON.stringify({[ns]:hash(token)})};
  const db=await openDatabase(env.DATABASE_URL);
  const store=createObjectStore(env);
  const a=createRegistry(env), b=createRegistry(env);
  t.after(async()=>{
    await Promise.all([a.close(),b.close()]);
    await db.query("DELETE FROM namespaces WHERE name=$1",[ns]);
    await db.query("DELETE FROM variant_downloads WHERE box_name=$1",[name]);
    await db.query("DELETE FROM daily_downloads WHERE box_name=$1",[name]);
    await db.query("DELETE FROM artifacts WHERE sha256=$1",[hash(ns)]);
    await db.close();
    store.close();
  });
  for(const {server} of [a,b]){
    server.listen(0,"127.0.0.1");
    await once(server,"listening");
  }
  const origin="http://127.0.0.1:"+a.server.address().port;
  async function api(path,body,status=200){
    const response=await fetch(origin+"/api/publish/"+path,{headers:{authorization:"Bearer "+token,"content-type":"application/json"},
      method:body?"POST":"GET",body:JSON.stringify(body)});
    const result=await response.json();
    assert.equal(response.status,status,JSON.stringify(result));
    return result;
  }
  const workspace="namespace?namespace="+ns, target="?box="+name+"&version=1.0.0";
  await api("boxes",{name,description:"old"},201);
  await fetch("http://127.0.0.1:"+b.server.address().port+"/api/catalogue");
  await api("versions?box="+name,{version:"1.0.0",notes:"A & <B>"},201);
  await api("namespace?namespace=unrelated",undefined,403);
  await api(workspace,{events:["invalid"]},400);
  assert.deepEqual((await api(workspace,{events:["release.published"]})).subscribed,["release.published"]);
  await api("description"+target,{previous:"old",description:"new"});
  await api("description"+target,{previous:"old",description:"lost"},409);
  const future={at:new Date(Date.now()+3600000).toISOString()};
  for (const at of ["2099-02-29T12:00:00Z", "2099-01-01T12:00:00", "2099-01-01", "2099-01-01T12:00:00+24:00"]) {
    await api("schedule"+target,{at},400);
  }
  await api("schedule"+target,future,409);
  await db.query("INSERT INTO artifacts(sha256,bytes) VALUES ($1,$2)",[hash(ns),ns.length]);
  await db.query("INSERT INTO variants(box_name,version,provider,architecture,sha256) VALUES ($1,'1.0.0','parallels','arm64',$2)",[name,hash(ns)]);
  await store.writeJson(artifactKey(hash(ns)),ns);
  await db.query("UPDATE artifacts SET bytes=$1 WHERE sha256=$2",[(await store.stat(artifactKey(hash(ns)))).bytes,hash(ns)]);
  await api("schedule"+target,{at:"2099-01-01T12:00:00+02:00"});
  assert.equal((await api(workspace)).releases[0].scheduledAt,"2099-01-01T10:00:00.000Z");
  await api("schedule"+target,{at:null});
  assert.equal((await api(workspace)).releases[0].scheduledAt,null);
  await api("schedule"+target,future);
  await db.query("UPDATE releases SET scheduled_at=now(),scheduled_by='revoked' WHERE box_name=$1",[name]);
  await a.maintenance();
  assert.match((await api(workspace)).releases[0].failure,/verified maintainer/);
  await api("schedule"+target,future);
  await db.query("UPDATE releases SET scheduled_at=now() WHERE box_name=$1",[name]);
  await Promise.all([a.maintenance(),b.maintenance()]);
  assert.equal((await api(workspace)).releases.length,0);
  const endpoint=origin+"/api/v1/catalogue/"+name;
  await db.query("UPDATE variants SET source_url='https://private.example',attestation=$2 WHERE box_name=$1",
    [name,{publicBuild:{run:"https://example.org/build"},secret:"private"}]);
  await db.query("INSERT INTO artifact_checks(sha256,checked_at,ok) VALUES ($1,now(),true)",[hash(ns)]);
  const catalogue=await (await fetch(endpoint+"?provider=parallels&architecture=arm64")).json();
  assert.doesNotMatch(JSON.stringify(catalogue),/private/);
  assert.deepEqual(catalogue.releases.map(r=>r.version),["1.0.0"]);
  const variant=catalogue.releases[0].variants[0];
  assert.equal(variant.integrity.ok,true);
  assert.equal(variant.declared.run,"https://example.org/build");
  assert.deepEqual((await (await fetch(endpoint+"?provider=other")).json()).releases,[]);
  assert.equal((await fetch(endpoint+"?provider=a&provider=b")).status,400);
  const feed=async format=>(await fetch(origin+"/feeds/releases."+format+"?box="+name)).text();
  assert.match(await feed("atom"),/A &amp; &lt;B&gt;/);
  assert.match(await feed("rss"),/<guid>.*version=1.0.0/);
  const metrics=createMetrics({});
  for (const range of [true,false]){
    metrics.start();
    await metrics.finish(db,[name,"1.0.0","parallels","arm64"],10,range);
  }
  const trend=async()=> (await (await fetch(origin+"/api/trending")).json()).boxes.find(row=>row.name===name);
  assert.deepEqual(await trend(),{name,downloads:1,recent:1});
  assert.equal((await api(workspace)).variants[0].transferred,20);
  await db.query("UPDATE daily_downloads SET day=(now() AT TIME ZONE 'UTC')::date-7 WHERE box_name=$1",[name]);
  assert.equal(await trend(),undefined);
  await db.query("UPDATE daily_downloads SET day=(now() AT TIME ZONE 'UTC')::date WHERE box_name=$1",[name]);
  assert.equal((await trend()).recent,1);
  await db.query("UPDATE releases SET revoked_at=now() WHERE box_name=$1",[name]);
  assert.equal(await trend(),undefined);
  assert.equal((await fetch(endpoint)).status,404);
  assert.doesNotMatch(await feed("rss"),/<item>/);
  assert.deepEqual((await db.query("SELECT event FROM registry_outbox WHERE name=$1",[name])).rows,[{event:"release.published"}]);
  assert.equal((await api("boxes"))[0].lifecycle,"active");
  await db.query("UPDATE boxes SET lifecycle='retired' WHERE name=$1",[name]);
  assert.equal((await api("boxes"))[0].lifecycle,"retired");
});
