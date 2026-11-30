---
status: accepted
---

# Publish original Artifacts from RustFS

Store the original .box bytes in a private S3-compatible RustFS bucket under immutable SHA-256 keys. Stream resumable multipart uploads through any app replica and expire abandoned staging after 24 hours of inactivity. Application replicas share PostgreSQL and RustFS, so they require no application persistent volume.

A maintainer moves a Release from Draft to Publishing. Once all Artifacts are readable, a conditional write advances the public metadata snapshot. That write is the public commit point. PostgreSQL reconciles the Published state after a retry, and the previous snapshot stays available until the write succeeds. RustFS remains the source of Vagrant metadata and archives during a PostgreSQL interruption. Protected requests return a retryable `503 Service Unavailable` whenever current authorisation or revocation status cannot be checked. [Download access](0015-protect-public-downloads-and-cap-egress.md)
