# Publish a Cinc box

Use this action from a trusted release job on an Ubuntu runner with Bash and Node.js 22 or newer. Create the box and draft first. Have an administrator issue a service account for that namespace. Store the credential in a GitHub Actions secret and supply the expected lowercase SHA-256 from the verified build.

After obtaining the archive on the runner, add this step. Replace `REVIEWED_COMMIT_SHA` with the full commit ID of the reviewed action. Choose the registry that owns the token.

```yaml
- name: Upload the verified Parallels archive
  id: publish
  uses: damacus/cinc-boxes/.github/actions/publish-box@REVIEWED_COMMIT_SHA
  with:
    registry: https://boxes.example.org
    token: ${{ secrets.CINC_BOXES_PUBLISH_TOKEN }}
    box: example/ubuntu-24.04
    version: '1.2.0'
    provider: parallels
    architecture: arm64
    archive: builds/ubuntu.box
    sha256: ${{ steps.build.outputs.sha256 }}
    release: 'false'
```

The action checks the file before sending it, skips matching uploaded parts on a retry and checks the digest returned by the registry. Outputs `steps.publish.outputs.sha256` and `steps.publish.outputs.version` identify the verified upload. A checksum mismatch or rejected API request fails the step. Retry with the original bytes. Corrected bytes for a published variant require a new version.

The default leaves the draft unpublished. Set `release: 'true'` only after every other intended variant is verified. The action then releases the whole version. Keep this option off in parallel matrix jobs. The action accepts an HTTPS origin or a loopback HTTP test server on 127.0.0.1. It never follows redirects.

## Share build evidence

Leave `public-build` at its default of `'false'` for private builds.
Set it to `'true'` only when the workflow repository, commit and run can
be public. The action records links from the GitHub workflow context.
Check that `GITHUB_SHA` identifies the source you built, especially if
checking out another ref. Optionally set `attestation-url` to a public
HTTPS link without credentials, a query or a fragment. Provide the links
on the first upload. They are publisher declarations and readers must
verify the attestation independently.
