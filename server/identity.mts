import { manageRegistry, registryStatus, services } from "./registry.mts";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseClient } from "./database.mts";
import { problem } from "./archives.mts";
import { isRecord, type DatabaseProvider, type ReadJson } from "./publishing-types.mts";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const secret = () => randomBytes(32).toString("base64url");
const sessionName = "cinc_session";
type Env = NodeJS.ProcessEnv;

function cookie(request: IncomingMessage, key: string) {
  return request.headers.cookie?.split(/;\s*/).find(pair => pair.startsWith(key + "="))?.slice(key.length + 1);
}

function setCookie(origin: string, key: string, value: string, seconds: number) {
  return key + "=" + value + "; Path=/; HttpOnly; SameSite=Lax; Max-Age=" + seconds +
    (origin.startsWith("https://") ? "; Secure" : "");
}

export function sessionDigest(request: IncomingMessage) {
  const value = cookie(request, sessionName);
  return value && /^session_[\w-]{43}$/.test(value) ? digest(value) : null;
}

export function checkOrigin(request: IncomingMessage, origin: string) {
  if (!origin || request.headers.origin !== origin) problem(403, "Submit changes from the registry.");
}

function administrator(id: string, env: Env) {
  return !!env.BOX_ADMIN_IDS?.split(",").some(entry => entry.trim() === id);
}

async function currentUser(db: DatabaseClient, request: IncomingMessage, env: Env) {
  const hash = sessionDigest(request);
  if (!hash) return null;
  const { rows: [row] } = await db.query(`SELECT id, login,
    NOT EXISTS (SELECT FROM account_identities WHERE user_id=accounts.id)
    OR EXISTS (SELECT FROM account_identities WHERE user_id=accounts.id
      AND id=COALESCE(accounts.anchor_id,accounts.id)) AS anchored
    FROM accounts JOIN web_sessions ON user_id=id
    WHERE token_sha256=$1 AND expires_at > statement_timestamp()`, [hash]);
  return row ? { id: String(row.id), login: String(row.login), admin: row.anchored === true && administrator(String(row.id), env) } : null;
}

export async function requireAdmin(db: DatabaseClient, request: IncomingMessage, env: Env) {
  const user = await currentUser(db, request, env);
  if (!user) problem(401, "Sign in to continue.");
  if (!user.admin) problem(403, "Administrator access required.");
  return user.id;
}

export async function audit(db: DatabaseClient, actor: string, action: string, target: string, reason = "") {
  await db.query("INSERT INTO identity_events (actor,action,target,reason) VALUES ($1,$2,$3,$4)",
    [actor, action, target, reason]);
}

export async function downloadPrincipal(db: DatabaseClient, request: IncomingMessage) {
  if (request.headers.authorization !== undefined) {
    const token = /^Bearer (\S{1,512})$/i.exec(request.headers.authorization)?.[1];
    if (!token) return null;
    const hash = digest(token);
    const { rows: [account] } = await db.query(`UPDATE cli_tokens SET last_used_at=now()
      WHERE token_sha256=$1 AND revoked_at IS NULL RETURNING user_id`, [hash]);
    if (account) return "user:" + String(account.user_id);
    const legacy = await db.query(`SELECT 1 FROM namespace_maintainers
      WHERE token_sha256=$1 AND verified_at IS NOT NULL LIMIT 1`, [hash]);
    return legacy.rowCount ? "legacy:" + hash : null;
  }
  const hash = sessionDigest(request);
  if (!hash) return null;
  const { rows: [session] } = await db.query(`SELECT user_id FROM web_sessions
    WHERE token_sha256=$1 AND expires_at > statement_timestamp()`, [hash]);
  return session ? "user:" + String(session.user_id) : null;
}

function providers(env: Env) {
  return [
    { name: "github", client: env.BOX_GITHUB_CLIENT_ID, secret: env.BOX_GITHUB_CLIENT_SECRET,
      base: "https://github.com/login/oauth", token: "access_token", user: "https://api.github.com/user", scope: "read:user" },
    { name: "gitlab", client: env.BOX_GITLAB_CLIENT_ID, secret: env.BOX_GITLAB_CLIENT_SECRET,
      base: "https://gitlab.com/oauth", token: "token", user: "https://gitlab.com/api/v4/user", scope: "read_user" },
  ].filter(item => item.client && item.secret);
}

async function providerJson(url: string, init: RequestInit) {
  try {
    const result = await fetch(url, { ...init, signal: AbortSignal.timeout(10000), redirect: "error" });
    const value: unknown = await result.json();
    if (result.ok && isRecord(value)) return value;
  } catch { /* Never forward provider responses or credentials. */ }
  problem(502, "Sign-in failed. Please try again.");
}

type Proof = { actor: string; identity: string };
const recentSession = `authenticated_at > statement_timestamp() - interval '10 minutes'
  AND expires_at > statement_timestamp()`;

export async function lockAccount(db: DatabaseClient, request: IncomingMessage) {
  const hash = sessionDigest(request);
  if (!hash) return null;
  // Re-read the session in a separate statement after taking the account
  // lock. A disconnect may have invalidated it while we waited.
  await db.query(`SELECT id FROM accounts JOIN web_sessions ON user_id=id
    WHERE token_sha256=$1 FOR UPDATE OF accounts`, [hash]);
  return hash;
}

async function proof(db: DatabaseClient, request: IncomingMessage, recent = true): Promise<Proof | null> {
  const hash = await lockAccount(db, request);
  if (!hash) return null;
  const { rows: [row] } = await db.query(`SELECT user_id, identity_id FROM web_sessions
    JOIN account_identities USING (user_id) WHERE token_sha256=$1 AND id=identity_id
      AND expires_at > statement_timestamp() AND (NOT $2::boolean OR (${recentSession}))
      FOR UPDATE OF web_sessions`, [hash, recent]);
  return row ? { actor: String(row.user_id), identity: String(row.identity_id) } : null;
}

async function disconnect(db: DatabaseClient, request: IncomingMessage, name: string, env: Env) {
  const verified = await proof(db, request);
  if (!verified) problem(403, "Sign in again before changing connections.");
  const { actor, identity } = verified;
  if (!providers(env).some(provider => identity.startsWith(provider.name + ":"))) {
    problem(409, "Your current sign-in provider is disabled. Keep the other sign-in connected.");
  }
  const { rows: [target] } = await db.query(`SELECT i.id, COALESCE(a.anchor_id,a.id) AS anchor
    FROM account_identities i JOIN accounts a ON i.user_id=a.id
    WHERE i.user_id=$1 AND i.provider=$2`, [actor, name]);
  if (!target || target.id === identity || (target.anchor === target.id && administrator(actor, env))) {
    problem(409, "Keep the current sign-in and administrator identity connected.");
  }
  await db.query("DELETE FROM account_identities WHERE id=$1", [target.id]);
  await db.query("DELETE FROM web_sessions WHERE user_id=$1 AND identity_id=$2", [actor, target.id]);
  await db.query("DELETE FROM cli_codes WHERE user_id=$1", [actor]);
  await db.query("UPDATE accounts SET login=(SELECT login FROM account_identities WHERE id=$2) WHERE id=$1",
    [actor, identity]);
  await audit(db, actor, "identity.unlink", String(target.id));
  return { ok: true };
}

async function signIn(db: DatabaseClient, request: IncomingMessage, id: string, login: string, session: string) {
  // Serialise concurrent first sign-ins for one provider ID. Logins and emails
  // are display data only. A detached ID can never reclaim its former grants.
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [id]);
  await db.query(`SELECT a.id FROM accounts a JOIN account_identities i ON a.id=i.user_id
    WHERE i.id=$1 FOR UPDATE OF a`, [id]);
  const { rows: [existing] } = await db.query(`SELECT user_id FROM account_identities
    WHERE id=$1 FOR UPDATE`, [id]);
  let actor: string;
  if (existing) {
    actor = String(existing.user_id);
    await db.query("UPDATE account_identities SET login=$2 WHERE id=$1", [id, login]);
    await db.query("UPDATE accounts SET login=$2 WHERE id=$1", [actor, login]);
  } else {
    const created = await db.query("INSERT INTO accounts (id,login,anchor_id) VALUES ($1,$2,$1) ON CONFLICT DO NOTHING", [id, login]);
    actor = created.rowCount ? id : randomUUID();
    if (!created.rowCount) await db.query("INSERT INTO accounts (id,login,anchor_id) VALUES ($1,$2,$3)", [actor, login, id]);
    await db.query("INSERT INTO account_identities (id,user_id,login) VALUES ($1,$2,$3)", [id, actor, login]);
  }
  await db.query("DELETE FROM web_sessions WHERE expires_at<=now() OR token_sha256=$1", [sessionDigest(request)]);
  await db.query(`INSERT INTO web_sessions (token_sha256,user_id,expires_at,identity_id,authenticated_at)
    VALUES ($1,$2,now()+interval '12 hours',$3,now())`, [digest(session), actor, id]);
  await audit(db, actor, "sign-in", id);
}

async function connect(db: DatabaseClient, request: IncomingMessage, id: string, login: string, env: Env) {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [id]);
  const verified = await proof(db, request);
  if (!verified) return "expired";
  const { actor } = verified;
  const linked = !administrator(id, env) && (await db.query(`INSERT INTO account_identities (id,user_id,login)
    VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [id, actor, login])).rowCount;
  await audit(db, actor, linked ? "identity.link" : "identity.conflict", id);
  return linked ? null : "conflict";
}

async function oauth(request: IncomingMessage, response: ServerResponse, url: URL,
  database: DatabaseProvider, env: Env, origin: string, linkProvider?: string) {
  const name = linkProvider ?? url.pathname.split("/")[2];
  const provider = providers(env).find(item => item.name === name);
  if (!provider?.client || !provider.secret) problem(404, "Sign-in provider unavailable.");
  if (!env.BOX_PUBLIC_ORIGIN || origin !== new URL(env.BOX_PUBLIC_ORIGIN).origin ||
    (!origin.startsWith("https://") && !["localhost","127.0.0.1","[::1]"].includes(new URL(origin).hostname))) {
    problem(503, "Configure a secure public registry address.");
  }
  const redirect = origin + "/auth/" + name + "/callback";
  const stateKey = "cinc_state_" + name;
  const connections = "/account?view=connections";
  const db = await database();
  response.setHeader("Referrer-Policy", "no-referrer");
  if (!url.pathname.endsWith("/callback")) {
    const state = secret();
    const verifier = secret();
    await db.transaction(async client => {
      let expected: string | null = null;
      if (linkProvider) {
        const verified = await proof(client, request);
        if (!verified) problem(403, "Sign in again before connecting another account.");
        const exists = await client.query("SELECT 1 FROM account_identities WHERE user_id=$1 AND provider=$2",
          [verified.actor, name]);
        if (exists.rowCount) problem(409, "This provider is already connected.");
      } else if (url.searchParams.get("continue") === "connections") {
        const session = await proof(client, request, false);
        if (!session || !session.identity.startsWith(name + ":")) problem(403, "Verify your current sign-in.");
        expected = session.identity;
      }
      await client.query("DELETE FROM oauth_states WHERE expires_at <= now()");
      await client.query(`INSERT INTO oauth_states (state_sha256,provider,session_sha256,connections,expected_identity,expires_at)
        VALUES ($1,$2,$3,$4,$5,now()+interval '10 minutes')`, [digest(state + ":" + verifier), name,
        linkProvider || expected ? sessionDigest(request) : null, expected !== null, expected]);
    });
    const params = new URLSearchParams({ client_id: provider.client, redirect_uri: redirect, state,
      response_type: "code", scope: provider.scope, code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(verifier).digest("base64url") });
    const location = provider.base + "/authorize?" + params.toString();
    response.setHeader("Set-Cookie", setCookie(origin, stateKey, verifier, 600));
    if (linkProvider) response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ url: location }));
    else response.writeHead(302, { Location: location }).end();
    return;
  }
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  const verifier = cookie(request, stateKey);
  if (!state || !verifier) problem(400, "Restart sign-in.");
  const { rows: [flow] } = await db.query(`DELETE FROM oauth_states WHERE state_sha256=$1 AND provider=$2
    AND (session_sha256 IS NULL OR session_sha256=$3) AND expires_at>statement_timestamp()
    RETURNING session_sha256, connections, expected_identity`, [digest(state + ":" + verifier), name, sessionDigest(request)]);
  if (!flow || (flow.connections && !flow.expected_identity)) problem(400, "Restart sign-in.");
  const clearState = setCookie(origin, stateKey, "", 0);
  response.setHeader("Set-Cookie", clearState);
  if (!code && flow.session_sha256) {
    response.writeHead(303, { Location: connections + "&error=cancelled" }).end();
    return;
  }
  if (!code) problem(400, "Restart sign-in.");
  const result = await providerJson(provider.base + "/" + provider.token, {
    method: "POST", headers: { Accept: "application/json" },
    body: new URLSearchParams({ client_id: provider.client, client_secret: provider.secret,
      redirect_uri: redirect, grant_type: "authorization_code", code, code_verifier: verifier }),
  });
  if (typeof result.access_token !== "string" || !result.access_token) problem(401, "Restart sign-in.");
  const profile = await providerJson(provider.user, {
    headers: { Authorization: "Bearer " + result.access_token, Accept: "application/json" },
  });
  const login = name === "github" ? profile.login : profile.username;
  if (!Number.isSafeInteger(profile.id) || Number(profile.id) < 0 || typeof login !== "string" || !login) problem(502, "Invalid sign-in profile.");
  const id = name + ":" + String(profile.id);
  if (flow.connections) {
    const error = await db.transaction(async client => {
      const verified = await proof(client, request, false);
      if (!verified || verified.identity !== flow.expected_identity) return "expired";
      if (id !== verified.identity) {
        await audit(client, verified.actor, "identity.mismatch", verified.identity);
        return "mismatch";
      }
      await client.query("UPDATE web_sessions SET authenticated_at=now() WHERE token_sha256=$1", [flow.session_sha256]);
      await audit(client, verified.actor, "identity.verify", id);
      return null;
    });
    response.writeHead(303, { Location: connections + (error ? "&error=" + error : "") }).end();
    return;
  }
  if (flow.session_sha256) {
    const error = await db.transaction(client => connect(client, request, id, login, env));
    response.writeHead(303, { Location: connections + (error ? "&error=" + error : "&linked=" + name) }).end();
    return;
  }
  const session = "session_" + secret();
  await db.transaction(client => signIn(client, request, id, login, session));
  response.writeHead(303, { Location: "/account",
    "Set-Cookie": [clearState, setCookie(origin, sessionName, session, 43200)] }).end();
}

async function tokens(db: DatabaseClient, id: string | null) {
  return (await db.query(`SELECT id, user_id AS "userId", name, scope, created_at AS "createdAt",
    last_used_at AS "lastUsedAt", revoked_at AS "revokedAt" FROM cli_tokens
    WHERE ($1::text IS NULL OR user_id=$1) ORDER BY created_at DESC`, [id])).rows;
}

async function account(db: DatabaseClient, request: IncomingMessage, env: Env) {
  const user = await currentUser(db, request, env);
  const common = { user, providers: providers(env).map(provider => provider.name), protected: env.BOX_REQUIRE_AUTH !== "false" };
  if (!user) return { ...common, identities: [], recentProof: false, namespaces: [], tokens: [], uploads: [], drafts: [] };
  const linked = await db.query(`SELECT id,provider,login,identity_id=id AS active,
    id=(SELECT COALESCE(anchor_id,id) FROM accounts WHERE id=$1) AS anchor,
    (${recentSession}) AS recent FROM account_identities JOIN web_sessions USING(user_id)
    WHERE user_id=$1 AND token_sha256=$2 ORDER BY provider`, [user.id, sessionDigest(request)]);
  const activeProvider = linked.rows.find(row => row.active)?.provider;
  const enabled = common.providers.some(name => name === activeProvider);
  const identities = linked.rows.map(row => ({
    id: row.id, provider: row.provider, login: row.login, current: row.active === true,
    canUnlink: enabled && row.active === false && !(user.admin && row.anchor) && linked.rows.length > 1,
  }));
  const recentProof = linked.rows.some(row => row.active && row.recent);
  const namespaces = await db.query("SELECT namespace FROM publisher_grants WHERE user_id=$1 ORDER BY namespace", [user.id]);
  const drafts = await db.query(`SELECT box_name AS box, version, status FROM releases JOIN boxes ON box_name=name
    JOIN publisher_grants USING(namespace) WHERE user_id=$1 AND status <> 'published' ORDER BY box_name,version`, [user.id]);
  const uploads = await db.query(`SELECT box_name AS box, version, provider, architecture, s.status,
    stock_upload AS "stockUpload",
    (NOT stock_upload AND s.status='open' AND r.status='draft'
      AND last_activity >= statement_timestamp() - interval '24 hours') AS resumable,
    last_activity AS "lastActivity", bytes::float8 AS bytes,
    CASE WHEN s.status='completed' THEN bytes ELSE
      (SELECT COALESCE(sum(p.bytes),0) FROM upload_parts p WHERE p.session_id=s.id) END::float8 AS uploaded
    FROM upload_sessions s JOIN releases r USING(box_name,version)
    JOIN boxes ON box_name=name JOIN publisher_grants USING(namespace)
    WHERE user_id=$1 ORDER BY last_activity DESC LIMIT 100`, [user.id]);
  return { ...common, identities, recentProof, namespaces: namespaces.rows.map(row => row.namespace), tokens: await tokens(db, user.id),
    drafts: drafts.rows, uploads: uploads.rows };
}

async function createToken(db: DatabaseClient, actor: string, name: string, scope: string) {
  const token = "cinc_" + secret();
  const id = randomUUID();
  await db.query(`INSERT INTO cli_tokens(id,user_id,name,scope,token_sha256) VALUES ($1,$2,$3,$4,$5)`,
    [id, actor, name, scope, digest(token)]);
  await audit(db, actor, "token.issue", id, scope);
  return { token };
}

async function exchange(db: DatabaseClient, data: Record<string, unknown>) {
  const user = data.user;
  if (!isRecord(user) || typeof user.login !== "string" || typeof user.password !== "string") {
    problem(400, "Enter your account ID and one-time code.");
  }
  const result = await db.query(`DELETE FROM cli_codes WHERE token_sha256=$1
    AND user_id=$2 AND expires_at>statement_timestamp() RETURNING user_id`, [digest(user.password), user.login]);
  if (!result.rowCount) problem(401, "Generate a new sign-in code.");
  return createToken(db, user.login, "Vagrant CLI", "publish");
}

async function mutate(db: DatabaseClient, path: string, actor: string, data: Record<string, unknown>,
  request: IncomingMessage) {
  if (path === "/api/account/logout") {
    await db.query("DELETE FROM web_sessions WHERE token_sha256=$1", [sessionDigest(request)]);
    await db.query("DELETE FROM cli_codes WHERE user_id=$1", [actor]);
    await audit(db, actor, "sign-out", actor);
  } else if (path === "/api/account/code") {
    const code = secret();
    await db.query(`INSERT INTO cli_codes VALUES ($1,$2,now()+interval '5 minutes')
      ON CONFLICT (user_id) DO UPDATE SET token_sha256=EXCLUDED.token_sha256, expires_at=EXCLUDED.expires_at`,
      [digest(code), actor]);
    await audit(db, actor, "code.issue", actor);
    return { code };
  } else if (path === "/api/account/tokens") {
    const name = typeof data.name === "string" ? data.name.trim() : "";
    if (!name || name.length > 80 || (data.scope !== "publish" && data.scope !== "download")) {
      problem(400, "Provide a token name up to 80 characters and choose its scope.");
    }
    return createToken(db, actor, name, data.scope);
  } else if (path.endsWith("/tokens/revoke")) {
    if (typeof data.id !== "string" || !/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/.test(data.id)) {
      problem(400, "Choose a token.");
    }
    const result = await db.query(`UPDATE cli_tokens SET revoked_at=now()
      WHERE id=$1 AND revoked_at IS NULL AND (user_id=$2 OR $3) RETURNING id`,
      [data.id, actor, path === "/api/admin/tokens/revoke"]);
    if (!result.rowCount) problem(404, "Active token not found.");
    await audit(db, actor, "token.revoke", data.id);
  } else if (path === "/api/admin/legacy/revoke") {
    if (typeof data.id !== "string") problem(400, "Choose a legacy grant.");
    const result = await db.query(`UPDATE namespace_maintainers SET verified_at=NULL
      WHERE legacy_id::text=$1 AND verified_at IS NOT NULL RETURNING namespace`, [data.id]);
    if (!result.rowCount) problem(404, "Active grant not found.");
    await audit(db, actor, "legacy.revoke", data.id + " " + String(result.rows[0].namespace));
  } else if (path === "/api/admin/grants") {
    const { userId, namespace, grant } = data;
    if (typeof userId !== "string" || typeof grant !== "boolean" ||
      typeof namespace !== "string" || !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(namespace)) {
      problem(400, "Choose an account and a valid namespace.");
    }
    if (grant) await db.query("INSERT INTO namespaces(name) VALUES ($1) ON CONFLICT DO NOTHING", [namespace]);
    const result = await db.query(grant ?
      "INSERT INTO publisher_grants(namespace,user_id) SELECT $1,id FROM accounts WHERE id=$2 ON CONFLICT DO NOTHING" :
      "DELETE FROM publisher_grants WHERE namespace=$1 AND user_id=$2", [namespace, userId]);
    if (!result.rowCount) problem(409, "Access did not change. Refresh and try again.");
    await audit(db, actor, grant ? "publisher.grant" : "publisher.revoke", userId + " " + namespace);
  } else if (path.startsWith("/api/admin/")) return manageRegistry(db, actor, path, data, audit);
  else problem(405, "Method not allowed.");
  return { ok: true };
}

function auditDate(value: string | null) {
  if (!value) return null;
  const date = new Date(value + "T00:00:00Z");
  if (!/^\d{4}-\d\d-\d\d$/.test(value) || value.startsWith("0000") ||
    !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    problem(400, "Use a valid date in YYYY-MM-DD format.");
  }
  return date;
}

export function auditCsv(events:unknown[]) {
  function cell(value:unknown) {
    const text=String(value??"").replace(/[\r\n\t]/g," ");
    return '"'+(/^\s*[=+\-@＝＋－＠]/u.test(text) ? "'" : "")+text.replaceAll('"','""')+'"';
  }
  const fields=["createdAt","actor","action","target"];
  return [fields.join(","),...events.map(event=>{
    if (!isRecord(event)) throw new Error("Unexpected audit event");
    return fields.map(key=>cell(event[key])).join(",");
  })].join("\r\n")+"\r\n";
}

async function auditHistory(db: DatabaseClient, query: URLSearchParams, exporting=false) {
  const page = Number(query.get("page") ?? 1);
  const limit = Number(query.get("limit") ?? 100);
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(page * limit) ||
    !Number.isInteger(limit) || limit < 1 || limit > 100) {
    problem(400, "Choose a positive page and a page size from 1 to 100.");
  }
  const from = auditDate(query.get("from"));
  const to = auditDate(query.get("to"));
  if (from && to && from > to) problem(400, "The end date must be on or after the start date.");
  if (to) to.setUTCDate(to.getUTCDate() + 1);
  const filters = ["actor", "action", "target"].map(key => query.get(key)?.trim() || "");
  // Count and fetch from the same snapshot, including when the page is empty.
  const { rows: [row] } = await db.query(`WITH matches AS NOT MATERIALIZED (
      SELECT id,actor,action,target,reason,created_at AS "createdAt" FROM identity_events
      WHERE strpos(lower(actor), lower($1)) > 0
        AND strpos(lower(action), lower($2)) > 0
        AND strpos(lower(target), lower($3)) > 0
        AND ($4::timestamptz IS NULL OR created_at >= $4)
        AND ($5::timestamptz IS NULL OR created_at < $5)
    ), results AS (SELECT * FROM matches ORDER BY id DESC LIMIT $6 OFFSET $7)
    SELECT (SELECT count(*) FROM matches) AS total,
      jsonb_agg(to_jsonb(results) - 'id' ORDER BY id DESC) AS events FROM results`,
    [...filters, from, to, exporting ? 10000 : limit, exporting ? 0 : (page - 1) * limit]);
  return { page, limit, total: Number(row.total), events: row.events ?? [] };
}

const endpoints = new Set(["/api/status", "/api/admin/services", "/api/admin/services/revoke",
  "/api/admin/lifecycle", "/api/admin/maintenance", "/api/account", "/api/account/link", "/api/account/unlink",
  "/api/account/logout", "/api/account/code", "/api/account/tokens", "/api/admin/legacy/revoke",
  "/api/account/tokens/revoke", "/api/admin/access", "/api/admin/audit.csv", "/api/admin/audit", "/api/admin/grants", "/api/admin/tokens/revoke"]);

export async function identityRoute(request: IncomingMessage, response: ServerResponse, url: URL,
  database: DatabaseProvider, env: Env, origin: string, readJson: ReadJson): Promise<boolean> {
  const path = url.pathname;
  const oauthRoute = /^\/auth\/(github|gitlab)(\/callback)?$/.test(path);
  const cli = /^\/api\/v[12]\/authenticate$/.test(path) && request.method === "POST";
  if (!oauthRoute && !endpoints.has(path) && !cli) return false;
  response.setHeader("Cache-Control", "no-store");
  if (oauthRoute) {
    if (request.method !== "GET") problem(405, "Method not allowed.");
    await oauth(request, response, url, database, env, origin);
    return true;
  }
  const send = (value: unknown) => {
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(value));
    return true;
  };
  const db = await database();
  if (request.method === "GET") {
    if (path === "/api/status") return send(await registryStatus(db, url.searchParams.get("summary") !== "1"));
    if (path === "/api/account") return send(await account(db, request, env));
    await requireAdmin(db, request, env);
    if (path === "/api/admin/lifecycle") return send(await registryStatus(db, true, true));
    if (path === "/api/admin/services") return send(await services(db));
    if (path === "/api/admin/access") return send({
      users: (await db.query(`SELECT a.id, a.login,
        COALESCE(jsonb_agg(jsonb_build_object('id',i.id,'login',i.login) ORDER BY i.provider)
          FILTER (WHERE i.id IS NOT NULL), '[]') AS identities
        FROM accounts a LEFT JOIN account_identities i ON i.user_id=a.id
        GROUP BY a.id ORDER BY a.login,a.id`)).rows,
      legacyGrants: (await db.query(`SELECT legacy_id AS id, namespace, verified_at AS "grantedAt"
        FROM namespace_maintainers WHERE verified_at IS NOT NULL ORDER BY namespace, verified_at`)).rows,
      grants: (await db.query(`SELECT namespace,user_id AS "userId",granted_at AS "grantedAt"
        FROM publisher_grants ORDER BY namespace,user_id`)).rows,
      tokens: await tokens(db, null),
    });
    if (path === "/api/admin/audit.csv") {
      const data=await auditHistory(db,url.searchParams,true);
      if(data.total>10000) problem(400,"Narrow the filters to 10,000 events or fewer.");
      if(!Array.isArray(data.events)) throw new Error("Invalid audit results");
      response.writeHead(200,{"Content-Type":"text/csv; charset=utf-8",
        "Content-Disposition":'attachment; filename="audit.csv"'}).end(auditCsv(data.events));
      return true;
    }
    if (path === "/api/admin/audit") return send(await auditHistory(db, url.searchParams));
    problem(405, "Method not allowed.");
  }
  if (request.method !== "POST") problem(405, "Method not allowed.");
  if (!cli) checkOrigin(request, origin);
  const data = await readJson(request);
  if (path === "/api/account/link" || path === "/api/account/unlink") {
    const provider = data.provider;
    if (provider !== "github" && provider !== "gitlab") problem(400, "Choose GitHub or GitLab.");
    if (path === "/api/account/unlink") return send(await db.transaction(client => disconnect(client, request, provider, env)));
    await oauth(request, response, url, database, env, origin, provider);
    return true;
  }
  const value = await db.transaction(async client => {
    if (cli) return exchange(client, data);
    await lockAccount(client, request);
    const actor = path.startsWith("/api/admin/") ? await requireAdmin(client, request, env) :
      (await currentUser(client, request, env))?.id;
    if (!actor) problem(401, "Sign in to continue.");
    return mutate(client, path, actor, data, request);
  });
  if (path === "/api/account/logout") response.setHeader("Set-Cookie", setCookie(origin, sessionName, "", 0));
  return send(value);
}
