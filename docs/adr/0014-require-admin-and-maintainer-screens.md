---
status: accepted
---

# Require admin and maintainer screens at launch

Public launch includes an admin UI for granting and revoking publisher access, revoking CLI tokens, reviewing an audit history, and moderating releases. Maintainers can see their namespaces, drafts and upload status and manage their own CLI tokens from their accounts.

Launch with GitHub and GitLab sign-in. Grant administrator access explicitly. Download access requires authentication under [ADR 0015](0015-protect-public-downloads-and-cap-egress.md).

Administrators can revoke and restore a release. A revocation removes it from Vagrant metadata and ends future downloads through that release. Require a reason and audit event for each action. Retain the original artifact bytes for recovery.
