---
status: accepted
---

# Curate the Ironstone catalogue

Seed Ironstone with Ubuntu 22.04, 24.04 and 26.04 LTS, AlmaLinux 9 and 10, and Debian 13. Use the newest retained Bento release for each selected box name and keep the older Ubuntu 24.04 Parallels ARM64 release as the update fixture. Include every retained provider and architecture for each selected release.

Keep the full verified Bento archive and catalogue metadata on the NAS for future imports. The local selection covers the Ubuntu, Enterprise Linux and Debian environments we want to exercise. Amazon Linux, FreeBSD and AlmaLinux 8 are outside this selection.

Hold the two QEMU-labelled Ubuntu 26.04 artifacts. Their hashes match the corresponding Libvirt artifacts, and both archives declare Libvirt in their embedded metadata. The verified local selection contains 49 archives totalling 72.68 GB.
