import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

test("inventory admits backed identities and holds unknown identities or mismatching upstream checksums", t => {
  const directory = mkdtempSync(join(tmpdir(), "cinc-inventory-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const boxBytes = Buffer.from("fixture");
  writeFileSync(join(directory, "fixture.box"), boxBytes);
  const archiveUrl = "https://source.example/bento/fixture/parallels";
  const record = {
    file: "fixture.box", name: "bento/fixture", version: "202510.26.0",
    provider: "parallels", architecture: "arm64", source_url: archiveUrl,
  };
  const retained = {
    name: "fixture", tag: "bento/fixture",
    versions: [{ version: "202510.26.0", providers: [
      { name: "parallels", architecture: "arm64", download_url: archiveUrl, checksum_type: "none" },
      { name: "virtualbox", architecture: "amd64", download_url: archiveUrl, checksum_type: "sha256", checksum: "a".repeat(64) },
    ] }],
  };
  writeFileSync(join(directory, "catalogue.json"), JSON.stringify(retained));
  writeFileSync(join(directory, "plan.json"), JSON.stringify([
    { ...record, catalogue_file: "catalogue.json" },
    { ...record, version: "202511.26.0", catalogue_file: "catalogue.json" },
    { ...record, provider: "virtualbox", architecture: "amd64", catalogue_file: "catalogue.json" },
    { ...record },
    { ...record, catalogue_file: "catalogue.json", sha256: "a".repeat(64) },
  ]));
  const command = fileURLToPath(new URL("../scripts/import-boxes.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [
    command, "--plan", join(directory, "plan.json"), "--directory", directory,
  ], { encoding: "utf8" });
  assert.equal(result.status, 1);
  const admitted = JSON.parse(result.stdout.trim());
  assert.equal(admitted.variant, "bento/fixture 202510.26.0 parallels arm64");
  assert.equal(admitted.sha256, createHash("sha256").update(boxBytes).digest("hex"));
  assert.equal(admitted.checksumOrigin, "local");
  assert.match(result.stderr, /does not establish/);
  assert.match(result.stderr, /checksum differs/);
  assert.match(result.stderr, /Supply a retained catalogue_file/);
  assert.match(result.stderr, /retained inventory checksum/);
});
