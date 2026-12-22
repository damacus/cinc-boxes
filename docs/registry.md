# Operating the registry

## Dashboard and public status

Open **Administration → Overview** to see stored artifact bytes, transferred bytes, full downloads and active downloads on the responding replica. The transfer totals combine replicas. A range request contributes bytes and a separate range count. It does not count as a full download. Filter the busiest 100 variants by box, version, provider or architecture.

Use the maintenance form to publish a plain text notice across the site. Save an empty message to remove it. This is an announcement only. Existing transfers continue and new traffic remains allowed. A fresh page load retrieves the current notice.

Anyone can open `/status` to check registry database reachability and read the notices for published boxes. This check does not probe object storage or upstream identity providers.

## CI publishing

An administrator can issue one token per service account under **Administration → Service accounts**. Select an existing namespace, name the job and choose a lifetime of 1 to 90 days. Save the token immediately in the CI secret store. The registry stores only its SHA-256 digest. Supply it as the publisher bearer token or as `VAGRANT_CLOUD_TOKEN` with the registry origin in `VAGRANT_SERVER_URL`.

The account can publish only to its assigned namespace. It cannot administer the registry or download protected archives. It remains independent of its creator after issuance. Rotate by issuing a replacement, updating the job and revoking the old account. Expiry and revocation apply to subsequent publishing checks. Issuance and revocation appear in **Audit history**.

## Box lifecycle

In **Administration → Box lifecycle**, enter the full box name and choose its state.

- **Deprecated** keeps downloads available and displays a warning. Supply a published, active replacement when possible.
- **Retired** removes all versions from discovery and blocks new downloads. Existing storage and release moderation history are preserved.
- **Active** clears the replacement and restores visibility of eligible releases. Revoked releases remain revoked.

Update recommendations pointing to a box before deprecating or retiring it. Replacements cannot form a chain. Use the separate release moderation controls for a single bad version.

Open **SHA-256 and provenance** beside an artifact for the release date, size, digest and publisher-reported checksum source. An upstream checksum label alone does not attest to build origin.
