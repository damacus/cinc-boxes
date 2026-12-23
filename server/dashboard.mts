import { readFile } from "node:fs/promises";
import { z } from "zod";
import type { DatabaseClient } from "./database.mts";
import pg from "pg";
import { createObjectStore, type ObjectStore } from "./object-store.mts";
import { problem } from "./archives.mts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const holds = z.array(z.object({sha256:digest})).parse(JSON.parse(
  await readFile(new URL("../scripts/bento-holds.json", import.meta.url),"utf8")));
const variant = z.object({
  provider:z.string().regex(/^[a-z0-9_-]{1,40}$/), architecture:z.string().regex(/^[a-z0-9_-]{1,40}$/),
  version:z.string().regex(/^\d{1,9}\.\d{1,9}\.\d{1,9}$/), checksum:digest.optional(), held:z.boolean(),
});
const variants = z.array(variant).max(100);
const report = z.object({
  name:z.string().regex(/^bento\/[a-z0-9][a-z0-9._-]{0,79}$/).nullable(),
  failed:z.boolean(), variants,
});

export async function recordBento(db:DatabaseClient, input:unknown) {
  const parsed=report.safeParse(input);
  if(!parsed.success) problem(400,"Invalid Bento report.");
  const {name,failed,variants}=parsed.data;
  await db.query(`INSERT INTO bento_reports(name,failed,successful_at,current_variants)
    VALUES($1,$2,CASE WHEN $2 THEN NULL ELSE now() END,$3)
    ON CONFLICT(name) DO UPDATE SET reported_at=now(), failed=excluded.failed,
    successful_at=coalesce(excluded.successful_at,bento_reports.successful_at),
    previous=CASE WHEN bento_reports.failed THEN bento_reports.previous ELSE bento_reports.current_variants END,
    current_variants=excluded.current_variants`,[name??"run",failed,JSON.stringify(variants)]);
}

export function differences(before:unknown, after:unknown) {
  const prior=variants.parse(before);
  return variants.parse(after).flatMap(item=>{
    const old=prior.find(v=>v.provider===item.provider && v.architecture===item.architecture);
    const change=item.held ? "held" : !old ? "new" :
      old.held || old.checksum!==item.checksum || old.version!==item.version ? "changed" : "";
    return change ? [{...item,change}] : [];
  });
}

export async function probe(task: (signal:AbortSignal)=>Promise<unknown>, ms=3000) {
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),ms);
  try {
    await Promise.race([task(controller.signal),new Promise<never>((_,reject)=>
      controller.signal.addEventListener("abort",()=>reject(new Error("timeout")),{once:true}))]);
    return "available";
  } catch { return controller.signal.aborted ? "timeout" : "unavailable"; }
  finally { clearTimeout(timer); }
}

export async function dependencies(db:DatabaseClient, storage:Pick<ObjectStore,"probe">, env:NodeJS.ProcessEnv, send=fetch) {
  const oauth = (id:string, url:string) => {
    if (!env["BOX_"+id+"_CLIENT_ID"] || !env["BOX_"+id+"_CLIENT_SECRET"]) return "disabled";
    return probe(async signal=>{
      const response=await send(url,{signal,redirect:"error"});
      await response.body?.cancel();
      if(response.status!==401 && !response.ok) throw new Error("Unavailable");
    });
  };
  const [database,objects,github,gitlab]=await Promise.all([
    probe(()=>db.query("SELECT 1")),probe(signal=>storage.probe(signal)),
    oauth("GITHUB","https://api.github.com/user"),oauth("GITLAB","https://gitlab.com/api/v4/user"),
  ]);
  return {database,objects,github,gitlab};
}

// The web administrator check depends on the database. Operators can still
// distinguish outages from inside the registry container without a session.
if (import.meta.main) {
  if(!process.env.DATABASE_URL) throw new Error("Set DATABASE_URL");
  const storage=createObjectStore();
  const pool=new pg.Pool({connectionString:process.env.DATABASE_URL,max:1,
    connectionTimeoutMillis:2500,statement_timeout:2500,query_timeout:2800});
  try {
    const status=await dependencies(pool,storage,process.env);
    console.log(JSON.stringify(status));
    if(Object.values(status).some(state=>state==="timeout"||state==="unavailable")) process.exitCode=1;
  } finally {
    storage.close();
    await pool.end();
  }
}

export async function dashboard(db:DatabaseClient, params:URLSearchParams, env:NodeJS.ProcessEnv) {
  const days=Number(params.get("days")??90);
  const hash=params.get("sha256")??"";
  if(!Number.isInteger(days)||days<1||days>3650|| (hash && !digest.safeParse(hash).success))
    problem(400,"Choose 1–3650 days and an optional SHA-256.");
  const reserved=z.array(digest).parse((env.BOX_RECOVERY_SHA256||"").split(",").filter(Boolean));
  const {rows:[usage]}=await db.query(`SELECT coalesce(sum(bytes),0)::float8 AS bytes,
    coalesce(sum(bytes) FILTER (WHERE registered_at < now()-$1::int*interval '1 day'
      AND NOT (a.sha256=ANY($2::text[]))
      AND NOT EXISTS(SELECT FROM variants v WHERE v.sha256=a.sha256)
      AND NOT EXISTS(SELECT FROM upload_sessions u WHERE u.sha256=a.sha256 OR u.expected_sha256=a.sha256)
      AND NOT EXISTS(SELECT FROM vagrant_providers p WHERE p.expected_sha256=a.sha256)
      AND NOT EXISTS(SELECT FROM vagrant_upload_grants g WHERE g.expected_sha256=a.sha256)),0)::float8 AS reclaimable
    FROM artifacts a`,[days,[...reserved,...holds.map(h=>h.sha256)]]);
  const {rows:samples}=await db.query(`SELECT day::text,bytes::float8 FROM storage_samples
    WHERE day >= (now() AT TIME ZONE 'UTC')::date-30 ORDER BY day`);
  const {rows:checks}=await db.query(`SELECT sha256,checked_at AS "checkedAt",result FROM integrity_history
    WHERE ($1='' OR sha256=$1) ORDER BY id DESC LIMIT 100`,[hash]);
  const {rows:credentials}=await db.query(`SELECT 'service' AS kind,name,created_by AS owner,namespace,
    last_used_at AS "lastUsed",expires_at AS expires,created_at AS created FROM service_accounts WHERE revoked_at IS NULL
    UNION ALL SELECT 'CLI',name,user_id,NULL,last_used_at,NULL,created_at FROM cli_tokens WHERE revoked_at IS NULL
    ORDER BY expires NULLS LAST, "lastUsed" NULLS FIRST`);
  const {rows:reports}=await db.query(`SELECT name,reported_at AS "reportedAt",successful_at AS "successfulAt",
    failed,previous,current_variants FROM bento_reports ORDER BY failed DESC,name`);
  const sync=reports.map(({previous,current_variants,...row})=>({...row,changes:differences(previous,current_variants)}));
  return {usage,samples,checks,credentials,sync};
}
