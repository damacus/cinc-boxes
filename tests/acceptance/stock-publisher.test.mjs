import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, cp, mkdir, mkdtemp, realpath, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const projectDirectory = fileURLToPath(new URL("../../", import.meta.url));
const namespace = "bento";
const version = "1.0.0";
const provider = "parallels";
const architecture = "arm64";

test("stock Bento publishes a full-size box that stock Vagrant can download and verify", async t => {
  const source = await requiredFile("BOX_ACCEPTANCE_BENTO");
  const archive = await requiredFile("BOX_ACCEPTANCE_ARCHIVE");
  assert.ok((await stat(archive)).isFile(), "BOX_ACCEPTANCE_ARCHIVE must name a .box file");
  const boot = process.env.BOX_ACCEPTANCE_BOOT ?? "0";
  assert.match(boot, /^[01]$/, "Set BOX_ACCEPTANCE_BOOT to 0 or 1");

  const token = randomBytes(32).toString("hex");
  const runId = randomBytes(5).toString("hex");
  const box = `ubuntu-24.04-cinc-acceptance-${runId}`;
  const boxName = `${namespace}/${box}`;
  const work = await mkdtemp(join(tmpdir(), "cinc-acceptance-"));
  let cleanRegistry;
  let keepWorkspace = false;
  t.after(async () => {
    try {
      await cleanRegistry?.();
    } finally {
      if (!keepWorkspace) await rm(work, { force: true, recursive: true });
    }
  });
  // Bento assembles the publish command with an unquoted archive path.
  assert.match(work, /^[\w/.-]+$/, "Set TMPDIR to a path without spaces or shell characters");
  const command = commandRunner(token);
  assert.equal(await command("git", ["status", "--porcelain"], { cwd: source }), "",
    "Use a clean Bento checkout");
  await command("vagrant", ["--version"]);
  await command("ruby", ["-e", "require 'mixlib/shellout'; require 'kitchen'"]);

  const vagrantEnv = isolatedVagrantEnv();
  const downloadHome = join(work, "vagrant-download");
  const publishHome = join(work, "vagrant-publish");
  const bento = join(work, "bento");
  await command("git", ["clone", "--quiet", "--no-local", source, bento]);
  const metadata = await prepareBentoFixture(bento, box, archive);
  await mkdir(downloadHome);
  await mkdir(publishHome);

  const override = join(work, "compose.json");
  const maintainer = createHash("sha256").update(token).digest("hex");
  await writeFile(override, JSON.stringify({
    services: { registry: { environment: { BOX_REQUIRE_AUTH: "true", BOX_NAMESPACE_MAINTAINERS: JSON.stringify({ [namespace]: maintainer }) } } },
  }));
  const compose = (...args) => command("docker", [
    "compose", "--project-name", `cinc-acceptance-${runId}`, "--file", "compose.yaml", "--file", override, ...args,
  ], { cwd: projectDirectory, env: { ...process.env, CINC_BOXES_PORT: "0" } });

  cleanRegistry = () => compose("down", "--volumes", "--rmi", "local");
  try {
    await compose("up", "--build", "--wait", "--wait-timeout", "180");
    const address = await compose("port", "registry", "4174");
    assert.match(address, /^127\.0\.0\.1:\d+$/, "The disposable registry must listen on IPv4 loopback");
    const origin = `http://${address}`;
    const metadataUrl = `${origin}/api/v2/vagrant/${boxName}`;
    const headers = { Authorization: `Bearer ${token}` };
    assert.equal((await fetch(metadataUrl)).status, 401);
    assert.equal((await fetch(metadataUrl, { headers })).status, 404, "The box must be absent before publication");

    const digest = await checksum(archive);
    const publish = await command("ruby", ["-Ilib", "bin/bento", "upload", metadata], {
      cwd: bento,
      env: {
        ...vagrantEnv, VAGRANT_HOME: publishHome, VAGRANT_SERVER_URL: origin, VAGRANT_CLOUD_TOKEN: token,
      },
      timeout: 40 * 60_000,
    });
    assert.match(publish, /Complete! Published/, "Bento must report that stock Vagrant published the box");
    assert.equal(await command("git", ["diff", "HEAD", "--exit-code", "--quiet"], { cwd: bento }), "");

    const response = await fetch(metadataUrl, { headers });
    assert.equal(response.status, 200);
    const catalogue = await response.json();
    assert.equal(catalogue.name, boxName);
    const release = catalogue.versions.find(entry => entry.version === version && entry.status === "active");
    assert.ok(release, "The release is discoverable through stock Vagrant metadata");
    const variant = release.providers.find(entry => entry.name === provider && entry.architecture === architecture);
    assert.ok(variant, "The published release has the expected Variant");
    assert.equal(variant.checksum_type, "sha256");
    assert.equal(variant.checksum, digest);
    assert.equal(variant.url, `${origin}/artifacts/${boxName}/${version}/${provider}/${architecture}/${digest}.box`);

    const downloadEnv = { ...vagrantEnv, VAGRANT_HOME: downloadHome, VAGRANT_SERVER_URL: origin, VAGRANT_CLOUD_TOKEN: token };
    const outcome = await command("vagrant", [
      "box", "add", boxName, "--box-version", version, "--provider", provider, "--architecture", architecture,
    ], { cwd: work, env: downloadEnv, timeout: 40 * 60_000 });
    assert.match(outcome, /comparing box checksum/i, "Stock Vagrant must verify the archive against the published checksum");
    assert.match(outcome, /Successfully added box/);

    if (boot === "1") await t.test("boots Ubuntu 24.04 ARM64 in Parallels", async guestTest => {
      await copyProviderPlugin(downloadHome);
      await checkGuest(guestTest, command, work, boxName, runId, downloadEnv, () => { keepWorkspace = true; });
    });
  } catch (error) {
    t.diagnostic(await compose("logs", "--no-color").catch(error => error.message));
    throw error;
  }
});

async function requiredFile(name) {
  assert.ok(process.env[name], `Set ${name} before running stock acceptance`);
  return realpath(process.env[name]);
}

function commandRunner(token) {
  return async (file, args, options) => {
    try {
      const running = exec(file, args, { timeout: 300_000, maxBuffer: 4 * 1024 * 1024, ...options });
      running.child.stdin?.end();
      const result = await running;
      return redact(`${result.stdout}${result.stderr}`, token).trim();
    } catch (error) {
      const output = redact(`${error.stdout ?? ""}\n${error.stderr ?? ""}`, token).trim();
      throw new Error(`${file} failed (${error.signal ?? error.code})\n${output.slice(-6000)}`);
    }
  };
}

function redact(output, token) {
  return output.replaceAll(token, "[redacted]").replace(/(\/api\/v2\/upload\/)[\da-f]{64}/gi, "$1[redacted]");
}

function isolatedVagrantEnv() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !key.startsWith("VAGRANT_") && !["CURL_HOME", "CINC_ACCEPTANCE_SSH_HOST"].includes(key)));
  return { ...env, VAGRANT_CHECKPOINT_DISABLE: "1", CHECKPOINT_DISABLE: "1", VAGRANT_NO_COLOR: "1" };
}

async function prepareBentoFixture(bento, box, archive) {
  const buildArchitecture = "aarch64";
  const fixture = join(bento, "builds", "testing_passed", buildArchitecture);
  const metadata = join(fixture, "cinc-acceptance._metadata.json");
  await mkdir(fixture, { recursive: true });
  await copyFile(archive, join(fixture, "cinc-acceptance.box"));
  await writeFile(metadata, JSON.stringify({
    name: `${box}-${buildArchitecture}`, box_basename: box, version, arch: buildArchitecture,
    packer: "existing Bento build", vagrant: "stock client",
    providers: [{ name: provider, file: "cinc-acceptance.box", version: "existing Bento build" }],
  }));
  return metadata;
}

async function checksum(path) {
  const sha256 = createHash("sha256");
  for await (const chunk of createReadStream(path)) sha256.update(chunk);
  return sha256.digest("hex");
}

async function copyProviderPlugin(target) {
  const source = process.env.VAGRANT_HOME || join(homedir(), ".vagrant.d");
  const configuration = JSON.parse(await readFile(join(source, "plugins.json"), "utf8"));
  const parallels = configuration.installed?.["vagrant-parallels"];
  assert.ok(parallels, "Install vagrant-parallels in your Vagrant home before running the boot check");
  configuration.installed = { "vagrant-parallels": parallels };
  await writeFile(join(target, "plugins.json"), JSON.stringify(configuration));
  await cp(join(source, "gems"), join(target, "gems"), { recursive: true });
}

async function checkGuest(t, command, work, boxName, runId, env, keepRecoveryState) {
  const guest = join(work, "guest");
  const vm = `cinc-acceptance-${runId}`;
  await mkdir(guest);
  await writeFile(join(guest, "Vagrantfile"), `
Vagrant.configure("2") do |config|
  config.vm.box = "${boxName}"
  config.vm.box_version = "${version}"
  config.vm.box_check_update = false
  config.vm.synced_folder ".", "/vagrant", disabled: true
  config.vm.boot_timeout = 60
  if ENV["CINC_ACCEPTANCE_SSH_HOST"]
    config.ssh.host = ENV.fetch("CINC_ACCEPTANCE_SSH_HOST")
    config.ssh.port = 22
  end
  config.vm.provider "parallels" do |parallels|
    parallels.name = "${vm}"
  end
end
`);
  const vagrant = (...args) => command("vagrant", args, { cwd: guest, env });
  const machines = async () => (await command("prlctl", ["list", "-a", "-o", "name", "-H"])).split("\n");
  assert.ok(!(await machines()).includes(vm), "The VM name must be unused");
  t.after(async () => {
    try {
      await vagrant("destroy", "-f");
      assert.ok(!(await machines()).includes(vm), `Vagrant must remove the acceptance VM ${vm}`);
    } catch (cause) {
      keepRecoveryState();
      throw new Error(`Could not confirm removal of ${vm}. Vagrant recovery state is in ${work}`, { cause });
    }
  });
  try {
    await vagrant("up", "--provider", provider, "--no-provision");
  } catch (error) {
    const scope = process.env.BOX_ACCEPTANCE_PARALLELS_SSH_INTERFACE;
    if (!scope) throw error;
    const addresses = await command("prlctl", ["exec", vm, "ip", "-6", "-o", "addr", "show", "scope", "link"]);
    const address = addresses.match(/\binet6\s+([a-f\d:]+)\/\d+\b/i)?.[1];
    if (!address) throw error;
    env.CINC_ACCEPTANCE_SSH_HOST = `${address}%${scope}`;
    t.diagnostic("Using the configured scoped IPv6 interface for guest SSH");
  }
  const state = await vagrant("status", "--machine-readable");
  assert.match(state, /,state,running/);
  const identity = await vagrant("ssh", "-c",
    'set -e; . /etc/os-release; printf "%s %s %s\\n" "$ID" "$VERSION_ID" "$(uname -m)"',
    "--", "-oConnectTimeout=120", "-oBatchMode=yes");
  assert.match(identity, /\bubuntu 24\.04 aarch64\b/);
}
