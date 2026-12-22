# Mirror selected boxes to a private Cinc Boxes registry

Upgrade the destination to a version that includes lifecycle status in the publisher inventory before mirroring. The job refuses retired destinations and inventory entries without lifecycle data. Use a dedicated private registry with access controls already in place. Publishing makes the box available to that registry’s readers. Check redistribution rights first. Reserve the selected names for this job and run one writer at a time.

Set `VAGRANT_SERVER_URL` to the trusted upstream HTTPS origin. Supply `VAGRANT_CLOUD_TOKEN` only for protected upstream downloads. Store a separate destination namespace publishing token in `BOX_IMPORT_TOKEN`. The job needs this token even for a preview so it can check the private inventory. Both origins must use HTTPS except for loopback tests. Redirects are refused.

```sh
export VAGRANT_SERVER_URL=https://upstream.example
node scripts/mirror.mts --origin https://private.example --box bento/ubuntu-24.04 --box bento/debian-12 --dry-run
node scripts/mirror.mts --origin https://private.example --box bento/ubuntu-24.04 --box bento/debian-12 --publish
```

Each `--box` adds one exact name to the allowlist. With no mode flag the job previews changes without downloading archives or writing to either registry. It selects the highest numeric three-part version of each active box from the v1 catalogue. It skips older releases and keeps previous copies.

With `--publish`, the job downloads missing provider and architecture variants from the upstream origin. It checks each file’s size and SHA-256 against the catalogue before uploading any files for that version. Leave space in the temporary directory for one complete release. The digest checks transfer integrity and depends on a trusted upstream catalogue.

Unchanged published releases require no writes or downloads. The job records the source catalogue URL in release notes. Preserve those notes so retries recognise drafts and previously mirrored versions. The job refuses unrelated drafts and revoked private versions. After interruption, rerun with the same settings. A failed job can leave earlier boxes published or a draft partially uploaded.

After downloading, the job compares the current source variants, checksums, sizes and destination state with its original plan before the first write. It checks again before publication. These checks cannot lock both registries. A completed append can become visible through destination maintenance while the job is still running.

## Handle withdrawals

Schedule regular runs and alert on non-zero exit. Keep every mirrored name in the allowlist while monitoring it. If a mirrored version disappears, an archive changes or a recorded integrity check fails, inspect the named private release and confirm the upstream status. Use the private registry’s release moderation controls to revoke affected published versions. Leave affected drafts unpublished and investigate them separately. Rerun the preview after resolving the alert.

The job stops for withdrawn published releases and conflicting drafts of the selected version. It warns about stale drafts of other versions and leaves them unpublished so newer releases can proceed.

The mirror never uses administrator credentials or revokes releases itself. Existing copies remain available until an operator acts. Removing a name from the allowlist stops all checks for that box.
