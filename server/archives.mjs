import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

export function problem(status, message) {
  throw Object.assign(new Error(message), { status });
}

export async function inspectArchive(body, provider, architecture, executable) {
  const tar = spawn(executable, ["-xOf", "-", "--include", "metadata.json", "--include", "./metadata.json"], {
    stdio: ["pipe", "pipe", "ignore"],
  });
  const timer = setTimeout(() => tar.kill(), 30 * 60 * 1000).unref();
  const exited = new Promise((resolve, reject) => {
    tar.once("error", reject);
    tar.once("close", resolve);
  });
  const hash = createHash("sha256");
  let bytes = 0;
  let metadataText = "";
  tar.stdout.setEncoding("utf8");
  tar.stdout.on("data", chunk => {
    if (metadataText.length + chunk.length > 65536) {
      tar.kill();
      return;
    }
    metadataText += chunk;
  });
  const hashing = new Transform({
    transform(chunk, _encoding, callback) {
      hash.update(chunk);
      bytes += chunk.length;
      callback(null, chunk);
    },
  });
  let exitCode;
  try {
    [, exitCode] = await Promise.all([pipeline(body, hashing, tar.stdin), exited]);
  } catch (error) {
    if (error.code === "EPIPE" || error.code === "ERR_STREAM_PREMATURE_CLOSE") problem(422, "The box archive could not be read.");
    throw error;
  } finally {
    clearTimeout(timer);
    tar.kill();
  }
  if (exitCode !== 0) problem(422, "The box archive could not be read.");
  let metadata;
  try { metadata = JSON.parse(metadataText); } catch { problem(422, "The box archive must contain a root metadata.json."); }
  if (metadata?.provider !== provider) problem(422, "The box metadata does not match the selected provider.");
  const metadataArchitecture = { x86_64: "amd64", aarch64: "arm64" }[metadata.architecture] || metadata.architecture;
  if (metadataArchitecture && metadataArchitecture !== architecture) problem(422, "The box metadata does not match the selected architecture.");
  return { bytes, sha256: hash.digest("hex") };
}
