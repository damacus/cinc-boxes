import assert from "node:assert/strict";
import test from "node:test";
import {forecast,sampleWarning} from "../src/capacity.ts";
import {dependencies,differences,probe} from "../server/dashboard.mts";
import {auditCsv} from "../server/identity.mts";

test("capacity forecasts respect elapsed days and insufficient growth",()=>{
  const a={day:"2026-01-01",bytes:10}, b={day:"2026-01-05",bytes:30};
  assert.match(forecast([a,b],40,50),/2 days/);
  assert.match(forecast([a,b],45,50),/1 day remaining/);
  assert.equal(sampleWarning([],Date.parse("2026-01-07")),"");
  assert.equal(sampleWarning([a,b],Date.parse("2026-01-06T23:59:59Z")),"");
  assert.match(sampleWarning([a,b],Date.parse("2026-01-07T00:00:00Z")),/paused.*2026-01-05/);
  assert.match(forecast([a],10,50),/two daily/);
  assert.match(forecast([a,{...b,bytes:9}],9,50),/No net/);
  assert.match(forecast([],51,50),/reached/);
});

test("Bento reports detect new, changed, unchanged and held upstream variants",()=>{
  const item={provider:"qemu",architecture:"arm64",version:"1.0.0",held:false};
  assert.equal(differences([],[item])[0].change,"new");
  assert.equal(differences([item],[{...item,checksum:"a".repeat(64)}])[0].change,"changed");
  assert.equal(differences([item],[{...item,held:true}])[0].change,"held");
  assert.deepEqual(differences([item],[item]),[]);
});

test("probes time out and publish only coarse states",async()=>{
  assert.equal(await probe(()=>new Promise(()=>{}),5),"timeout");
  const result=await dependencies({query:async()=>{throw Error("private")}},
    {probe:async()=>true},{BOX_GITHUB_CLIENT_ID:"test",BOX_GITHUB_CLIENT_SECRET:"private"},
    async (_,options)=>{assert.equal(options.headers,undefined);return new Response("",{status:401});});
  assert.deepEqual(result,{database:"unavailable",objects:"available",github:"available",gitlab:"disabled"});
});

test("audit CSV omits reasons and neutralises formula and line prefixes",()=>{
  const csv=auditCsv([{createdAt:"date",actor:"  =1",action:"@cmd",target:'\t+2,"x"\n',reason:"private"}]);
  assert.equal(csv.split("\r\n").length,3);
  assert.doesNotMatch(csv,/private/);
  assert.ok(csv.includes(`"'  =1","'@cmd","' +2,""x"" "`));
});
