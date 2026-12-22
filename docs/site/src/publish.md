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

## Manage releases

On **Publish → Releases**, select a box and draft. Drop several archives or choose files. Set a provider and architecture for each file. Uploads run in sequence. Retry a failed item before switching drafts or leaving the page. To resume later, select the original file and variant again.

**Release readiness** compares the verified variants with the last published release. A missing previous variant is a warning. Resolve any gaps in the planned inventory before publishing. The browser waits for an empty queue and no active uploads. **Refresh** checks for changes made by other publishers.

**Schedule publication** uses the displayed local time zone. The registry checks due drafts every 30 seconds and rechecks access, verified variants and open uploads. Use a credential that will remain valid until publication. Logging out or revoking access can prevent publication. Scheduling applies to the draft as it exists when the job runs. Cancel or reschedule before editing it. A manual publication supersedes the schedule. Review failed schedules on the draft and submit a new time after fixing the cause.

## Review a namespace

Choose a namespace with an existing box in **Publish**.

- **Analytics** shows full downloads, transferred bytes including ranges, and storage by box. Expand a row for each variant. Storage counts shared bytes once per variant, including drafts.
- **Webhooks** selects which future events go to the operator's configured HTTPS receiver. The initial subscription includes every event. Clearing every checkbox stops new events. Previously queued events can still arrive. Inspect the latest 50 attempts over seven days, including failures and retries.
- **Descriptions** lets you change several box descriptions. Preview each difference and apply the changes. Each box saves independently. Check individual results and refresh before reapplying conflicting edits. Archive contents are unchanged.

## Publish from GitHub Actions

The [publish-box action and example workflow step](https://github.com/damacus/cinc-boxes/tree/main/.github/actions/publish-box) upload an archive to an existing draft with a namespace service account. The default leaves the draft open. Verify the complete set of variants before releasing it.

## Publish an existing Bento build

Use a clean Bento checkout with its Ruby dependencies installed and a passing build in `builds/testing_passed`. Check the configured Vagrant Cloud account in the Bento build settings. That namespace must match your Cinc grant. Have your secret manager set `VAGRANT_CLOUD_TOKEN` to a Cinc publisher credential before running the commands. Use a dedicated Vagrant home.

```sh
: "${VAGRANT_SERVER_URL:?Set the target Cinc registry origin first}"
: "${VAGRANT_CLOUD_TOKEN:?Inject a Cinc publisher token first}"
export VAGRANT_HOME="$(mktemp -d)"
vagrant cloud auth whoami
find builds/testing_passed -name '*_metadata.json'
```

Check the target origin, namespace, version and provider before publishing. From the checkout root, pass one metadata file printed above. Bento invokes stock Vagrant and releases the build. Use paths without spaces.

```sh
: "${BENTO_METADATA:?Set the path of the verified build metadata}"
bundle exec ruby -Ilib bin/bento upload "$BENTO_METADATA"
```

Check the released variant in the catalogue. Use a separate consumer credential to repeat the [named install]({{ '/migration/' | relative_url }}). CI service accounts publish within one namespace and cannot download archives. If a release already contains different bytes for the same variant, increment the version.
