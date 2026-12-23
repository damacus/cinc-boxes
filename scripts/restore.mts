import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { CreateBucketCommand, S3Client } from "@aws-sdk/client-s3";
import { z } from "zod";
import { openDatabase } from "../server/database.mts";
import { createRegistry } from "../server/index.mts";
import { createObjectStore } from "../server/object-store.mts";
import { artifactKey, metadataKey, publishedArtifactKey } from "../server/publishing.mts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const checkpoint = z.object({
  database: digest,
  objects: z.record(z.string().min(1), digest),
  name: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  revokedVersion: z.string().min(1),
  revokedService: z.uuid(),
});
type Checkpoint = z.infer<typeof checkpoint>;
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
async function measure(body: Readable) {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of body) {
    assert(chunk instanceof Uint8Array);
    bytes += chunk.length;
    hash.update(chunk);
  }
  return { sha256: hash.digest("hex"), bytes };
}

const project = "restore-" + randomUUID();
const composeEnv = {
  ...process.env,
  DRILL_DATABASE_PASSWORD: randomBytes(24).toString("hex"),
  DRILL_ACCESS_KEY: randomBytes(10).toString("hex"),
  DRILL_SECRET_KEY: randomBytes(24).toString("hex"),
};
function compose(...args: string[]) {
  return execFileSync("docker", ["compose", "-p", project, "-f", "scripts/restore.yaml", ...args],
    { env:composeEnv, encoding: "utf8" }).trim();
}

function endpoint(service: string, port: string) {
  const address = compose("port", service, port);
  assert.match(address, /^127\.0\.0\.1:\d+$/);
  return address;
}

async function transfer(file: string, dump: boolean) {
  const handle = await open(file, dump ? "wx" : "r");
  try {
    const command = dump ? ["pg_dump", "-Fc", "fixture"]
      : ["pg_restore", "--exit-on-error", "--no-owner", "--no-acl", "-d", "cinc_boxes"];
    execFileSync("docker", ["compose", "-p", project, "-f", "scripts/restore.yaml",
      "exec", "-T", "postgres", ...command, "-U", "cinc_boxes"],
      { env:composeEnv, stdio: dump ? ["ignore", handle.fd, "inherit"] : [handle.fd, "ignore", "inherit"] });
  } finally {
    await handle.close();
  }
}

async function fixture(directory: string, connection: string) {
  compose("exec", "-T", "postgres", "createdb", "-U", "cinc_boxes", "fixture");
  const db = await openDatabase(connection + "/fixture");
  const name = "local/fixture";
  const revokedService = randomUUID();
  const archive = "local archive " + randomUUID();
  const checksum = sha(archive);
  const objects: Record<string,string> = {};
  async function save(key: string, body: string) {
    objects[key] = sha(body);
    await writeFile(join(directory, objects[key]), body);
  }
  try {
    await db.query("INSERT INTO namespaces(name) VALUES ('local')");
    await db.query("INSERT INTO boxes(name,namespace,description) VALUES ($1,'local','fixture')", [name]);
    await db.query("INSERT INTO artifacts(sha256,bytes) VALUES ($1,$2)", [checksum,archive.length]);
    for (const version of ["1.0.0","2.0.0"]) {
      await db.query("INSERT INTO releases(box_name,version,status,released_at) VALUES ($1,$2,'published',now())", [name,version]);
      await db.query("INSERT INTO variants(box_name,version,provider,architecture,sha256) VALUES ($1,$2,'qemu','amd64',$3)", [name,version,checksum]);
    }
    await save(artifactKey(checksum), archive);
    await save(publishedArtifactKey(checksum), JSON.stringify({ bytes: archive.length }));
    // A stale snapshot must never override a revocation in the database.
    await save(metadataKey(name), JSON.stringify(await db.getBox(name)));
    await db.query("UPDATE releases SET revoked_at=now() WHERE version='2.0.0'");
    await db.query("INSERT INTO accounts(id,login) VALUES ('owner','owner')");
    await db.query(`INSERT INTO service_accounts(id,namespace,name,token_sha256,created_by,expires_at,revoked_at)
      VALUES ($1,'local','ci',$2,'owner',now()+interval '1 hour',now())`, [revokedService,sha(randomUUID())]);
  } finally {
    await db.close();
  }
  const file = join(directory, "database.dump");
  await transfer(file, true);
  const database = (await measure(createReadStream(file))).sha256;
  await writeFile(join(directory,"checkpoint.json"), JSON.stringify({
    name, objects, database, revokedService, revokedVersion: "2.0.0",
  }, null, 2));
}

export async function readCheckpoint(directory: string) {
  const data = checkpoint.parse(JSON.parse(await readFile(join(directory,"checkpoint.json"),"utf8")));
  assert.equal((await measure(createReadStream(join(directory,"database.dump")))).sha256, data.database, "Database checkpoint mismatch");
  assert(Object.hasOwn(data.objects, metadataKey(data.name)), "Missing named metadata");
  return data;
}

async function restoreObjects(directory: string, env: NodeJS.ProcessEnv, data: Checkpoint) {
  const client = new S3Client({
    endpoint: env.BOX_S3_ENDPOINT, region: "us-east-1", forcePathStyle: true,
    credentials: { accessKeyId: String(env.AWS_ACCESS_KEY_ID), secretAccessKey: String(env.AWS_SECRET_ACCESS_KEY) },
  });
  try {
    for (let attempt = 1; ; attempt++) {
      try {
        await client.send(new CreateBucketCommand({ Bucket: env.BOX_S3_BUCKET }));
        break;
      } catch (error) {
        if (attempt >= 10) throw error;
        await delay(1000);
      }
    }
  } finally {
    client.destroy();
  }
  const store = createObjectStore(env);
  try {
    for (const [key, expected] of Object.entries(data.objects)) {
      const id = await store.createMultipart(key);
      const parts: { partNumber: number, etag: string }[] = [];
      const file = await open(join(directory, expected), "r");
      try {
        const buffer = Buffer.alloc(32 * 1024 * 1024);
        while (true) {
          const { bytesRead } = await file.read(buffer);
          if (!bytesRead) break;
          const partNumber = parts.length + 1;
          const etag = await store.uploadPart(key, id, partNumber, buffer.subarray(0,bytesRead), bytesRead);
          parts.push({ partNumber, etag });
        }
      } finally {
        await file.close();
      }
      await store.finishMultipart(key, id, parts);
      const restored = await measure((await store.open(key)).body);
      assert.equal(restored.sha256, expected, "Object checkpoint mismatch for " + key);
    }
  } finally {
    store.close();
  }
}

export function restoreRegistry(env:NodeJS.ProcessEnv) {
  return createRegistry(env, {automaticMaintenance:false});
}

async function verify(env: NodeJS.ProcessEnv, data: Checkpoint) {
  const db = await openDatabase(env.DATABASE_URL);
  const token = randomUUID();
  let artifacts;
  let deniedPath;
  try {
    artifacts = (await db.query("SELECT sha256,bytes FROM artifacts")).rows;
    assert(artifacts.length > 0);
    const store = createObjectStore(env);
    try {
      for (const row of artifacts) {
        const key = artifactKey(String(row.sha256));
        assert.equal(data.objects[key], row.sha256, "Unmatched artifact " + key);
        assert.equal((await store.stat(key))?.bytes, Number(row.bytes), "Size mismatch " + key);
      }
    } finally {
      store.close();
    }
    const denied = (await db.query(`SELECT provider,architecture,sha256 FROM variants JOIN releases USING(box_name,version)
      WHERE box_name=$1 AND version=$2 AND revoked_at IS NOT NULL LIMIT 1`, [data.name,data.revokedVersion])).rows[0];
    assert(denied, "Missing release revocation");
    deniedPath = [data.name, data.revokedVersion, denied.provider, denied.architecture, denied.sha256].join("/");
    assert.equal((await db.query(`SELECT id FROM service_accounts s WHERE id=$1 AND revoked_at IS NOT NULL
      AND NOT EXISTS (SELECT FROM publisher_access p WHERE p.token_sha256=s.token_sha256)`, [data.revokedService])).rowCount, 1,
    "Missing service revocation");
    const actor = randomUUID();
    await db.query("INSERT INTO accounts(id,login) VALUES ($1,$1)", [actor]);
    await db.query("INSERT INTO cli_tokens(id,user_id,name,scope,token_sha256) VALUES ($1,$2,'drill','download',$3)",
      [randomUUID(),actor,sha(token)]);
  } finally {
    await db.close();
  }
  const registry = restoreRegistry(env);
  try {
    registry.server.listen(0,"127.0.0.1");
    await once(registry.server,"listening");
    const address = registry.server.address();
    assert(address && typeof address !== "string");
    const origin = "http://127.0.0.1:" + address.port;
    const headers = { Authorization: "Bearer " + token };
    const metadata = origin + "/api/v1/box/" + data.name;
    assert.equal((await fetch(metadata)).status,401);
    const response = await fetch(metadata,{ headers });
    assert.equal(response.status,200);
    const { versions } = z.object({ versions: z.array(z.object({
      version: z.string(), providers: z.array(z.object({ url: z.string(), checksum: digest })).min(1),
    })).min(1) }).parse(await response.json());
    assert(!versions.some(v => v.version === data.revokedVersion));
    assert.equal((await fetch(origin + "/artifacts/" + deniedPath + ".box",{ headers })).status,404);
    const provider = versions[0].providers[0];
    assert.equal(new URL(provider.url).origin,origin);
    assert.equal(data.objects[artifactKey(provider.checksum)], provider.checksum);
    const download = await fetch(provider.url,{ headers, redirect: "error" });
    assert.equal(download.status,200);
    assert(download.body);
    assert.equal((await measure(Readable.from(download.body))).sha256, provider.checksum);
    return { artifacts: artifacts.length, name: data.name, version: versions[0].version, checksum: provider.checksum };
  } finally {
    await registry.close();
  }
}

async function drill(input?: string) {
  const directory = input ?? await mkdtemp(join(tmpdir(),"restore-"));
  try {
    compose("up","-d","--wait");
    const connection = "postgresql://cinc_boxes:"+composeEnv.DRILL_DATABASE_PASSWORD+"@" + endpoint("postgres","5432");
    const env = {
      DATABASE_URL: connection + "/cinc_boxes", BOX_REQUIRE_AUTH: "true",
      BOX_S3_ENDPOINT: "http://" + endpoint("rustfs","9000"), BOX_S3_BUCKET: "restore",
      AWS_ACCESS_KEY_ID: composeEnv.DRILL_ACCESS_KEY, AWS_SECRET_ACCESS_KEY: composeEnv.DRILL_SECRET_KEY,
    };
    if (!input) await fixture(directory,connection);
    const start = performance.now();
    const data = await readCheckpoint(directory);
    await transfer(join(directory,"database.dump"),false);
    await restoreObjects(directory,env,data);
    const result = await verify(env,data);
    console.log(JSON.stringify({ ...result, fixture: !input, database: data.database,
      objects: Object.keys(data.objects).length, revokedService: data.revokedService,
      revokedVersion: data.revokedVersion, recoveryMs: Math.ceil(performance.now()-start), completedAt: new Date() }));
  } finally {
    compose("down","--volumes");
    if (!input) await rm(directory,{ recursive: true, force: true });
  }
}

if (import.meta.main) {
  assert(process.argv.length <= 3 && process.argv[2] !== "", "Usage: node scripts/restore.mts [checkpoint-directory]");
  await drill(process.argv[2]);
}
