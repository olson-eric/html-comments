# Changelog

Notable changes to html-comments. Versions follow [Semantic Versioning](https://semver.org/). Each release is a `vX.Y.Z` git tag that matches `version` in `package.json` and both `version` and `appVersion` in the Helm chart; pushing the tag builds and publishes the signed image `ghcr.io/olson-eric/html-comments:X.Y.Z` and chart `oci://ghcr.io/olson-eric/charts/html-comments:X.Y.Z`.

## Unreleased

- Each release also attaches its files' build provenance as `html-comments-X.Y.Z.intoto.jsonl`.
- A CodeQL workflow scans the JavaScript code on every push to main, every pull request, and weekly.
- The npm release job checks the bundled npm version instead of installing npm unpinned.

## 0.1.1 (2026-12-04)

- `THIRD_PARTY_NOTICES.md`, generated from the lockfile and `public/vendor`, carries the license texts of the bundled third-party code, which is now only the vendored PDF.js. It ships in the image at `/app/THIRD_PARTY_NOTICES.md` and as a release file.
- The Helm chart is published as a signed OCI artifact at `oci://ghcr.io/olson-eric/charts/html-comments`, with GitHub build provenance. Its version now tracks the release tag (the source chart moves from 0.2.0, which was never published, to 0.1.0), and the release sets `image.digest` so it deploys exactly the signed image. A new `image.digest` value pins the image by digest.
- Each release attaches an air-gapped bundle: the signed image with its signature and attestations (`cosign save` OCI layout) and the source, runnable with `node` alone. The README's "Air-gapped install" section covers verifying and loading them offline.
- Added `docs/SECURITY-REVIEW.md`, a one-page guide for security reviewers: network and filesystem access, dependencies, install channels, and verification.
- Express is replaced by a small HTTP layer on Node.js's built-in `node:http` (`lib/http.js`), so the server has no npm dependencies at all. Responses are unchanged, except that request bodies sent with `Content-Encoding: gzip` or `deflate` are refused with 415, `OPTIONS` requests get 404 instead of an automatic `Allow` list, an upload with no body gets 400 instead of 500, and responses no longer carry `X-Powered-By: Express`.
- The image build no longer runs `npm ci`, since there is nothing to install. Building through a private npm registry with `--secret id=npmrc` is no longer needed; passing the secret is harmless.
- `/raw/` no longer serves anything under a hidden folder, such as `.git/config` when the served directory is a git checkout. Hidden file names were already refused.
- Releases are published to npm as `@olson-eric/html-comments` from the release workflow, using npm trusted publishing (no stored npm token) with provenance. The workflow can only stage a version; a maintainer approves it with 2FA before it goes live. 0.1.0 was published by hand, without provenance.
- Each GitHub release attaches the tagged source tarball, CycloneDX and SPDX SBOMs, and a `SHA256SUMS` signed with cosign, all with GitHub build provenance. The release notes give the image digest.
- An OpenSSF Scorecard workflow runs weekly and on every push to main; its badge is in the README.
- Release images are tagged only with their version, with no `:latest`. The 0.1.0 image also has a `:latest` tag, which won't move.

## 0.1.0 (2026-12-03)

First tagged release.

- The container image is published to `ghcr.io/olson-eric/html-comments`, built for linux/amd64 and linux/arm64, signed with Sigstore cosign, and attested with SLSA build provenance and SBOMs (SPDX from BuildKit, CycloneDX from npm).
- The image runs on Node.js 24 (`node:24-alpine`, pinned by digest).
- PDF.js 6.5.438 is vendored in `public/vendor/pdfjs` instead of installed from npm, which removes pdfjs-dist and its native `@napi-rs/canvas` binaries. Express is the only runtime dependency, and nothing ships native code. The CycloneDX SBOM lists the vendored PDF.js.
- The image no longer runs npm install scripts.
- The npm package name is `@olson-eric/html-comments`. The unscoped `html-comments` name on npm belongs to an unrelated project.
- The Helm chart's default `image.repository` is now `ghcr.io/olson-eric/html-comments`.
- Added `SECURITY.md` with a private vulnerability reporting process.
