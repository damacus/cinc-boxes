---
layout: cinc
title: Publish a box
permalink: /publish/
section: publish
---

A namespace identifies a publisher, such as `local` in
`local/ubuntu-24.04`. Sign in under **Account** and ask a registry administrator to grant
your provider ID access to the namespace. Your account lists grants, drafts
and recent uploads. If an upload stops, select the same file to resume.

1. Open **Publish** while signed in, or enter a maintainer token.
2. Create or select the box, then create a draft release with an exact version.
3. Upload the original `.box` archive for each provider and architecture.
4. Publish the release after the planned variants have passed verification.
5. Open the public box page and try the generated install command on a clean
   Vagrant environment.

A name, version, provider and architecture identify one archive. The registry
checks archive metadata and records SHA-256. Publish corrected archive bytes
with a new version so projects pinned to the original continue to resolve.

## Import historical releases

Use `scripts/import-boxes.mjs` with an inventory identifying each archive and
its upstream catalogue. Each entry names the box, exact version, provider,
architecture, local `file` basename and artifact `source_url`. Provide either
`catalogue_file` or `catalogue_url` for the upstream evidence. The optional
`expected_bytes` field adds a length check. The importer verifies upstream
checksums where available and holds uncertain variants. Set
`BOX_IMPORT_TOKEN` for publish mode.

```sh
node scripts/import-boxes.mjs --plan inventory.json --directory ./archives \
  --origin http://127.0.0.1:4174 --publish
```

Use `scripts/import-oci.mjs` with ORAS, Cosign, a trusted public key, a
digest-pinned reference and a signed attestation. It verifies provenance and
imports the original archive through the same publication path.
[Signed OCI input decision](../../adr/0004-accept-signed-oci-input.md)
