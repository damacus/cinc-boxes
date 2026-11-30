# Cinc Boxes

Cinc Boxes is an independent Vagrant box source. Browse and filter the public catalogue, open a release, and copy a Vagrant or Test Kitchen configuration. Maintainers use **Publish** to create releases and upload original `.box` files. The Cinc mark comes from the [Cinc Project site](https://cinc.sh/).

See the [architecture decisions](docs/adr/) for the registry design and repository ownership. The source code is available under the [Apache License 2.0](LICENSE).

## Run locally

Install dependencies with `npm ci`, then run `npm run build`. [The disposable Compose file](deploy/dependencies.compose.yaml) can start PostgreSQL 17 and RustFS on loopback. Set its required credentials, create a private RustFS bucket, and configure the registry:

| Variable | Value |
| --- | --- |
| `DATABASE_URL` | PostgreSQL URI for the catalogue database |
| `BOX_S3_ENDPOINT`, `BOX_S3_BUCKET` | RustFS S3 endpoint and private bucket |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | Credentials scoped to the dedicated bucket or prefix |
| `BOX_S3_PREFIX`, `BOX_S3_REGION` | Optional object prefix and S3 region |
| `BOX_NAMESPACE_MAINTAINERS` | Optional JSON map from verified namespace to a SHA-256 token digest or an array of digests |
| `BOX_PUBLIC_ORIGIN` | Canonical HTTPS public origin in deployed environments |
| `BOX_TAR` | Optional bsdtar path. The image includes it. |

Run `node server/index.mjs` from this directory, then open the loopback portal on port 4174. Vite can provide hot reload with `npm run dev`. Add `?demo` on the Vite URL for example listings.

Generate a high-entropy token for each verified maintainer and give it to them separately. The registry stores only the token digest. Deployment configuration inserts new grants and leaves existing grants intact. To revoke a grant, use a database transaction to set `namespace_maintainers.verified_at` to NULL for the matching namespace and digest. Remove the same digest from the publisher Secret. Replica restarts preserve a recorded revocation.

## Deploy

[The Kubernetes manifest](deploy/ha.yaml) targets a pre-installed CloudNativePG operator, two PostgreSQL instances with required synchronous commits, and three app replicas. Build the image with `docker build -t cinc-boxes:ha-local .` and use an immutable image reference for a shared deployment. Supply `BOX_PUBLIC_ORIGIN` in ConfigMap `cinc-boxes-config`, the RustFS settings in Secret `cinc-boxes-object-store`, and `BOX_NAMESPACE_MAINTAINERS` in Secret `cinc-boxes-publisher`. CloudNativePG provides the database credentials. The storage topology uses no application PVC.

Use a private bucket or dedicated prefix. The app identity needs read, write, list-multipart, copy and abort access to that prefix. With bucket-admin credentials, run `node scripts/configure-bucket.mjs` to add an incomplete multipart lifecycle rule for interrupted server-side promotion. The rule preserves existing bucket lifecycle rules. Keep the stored PostgreSQL data and RustFS objects backed up together.

PostgreSQL owns upload sessions, grants, catalogue search and release state. A session can resume through any replica using its selected variant and SHA-256. RustFS holds staged parts and immutable content-addressed files. The application expires staging after 24 hours without activity. A release transitions from Draft to Publishing, verifies the artifact is available, and conditionally replaces its public RustFS metadata. That conditional write is the public commit point. PostgreSQL reconciliation retries unfinished publications and preserves any metadata already made visible.

A PostgreSQL interruption leaves last-published Vagrant metadata, box details and ranged downloads available from RustFS. Search and publishing require PostgreSQL. With two database instances and required synchronous commits, writes may pause while the standby is unavailable. The public endpoint remains independent of HashiCorp and Fastly is deferred.

## Import historical releases

Create a JSON array of records with `name`, exact `version`, `provider`, `architecture`, local `file` basename and `source_url` for the artifact. Include `catalogue_file`, a retained catalogue JSON file alongside the plan, or `catalogue_url`, the upstream HTTPS catalogue. The importer checks the exact identity and source location against this record. Optional `expected_bytes` adds a length check. It verifies upstream checksums where present and records where the served SHA-256 came from.

```sh
node scripts/import-boxes.mjs --plan inventory.json --directory /path/to/bento-boxes
node scripts/import-boxes.mjs --plan inventory.json --directory /path/to/bento-boxes \
  --origin https://boxes.example.org --publish
```

Publish mode reads `BOX_IMPORT_TOKEN` from the environment. Use a verified namespace token. Failed or uncertain entries are held with a reason. Re-importing an identical variant is a no-op. A different digest for the same variant is a conflict. Publish groups all verified variants for a release after staging.

For signed OCI input, use ORAS and Cosign 3 with a trusted public key and an in-toto attestation bundle. The manifest must have a pinned SHA-256 digest and one layer of media type `application/vnd.cinc.vagrant.box.v1`. The signed predicate binds the box name, exact version, provider, architecture, SHA-256 and byte count. The OCI importer submits the same original bytes through the multipart API.

```sh
node scripts/import-oci.mjs --origin https://boxes.example.org \
  --reference registry.example.org/cinc/bento@sha256:<digest> \
  --bundle attestation.sigstore.json --key trusted.pub \
  --name bento/ubuntu-24.04 --version 202510.26.0 \
  --provider parallels --architecture arm64 --publish
```

## Use Vagrant and Test Kitchen

Set `VAGRANT_SERVER_URL` to the independent registry to install a named box. The explicit metadata route is `/metadata/<namespace>/<box>.json`. Clients that installed a box from a different registry may need to re-add it to pick up this metadata URL. The box page supplies a `kitchen-vagrant` configuration.

The local Bento pilot uses Parallels ARM64. The catalogue distinguishes documented providers, legacy artifact formats, and platform-specific native Kitchen drivers. Other variants need runtime verification before advertising a tested path. SoftLayer is tracked in [Test Kitchen #2155](https://github.com/test-kitchen/test-kitchen/issues/2155).

## Verify

Run `npm run check`, `npm run build` and `npm test`. To include service-backed checks, supply a disposable `BOX_TEST_DATABASE_URL`, RustFS settings and `BOX_TEST_S3=1`. Set `BOX_TEST_OCI=1` with ORAS and Cosign 3 on PATH to include the signed OCI checks.
