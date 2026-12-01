import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { providers } from "../src/catalog.ts";

test("UTM is a recognised Bento provider", () => {
  assert.equal(providers.utm, "UTM");
});

test("inventory admits backed identities and holds variants with missing or invalid evidence", t => {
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
  writeFileSync(join(directory, "null-version.json"), JSON.stringify({ ...retained, versions: [null, ...retained.versions] }));
  const [release] = retained.versions;
  writeFileSync(join(directory, "null-provider.json"), JSON.stringify({
    ...retained, versions: [{ ...release, providers: [null, ...release.providers] }],
  }));
  writeFileSync(join(directory, "plan.json"), JSON.stringify([
    { ...record, catalogue_file: "catalogue.json" },
    { ...record, version: "202511.26.0", catalogue_file: "catalogue.json" },
    { ...record, provider: "virtualbox", architecture: "amd64", catalogue_file: "catalogue.json" },
    { ...record },
    { ...record, catalogue_file: "catalogue.json", sha256: "a".repeat(64) },
    { ...record, catalogue_file: "null-version.json" },
    { ...record, catalogue_file: "null-provider.json" },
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
  const held = result.stderr.trim().split("\n").map(line => JSON.parse(line));
  assert.equal(held.length, 6);
  assert.ok(held.every(entry => entry.status === "held"));
});

test("an import holds releases with a failed variant or null upload completion", async t => {
  const directory = mkdtempSync(join(tmpdir(), "cinc-release-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, "fixture.box"), "fixture");
  const name = "bento/fixture";
  const url = "https://source.example/bento/fixture";
  const variant = { name: "parallels", architecture: "arm64", download_url: url };
  const releases = ["202510.26.0", "202511.26.0", "202512.26.0"];
  writeFileSync(join(directory, "catalogue.json"), JSON.stringify({
    tag: name,
    versions: releases.map(version => ({
      version, providers: [variant, { ...variant, name: "utm" }],
    })),
  }));
  const record = {
    name, provider: "parallels", architecture: "arm64", file: "fixture.box",
    source_url: url, catalogue_file: "catalogue.json",
  };
  writeFileSync(join(directory, "plan.json"), JSON.stringify([
    { ...record, version: releases[0] },
    { ...record, version: releases[0], provider: "utm", file: "missing.box" },
    { ...record, version: releases[1] },
    { ...record, version: releases[2] },
  ]));
  const published = [];
  let completionRequests = 0;
  const server = createServer((request, response) => {
    const { pathname, searchParams } = new URL(request.url, "http://localhost");
    if (pathname === "/api/publish/release") published.push(searchParams.get("version"));
    let payload = { state: "completed" };
    if (pathname === "/api/publish/uploads" && searchParams.get("version") === releases[2]) {
      payload = { state: "open", id: "null-completion", parts: [], partSize: 8 };
    }
    if (pathname === "/api/publish/uploads/null-completion/complete") {
      completionRequests++;
      payload = null;
    }
    request.resume();
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify(payload));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const child = spawn(process.execPath, [
    fileURLToPath(new URL("../scripts/import-boxes.mjs", import.meta.url)),
    "--directory", directory, "--plan", join(directory, "plan.json"),
    "--origin", `http://127.0.0.1:${server.address().port}`, "--publish",
  ], { env: { ...process.env, BOX_IMPORT_TOKEN: "test-token" }, stdio: "ignore" });
  const exitCode = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", resolve);
  });
  assert.equal(exitCode, 1);
  assert.equal(completionRequests, 1);
  assert.deepEqual(published, [releases[1]]);
});
