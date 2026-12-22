import { createHash, randomBytes } from "node:crypto";
import type { DatabaseClient } from "./database.mts";
import { problem } from "./archives.mts";

const visible = `EXISTS (SELECT FROM releases WHERE box_name=b.name AND status='published' AND revoked_at IS NULL)`;

export async function registryStatus(db: DatabaseClient, includeNotices: boolean, admin = false) {
  const { rows: [status] } = await db.query(`SELECT now() AS "checkedAt",
    COALESCE((SELECT message FROM registry_notice),'') AS message,
    CASE WHEN $1 THEN COALESCE((SELECT jsonb_agg(jsonb_build_object('name',name,'lifecycle',lifecycle,'replacement',CASE WHEN $2 THEN replacement ELSE public_replacement(replacement) END)
      ORDER BY name) FROM boxes b WHERE lifecycle <> 'active' AND ($2 OR ${visible})), '[]') ELSE '[]'::jsonb END AS notices`, [includeNotices,admin]);
  return status;
}

export async function services(db: DatabaseClient) {
  return {
    accounts: (await db.query(`SELECT id,name,namespace,expires_at AS "expiresAt",created_by AS "createdBy",
      revoked_at AS "revokedAt", expires_at <= statement_timestamp() AS expired
      FROM service_accounts ORDER BY created_at DESC`)).rows,
    namespaces: (await db.query("SELECT name FROM namespaces ORDER BY name")).rows.map(row => row.name),
  };
}

type Audit = (db: DatabaseClient, actor: string, action: string, target: string, reason?: string) => Promise<void>;

export async function manageRegistry(db: DatabaseClient, actor: string, path: string,
  data: Record<string, unknown>, audit: Audit) {
  if (path === "/api/admin/services") {
    const { namespace, days } = data;
    const name = typeof data.name === "string" ? data.name.trim() : "";
    if (!name || name.length > 80 || typeof namespace !== "string" || typeof days !== "number" ||
      !Number.isInteger(days) || days < 1 || days > 90) problem(400, "Enter a name, namespace and lifetime of 1 to 90 days.");
    const token = "cinc_ci_" + randomBytes(32).toString("base64url");
    const created = await db.query(`INSERT INTO service_accounts(namespace,name,token_sha256,created_by,expires_at)
      SELECT name,$2,$3,$4,now()+make_interval(days=>$5) FROM namespaces WHERE name=$1 RETURNING id`,
    [namespace, name, createHash("sha256").update(token).digest("hex"), actor, days]);
    if (!created.rowCount) problem(400, "Choose an existing namespace.");
    await audit(db, actor, "service.issue", String(created.rows[0].id), namespace + "/" + name);
    return { token };
  }
  if (path === "/api/admin/services/revoke") {
    if (typeof data.id !== "string") problem(400, "Choose a service account.");
    const changed = await db.query(`UPDATE service_accounts SET revoked_at=now()
      WHERE id::text=$1 AND revoked_at IS NULL AND expires_at>statement_timestamp()`, [data.id]);
    if (!changed.rowCount) problem(404, "Active service account not found.");
    await audit(db, actor, "service.revoke", data.id);
  } else if (path === "/api/admin/maintenance") {
    if (typeof data.message !== "string" || data.message.length > 500) problem(400, "Use a message up to 500 characters.");
    await db.query(`INSERT INTO registry_notice(message) VALUES ($1)
      ON CONFLICT (singleton) DO UPDATE SET message=excluded.message`, [data.message.trim()]);
    await audit(db, actor, "maintenance.update", "registry", data.message.trim());
  } else if (path === "/api/admin/lifecycle") {
    const { name, lifecycle, replacement } = data;
    if (typeof name !== "string" || typeof lifecycle !== "string" || !["active","deprecated","retired"].includes(lifecycle)
      || typeof replacement !== "string" || replacement === name || (lifecycle === "active" && replacement)) {
      problem(400, "Choose a box, lifecycle and optional replacement.");
    }
    // Serialize changes to the replacement graph so two administrators cannot create a cycle.
    await db.query("SELECT pg_advisory_xact_lock(7742121)");
    if (replacement && !(await db.query(`SELECT FROM boxes b WHERE name=$1 AND lifecycle='active' AND
        (${visible} OR EXISTS(SELECT FROM boxes source WHERE source.name=$2 AND source.replacement=$1))`,
      [replacement,name])).rowCount) problem(400, "Choose an active published replacement.");
    if (lifecycle !== "active" && (await db.query("SELECT FROM boxes WHERE replacement=$1", [name])).rowCount) {
      problem(409, "Update boxes recommending this replacement first.");
    }
    const changed = await db.query(`UPDATE boxes b SET lifecycle=$2,replacement=NULLIF($3,'')
      WHERE name=$1 AND EXISTS (SELECT FROM releases WHERE box_name=b.name AND status='published')
      AND (lifecycle,replacement) IS DISTINCT FROM ($2,NULLIF($3,''))`, [name,lifecycle,replacement]);
    if (!changed.rowCount) problem(409, "Box unavailable or unchanged. Refresh and try again.");
    await audit(db, actor, "box." + lifecycle, name, replacement);
  } else problem(405, "Method not allowed.");
  return { ok: true };
}
