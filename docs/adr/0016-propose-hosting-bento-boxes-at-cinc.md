---
status: accepted
---

# Host Bento boxes at boxes.cinc.sh

HashiCorp plans to end HCP Vagrant operations on 31 December 2026. Launch Cinc Boxes at `https://boxes.cinc.sh` after documented Bento sign-off and a successful OSU Open Source Lab trial. Bento retains ownership of its build recipes, release decisions and publisher identity. [HashiCorp deprecation notice](https://developer.hashicorp.com/hcp/docs/vagrant/hcp-vagrant-eol) · [Bento project](https://github.com/chef/bento)

## Decision

- **Bento owns releases.** Before public launch, record a named Bento maintainer's sign-off on the exact seed inventory and on who can publish under `bento/*`. Verified Bento maintainers then own subsequent releases.
- **Cinc operates distribution.** Cinc Boxes serves versioned metadata and original archives, documents the migration, and owns publisher access, incident response, backups and restores. Confirm the named Cinc service owners and the split of responsibilities with OSUOSL before launch. [Service ownership](0012-name-public-service-owners.md) · [Stock Vagrant publishing](0013-support-the-stock-vagrant-publisher.md)
- **Use one public address.** Serve the registry at the root of `https://boxes.cinc.sh`. This supersedes the base path in [ADR 0010](0010-serve-the-public-registry-under-boxes.md). Users can select the registry explicitly during the pilot. Change Kitchen's built-in default after production acceptance and authenticated Kitchen checks on a fresh developer machine and a clean CI runner. Keep catalogue browsing open and require authentication for Vagrant metadata and downloads. [Kitchen source selection](0006-accept-custom-box-urls-in-kitchen.md) · [Download access](0015-protect-public-downloads-and-cap-egress.md)

## Migration and launch

1. **Preserve the inventory before shutdown.** Export or retain the upstream catalogue metadata and original archives. Start with the curated ten-name Bento seed and its older Parallels ARM64 update fixture. Keep the wider verified inventory available for later imports. [Public seed](0009-set-the-public-launch-boundary.md)
2. **Verify every imported variant.** Keep the original name, version, provider and architecture. Preserve the archive bytes and compare SHA-256 with upstream where available. Record when a digest was calculated locally. Hold variants with uncertain identity or a checksum mismatch. [Import rules](0001-independent-vagrant-source.md)
3. **Prove the service at the exact proposed address.** Confirm DNS and TLS, storage and egress capacity, and named service owners. Exercise an authenticated named install and update in stock Vagrant, a resumed multi-gigabyte download, and a maintainer publish. Check the copied Kitchen configuration against a published box. [OSUOSL trial](0009-set-the-public-launch-boundary.md) · [Hosting evaluation](0011-evaluate-managed-osuosl-services.md)
4. **Agree the cutover with Bento.** Publish migration instructions for existing Vagrant users and fresh CI runners, including how to select the new registry and re-add a box if Vagrant retains its previous metadata URL. Keep the verified inventory exportable so Bento can migrate or mirror it if the service cannot sustain demand.

## Alternative

Bento's hosting discussion also proposes GitLab Packages and Pages. That would give Bento a simpler static distribution path. Cinc Boxes would take on more operational work in exchange for preserving the named registry and update workflow and giving Bento maintainers one place to publish. If Bento prefers another host, the verified inventory can still support that migration. [Bento hosting RFC](https://github.com/chef/bento/issues/1699)
