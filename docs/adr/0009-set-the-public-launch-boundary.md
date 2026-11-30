---
status: accepted
---

# Set the public launch boundary

Require an end-to-end trial on OSU Open Source Lab before launching Cinc Boxes publicly. Any fallback public host requires a separate decision. The public trial must exercise a fresh named Vagrant install and update at `https://boxes.cinc.sh`. Require a named Bento maintainer's documented sign-off on the exact seed inventory and the people authorised to publish under `bento/*` before public launch. [Hosting agreement](0016-propose-hosting-bento-boxes-at-cinc.md)

Open catalogue browsing and search to everyone. Require authentication for Vagrant metadata and archive transfers under [ADR 0015](0015-protect-public-downloads-and-cap-egress.md). Start publishing with Bento as the only namespace, using verified maintainer access.

Seed the public catalogue with ten Bento box names. Use Ubuntu 22.04, 24.04 and 26.04 LTS, AlmaLinux 9 and 10, Debian 12 and 13, Rocky Linux 9 and 10, and openSUSE Leap 16.0. This extends the Ironstone test selection to more guest platforms.

Use the newest retained release for each name with all its verified provider and architecture variants. Keep the older Ubuntu 24.04 Parallels ARM64 update fixture. The current candidate inventory covers 79 archives totalling 104.19 GB. It excludes the two Ubuntu 26.04 archives labelled QEMU that [ADR 0008](0008-curate-the-ironstone-catalogue.md) holds because their contents identify them as Libvirt. Ubuntu 26.04 is eligible to launch with the verified variants if Bento signs off on that exact inventory with the two archives excluded. Any release with an unverified variant still in its planned inventory stays in draft under [ADR 0001](0001-independent-vagrant-source.md).
