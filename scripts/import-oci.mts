import { execFile, spawn } from "node:child_process";
import { createHash, createPublicKey } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { parseArgs, promisify } from "node:util";
import { importVariant, publishRelease } from "./import-boxes.mts";
import { errorMessage, isList, recordFields } from "./input.mts";

const exec = promisify(execFile);
const artifactType = "application/vnd.cinc.vagrant.box.v1";
const predicateType = "https://cinc.sh/attestations/vagrant-box/v1";
const manifestType = "application/vnd.oci.image.manifest.v1+json";
const emptyConfigDigest = "sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a";
const pinnedDigest = /^sha256:[0-9a-f]{64}$/;
const component = "[a-z0-9][a-z0-9._-]{0,79}";
const boxName = new RegExp(`^${component}/${component}$`);
const facet = new RegExp(`^${component}$`);
const versionFormat = /^\d{1,9}\.\d{1,9}\.\d{1,9}$/;
const registryTarget = /^(?<registry>[a-z0-9][a-z0-9.-]*(?::\d+)?|\[[0-9a-f:]+\](?::\d+)?)\/(?<repository>[a-z0-9][a-z0-9._/-]*)@(?<digest>sha256:[0-9a-f]{64})$/;
const boxLimit = 32 * 1024 ** 3;
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

interface TargetOptions {
  reference?: string;
  layout?: string;
  digest?: string;
}

interface Target {
  name: string;
  digest: string;
  flags: string[];
  sourceUrl: string | null;
}

interface Layer {
  digest: string;
  size: number;
}

interface Identity {
  name: string;
  version: string;
  provider: string;
  architecture: string;
}

interface FetchContext {
  target: Target;
  layer: Layer;
  environment: NodeJS.ProcessEnv;
}

interface AttestationOptions extends FetchContext {
  bundle: string;
  key: string;
  offlineKey?: boolean;
  manifest: string;
  identity: Identity;
  temporary: string;
}

async function targetFromOptions({ reference, layout, digest }: TargetOptions): Promise<Target> {
  if (reference && !layout && !digest) {
    const { registry, repository, digest } = registryTarget.exec(reference)?.groups ?? {};
    if (!registry || !repository || !digest || repository.split("/").some(part => !/^[a-z0-9][a-z0-9._-]*$/.test(part))) {
      throw new Error("Use an OCI registry reference pinned to a lowercase SHA-256 digest.");
    }
    return {
      name: `${registry}/${repository}`, digest, flags: [],
      sourceUrl: new URL(`https://${registry}/v2/${repository}/manifests/${digest}`).href,
    };
  }
  if (layout && !reference && digest && pinnedDigest.test(digest)) {
    return { name: await realpath(layout), digest, flags: ["--oci-layout"], sourceUrl: null };
  }
  throw new Error("Provide a digest-pinned --reference, or --layout together with a SHA-256 --digest.");
}

async function smallFile(path: string, limit: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size < 1 || info.size > limit) throw new Error("Expected a small, regular OCI verification file.");
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset);
      if (!bytesRead) throw new Error("OCI verification file changed while reading.");
      offset += bytesRead;
    }
    return bytes;
  } finally {
    await file.close();
  }
}

function selectedLayer(rawManifest: unknown): Layer {
  const manifest = recordFields(rawManifest);
  const config = recordFields(manifest.config);
  const layers = isList(manifest.layers) ? manifest.layers : [];
  const layer = recordFields(layers[0]);
  if (manifest.schemaVersion !== 2 || manifest.mediaType !== manifestType || manifest.artifactType !== artifactType ||
      config.mediaType !== "application/vnd.oci.empty.v1+json" || config.digest !== emptyConfigDigest || config.size !== 2 ||
      (config.data !== undefined && config.data !== "e30=") ||
      layers.length !== 1 || layer.mediaType !== artifactType || typeof layer.digest !== "string" || !pinnedDigest.test(layer.digest) ||
      typeof layer.size !== "number" || !Number.isSafeInteger(layer.size) || layer.size < 1 || layer.size > boxLimit) {
    throw new Error("Expected one Cinc Vagrant .box layer with an empty OCI config and a pinned SHA-256 and size.");
  }
  return { digest: layer.digest, size: layer.size };
}

async function verifyAttestation({ bundle, key, offlineKey, manifest, target, identity, layer, temporary, environment }: AttestationOptions) {
  const bundleBytes = await smallFile(bundle, 256 * 1024);
  const publicKey = await smallFile(key, 16 * 1024);
  const pemPath = join(temporary, "trusted.pub");
  const bundlePath = join(temporary, "attestation.sigstore.json");
  await Promise.all([writeFile(pemPath, publicKey), writeFile(bundlePath, bundleBytes)]);
  const flags = [
    "verify-blob-attestation", "--bundle", bundlePath, "--type", predicateType, "--key", pemPath,
    ...(offlineKey ? ["--insecure-ignore-tlog"] : []), manifest,
  ];
  try {
    await exec(process.env.COSIGN_BINARY || "cosign", flags, { env: environment, timeout: 120000 });
  } catch (error) {
    const { stderr } = recordFields(error);
    throw new Error(`Attestation verification failed: ${(typeof stderr === "string" && stderr.trim()) || errorMessage(error)}`);
  }

  const bundleRecord = recordFields(JSON.parse(bundleBytes.toString("utf8")));
  const envelope = recordFields(bundleRecord.dsseEnvelope);
  if (envelope.payloadType !== "application/vnd.in-toto+json" || typeof envelope.payload !== "string") {
    throw new Error("The verified bundle must contain an in-toto envelope.");
  }
  const statement = recordFields(JSON.parse(Buffer.from(envelope.payload, "base64").toString("utf8")));
  const subject = isList(statement.subject) ? statement.subject : [];
  const digest = recordFields(recordFields(subject[0]).digest).sha256;
  if ((statement._type !== "https://in-toto.io/Statement/v0.1" && statement._type !== "https://in-toto.io/Statement/v1") ||
      statement.predicateType !== predicateType || subject.length !== 1 || `sha256:${digest}` !== target.digest) {
    throw new Error("The signed attestation subject must match the pinned OCI manifest.");
  }
  const signed = recordFields(statement.predicate);
  if (Object.entries(identity).some(([field, value]) => signed[field] !== value)) {
    throw new Error("The signed box identity does not match the requested variant.");
  }
  if (signed.bytes !== layer.size || `sha256:${signed.sha256}` !== layer.digest) {
    throw new Error("The signed box checksum or size does not match the OCI layer.");
  }
  const spki = createPublicKey(publicKey).export({ type: "spki", format: "der" });
  return {
    manifestDigest: target.digest, layerDigest: layer.digest, predicateType,
    bundleSha256: sha256(bundleBytes), signerFingerprint: sha256(spki),
  };
}

async function fetchBox({ target, layer, destination, environment }: FetchContext & { destination: string }) {
  const child = spawn(process.env.ORAS_BINARY || "oras", [
    "blob", "fetch", ...target.flags, "--output", "-", `${target.name}@${layer.digest}`,
  ], { env: environment, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk).slice(-4096); });
  const closed = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`OCI box fetch failed: ${stderr.trim() || signal || code}`));
    });
  });
  const hash = createHash("sha256");
  let received = 0;
  const check = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.length;
      if (received > layer.size) return callback(new Error("OCI box exceeded the attested size."));
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  const copying = pipeline(child.stdout, check, createWriteStream(destination, { flags: "wx", mode: 0o600 }));
  try {
    await Promise.all([closed, copying]);
  } catch (error) {
    child.kill();
    await Promise.allSettled([closed, copying]);
    throw error;
  }
  if (received !== layer.size || `sha256:${hash.digest("hex")}` !== layer.digest) {
    throw new Error("OCI box bytes do not match the attested size and SHA-256.");
  }
}

async function main() {
  const string = { type: "string" } as const;
  const { values } = parseArgs({ options: {
    reference: string, layout: string, digest: string, origin: string, bundle: string, key: string,
    name: string, version: string, provider: string, architecture: string, description: string,
    "offline-key": { type: "boolean" }, publish: { type: "boolean" },
  } });
  const { name, version, provider, architecture, description, bundle, key, origin, publish } = values;
  const { BOX_IMPORT_TOKEN: token, ...environment } = process.env;
  if (!origin || !token || !bundle || !key) {
    throw new Error("Provide --origin, BOX_IMPORT_TOKEN, --bundle and the trusted --key file.");
  }
  if (!name || !version || !provider || !architecture ||
      !boxName.test(name) || !versionFormat.test(version) || !facet.test(provider) || !facet.test(architecture)) {
    throw new Error("Provide an exact --name, --version, --provider and --architecture.");
  }
  const target = await targetFromOptions(values);
  const identity = { name, version, provider, architecture };
  const temporary = await mkdtemp(join(tmpdir(), "cinc-oci-import-"));
  try {
    const manifest = join(temporary, "manifest.json");
    await exec(process.env.ORAS_BINARY || "oras", [
      "manifest", "fetch", ...target.flags, "--output", manifest, `${target.name}@${target.digest}`,
    ], { env: environment, timeout: 120000 });
    const rawManifest = await smallFile(manifest, 1024 * 1024);
    if (`sha256:${sha256(rawManifest)}` !== target.digest) throw new Error("Fetched manifest did not match the pinned OCI digest.");
    const layer = selectedLayer(JSON.parse(rawManifest.toString("utf8")));
    const attestation = await verifyAttestation({
      bundle, key, offlineKey: values["offline-key"], manifest, target, identity, layer, temporary, environment,
    });

    const file = join(temporary, "artifact.box");
    await fetchBox({ target, layer, destination: file, environment });
    const digest = layer.digest.slice("sha256:".length);
    const record = {
      ...identity, file, description, source_url: target.sourceUrl, expected_bytes: layer.size,
      upstream_checksum: digest, upstream_checksum_type: "sha256", attestation,
    };
    const verified = { bytes: layer.size, sha256: digest, checksumOrigin: "upstream" as const, sourceUrl: target.sourceUrl };
    const result = recordFields(await importVariant({ origin, token, record, verified }));
    if (publish) await publishRelease({ origin, token, name, version });
    console.log(JSON.stringify({ ...identity, state: publish ? "published" : result.state, sha256: digest, attestation }));
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

void main().catch((error: unknown) => { console.error(errorMessage(error)); process.exitCode = 1; });
