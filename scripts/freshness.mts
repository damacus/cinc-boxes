import { parseArgs } from "node:util";
import { z } from "zod/mini";

const name = z.string().check(z.regex(/^[a-z0-9][a-z0-9._-]{0,79}\/[a-z0-9][a-z0-9._-]{0,79}$/));
const catalogue = z.object({total:z.int(),boxes:z.array(z.object({name}))});
const feed = z.object({
  schemaVersion:z.literal(1), name, lifecycle:z.string(),
  support:z.nullable(z.object({
    policy:z.string(), until:z.string().check(z.regex(/^\d{4}-\d\d(-\d\d)?$/)),
    source:z.url(), minimum:z.boolean(), reviewed:z.iso.date(),
  })),
  releases:z.array(z.object({
    version:z.string(), releaseTimestamp:z.iso.datetime({offset:true}),
    variants:z.array(z.object({provider:z.string(),architecture:z.string()})),
  })),
});

const day = 86400000;
export function freshness(value:unknown, now=Date.now(), staleDays=90, warnDays=180) {
  const {name, lifecycle, support, releases} = feed.parse(value);
  const [latest, previous] = releases;
  if (!latest || !latest.variants.length) throw new Error("No current variants");
  const publishedDaysAgo = Math.floor((now-Date.parse(latest.releaseTimestamp))/day);
  const variant = (v:{provider:string;architecture:string}) => v.provider+"/"+v.architecture;
  const current = new Set(latest.variants.map(variant));
  const missing = (previous?.variants ?? []).map(variant).filter(key=>!current.has(key));
  let supportStatus = "unknown";
  if (support) {
    const today = new Date(now).toISOString().slice(0,support.until.length);
    const warning = new Date(now+warnDays*day).toISOString().slice(0,support.until.length);
    supportStatus = support.until < today ? (support.minimum ? "review" : "ended")
      : support.until <= warning ? "approaching" : "current";
  }
  return {name,lifecycle,version:latest.version,publishedDaysAgo,stale:publishedDaysAgo>=staleDays,
    previousVersion:previous?.version ?? null,missing,supportStatus,support};
}

function threshold(input:string) {
  if (!/^\d+$/.test(input) || Number(input)>36500) throw new Error("Use whole days from 0 to 36500.");
  return Number(input);
}

async function main() {
  const {values} = parseArgs({options:{
    box:{type:"string",multiple:true},"stale-days":{type:"string",default:"90"},
    "warn-days":{type:"string",default:"180"}, "fail-on-warning":{type:"boolean"},help:{type:"boolean"},
  }});
  if(values.help) {
    console.log("Set VAGRANT_SERVER_URL, then run node scripts/freshness.mts [--box namespace/name ...] [--stale-days 90] [--warn-days 180] [--fail-on-warning]");
    return;
  }
  const stale=threshold(values["stale-days"]), warn=threshold(values["warn-days"]);
  const origin = new URL(process.env.VAGRANT_SERVER_URL ?? "");
  if (origin.username || origin.password || origin.search || origin.hash || origin.pathname!=="/" ||
      !(origin.protocol==="https:" || origin.protocol==="http:" && ["localhost","127.0.0.1","[::1]"].includes(origin.hostname))) {
    throw new Error("Invalid registry origin.");
  }
  async function get(path:string):Promise<unknown> {
    const response=await fetch(new URL(path,origin),{redirect:"error",signal:AbortSignal.timeout(30000)});
    if(!response.ok) throw new Error("Catalogue unavailable");
    return response.json();
  }
  const names=new Set((values.box??[]).map(box=>name.parse(box)));
  if (!names.size) {
    for (let page=1;;page++) {
      const batch=catalogue.parse(await get("/api/catalogue?limit=100&sort=name&page="+page));
      for(const row of batch.boxes) names.add(row.name);
      if (page*100>=batch.total) {
        if (names.size!==batch.total) throw new Error("Catalogue changed");
        break;
      }
      if (!batch.boxes.length) throw new Error("Missing catalogue page");
    }
  }
  const now=Date.now(), boxes=[];
  for(const box of names) {
    try {
      const result=freshness(await get("/api/v1/catalogue/"+box),now,stale,warn);
      if (result.name!==box) throw new Error("Wrong box");
      boxes.push(result);
    } catch {
      console.error("Could not read current releases for "+box);
      process.exitCode=1;
    }
  }
  console.log(JSON.stringify({asOf:new Date(now).toISOString(),staleDays:stale,warnDays:warn,boxes},null,2));
  if (!process.exitCode && values["fail-on-warning"] && boxes.some(row=>row.stale || row.missing.length ||
      row.supportStatus!=="current" || row.lifecycle!=="active")) process.exitCode=2;
}

if (import.meta.main) void main().catch(()=>{
  console.error("Could not produce a freshness report. Check VAGRANT_SERVER_URL, options and catalogue availability. Use --help for usage.");
  process.exitCode=1;
});
