# Registry performance and monitoring

## Catalogue and download behaviour

Each registry process caches up to 32 catalogue selections, each at most 128 Ki characters. Every lookup first reads the committed PostgreSQL catalogue revision. Changes to boxes, releases, variants or artifacts invalidate previous selections on every replica when committed. Each reader receives an independent copy. Protected metadata and archive requests always check current authorisation and release visibility.

Each process uses a four-connection application pool and a separate two-connection catalogue pool. Budget six connections per replica plus maintenance clients and rollout headroom. The download limiter combines small chunks into reservations of at most 512 KiB under the service-wide PostgreSQL budget. Set the same positive `BOX_EGRESS_BYTES_PER_SECOND` on every replica once capacity is known. Zero disables shaping. Fixed one-second windows permit short bursts across boundaries.

Administrators can read `GET /api/admin/statistics`. The top 100 variants by delivered bytes include completed full GETs, completed range GETs and bytes across both. Resumes can produce several range GETs. HEAD and interrupted transfers do not increment completed totals. Legacy paths without release identifiers contribute only to process telemetry. The active transfer count is local to the responding replica. Accounting follows response completion and may lag or miss a transfer if a process stops or a database write fails.

## Monitoring setup

1. Set a dedicated random `BOX_METRICS_TOKEN` of at least 32 non-whitespace characters through the secret store. The registry returns 404 for `GET /metrics` unless configured and supplied with that bearer token. Keep the scrape route private and protect credentials in transit.
2. Set `BOX_ARTIFACT_CAPACITY_BYTES` to the approved budget for indexed, deduplicated artifacts. The default zero disables the capacity warning. Monitor the physical volume separately for staging, backups and shared consumers.
3. Scrape each replica directly under Prometheus job `cinc-boxes`. Use a mounted credentials file for bearer authentication. Choose a single registry per job or scope queries to the cluster. Summing process counters includes all replicas. Use the maximum for shared database gauges.
4. Load [the alert rules](../deploy/monitoring/alerts.yaml) and import [the Grafana dashboard](../deploy/monitoring/grafana.json), selecting the Prometheus data source. Configure alert routing separately. The rules cover missing scrapes, artifact budget, failed integrity checks, server errors, publishing errors and unconfirmed statistics writes.
5. Verify with `promtool check rules deploy/monitoring/alerts.yaml`. Confirm every intended target is healthy. Throughput reflects completed responses, so large downloads appear in bursts.

See [Prometheus alerting rules](https://prometheus.io/docs/prometheus/latest/configuration/alerting_rules/) and [Grafana dashboard JSON](https://grafana.com/docs/grafana/latest/dashboards/build-dashboards/view-dashboard-json-model/).

## Independent cloud measurements

[Registry performance](https://github.com/damacus/cinc-boxes/actions/workflows/performance.yaml) runs three Ubuntu 24.04 jobs on separate GitHub-hosted runners for pull requests affecting the server, benchmark, Compose setup or lockfile. Use **Run workflow** on a chosen branch for an on-demand measurement. Each job creates fresh PostgreSQL and RustFS volumes, uses temporary credentials and runs one Node registry process. The HTTP client runs in another process on the same VM. No hosted Cinc service or production archive is involved.

Each sample seeds 300 catalogue entries sharing a synthetic 64 MiB object. Four clients alternate a repeated catalogue search and an authenticated metadata read for one box. After warm-up they take 120 samples per endpoint without downloads and repeat with a 64 MiB GET and a 32 MiB range GET. A shared 12 MiB/s budget keeps transfers active during the second phase. The job checks HTTP results, metadata, range boundaries and both SHA-256 digests. It rejects a mixed phase with less than 95% of its elapsed time overlapping at least one transfer.

Read the job summaries or download the three JSON artifacts within 30 days. Compare the median of the three p95 values and retain the spread. Check runner CPU and Node version before comparing commits. RSS covers only the registry process. The five-second sample does not establish a long-term memory trend. Reads per second include client parsing and checks. The archive rate is intentionally capped. These numbers cannot size the public uplink or establish DDoS protection.

To check the harness on a development machine with Docker, run `node scripts/cloud-benchmark.mts` from the checkout after `npm ci`. It takes no target URL. Treat local results in `reports/performance.json` as a smoke test when the machine is busy.

## Repeatable local benchmark

Point `BOX_TEST_DATABASE_URL` at an empty disposable PostgreSQL instance on 127.0.0.1. The benchmark applies the registry schema and changes the shared download budget. Never use a production database or tunnel.

Run `node scripts/benchmark-registry.mts` to seed 300 synthetic boxes, compare repeated and unique catalogue queries with one and six workers, and pass three concurrent 32 MiB synthetic streams through the real reservation queries. Add `--large` for three 2 GiB streams. Each process simulation gets independent connection pools. The output includes median and p95 query latency, throughput and reservation counts. This measures local query and limiter costs. HTTP, object storage, client behaviour and WAN throughput need separate acceptance tests.
