# Changelog

Notable changes to html-comments. Versions follow [Semantic Versioning](https://semver.org/). Each release is a `vX.Y.Z` git tag that matches `version` in `package.json` and `appVersion` in the Helm chart; pushing the tag builds and publishes the signed image `ghcr.io/olson-eric/html-comments:X.Y.Z`.

## 0.1.0 (unreleased)

First tagged release.

- The container image is published to `ghcr.io/olson-eric/html-comments`, built for linux/amd64 and linux/arm64, signed with Sigstore cosign, and attested with SLSA build provenance and SBOMs (SPDX from BuildKit, CycloneDX from npm).
- The image runs on Node.js 24 (`node:24-alpine`, pinned by digest).
- PDF.js 6.5.438 is vendored in `public/vendor/pdfjs` instead of installed from npm, which removes pdfjs-dist and its native `@napi-rs/canvas` binaries. Express is the only runtime dependency, and nothing ships native code. The CycloneDX SBOM lists the vendored PDF.js.
- The image no longer runs npm install scripts.
- The npm package name is `@olson-eric/html-comments`. The unscoped `html-comments` name on npm belongs to an unrelated project.
- The Helm chart's default `image.repository` is now `ghcr.io/olson-eric/html-comments`.
- Added `SECURITY.md` with a private vulnerability reporting process.
