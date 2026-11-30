---
status: accepted
---

# Accept custom box URLs in Kitchen configuration

Users must be able to paste a box source URL into `kitchen.yml` for `kitchen-vagrant`, `kitchen-parallels` and `kitchen-virtualbox`, without first saving a separate file. Cinc Boxes, another installation and internal mirrors are valid sources. A box can be used from its source URL without an entry in the curated catalogue.

Support two source forms. An exact archive URL identifies one `.box` file. A registry URL, box name and exact version let Kitchen select the archive for the requested provider and architecture. Both forms support independently hosted sources. Use existing Test Kitchen configuration conventions where possible. Field names in examples are illustrative until the driver interfaces are agreed.

An exact archive URL is sufficient on its own. Users may supply a SHA-256 in `kitchen.yml` for Kitchen to verify. For registry lookups, use the checksum from the registry metadata when it is present.

Use Vagrant's existing box metadata format for registry lookups. A registry or mirror can serve Vagrant and both native drivers from the same metadata and provider-specific archives.

Move Kitchen's built-in default registry from Vagrant Cloud to `https://boxes.cinc.sh`. Users and teams can override the built-in default, and a source explicitly selected in `kitchen.yml` takes precedence. This is a Kitchen default. Independently operated registries and mirrors can serve compatible boxes under their own URLs.

HCP Vagrant operations end on 31 December 2026. [HashiCorp deprecation notice](https://developer.hashicorp.com/hcp/docs/vagrant/hcp-vagrant-eol)

Exercise a fresh named Vagrant install and update at the public registry as part of launch acceptance. Continue native Parallels and VirtualBox work in parallel. Switch Kitchen's built-in default after the public endpoint passes acceptance and Kitchen can obtain and use a Cinc token on both a fresh developer machine and a clean CI runner. Verify the CI flow runs unattended. Users can select the registry explicitly during the pilot.

Retain verified public Bento builds from 1 October 2025 onward, including builds fetched from HCP Vagrant. Also retain `bento/ubuntu-24.04` version `202508.03.0` for Parallels ARM64 so we can test an update to the newer release. Apply the identity and checksum rules in [ADR 0001](0001-independent-vagrant-source.md) and the catalogue selection in [ADR 0008](0008-curate-the-ironstone-catalogue.md).
