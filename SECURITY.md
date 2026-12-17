# Security policy

## Supported versions

Security fixes go into the latest release. Before 1.0, that means the newest `0.x` minor version; upgrade to it to get fixes.

For a one-page summary of what the app does on the network and the filesystem, its dependencies, and how to verify and install a release, see the [security review guide](docs/SECURITY-REVIEW.md).

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub's private vulnerability reporting: open the repository's **Security** tab and choose **Report a vulnerability** (<https://github.com/olson-eric/html-comments/security/advisories/new>). Don't open a public issue.

Include the affected version or commit, how to reproduce the problem, and its impact. You can expect an acknowledgement within 5 business days and an assessment within 14 days. Fixes are released as a new version and announced in that version's [changelog](CHANGELOG.md) entry, which the GitHub release notes repeat. Each security fix is marked **Security:** and says which versions were affected and who could trigger it, and affected npm versions are deprecated with a message pointing to the fix. The project doesn't publish GitHub security advisories or request CVEs, so dependency scanners such as Dependabot, `npm audit`, Snyk or Sonatype won't flag affected versions; watch the releases to hear about fixes.

## Threat model

html-comments has no built-in authentication. It is meant to run on a private network or behind an authenticating proxy that sets a trusted identity header. Served HTML runs its scripts only in a sandbox with no origin, sealed off from the reader's sign-in and the app, unless the operator sets `PAGE_SCRIPTS=on`. With it on, serve only content you trust. The [Security notes](README.md#security-notes) and [Writable deployments and agent access](README.md#writable-deployments-and-agent-access) sections of the README describe the trust boundaries in detail. Optional `TRUST_DISPLAY_NAME_HEADER` and `TRUST_AGENT_HEADER` settings, and the client's `X-Agent-Name` agent label, add display text beside that identity; they are never used for access, and the viewer renders them as text. Problems that depend on deploying without that boundary, such as unauthenticated access on a public network, are expected behavior, not vulnerabilities.

## Supply chain

- html-comments has no npm runtime dependencies: the server uses only Node.js built-ins, so installing it fetches nothing from a registry and runs no install scripts. Nothing ships native code.
- PDF.js is vendored unmodified in `public/vendor/pdfjs`; its [README](public/vendor/pdfjs/README.md) records the upstream version, file hashes, and licenses. Dependabot doesn't watch it, so its updates follow Mozilla's security advisories.
- The container base image is pinned by digest, and GitHub Actions are pinned to full commit SHAs. Dependabot keeps all three up to date.
- Release images are built by GitHub Actions from a version tag. Each one is signed with Sigstore cosign and carries SLSA build provenance and SBOM attestations. Each GitHub release also attaches the tagged source, CycloneDX and SPDX SBOMs, and a cosign-signed `SHA256SUMS`, all with build provenance. See [Verifying a release](README.md#verifying-a-release).
- The npm package `@olson-eric/html-comments` is built only by the release workflow through npm trusted publishing, with provenance that `npm audit signatures` verifies. The workflow can only stage a version: it goes live after a maintainer approves it with 2FA, so a compromised workflow alone can't publish.
- [OpenSSF Scorecard](https://scorecard.dev/viewer/?uri=github.com/olson-eric/html-comments) checks the repository's supply-chain practices weekly and on every push to main.
