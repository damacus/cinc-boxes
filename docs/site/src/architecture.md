---
layout: cinc
title: How the registry works
permalink: /architecture/
section: architecture
---

| Part | What it does |
| --- | --- |
| Registry | Serves the catalogue UI, Vagrant metadata and downloads, and the publisher API. |
| PostgreSQL | Stores release and upload state, namespace grants, and searchable catalogue records. |
| S3-compatible storage | Holds staged upload parts, immutable archives addressed by SHA-256, and published metadata. |
| Vagrant and Test Kitchen | Select a version and variant from the metadata and download its archive. |

Publication verifies the archive before exposing the new release. Until the
public metadata update succeeds, clients see the last published metadata.
An interrupted publish can be reconciled using the stored release state.
Keep published names and archive digests stable when migrating between hosts.

## Bento hosting proposal

Cinc Boxes proposes to distribute Bento's published Vagrant boxes at
`https://boxes.cinc.sh`, subject to Bento maintainer sign-off and a successful
trial at the OSU Open Source Lab. Bento would continue to own its recipes
and releases. Cinc Boxes would operate the registry and serve the original
archives with their existing names, versions, providers and architectures.

The public catalogue would be open to browse. Vagrant metadata and archive
downloads would require a Cinc token. Before launch, the trial must prove
authenticated stock Vagrant installs and updates, resumable downloads and
maintainer publishing. Kitchen's default would change after token-based installs
work on a fresh developer machine and a clean CI runner.
[Bento hosting decision](https://github.com/damacus/cinc-boxes/blob/main/docs/adr/0016-propose-hosting-bento-boxes-at-cinc.md)

[Architecture decision records](https://github.com/damacus/cinc-boxes/tree/main/docs/adr)
