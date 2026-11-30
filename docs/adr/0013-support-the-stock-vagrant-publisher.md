---
status: accepted
---

# Support the stock Vagrant publisher

Public launch includes the Vagrant Cloud API contract used by the stock `vagrant cloud publish` command configured for Cinc Boxes. Preserve compatibility for supported stock workflows through 1.0. Route compatible writes through the same namespace authorisation, archive verification, immutable variant identity and release publication rules used by the portal.

Guarantee supported authentication, publish, add and update workflows on stock Vagrant 2.4.9 and the stable client at launch. Exercise both against the public launch base during the end-to-end trial, including authenticated downloads and a real multi-gigabyte publish.

Preserve the stock `--release` workflow by allowing maintainers to add a new verified provider or architecture to a published release. Add the variant through an atomic metadata update and preserve every existing variant's artifact identity and bytes.

Support account-issued Cinc tokens through `VAGRANT_CLOUD_TOKEN` and `vagrant cloud auth login --token`. For interactive stock CLI sign-in, a user signs in to Cinc through GitHub or GitLab, generates a short-lived, single-use Cinc code and pastes it into Vagrant's hidden password prompt. Exchange the code atomically for a revocable Cinc CLI token. GitHub and GitLab handle their own sign-in credentials and MFA in the browser.

Stock Vagrant logout clears its local token. The Cinc account screen revokes the token at the registry.
