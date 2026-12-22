---
layout: cinc
template_engine: liquid
title: Troubleshooting
permalink: /troubleshooting/
section: troubleshooting
---

## Is the registry responding?

```sh
: "${VAGRANT_SERVER_URL:?Set the Cinc registry origin}"
curl -fsS "$VAGRANT_SERVER_URL/health"
curl -fsS "$VAGRANT_SERVER_URL/api/status"
curl -fsS "$VAGRANT_SERVER_URL/api/catalogue?limit=1"
```

The first request tests the process. The second checks database reachability and maintenance notices. The third reads the public catalogue. A successful result still leaves OAuth and object storage to check separately.

## Sign-in and credentials

- **OAuth returns to the wrong host.** Compare the external HTTPS origin, registered callback and `BOX_PUBLIC_ORIGIN` on every replica. Restart replicas after updating secrets. Never copy a callback query string into a ticket.
- **401 on metadata or a range request.** Check `VAGRANT_SERVER_URL` and the active `VAGRANT_HOME`. Use a download-capable account token. For interactive login generate a fresh code, use the registry account ID and enter the code once.
- **403 on publishing.** Check the exact namespace, token scope, expiry and current grant. Administrator access alone does not grant publishing rights. Browser writes require a matching Origin header.
- **Two accounts appeared.** Sign out and use the original provider. Use **Account** to connect a provider only if it is unclaimed. An identity already attached to another account cannot be linked or merged automatically. Ask the operator to review an identity conflict. Never infer ownership from matching email addresses.

## Uploads and downloads

| Symptom | Next check |
| --- | --- |
| Box missing or 404 | Refresh metadata. Check the exact version, provider, architecture, retirement and release revocations. |
| 409 conflict | Resume the same upload or use a new version for different bytes. Check for concurrent uploads. |
| 410 expired upload | Start a new session with the original file. |
| 413 size limit | Check the 32 GiB archive ceiling, namespace reservations and ingress body limits. |
| 422 verification failure | Compare size and SHA-256, then inspect the root metadata provider and architecture. Hold mismatches. |
| 429 throttled | Let the budget refill, reduce parallelism and check whether a proxy shares one allowance. |
| 503 unavailable | Back off and retry. Check database, object storage and upload capacity. Keep authorisation enabled. |

For interrupted downloads, retry with the same release URL from fresh metadata and a current token. A valid partial response returns 206 and a matching Content-Range. If verification fails, stop distributing the archive and follow [incident response]({{ '/recovery/' | relative_url }}).
