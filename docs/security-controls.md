# Registry traffic and storage controls

The registry applies limits at startup. All six settings take positive integers. Keep the same values on every replica.

| Variable | Default | Scope |
| --- | ---: | --- |
| `BOX_LOGIN_PER_MINUTE` | 120 | OAuth starts, callbacks and links per socket peer per replica |
| `BOX_TOKEN_PER_MINUTE` | 120 | Vagrant authentication, CLI codes, token creation and service accounts per socket peer per replica |
| `BOX_API_PER_MINUTE` | 6,000 | Other API, release feed, metadata and archive requests per socket peer per replica |
| `BOX_DOWNLOADS_PER_USER` | 6 | Concurrent archive GETs per signed-in account across all replicas |
| `BOX_UPLOADS_PER_NAMESPACE` | 32 | Outstanding upload sessions per namespace across all replicas |
| `BOX_NAMESPACE_BYTES` | 549,755,813,888 | Logical bytes per namespace across all replicas (512 GiB) |

Request budgets start full and refill continuously. Each request spends one unit. The registry caps the total number of peer buckets at 16,384 per process and reclaims idle entries when full. The health endpoint remains available when a peer has spent its budget. Requests that exceed a rate or concurrency limit receive HTTP 429 with a 60-second retry hint.

**Behind a reverse proxy, clients share the proxy's socket budget.** The registry ignores forwarded IP headers. Size the budgets for aggregate traffic through each proxy, including Vagrant downloads and multipart uploads. Apply individual client limits at the trusted gateway, before the registry. Before public launch, arrange upstream traffic filtering with the hosting provider. Application controls cannot keep a saturated network link available.

## Archive transfers

Browser sessions and CLI tokens for the same account share download slots. Legacy publishers share slots by token. With authentication explicitly disabled, the registry assigns slots by peer. HEAD requests use the API budget but consume no transfer slot. A resumed GET uses a new slot and repeats authorisation.

Each transfer holds a PostgreSQL lease, renewed every 30 seconds. The registry releases the lease after the transfer and closes the stream if renewal fails. A crashed replica's lease expires after 90 seconds. The service-wide download bandwidth setting `BOX_EGRESS_BYTES_PER_SECOND` is independent of these slots. Agree a nonzero ceiling with the host before enabling public traffic.

## Publishing

A new upload reserves its declared size before staging. An exact resume reuses the reservation. Successful completion converts the reservation into a verified variant in one transaction. Both Vagrant and portal uploads use the same checks. Excess storage requests receive HTTP 413. Lowering the quota affects new uploads only.

The registry counts each variant separately, even when several variants reference one object. Revoked and pending variants count toward the quota. Open and completing sessions count until they complete or are abandoned. Size the underlying store separately for staging, promotion, abandoned objects awaiting cleanup and backups. Monitor physical free space independently of logical quotas.

## Browser policy

The registry permits same-origin scripts and WebAssembly for the publisher's local archive hashing. It blocks framing, plugins and external form targets. It also disables content sniffing, referrer transmission and camera, microphone and location access. Terminate HTTPS at the trusted gateway.
