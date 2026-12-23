import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readCheckpoint, restoreRegistry } from "../scripts/restore.mts";

test("restore registry never schedules publishing maintenance",async t=>{
  const timer=t.mock.method(globalThis,"setInterval");
  const registry=restoreRegistry({DATABASE_URL:"postgres://localhost/fixture",BOX_S3_BUCKET:"fixture",
    BOX_S3_ENDPOINT:"http://localhost:9000",AWS_ACCESS_KEY_ID:"fixture",AWS_SECRET_ACCESS_KEY:"fixture"});
  try { assert.equal(timer.mock.calls.filter(call=>call.arguments[1]===30000).length,0); }
  finally { await registry.close(); }
});

test("rejects unmatched dumps and missing named metadata before restoring", async t => {
  const directory = await mkdtemp(join(tmpdir(), "checkpoint-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const key = "published/metadata/local/fixture.json";
  const manifest = {
    database: createHash("sha256").update("fixture").digest("hex"),
    objects: { [key]: "a".repeat(64) },
    name: "local/fixture", revokedService: randomUUID(), revokedVersion: "2.0.0",
  };
  const save = () => writeFile(join(directory, "checkpoint.json"), JSON.stringify(manifest));
  await save();
  await writeFile(join(directory, "database.dump"), "other");
  await assert.rejects(readCheckpoint(directory), /Database checkpoint mismatch/);
  await writeFile(join(directory, "database.dump"), "fixture");
  assert.deepEqual(await readCheckpoint(directory), manifest);
  delete manifest.objects[key];
  await save();
  await assert.rejects(readCheckpoint(directory), /Missing named metadata/);
});

test("restores PostgreSQL and RustFS, checks revocations and downloads the active version", {
  skip: process.env.BOX_RESTORE_TEST !== "1",
}, () => {
  const report = JSON.parse(execFileSync(process.execPath, ["scripts/restore.mts"], { encoding: "utf8" }));
  assert.equal(report.fixture, true);
  assert.equal(report.artifacts, 1);
  assert.equal(report.objects, 3);
  assert.equal(report.version, "1.0.0");
  assert.equal(report.revokedVersion, "2.0.0");
  assert.match(report.checksum, /^[a-f0-9]{64}$/);
  assert(report.recoveryMs > 0);
  console.log("Fixture recovery took", report.recoveryMs, "ms");
});
