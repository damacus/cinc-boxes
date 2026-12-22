---
layout: cinc
title: Use a box
permalink: /use-a-box/
section: use-a-box
---

Open a box in the catalogue, select the version, provider and architecture,
and copy the command for that variant. For reproducible runs, keep the box
version and variant explicit in your project.

## Follow and compare releases

Choose **Watch** beside a box. The watchlist lives in this browser on this registry. Open **Watchlist** to check for newer releases. Open a box to mark its latest release as seen. Removing a box or clearing browser data removes that preference. The colour theme also stays in this browser.

**Trending** ranks up to 20 boxes by completed full downloads over seven UTC calendar days including today. Totals cover visible releases. Range requests do not count. Daily tracking starts when the registry is upgraded.

Use the RSS or Atom links on the catalogue for the latest 50 releases across the registry. The links on a box page restrict the feed to that box. Feed entries include public release notes and link to the corresponding version.

Select a version in the timeline and a provider and architecture in its table. **Compare releases** shows which variants changed, including sizes and checksums when available. Under **Configuration**, optionally enter a hostname and Kitchen suite. Copy the files, check the selected provider is installed, and run `vagrant validate` and `kitchen list` before creating a guest.

## Vagrant

For a protected registry, first set `VAGRANT_SERVER_URL` to the registry
origin in a dedicated shell. Use a separate `VAGRANT_HOME` when switching
registries. Sign in under **Account** and create a download token. Supply
it through your secret manager as `VAGRANT_CLOUD_TOKEN`. Alternatively,
run `vagrant cloud auth login` with the provider ID and the five-minute
single-use code from your account. Use the code in the password prompt.
Logging out of Vagrant clears the local credential. Revoke the token in
your account to disable it at the registry.

For a named install from an independent registry, set `VAGRANT_SERVER_URL` to
its base URL. This example assumes you published `local/ubuntu-24.04` yourself.

```sh
export VAGRANT_SERVER_URL=http://127.0.0.1:4174
vagrant box add local/ubuntu-24.04 --box-version 1.0.0 --provider virtualbox --architecture arm64
```

A box page also provides the explicit metadata URL,
`/metadata/<namespace>/<box>.json`. An existing Vagrant installation can
retain the metadata URL used to install a box. Re-add it with the new metadata
URL when moving registries, then check `vagrant box outdated` in the project.

## Test Kitchen

Use the configuration from the box's **Test Kitchen** panel with
`kitchen-vagrant`. For the same local example:

```yaml
driver:
  name: vagrant
  box: local/ubuntu-24.04
  box_url: http://127.0.0.1:4174/metadata/local/ubuntu-24.04.json
  box_version: "1.0.0"
  provider: virtualbox
  box_arch: arm64
provisioner:
  name: dummy
platforms:
  - name: ubuntu-24.04
suites:
  - name: default
```

Save this as `kitchen.yml` in an empty directory and run `kitchen list`.
Check that the default Ubuntu instance uses Vagrant before running
`kitchen create`. Run `kitchen destroy` when you finish with the VM.

For native Parallels or VirtualBox drivers, check the driver version and
catalogue capabilities first. Where supported, Test Kitchen can consume a
trusted local manifest with a remote archive URL, exact version, provider,
architecture, byte count and SHA-256.
[Test Kitchen manifest documentation](https://kitchen.ci/docs/commands/box/)
