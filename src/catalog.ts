import type { PublishedBox } from "./api.ts";

export const providers: Record<string, string | undefined> = {
  docker: "Docker", qemu: "QEMU", virtualbox: "VirtualBox", vmware: "VMware",
  vsphere: "vSphere", aws: "AWS", cloudstack: "CloudStack", digitalocean: "DigitalOcean",
  google: "Google Cloud", hyperv: "Hyper-V", libvirt: "Libvirt", lxc: "LXC",
  openstack: "OpenStack", parallels: "Parallels", rackspace: "Rackspace", softlayer: "SoftLayer",
  utm: "UTM", veertu: "Veertu", vmware_desktop: "VMware Desktop", vmware_fusion: "VMware Fusion",
  vmware_ovf: "VMware OVF", vmware_workstation: "VMware Workstation", xenserver: "XenServer",
};

export const architectures = ["amd64", "arm64", "i386", "arm", "ppc64le", "s390x", "unknown"];

const documented = new Set(["virtualbox", "hyperv", "libvirt", "parallels", "vmware_desktop"]);
const legacyVmware = new Set(["vmware_fusion", "vmware_workstation"]);
const nativeDrivers: Record<string, string | undefined> = {
  aws: "ec2", cloudstack: "cloudstack", digitalocean: "digitalocean", google: "google",
  openstack: "openstack", rackspace: "rackspace", vsphere: "vcenter", docker: "docker",
};

export function kitchenSupport(provider: string) {
  if (documented.has(provider)) return "Documented by kitchen-vagrant. This artifact still needs a boot test.";
  if (legacyVmware.has(provider)) return "Legacy format recognised by the VMware Desktop provider. Verify this artifact before using it.";
  if (nativeDrivers[provider]) return `kitchen-${nativeDrivers[provider]} uses its own image or template. Vagrant box compatibility is unverified.`;
  return "Test Kitchen compatibility is unverified.";
}

const exampleSeeds: [string, string, string, [string, string][]][] = [
  ["ubuntu-24.04", "Ubuntu 24.04 LTS (Noble Numbat)", "18", [["virtualbox", "amd64"], ["qemu", "arm64"], ["vmware_desktop", "arm64"]]],
  ["debian-12", "Debian 12 (Bookworm)", "17", [["virtualbox", "amd64"], ["parallels", "arm64"]]],
  ["almalinux-9", "AlmaLinux 9", "12", [["virtualbox", "amd64"], ["qemu", "amd64"]]],
  ["rockylinux-9", "Rocky Linux 9", "10", [["virtualbox", "amd64"], ["libvirt", "amd64"]]],
  ["fedora-43", "Fedora Linux 43", "06", [["virtualbox", "amd64"], ["qemu", "arm64"]]],
];

export const examples: PublishedBox[] = exampleSeeds.map(([name, description, day, pairs]) => ({
  name: `bento/${name}`, description, example: true,
  versions: [{
    version: `2026.11.${Number(day)}`, releasedAt: `2026-11-${day}T12:00:00Z`,
    artifacts: pairs.map(([provider, architecture]) => ({ provider, architecture })),
  }],
}));

export type CatalogueSort = "recent" | "name";

export function catalogueRows(boxes: PublishedBox[], { query, selectedProviders, architecture, sort }: {
  query: string;
  selectedProviders: string[];
  architecture: string;
  sort: CatalogueSort;
}) {
  const search = query.trim().toLowerCase();
  const rows = boxes.flatMap(box => {
    if (!`${box.name} ${box.description}`.toLowerCase().includes(search)) return [];
    const matching = box.versions.flatMap(version => {
      const artifacts = version.artifacts.filter(artifact =>
        (!selectedProviders.length || selectedProviders.includes(artifact.provider)) &&
        (!architecture || architecture === artifact.architecture)
      );
      return artifacts.length ? [{ ...version, artifacts }] : [];
    });
    if (!matching.length) return [];
    return [{ box, release: matching[0], artifacts: matching.flatMap(version => version.artifacts) }];
  });
  return rows.sort((left, right) => sort === "name"
    ? left.box.name.localeCompare(right.box.name)
    : right.release.releasedAt.localeCompare(left.release.releasedAt) || left.box.name.localeCompare(right.box.name));
}

export function boxPath(name: string) {
  return name.split("/").map(encodeURIComponent).join("/");
}

export function formatDate(value: string) {
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric", month: "short", year: "numeric", timeZone: "UTC",
  }).format(new Date(value));
}
