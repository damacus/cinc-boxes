---
status: superseded by ADR 0016
---

# Serve the public registry under /boxes

The public registry base is now `https://boxes.cinc.sh`. [ADR 0016](0016-propose-hosting-bento-boxes-at-cinc.md) records the decision.

## Original decision

Use `https://cinc.sh/boxes` as the canonical public registry base. Handle the `/boxes` prefix throughout the portal, Vagrant metadata and download URLs, and publisher tooling so those clients can use the same registry base. Preserve root-mounted operation for independent deployments such as Ironstone.

Verify the exact public URL with a fresh Vagrant named install and update, the copied Kitchen configuration, ranged downloads and checksums, portal deep links and assets, and a maintainer publication through the public base.
