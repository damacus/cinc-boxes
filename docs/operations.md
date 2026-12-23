# Registry jobs and recovery

Upgrade all registry replicas to the same schema 9 build before enabling scheduled jobs. The Helm chart shares the application image pin. Override its image tag with a published digest containing the workers. All three jobs are off by default. Each uses a separate Secret and forbids overlapping runs of that job. Pause all three during maintenance.

| Helm setting | Default UTC schedule | Secret fields |
| --- | --- | --- |
| `operations.integrity.enabled` | Hourly at minute 17 | `DATABASE_URL`, `BOX_S3_BUCKET`, `BOX_S3_ENDPOINT`, read-only S3 credentials and the registry's optional prefix and region |
| `operations.webhooks.enabled` | Every minute | `DATABASE_URL`, `BOX_WEBHOOK_URL`, `BOX_WEBHOOK_SECRET` |
| `operations.bento.enabled` | Daily at 02:35 | `BOX_IMPORT_TOKEN` for a Bento publisher |

See [Registry operations](site/src/operations.md) for the administrator dashboard and [Rehearse a restore](restore.md) for the isolated checkpoint drill.

## Keep the Bento archive current

Run `node scripts/sync-bento.mts` to check the 43 names in `scripts/bento-names.json`. This reads only catalogue metadata. Review additions to the list explicitly. The synchroniser compares active versions numerically, ignores superseded builds and skips the four known QEMU provider conflicts in `scripts/bento-holds.json`. The holds apply to those exact filenames. Review a corrected upstream archive before removing a hold.

Supply `--directory /archive --retained /archive/manifest.json` to use an existing archive directory and download missing current files. The retained JSON array supplies a filename and SHA-256 per record. For new builds without an upstream digest the registry records a locally computed checksum. Run in a trusted directory with space for the missing files, write permission and hard link support. The process streams to unique temporary files and never replaces a retained archive.

Add `--publish --origin https://boxes.example.org` with the publisher token in the environment to publish. For Helm set `operations.bento.claim` to the existing archive PVC, `operations.bento.retained` to the manifest path relative to its root and `operations.bento.origin` to the registry HTTPS origin. Set the retained path to `launch-2026-11-30/manifest.json` for the original archive layout.

The worker checks hashes and embedded provider metadata for the complete eligible release before it starts uploads. A failed check holds that release and logs its filename. Investigate the source and retain the evidence. Other names continue. Rerunning resumes matching uploads. A publisher can explicitly append missing variants to an existing release. Ordinary portal uploads keep their draft-only behaviour. Existing published bytes remain immutable. Newly appended variants may become visible separately during publication retries.

A successful sync writes a hidden receipt per box in the archive directory. The next scheduled run skips unchanged releases for that origin. Remove a receipt from the working directory to recheck a release after a restore. A metadata-only check never writes receipts.

## Verify stored objects

Run `node server/operations.mts integrity` to stream up to five objects, oldest checks first. Set `BOX_CHECK_BATCH` from 1 to 100 to tune storage traffic. Successful objects become eligible after seven days and failures after one hour. A size mismatch, hash mismatch or unreadable object produces a failing job and an integrity metric. Investigate the digest in the job log. Revoke affected releases while recovering the original bytes from a verified copy. No automatic deletion or repair takes place.

## Deliver signed events

Run `node server/operations.mts webhooks` with an operator-configured HTTPS receiver and a random signing secret of at least 32 characters. Outbound redirects are disabled. Authorise the receiving host in the deployment's egress policy.

The worker sends JSON containing `id`, `event`, `name`, `version` and `occurredAt`. Box lifecycle events have a null version. Events include `release.published`, `release.revoked`, `release.restored`, `box.active`, `box.deprecated` and `box.retired`. Each request carries a Unix timestamp in `X-Cinc-Timestamp`. Validate `X-Cinc-Signature` as `sha256=` followed by the lowercase hexadecimal HMAC-SHA256 over the timestamp, one ASCII period and the raw body. Check freshness, compare in constant time and deduplicate by event ID.

Publishers select namespace events on **Publish → Webhooks**. The operator controls the single receiver and signing key. The initial selection includes all events. Changing a selection only affects future events. The worker records each delivery result for seven days without storing request bodies, receiver URLs or signing keys in the history. The publisher dashboard shows up to 50 recent attempts.

The outbox commits with each change. Enabling delivery can send the preceding seven days of events. Receivers should return a 2xx response within ten seconds. Delivery order can vary and duplicate delivery is possible. Each invocation claims up to 25 events. Failed attempts back off exponentially for up to eight attempts. Investigate failed jobs before the seven-day retention period expires.

## Rehearse recovery

1. Close both routes and suspend scheduled workers and reconciliation. Drain uploads and stop background writers on all replicas.
2. Record the image digest and a matched database backup and bucket checkpoint. Include object prefixes, metadata and manifests.
3. Restore into a separate PostgreSQL database and bucket. Keep outgoing webhooks and publishers disabled. Verify object counts and compare every artifact against its database size and SHA-256. Existing successful check timestamps may skip objects, so use a fresh verification history in the isolated copy.
4. Verify metadata, moderation, authorisation and a named Vagrant update. Check service account revocations since the checkpoint before reopening access.
5. Move stale sync receipts aside. Reconcile outstanding webhook events with the receiver before restarting workers. Keep the previous checkpoints until the recovered service is verified.
