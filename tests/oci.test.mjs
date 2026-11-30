import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { chmod, readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../scripts/import-oci.mjs", import.meta.url));
const fixtureMediaType = "application/vnd.cinc.vagrant.box.v1";
const predicateType = "https://cinc.sh/attestations/vagrant-box/v1";
const token = "anonymous-disposable-test-token";
const identity = {
  name: "example/ubuntu", version: "202510.26.0", provider: "parallels", architecture: "arm64",
};
const box = Buffer.from("An unmodified example box layer.");
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

async function writeAttestation(root, manifestDigest, predicate, { wrongKey = false } = {}) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spki = publicKey.export({ type: "spki", format: "der" });
  const key = wrongKey ? generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey : publicKey;
  await writeFile(join(root, "key.pub"), key.export({ type: "spki", format: "pem" }));
  const payloadType = "application/vnd.in-toto+json";
  const payload = Buffer.from(JSON.stringify({
    _type: "https://in-toto.io/Statement/v1",
    subject: [{ name: "manifest.json", digest: { sha256: manifestDigest } }],
    predicateType,
    predicate,
  }));
  const pae = Buffer.concat([Buffer.from(`DSSEv1 ${payloadType.length} ${payloadType} ${payload.length} `), payload]);
  await writeFile(join(root, "bundle.json"), JSON.stringify({
    mediaType: "application/vnd.dev.sigstore.bundle.v0.3+json",
    verificationMaterial: { publicKey: { hint: Buffer.from(sha256(spki), "hex").toString("base64") }, tlogEntries: [] },
    dsseEnvelope: {
      payload: payload.toString("base64"), payloadType,
      signatures: [{ sig: sign("sha256", pae, privateKey).toString("base64"), keyid: "" }],
    },
  }));
  return sha256(spki);
}

test("OCI layout ingestion verifies the pinned manifest and signed identity before streaming the original box to the common importer", { skip: !process.env.BOX_TEST_OCI }, async t => {
  const root = await mkdtemp(join(tmpdir(), "cinc-boxes-oci-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "guest.box"), box);
  await exec("oras", ["push", "--oci-layout", "layout:guest", "--artifact-type", fixtureMediaType, `guest.box:${fixtureMediaType}`], { cwd: root });
  const index = JSON.parse(await readFile(join(root, "layout", "index.json")));
  const manifest = index.manifests[0].digest;
  const manifestHash = manifest.slice("sha256:".length);
  const data = { ...identity, bytes: box.length, sha256: sha256(box) };
  const signerFingerprint = await writeAttestation(root, manifestHash, data);

  const requests = [];
  const chunks = [];
  const errors = [];
  const endpoint = createServer(async (request, response) => {
    try {
      assert.equal(request.headers.authorization, `Bearer ${token}`);
      const url = new URL(request.url, "http://localhost");
      const payload = [];
      for await (const chunk of request) payload.push(chunk);
      const body = Buffer.concat(payload);
      requests.push([request.method, url.pathname, body]);
      let result = {};
      if (request.method === "PUT") chunks.push(body);
      if (url.pathname === "/api/publish/uploads") result = { id: "temporary", state: "open", parts: [], partSize: 8 };
      if (url.pathname.endsWith("/complete")) result = { state: "completed", sha256: data.sha256 };
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(result));
    } catch (error) {
      errors.push(error);
      response.writeHead(500, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "Unexpected test request" }));
    }
  });
  await new Promise(resolve => endpoint.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => endpoint.close(resolve)));
  const args = [
    cli, "--layout", join(root, "layout"), "--digest", manifest, "--bundle", join(root, "bundle.json"),
    "--key", join(root, "key.pub"), "--name", identity.name, "--version", identity.version,
    "--provider", identity.provider, "--architecture", identity.architecture,
    "--origin", `http://127.0.0.1:${endpoint.address().port}/`, "--offline-key",
  ];
  const env = { ...process.env, BOX_IMPORT_TOKEN: token };
  const { stdout } = await exec(process.execPath, args, { env });
  assert.equal(JSON.parse(stdout).state, "completed");
  assert.deepEqual(Buffer.concat(chunks), box);
  assert.deepEqual(errors, []);
  assert.ok(!requests.some(([, path]) => path === "/api/publish/release"));
  const [, , intake] = requests.find(([, path]) => path === "/api/publish/uploads");
  assert.deepEqual(JSON.parse(intake), {
    provider: identity.provider, architecture: identity.architecture, bytes: box.length, sha256: data.sha256,
    checksumOrigin: "upstream", sourceUrl: null,
    attestation: {
      manifestDigest: manifest, layerDigest: `sha256:${data.sha256}`, predicateType,
      bundleSha256: sha256(await readFile(join(root, "bundle.json"))), signerFingerprint,
    },
  });

  const count = requests.length;
  await writeAttestation(root, manifestHash, { ...data, architecture: "amd64" });
  await assert.rejects(exec(process.execPath, args, { env }), /signed box identity/i);
  await writeAttestation(root, manifestHash, data, { wrongKey: true });
  await assert.rejects(exec(process.execPath, args, { env }), /attestation verification failed/i);
  await writeAttestation(root, manifestHash, data);
  const archive = join(root, "layout", "blobs", "sha256", data.sha256);
  await chmod(archive, 0o600);
  await writeFile(archive, Buffer.alloc(box.length, 0x41));
  await assert.rejects(exec(process.execPath, args, { env }), /OCI box (bytes|fetch)/i);
  assert.equal(requests.length, count);
});
