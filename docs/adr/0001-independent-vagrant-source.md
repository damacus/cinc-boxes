---
status: accepted
---

# Offer an independent Vagrant source

Cinc Boxes is an independent open-source registry with its own endpoint. Preserve the Vagrant client contract and original box bytes for imported releases, so users can choose Cinc Boxes as their source. Adoption does not depend on control of HashiCorp hostnames or an upstream cutover.

A release is Published once Vagrant can discover and download it. While publication is pending, Vagrant continues to see the last published metadata.

Preserve the original namespace and name when importing a historical release. Only verified maintainers of that namespace may publish new releases under it. Start the import inventory with the Bento boxes already downloaded to the NFS share.

Record the exact upstream name, version, provider and architecture before making an imported variant public. Compute SHA-256 from the local archive and compare it with the upstream checksum where available. For historical seeding, if any planned variant is held for uncertain identity or failed verification, keep its release in draft and continue with verified releases. [ADR 0013](0013-support-the-stock-vagrant-publisher.md) defines how a maintainer can extend a published release.

If reliable records establish a variant's identity and upstream did not publish a checksum, the variant can still be published. Serve the locally computed SHA-256 in Vagrant metadata and record that the checksum was computed locally.

A box name, version, provider and architecture identify exactly one archive. Re-importing the same SHA-256 is a no-op. Reject an import with a different SHA-256 for that identity and preserve the existing archive.
