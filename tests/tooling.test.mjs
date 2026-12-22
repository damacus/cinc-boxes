import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {buildEvidence,catalogueFeed,supportFor} from "../server/tooling.mts";
import {freshness} from "../scripts/freshness.mts";

const arm={provider:"parallels",architecture:"arm64",sha256:"a".repeat(64),bytes:123};
const amd={...arm,provider:"virtualbox",architecture:"amd64"};
const box={name:"bento/ubuntu-22.04",versions:[
  {version:"1.1.0",releasedAt:"2026-07-01T12:00:00Z",artifacts:[arm]},
  {version:"1.0.0",releasedAt:"2026-06-01T12:00:00Z",artifacts:[amd,arm]},
]};
const feed = params=>catalogueFeed(box,new URLSearchParams(params));

test("public evidence accepts declared links and digests without copying private fields or publisher verification flags",()=>{
  const evidence=buildEvidence({verified:true,secret:"private",bundleSha256:"a".repeat(64),publicBuild:{
    source:"https://example.org/project",commit:"https://user:pass@example.org/commit",
    run:"https://example.org/job?token=private",attestation:"javascript:alert(0)",
  }});
  assert.deepEqual(JSON.parse(JSON.stringify(evidence)),{source:"https://example.org/project",bundleSha256:"a".repeat(64)});
  assert.equal(buildEvidence({sourceUrl:"https://private.invalid",verified:true}),undefined);
});

test("versioned dependency feed filters exact variants, preserving release order",()=>{
  const data=feed("provider=virtualbox&architecture=amd64");
  assert.deepEqual(data.releases.map(r=>r.version),["1.0.0"]);
  assert.equal(data.releases[0].variants[0].sha256,amd.sha256);
  assert.deepEqual(feed("provider=parallels&architecture=amd64").releases,[]);
  assert.throws(()=>feed("provider=a&provider=b"),{status:400});
  assert.throws(()=>feed("arch=amd64"),{status:400});
});

test("freshness uses release age, compares previously present variants and respects deadline precision",()=>{
  const data=feed();
  const current=freshness(data,Date.parse("2026-12-22T00:00:00Z"));
  assert.equal(current.stale,true);
  assert.equal(current.supportStatus,"approaching");
  assert.deepEqual(current.missing,["virtualbox/amd64"]);
  assert.equal(freshness(data,Date.parse("2027-05-31")).supportStatus,"approaching");
  assert.equal(freshness(data,Date.parse("2027-06-01")).supportStatus,"ended");
  assert.equal(freshness({...data,support:null}).supportStatus,"unknown");
  assert.equal(freshness({...data,support:supportFor("bento/opensuse-leap-16.0")},Date.parse("2028-01-01")).supportStatus,"review");
  assert.equal(supportFor("local/ubuntu-22.04"),null);
  assert.equal(supportFor("bento/rockylinux-9.6"),null);
  assert.throws(()=>freshness({...data,releases:[]}),/No current/);
  assert.throws(()=>freshness({...data,schemaVersion:2}));
});

test("Renovate example extracts the fixture pin and locates both versions for its provider",async()=>{
  const config=JSON.parse(await readFile("examples/renovate/renovate.json","utf8"));
  const source=await readFile("examples/renovate/Vagrantfile","utf8");
  const match=new RegExp(config.customManagers[0].matchStrings[0]).exec(source);
  const withUrl=source.replace("config.vm.box_version",'config.vm.box_url = "https://example.org/metadata"\n  config.vm.box_version');
  assert.equal(new RegExp(config.customManagers[0].matchStrings[0]).exec(withUrl).groups.currentValue,"1.0.0");
  assert.equal(match.groups.depName,"local/ubuntu-24.04");
  assert.equal(match.groups.currentValue,"1.0.0");
  const url=new URL(config.customDatasources.cinc.defaultRegistryUrlTemplate.replace("{{packageName}}",match.groups.depName));
  assert.equal(url.pathname,"/api/v1/catalogue/local/ubuntu-24.04");
  assert.deepEqual(feed(url.searchParams).releases.map(r=>r.version),["1.1.0","1.0.0"]);
});
