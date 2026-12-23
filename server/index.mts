import { browserHeaders, downloadSlot, requestBudget, securityLimits } from "./security.mts";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { z } from "zod/mini";
import { pipeline } from "node:stream/promises";
import { architectures, providers } from "../src/catalog.ts";
import { addEvidence, catalogueFeed } from "./tooling.mts";
import { releasesFeed, trending } from "./discovery.mts";
import { publishedDocs } from "../src/docs.ts";
import { authorisedRead, checkArchive, egressLimit, moderate, scopePaths } from "./delivery.mts";
import { createMetrics } from "./performance.mts";
import { dashboard, dependencies } from "./dashboard.mts";
import { requireAdmin, identityRoute } from "./identity.mts";
import { openDatabase, registryBoxSchema } from "./database.mts";
import type { Database, RegistryArtifact, RegistryBox } from "./database.mts";
import { createObjectStore } from "./object-store.mts";
import type { ObjectStore } from "./object-store.mts";
import { isVagrantPublishingPath } from "./vagrant-publishing.mts";
import { problem } from "./archives.mts";
import { artifactKey, metadataKey, provisionMaintainers, publishedArtifactKey, publishing } from "./publishing.mts";

const types: Record<string, string | undefined> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css",
  ".png": "image/png", ".woff2": "font/woff2", ".woff": "font/woff" };
const boxName = "[a-z0-9][a-z0-9._-]{0,79}/[a-z0-9][a-z0-9._-]{0,79}";
const uploadContentType = "application/octet-stream";
const archiveTimeoutMs = 35 * 60 * 1000;
const stockArchiveTimeoutMs = 24 * 60 * 60 * 1000;

const artifactSnapshot = z.object({ bytes: z.number() });
type RequestContext = { stock: boolean; allowArchive: () => void };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function errorMessage(error: unknown) {
  return isRecord(error) && typeof error.message === "string" ? error.message : String(error);
}

function json(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  response.end(JSON.stringify(value));
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (request.headers["content-type"]?.split(";")[0] !== "application/json") problem(415, "Send JSON.");
  if (Number(request.headers["content-length"]) > 16384) problem(413, "Request is too large.");
  let text = "";
  const stream: AsyncIterable<unknown> = request.setEncoding("utf8");
  for await (const chunk of stream) {
    if (typeof chunk !== "string") problem(400, "Invalid JSON.");
    text += chunk;
    if (text.length > 16384) problem(413, "Request is too large.");
  }
  let value: unknown;
  try { value = JSON.parse(text); } catch { problem(400, "Invalid JSON."); }
  if (!isRecord(value)) problem(400, "Send a JSON object.");
  return value;
}

function defaultArchitecture(artifacts: RegistryArtifact[], provider: string) {
  const candidates = artifacts.filter(artifact => artifact.provider === provider && artifact.defaultArchitecture !== false);
  return candidates.find(artifact => artifact.defaultArchitecture === true)
    ?? candidates.find(artifact => artifact.architecture === "amd64")
    ?? candidates.find(artifact => artifact.architecture === "arm64")
    ?? candidates[0];
}

function boxMetadata(box: RegistryBox, origin: string) {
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

function catalogueQuery(params: URLSearchParams) {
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

async function artifactResponse(storage: ObjectStore, request: IncomingMessage, response: ServerResponse, checksum: string, db: Database, limit: number,
  metrics: ReturnType<typeof createMetrics>, scope?: string[]) {
  const snapshot = await storage.readJson(publishedArtifactKey(checksum));
  if (!snapshot) problem(404, "Artifact not found.");
  const published = z.parse(artifactSnapshot, snapshot);
  const common = {
    "Content-Type": uploadContentType,
    "Content-Disposition": `attachment; filename="${checksum}.box"`,
    "Cache-Control": "private, no-store",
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
    if (!isRecord(error) || !isRecord(error.$metadata) || error.$metadata.httpStatusCode !== 416) throw error;
    response.writeHead(416, { "Content-Range": `bytes */${published.bytes}` }).end();
    return;
  }
  if (!object) problem(503, "Published archive is temporarily unavailable.");
  response.writeHead(object.contentRange ? 206 : 200, {
    ...common, ...(object.bytes === undefined ? {} : { "Content-Length": object.bytes }),
    ...(object.contentRange ? { "Content-Range": object.contentRange } : {}),
  });
  metrics.start();
  try {
    if (limit) await pipeline(object.body, egressLimit(db, limit), response);
    else await pipeline(object.body, response);
  } catch (error) {
    metrics.abort();
    throw error;
  }
  await metrics.finish(db, scope, object.bytes ?? (object.contentRange ? 0 : published.bytes), !!object.contentRange);
}

async function staticResponse(client: string, request: IncomingMessage, response: ServerResponse, { pathname }: URL) {
  const appRoute = pathname === "/" || pathname === "/status" || pathname === "/publish" || /^\/(account|admin)(\/|$)/.test(pathname) || pathname.startsWith("/boxes/");
  const path = appRoute ? join(client, "index.html") : resolve(client, `.${pathname}`);
  if (!path.startsWith(`${client}/`)) problem(404, "File not found.");
  const file = await stat(path);
  if (!file.isFile()) problem(404, "File not found.");
  response.writeHead(200, { "Content-Type": types[extname(path)] || uploadContentType, "Content-Length": file.size });
  if (request.method === "HEAD") response.end();
  else await pipeline(createReadStream(path), response);
}

export function createRegistry(env = process.env, {
  automaticMaintenance = true,
  requestBodyTimeoutMs = 120_000,
  archiveBodyTimeoutMs = archiveTimeoutMs,
  stockUploadTimeoutMs = stockArchiveTimeoutMs,
} = {}) {
  const metrics = createMetrics(env);
  const connectionString = env.DATABASE_URL;
  if (!connectionString) throw new Error("Set DATABASE_URL for Cinc Boxes.");
  const storage = createObjectStore(env);
  const client = resolve("dist/client");
  const publicOrigin = env.BOX_PUBLIC_ORIGIN ? new URL(env.BOX_PUBLIC_ORIGIN).origin : undefined;
  const protectedDownloads = env.BOX_REQUIRE_AUTH !== "false";
  const limit = Number(env.BOX_EGRESS_BYTES_PER_SECOND ?? 0);
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error("BOX_EGRESS_BYTES_PER_SECOND must be a non-negative integer.");
  const scopedArtifact = new RegExp(`^/artifacts/(${boxName})/([0-9.]+)/([a-zA-Z0-9._-]+)/([a-zA-Z0-9._-]+)/([a-f0-9]{64})\\.box$`);
  const uploadOrigin = env.BOX_UPLOAD_ORIGIN ? new URL(env.BOX_UPLOAD_ORIGIN).origin : publicOrigin;
  const tar = env.BOX_TAR || (process.platform === "darwin" ? "/usr/bin/tar" : "bsdtar");
  const metadata = new RegExp(`^/(?:api/v1/box|api/v2/vagrant)/(${boxName})$`);
  const explicitMetadata = new RegExp(`^/metadata/(${boxName})\\.json$`);
  const feedBox = new RegExp(`^/api/v1/catalogue/(${boxName})$`);
  const directBox = new RegExp(`^/api/catalogue/(${boxName})$`);
  let dbPromise: Promise<Database> | undefined;

  function database() {
    dbPromise ??= Promise.resolve(openDatabase(connectionString)).then(async db => {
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

  const limits = securityLimits(env);
  const admit = requestBudget(limits);
  const publisher = publishing({ database, storage, tar, origin: publicOrigin, limits });
  async function handle(request: IncomingMessage, response: ServerResponse, context: RequestContext) {
    const origin = publicOrigin || `http://${request.headers.host}`;
    const url = new URL(request.url ?? "", origin);
    const { pathname } = url;
    const peer = request.socket.remoteAddress ?? "unknown";
    if (pathname !== "/metrics") response.once("finish", () => metrics.observe(pathname, response.statusCode));
    admit(peer, pathname);
    if (pathname === "/metrics") {
      if (request.method !== "GET" || !metrics.authorised(request.headers.authorization)) problem(404, "Not found.");
      const exposition = await metrics.scrape(await database());
      response.writeHead(200, { "Content-Type": "text/plain; version=0.0.4; charset=utf-8", "Cache-Control": "no-store" }).end(exposition);
      return;
    }
    if (pathname === "/api/admin/operations" || pathname === "/api/admin/dependencies") {
      response.setHeader("Cache-Control","no-store");
      if (request.method !== "GET") problem(405,"Method not allowed.");
      const db=await database();
      await requireAdmin(db,request,env);
      return json(response,200,pathname.endsWith("/dependencies")
        ? await dependencies(db,storage,env) : await dashboard(db,url.searchParams,env));
    }
    if (pathname === "/api/admin/statistics") {
      if (request.method !== "GET") problem(405, "Method not allowed.");
      const db = await database();
      await requireAdmin(db, request, env);
      return json(response, 200, await metrics.statistics(db));
    }
    if (pathname === "/api/admin/releases") {
      return json(response, 200, await moderate(await database(), request, env, origin, url, readJson));
    }
    if (await identityRoute(request, response, url, database, env, origin, readJson)) return;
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
    if (!["GET", "HEAD"].includes(request.method ?? "")) problem(405, "Method not allowed.");
    if (pathname === "/health") return json(response, 200, { ok: true });
    if (pathname === "/api/trending") return json(response, 200, await trending(await database()));
    if (pathname === "/feeds/releases.atom" || pathname === "/feeds/releases.rss") {
      const atom = pathname.endsWith(".atom");
      const xml = await releasesFeed(await database(), origin, atom, url.searchParams.get("box"));
      response.writeHead(200, {"Content-Type": "application/" + (atom ? "atom" : "rss") + "+xml; charset=utf-8"});
      response.end(request.method === "HEAD" ? undefined : xml);
      return;
    }
    if (pathname === "/api/catalogue") {
      const page = await (await database()).catalogue(catalogueQuery(url.searchParams));
      page.boxes.forEach(scopePaths);
      return json(response, 200, page);
    }

    const nativeMetadata = metadata.exec(pathname) || explicitMetadata.exec(pathname);
    const feed = feedBox.exec(pathname);
    const box = nativeMetadata || feed || directBox.exec(pathname);
    if (box) {
      const published = await authorisedRead(database, request, !!nativeMetadata && protectedDownloads, async db => {
        const stored = await storage.readJson(metadataKey(box[1]));
        if (!stored) problem(404, "Box not found.");
        const snapshot = registryBoxSchema.parse(stored);
        const current = await db.getBox(box[1]);
        if (!current || snapshot.name !== current.name) problem(404, "Box not found.");
        // Use the last successful metadata write for descriptions and default architectures.
        // A snapshot alone cannot authorise a revoked release or pending variant.
        const visible = new Map(current.versions.map(item => [item.version, item.artifacts]));
        snapshot.versions = snapshot.versions.filter(item => {
          const allowed = visible.get(item.version);
          if (!allowed) return false;
          item.artifacts = item.artifacts.filter(variant => {
            const match = allowed.find(candidate => candidate.provider === variant.provider &&
              candidate.architecture === variant.architecture && candidate.sha256 === variant.sha256);
            if (!match) return false;
            variant.checksumOrigin = match.checksumOrigin;
            return true;
          });
          return item.artifacts.length > 0;
        });
        if (!snapshot.versions.length) problem(404, "Box not found.");
        if (!nativeMetadata) await addEvidence(db, snapshot);
        return scopePaths({ ...snapshot, lifecycle: current.lifecycle, replacement: current.replacement });
      });
      if (feed) return json(response,200,catalogueFeed(published,url.searchParams));
      return json(response, 200, nativeMetadata ? boxMetadata(published, origin) : published);
    }
    const scoped = scopedArtifact.exec(pathname);
    const legacy = /^\/artifacts\/([a-f0-9]{64})\.box$/.exec(pathname);
    if (scoped || legacy) {
      const checksum = scoped?.[5] ?? legacy?.[1];
      if (!checksum || (!scoped && protectedDownloads)) problem(404, "Refresh the box metadata.");
      const { db, slot } = await authorisedRead(database, request, protectedDownloads, async (current, principal) => {
        await checkArchive(current, checksum, scoped?.slice(1, 5));
        const slot = request.method === "HEAD" ? null : await downloadSlot(current, principal ?? "peer:" + peer, limits.downloads);
        return { db: current, slot };
      });
      const heartbeat = slot && setInterval(() => {
        void slot.renew().then(valid => { if (!valid) response.destroy(); }, () => response.destroy());
      }, 30000).unref();
      try {
        await artifactResponse(storage, request, response, checksum, db, limit, metrics, scoped?.slice(1, 5));
      } finally {
        if (heartbeat) clearInterval(heartbeat);
        await slot?.release();
      }
      return;
    }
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
    browserHeaders(response);
    let bodyTimer: ReturnType<typeof setTimeout> | undefined;
    function limitBody(timeout: number, abortStockArchive = false) {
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
    handle(request, response, context).catch((error: unknown) => {
      if (response.writableEnded) return;
      if (response.headersSent || response.destroyed) return response.destroy();
      const code = isRecord(error) && typeof error.code === "string" ? error.code : "";
      const detail = errorMessage(error);
      const unavailable = ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "57P01", "57P03", "08006", "ETIMEDOUT"].includes(code)
        || (isRecord(error) && error.$metadata) || /^Connection terminated/.test(detail);
      const explicitStatus = isRecord(error) && typeof error.status === "number" ? error.status : undefined;
      const status = explicitStatus ?? (code === "ENOENT" ? 404 : unavailable ? 503 : 500);
      if (status === 429) response.setHeader("Retry-After", "60");
      if (status === 503) response.setHeader("Retry-After", "5");
      if (status >= 500) console.error(detail);
      const message = explicitStatus ? detail : status === 404 ? "Not found."
        : status === 503 ? "The registry is temporarily unavailable. Try again." : "Internal server error.";
      if (!request.complete) response.setHeader("Connection", "close");
      json(response, status, context.stock ? { errors: [message] } : { error: message });
    });
  });
  server.setTimeout(45000, socket => socket.destroy());
  let work: Promise<void> | undefined;
  const timer = automaticMaintenance ? setInterval(() => {
    work ??= publisher.maintenance().catch((error: unknown) => console.error("Registry maintenance failed:", errorMessage(error)))
      .finally(() => { work = undefined; });
  }, 30000).unref() : undefined;

  async function close() {
    clearInterval(timer);
    await new Promise<void>((resolve, reject) => {
      server.close(error => error && (!("code" in error) || error.code !== "ERR_SERVER_NOT_RUNNING") ? reject(error) : resolve());
    });
    await work;
    const db = await dbPromise?.catch(() => {});
    await db?.close();
    storage.close();
  }
  return { server, close, maintenance: publisher.maintenance };
}

export function startRegistry() {
  const registry = createRegistry();
  registry.server.listen(Number(process.env.BOX_PORT || 4174), process.env.BOX_BIND || "127.0.0.1", () => {
    const address = registry.server.address();
    if (address && typeof address !== "string") console.log(`Cinc Boxes listening on port ${address.port}`);
  });
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.once(signal, () => registry.close().catch((error: unknown) => { console.error(errorMessage(error)); process.exitCode = 1; }));
  }
}

if (import.meta.main) startRegistry();
