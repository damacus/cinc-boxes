import type { DatabaseClient } from "./database.mts";

export async function trending(db: DatabaseClient) {
  const result = await db.query(`
    WITH recent AS (
      SELECT box_name,version,sum(downloads) AS count FROM daily_downloads
      WHERE day >= (now() AT TIME ZONE 'UTC')::date-6 GROUP BY box_name,version
    ), totals AS (
      SELECT box_name,version,sum(downloads) AS count FROM variant_downloads GROUP BY box_name,version
    )
    SELECT b.name,sum(t.count)::float8 AS downloads,coalesce(sum(d.count),0)::float8 AS recent
    FROM totals t JOIN releases r USING(box_name,version)
    JOIN boxes b ON b.name=t.box_name LEFT JOIN recent d USING(box_name,version)
    WHERE b.lifecycle <> 'retired' AND r.status='published' AND r.revoked_at IS NULL
    GROUP BY b.name HAVING sum(t.count)>0 ORDER BY recent DESC,downloads DESC,b.name LIMIT 20`);
  return {boxes: result.rows};
}

const escapeXml = (s: string) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/gu, "")
  .replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;");

export async function releasesFeed(db: DatabaseClient, origin: string, atom: boolean, box: string | null) {
  const {rows} = await db.query(`SELECT b.name,r.version,r.notes,r.released_at FROM releases r
    JOIN boxes b ON b.name=r.box_name WHERE r.status='published' AND r.revoked_at IS NULL
    AND b.lifecycle <> 'retired' AND ($1::text IS NULL OR b.name=$1)
    AND EXISTS(SELECT FROM variants v WHERE v.box_name=b.name AND v.version=r.version AND NOT v.pending_publication)
    ORDER BY r.released_at DESC,b.name,r.version LIMIT 50`, [box]);
  const home = escapeXml(origin + "/");
  const title = "Cinc Boxes releases" + (box ? " · " + escapeXml(box) : "");
  const self = home + "feeds/releases.atom" + (box ? "?box="+encodeURIComponent(box) : "");
  const updated = new Date(String(rows[0]?.released_at ?? "1970-01-01")).toISOString();
  const entries = rows.map(row => {
    const link = home + "boxes/" + escapeXml(String(row.name));
    const id = link + "?version=" + encodeURIComponent(String(row.version));
    const date = new Date(String(row.released_at));
    const heading = escapeXml(row.name + " " + row.version);
    const notes = escapeXml(String(row.notes || "New release"));
    return atom
      ? `<entry><title>${heading}</title><id>${id}</id><updated>${date.toISOString()}</updated><link href="${id}"/><summary>${notes}</summary></entry>`
      : `<item><title>${heading}</title><guid>${id}</guid><link>${id}</link><pubDate>${date.toUTCString()}</pubDate><description>${notes}</description></item>`;
  }).join("");
  return '<?xml version="1.0" encoding="UTF-8"?>' + (atom
    ? `<feed xmlns="http://www.w3.org/2005/Atom"><title>${title}</title><link rel="self" href="${self}"/><id>${self}</id><author><name>Cinc Boxes</name></author><updated>${updated}</updated>${entries}</feed>`
    : `<rss version="2.0"><channel><title>${title}</title><link>${home}</link><description>Published box releases</description>${entries}</channel></rss>`);
}
