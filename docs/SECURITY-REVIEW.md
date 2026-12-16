# Security review guide

A one-page summary for teams evaluating html-comments before installing it. Details are in the [README](../README.md) and [SECURITY.md](../SECURITY.md).

## What it is

A small Node.js web server. It serves a directory of HTML, Markdown, JSON, PDF, and image files in a browser viewer where people leave inline comments, and exposes a JSON API (and the `html-comments` CLI) that agents use to read, reply to, and resolve those comments. It has no database and no built-in accounts: comments are JSON files on disk.

## Trust model

- **No built-in authentication.** Run it on a private network or behind an authenticating reverse proxy. With `TRUST_IDENTITY_HEADER` set, the proxy's identity header (for example `X-Forwarded-Email`) becomes the author of every write and the identity per-document sharing checks. The proxy must strip inbound copies of that header.
- **Names and agent labels are display text.** `TRUST_DISPLAY_NAME_HEADER` (a readable name from the proxy), `TRUST_AGENT_HEADER` (the proxy's mark on token requests) and an agent's own `X-Agent-Name` label are stored beside the verified identity, never instead of it, and only on requests that have one. Ownership, sharing, author-only checks and the agent queue compare the identity alone. Each value is length-bounded and stripped of control and bidirectional-override characters, and the viewer renders it as text. The proxy must strip inbound copies of both trusted headers.
- **Served HTML never runs scripts as the reader.** Every response with document content carries `Content-Security-Policy: sandbox` without `allow-scripts` or `allow-forms`, including direct `/raw/` links; PDFs are exempt. The viewer frames a page with scripts from `/raw/<page>?hc-frame=<key>`, sandboxed with `allow-scripts` but without `allow-same-origin`, so its scripts run in an opaque origin with an inlined agent that talks to the viewer over `postMessage`. `PAGE_SCRIPTS=on` turns both off, after which any page's scripts act as whoever views it, so set it only where every uploader is trusted. API calls and changes requested from another site or a sandboxed page (`Sec-Fetch-Site: cross-site`/`same-site`, or `Origin: null`) get 403.
- **Opt-in hardening** for sensitive deployments: `REQUIRE_IDENTITY=1` (reject any request without one valid identity), `COMMENT_TEXT_EDITS=off`, and `LOG_MODE=counts` (no request-derived data in logs). See [Hardening flags](../README.md#hardening-flags-opt-in).

## Network

- **Inbound:** one HTTP listener on `PORT` (default `4747`) and `HOST` (default `0.0.0.0`). No TLS; terminate it at the proxy. `/health` is always served at the root for probes.
- **Outbound:** none. The server makes no outbound requests, has no telemetry or update checks, and loads nothing from CDNs: PDF.js is vendored and served by the app itself. Pages you serve can make their own requests from the viewer's browser.
- **CLI:** talks only to the server named by `HTML_COMMENTS_URL` (default `http://localhost:4747`), optionally with `HTML_COMMENTS_TOKEN` as a bearer token for your proxy.

## Filesystem

| Path | Access |
| --- | --- |
| `HTML_DIR` (`/content` in the image) | Read. Written only when `UPLOADS_ENABLED=1` (upload, rename, archive, restore). Mount it read-only otherwise. |
| `COMMENTS_DIR` (`/comments` in the image; default `<HTML_DIR>/.html-comments`) | Read and write: comment JSON, `permissions.json`, the `events.jsonl` change log, and previous versions of uploaded files. Never served over HTTP. |
| `~/.config/html-comments/publish-state.json` | The CLI's record of what it last published (override with `HTML_COMMENTS_STATE`). |

Nothing else is written. The container runs as the non-root `node` user (UID 1000), and the Helm chart sets `readOnlyRootFilesystem`, `runAsNonRoot`, `allowPrivilegeEscalation: false`, and drops all capabilities. The only child process is the CLI's `serve` command starting `server.js`.

## Dependencies

- **No npm runtime dependencies.** The server is built on Node.js built-ins only, so installing it fetches nothing from a registry and runs no install scripts.
- **The only third-party code is PDF.js**, vendored unmodified in `public/vendor/pdfjs` (Apache-2.0) and loaded in the viewer's browser. Its README records the upstream version and file hashes. Each release's SBOMs (CycloneDX and SPDX) list it as `pkg:npm/pdfjs-dist@<version>`, and `THIRD_PARTY_NOTICES.md` carries its license texts.
- Nothing ships native code.
- The base image is a digest-pinned `node:24-alpine`; GitHub Actions are pinned to commit SHAs. Dependabot updates all three, and [OpenSSF Scorecard](https://scorecard.dev/viewer/?uri=github.com/olson-eric/html-comments) checks the repository weekly.

## Getting it

Every channel is built by [`.github/workflows/release.yml`](../.github/workflows/release.yml) from a `vX.Y.Z` tag on a GitHub-hosted runner, and signed or attested with Sigstore under that workflow's identity.

| Channel | Where | Verify with |
| --- | --- | --- |
| Container image (amd64, arm64) | `ghcr.io/olson-eric/html-comments:X.Y.Z` | `cosign verify`, `gh attestation verify` (SLSA provenance, CycloneDX SBOM) |
| Helm chart | `oci://ghcr.io/olson-eric/charts/html-comments` | `cosign verify`, `gh attestation verify` |
| npm | `@olson-eric/html-comments` (not the unrelated unscoped `html-comments`) | `npm audit signatures` (registry signature and provenance) |
| Release files: source, SBOMs, notices, air-gapped bundle | [GitHub Releases](https://github.com/olson-eric/html-comments/releases) | `cosign verify-blob` on `SHA256SUMS`, then `sha256sum -c` |

The exact commands are in [Verifying a release](../README.md#verifying-a-release). Pin the image by digest; the release workflow never moves a version tag.

**Through a repository manager** (Nexus, Artifactory, Harbor): proxy or copy the image and chart by digest (`crane copy`, `skopeo copy --all`, or `cosign save`/`cosign load`) so signatures still verify, and point the chart's `image.repository` at the mirror. Building the image yourself needs only the Node base image: the build installs no npm packages, so it needs no npm proxy.

**Offline:** each release's air-gapped bundle carries the image with its signature, the chart, and the source, which runs with `node` alone. Verification needs no network beyond a copy of Sigstore's trusted root. See [Air-gapped install](../README.md#air-gapped-install).

## Reporting a vulnerability

Use GitHub private vulnerability reporting, as described in [SECURITY.md](../SECURITY.md): acknowledgement within 5 business days, assessment within 14 days.
