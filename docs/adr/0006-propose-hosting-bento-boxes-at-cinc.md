---
status: proposed
---

# Host Bento boxes at boxes.cinc.sh

HashiCorp plans to end HCP Vagrant operations on 31 December 2026. Propose that Cinc Boxes take over distribution of Bento's published Vagrant boxes at `https://boxes.cinc.sh`, with Bento's consent and a successful OSU Open Source Lab trial. Bento would retain ownership of its build recipes, release decisions and publisher identity. [HashiCorp deprecation notice](https://developer.hashicorp.com/hcp/docs/vagrant/hcp-vagrant-eol) · [Bento project](https://github.com/chef/bento)

## Decision

- **Bento owns releases.** Bento maintainers approve the inventory and any subsequent releases under `bento/*`. Cinc grants verified Bento maintainers access to publish through the existing registry workflow.
- **Cinc operates distribution.** Cinc Boxes serves versioned metadata and original archives, documents the migration, and owns publisher access, incident response, backups and restores. Confirm the named Cinc service owners and the split of responsibilities with OSUOSL before launch. [Registry operations](../../README.md#deploy)
- **Use one public address.** If accepted, use `https://boxes.cinc.sh` as the public registry base instead of the previously considered `https://cinc.sh/boxes`. Users can select the new registry explicitly during the pilot. Change Kitchen's built-in default only after the production endpoint passes acceptance. Keep catalogue browsing open and require a Cinc-issued download token for Vagrant metadata and archives, including resumable downloads. Document the token setup for developer machines and CI.

## Migration and launch

1. **Preserve the inventory before shutdown.** Export or retain the upstream catalogue metadata and original archives. Start with the newest verified release of Ubuntu 22.04, 24.04 and 26.04 LTS, AlmaLinux 9 and 10, Debian 12 and 13, Rocky Linux 9 and 10, and openSUSE Leap 16.0. Keep the older Ubuntu 24.04 Parallels ARM64 release as an update fixture and the wider verified inventory available for later imports.
2. **Verify every imported variant.** Keep the original name, version, provider and architecture. Preserve the archive bytes and compare SHA-256 with upstream where available. Record when a digest was calculated locally. Hold variants with uncertain identity or a checksum mismatch. [Import rules](0001-independent-vagrant-source.md)
3. **Prove the service at the exact proposed address.** Confirm DNS and TLS, storage and egress capacity, and named service owners. Exercise an authenticated named install and update in stock Vagrant, a resumed multi-gigabyte download, and a maintainer publish. Check the copied Kitchen configuration against a published box. [Deployment decision](0005-publish-cinc-boxes-as-a-standalone-project.md) · [OSUOSL hosting services](https://osuosl.org/services/hosting/)
4. **Agree the cutover with Bento.** Publish migration instructions for existing Vagrant users and fresh CI runners, including how to select the new registry and re-add a box if Vagrant retains its previous metadata URL. Keep the verified inventory exportable so Bento can migrate or mirror it if the service cannot sustain demand.

## Alternative

Bento's hosting discussion also proposes GitLab Packages and Pages. That would give Bento a simpler static distribution path. Cinc Boxes would take on more operational work in exchange for preserving the named registry and update workflow and giving Bento maintainers one place to publish. If Bento prefers another host, the verified inventory can still support that migration. [Bento hosting RFC](https://github.com/chef/bento/issues/1699)
