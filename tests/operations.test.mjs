import test from "node:test";
import assert from "node:assert/strict";
import { createHash,createHmac } from "node:crypto";
import { Readable } from "node:stream";
import { dispatch,checkArtifacts } from "../server/operations.mts";
import { latest } from "../scripts/sync-bento.mts";

test("Bento selects only the numeric latest active version and checks source identity", () => {
  const name = "bento/test";
  const provider = {name:"parallels",architecture:"arm64",url:"https://vagrantcloud.com/bento/boxes/test/versions/202601.10.0/providers/parallels/arm64/vagrant.box"};
  const versions = ["202601.2.0","202208.18","202601.10.0","202612.1.0"].map(version => ({
    version,status:version.startsWith("202612") ? "revoked" : "active",providers:[provider],
  }));
  assert.deepEqual(latest(name,{name,versions}).map(x=>x.file),["test-202601.10.0-parallels-arm64.box"]);
  assert.throws(()=>latest(name,{name:"other",versions}));
  provider.architecture = "amd64";
  assert.throws(()=>latest(name,{name,versions}));
});

test("artifact checks record bad bytes and continue with remaining objects", async () => {
  const digest = createHash("sha256").update("abc").digest("hex");
  const rows = [{sha256:"0".repeat(64),bytes:3},{sha256:digest,bytes:3}];
  const saved = [];
  const db = {query:async (_,values)=>values.length===1 ? {rows} : saved.push(values)};
  const storage = {open:async()=>({body:Readable.from([Buffer.from("abc")])})};
  assert.deepEqual(await checkArtifacts(db,storage,2),{checked:2,failures:1});
  assert.deepEqual(saved.map(x=>x[1]),[false,true]);
});

test("webhooks sign exact bytes, keep unsuccessful deliveries and reject redirects", async () => {
  const secret = "a".repeat(32);
  const url = "https://receiver.example/hook";
  const rows = [{id:"a",event:"release.published",attempts:1},{id:"b",event:"release.revoked",attempts:1}];
  const deleted = [];
  const db = {query:async (sql,params)=>sql.includes("DELETE FROM registry_outbox") ? (params[5] && deleted.push(params[0])) : {rows:rows.splice(0,1)}};
  await assert.rejects(dispatch(db,"http://receiver.example/",secret));
  await assert.rejects(dispatch(db,url,"weak"));
  const messages = [];
  const result = await dispatch(db,url,secret,async (_,opts)=>{
    messages.push(opts);
    return new Response("",{status:messages.length===1?503:200});
  });
  assert.deepEqual(result,{delivered:1,failures:1});
  assert.deepEqual(deleted,["b"]);
  for (const {headers,body,redirect} of messages) {
    assert.equal(redirect,"error");
    const signed = headers["X-Cinc-Timestamp"]+"."+body;
    assert.equal(headers["X-Cinc-Signature"],"sha256="+createHmac("sha256",secret).update(signed).digest("hex"));
  }
});
