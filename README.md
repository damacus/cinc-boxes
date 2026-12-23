# Cinc Boxes

Cinc Boxes is an independent registry for versioned box archives.
Browse releases by provider and architecture, use them from Vagrant or Test
Kitchen, and publish original `.box` files under a verified namespace.

![Cinc Boxes demo catalogue showing search, provider and architecture filters, and example Bento releases.](docs/site/src/assets/catalogue.png)

See the [developer tooling guide](docs/site/src/tooling.md) for
[diagnostics and lockfiles](docs/box-cli.md), [Renovate](examples/renovate),
freshness reports, build evidence and [private mirrors](docs/mirror.md).

## Run locally

From this checkout, run:

```sh
docker compose up
```

Open [the local catalogue](http://127.0.0.1:4174). Compose builds the app,
starts PostgreSQL and RustFS, and creates the development bucket automatically.
The catalogue starts empty. The app's **Docs** link opens the published site.
[Local quickstart](docs/site/src/quickstart.md)

## Accounts and administration

Open **Account** to manage CLI tokens, drafts and uploads. Administrators
can grant publisher access, revoke tokens, moderate releases and search the
audit history at `/admin`. The local Compose example uses a development
publisher token. Browser sign-in requires a configured OAuth application.
[Configure sign-in, administrators and protected downloads](docs/site/src/deploy.md#enable-administration)

## Operating the registry

- [Administration, CI accounts, box lifecycle and status](docs/registry.md)
- [Request limits, quotas and browser policy](docs/security-controls.md)
- [Optional Traefik controls](deploy/traefik/README.md)
- [Performance, metrics and dashboards](docs/performance.md)
- [Bento sync, integrity checks, webhooks and recovery](docs/operations.md)

## Documentation

[Read the published documentation](https://damacus.github.io/cinc-boxes/).

- [Use a box with Vagrant or Test Kitchen](docs/site/src/use-a-box.md)
- [Publish a box or import existing releases](docs/site/src/publish.md)
- [Deploy with Compose or Helm](docs/site/src/deploy.md)
- [Architecture and decisions](docs/site/src/architecture.md)

The documentation site uses Bridgetown and plain CSS. Use Ruby 3.3 or later,
Bundler and Node.js 26 to build and verify it.

```sh
cd docs/site
bundle install
bundle exec ruby bin/build
bundle exec ruby -run -e httpd output -b 127.0.0.1 -p 4000
```

Open [the documentation preview](http://localhost:4000). For static hosting,
publish the generated `docs/site/output/` directory. The site uses the
[shared Cinc Bridgetown theme](docs/themes/bridgetown_cinc_theme/README.md).
Set `DOCS_BASE_PATH=/cinc-boxes` when checking project-site URLs locally.

## Develop the registry

Run `npm ci`, then `npm run dev` for the UI. The dev server proxies registry
requests to the Compose app on port 4174. Open `/?demo` on the dev server to
see the example catalogue.

Run `npm run typecheck` to check the client, registry and CLI under strict
TypeScript. Verification rejects explicit `any`, unsafe uses of untyped
values, and TypeScript suppression comments. Node 26 runs the registry and
CLI TypeScript directly. Existing `.mjs` commands use the typed implementations.

Use Node.js 26, Docker Compose, ORAS 1.4 and Cosign 3.1. Run `npm ci` and
`npm run verify` to run the same suite as CI. This builds the client and Sites
artifacts, runs the fast and signed OCI tests, then starts a disposable Compose
project for the packaged registry, PostgreSQL and RustFS integration tests. The
test project and its volumes are removed after the run. Use `npm test` for the
fast suite, including the client and Sites build.

## Verify a stock Bento publication

Use a clean Bento checkout, Ruby with Bento’s runtime gems, stock Vagrant,
Git and Docker Compose. Supply an existing Ubuntu 24.04 ARM64 Parallels box.

```sh
BOX_ACCEPTANCE_BENTO=/path/to/bento \
BOX_ACCEPTANCE_ARCHIVE=/path/to/ubuntu-24.04-parallels-arm64.box \
npm run acceptance
```

The test publishes with Bento to a disposable local registry, then uses a
fresh Vagrant home to download the box and verify its SHA-256 checksum. Set
`BOX_ACCEPTANCE_BOOT=1` on an ARM64 Mac with Parallels and the
`vagrant-parallels` plugin to boot the guest and check its OS and architecture.
If Vagrant cannot reach an IPv6-only guest, set
`BOX_ACCEPTANCE_PARALLELS_SSH_INTERFACE` to the host interface on the Parallels
network.

[License](LICENSE)

## Release evidence

Follow the [launch checklist](docs/launch.md) for the release gates and reproducible verification report. The [handbook](https://damacus.github.io/cinc-boxes/releases/) explains tagged documentation, verification of the signed image index and inspection of its SPDX inventory. Browse the [registry API](https://damacus.github.io/cinc-boxes/api/) or download the [OpenAPI document](https://damacus.github.io/cinc-boxes/openapi.json).
