import type { DatabaseClient } from "./database.mts";
import { problem } from "./archives.mts";

const events = ["release.published","release.revoked","release.restored","box.deprecated","box.retired","box.active"];

export async function setEvents(db: DatabaseClient, namespace: string, selected: unknown) {
  if (!Array.isArray(selected) || selected.some((value: unknown) => typeof value !== "string" || !events.includes(value))) {
    problem(400, "Choose recognised webhook events.");
  }
  await db.query("UPDATE namespaces SET webhook_events=$2 WHERE name=$1", [namespace,selected]);
}

export async function namespaceReport(db: DatabaseClient, namespace: string, activeSince: string) {
  const settings = await db.query("SELECT webhook_events FROM namespaces WHERE name=$1",[namespace]);
  const variants = await db.query(`SELECT b.name,v.version,v.provider,v.architecture,a.bytes::float8 AS storage,
    coalesce(d.downloads,0)::float8 AS downloads, coalesce(d.bytes,0)::float8 AS transferred
    FROM boxes b JOIN variants v ON b.name=v.box_name JOIN artifacts a USING(sha256)
    LEFT JOIN variant_downloads d USING(box_name,version,provider,architecture)
    WHERE b.namespace=$1 ORDER BY b.name,v.version,v.provider,v.architecture`,[namespace]);
  const releases = await db.query(`SELECT b.name,r.version,r.scheduled_at AS "scheduledAt",r.schedule_failure AS failure,
    (SELECT count(*)::int FROM upload_sessions s WHERE s.box_name=r.box_name AND s.version=r.version
      AND s.status IN ('open','completing') AND s.last_activity >= ${activeSince}) AS uploads
    FROM boxes b JOIN releases r ON b.name=r.box_name WHERE b.namespace=$1 AND r.status='draft'`,[namespace]);
  const history = await db.query(`SELECT id,name,version,event,attempt,delivered,attempted_at AS "attemptedAt"
    FROM webhook_attempts WHERE split_part(name,'/',1)=$1 AND attempted_at > now()-interval '7 days' ORDER BY attempted_at DESC LIMIT 50`,[namespace]);
  return {events, subscribed:settings.rows[0]?.webhook_events ?? events, variants:variants.rows, releases:releases.rows, history:history.rows};
}
