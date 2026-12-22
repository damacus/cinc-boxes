---
layout: cinc
template_engine: liquid
title: Deploy Cinc Boxes
permalink: /deploy/
section: deploy
---

## Local Docker Compose

From the repository root, run `docker compose up`. This starts the registry,
PostgreSQL and RustFS, and creates the private object-store bucket. Open
[the local registry](http://127.0.0.1:4174). Its **Docs** link opens the
published site. Database and storage ports stay on the Compose network. The
sample credentials are for local development.

[Local quickstart]({{ '/quickstart/' | relative_url }})

### Upgrade the Compose database from PostgreSQL 17

PostgreSQL 19 uses a version-specific directory under
`/var/lib/postgresql`. It refuses to start with the older volume attached.
To migrate, stop the registry and dump the database from the previous
checkout while PostgreSQL 17 is running.

```sh
docker compose stop registry
backup_file="$HOME/cinc-boxes-pg17.dump"
(umask 077; docker compose exec -T postgres pg_dump -U cinc_boxes -Fc cinc_boxes > "$backup_file")
docker compose stop postgres
```

In the upgraded checkout, create a local Compose override named
`compose.postgres19.yaml` with a new database volume. Choose a unique name
if you run multiple Compose projects on the same machine.

```yaml
volumes:
  postgres-data:
    name: cinc-boxes-postgres19-data
```

Use the same Compose project name and include the override for each command.
Start only PostgreSQL, restore the dump, then start the registry and check
the catalogue before discarding any backups.

```sh
docker compose -f compose.yaml -f compose.postgres19.yaml up -d --wait postgres
docker compose -f compose.yaml -f compose.postgres19.yaml exec -T postgres pg_restore --exit-on-error -U cinc_boxes -d cinc_boxes < "$backup_file"
docker compose -f compose.yaml -f compose.postgres19.yaml up -d --wait
```

Keep the original database volume and the RustFS volume. To roll back before
resuming writes, stop the new stack and start the previous checkout with the
original project name and volume settings.

## Kubernetes with Helm

The chart wraps [bjw-s app-template](https://bjw-s-labs.github.io/helm-charts/docs/app-template/)
5.3.0, the chart used by the Ironstone deployment. It runs the registry and
ClusterIP service. Provision PostgreSQL and a private S3-compatible bucket
first. Kubernetes 1.28 or later is required.

Create a Secret named `cinc-boxes-runtime` in the release namespace using
your usual secrets manager. Use the following keys:

| Key | Value |
| --- | --- |
| `DATABASE_URL` | PostgreSQL connection URI. |
| `BOX_S3_ENDPOINT`, `BOX_S3_BUCKET` | Private S3-compatible endpoint and bucket. |
| `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | Credentials scoped to the bucket or prefix. |
| `BOX_PUBLIC_ORIGIN` | Public HTTPS origin used in Vagrant download URLs. |
| `BOX_UPLOAD_ORIGIN` | Optional origin that Vagrant can reach for stock publisher uploads. Defaults to `BOX_PUBLIC_ORIGIN` when set or the local registry address otherwise. Set it to the local Compose address when testing uploads with a different download origin. |
| `BOX_NAMESPACE_MAINTAINERS` | JSON mapping namespaces to SHA-256 digests of verified maintainers' high-entropy tokens. Optional for legacy publishers. |
| `BOX_REQUIRE_AUTH` | Defaults to protected metadata and archives. Only the local development Compose stack defaults to `false`. |
| `BOX_ADMIN_IDS` | Comma-separated stable provider IDs, for example `github:123,gitlab:456`. An administrator needs a separate namespace grant to publish. |
| `BOX_GITHUB_CLIENT_ID`, `BOX_GITHUB_CLIENT_SECRET` | GitHub OAuth app credentials for browser sign-in. |
| `BOX_GITLAB_CLIENT_ID`, `BOX_GITLAB_CLIENT_SECRET` | GitLab.com OAuth application credentials for browser sign-in. |
| `BOX_EGRESS_BYTES_PER_SECOND` | Shared archive payload budget per PostgreSQL clock second across replicas. Unset or zero disables the limit. Agree a positive value with the host before launch. |
| `BOX_S3_PREFIX`, `BOX_S3_REGION` | Optional object prefix and S3 region. |

### Enable administration

Register the callbacks `/auth/github/callback` and `/auth/gitlab/callback`
at the exact HTTPS origin in `BOX_PUBLIC_ORIGIN`. Configure the credentials
in the runtime secret. Sign in at `/account` and verify the provider ID
before adding it to `BOX_ADMIN_IDS`. Restart all replicas after changing
the administrator list. To recover access, an operator can update that list
with a verified replacement account and roll the deployment.

### Connect both sign-in providers

Sign in with the original account first. Open **Account → Connected accounts**
and connect the other provider there. Signing in separately with the other
provider first creates an independent account. Cinc Boxes never combines
accounts by email or login name. If a sign-in already belongs to another
account, the connection is refused.

Both sign-ins use one registry account ID, the same publisher grants and
the same CLI tokens. Use the registry account ID for administrator configuration
and CLI login. Verify the connected sign-ins before granting access, since
the registry ID stays fixed when a connection changes.

Connection changes require a sign-in within the past ten minutes. To remove
a connection, sign in with the provider you want to keep. The current
sign-in and the administrator's original identity stay connected.
Removing a connection expires its web sessions. Revoke any unwanted
CLI tokens separately.

At `/admin`, grant a signed-in account access to its namespace. Test the new
publisher token before revoking the corresponding legacy grant. Revoked
legacy grants stay disabled across restarts. Remove retired credentials from
the runtime configuration too. Keep the development Compose credentials
and database out of public deployments.

Back up the database and private bucket before upgrading. Stop older
replicas before exposing protected traffic. Schema migration runs on first
database use. Check anonymous browsing, a denied anonymous metadata request,
authenticated download and the audit history before admitting traffic.
Bypass shared caching for session, API, metadata and archive requests.
Old checksum-only archive links require a metadata refresh. To roll back,
take traffic offline first and restore a consistent database and bucket pair.
An older binary cannot enforce the new access decisions.

### Install the chart

Install from the checkout:

```sh
helm dependency build deploy/chart
helm upgrade --install cinc-boxes deploy/chart --namespace cinc-boxes --create-namespace
kubectl -n cinc-boxes port-forward svc/cinc-boxes 4174:4174
```

The chart pins an ARM64 image. To use the Pages redirect for `/docs/`,
set `app-template.controllers.app.containers.app.image.tag` to an image
built with the standalone docs change.
For another architecture, provide a registry image for that platform and
override `app-template.defaultPodOptions.nodeSelector` as well. Configure
your ingress or Gateway API route separately and set `BOX_PUBLIC_ORIGIN`
to match its HTTPS address.

### Migrate from the original manifests

If you installed from the former `deploy/ha.yaml`, plan a maintenance
window before installing the chart into the same namespace. App-template
uses a different Deployment selector. Kubernetes makes that selector
immutable, so Helm ownership annotations alone cannot migrate the Deployment.

Keep the old application manifests available for rollback. Prepare the
runtime Secret and chart values against the existing database and bucket.
Remove the legacy application Deployment, Service and PodDisruptionBudget
named `cinc-boxes` from the release namespace, then install the chart with
`--wait`. Keep the PostgreSQL cluster, bucket and other persistent resources
in place. If the chart fails to start, uninstall the Helm release and
restore the previous application manifests.

For high availability, run multiple registry replicas and provide resilient
PostgreSQL and object storage. Use `deploy/postgres.yaml` as a CloudNativePG
example if you manage your own database. Back up the catalogue and objects
together, and test restoring them together. Set an S3 lifecycle rule for
abandoned multipart uploads with `scripts/configure-bucket.mjs` or your
object-store tooling.

A stock Vagrant archive upload can send bytes for up to 24 hours. The
registry closes connections after 45 seconds of socket inactivity while
receiving the archive. Configure
the upload ingress, including any route at `BOX_UPLOAD_ORIGIN`, to stream the
body and allow the full upload window plus time for archive verification.
Check the proxy's body, idle and overall request limits independently.

Stock Vagrant uploads renew a 90-second lease while they stream. If a
connection drops, rerun the publish command to obtain a fresh upload link
and send the archive again. If a replica dies mid-upload, allow up to
90 seconds for its lease to expire before retrying. Browser uploads retain
their 24-hour resume window.
Bento jobs can upload different architectures of the same version in parallel.
Each verified archive becomes downloadable after publication.
Each registry replica accepts up to eight concurrent upload streams. Retry
after a stream finishes if the server returns HTTP 503 for upload capacity.

## Build the documentation

With Ruby 3.3 or later, Bundler and Node.js installed, run `bundle install`
and `bundle exec ruby bin/build` from `docs/site` to build and verify the site.
Serve the generated `docs/site/output/` directory from a static web host.
To preview locally, run `bundle exec ruby -run -e httpd output -b 127.0.0.1 -p 4000`.
