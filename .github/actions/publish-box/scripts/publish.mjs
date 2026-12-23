import { createHash } from "node:crypto";
import { open, appendFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

export async function publish(env, send = fetch) {
  const {REGISTRY, TOKEN, BOX, VERSION, PROVIDER, ARCHITECTURE, ARCHIVE, SHA256, RELEASE, GITHUB_OUTPUT} = env;
  if (!TOKEN || !PROVIDER || !ARCHITECTURE || !ARCHIVE || !REGISTRY ||
      !/^[a-z0-9][a-z0-9._-]{0,79}\/[a-z0-9][a-z0-9._-]{0,79}$/.test(BOX ?? "") ||
      !/^\d{1,9}\.\d{1,9}\.\d{1,9}$/.test(VERSION ?? "") ||
      !/^[a-f0-9]{64}$/.test(SHA256 ?? "") || !["true","false"].includes(RELEASE)) {
    throw new Error("Check the action inputs, including version, lowercase SHA-256 and release flag.");
  }
  const origin = new URL(REGISTRY);
  if (origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash ||
      !(origin.protocol === "https:" || (origin.protocol === "http:" && origin.hostname === "127.0.0.1"))) {
    throw new Error("Use an HTTPS registry origin.");
  }
  let attestation;
  if (env.PUBLIC_BUILD === "true") {
    const {GITHUB_SERVER_URL:server,GITHUB_REPOSITORY:repo,GITHUB_SHA:commit,GITHUB_RUN_ID:run,ATTESTATION_URL:link} = env;
    if (!/^https:\/\/[a-zA-Z0-9.-]+$/.test(server ?? "") || !/^[\w.-]+\/[\w.-]+$/.test(repo ?? "") ||
        !/^[0-9a-f]{40,64}$/.test(commit ?? "") || !/^\d+$/.test(run ?? "")) throw new Error("Invalid public GitHub build context.");
    if (link) {
      const url = new URL(link);
      if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw new Error("Use a public HTTPS attestation link without query parameters.");
    }
    const source = server+"/"+repo;
    attestation = {publicBuild:{source,commit:source+"/commit/"+commit,run:source+"/actions/runs/"+run,attestation:link || undefined}};
  } else if (env.ATTESTATION_URL) throw new Error("Set public-build to true before sharing an attestation URL.");
  const params = new URLSearchParams({box:BOX,version:VERSION});
  async function request(path, body) {
    const part = Buffer.isBuffer(body);
    const response = await send(new URL("/api/publish/"+path,origin),{
      method:part ? "PUT":"POST", redirect:"error",
      headers:{Authorization:"Bearer "+TOKEN,"Content-Type":part ? "application/octet-stream":"application/json"},
      body:part ? body : JSON.stringify(body ?? {}),
    });
    if (!response.ok) throw new Error("Registry rejected "+path.split("?")[0]+" (HTTP "+response.status+").");
    return response.json();
  }
  const file = await open(ARCHIVE,"r");
  try {
    const {size} = await file.stat();
    if (!size || size > 32 * 1024 ** 3) throw new Error("Expected a non-empty archive up to 32 GiB.");
    const hash = createHash("sha256");
    for await (const chunk of file.createReadStream({autoClose:false})) hash.update(chunk);
    if (hash.digest("hex") !== SHA256) throw new Error("Archive checksum mismatch.");
    console.log("Uploading", BOX, VERSION, "on",process.platform,process.arch);
    const session = await request("uploads?"+params,{provider:PROVIDER,architecture:ARCHITECTURE,bytes:size,sha256:SHA256,attestation});
    let verified = session;
    if (session.state !== "completed") {
      if (!["open","completing"].includes(session.state) || !/^[a-f0-9-]{36}$/.test(session.id)) {
        throw new Error("Invalid registry upload session.");
      }
      const path = "uploads/"+session.id;
      if (session.state === "open") {
        const {partSize,parts} = session;
        if (!Number.isSafeInteger(partSize) || partSize < 1 || partSize > 64*1024**2 || !Array.isArray(parts)) {
          throw new Error("Invalid upload part details.");
        }
        for (let start=0, number=1;start<size;start+=partSize,number++) {
          const length = Math.min(partSize,size-start);
          if (parts.some(p=>p.partNumber===number && p.bytes===length)) continue;
          const part = Buffer.alloc(length);
          let offset = 0;
          while (offset<length) {
            const {bytesRead} = await file.read(part,offset,length-offset,start+offset);
            if (!bytesRead) throw new Error("Archive changed during upload.");
            offset+=bytesRead;
          }
          await request(path+"/parts/"+number,part);
        }
      }
      verified = await request(path+"/complete");
    }
    if (verified.state !== "completed" || verified.sha256 !== SHA256) {
      throw new Error("Registry did not confirm the expected archive checksum.");
    }
    if (RELEASE === "true") {
      const result = await request("release?"+params);
      if (result.state !== "published" || result.revoked) throw new Error("Publication has not completed.");
    }
    await appendFile(GITHUB_OUTPUT,"sha256="+SHA256+"\nversion="+VERSION+"\n");
  } finally { await file.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  publish(process.env).catch(error=>{ console.error(error.message); process.exitCode=1; });
}
