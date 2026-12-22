---
layout: cinc
template_engine: liquid
title: Move from Vagrant Cloud
permalink: /migration/
section: migration
---

Move one project first. Keep the existing Vagrant home and provider in place until the new registry has served the exact archive you expect. Nothing in this guide starts a guest.

## Inventory the old installation

Run `vagrant box list` in the existing shell. Record the box name, version, architecture, provider and expected SHA-256. Check the project for a pinned `box_url` and any CI overrides. Confirm that the target registry lists the same variant. Ask the publisher to reconcile missing variants before switching a shared pipeline.

## Try the new origin

Open a fresh shell. The example uses a local Compose registry with a published fixture. Replace the origin, name and version together for a shared installation. Set the origin without a trailing slash.

```sh
export VAGRANT_SERVER_URL=http://127.0.0.1:4174
export VAGRANT_HOME="$(mktemp -d)"
unset VAGRANT_CLOUD_TOKEN
vagrant --version
```

For a protected registry, sign in to its **Account** page. Generate a five-minute code and run `vagrant cloud auth login`. Enter your registry account ID and paste the code at the hidden password prompt. For CI, inject a Cinc download token as `VAGRANT_CLOUD_TOKEN` through the job's secret store. Keep the old registry credentials in their original environment.

```sh
vagrant box add local/ubuntu-24.04 --box-version 1.0.0 --provider virtualbox --architecture arm64
vagrant box list
vagrant box update --box local/ubuntu-24.04 --provider virtualbox
```

Look for checksum verification during installation. An update requires another eligible release on the same provider and architecture. If no newer release exists, use a separate two-version fixture for the update test.

## Pin the project

For a named box, keep the registry origin in the project's environment and remove any old metadata URL override. A Vagrantfile can pin the same fixture.

```ruby
Vagrant.configure("2") do |config|
  config.vm.box = "local/ubuntu-24.04"
  config.vm.box_version = "1.0.0"
end
```

If the project requires an explicit URL, set `config.vm.box_url` to the new metadata URL shown on the box page. Re-add the box in the isolated home so Vagrant records that URL. Run `vagrant box outdated` from the project and confirm the requested origin. For [Test Kitchen]({{ '/use-a-box/' | relative_url }}), update the driver settings and check `kitchen list` before creating a guest.

## Switch or roll back

Roll the verified configuration into one CI job. Record the resolved version and digest, then expand to other consumers. To roll back, restore the previous project configuration and CI secret references, close the trial shell and use the original Vagrant home. Revoke temporary tokens in **Account**. Local logout alone leaves the server credential active.
