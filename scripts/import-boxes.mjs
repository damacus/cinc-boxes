import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const component = "[a-z0-9][a-z0-9._-]{0,79}";
const names = new RegExp(`^${component}/${component}$`);
const values = new RegExp(`^${component}$`);
const versions = /^\d{1,9}\.\d{1,9}\.\d{1,9}$/;
const checksumLengths = { md5: 32, sha1: 40, sha256: 64, sha512: 128 };

async function api(origin, token, route, method = "GET", payload) {
  const headers = { Authorization: `Bearer ${token}` };
  const options = { method, headers, redirect: "error" };
  if (payload?.stream) {
    Object.assign(headers, { "Content-Type": "application/octet-stream", "Content-Length": String(payload.length) });
    Object.assign(options, { body: payload.stream, duplex: "half" });
  } else if (payload !== undefined) {
    headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(payload);
  }
  const response = await fetch(new URL(route, origin), options);
  const body = await response.json();
  if (!response.ok) throw Object.assign(new Error(body.error || `Request failed (${response.status})`), { status: response.status });
  return body;
}

export async function verifyVariant(record) {
  if (!names.test(record.name) || !versions.test(record.version) || !values.test(record.provider)
      || !values.test(record.architecture) || typeof record.file !== "string" || !record.file.endsWith(".box")) {
    throw new Error("An exact namespace/name, version, provider, architecture, and .box file are required.");
  }
  const sourceUrl = record.source_url ? new URL(record.source_url) : null;
  const attested = /^sha256:[a-f0-9]{64}$/.test(record.attestation?.manifestDigest ?? "");
  if (sourceUrl ? (!["https:", "http:"].includes(sourceUrl.protocol) || sourceUrl.username || sourceUrl.password) : !attested) {
    throw new Error("Provide a trusted HTTP or HTTPS record establishing this variant's identity.");
  }
  const file = await stat(record.file);
  if (!file.isFile() || file.size < 1) throw new Error("The .box must be a non-empty file.");
  const expectedBytes = record.expected_bytes ?? record.bytes;
  if (expectedBytes != null && expectedBytes !== file.size) throw new Error("Archive size differs from the source record.");

  const algo = record.upstream_checksum_type?.toLowerCase();
  const expected = record.upstream_checksum?.toLowerCase();
  if (expected && (!Object.hasOwn(checksumLengths, algo) || expected.length !== checksumLengths[algo] || !/^[a-f0-9]+$/.test(expected))) {
    throw new Error("The upstream checksum record is invalid or unsupported.");
  }
  if (!expected && algo && algo !== "none") throw new Error("The upstream checksum record is incomplete.");
  const sha = createHash("sha256");
  const upstream = expected && algo !== "sha256" ? createHash(algo) : null;
  for await (const chunk of createReadStream(record.file)) {
    sha.update(chunk);
    upstream?.update(chunk);
  }
  const sha256 = sha.digest("hex");
  if (expected && (upstream?.digest("hex") ?? sha256) !== expected) throw new Error("Archive checksum differs from the source record.");
  if (record.sha256 != null && (typeof record.sha256 !== "string" || record.sha256.toLowerCase() !== sha256)) {
    throw new Error("Archive SHA-256 differs from the retained inventory checksum.");
  }
  return { bytes: file.size, sha256, checksumOrigin: expected && algo === "sha256" ? "upstream" : "local", sourceUrl: sourceUrl?.href ?? null };
}

async function createIfMissing(operation) {
  try { await operation(); } catch (error) { if (error.status !== 409) throw error; }
}

export async function importVariant({ origin, token, record, verified = undefined }) {
  const evidence = verified ?? await verifyVariant(record);
  const { name, version, provider, architecture, file } = record;
  const box = new URLSearchParams({ box: name });
  const release = new URLSearchParams({ box: name, version });
  await createIfMissing(() => api(origin, token, "/api/publish/boxes", "POST", {
    name, description: record.description || `Imported ${name} Vagrant box`,
  }));
  await createIfMissing(() => api(origin, token, `/api/publish/versions?${box}`, "POST", {
    version, notes: record.notes || "Imported historical release. Original box bytes preserved.",
  }));
  const upload = await api(origin, token, `/api/publish/uploads?${release}`, "POST", {
    provider, architecture, ...evidence, ...(record.attestation ? { attestation: record.attestation } : {}),
  });
  if (upload.state === "completed") return { ...upload, reused: true };

  const path = `/api/publish/uploads/${upload.id}`;
  if (upload.state === "open") {
    const received = new Set(upload.parts.map(part => part.partNumber));
    for (let start = 0, part = 1; start < evidence.bytes; start += upload.partSize, part++) {
      if (received.has(part)) continue;
      const end = Math.min(start + upload.partSize, evidence.bytes) - 1;
      await api(origin, token, `${path}/parts/${part}`, "PUT", {
        stream: createReadStream(file, { start, end }), length: end - start + 1,
      });
    }
  }
  return api(origin, token, `${path}/complete`, "POST");
}

export function publishRelease({ origin, token, name, version }) {
  return api(origin, token, `/api/publish/release?${new URLSearchParams({ box: name, version })}`, "POST");
}

async function retainedIdentity(entry, planDirectory) {
  let catalogue;
  if (entry.catalogue_file && basename(entry.catalogue_file) === entry.catalogue_file) {
    catalogue = JSON.parse(await readFile(resolve(planDirectory, entry.catalogue_file), "utf8"));
  } else if (entry.catalogue_url) {
    const url = new URL(entry.catalogue_url);
    if (url.protocol !== "https:" || url.username || url.password) throw new Error("Use an HTTPS catalogue record.");
    const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error(`Catalogue evidence is unavailable (HTTP ${response.status}).`);
    catalogue = await response.json();
  } else {
    throw new Error("Supply a retained catalogue_file or upstream catalogue_url establishing the variant's identity.");
  }
  const named = catalogue.tag || catalogue.name;
  const release = catalogue.versions?.find(item => item.version === entry.version);
  const provider = release?.providers?.find(item => item.name === entry.provider && item.architecture === entry.architecture);
  const advertisedUrl = provider?.download_url || provider?.url;
  if (named !== entry.name || !provider || !advertisedUrl || new URL(advertisedUrl).href !== new URL(entry.source_url).href) {
    throw new Error("The catalogue does not establish the supplied namespace, version, provider and architecture.");
  }

  const checksum = provider.checksum || null;
  const checksumType = provider.checksum_type || null;
  if ((entry.upstream_checksum && entry.upstream_checksum.toLowerCase() !== checksum?.toLowerCase()) ||
      (entry.upstream_checksum_type && entry.upstream_checksum_type !== checksumType)) {
    throw new Error("The supplied checksum record differs from the catalogue.");
  }
  return {
    ...entry, attestation: undefined, upstream_checksum: checksum, upstream_checksum_type: checksumType,
  };
}

async function main() {
  const { values: { plan, directory, origin, publish } } = parseArgs({ options: {
    plan: { type: "string" },
    directory: { type: "string" },
    origin: { type: "string" },
    publish: { type: "boolean" },
  } });
  if (!plan || !directory) throw new Error("Pass --plan <record JSON> and --directory <archive folder>. Add --origin and --publish to import and publish.");
  const token = process.env.BOX_IMPORT_TOKEN;
  if (publish && (!origin || !token)) throw new Error("Publishing requires --origin and BOX_IMPORT_TOKEN.");
  const records = JSON.parse(await readFile(plan, "utf8"));
  if (!Array.isArray(records)) throw new Error("The import plan must be an array.");
  const releases = new Map();
  const heldReleases = new Set();
  const held = [];
  for (const entry of records) {
    const releaseKey = `${entry?.name}@${entry?.version}`;
    const label = [entry?.name, entry?.version, entry?.provider, entry?.architecture].join(" ");
    try {
      if (typeof entry?.file !== "string" || basename(entry.file) !== entry.file) throw new Error("The plan must identify the file by its filename.");
      const documented = await retainedIdentity(entry, dirname(resolve(plan)));
      const record = { ...documented, file: resolve(directory, entry.file) };
      const verified = await verifyVariant(record);
      let status = "verified";
      if (publish) {
        const result = await importVariant({ origin, token, record, verified });
        status = result.reused ? "unchanged" : "staged";
        releases.set(releaseKey, record);
      }
      console.log(JSON.stringify({ status, variant: label, ...verified }));
    } catch (error) {
      held.push(label);
      heldReleases.add(releaseKey);
      console.error(JSON.stringify({ status: "held", variant: label, reason: error.message }));
    }
  }
  for (const [releaseKey, record] of releases) {
    if (heldReleases.has(releaseKey)) continue;
    try {
      await publishRelease({ origin, token, name: record.name, version: record.version });
      console.log(JSON.stringify({ status: "published", name: record.name, version: record.version }));
    } catch (error) {
      held.push(`${record.name}@${record.version}`);
      console.error(JSON.stringify({ status: "held", name: record.name, version: record.version, reason: error.message }));
    }
  }
  if (held.length) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
