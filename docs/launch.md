# Cinc Boxes launch checklist

Keep this as the single decision record for a launch candidate. Replace each pending entry with the date, responsible person and a link to the evidence for that commit. A green build alone leaves the public launch pending. Never include raw credentials, callback queries or upload grants.

| Gate | Evidence to attach | Current evidence or action |
| --- | --- | --- |
| Candidate and release notes | Source commit, tag, reviewed changes, rollback image | [Release Please](https://github.com/damacus/cinc-boxes/pull/65) proposes 0.2.0. Confirm the final tag and digest. |
| Dependencies and tests | Locked installation, npm dependency tree, full suite, dependency PR results | [CI reports](https://github.com/damacus/cinc-boxes/actions/workflows/ci.yaml). Check the candidate's verification JSON for failures and skips. |
| Supply chain | Verify the exact GHCR digest, workflow identity and attached SPDX document | [Image workflow](https://github.com/damacus/cinc-boxes/actions/workflows/image.yaml). Pending for the release tag. |
| Documentation | Build the tagged handbook at root and the development site under the project path. Check the API file and archive checksums. | [Documentation workflow](https://github.com/damacus/cinc-boxes/actions/workflows/pages.yaml). Pending for the release tag. |
| Deployment | Validate chart lock, render and schema checks. Verify migration, restart and persistence on three replicas. | [Ironstone staging](https://github.com/damacus/home-ops/pull/5045) is separate from the public trial. Record the candidate report. |
| Seed inventory | Name, version, variant, source, byte count and digest for each archive | [ADR 0009](adr/0009-set-the-public-launch-boundary.md). Ten names, 78 current variants and one retained Ubuntu update fixture. Hold the two Ubuntu 26.04 QEMU mismatches. Reconcile any upstream changes. |
| Publisher approval | Named Bento maintainer approval of the exact inventory and all authorised publishers | Pending. The wider private mirror is outside the public seed. |
| Identity and moderation | Both OAuth providers, account linking, grants, revocation and denied anonymous metadata, HEAD and ranges | [Administration](registry.md). Repeat against the candidate with real provider callbacks. |
| Client compatibility | Stock authentication, publish, named add and update with Vagrant 2.4.9 and the stable launch client, plus Test Kitchen evidence | [ADR 0013](adr/0013-support-the-stock-vagrant-publisher.md). Record exact client versions, provider, architecture and SHA-256. Local acceptance covers only part of this gate. |
| Hosting and traffic | OSUOSL agreement, DNS, TLS, upstream DDoS provision, agreed ceiling and measured concurrent throughput | [Hosting proposal](adr/0016-propose-hosting-bento-boxes-at-cinc.md) and [traffic controls](security-controls.md). Pending host agreement. |
| Operations and recovery | Alert delivery, incident ownership, measured recovery time, matched restore, verified bytes and restored revocations | [Recovery procedure](operations.md) and [ADR 0012](adr/0012-name-public-service-owners.md). Confirm named owners and capture candidate evidence. |
| Public trial and decision | OSUOSL end-to-end trial at boxes.cinc.sh, clean named install and update, explicit approval and rollback owner | Pending. Record the decision after the preceding gates pass. |

## Accessibility review

On 22 December 2026, Chrome keyboard and axe checks covered the twelve main handbook pages and the catalogue landing page at 375 and 1280 CSS pixels. After correcting the mobile logo label, edition landmark and skip navigation, all 26 checks reached the main content without page overflow or automated violations. Repeat these checks for the candidate. Screen reader and signed-in administration checks remain outstanding.

## Collect a repeatable report

Use a clean tagged checkout with Node.js 26, npm, Docker Compose, ORAS, Cosign, Helm and kubeconform. Run the following from its root. Helm uses the dependency lock and the deployment check renders the optional workers without installing them.

```sh
npm ci
node scripts/release-report.mts --deployment
```

For the stock client check, provide Vagrant, the Ruby dependencies described in the [acceptance instructions](../README.md#verify-a-stock-bento-publication), a clean Bento checkout and a verified Parallels ARM64 archive.

```sh
export BOX_ACCEPTANCE_BENTO=/absolute/path/to/bento
export BOX_ACCEPTANCE_ARCHIVE=/absolute/path/to/verified.box
node scripts/release-report.mts --deployment --acceptance
```

Attach `reports/verification.json` and `reports/verification.md`. Save the report before rerunning. The test creates a disposable registry and never boots the guest. A failed check returns a non-zero exit code. An omitted check is marked skipped. Confirm the source is clean and tie the deployed digest to the reviewed commit.
