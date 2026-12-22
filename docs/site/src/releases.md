---
layout: cinc
template_engine: liquid
title: Releases and verification
permalink: /releases/
section: releases
---

The banner identifies the edition you are reading. The development site follows main. [GitHub Releases](https://github.com/damacus/cinc-boxes/releases) contains the published versions and their change notes. Releases built with the handbook workflow also carry a self-contained documentation archive, OpenAPI file and SHA256SUMS.

## Read the matching handbook

Choose the release tag for the deployed registry. Download its three documentation assets into a new directory. Set `TAG` to the exact tag, including the leading v. Older releases without these assets have source documentation in the corresponding Git tag.

```sh
: "${TAG:?Set the published tag}"
gh release download "$TAG" --repo damacus/cinc-boxes \
  --pattern "cinc-boxes-$TAG-docs.tar.gz" \
  --pattern "cinc-boxes-$TAG-openapi.json" --pattern SHA256SUMS
shasum -a 256 -c SHA256SUMS
mkdir handbook
tar -xzf "cinc-boxes-$TAG-docs.tar.gz" -C handbook
ruby -run -e httpd handbook -b 127.0.0.1 -p 4181
```

Open [the local handbook](http://127.0.0.1:4181/). The archive uses root-relative links. Checksums detect file changes. Verify the container separately.

## Verify a registry image

Use the immutable image digest recorded by the [container build](https://github.com/damacus/cinc-boxes/actions/workflows/image.yaml). The workflow signs the image index with GitHub Actions OIDC and attaches a BuildKit SPDX inventory and provenance. Use Cosign 3, Docker Buildx and jq.

```sh
: "${DIGEST:?Set the reviewed sha256 digest including its prefix}"
: "${TAG:?Set the published tag}"
image="ghcr.io/damacus/cinc-boxes@$DIGEST"
identity="https://github.com/damacus/cinc-boxes/.github/workflows/image.yaml@refs/tags/$TAG"
cosign verify --certificate-identity "$identity" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com "$image"
{% raw %}docker buildx imagetools inspect "$image" --format '{{ json .SBOM }}' \
  | jq -e 'first(.. | objects | select(.spdxVersion? and (.packages | length > 0)))' > sbom.spdx.json{% endraw %}
```

For a main-branch image use the workflow identity ending in `@refs/heads/main`. Stop on a failed signature or missing inventory. Pin the reviewed index digest in the deployment. These checks cover the registry image. A box has its own archive digest and provenance.

See [Cosign verification](https://docs.sigstore.dev/cosign/verifying/verify/) and [Docker SBOM attestations](https://docs.docker.com/build/metadata/attestations/sbom/) for the verification formats.

## Prepare a release

Release Please maintains a proposed version and changelog from merged conventional commits. Review the notes and dependency checks in its PR. Publishing a release triggers the image and handbook workflows. Record each decision in the [launch checklist](https://github.com/damacus/cinc-boxes/blob/main/docs/launch.md). Publishing a tag does not deploy the registry.
