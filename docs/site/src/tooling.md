---
layout: cinc
title: Developer tooling
permalink: /tooling/
section: tooling
---

Run these examples from a Cinc Boxes checkout after `npm ci`. Replace the example origin and select a published variant. Use the same trusted registry throughout.

## Check a project and pin a release

```sh
export VAGRANT_SERVER_URL=https://boxes.example.org
node scripts/box.mts doctor --box local/ubuntu-24.04 --provider parallels --arch arm64
node scripts/box.mts lock --box local/ubuntu-24.04 --provider parallels --arch arm64
node scripts/box.mts verify --archive ./ubuntu.box
```

Doctor checks metadata, download access and literal settings in local project files without executing them. Run it from the project directory using an absolute script path if needed. Review and commit `box.lock.json`. Pass an explicit `--version` to pin a specific release. Omit `--archive` to check the pin without hashing a local file. See the [CLI guide](https://github.com/damacus/cinc-boxes/blob/main/docs/box-cli.md) for protected downloads and updating a lock.

## Find updates

Request `GET /api/v1/catalogue/local/ubuntu-24.04?provider=parallels&architecture=arm64` on your registry. The v1 feed lists public releases matching both filters. An empty list means the box exists without that combination. A missing or withdrawn box returns 404.

Copy the [Renovate example](https://github.com/damacus/cinc-boxes/tree/main/examples/renovate) and change the origin, provider and architecture. The manager reads a double-quoted box name followed by an optional box URL and a three-part version pin. It always queries the configured registry. Review the proposed change and regenerate the lock for that exact version.

## Check freshness and provenance

```sh
node scripts/freshness.mts --stale-days 90 --warn-days 180 --fail-on-warning
```

Omit `--box` to scan the catalogue or repeat it to select names. The JSON report uses time since publication as a proxy for image age. It flags variants missing since the preceding release. Guest support dates apply only to exact recognised Bento names. Follow the linked vendor policy before relying on a date. Unknown dates and minimum support windows need review. With `--fail-on-warning`, warnings exit with code 2. A failed report exits with code 1.

On the box page expand the SHA-256 details to inspect publisher declarations and the most recent registry integrity check. A publisher can link a build or attestation using the [publish action](https://github.com/damacus/cinc-boxes/tree/main/.github/actions/publish-box). Verify those claims separately. The registry check covers archived bytes.

## Mirror to a private registry

Reserve the destination names and check redistribution rights. Supply a separate destination publishing token in `BOX_IMPORT_TOKEN`.

```sh
node scripts/mirror.mts --origin https://private.example.org --box local/ubuntu-24.04 --dry-run
```

Review the plan before replacing `--dry-run` with `--publish`. The job selects the highest active numeric release per name. If upstream withdraws a copied release, an administrator must review and revoke the private copy. See the [mirror guide](https://github.com/damacus/cinc-boxes/blob/main/docs/mirror.md).
