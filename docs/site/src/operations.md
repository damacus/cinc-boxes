---
layout: cinc
title: Registry operations
permalink: /operations/
section: operations
---

Open **Administration → Operations** on the registry. Upgrade the registry before the workers so that the schema and report endpoints are available. Keep the [worker runbook](https://github.com/damacus/cinc-boxes/blob/main/docs/operations.md) handy when investigating alerts.

## Capacity and retention

Set an archive capacity in GiB to model the space allocated to unique registered archives. Reserve headroom for staging, metadata, backups and storage overhead separately. The integrity worker records the latest total per UTC day. The estimate divides the space remaining by the daily growth between the earliest and latest samples in the past 30 days. It needs two distinct days and positive growth. If the latest sample predates yesterday in UTC, the estimate pauses until the integrity worker updates it. The dashboard still reports when registered bytes reach the selected capacity.

Choose a retention period from 1 to 3,650 days and select **Update preview**. Only unreferenced digests registered before the cutoff count. Existing archives start ageing at upgrade. References from drafts, revoked and published releases, uploads and Vagrant providers protect shared archives. The registry also excludes known Bento holds. Set `BOX_RECOVERY_SHA256` on registry replicas to a comma-separated list of lowercase SHA-256 digests to reserve additional recovery fixtures and operator holds. Invalid digests stop the preview. This estimate never deletes anything.

## Sync and integrity

Publishing runs of `scripts/sync-bento.mts` report each box and a final result using the Bento publishing grant. Metadata-only checks leave the registry unchanged. Compare the most recent run time with the job schedule. If a report cannot reach the registry the job fails and the dashboard may show an older result.

New and changed variants compare the current numeric release with the last successful report per box, by provider, architecture, version and advertised SHA-256. The first observation marks each variant as new. A source without checksums cannot reveal silent byte changes through metadata. Held variants stay out of publication. Inspect job logs for incomplete downloads or provider mismatches.

Select **Filter by digest** beside a check or paste a full SHA-256. Select **Show all digests** to clear the filter. The last 100 matching checks distinguish missing objects, byte mismatches and read errors. Follow [incident response]({{ '/recovery/' | relative_url }}) before repairing releases. History starts with the upgraded worker.

## Access and evidence

Review unrevoked CLI and service credentials by owner and last use. Service activity tracking starts at upgrade, so an older credential with no recorded use may still be needed. Issue a replacement, switch the consumer, confirm its activity and revoke the old credential. CLI owners issue their own replacements.

Under **Audit history**, apply the actor, action, target and UTC date filters before exporting. CSV covers every matching page up to 10,000 rows. Narrow the query for larger exports. Free-text reasons are omitted. Treat the download as private administrator data.

## Dependency checks and restore drills

The dashboard probes PostgreSQL, S3 bucket access and configured identity services with a three-second deadline. The S3 principal needs permission for HeadBucket. An unauthenticated identity API response of 401 confirms reachability only. No credentials are sent to identity services. If the database prevents administrator access, run `node server/dashboard.mts` inside the registry container to see the same states. An unavailable or timed out dependency produces a non-zero exit. Public liveness stays separate.

Run `node scripts/restore.mts` from a checkout with Docker to rehearse recovery with generated data. CI runs this fixture. For a trusted paired PostgreSQL and object checkpoint, follow [Rehearse a restore](https://github.com/damacus/cinc-boxes/blob/main/docs/restore.md). Save the JSON report with the checkpoint record. The measured interval excludes provisioning and fixture creation.
