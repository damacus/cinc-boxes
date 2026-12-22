import type { DatabaseClient, RegistryBox } from "./database.mts";
import { problem } from "./archives.mts";

const support = new Map<string, {until:string; policy:string; source:string; minimum:boolean}>();
function dates(policy: string, source: string, entries: Record<string,string>, minimum = false) {
  for (const [name,until] of Object.entries(entries)) support.set("bento/"+name,{until,policy,source,minimum});
}

// Exact product mappings only. A pinned minor release can have a shorter lifetime.
dates("Standard security maintenance","https://ubuntu.com/about/release-cycle",{
  "ubuntu-22.04":"2027-05","ubuntu-24.04":"2029-05","ubuntu-26.04":"2031-05",
});
dates("Debian LTS","https://www.debian.org/releases/",{"debian-12":"2028-06-30","debian-13":"2030-06-30"});
dates("Security support","https://wiki.almalinux.org/release-notes/",{"almalinux-9":"2032-05-31","almalinux-10":"2035-05-31"});
dates("Security support","https://docs.rockylinux.org/releases/",{"rockylinux-9":"2032-05-31","rockylinux-10":"2035-05-31"});
dates("Leap maintenance","https://en.opensuse.org/Lifetime",{"opensuse-leap-16.0":"2027-10"},true);

export function supportFor(name:string) {
  const match = support.get(name);
  return match ? {...match, reviewed:"2026-12-22"} : null;
}

function safeLink(value:unknown) {
  if (typeof value !== "string" || !URL.canParse(value)) return;
  const url = new URL(value);
  if (url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash) return url.href;
}

const record = (value:unknown): Record<string,unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
const hex = (value:unknown) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value) ? value : undefined;

// Source URLs from private imports may be signed. Only explicitly public links are displayable.
export function buildEvidence(value:unknown) {
  const claim = record(value);
  const links = record(claim.publicBuild);
  const manifest = typeof claim.manifestDigest === "string" && /^sha256:[0-9a-f]{64}$/.test(claim.manifestDigest)
    ? claim.manifestDigest : undefined;
  const declared = {
    source:safeLink(links.source), commit:safeLink(links.commit), run:safeLink(links.run),
    attestation:safeLink(links.attestation), manifest, bundleSha256:hex(claim.bundleSha256),
    signerFingerprint:hex(claim.signerFingerprint),
  };
  return Object.values(declared).some(Boolean) ? declared : undefined;
}

function key(version:unknown, provider:unknown, architecture:unknown, sha256:unknown) {
  return JSON.stringify([version,provider,architecture,sha256]);
}

export async function addEvidence(db:DatabaseClient, box:RegistryBox) {
  const {rows} = await db.query(`SELECT v.version,v.provider,v.architecture,v.sha256,v.attestation,c.ok,c.checked_at
    FROM variants v LEFT JOIN artifact_checks c USING(sha256) JOIN releases r USING(box_name,version)
    WHERE v.box_name=$1 AND NOT v.pending_publication AND r.status='published' AND r.revoked_at IS NULL`,[box.name]);
  const lookup = new Map(rows.map(row=>[key(row.version,row.provider,row.architecture,row.sha256),row]));
  for(const release of box.versions) {
    for(const variant of release.artifacts) {
      const row = lookup.get(key(release.version,variant.provider,variant.architecture,variant.sha256));
      variant.declared = buildEvidence(row?.attestation);
      variant.integrity = row?.checked_at instanceof Date ? {ok:row.ok === true, checkedAt:row.checked_at.toISOString()} : undefined;
    }
  }
  box.support = supportFor(box.name);
}

export function catalogueFeed(box:RegistryBox, params:URLSearchParams) {
  const provider = params.get("provider");
  const architecture = params.get("architecture");
  for (const [name,value] of params) {
    if (!["provider","architecture"].includes(name) || params.getAll(name).length !== 1 ||
        !/^[a-zA-Z0-9._-]{1,80}$/.test(value)) problem(400,"Use one provider and architecture filter at most.");
  }
  const releases = box.versions.flatMap(release=>{
    const variants = release.artifacts.filter(item=>
      (!provider || item.provider===provider) && (!architecture || item.architecture===architecture))
      .map(({provider,architecture,sha256,bytes,declared,integrity})=>({provider,architecture,sha256,bytes,declared,integrity}));
    return variants.length ? [{version:release.version,releaseTimestamp:release.releasedAt,variants}] : [];
  });
  return {schemaVersion:1,name:box.name,lifecycle:box.lifecycle ?? "active",replacement:box.replacement ?? null,
    support:supportFor(box.name),releases};
}
