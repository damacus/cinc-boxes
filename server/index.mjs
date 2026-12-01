import { createServer } from "node:http";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { pipeline } from "node:stream/promises";
import { architectures, providers } from "../src/catalog.ts";
import { publishedDocs } from "../src/docs.ts";
import { openDatabase } from "./database.mjs";
import { createObjectStore } from "./object-store.mjs";
import { isVagrantPublishingPath } from "./vagrant-publishing.mjs";
import { problem } from "./archives.mjs";
import { artifactKey, metadataKey, provisionMaintainers, publishedArtifactKey, publishing } from "./publishing.mjs";

const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css",
  ".png": "image/png", ".woff2": "font/woff2", ".woff": "font/woff" };
const boxName = "[a-z0-9][a-z0-9._-]{0,79}/[a-z0-9][a-z0-9._-]{0,79}";
const uploadContentType = "application/octet-stream";
const archiveTimeoutMs = 35 * 60 * 1000;
const stockArchiveTimeoutMs = 24 * 60 * 60 * 1000;

function json(response, status, value) {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(value));
}

async function readJson(request) {
  if (request.headers["content-type"]?.split(";")[0] !== "application/json") problem(415, "Send JSON.");
  if (Number(request.headers["content-length"]) > 16384) problem(413, "Request is too large.");
  let text = "";
  for await (const chunk of request.setEncoding("utf8")) {
    text += chunk;
    if (text.length > 16384) problem(413, "Request is too large.");
  }
  let value;
  try { value = JSON.parse(text); } catch { problem(400, "Invalid JSON."); }
  if (!value || typeof value !== "object" || Array.isArray(value)) problem(400, "Send a JSON object.");
  return value;
}

function defaultArchitecture(artifacts, provider) {
  const candidates = artifacts.filter(artifact => artifact.provider === provider && artifact.defaultArchitecture !== false);
  return candidates.find(artifact => artifact.defaultArchitecture === true)
    ?? candidates.find(artifact => artifact.architecture === "amd64")
    ?? candidates.find(artifact => artifact.architecture === "arm64")
    ?? candidates[0];
}

function boxMetadata(box, origin) {
  return {
    name: box.name,
    description: box.description,
    versions: box.versions.map(version => ({
      version: version.version,
      status: "active",
      description: version.notes,
      providers: version.artifacts.map(artifact => ({
        name: artifact.provider,
        architecture: artifact.architecture,
        default_architecture: artifact === defaultArchitecture(version.artifacts, artifact.provider),
        url: new URL(artifact.path, origin).href,
        checksum_type: "sha256",
        checksum: artifact.sha256,
      })),
    })),
  };
}

function catalogueQuery(params) {
  const query = params.get("q")?.trim() || "";
  const selections = [...new Set(params.getAll("provider"))];
  const architecture = params.get("arch") || "";
  const sort = params.get("sort") || "recent";
  const page = Number(params.get("page") ?? 1);
  const limit = Number(params.get("limit") ?? 20);
  if (query.length > 200 || selections.some(provider => !Object.hasOwn(providers, provider))
      || (architecture && !architectures.includes(architecture)) || !["name", "recent"].includes(sort)
      || !Number.isSafeInteger(page) || page < 1 || page > 100000
      || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) problem(400, "Invalid catalogue search or page.");
  return { query, providers: selections, architecture, sort, page, limit };
}

async function artifactResponse(storage, request, response, checksum) {
  const published = await storage.readJson(publishedArtifactKey(checksum));
  if (!published) problem(404, "Artifact not found.");
  const common = {
    "Content-Type": uploadContentType,
    "Content-Disposition": `attachment; filename="${checksum}.box"`,
    "Cache-Control": "public, max-age=31536000, immutable",
    "Accept-Ranges": "bytes",
    ETag: `"${checksum}"`,
  };
  if (request.method === "HEAD") {
    response.writeHead(200, { ...common, "Content-Length": published.bytes }).end();
    return;
  }
  const suppliedRange = request.headers.range;
  const range = !request.headers["if-range"] || request.headers["if-range"] === common.ETag ? suppliedRange : undefined;
  if (range && !/^bytes=(?:\d+-\d*|-\d+)$/.test(range)) {
    response.writeHead(416, { "Content-Range": `bytes */${published.bytes}` }).end();
    return;
  }
  let object;
  try {
    object = await storage.open(artifactKey(checksum), range);
  } catch (error) {
    if (error.$metadata?.httpStatusCode !== 416) throw error;
    response.writeHead(416, { "Content-Range": `bytes */${published.bytes}` }).end();
    return;
  }
  if (!object) problem(503, "Published archive is temporarily unavailable.");
  response.writeHead(object.contentRange ? 206 : 200, {
    ...common, "Content-Length": object.bytes, ...(object.contentRange ? { "Content-Range": object.contentRange } : {}),
  });
  await pipeline(object.body, response);
}

async function staticResponse(client, request, response, { pathname }) {
  const appRoute = pathname === "/" || pathname === "/publish" || pathname.startsWith("/boxes/");
  const path = appRoute ? join(client, "index.html") : resolve(client, `.${pathname}`);
  if (!path.startsWith(`${client}/`)) problem(404, "File not found.");
  const file = await stat(path);
  if (!file.isFile()) problem(404, "File not found.");
  response.writeHead(200, { "Content-Type": types[extname(path)] || uploadContentType, "Content-Length": file.size });
  if (request.method === "HEAD") response.end();
  else await pipeline(createReadStream(path), response);
}

export function createRegistry(env = process.env, {
  requestBodyTimeoutMs = 120_000,
  archiveBodyTimeoutMs = archiveTimeoutMs,
  stockUploadTimeoutMs = stockArchiveTimeoutMs,
} = {}) {
  if (!env.DATABASE_URL) throw new Error("Set DATABASE_URL for Cinc Boxes.");
  const storage = createObjectStore(env);
  const client = resolve("dist/client");
  const publicOrigin = env.BOX_PUBLIC_ORIGIN ? new URL(env.BOX_PUBLIC_ORIGIN).origin : undefined;
  const uploadOrigin = env.BOX_UPLOAD_ORIGIN ? new URL(env.BOX_UPLOAD_ORIGIN).origin : publicOrigin;
  const tar = env.BOX_TAR || (process.platform === "darwin" ? "/usr/bin/tar" : "bsdtar");
  const metadata = new RegExp(`^/(?:api/v1/box|api/v2/vagrant)/(${boxName})$`);
  const explicitMetadata = new RegExp(`^/metadata/(${boxName})\\.json$`);
  const directBox = new RegExp(`^/api/catalogue/(${boxName})$`);
  let dbPromise;

  function database() {
    dbPromise ??= Promise.resolve(openDatabase(env.DATABASE_URL)).then(async db => {
      try {
        await provisionMaintainers(db, env.BOX_NAMESPACE_MAINTAINERS);
        return db;
      } catch (error) {
        await db.close();
        throw error;
      }
    }).catch(error => {
      dbPromise = undefined;
      throw error;
    });
    return dbPromise;
  }

  const publisher = publishing({ database, storage, tar });
  async function handle(request, response, context) {
    const origin = publicOrigin || `http://${request.headers.host}`;
    const url = new URL(request.url, origin);
    const { pathname } = url;
    if (pathname.startsWith("/api/publish/")) {
      if (request.method === "POST" && /^\/api\/publish\/uploads\/[^/]+\/complete$/.test(pathname)) {
        // Finalisation reads and verifies the full archive before returning JSON.
        response.setTimeout(archiveTimeoutMs);
      }
      const result = await publisher.route(request, url, readJson, context.allowArchive);
      return json(response, result.status, result.value);
    }
    if (isVagrantPublishingPath(pathname)) {
      context.stock = true;
      const result = await publisher.stockRoute(request, url, readJson, uploadOrigin || origin, context.allowArchive);
      return json(response, result.status, result.value);
    }
    if (!["GET", "HEAD"].includes(request.method)) problem(405, "Method not allowed.");
    if (pathname === "/health") return json(response, 200, { ok: true });
    if (pathname === "/api/catalogue") return json(response, 200, await (await database()).catalogue(catalogueQuery(url.searchParams)));

    const nativeMetadata = metadata.exec(pathname) || explicitMetadata.exec(pathname);
    const box = nativeMetadata || directBox.exec(pathname);
    if (box) {
      const snapshot = await storage.readJson(metadataKey(box[1]));
      if (!snapshot) problem(404, "Box not found.");
      return json(response, 200, nativeMetadata ? boxMetadata(snapshot, origin) : snapshot);
    }
    const artifact = /^\/artifacts\/([a-f0-9]{64})\.box$/.exec(pathname);
    if (artifact) return artifactResponse(storage, request, response, artifact[1]);
    if (pathname.startsWith("/api/")) problem(404, "API route not found.");
    if (pathname === "/docs" || pathname.startsWith("/docs/")) {
      const destination = new URL(publishedDocs);
      const path = pathname.slice("/docs".length).replace(/^\/+/, "");
      if (path) destination.pathname += path.endsWith("/") || extname(path) ? path : `${path}/`;
      destination.search = url.search;
      response.writeHead(308, { Location: destination.href }).end();
      return;
    }
    return staticResponse(client, request, response, url);
  }

  // Node's request timeout is server-wide. Use a per-request body deadline
  // so only a validated archive PUT can receive the longer window.
  const server = createServer({ requestTimeout: 0, headersTimeout: 60_000 }, (request, response) => {
    let bodyTimer;
    function limitBody(timeout, abortStockArchive = false) {
      clearTimeout(bodyTimer);
      bodyTimer = setTimeout(() => {
        if (request.complete) return;
        if (response.headersSent) return request.destroy();
        response.setHeader("Connection", "close");
        // End the admitted archive stream after delivering the error so that
        // its publisher can abandon staging and promptly release the Variant.
        if (abortStockArchive) response.once("finish", () => request.destroy());
        const message = "Timed out receiving the request body.";
        json(response, 408, context.stock ? { errors: [message] } : { error: message });
      }, timeout).unref();
    }
    const context = {
      stock: false,
      allowArchive() {
        if (response.writableEnded || response.destroyed) return;
        limitBody(context.stock ? stockUploadTimeoutMs : archiveBodyTimeoutMs, context.stock);
        // Keep the ordinary idle timeout while receiving bytes. Verification
        // can take longer after the client has finished sending the archive.
        request.once("end", () => response.setTimeout(archiveTimeoutMs));
      },
    };
    limitBody(requestBodyTimeoutMs);
    response.once("close", () => clearTimeout(bodyTimer));
    handle(request, response, context).catch(error => {
      if (response.writableEnded) return;
      if (response.headersSent || response.destroyed) return response.destroy();
      const unavailable = ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "57P01", "57P03", "08006", "ETIMEDOUT"].includes(error.code)
        || error.$metadata || /^Connection terminated/.test(error.message);
      const status = error.status || (error.code === "ENOENT" ? 404 : unavailable ? 503 : 500);
      if (status >= 500) console.error(error.message);
      const message = error.status ? error.message : {
        404: "Not found.", 503: "The registry is temporarily unavailable. Try again.", 500: "Internal server error.",
      }[status];
      if (!request.complete) response.setHeader("Connection", "close");
      json(response, status, context.stock ? { errors: [message] } : { error: message });
    });
  });
  server.setTimeout(45000, socket => socket.destroy());
  let work;
  const timer = setInterval(() => {
    work ??= publisher.maintenance().catch(error => console.error("Registry maintenance failed:", error.message))
      .finally(() => { work = undefined; });
  }, 30000).unref();

  async function close() {
    clearInterval(timer);
    await new Promise((resolve, reject) => {
      server.close(error => error && error.code !== "ERR_SERVER_NOT_RUNNING" ? reject(error) : resolve());
    });
    await work;
    const db = await dbPromise?.catch(() => {});
    await db?.close();
    storage.close();
  }
  return { server, close, maintenance: publisher.maintenance };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const registry = createRegistry();
  registry.server.listen(Number(process.env.BOX_PORT || 4174), process.env.BOX_BIND || "127.0.0.1", () => {
    console.log(`Cinc Boxes listening on port ${registry.server.address().port}`);
  });
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.once(signal, () => registry.close().catch(error => { console.error(error.message); process.exitCode = 1; }));
  }
}
