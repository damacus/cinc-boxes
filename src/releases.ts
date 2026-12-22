import type { PublishedBox } from "./api.ts";

export type Release = PublishedBox["versions"][number];
type Variant = Release["artifacts"][number];
export const variantKey = (item: Variant) => item.provider + "/" + item.architecture;

export function compareVariants(from: Release, to: Release) {
  const before = new Map(from.artifacts.map(item => [variantKey(item), item]));
  const after = new Map(to.artifacts.map(item => [variantKey(item), item]));
  return [...new Set([...before.keys(), ...after.keys()])].map(key => {
    const left = before.get(key);
    const right = after.get(key);
    const delta = left?.bytes != null && right?.bytes != null ? right.bytes - left.bytes : null;
    const status = !left ? "Added" : !right ? "Removed"
      : delta || (left.sha256 && right.sha256 && left.sha256 !== right.sha256) ? "Changed"
      : left.sha256 && right.sha256 ? "Same checksum" : "Checksum unavailable";
    return { key, left, right, delta, status };
  });
}

export type Watch = { name: string; seen: string };
export function readWatchlist(raw: string | null): Watch[] {
  try {
    const data: unknown = JSON.parse(raw ?? "[]");
    if (!Array.isArray(data)) return [];
    const valid = new Map<string, Watch>();
    for (const entry of data as unknown[]) {
      if (entry && typeof entry === "object" && "name" in entry && "seen" in entry &&
          typeof entry.name === "string" && /^[a-z0-9][a-z0-9._-]{0,79}\/[a-z0-9][a-z0-9._-]{0,79}$/.test(entry.name) &&
          typeof entry.seen === "string" && Number.isFinite(Date.parse(entry.seen))) {
        valid.set(entry.name, { name: entry.name, seen: entry.seen });
      }
    }
    return Array.from(valid.values());
  } catch {
    return [];
  }
}

export function hasUpdate(watch: Watch, release: Release) {
  return Date.parse(release.releasedAt) > Date.parse(watch.seen);
}

export function configuration(name: string, metadata: string, version: string, artifact: Variant, hostname: string, suite: string) {
  const safeName = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
  if ((hostname && !safeName.test(hostname)) || !safeName.test(suite)) return null;
  const { provider, architecture } = artifact;
  return {
    vagrant: `# Start with vagrant up --provider ${provider}
Vagrant.configure("2") do |config|
  config.vm.provider "${provider}"
  config.vm.box = "${name}"
  config.vm.box_url = "${metadata}"
  config.vm.box_version = "${version}"
  config.vm.box_architecture = "${architecture}"${hostname ? '\n  config.vm.hostname = "' + hostname + '"' : ""}
end`,
    kitchen: `driver:
  name: vagrant
  box: ${name}
  box_url: ${metadata}
  box_version: "${version}"
  provider: ${provider}
  box_arch: ${architecture}
provisioner:
  name: dummy
platforms:
  - name: "${name.split("/")[1]}"
suites:
  - name: "${suite}"`,
  };
}
