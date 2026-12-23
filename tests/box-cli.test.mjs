import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const cli = fileURLToPath(new URL("../scripts/box.mts", import.meta.url));
const name = "local/test";
const options = ["--box", name, "--provider", "virtualbox", "--arch", "amd64"];
const sha = createHash("sha256").update("archive").digest("hex");

async function fixture(t) {
  const cwd = await mkdtemp(join(tmpdir(), "box-cli-"));
  const state = { sha, requests: [] };
  const server = createServer((req, res) => {
    state.requests.push([req.method, req.url, req.headers.authorization]);
    if (req.headers.authorization !== "Bearer secret" || state.deny === req.method) {
      res.writeHead(401).end("secret");
      return;
    }
    if (state.redirect) return res.writeHead(302, { location: "/other" }).end();
    if (req.method === "HEAD") return res.writeHead(200, { ETag: '"' + (state.etag ?? state.sha) + '"' }).end();
    const versions = ["1.2.0", "1.10.0"].map(version => ({
      version, status: "active",
      providers: [{
        name: "virtualbox", architecture: "amd64", checksum: state.sha, checksum_type: "sha256",
        url: state.url ?? origin + "/artifacts/" + name + "/" + version + "/virtualbox/amd64/" + state.sha + ".box",
      }],
    }));
    res.end(JSON.stringify({ name, versions }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + server.address().port;
  t.after(async () => {
    server.close();
    await rm(cwd, { recursive: true, force: true });
  });
  const env = { VAGRANT_SERVER_URL: origin, VAGRANT_CLOUD_TOKEN: "secret" };
  const run = async (...args) => {
    try {
      return (await promisify(execFile)(process.execPath, [cli, ...args], { cwd, env })).stdout;
    } catch (e) {
      assert.equal(e.code, 1);
      assert.doesNotMatch(e.stderr + e.stdout, /secret/);
      throw new Error(e.stderr);
    }
  };
  return { state, run, origin, env, cwd };
}

test("doctor checks protected metadata, scoped HEAD and literal project settings", async t => {
  const { run, state, cwd, origin } = await fixture(t);
  const file = join(cwd, "Vagrantfile");
  await writeFile(file, 'raise "never run"\nconfig.vm.box = "local/test"\nconfig.vm.provider "virtualbox"');
  await writeFile(join(cwd, "kitchen.yml"), "driver:\n  box: local/test\n  box_url: " + origin + "/metadata/local/test.json");
  assert.match(await run("doctor", ...options), /kitchen.yml literal settings match/);
  assert.deepEqual(state.requests, [
    ["GET", "/metadata/local/test.json", "Bearer secret"],
    ["HEAD", "/artifacts/local/test/1.10.0/virtualbox/amd64/" + sha + ".box", "Bearer secret"],
  ]);
  for (const provider of ["virtualbox", "parallels"]) {
    await writeFile(file, 'config.vm.box = "local/test"\nconfig.vm.provider "' + provider + '" do |vb|\n  vb.memory = 1024\nend');
    if (provider === "virtualbox") await run("doctor", ...options);
    else await assert.rejects(run("doctor", ...options), /Vagrantfile provider differs/);
  }
  await writeFile(file, 'config.vm.box = "local/other"');
  await assert.rejects(run("doctor", ...options), /Vagrantfile box differs/);
  await writeFile(file, "config.vm.box = ENV.fetch('secret')");
  await assert.rejects(run("doctor", ...options), /Vagrantfile box differs/);
  await assert.rejects(run("doctor", ...options.slice(0, -1), "arm64"), /No active/);
  for (const method of ["GET", "HEAD"]) {
    state.deny = method;
    await assert.rejects(run("doctor", ...options), /VAGRANT_CLOUD_TOKEN/);
  }
});

test("do not follow redirects or trust metadata origins", async t => {
  const { state, run, env } = await fixture(t);
  state.redirect = true;
  await assert.rejects(run("doctor", ...options), /Redirects/);
  state.redirect = false;
  state.url = "https://example.invalid/secret";
  await assert.rejects(run("lock", ...options), /Unexpected archive/);
  for (const url of ["http://example.invalid", "https://secret@example.invalid", "https://example.invalid/?secret"]) {
    env.VAGRANT_SERVER_URL = url;
    await assert.rejects(run("doctor", ...options), /VAGRANT_SERVER_URL/);
  }
  assert.equal(state.requests.length, 2);
});

test("lock preserves exact variant and verifies metadata and local bytes independently", async t => {
  const { run, origin, env, state, cwd } = await fixture(t);
  await run("lock", ...options, "--version", "1.2.0");
  await assert.rejects(run("lock", ...options), /overwriting/);
  const path = join(cwd, "box.lock.json");
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), {
    origin, name, provider: "virtualbox", version: "1.2.0", architecture: "amd64", sha256: sha,
  });
  await writeFile(join(cwd, "test.box"), "archive");
  await run("verify", "--archive", "test.box");
  await writeFile(join(cwd, "test.box"), "changed");
  await assert.rejects(run("verify", "--archive", "test.box"), /Local SHA-256/);
  state.etag = "0".repeat(64);
  await assert.rejects(run("verify"), /Archive ETag/);
  state.sha = state.etag;
  await assert.rejects(run("verify"), /Registry SHA-256/);
  state.sha = "invalid";
  await assert.rejects(run("verify"), /Invalid box metadata/);
  env.VAGRANT_SERVER_URL = "https://example.invalid";
  await assert.rejects(run("verify"), /Registry differs/);
  await writeFile(path, '{"secret":true}');
  await assert.rejects(run("verify"), /Invalid or unreadable/);
});
