# Rehearse a restore

Run from the repository root with Node 26, dependencies installed and a local
Docker Compose daemon. Use a trusted machine with enough free space for the
database and all restored objects. PostgreSQL and RustFS use the versions in
`compose.yaml`, a unique project, fresh volumes, random per-run credentials and random loopback ports.
The registry runs on loopback with a fresh download token. The drill starts
no webhook or sync workers. Keep the original service and its credentials
out of this environment.

```sh
node scripts/restore.mts
BOX_RESTORE_TEST=1 node --test tests/restore.test.mjs
```

The first command generates a disposable fixture and prints one JSON report.
The second runs the regression suite including the Docker drill. The fixture
uses synthetic archive bytes shared by two versions and deliberately stale
metadata. It tests a named HTTP download. Run a stock Vagrant install and
update separately before reopening traffic.

## Use an existing checkpoint

Use a trusted, immutable export made while writers were stopped. PostgreSQL
dumps can execute SQL, and checksums alone cannot authenticate a backup.
Check out the corresponding registry revision. Keep the export outside the
checkout and restrict access to it and the report.

```sh
node scripts/restore.mts /path/to/checkpoint > recovery.json
```

Prepare the directory with a custom-format `pg_dump -Fc` file named
`database.dump` and one file per unique object body, named by its lowercase
SHA-256. Include all keys under the registry prefix, stripping the prefix and
leading slash. Include metadata and publication markers. Use this shape for
`checkpoint.json`, replacing the placeholders with 64-digit hex digests
and listing the complete object inventory.

```json
{
  "database": "<dump SHA-256>",
  "objects": {
    "published/metadata/local/fixture.json": "<metadata SHA-256>",
    "published/artifacts/<archive SHA-256>.json": "<marker SHA-256>",
    "artifacts/<archive SHA-256>.box": "<archive SHA-256>"
  },
  "name": "local/fixture",
  "revokedVersion": "2.0.0",
  "revokedService": "212a67a9-a5c3-4001-b839-727f0412beac"
}
```

Choose a box with both an active release and a revoked version with a retained
variant. Supply a service account UUID revoked by the checkpoint. The drill
checks its exclusion from publisher access and verifies the revoked version
is absent from metadata and returns HTTP 404. It checks anonymous metadata
denial, hashes every restored object, compares each indexed artifact with
its database digest and size, and downloads the first advertised provider
with authorisation to verify its checksum.

Only accept a zero exit and a JSON report. Record the checkpoint identity,
revision, object and artifact counts, download checksum, revocation checks and
`recoveryMs`. Timing starts with checkpoint validation after provisioning and
ends after verification. The drill removes its own project and volumes on
normal completion and on errors. After an interruption, identify its exact
`restore-<uuid>` project in the logs before cleaning it up.

An export cannot prove that a key omitted from its manifest was absent at
source. Compare the report to the independent backup inventory. Reconcile
all changes since the checkpoint, especially revocations, before following
the remaining [recovery steps](operations.md#rehearse-recovery).
