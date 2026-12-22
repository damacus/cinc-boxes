# Check and pin a Cinc box

Run these commands from a checkout with the project dependencies installed.
Use the registry origin you trust. HTTPS is required except on localhost,
127.0.0.1 and [::1]. For protected downloads, inject a Cinc download token
through your secret manager as `VAGRANT_CLOUD_TOKEN`. The CLI ignores Vagrant's
stored login and refuses redirects.

```sh
export VAGRANT_SERVER_URL=http://127.0.0.1:4174
node scripts/box.mts doctor --box local/ubuntu-24.04 --provider virtualbox --arch arm64 --version 1.0.0
node scripts/box.mts lock --box local/ubuntu-24.04 --provider virtualbox --arch arm64 --version 1.0.0
node scripts/box.mts verify
node scripts/box.mts verify --archive ./ubuntu.box
```

Use your published name, provider and architecture. Omit `--version` to select
the highest active numeric version with that exact variant. All commands
fetch metadata and check archive access with HEAD. An access failure can
mean the token expired or lacks permission for the namespace. Successful
public access cannot confirm token validity.

## Check a project

Run doctor from the project directory using the absolute path to
`scripts/box.mts`. It compares the literal box name and any provider, version,
architecture and metadata URL settings in the catalogue's single-box
Vagrantfile and Kitchen templates (`kitchen.yml` or `.kitchen.yml`). It
reports a skipped check if none are present. Dynamic settings and multiple
machines require manual review. It reads text without evaluating Ruby or ERB.
Compatibility means the registry publishes the requested variant. Check
the provider installation and boot the guest separately in a trusted project.

## Review a lock

Commit the reviewed `box.lock.json` alongside your project. It records the
origin, name, exact version, provider, architecture and SHA-256. To update,
write a candidate with `lock --file candidate.json` and the desired selection,
compare it with the existing file and replace it deliberately. Lock creation
refuses to overwrite an existing file. Use `verify --file candidate.json`
to check an alternate lock.

Verification requires the same configured origin. It resolves the pinned
version even when newer releases exist. It checks the scoped archive URL
and the HEAD ETag when supplied. Use `--archive` to hash a local file as well.
A successful HEAD alone cannot prove that the stored bytes match. A mismatch
or missing release exits non-zero. Investigate the release before updating
the lock or using the archive.
