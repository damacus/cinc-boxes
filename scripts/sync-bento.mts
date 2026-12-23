import { createReadStream, createWriteStream } from "node:fs";
import { link, lstat, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import { z } from "zod/mini";
import { providers, architectures } from "../src/catalog.ts";
import { inspectArchive } from "../server/archives.mts";
import { importVariant, publishRelease } from "./import-boxes.mts";

const component = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const catalogue = z.object({
  name: z.string(),
  versions: z.array(z.object({
    version: z.string(), status: z.string(),
    providers: z.array(z.object({
      name: z.string(), architecture: z.string(), url: z.string(),
      checksum: z.nullish(z.string()), checksum_type: z.nullish(z.string()),
    })),
  })),
});
const hashes = z.array(z.object({ file: z.string(), sha256: z.string() }));
const read = async (file: string | URL): Promise<unknown> => JSON.parse(await readFile(file,"utf8"));
const holds = hashes.parse(await read(new URL("./bento-holds.json", import.meta.url)));

export function latest(name: string, input: unknown) {
  const data = catalogue.parse(input);
  const slug = name.slice(6);
  if (!name.startsWith("bento/") || !component.test(slug) || data.name !== name) throw new Error("Unexpected catalogue");
  const active = data.versions.filter(v => v.status === "active");
  if (!active.length || active.some(v => !/^\d{1,9}\.\d{1,9}(\.\d{1,9})?$/.test(v.version))) throw new Error("Invalid release");
  const [release] = active.sort((a,b) => b.version.localeCompare(a.version,"en",{numeric:true}));
  if (release.version.split(".").length !== 3 || !release.providers.length) throw new Error("Missing providers");
  const version = release.version;
  const seen = new Set<string>();
  return release.providers.map(({name:provider,architecture,url,checksum,checksum_type}) => {
    const file = [slug,version,provider,architecture].join("-") + ".box";
    if (!Object.hasOwn(providers,provider) || !architectures.includes(architecture) || architecture === "unknown" ||
        url !== `https://vagrantcloud.com/bento/boxes/${slug}/versions/${version}/providers/${provider}/${architecture}/vagrant.box` ||
        seen.has(file)) throw new Error("Unexpected variant");
    seen.add(file);
    if (checksum && (checksum_type !== "sha256" || !/^[a-f0-9]{64}$/i.test(checksum))) throw new Error("Unsupported checksum");
    return {name,version,provider,architecture,file,source_url:url,checksum:checksum?.toLowerCase() || undefined};
  });
}

type Variant = ReturnType<typeof latest>[number];

async function download(url: string, path: string) {
  const signal = AbortSignal.timeout(3600000);
  let target = new URL(url);
  for (let i=0;i<6;i++) {
    if (target.protocol !== "https:" || target.username || target.password ||
        !/(^|\.)(vagrantcloud\.com|hashicorp\.com|hashicorp\.cloud|cloudfront\.net|amazonaws\.com)$/.test(target.hostname)) {
      throw new Error("Unapproved distribution host");
    }
    const result = await fetch(target,{redirect:"manual",signal});
    const location = result.headers.get("location");
    if (result.status >= 300 && result.status < 400 && location) {
      await result.body?.cancel();
      target = new URL(location,target);
      continue;
    }
    if (result.status !== 200 || !result.body) throw new Error("Archive unavailable");
    const body = result.body;
    await pipeline(async function* () {
      let bytes = 0;
      for await (const chunk of body) {
        bytes += chunk.length;
        if (bytes > 32 * 1024 ** 3) throw new Error("Archive exceeds upload limit");
        yield chunk;
      }
    },createWriteStream(path,{flags:"wx",mode:0o600}),{signal});
    return;
  }
  throw new Error("Too many redirects");
}

export async function prepare(variant: Variant, directory: string, retained?: string) {
  const path = join(directory,variant.file);
  const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (stat && !stat.isFile()) throw new Error("Expected a regular file");
  const temp = path + "." + randomUUID() + ".part";
  try {
    if (!stat) await download(variant.source_url,temp);
    const result = await inspectArchive(createReadStream(stat ? path : temp),variant.provider,variant.architecture,"bsdtar");
    if ((variant.checksum && result.sha256 !== variant.checksum) || (retained && result.sha256 !== retained)) {
      throw new Error("Checksum mismatch");
    }
    if (!stat) await link(temp,path);
    return {record:{...variant,file:path,notes:"Current Bento release. Original archive preserved."},
      verified:{...result,sourceUrl:variant.source_url,checksumOrigin:variant.checksum ? "upstream" as const : "local" as const}};
  } finally {
    if (!stat) await unlink(temp).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
  }
}

export function eligible(variants: Variant[]) {
  return variants.filter(v => !holds.some(h => h.file === v.file));
}

async function main() {
  const {values} = parseArgs({options:{directory:{type:"string"},retained:{type:"string"},origin:{type:"string"},publish:{type:"boolean"}}});
  const {directory,origin,publish} = values;
  const token = process.env.BOX_IMPORT_TOKEN;
  const names = z.array(z.string()).parse(await read(new URL("./bento-names.json",import.meta.url)));
  const retained = new Map((values.retained ? hashes.parse(await read(values.retained)) : []).map(r => [r.file,r.sha256]));
  if (publish && (!directory || !origin || !token || !origin.startsWith("https://") || new URL(origin).origin !== origin)) {
    throw new Error("Publication requires --directory, --origin https://host and BOX_IMPORT_TOKEN");
  }
  async function report(name:string|null,failed:boolean,items:unknown[]) {
    if (!publish) return;
    const response=await fetch(origin+"/api/publish/bento-report",{
      method:"POST",redirect:"error",signal:AbortSignal.timeout(15000),
      headers:{"Content-Type":"application/json",Authorization:"Bearer "+token},
      body:JSON.stringify({name,failed,variants:items}),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error("Report rejected");
  }
  for (const name of names) {
    let failed=false;
    const items:{version:string;provider:string;architecture:string;checksum?:string;held:boolean}[]=[];
    try {
      const response = await fetch("https://vagrantcloud.com/api/v2/vagrant/"+name,{signal:AbortSignal.timeout(30000),redirect:"error"});
      if (!response.ok) throw new Error("Catalogue unavailable");
      const variants = latest(name,await response.json());
      const approved = eligible(variants);
      for(const v of variants) items.push({version:v.version,provider:v.provider,architecture:v.architecture,
        checksum:v.checksum,held:!approved.includes(v)});
      console.log(JSON.stringify({name,version:variants[0].version,variants:approved.length,held:variants.length-approved.length}));
      if (!directory || !approved.length) continue;
      // A receipt records successful publication to this origin. A failed job
      // always retries. Integrity checks run separately against the object store.
      const receipt = join(directory, ".cinc-" + name.slice(6) + ".receipt");
      const fingerprint = createHash("sha256").update(JSON.stringify([
        origin, approved.map(v => [v,retained.get(v.file)]),
      ])).digest("hex");
      if (publish) {
        const previous = await readFile(receipt,"utf8").catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
        if (previous === fingerprint) continue;
      }
      const batch = [];
      for (const variant of approved) {
        try { batch.push(await prepare(variant,directory,retained.get(variant.file))); }
        catch {
          items[variants.indexOf(variant)].held=true;
          console.error(JSON.stringify({file:variant.file,status:"held"}));
          throw new Error("Review archive");
        }
      }
      if (publish && origin && token) {
        for (const item of batch) await importVariant({origin,token,...item,appendVariant:true});
        await publishRelease({origin,token,name,version:variants[0].version});
        const temp = receipt + "." + randomUUID();
        await writeFile(temp,fingerprint,{flag:"wx",mode:0o600});
        await rename(temp,receipt);
      }
    } catch {
      process.exitCode = 1;
      failed=true;
      console.error(JSON.stringify({name,status:"incomplete"}));
    } finally {
      await report(name,failed,items).catch(()=>{
        process.exitCode=1;
        console.error(JSON.stringify({name,status:"report failed"}));
      });
    }
  }
  await report(null,Boolean(process.exitCode),[]).catch(()=>{
    process.exitCode=1;
    console.error("Could not record Bento run.");
  });
}

if (import.meta.main) await main();
