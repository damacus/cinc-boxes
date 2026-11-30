---
status: accepted
---

# Accept signed OCI input alongside direct uploads

Prove direct .box uploads to RustFS first, then use OCI as a second way for maintainers to submit the same bytes. The importer pins the OCI manifest by digest, verifies an in-toto attestation with a trusted key, and checks that the signed Box name, exact version, provider, architecture, byte count and checksum match the submitted Artifact.

Both inputs use the same upload and publication path. OCI adds verified provenance for publishing, while Vagrant continues to discover and download the original .box bytes over HTTPS.
