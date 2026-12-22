---
layout: cinc
template_engine: liquid
title: Incident response
permalink: /recovery/
section: recovery
---

## Recover administrative access

1. If a previously linked provider works, sign in with it. Confirm your registry ID and review **Administration → Audit history**.
2. If all administrators are locked out, have the deployment operator verify a replacement account through an independent trusted channel. Verify its registry account ID and confirm the original provider identity remains linked to that account. Choose another verified account if the original identity is detached. An alias, email address or linked secondary identity is insufficient.
3. Save the previous configuration. Add the verified registry account ID (which can be a UUID) to the comma-separated `BOX_ADMIN_IDS` in the managed deployment and restart all replicas. Verify the account can read **Administration** in a fresh browser session.
4. Remove temporary access when the permanent administrator is verified. Roll all replicas again. Confirm the removed administrator can no longer enter the dashboard and record the change in the operator log. Preserve namespace grants separately.

## Contain an incident

Record UTC time, release coordinates, image digest and affected requests. Keep tokens, OAuth callback parameters, upload grants and cookies out of logs. Assign an incident lead and an operator to verify recovery.

- **Exposed publisher credential.** Revoke the account token, legacy grant or service account under Administration. Remove compromised bootstrap grants from managed configuration and rotate the credential at its source. Check audit history and newly published versions.
- **Unexpected archive bytes.** Revoke the release, identify other variants sharing the digest, and verify fresh metadata and archive requests are denied. Preserve the object and evidence. Restore the verified original bytes or publish a corrected version.
- **Database or storage failure.** Post a maintenance notice if possible. Close both gateway routes, drain transfers and suspend writers and jobs. A notice alone does not stop traffic.

## Restore matched state

Restore the database and object checkpoint into an isolated environment with the matching image and prefix. Disable external delivery. Compare object and variant inventories, recheck hashes and reconcile revoked tokens, account links and release changes made after the checkpoint. Move stale sync receipts aside before restarting Bento sync.

Test an authorised named install and update, an anonymous denial and a revoked release. Confirm all replicas are ready and record elapsed recovery time. Keep the routes closed if checks fail. When checks pass, restore traffic gradually, resume scheduled workers and clear the notice. Record the timeline, owners and follow-up actions. See the [worker and recovery runbook](https://github.com/damacus/cinc-boxes/blob/main/docs/operations.md).
