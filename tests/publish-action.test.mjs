import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp, readFile, writeFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createHash,randomUUID} from "node:crypto";
import {publish} from "../.github/actions/publish-box/scripts/publish.mjs";

test("the action verifies bytes before connecting, resumes parts and only releases on request", async t=>{
  const spec = await readFile(".github/actions/publish-box/action.yml","utf8");
  assert.match(spec,/node "\$GITHUB_ACTION_PATH\/scripts\/publish.mjs"/);
  assert.match(spec,/default: 'false'/);
  const dir = await mkdtemp(join(tmpdir(),"action-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const env={REGISTRY:"https://boxes.example",TOKEN:"fixture",BOX:"local/example",VERSION:"1.2.3",
    ARCHITECTURE:"arm64",PROVIDER:"parallels",ARCHIVE:join(dir,"test.box"),RELEASE:"false",
    SHA256:createHash("sha256").update("sample").digest("hex"),GITHUB_OUTPUT:join(dir,"outputs")};
  await writeFile(env.ARCHIVE,"sample");
  const id=randomUUID(), calls=[];
  async function send(url,options){
    calls.push(url.pathname);
    assert.equal(options.redirect,"error");
    assert.equal(options.headers.Authorization,"Bearer fixture");
    if (url.pathname.endsWith("uploads")) assert.equal(JSON.parse(options.body).attestation,undefined);
    if (options.method==="PUT") assert.equal(options.body.toString(),"ple");
    if(url.pathname.endsWith("uploads")) return Response.json({state:"open",id,partSize:3,parts:[{partNumber:1,bytes:3}]});
    if(url.pathname.endsWith("/complete")) return Response.json({state:"completed",sha256:env.SHA256});
    return Response.json({state:"published"});
  }
  await assert.rejects(publish({...env,SHA256:"0".repeat(64)},send),/checksum/);
  await assert.rejects(publish({...env,REGISTRY:"http://example.org"},send),/HTTPS/);
  assert.equal(calls.length,0);
  await assert.rejects(publish(env,async()=>Response.json({state:"completed",sha256:"0".repeat(64)})),/confirm/);
  await publish(env,send);
  assert.deepEqual(calls,["/api/publish/uploads","/api/publish/uploads/"+id+"/parts/2","/api/publish/uploads/"+id+"/complete"]);
  assert.equal(await readFile(env.GITHUB_OUTPUT,"utf8"),"sha256="+env.SHA256+"\nversion=1.2.3\n");
  await publish({...env,RELEASE:"true"},send);
  assert.equal(calls.at(-1),"/api/publish/release");
  const build={...env,PUBLIC_BUILD:"true",GITHUB_SERVER_URL:"https://github.com",GITHUB_REPOSITORY:"example/project",
    GITHUB_SHA:"a".repeat(40),GITHUB_RUN_ID:"42",ATTESTATION_URL:"https://example.org/proof"};
  await assert.rejects(publish({...build,ATTESTATION_URL:"https://example.org/?private"},send),/public HTTPS/);
  await publish(build,async(_,options)=>{
    const source="https://github.com/example/project";
    assert.deepEqual(JSON.parse(options.body).attestation.publicBuild,{source,commit:source+"/commit/"+build.GITHUB_SHA,
      run:source+"/actions/runs/42",attestation:build.ATTESTATION_URL});
    return Response.json({state:"completed",sha256:env.SHA256});
  });
  await assert.rejects(publish(env,async()=>new Response("",{status:403})),/HTTP 403/);
});
