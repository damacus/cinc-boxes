---
layout: default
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

For a public Bento deployment, `boxes.cinc.sh` is the proposed address.
The launch decision tracks maintainer approval, an OSU Open Source Lab trial,
and the requirements for fresh installs and updates.
[Bento hosting decision](https://github.com/damacus/cinc-boxes/blob/main/docs/adr/0016-propose-hosting-bento-boxes-at-cinc.md)

[Architecture decision records](https://github.com/damacus/cinc-boxes/tree/main/docs/adr)
