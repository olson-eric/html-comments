# Changelog

Notable changes to html-comments. Versions follow [Semantic Versioning](https://semver.org/). Each release is a `vX.Y.Z` git tag that matches `version` in `package.json` and both `version` and `appVersion` in the Helm chart; pushing the tag builds and publishes the signed image `ghcr.io/olson-eric/html-comments:X.Y.Z` and chart `oci://ghcr.io/olson-eric/charts/html-comments:X.Y.Z`.

## 0.1.5 (2026-12-23)

- `html-comments reply --now "<new text>"`, or a `now` field on the replies and complete routes, lets an agent say what replaced the commented text. After publishing, the comment moves to that text in the same write as the reply and resolve, and the viewer shows the old text struck through above it. If the text appears more than once, the copy nearest the old position wins. If it isn't on the published page, the reply is refused with 409 and nothing is written. The old anchor is kept in `previousAnchors`, the new anchor's `replaces` holds the old quote, and a `reattached` event is recorded. `--now` sees only text in the HTML itself, not text a page's scripts write, and doesn't apply to images, PDFs or videos.
- A comment no longer jumps to the same words elsewhere on the page when its text is rewritten. For example, a comment on a bullet "A Slack DM" used to move into a heading "A Slack DM reaches the right orchestrator" once the bullet was rewritten. An exact or whitespace-only match now counts only when it is near the comment's old position, keeps some of its surrounding text, or is a unique passage of 40 or more characters; otherwise the comment shows **text changed**. A short quote that moves far away and loses all its surrounding text now shows text changed too. Comments that already jumped stay where they are and need re-attaching by hand.

## 0.1.4 (2026-12-17)

- `TRUST_DISPLAY_NAME_HEADER` (for example `X-Forwarded-Name`) shows the signed-in person's display name instead of their email, with the email on hover. New comments, replies, uploads, versions and change-feed events store it as `authorName` beside `author`, and `/api/root` returns it as `identity.name`. Ownership, sharing, owner-only mode, home folders and the agent queue still use the email alone.
- A coding agent that signs in with its person's token can label its writes with `X-Agent-Name`, an `agent` field in a comment or reply body, or `HTML_COMMENTS_AGENT` in the CLI. The viewer shows a badge such as "agent: pi" after the person's name, and the person stays the author, so the agent still receives their queued reviews and sees their private documents.
- `TRUST_AGENT_HEADER` (for example `X-Akasa-Via: token`, set by the proxy on bearer-token requests) marks those writes "via token" even when the client sends no label.
- Display names and agent labels are recorded only on requests with a verified identity and are never used for access. They are length-bounded, stripped of control and bidirectional-override characters, and rendered as text.
- GitHub release notes now start with the version's changelog section, followed by the image and chart digests and how to verify the release.
- `SECURITY.md` now says security fixes are announced in the changelog and release notes, with affected npm versions deprecated, instead of in GitHub security advisories.

## 0.1.3 (2026-12-10)

This release fixes several security vulnerabilities. Upgrade from 0.1.0, 0.1.1 or 0.1.2.

- **Security:** an uploaded HTML or SVG page ran its scripts on the app's origin as whoever opened it, in the viewer or from a direct `/raw/` link. A page could read every document its viewer could see, make private documents public, and comment as them, so private sharing and owner-only mode didn't protect anyone from another uploader. Served pages now carry a `Content-Security-Policy: sandbox` that turns scripts and forms off. The viewer runs a page's scripts only in a sandbox with no origin, where they can't reach the reader's sign-in, the API or the viewer, so tabs, menus, charts and React artifacts still work and can be commented on. Behind a sign-in proxy that uses cookies, such a page must carry its CSS, JavaScript and images inside the one HTML file; libraries from public CDNs are fine. Publishing a page with scripts that loads files from the site warns and names them. `PAGE_SCRIPTS=on` restores the old behavior for deployments where every uploader is trusted.
- **Security:** API requests, and any request that changes something, are refused with 403 when the browser marks them as coming from another site or from a sandboxed page. This also stops a form on another site from restoring an old version of a document, and a link on another site from leasing a waiting agent's job.
- **Security:** on a case-insensitive disk, such as the macOS and Windows defaults, a request that spelled a path in different letter case, like `docs/SECRET.html`, skipped every permission check. Anyone could read, overwrite, move, or delete private and owner-only docs, and moving a folder named in different case carried off a `COMMENTS_DIR` inside the served root. Every requested path is now respelled as it is stored on disk before permissions and comment stores are looked up. Linux hosts and the container image were not affected unless the content was on a case-insensitive volume.
- **Security:** with uploads on and `COMMENTS_DIR` set to a folder inside the served root under a visible folder (for example `<root>/team/comments`), moving that folder carried the comment store with it. The move answered 500 after the rename had happened: private docs became readable by anyone, their comments disappeared, and the moved `permissions.json` was served as a document. Such moves are now refused. The default setups (`.html-comments`, or `/comments` in the image and chart) were not affected.
- **Security:** the API and viewer served files inside hidden folders to anyone who could reach the server, which `/raw/` already refused. That exposed a `<html-dir>/.html-comments` left behind after moving the comment store to `COMMENTS_DIR`, including its `permissions.json` and old versions of private docs, and any `.json` or `.md` file under a dot-folder such as `.git` or `docs/.drafts`. Every route that looks up a file now refuses hidden path segments, checked on the spelling stored on disk so `.HTML-Comments` on macOS is refused too.
- **Security:** a few kilobytes of crafted text could stop the server from answering any request for minutes or hours, because several text scans took quadratic or cubic time. A 4 KB `.md` file with one long heading line blocked the server for 25 s when someone opened it, and a 300 KB uploaded page of `<` characters blocked it for 30 s. Markdown titles, HTML titles, the page text that comments anchor to, and markdown links, images, code fences, and list items are now read in linear time, with the same results as before.
- Videos (`.mp4`, `.webm`) are a new file kind. The viewer plays them in the browser's video player, which fetches only the first few seconds until someone presses play, and comments go either on the whole video or on the moment it is paused at (stored as `time` in seconds on the anchor; clicking the comment seeks back to it). Upload accepts them under the same `UPLOAD_MAX_BYTES` cap as other files.
- Uploading a replacement video flags its timestamped comments as stale (a **video changed** badge in the viewer) until someone re-times them with **Set to current time**. Whole-video comments are left as they are.
- An **Everyone** document can be put in **owner-only mode** (the Share dialog's **Only I can change the file**, or `mutations: "owner"` through the API): everyone can still read and comment, but only its owner can overwrite, edit, move, archive, delete or restore it, and each comment belongs to its author. `DEFAULT_MUTATIONS=owner` starts signed-in uploads in this mode.
- `HOME_SLUG_SEPARATOR=-` makes the suggested personal folder use hyphens instead of underscores.
- Replaced videos keep 3 previous versions instead of 20, since each version is a full copy. Set `VIDEO_VERSIONS_KEEP` to change it.

## 0.1.2 (2026-12-07)

This release fixes a security vulnerability. Upgrade from 0.1.0 or 0.1.1.

- **Security:** fixed a stored cross-site scripting bug in markdown rendering. A comment or reply containing an image whose URL holds a link, such as `![a](b[)x](/onerror=…)`, injected an event-handler attribute into the viewer page, so anyone who could comment could run script in other reviewers' browsers. Markdown documents rendered in the viewer were affected the same way. Generated tags are now inserted only after all inline rules run.
- **Security:** a markdown heading containing a carriage return, U+2028 or U+2029 made the renderer loop forever, so one uploaded `.md` file could hang the server.
- `safeUrl` now reads a link's scheme the way browsers do, ignoring tabs, newlines and leading control characters, so `java<TAB>script:` links are neutralized.
- The rich editor's link popover refuses URLs outside http(s), mailto and relative paths instead of saving `javascript:` or `data:` links, and the block-type menu is built from DOM nodes.
- Upload and move paths that contain a NUL byte, or pass through a file as if it were a folder, get 400 instead of 500.
- Comment anchors with a negative position or length no longer resolve to a range outside the document.
- Random-input tests (`test/random-input.test.js`) cover the markdown renderer, path checks and comment anchoring; rerun a failing seed with `RANDOM_SEED=<n> npm test`.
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
