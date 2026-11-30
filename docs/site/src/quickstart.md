---
layout: default
template_engine: liquid
title: Run Cinc Boxes locally
permalink: /quickstart/
section: quickstart
---

Install Docker with Compose, clone the repository, and start it:

```sh
git clone https://github.com/damacus/cinc-boxes.git
cd cinc-boxes
docker compose up
```

Open [the local catalogue](http://127.0.0.1:4174). The first run downloads
PostgreSQL and RustFS and builds the registry image. Compose waits for
PostgreSQL, and the registry initialises its private bucket before listening.
You can run `docker compose ps` to check readiness.

The catalogue starts empty. Open [Publish](http://127.0.0.1:4174/publish),
use the development token `cinc-boxes-local-publisher`, and publish a
`local/<name>` box. The token is built into the loopback-only development stack.
Use your own namespace credentials when deploying a shared service.

```sh
docker compose logs -f registry
docker compose down
```

PostgreSQL and archive volumes persist when you stop the stack. To choose
another local port, run `CINC_BOXES_PORT=4180 docker compose up`.
For a background startup that waits for the registry, run
`docker compose up -d --wait`.

See [Publishing]({{ '/publish/' | relative_url }}) for how upload and release
verification work, or [Deployment]({{ '/deploy/' | relative_url }}) for Kubernetes.
