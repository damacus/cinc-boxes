# Publish original Artifacts from RustFS

Store the original .box bytes in a private S3-compatible RustFS bucket under immutable SHA-256 keys. Stream resumable multipart uploads through any app replica and expire abandoned staging after 24 hours of inactivity. Application replicas share PostgreSQL and RustFS, so they require no application persistent volume.

A maintainer moves a Release from Draft to Publishing. Once all Artifacts are readable, a conditional write advances the public metadata snapshot. That write is the public commit point. PostgreSQL reconciles the Published state after a retry, and the previous snapshot stays available until the write succeeds. Vagrant metadata and downloads continue from RustFS during a PostgreSQL interruption.
