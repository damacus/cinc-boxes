import { createHash } from "node:crypto";
import { createReadStream, type ReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { RequestInit as NodeRequestInit } from "undici-types";
import { errorMessage, isList, recordFields } from "./input.mts";

const component = "[a-z0-9][a-z0-9._-]{0,79}";
const names = new RegExp(`^${component}/${component}$`);
const values = new RegExp(`^${component}$`);
const versions = /^\d{1,9}\.\d{1,9}\.\d{1,9}$/;
const checksumLengths = { md5: 32, sha1: 40, sha256: 64, sha512: 128 };

interface Identity {
  name: string;
  version: string;
  provider: string;
  architecture: string;
}

interface VariantRecord extends Identity {
  file: string;
  source_url?: string | null;
  attestation?: { manifestDigest?: string; [field: string]: unknown };
  expected_bytes?: unknown;
  bytes?: unknown;
  upstream_checksum_type?: string | null;
  upstream_checksum?: string | null;
  sha256?: unknown;
  description?: unknown;
  notes?: unknown;
}

interface Verification {
  bytes: number;
  sha256: string;
  checksumOrigin: "upstream" | "local";
  sourceUrl: string | null;
}

interface Credentials {
  origin: string | URL;
  token: string;
}

type Payload = { stream: ReadStream; length: number } | { json: object };
type NodeFetch = (input: URL, init: NodeRequestInit) => Promise<Pick<Response, "ok" | "status" | "json">>;

async function api(origin: Credentials["origin"], token: string, route: string, method: string, payload?: Payload): Promise<unknown> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  const options: NodeRequestInit = { method, headers, redirect: "error" };
  if (payload && "stream" in payload) {
    headers["Content-Type"] = "application/octet-stream";
    headers["Content-Length"] = String(payload.length);
    options.body = payload.stream;
    options.duplex = "half";
  } else if (payload !== undefined) {
    headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(payload.json);
  }
  // This CLI runs in Node, whose fetch also accepts a Node stream as the body.
  const response = await (fetch as typeof fetch & NodeFetch)(new URL(route, origin), options);
  const body: unknown = await response.json();
  if (!response.ok) {
    if (body === null) throw new Error(`Invalid error response (${response.status}).`);
    const { error } = recordFields(body);
    throw Object.assign(new Error(error ? String(error) : `Request failed (${response.status})`), { status: response.status });
  }
  return body;
}

function isChecksumAlgorithm(value: string | undefined): value is keyof typeof checksumLengths {
  return value !== undefined && Object.hasOwn(checksumLengths, value);
}

export async function verifyVariant(record: VariantRecord): Promise<Verification> {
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
  if (expected && (!isChecksumAlgorithm(algo) || expected.length !== checksumLengths[algo] || !/^[a-f0-9]+$/.test(expected))) {
    throw new Error("The upstream checksum record is invalid or unsupported.");
  }
  if (!expected && algo && algo !== "none") throw new Error("The upstream checksum record is incomplete.");
  const sha = createHash("sha256");
  const upstream = expected && algo && algo !== "sha256" ? createHash(algo) : null;
  const content: AsyncIterable<unknown> = createReadStream(record.file);
  for await (const chunk of content) {
    if (!Buffer.isBuffer(chunk)) throw new Error("Expected archive bytes.");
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

async function createIfMissing(operation: () => Promise<unknown>) {
  try { await operation(); } catch (error) {
    if (!(error instanceof Error) || !("status" in error) || error.status !== 409) throw error;
  }
}

export async function importVariant({ origin, token, record, verified, appendVariant = false }: Credentials & { record: VariantRecord; appendVariant?: boolean; verified?: Verification }) {
  const evidence = verified ?? await verifyVariant(record);
  const { name, version, provider, architecture, file } = record;
  const box = new URLSearchParams({ box: name });
  const release = new URLSearchParams({ box: name, version });
  await createIfMissing(() => api(origin, token, "/api/publish/boxes", "POST", { json: {
    name, description: record.description || `Imported ${name} Vagrant box`,
  } }));
  await createIfMissing(() => api(origin, token, `/api/publish/versions?${box}`, "POST", { json: {
    version, notes: record.notes || "Imported historical release. Original box bytes preserved.",
  } }));
  const upload = recordFields(await api(origin, token, `/api/publish/uploads?${release}`, "POST", { json: {
    provider, architecture, ...(appendVariant ? { appendVariant } : {}), ...evidence, ...(record.attestation ? { attestation: record.attestation } : {}),
  } }));
  if (upload.state === "completed") return { ...upload, reused: true };

  if (typeof upload.id !== "string") throw new Error("The upload response is missing its session ID.");
  const path = `/api/publish/uploads/${upload.id}`;
  if (upload.state === "open") {
    const { parts, partSize } = upload;
    if (!isList(parts) || typeof partSize !== "number" || !Number.isSafeInteger(partSize) || partSize < 1) {
      throw new Error("The upload response is missing its part list or part size.");
    }
    const received = new Set(parts.map(part => {
      const { partNumber } = recordFields(part);
      if (typeof partNumber !== "number" || !Number.isSafeInteger(partNumber) || partNumber < 1) {
        throw new Error("The upload response contains an invalid part number.");
      }
      return partNumber;
    }));
    for (let start = 0, part = 1; start < evidence.bytes; start += partSize, part++) {
      if (received.has(part)) continue;
      const end = Math.min(start + partSize, evidence.bytes) - 1;
      await api(origin, token, `${path}/parts/${part}`, "PUT", {
        stream: createReadStream(file, { start, end }), length: end - start + 1,
      });
    }
  }
  const completion = await api(origin, token, `${path}/complete`, "POST");
  if (recordFields(completion).state !== "completed") throw new Error("The upload completion response did not confirm completion.");
  return completion;
}

export function publishRelease({ origin, token, name, version }: Credentials & Pick<Identity, "name" | "version">) {
  return api(origin, token, `/api/publish/release?${new URLSearchParams({ box: name, version })}`, "POST");
}

async function retainedIdentity(entry: Record<string, unknown>, planDirectory: string, file: string): Promise<VariantRecord> {
  const { name, version, provider, architecture, source_url, catalogue_file, catalogue_url } = entry;
  let rawCatalogue: unknown;
  if (typeof catalogue_file === "string" && catalogue_file && basename(catalogue_file) === catalogue_file) {
    rawCatalogue = JSON.parse(await readFile(resolve(planDirectory, catalogue_file), "utf8"));
  } else if (typeof catalogue_url === "string" && catalogue_url) {
    const url = new URL(catalogue_url);
    if (url.protocol !== "https:" || url.username || url.password) throw new Error("Use an HTTPS catalogue record.");
    const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error(`Catalogue evidence is unavailable (HTTP ${response.status}).`);
    rawCatalogue = await response.json();
  } else {
    throw new Error("Supply a retained catalogue_file or upstream catalogue_url establishing the variant's identity.");
  }
  const catalogue = recordFields(rawCatalogue);
  const named = catalogue.tag || catalogue.name;
  const releases = isList(catalogue.versions) ? catalogue.versions : [];
  const release = recordFields(releases.find(item => {
    if (item === null) throw new Error("The catalogue contains a null version entry.");
    return recordFields(item).version === version;
  }));
  const providers = isList(release.providers) ? release.providers : [];
  const retained = recordFields(providers.find(item => {
    if (item === null) throw new Error("The catalogue contains a null provider entry.");
    const variant = recordFields(item);
    return variant.name === provider && variant.architecture === architecture;
  }));
  const advertisedUrl = retained.download_url || retained.url;
  if (typeof name !== "string" || typeof version !== "string" || typeof provider !== "string" || typeof architecture !== "string" ||
      named !== name || typeof advertisedUrl !== "string" || !advertisedUrl ||
      typeof source_url !== "string" || new URL(advertisedUrl).href !== new URL(source_url).href) {
    throw new Error("The catalogue does not establish the supplied namespace, version, provider and architecture.");
  }

  const checksum = retained.checksum || null;
  const checksumType = retained.checksum_type || null;
  if ((checksum !== null && typeof checksum !== "string") || (checksumType !== null && typeof checksumType !== "string") ||
      (entry.upstream_checksum && (typeof entry.upstream_checksum !== "string" || entry.upstream_checksum.toLowerCase() !== checksum?.toLowerCase())) ||
      (entry.upstream_checksum_type && entry.upstream_checksum_type !== checksumType)) {
    throw new Error("The supplied checksum record differs from the catalogue.");
  }
  return {
    ...entry, name, version, provider, architecture, file, source_url,
    attestation: undefined, upstream_checksum: checksum, upstream_checksum_type: checksumType,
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
  const credentials = publish && origin && token ? { origin, token } : null;
  if (publish && !credentials) throw new Error("Publishing requires --origin and BOX_IMPORT_TOKEN.");
  const records: unknown = JSON.parse(await readFile(plan, "utf8"));
  if (!isList(records)) throw new Error("The import plan must be an array.");
  const releases = new Map<string, VariantRecord>();
  const heldReleases = new Set<string>();
  let held = false;
  for (const row of records) {
    const entry = recordFields(row);
    const releaseKey = `${entry.name}@${entry.version}`;
    const label = [entry.name, entry.version, entry.provider, entry.architecture].join(" ");
    try {
      if (typeof entry.file !== "string" || basename(entry.file) !== entry.file) throw new Error("The plan must identify the file by its filename.");
      const record = await retainedIdentity(entry, dirname(resolve(plan)), resolve(directory, entry.file));
      const verified = await verifyVariant(record);
      let status = "verified";
      if (credentials) {
        const result = recordFields(await importVariant({ ...credentials, record, verified }));
        status = result.reused ? "unchanged" : "staged";
        releases.set(releaseKey, record);
      }
      console.log(JSON.stringify({ status, variant: label, ...verified }));
    } catch (error) {
      held = true;
      heldReleases.add(releaseKey);
      console.error(JSON.stringify({ status: "held", variant: label, reason: errorMessage(error) }));
    }
  }
  for (const [releaseKey, record] of releases) {
    if (!credentials || heldReleases.has(releaseKey)) continue;
    try {
      await publishRelease({ ...credentials, name: record.name, version: record.version });
      console.log(JSON.stringify({ status: "published", name: record.name, version: record.version }));
    } catch (error) {
      held = true;
      console.error(JSON.stringify({ status: "held", name: record.name, version: record.version, reason: errorMessage(error) }));
    }
  }
  if (held) process.exitCode = 1;
}

export function run() {
  void main().catch((error: unknown) => { console.error(errorMessage(error)); process.exitCode = 1; });
}

if (import.meta.main) run();
