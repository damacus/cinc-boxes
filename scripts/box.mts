import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { z } from "zod";
import { architectures, providers } from "../src/catalog.ts";

const usage = `node scripts/box.mts doctor|lock --box namespace/name --provider NAME --arch ARCH [--version X.Y.Z]
node scripts/box.mts verify [--archive PATH]
lock and verify accept --file PATH (default box.lock.json). Set VAGRANT_SERVER_URL first.`;
const version = z.string().regex(/^\d{1,9}\.\d{1,9}\.\d{1,9}$/);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const selection = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,79}\/[a-z0-9][a-z0-9._-]{0,79}$/),
  provider: z.enum(Object.keys(providers)),
  architecture: z.enum(architectures),
  version: version.optional(),
});
const lockSchema = selection.extend({ origin: z.string(), version, sha256 }).strict();
type Lock = z.infer<typeof lockSchema>;
const metadata = z.object({
  name: z.string(),
  versions: z.array(z.object({
    version, status: z.string(),
    providers: z.array(z.object({
      name: z.string(), architecture: z.string(), url: z.string(),
      checksum_type: z.literal("sha256"), checksum: sha256,
    })),
  })),
});

// Report only our own diagnostics. Parser and network errors can include secrets.
class Diagnostic extends Error {}
function fail(message: string): never { throw new Diagnostic(message); }

function registry() {
  const hint = "Set VAGRANT_SERVER_URL to a trusted HTTPS origin (HTTP only for loopback).";
  const raw = process.env.VAGRANT_SERVER_URL;
  if (!raw || !URL.canParse(raw)) fail(hint);
  const url = new URL(raw);
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.href !== url.origin + "/" || (url.protocol !== "https:" && !(local && url.protocol === "http:"))) fail(hint);
  return url.origin;
}

async function request(url: string, method: "GET" | "HEAD") {
  const token = process.env.VAGRANT_CLOUD_TOKEN;
  const step = method === "GET" ? "Metadata" : "Archive HEAD";
  const response = await fetch(url, {
    method, redirect: "manual", signal: AbortSignal.timeout(10000),
    headers: token ? { Authorization: "Bearer " + token } : {},
  }).catch(() => fail(step + " unreachable. Check VAGRANT_SERVER_URL, network and TLS."));
  if (response.status === 401 || response.status === 403) {
    fail(step + " denied. Set VAGRANT_CLOUD_TOKEN to a valid download token with namespace access.");
  }
  if (response.status !== 200) fail(step + " HTTP " + response.status + ". Check the registry origin and published release. Redirects are refused.");
  return response;
}

async function resolveBox(origin: string, target: z.infer<typeof selection>): Promise<Lock> {
  const { name, provider, architecture } = target;
  const response = await request(origin + "/metadata/" + name + ".json", "GET");
  const parsed = metadata.safeParse(await response.json().catch(() => null));
  if (!parsed.success || parsed.data.name !== name) fail("Invalid box metadata. Check the name and published SHA-256 checksums.");
  const matches = parsed.data.versions
    .filter(item => item.status === "active" && (!target.version || item.version === target.version))
    .flatMap(item => item.providers.filter(p => p.name === provider && p.architecture === architecture)
      .map(p => ({ version: item.version, artifact: p })))
    .sort((a, b) => b.version.localeCompare(a.version, "en", { numeric: true }));
  if (!matches.length) fail("No active matching variant. Check --version, --provider and --arch in the catalogue.");
  const { version, artifact } = matches[0];
  if (matches[1]?.version === version) fail("Duplicate variant. Check registry metadata.");
  const path = [name, version, provider, architecture, artifact.checksum].join("/");
  const url = origin + "/artifacts/" + path + ".box";
  if (artifact.url !== url) fail("Unexpected archive URL. Check registry origin and variant path before retrying.");
  const head = await request(url, "HEAD");
  const etag = head.headers.get("etag");
  if (etag && etag !== '"' + artifact.checksum + '"') fail("Archive ETag differs from metadata. Check the published SHA-256.");
  return { origin, name, version, provider, architecture, sha256: artifact.checksum };
}

async function checkProject(pin: Lock) {
  const expected: Record<string, string> = {
    box: pin.name, provider: pin.provider, box_architecture: pin.architecture, box_arch: pin.architecture,
    box_version: pin.version, box_url: pin.origin + "/metadata/" + pin.name + ".json",
  };
  let found = false;
  for (const file of ["Vagrantfile", "kitchen.yml", ".kitchen.yml"]) {
    const source = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") fail("Check read permissions for " + file);
    });
    if (source === undefined) continue;
    found = true;
    let box = false;
    for (const line of source.split(/\r?\n/)) {
      const match = file === "Vagrantfile"
        ? /^\s*\w+\.vm\.(box|box_url|box_version|box_architecture|provider)\b\s*=?\s*(.*)$/.exec(line)
        : /^\s*(box|box_url|box_version|box_arch|provider):\s*(.*)$/.exec(line);
      if (!match) continue;
      const [, field, value] = match;
      const setting = file === "Vagrantfile" && field === "provider"
        ? value.replace(/\s+do(?:\s*\|\s*\w+\s*\|)?\s*(?:#.*)?$/, "")
        : value;
      const literal = /^(['"])(.*?)\1\s*(?:#.*)?$/.exec(setting)?.[2]
        ?? (file !== "Vagrantfile" ? /^(\S+)\s*(?:#.*)?$/.exec(value)?.[1] : undefined);
      if (literal !== expected[field]) fail(file + " " + field + " differs or is dynamic. Check against the catalogue configuration.");
      if (field === "box") box = true;
    }
    if (!box) fail("Cannot confirm " + file + " box. Use a literal box name from the catalogue.");
    console.log(file + " literal settings match.");
  }
  if (!found) console.log("Project check skipped. Run from a directory containing Vagrantfile or kitchen.yml.");
}

async function verify(origin: string, file: string, archive?: string) {
  const data: unknown = await readFile(file, "utf8").then(text => JSON.parse(text) as unknown).catch(() => null);
  const parsed = lockSchema.safeParse(data);
  if (!parsed.success) fail("Invalid or unreadable lock. Check --file and restore the reviewed lock.");
  const pin = parsed.data;
  if (pin.origin !== origin) fail("Registry differs from lock. Check VAGRANT_SERVER_URL.");
  const current = await resolveBox(origin, pin);
  if (current.sha256 !== pin.sha256) fail("Registry SHA-256 differs from lock. Investigate the changed release.");
  if (archive) {
    const hash = createHash("sha256");
    try {
      for await (const chunk of createReadStream(archive)) hash.update(chunk as Buffer);
    } catch { fail("Cannot read --archive. Check the local file."); }
    if (hash.digest("hex") !== pin.sha256) fail("Local SHA-256 differs from lock. Discard the archive and download again.");
  }
  console.log(archive ? "Registry and local archive match lock." : "Registry matches lock.");
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === "--help") return console.log(usage);
  if (!["doctor", "lock", "verify"].includes(command)) fail(usage);
  const option = { type: "string" } as const;
  const { values } = parseArgs({ args, options: {
    box: option, provider: option, arch: option, version: option, file: option, archive: option,
  } });
  const allowed = command === "verify" ? ["file", "archive"] : ["box", "provider", "arch", "version"];
  if (command === "lock") allowed.push("file");
  if (Object.entries(values).some(([key, value]) => !allowed.includes(key) || !value)) fail(usage);
  const origin = registry();
  const file = values.file ?? "box.lock.json";
  if (command === "verify") return verify(origin, file, values.archive);
  const target = selection.safeParse({ name: values.box, provider: values.provider, architecture: values.arch, version: values.version });
  if (!target.success) fail("Check the box, provider, architecture and version in the catalogue.\n" + usage);
  const pin = await resolveBox(origin, target.data);
  if (command === "doctor") {
    console.log("Metadata and archive HEAD accessible. Compatible registry variant " + pin.version);
    return checkProject(pin);
  }
  await writeFile(file, JSON.stringify(pin, null, 2) + "\n", { flag: "wx" })
    .catch(() => fail("Cannot create lock. Check permissions or choose a new --file to avoid overwriting."));
  console.log("Locked " + pin.version);
}

main().catch((error: unknown) => {
  console.error(error instanceof Diagnostic ? error.message : usage);
  process.exitCode = 1;
});
