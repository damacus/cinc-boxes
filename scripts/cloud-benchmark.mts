import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { availableParallelism, cpus, totalmem } from "node:os";
import { z } from "zod";
import { openDatabase } from "../server/database.mts";
import { createRegistry } from "../server/index.mts";
import { createObjectStore } from "../server/object-store.mts";
import { artifactKey, metadataKey, publishedArtifactKey } from "../server/publishing.mts";
import { compose, createBucket, startServices } from "./disposable.mts";

const MiB=1024**2;
const size=64*MiB;
const name="sample/1";
const sha=(input:Buffer|string)=>createHash("sha256").update(input).digest("hex");

async function seed(env:NodeJS.ProcessEnv) {
  await createBucket(env);
  const store=createObjectStore(env);
  const db=await openDatabase(env.DATABASE_URL);
  const token=randomBytes(32).toString("hex");
  const data=randomBytes(size);
  const digest=sha(data);
  try {
    await db.transaction(async client=>{
      await client.query("INSERT INTO namespaces(name) VALUES ('sample')");
      await client.query("INSERT INTO artifacts(sha256,bytes) VALUES ($1,$2)",[digest,size]);
      await client.query(`INSERT INTO boxes(name,namespace,description)
        SELECT 'sample/'||i,'sample','benchmark' FROM generate_series(1,300) i`);
      await client.query(`INSERT INTO releases(box_name,version,status,released_at)
        SELECT name,'1.0.0','published',now() FROM boxes`);
      await client.query(`INSERT INTO variants(box_name,version,provider,architecture,sha256)
        SELECT name,'1.0.0','qemu','amd64',$1 FROM boxes`,[digest]);
      await client.query("INSERT INTO accounts(id,login) VALUES ('sample','sample')");
      await client.query(`INSERT INTO cli_tokens(id,user_id,name,scope,token_sha256)
        VALUES (gen_random_uuid(),'sample','benchmark','download',$1)`,[sha(token)]);
    });
    const key=artifactKey(digest);
    const id=await store.createMultipart(key);
    const etag=await store.uploadPart(key,id,1,data,size);
    await store.finishMultipart(key,id,[{partNumber:1,etag}]);
    await store.writeJson(publishedArtifactKey(digest),{bytes:size});
    await store.writeJson(metadataKey(name),await db.getBox(name));
    return {digest,token,half:sha(data.subarray(size/2))};
  } finally { store.close(); await db.close(); }
}

export function distribution(samples:number[]) {
  assert(samples.length>0);
  const sorted=[...samples].sort((a,b)=>a-b);
  const percentile=(p:number)=>Number(sorted[Math.ceil(p*sorted.length)-1].toFixed(2));
  return {count:samples.length,p50ms:percentile(.50),p95ms:percentile(.95),p99ms:percentile(.99)};
}

async function exercise(origin:string, fixture:Awaited<ReturnType<typeof seed>>, memory:()=>Promise<number>) {
  const {token,digest,half}=fixture;
  const auth={Authorization:"Bearer "+token};
  const path="/artifacts/"+name+"/1.0.0/qemu/amd64/"+digest+".box";
  async function request(route:string,headers:Record<string,string>,expected=200) {
    const response=await fetch(origin+route,{headers,signal:AbortSignal.timeout(30000),redirect:"error"});
    assert.equal(response.status,expected,route.split("/")[1]+" HTTP "+response.status);
    return response;
  }
  const metadataSchema=z.object({name:z.string(),versions:z.array(z.object({
    providers:z.array(z.object({checksum:z.string(),url:z.string()})).min(1),
  })).min(1)});
  const catalogueSchema=z.object({total:z.literal(300),boxes:z.array(z.unknown()).length(20)});
  async function read(metadata:boolean) {
    const start=performance.now();
    const response=metadata ? await request("/metadata/"+name+".json",auth) : await request("/api/catalogue?q=sample",{});
    const value:unknown=await response.json();
    const ms=performance.now()-start;
    if(metadata) {
      const body=metadataSchema.parse(value);
      assert.equal(body.name,name);
      assert.equal(body.versions[0].providers[0].checksum,digest);
      assert.equal(body.versions[0].providers[0].url,origin+path);
    } else catalogueSchema.parse(value);
    return ms;
  }
  let signalStart!:()=>void;
  const firstByte=new Promise<void>(resolve=>{ signalStart=resolve; });
  async function transfer(range:boolean) {
    const response=await request(path,range ? {...auth,Range:"bytes="+size/2+"-"} : auth,range ? 206 : 200);
    if (range) assert.equal(response.headers.get("content-range"),"bytes "+size/2+"-"+(size-1)+"/"+size);
    const hash=createHash("sha256");
    assert(response.body);
    let bytes=0;
    for await(const chunk of response.body) {
      if(!bytes) signalStart();
      bytes+=chunk.length;
      hash.update(chunk);
    }
    assert.equal(bytes,range ? size/2 : size);
    assert.equal(hash.digest("hex"),range ? half : digest);
  }
  async function phase() {
    const start=performance.now();
    const times=[[] as number[],[] as number[]];
    await Promise.all([0,1,2,3].map(async client=>{
      for(let i=0;i<60;i++) {
        const kind=(client+i)%2;
        times[kind].push(await read(kind===1));
      }
    }));
    return {catalogue:distribution(times[0]),metadata:distribution(times[1]),
      readsPerSecond:Math.round(240000/(performance.now()-start))};
  }
  for(let i=0;i<10;i++) await read(i%2===1);
  const idle=await phase();
  const warmMiB=await memory();
  const start=performance.now();
  const downloads=Promise.all([transfer(false),transfer(true)]).then(()=>performance.now());
  const [finished,mixed]=await Promise.all([downloads,firstByte.then(async()=>{
    const begin=performance.now();
    const stats=await phase();
    return {...stats,begin,end:performance.now()};
  })]);
  const {begin,end,...stats}=mixed;
  const overlap=Math.floor(100*(Math.min(finished,end)-begin)/(end-begin));
  assert(overlap>=95,"Transfers ended before mixed read measurements finished");
  await delay(5000);
  const afterFiveSecondsMiB=await memory();
  return {warmMiB,afterFiveSecondsMiB,idle,mixed:{...stats,overlapPercent:overlap},
    transfer:{capMiBPerSecond:12,fullMiB:64,resumedMiB:32,elapsedMs:Math.round(finished-start)}};
}

// Keep the HTTP client out of the registry's RSS and event loop.
async function serve() {
  const registry=createRegistry(process.env,{automaticMaintenance:false});
  registry.server.listen(0,"127.0.0.1");
  await once(registry.server,"listening");
  const address=registry.server.address();
  assert(address && typeof address!=="string");
  process.on("disconnect",()=>void registry.close());
  process.on("message",(kind:unknown)=>process.send?.(kind==="peak" ? process.resourceUsage().maxRSS*1024 : process.memoryUsage.rss()));
  process.send?.(address.port);
}

async function run() {
  const dirty=!!execFileSync("git",["status","--porcelain"],{encoding:"utf8"}).trim();
  const commit=execFileSync("git",["rev-parse","HEAD"],{encoding:"utf8"}).trim();
  try {
    const {env}=startServices();
    const fixture=await seed(env);
    const server=fork(new URL(import.meta.url),["--serve"],{env:{...env,BOX_EGRESS_BYTES_PER_SECOND:String(12*MiB)}});
    try {
      const message=async()=> {
        const values:unknown[]=await once(server,"message",{signal:AbortSignal.timeout(15000)});
        return z.number().int().positive().parse(values[0]);
      };
      const port=await message();
      async function memory(kind="current") {
        const pending=message();
        server.send(kind);
        return Math.round(await pending/MiB);
      }
      const results=await exercise("http://127.0.0.1:"+port,fixture,memory);
      const peakMiB=await memory("peak");
      const system={node:process.version,arch:process.arch,cpu:cpus()[0]?.model,
        cores:availableParallelism(),memoryMiB:Math.round(totalmem()/MiB)};
      const report={schema:1,commit,dirty,system,peakMiB,...results};
      await mkdir("reports",{recursive:true});
      await writeFile("reports/performance.json",JSON.stringify(report,null,2)+"\n");
      console.log(report);
      if(process.env.GITHUB_STEP_SUMMARY) {
        const lines=["## Registry performance", "", "Commit `"+commit+"` · "+system.cores+" CPUs · "+system.memoryMiB+" MiB RAM",
          "", "| Four clients | Catalogue p95 | Metadata p95 | Reads/s |","|---|---:|---:|---:|"];
        for(const [label,row] of [["Idle",results.idle],["With downloads",results.mixed]] as const)
          lines.push("| "+label+" | "+row.catalogue.p95ms+" ms | "+row.metadata.p95ms+" ms | "+row.readsPerSecond+" |");
        lines.push("", "96 MiB verified at a configured 12 MiB/s cap. Registry RSS (warm / peak / five seconds later) "+results.warmMiB+" / "+peakMiB+" / "+results.afterFiveSecondsMiB+" MiB. Loopback only.","");
        await appendFile(process.env.GITHUB_STEP_SUMMARY,lines.join("\n"));
      }
    } finally {
      if(server.exitCode===null && server.signalCode===null) {
        const exit=once(server,"exit",{signal:AbortSignal.timeout(10000)});
        if(server.connected) server.disconnect();
        try { await exit; } catch(error) { server.kill(); throw error; }
      }
    }
  } finally { compose("down","--volumes"); }
}

if(import.meta.main) {
  if(process.send && process.argv[2]==="--serve") await serve();
  else await run();
}
