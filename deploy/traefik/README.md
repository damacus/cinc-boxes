# Optional Traefik gateway limits

These example Gateway API routes target an existing Cinc Boxes Service on port 4174. Replace `boxes.example.org`, both parent references and the Service name to match the installation. Place the routes and middlewares in the same namespace as the Service. The templates have no effect on the chart or live traffic unless explicitly installed.

| Traffic | Requests per minute | Burst | Concurrent requests |
| --- | ---: | ---: | ---: |
| OAuth and credential endpoints | 30 | 10 | 6 |
| Portal uploads and Vagrant archive PUTs | 600 | 32 | 8 |
| Archive downloads, including HEAD and range requests | 120 | 12 | 8 |
| Other traffic, including catalogue, UI and metadata | 1,200 | 80 | 32 |

These are example budgets per source and middleware instance. The middleware uses the gateway's direct peer address and groups IPv6 peers by /64. It leaves forwarding trust unchanged. Confirm that the gateway sees the intended client addresses. Clients sharing a NAT or another proxy can share a budget. Replicas and separate routers can multiply the allowance. Choose production limits from measured traffic, including automated publishing, retries and large downloads.

## Installation checks

1. Confirm the Traefik Kubernetes Gateway and Kubernetes CRD providers are enabled. Check that the Middleware CRD supports IPv6 subnet grouping. Confirm that each listener permits this namespace and terminates HTTPS.
2. Install the middleware objects first. Integrate the rules into the existing routes, preserving deployment-specific annotations. Avoid overlapping unfiltered routes. The separate upload listener accepts only PUT requests under `/api/v2/upload`. Omit that route if the deployment uses a single listener.
3. Check each route's `Accepted` and `ResolvedRefs` conditions for the deployed generation. Verify that login, catalogue reads, archive range requests and publishing work in staging. Check that a controlled over-budget request receives HTTP 429 without affecting other classes of traffic.
4. Keep the [registry controls](../../docs/security-controls.md) enabled. Gateway budgets complement the database-backed download and storage limits. Arrange upstream DDoS mitigation with the host before public launch.

See Traefik's [Gateway API filters](https://doc.traefik.io/traefik/reference/routing-configuration/kubernetes/gateway-api/), [RateLimit](https://doc.traefik.io/traefik/reference/routing-configuration/http/middlewares/ratelimit/) and [InFlightReq](https://doc.traefik.io/traefik/reference/routing-configuration/http/middlewares/inflightreq/) documentation.
