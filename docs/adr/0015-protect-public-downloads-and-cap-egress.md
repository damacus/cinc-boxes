---
status: accepted
---

# Protect public downloads and cap egress

Leave catalogue browsing and search open. Require a signed-in browser session or a Cinc-issued download token for Vagrant metadata and every archive request, including HEAD and byte ranges. Keep stable, credential-free URLs so the stock Vagrant client can resume interrupted downloads and find updates.

Return a retryable `503 Service Unavailable` for protected requests whenever the registry cannot check current authorisation, including token and release revocation. Apply the same check before serving cached metadata or archive bytes.

Use one service-wide download egress ceiling at launch. Set the value with Lance and OSU Open Source Lab once the hosting capacity is known.
