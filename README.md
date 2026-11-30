# Cinc Boxes

Cinc Boxes is an independent registry for versioned Vagrant box archives.
Browse releases by provider and architecture, use them from Vagrant or Test
Kitchen, and publish original `.box` files under a verified namespace.

## Run locally

From this checkout, run:

```sh
docker compose up
```

Open [the local catalogue](http://127.0.0.1:4174). Compose builds the app,
starts PostgreSQL and RustFS, and creates the development bucket automatically.
The catalogue starts empty. Open [the documentation](http://127.0.0.1:4174/docs/)
from the app's **Docs** link. [Local quickstart](docs/site/src/quickstart.md)

## Documentation

[Read the published documentation](https://damacus.github.io/cinc-boxes/).

- [Use a box with Vagrant or Test Kitchen](docs/site/src/use-a-box.md)
- [Publish a box or import existing releases](docs/site/src/publish.md)
- [Deploy with Compose or Helm](docs/site/src/deploy.md)
- [Architecture and decisions](docs/site/src/architecture.md)

The documentation site uses Bridgetown and plain CSS. Build or preview it with
Ruby 3.3 or later and Bundler:

```sh
cd docs/site
bundle install
bundle exec bridgetown build
bundle exec ruby -run -e httpd output -b 127.0.0.1 -p 4000
```

Open [the documentation preview](http://localhost:4000). For static hosting,
publish the generated `docs/site/output/` directory. The site uses the
[shared Cinc Bridgetown theme](themes/bridgetown_cinc_theme/README.md).

## Develop the registry

Run `npm ci`, then `npm run dev` for the UI. The dev server proxies registry
requests to the Compose app on port 4174. Open `/?demo` on the dev server to
see the example catalogue.

Run `npm run check`, `npm run build` and `npm test`. For tests backed by real
services, supply a disposable `BOX_TEST_DATABASE_URL` and RustFS settings with
`BOX_TEST_S3=1`. Enable signed OCI checks with `BOX_TEST_OCI=1`, ORAS and Cosign 3.

[License](LICENSE)
