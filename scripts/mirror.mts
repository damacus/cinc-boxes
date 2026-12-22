import { createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { z } from "zod";
import { architectures, providers } from "../src/catalog.ts";
import { importVariant, publishRelease, verifyVariant } from "./import-boxes.mts";

const usage = "Use --origin https://private.example --box namespace/name [--box ...] [--dry-run | --publish]. Set VAGRANT_SERVER_URL and BOX_IMPORT_TOKEN.";
class Diagnostic extends Error {}
function fail(message: string): never { throw new Diagnostic(message); }

const namePattern = /^[a-z0-9][a-z0-9._-]{0,79}\/[a-z0-9][a-z0-9._-]{0,79}$/;
const version = z.string().regex(/^\d{1,9}\.\d{1,9}\.\d{1,9}$/);
const variant = z.object({
  provider: z.enum(Object.keys(providers)), architecture: z.enum(architectures),
  bytes: z.int().positive().max(32 * 1024 ** 3),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
type Variant = z.infer<typeof variant>;
const key = (v: Variant) => v.provider + "/" + v.architecture;
const release = z.object({
  version,
  variants: z.array(variant.extend({
    integrity: z.object({ ok: z.boolean() }).optional(),
  })).min(1).refine(items => new Set(items.map(key)).size === items.length),
});
const feed = z.object({
  schemaVersion: z.literal(1), name: z.string(), lifecycle: z.enum(["active", "deprecated", "retired"]),
  releases: z.array(release).refine(items => new Set(items.map(r => r.version)).size === items.length),
});
const inventory = z.array(z.object({
  name: z.string(), lifecycle: z.enum(["active", "deprecated", "retired"]), versions: z.array(z.object({
    version, notes: z.string(), revoked: z.boolean().optional(),
    state: z.enum(["draft", "published", "publishing"]), artifacts: z.array(variant),
  })),
}));
type Registry = { origin: string; token?: string };

function origin(raw?: string) {
  if (!raw || !URL.canParse(raw)) fail(usage);
  const url = new URL(raw);
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.href !== url.origin + "/" || (url.protocol !== "https:" && !(local && url.protocol === "http:"))) fail(usage);
  return url.origin;
}

async function read(registry: Registry, path: string, archive = false) {
  const response = await fetch(registry.origin + path, {
    headers: registry.token ? { Authorization: "Bearer " + registry.token } : {},
    redirect: "error", signal: AbortSignal.timeout(archive ? 3600000 : 30000),
  });
  if (response.status !== 200 && !(response.status === 404 && path.startsWith("/api/v1/catalogue/"))) {
    fail(path + " HTTP " + response.status + ". Check registry access.");
  }
  return response;
}

async function plan(source: Registry, target: Registry, name: string, warn = false) {
  const notes = "Mirrored from " + source.origin + "/api/v1/catalogue/" + name;
  const boxes = inventory.parse(await (await read(target, "/api/publish/boxes")).json());
  const destination = boxes.find(box => box.name === name);
  if (destination?.lifecycle === "retired") fail(name + " is retired at the destination. Review the private registry lifecycle.");
  const local = destination?.versions ?? [];
  const response = await read(source, "/api/v1/catalogue/" + name);
  const data = response.status === 404 ? { name, lifecycle: "retired", releases: [] } : feed.parse(await response.json());
  if (data.name !== name) fail(name + " catalogue identity mismatch.");
  const releases = data.releases.sort((a,b) => b.version.localeCompare(a.version, "en", { numeric: true }));
  const stale = local.filter(item => {
    if (item.revoked || item.notes !== notes) return false;
    const upstream = releases.find(r => r.version === item.version);
    return data.lifecycle === "retired" || !upstream || item.artifacts.some(v => !upstream.variants.some(u =>
      key(u) === key(v) && u.sha256 === v.sha256 && u.bytes === v.bytes && u.integrity?.ok !== false));
  });
  const exposed = stale.filter(item => item.state !== "draft");
  if (exposed.length) fail(name + " " + exposed.map(v => v.version).join(", ") +
    " missing, changed or unhealthy upstream. Review and revoke affected private releases before retrying.");
  const latest = releases[0];
  if (!latest || data.lifecycle !== "active") fail(name + " has no active public release. Check for deprecation or revocation.");
  for (const draft of stale) {
    if (draft.version === latest.version) fail(name + " " + draft.version + " draft conflicts with upstream. Inspect before retrying.");
    if (warn) console.warn(name, draft.version, "stale draft left unpublished. Review separately.");
  }
  const current = local.find(v => v.version === latest.version);
  if (current && (current.notes !== notes || current.revoked || current.state === "publishing")) {
    fail(name + " " + latest.version + " is unrelated, revoked or publishing. Inspect the private registry.");
  }
  if (latest.variants.some(v => v.integrity?.ok === false)) fail(name + " failed upstream integrity checks.");
  const variants = latest.variants.sort((a,b) => key(a).localeCompare(key(b)));
  const missing = variants.filter(v => !current?.artifacts.some(item => key(item) === key(v)));
  return { name, notes, version: latest.version, variants, missing, state: current?.state };
}

async function stage(source: Registry, item: Awaited<ReturnType<typeof plan>>, v: Variant, file: string) {
  const { name, version, notes } = item;
  const path = "/artifacts/" + [name, version, key(v), v.sha256].join("/") + ".box";
  const { body } = await read(source, path, true);
  if (!body) fail(name + " archive unavailable.");
  let bytes = 0;
  await pipeline(body, async function* (chunks) {
    for await (const chunk of chunks) {
      if (!(chunk instanceof Uint8Array) || (bytes += chunk.byteLength) > v.bytes) fail(name + " archive size mismatch.");
      yield chunk;
    }
  }, createWriteStream(file, { flags: "wx", mode: 0o600 }));
  const record = { name, version, notes, file, provider: v.provider, architecture: v.architecture,
    source_url: source.origin + path, expected_bytes: v.bytes, upstream_checksum_type: "sha256", upstream_checksum: v.sha256 };
  const verified = await verifyVariant(record).catch(() => fail(name + " " + key(v) + " archive size or SHA-256 mismatch."));
  return { record, verified };
}

export async function mirror(args: string[], env: NodeJS.ProcessEnv) {
  const { values } = parseArgs({ args, options: {
    origin: { type: "string" }, box: { type: "string", multiple: true },
    publish: { type: "boolean" }, "dry-run": { type: "boolean" },
  } });
  const source = { origin: origin(env.VAGRANT_SERVER_URL), token: env.VAGRANT_CLOUD_TOKEN };
  const token = env.BOX_IMPORT_TOKEN;
  const names = new Set(values.box);
  const destination = origin(values.origin);
  if (!token || source.origin === destination || !names.size || (values.publish && values["dry-run"]) ||
      [...names].some(name => !namePattern.test(name))) fail(usage);
  const target = { origin: destination, token };
  const plans = [];
  for (const name of names) plans.push(await plan(source, target, name, true));
  for (const item of plans) {
    const { name, version, missing } = item;
    const published = item.state === "published";
    const label = name + " " + version;
    if (published && !missing.length) { console.log(label, "unchanged"); continue; }
    if (!values.publish) { console.log(label, "would publish after downloading", missing.length, "variants"); continue; }
    const directory = await mkdtemp(join(tmpdir(), "cinc-mirror-"));
    try {
      const staged = [];
      for (const v of missing) staged.push(await stage(source, item, v, join(directory, staged.length + ".box")));
      // Completed appends can go live during registry maintenance, before publishRelease.
      if (!isDeepStrictEqual(item, await plan(source, target, name))) {
        fail(label + " changed while staging. Retry with a fresh plan.");
      }
      for (const upload of staged) await importVariant({ ...target, ...upload, appendVariant: published });
      const checked = await plan(source, target, name);
      if (checked.version !== version || checked.missing.length || !isDeepStrictEqual(checked.variants, item.variants)) {
        fail(label + " changed or incomplete. Inspect before retrying.");
      }
      await publishRelease({ ...target, name, version });
      console.log(label, "published");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

if (import.meta.main) mirror(process.argv.slice(2), process.env).catch((error: unknown) => {
  console.error(error instanceof Diagnostic ? error.message : "Mirror failed. Check arguments, catalogue, credentials and connectivity. " + usage);
  process.exitCode = 1;
});
