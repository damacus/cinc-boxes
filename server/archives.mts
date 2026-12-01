import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { Transform } from "node:stream";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function problem(status: number, message: string): never {
  throw new HttpError(status, message);
}

export async function inspectArchive(body: Readable, provider: string, architecture: string, executable: string) {
  const tar = spawn(executable, ["-xOf", "-", "--include", "metadata.json", "--include", "./metadata.json"], {
    stdio: ["pipe", "pipe", "ignore"],
  });
  const timer = setTimeout(() => tar.kill(), 30 * 60 * 1000).unref();
  const exited = new Promise<number | null>((resolve, reject) => {
    tar.once("error", reject);
    tar.once("close", resolve);
  });
  const hash = createHash("sha256");
  let bytes = 0;
  let metadataText = "";
  tar.stdout.setEncoding("utf8");
  tar.stdout.on("data", (chunk: string) => {
    if (metadataText.length + chunk.length > 65536) {
      tar.kill();
      return;
    }
    metadataText += chunk;
  });
  const hashing = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      hash.update(chunk);
      bytes += chunk.length;
      callback(null, chunk);
    },
  });
  let exitCode: number | null;
  try {
    [, exitCode] = await Promise.all([pipeline(body, hashing, tar.stdin), exited]);
  } catch (error) {
    if (error instanceof Error && "code" in error && (error.code === "EPIPE" || error.code === "ERR_STREAM_PREMATURE_CLOSE")) {
      problem(422, "The box archive could not be read.");
    }
    throw error;
  } finally {
    clearTimeout(timer);
    tar.kill();
  }
  if (exitCode !== 0) problem(422, "The box archive could not be read.");
  let metadata: unknown;
  try { metadata = JSON.parse(metadataText); } catch { problem(422, "The box archive must contain a root metadata.json."); }
  if (!metadata || typeof metadata !== "object" || !("provider" in metadata) || metadata.provider !== provider) {
    problem(422, "The box metadata does not match the selected provider.");
  }
  const declaredArchitecture = "architecture" in metadata ? metadata.architecture : undefined;
  const metadataArchitecture = declaredArchitecture === "x86_64" ? "amd64"
    : declaredArchitecture === "aarch64" ? "arm64" : declaredArchitecture;
  if (metadataArchitecture && metadataArchitecture !== architecture) problem(422, "The box metadata does not match the selected architecture.");
  return { bytes, sha256: hash.digest("hex") };
}
