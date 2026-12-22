# html-comments

[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/olson-eric/html-comments/badge)](https://scorecard.dev/viewer/?uri=github.com/olson-eric/html-comments)

Point this service at a directory of `.html`, `.md`, `.json`, `.jsonl`, PDF, image, and video files and get a browser for them with Google-Docs-style inline commenting. Reviewers leave comments by selecting text or drawing a box on an image or PDF page; an agent reads/replies/resolves comments through a JSON API.

Built for reviewing artifacts produced by coding agents — design docs, feature mockups, workflow diagrams, UI screenshots, etc.

![A markdown design doc open in the viewer, with highlighted passages and their comment threads in the sidebar, and a new comment being written on a table cell](docs/screenshots/text-comments.png)

Supported file kinds:

- **HTML** (`.html`, `.htm`) — rendered as-is in a sandboxed iframe. A page's scripts run sealed off from the app and from the reader's sign-in, so tabs, menus, charts and React artifacts work. Behind a sign-in proxy that uses cookies, keep such a page in one file (see [Security notes](#security-notes)).
- **Markdown** (`.md`, `.markdown`) — rendered to HTML server-side (headings, lists, tables, code blocks, images, links). Comment anchoring works exactly like HTML: select rendered text.
- **JSON and JSONL** (`.json`, `.jsonl`) — shown as escaped, monospaced source text. Select any text to anchor a comment to its exact source range.
- **PDF** (`.pdf`) — rendered page by page; comments are anchored to rectangular regions you draw on a specific page.
- **Images** (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.svg`, `.avif`, `.bmp`) — shown full-size; comments are anchored to rectangular regions you draw by dragging on the image.
- **Videos** (`.mp4`, `.webm`) — played in the browser's own video player, streamed from the server on demand. Pause where you want to comment and click **Comment at 0:07** to tie a comment to that moment, or **Comment on whole video**. Clicking a timestamped comment jumps the video back to its moment.
- **Images inside HTML** — drag a rectangular region directly on any inline `<img>` to comment on that part of the image.

## Quick start

html-comments needs Node.js 22 or newer. Install the release from npm. From 0.1.1 on, every version is built by this repo's release workflow with provenance and goes live only after a maintainer approves it with 2FA:

```bash
npm install -g @olson-eric/html-comments
html-comments serve /path/to/your/files
```

Use the scoped name `@olson-eric/html-comments`. The unscoped `html-comments` package on npm is an unrelated project, so don't run `npx html-comments`.

Or run it from a clone:

```bash
git clone https://github.com/olson-eric/html-comments
cd html-comments
npm start -- /path/to/your/files
```

With no directory, it serves the sample `html/` folder in this repo. Prefer Docker? See [Deployment](#deployment).

There is nothing to install in the clone: the server uses only Node.js's built-in modules and has no npm dependencies.

Then open `http://localhost:4747` and you'll see a file tree. Click a file to open it in the viewer, select text or drag a box on an image/PDF page, and leave comments.

![The file browser: folders expanded, each file with its kind icon, last activity, and a badge counting open comments](docs/screenshots/file-browser.png)

In the viewer, the comment sidebar's **Sort** menu orders threads by document order, newest first, oldest first, or latest activity (newest comment or reply). Your choice is remembered.

Click a folder to open its index page, a view of just that folder (`/?folder=docs/specs`, with breadcrumbs back up; the ▸ twisty still expands it inline). In the viewer, clicking a folder in the path opens a dropdown of its pages, and the folder name at the top of that dropdown links to the same index page. Every folder view has a **Sort** menu: name, latest activity (newest of the last edit and the last comment or reply, rolled up to folders), recently updated, or open comments. Your choice is remembered.

## URLs

Every file is addressed by an **extension-free doc path**: `docs/spec.html` lives at `/v/docs/spec`. That's the URL the viewer uses and the one **Copy link** puts on your clipboard, so a pasted link never carries a file extension — an agent given `…/v/shots/screen` knows it's looking at a page in this service (comments, anchors, the JSON API) rather than mistaking the link for a bare `.png` to fetch or upload. Old-style `/v?path=docs/spec.html` links redirect to the new form.

If two sibling files differ only by extension (`spec.html` and `spec.md`), the extension-free path resolves by kind priority (`.html`, `.htm`, `.md`, `.markdown`, `.json`, `.jsonl`, `.pdf`, then image extensions); the other file keeps its full name as its path and stays reachable that way.

### Anchor links

A viewer URL can point inside the document with a fragment:

- `#c=<comment-id>` opens and highlights a comment thread (switching the filter to **All** if it is resolved).
- `#q=<quote>&b=<before>&a=<after>&i=<offset>` highlights a text quote. It is resolved the same way comment anchors are, so it keeps working after the document is edited.
- `#<id>` scrolls to an element. Markdown headings get GitHub-style ids (`## Retry Policy` → `#retry-policy`, duplicates get `-1`, `-2`), and HTML headings without an id get one. If a linked heading was renamed, the viewer jumps to the closest match.

**Copy link** copies the most specific link for what you're looking at: the selected text, else the active comment, else the section scrolled into view, else the whole document. The selection popover and each comment thread also have a link button, and hovering a heading shows a ¶ that copies its link. In-document `#…` links and links to other documents with a fragment update the viewer URL, so Back works. Fragments the viewer doesn't recognize are passed to the document, for pages that route on their own hash.

To host the app under a URL prefix (e.g. behind a shared cloud gateway or an S3-backed deployment where each project mounts at its own subpath), set `BASE_PATH=/some/prefix` — every page, API route, and asset is served under it, and the frontend uses only relative URLs so links keep working wherever the app is mounted.

## Publishing from the browser

With `UPLOADS_ENABLED=1`, the file browser grows an **Upload** button: pick or drag in `.html`/`.md`/`.json`/`.jsonl`/`.pdf`/image/`.mp4`/`.webm` files (multi-select works), choose a destination folder, optionally edit each filename, and they're published instantly — made an artifact in Claude and want comments on it? Download it and upload it here, then share the link. Uploading to an existing name updates that page in place: the link and every comment thread stay put, so this is also how you ship a revision. The UI confirms before replacing files.

**New markdown** opens a blank editor with a live preview (`/new`, prefilled with the folder you were viewing). Pick a path, write, and **Create** (or <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>S</kbd>) publishes it and opens it in the viewer; it never overwrites an existing document.

HTML and Markdown viewers also get an **Edit** button when the current user can modify the file. Editing happens in place on the rendered page: click a heading, paragraph, list item, or table cell and type. Enter splits a block and Backspace at its start joins it to the one above; a format bar sets the block type and adds bold, italic, code, and links (<kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>K</kbd>, or paste a URL over selected text). Only the blocks you change are written back, so the rest of the file stays byte for byte as it was. **Source** switches to the raw file for anything else, such as code blocks, tables in Markdown, or HTML that is built by scripts. **Save** updates the file through the same atomic publishing and comment re-anchoring flow. If someone else updates the document while the editor is open, the save is rejected instead of overwriting their version. Use <kbd>Ctrl</kbd>/<kbd>Cmd</kbd>+<kbd>S</kbd> to save.

When `TRUST_IDENTITY_HEADER` is configured, the destination is prefilled with your personal folder, derived from your signed-in identity (`eric.olson@corp.com` → `eric_olson/`, or `eric-olson/` with `HOME_SLUG_SEPARATOR=-`). Nothing is created at login — the folder appears with your first upload.

Hovering a row in the file tree shows two more actions: **rename/move** (✎ — opens an in-app path editor; old links redirect to the new location and comments come along) and **archive** (🗄 — hides the file behind a "Show archived" toggle without touching its link or comments; unarchive puts it back).

Every viewer also has an **Export** menu. **Raw file** downloads the original artifact unchanged; **PDF…** opens the artifact's rendered view and the browser print dialog, where you can choose **Save as PDF**; **Copy agent instructions** copies CLI steps for handing the page's comments to an agent (see [Push feedback to a waiting agent](#push-feedback-to-a-waiting-agent)).

## Sharing

On deployments with a verified identity (`TRUST_IDENTITY_HEADER`, see below), every document can be shared at one of three levels:

- **Private** — only the owner. This is the default for documents you upload while signed in.
- **Specific people** — only the owner and a list of identities (usually emails) can see it.
- **Everyone** — anyone on the deployment can see it. This is the standing behavior for *unowned* documents: files that predate the feature, were synced into the served directory from outside, or were uploaded without an identity — there is no owner for them to be private to. Set `DEFAULT_VISIBILITY=everyone` if you'd rather signed-in uploads start open too.

The viewer grows a **Share** button when you're signed in: pick a level, list people if applicable, save. Ownership is stamped by your first upload of a path (or your first change to its sharing, for unowned files — that's also how you take charge of pre-existing content); only the owner can change a document's sharing or — once it's restricted — overwrite, move, archive, or delete it. Anyone who can *see* a shared document can comment on it: a reviewer who can't comment would defeat the point.

An **Everyone** document can also be put in **owner-only mode** (the Share dialog's **Only I can change the file** box, or `mutations: "owner"` through the API). Everyone can still read it, comment, reply, resolve, and re-attach comments, but only its owner can overwrite, edit in the viewer, move, archive, delete, or restore a version of it. Each comment's text, deletion, and restoration belong to the person who wrote it. The document's owner can't change other people's comments either. Set `DEFAULT_MUTATIONS=owner` to start signed-in uploads in this mode. Like all sharing, this mode only holds when identities are verified: owners and comment authors are matched against `TRUST_IDENTITY_HEADER`, ideally with `REQUIRE_IDENTITY=1`. A request with no identity can never act as an owner or a comment author. Without a verified identity, no document gets an owner, so the mode can't be turned on.

The file tree is the discovery surface, and it's filtered per viewer: `/api/tree` (and the browser UI built on it) lists only what the requesting identity can read — your own documents, ones shared with you, and "everyone" documents, wherever they live in the folder hierarchy. Folders (including the suggested per-user home folders) are organization, not access control; a folder with nothing you can read simply doesn't appear.

Restriction is enforced everywhere the document surfaces: it disappears from the file tree, its viewer link and every API route return 404 (existence isn't leaked), and its events are filtered out of the `/api/updates` change feed for anyone who can't read it. Because agents authenticate as a user (see the deployment section below), an agent sees exactly what the person it's acting for sees.

Sharing state lives in `<comments-dir>/permissions.json`, beside the comment stores. Entries survive renames and delete/re-upload — a restricted path can't be squatted by re-uploading over it — and everything is per-document; there are no groups, roles, or folder inheritance. Requests with no identity (including all traffic on deployments that never set `TRUST_IDENTITY_HEADER`) see only "everyone" documents — on an identity-less deployment that is every document, exactly as before this feature existed.

## Dark mode

The app chrome (file browser, viewer, and comment sidebar) has a built-in dark
theme. Use the 🌙 / ☀️ toggle in the top-right of either screen to switch. Your
choice is saved in `localStorage`; if you've never picked one, it follows your
OS `prefers-color-scheme` and tracks live changes to it.

Rendered HTML documents are shown as-is, so a page that ships its own styling
keeps its own look. For pages that assume a light background, the viewer has a
separate **Dark page** toggle that makes a best-effort attempt to render the
document dark (it inverts the document and re-inverts images/media so they keep
their original colors). It's a heuristic — pages that already have a dark theme
usually look best with it left off.

![The viewer in dark mode with Dark page turned on](docs/screenshots/dark-mode.png)

## How comments are anchored

**HTML, markdown, JSON, and JSONL** comments are anchored to a character range in the rendered page's plain text (computed by walking text nodes in document order). We also store:

- `quote` — the literal selected text
- `contextBefore` / `contextAfter` — 40 chars on either side

When a document is republished, the server re-anchors each thread against the new rendered text using exact quote/context matching, whitespace-normalized matching, then a conservative fuzzy fallback. It updates `startIdx`/`length` but keeps the original quote and context as an audit trail. If the text is gone, the anchor gets `stale: true` and `staleSince`; the viewer shows a **text changed** badge instead of silently dropping the highlight, and puts a dashed **removed text** marker in the document where the text most likely was (right after the longest surviving piece of its preceding context, or before its following context, else at its old offset); clicking either the marker or the thread jumps between them. Reviewers can re-attach the thread to newly selected text, which moves the old anchor into `previousAnchors`. For markdown, anchors index into the rendered text; for JSON and JSONL, they index into the displayed source text.

On an HTML page with scripts, the server can't see text the scripts write, so republishing never marks those comments **text changed**. The viewer, which runs the page, reports which comments it found with `POST /api/file/anchor-status?path=…` (`{ modifiedAt, stale, live }`). The report needs uploads enabled and the right to change the page, so on an owner-only page only the owner's viewer updates it.

**Image** comments are anchored to a rectangular region, stored as fractions of the image size:

```json
{ "type": "region", "x": 0.12, "y": 0.4, "w": 0.25, "h": 0.1, "imageWidth": 1440, "imageHeight": 900 }
```

![Two region comments drawn on a checkout mockup screenshot, with their threads in the sidebar](docs/screenshots/image-comments.png)

`x`/`y` are the top-left corner and `w`/`h` the size, all in `0..1` of the image dimensions — so regions stay attached when the image is displayed at any scale, and survive re-exports of the same screenshot at a different resolution. `imageWidth`/`imageHeight` record the image's pixel size at comment time, so an agent can convert to pixel coordinates (`px = x * imageWidth`) and detect when the underlying image's aspect ratio has changed.

For an image inline in HTML, the anchor also includes `imageSrc`, `imageIndex`, and `imageOccurrence`, which let the viewer find the same `<img>` when the artifact is reopened or surrounding markup changes.

**Video** comments are stored as a region spanning the full frame, so agents read them like any other region comment. A comment on a moment also has `time`, in seconds from the start; a comment on the whole video has none. Uploading a replacement video marks every timestamped comment `stale: true` with `staleSince`, since a new cut may show something else at that moment; the viewer shows a **video changed** badge and a **Set to current time** button that re-attaches the comment to wherever the video is paused (the old anchor moves to `previousAnchors`). A file replaced directly on disk, not through upload, isn't flagged.

```json
{ "type": "region", "x": 0, "y": 0, "w": 1, "h": 1, "imageWidth": 1280, "imageHeight": 720, "time": 7.4 }
```

**PDF** comments use the same normalized rectangular coordinates and also store `pageNumber`, `pageWidth`, and `pageHeight`. The page number identifies the rendered page, while the dimensions record its original PDF point size for agents that need to convert the region to page coordinates.

Comments are stored in `<html-dir>/.html-comments/<sha1-of-relpath>.json` (or under `COMMENTS_DIR`), separate from your source files — comments never modify the documents they're on.

## Agent API

### Agent CLI

The `html-comments` executable ([`cli.js`](cli.js)) wraps the JSON API in task-oriented commands. Since the
package isn't published, run it from your clone as `node cli.js …`, or run
`npm link` once in the clone to put `html-comments` on your PATH. Set
`HTML_COMMENTS_URL` when the server is not at `http://localhost:4747`; set
`HTML_COMMENTS_TOKEN` to send a bearer token through an authenticating proxy.
Replies, and the events written by `publish`, `resolve`, and `queue <doc>`, use
`agent` as their author unless `HTML_COMMENTS_AUTHOR` is set or a verified proxy
identity overrides it. Behind a proxy that verifies the person's token, set
`HTML_COMMENTS_AGENT` (for example `pi`, `claude` or `codex`) to tag every write
with that label as `X-Agent-Name`; the verified person stays the author (see
[Agent attribution](#agent-attribution)). `queue <doc> [--source name]` queues a document's open
comments and records `cli` (or the given name) as the batch's source.
Running it with no arguments shows the live review inbox and a suggested next
command rather than generic help.

```bash
html-comments                                      # live dashboard
html-comments list --status open
html-comments list --status unsent --quiet-for 900  # pages ready for a router to queue
html-comments show docs/spec --content
html-comments queue                                # non-destructive inspection
html-comments queue docs/spec --source router      # queue a page's open comments
html-comments poll --path docs/spec --lease 300    # lease this document, or get its open comments
html-comments reply docs/spec <cid> "Applied" --resolve
html-comments reply docs/spec <cid> "Changed: …" --now "the new text" --resolve
printf 'Applied the requested changes\n' | html-comments reply docs/spec <cid> --stdin --resolve
html-comments ack <job-id> <lease-id>               # remove completed job
html-comments publish spec.html --to docs/spec.html
html-comments fetch docs/spec --out spec.html       # live copy to merge into
html-comments versions docs/spec                   # previous versions
html-comments restore docs/spec <version-id>
html-comments updates --since <ISO-time>
```

`publish` is conflict-safe. It remembers the `modifiedAt` of each file it
last wrote or fetched (in `~/.config/html-comments/publish-state.json`, or
`HTML_COMMENTS_STATE`) and refuses to overwrite the file if it has changed
since. A publisher with no record of a path is also refused when the last write
was an in-viewer edit. The `PUBLISH_CONFLICT` error says when the file changed,
whether it was an in-viewer edit, and by whom. Run `fetch` to download the live
version, merge your changes into it, and publish again. `--force` overwrites
anyway, and the replaced content is still kept as a version.

A `reply` from the CLI leaves a resolved thread resolved. Pass `--reopen` to
reopen it.

When you rewrote the commented text, publish first, then pass the new text
with `--now`. The comment moves to that text, and the viewer shows the old
text struck through above it. If the new text appears more than once, the copy
nearest the old text is chosen. If it isn't on the published page, the reply is
refused and nothing is written. Leave out `--now` when you deleted the text.
The server only sees text in the HTML itself, so `--now` can't find text a
page's scripts write, and it doesn't apply to images, PDFs or videos.

Commands write structured JSON to stdout. Long-poll status is written only to
stderr, so stdout remains safe to pipe into `jq`. `poll` waits at most 60
seconds by default (`--timeout` changes it) and then prints
`{ "status": "timeout" }`, so an agent's tool call never hangs; run it again to
keep waiting. With `--path` and nothing queued for that document, `poll`
returns its open comments right away, without a lease or anything to ack. Use
`html-comments --help` for the complete command reference. The original server
entry point remains available as `node server.js [<html-dir>]`.

### HTTP API

Files are identified by their extension-free doc path relative to the served root, passed as `?path=docs/spec` — the same identifier that appears in viewer URLs (`/v/docs/spec`), so a pasted link maps 1:1 onto API calls. Real filenames (`?path=docs/spec.html`) are accepted too. Responses report both: `path` (the canonical doc path) and `file` (the real relative filename). All endpoints return JSON. With `BASE_PATH` set, prefix every route with it.

### Discovery

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/health` | Liveness check, returns `{ "ok": true }` (also served un-prefixed at the root when `BASE_PATH` is set) |
| `GET` | `/api/root` | Absolute path of the served root + configured `basePath` |
| `GET` | `/api/tree` | Recursive tree of supported files, each with `path` (doc path), `file` (real filename), `kind` (`html`/`markdown`/`json`/`pdf`/`image`) and comment counts |
| `GET` | `/api/documents?status=open\|unsent\|resolved\|uncommented\|all&limit=50` | Flat, bounded agent inbox with total count; defaults to documents with open comments. `unsent` lists documents with open comments that no queued or leased batch holds, adding `unsentCount`, `firstUnsentAt`, and `unsentActivityAt`; see [Batching for a cron](#batching-for-a-cron) for its `quietFor` and `maxWait` |
| `GET` | `/api/agent/home` | Compact dashboard with document, open-review, and queued-review counts |
| `GET` | `/api/updates?since=<ISO>` | Recent activity across all files, oldest first: `{ now, events: [{ at, kind, path, file, commentId?, author?, source? }] }`. `author` is the verified identity when there is one; otherwise the name the client supplied (a body `author`, `X-Upload-Author` on uploads, or the percent-encoded `X-Author` header on other writes), so anonymous deployments can still tell a person from an agent. `queued` events are written whenever a batch is created or its comments change, and carry `source` (`viewer`, `cli`, or the caller's name), `jobId`, `commentCount`, `commentIds`, `updated: true` when an existing batch grew, and `followsJobId` when the batch waits behind one an agent is working on. `completed` events mark a finished round: an ack, or a leased batch whose last comment was resolved or deleted; they carry `jobId`, `source`, and `unresolvedCount`. Comment/review kinds include `created`, `replied`, `resolved`, `unresolved`, `deleted`, `restored`, `reattached`, `queued`, and `completed`; republishing can add `anchors_rewritten` / `anchors_orphaned` events with counts. `uploaded` events carry `source` (`editor`, `cli`, `upload`, or `restore`), the writer's `author` when known, and `previousVersion` when content was replaced. File kinds include `uploaded`, `removed`, `moved`, `archived`, `unarchived`, and `shared`. Omit `since` for everything retained (the log is capped at the most recent ~500 events). |
| `GET` | `/api/file?path=...` | File metadata (incl. `kind`) + active comments (soft-deleted comments are excluded) |
| `GET` | `/api/file/html?path=...` | The raw HTML; for markdown and JSON/JSONL, the rendered HTML that text anchors index into |
| `GET` | `/raw/<file>` | The file as-is, by real filename (use this for markdown/JSON source, image bytes, or sibling assets) |
| `GET` | `/render/<path>` | Markdown or escaped JSON/JSONL rendered as a standalone HTML page (what the viewer's iframe shows) |

### Sharing

Documents restricted via sharing return 404 on every route (tree, file, comments, viewer, `/raw/`, `/render/`) unless the request carries an identity that can read them, and their events are filtered out of `/api/updates`.

| Method | Path | Body | Description |
| --- | --- | --- | --- |
| `GET` | `/api/file/permissions?path=...` | — | Current sharing: `{ visibility: "everyone"\|"shared"\|"private", owner, sharedWith, mutations: "everyone"\|"owner" }` |
| `PUT` | `/api/file/permissions?path=...` | `{ visibility, sharedWith?, mutations? }` | Set sharing. `mutations: "owner"` turns on owner-only mode; omitting it keeps the current mode. Requires a verified identity; owner-only once the document has one (the first identified upload — or first sharing change — claims ownership). `sharedWith` (array of identities) is required for `visibility: "shared"`. |

### Comments

| Method | Path | Body | Description |
| --- | --- | --- | --- |
| `GET` | `/api/file/comments?path=...&status=open\|resolved\|all\|deleted` | — | List comments. `all` still excludes soft-deleted threads; use `deleted` for the trash view. |
| `POST` | `/api/file/comments?path=...` | `{ anchor, text, author?, question? }` — `question: true` asks the agent for an answer instead of an edit; anchor is `{ startIdx, length, quote?, contextBefore?, contextAfter? }` for text or `{ x, y, w, h, pageNumber?, pageWidth?, pageHeight?, imageWidth?, imageHeight?, imageSrc?, imageIndex?, imageOccurrence? }` for PDF/image regions; `pageNumber` is required for PDFs | Create a comment |
| `POST` | `/api/file/comments/:cid/replies?path=...` | `{ text, author?, reopen?, now? }` | Reply on a thread. A reply on a resolved thread reopens it unless its author is the one who resolved it (`resolvedBy`). `reopen: true\|false` overrides that rule. `now` is the text that replaced the commented text on the published page: the comment moves to it in the same write, with the old anchor kept in `previousAnchors`, `anchor.replaces` set to the old quote, and a `reattached` event. Any run of whitespace in `now` matches any other; of several matches, the one nearest the old text wins. Text that isn't on the page returns `409` and writes nothing. |
| `POST` | `/api/file/comments/:cid/complete?path=...` | `{ text, author?, now? }` | Atomically reply and resolve—the normal agent completion action. `now` works as for replies. |
| `PATCH` | `/api/file/comments/:cid?path=...` | `{ resolved?: boolean, text?: string, anchor?: object, deleted?: false }` | Resolve/edit, manually re-attach with a replacement anchor, or restore a soft-deleted thread with `{ "deleted": false }` |
| `DELETE` | `/api/file/comments/:cid?path=...` | — | Soft-delete. The thread is removed from normal and agent views but retained with `deletedAt` for restoration. |

### Push feedback to a waiting agent

An agent can long-poll for an explicit review batch instead of repeatedly
checking the file tree. Leave this request running while reviewing:

```bash
while true; do
  feedback=$(curl -s "http://localhost:4747/api/agent/poll?timeout=30")
  if [ -n "$feedback" ]; then printf '%s\n' "$feedback"; break; fi
done
```

Add as many comments as needed, then click **Send N comments** in the viewer's
comment panel. N counts the open comments not yet in a queued batch, and the
button is the same for the document's owner and for reviewers: it queues them
as one batch and wakes a waiting agent. To hand the page to an agent by hand,
**Export → Copy agent instructions** copies CLI steps to paste into it; with
nothing queued, the pasted `html-comments poll --path` returns the open
comments at once.

Tick **Question** when adding a comment to ask for an answer rather than a
change. The comment is stored with `question: true`, shown with a Question
badge, and the agent is told to answer it in a reply and resolve it without
editing the document.

Repeated sends for the same document and recipient update the existing job
rather than adding duplicates. If an agent already holds a lease on the
document, its batch is left alone: threads it was not handed, or that changed
since, go into one follow-up batch that is delivered once the agent acks or its
lease expires. Only one batch per document is leased at a time. Poll returns one JSON object containing the
document, a snapshot of every open comment thread, a lease, and a ready-to-use
`prompt`. If no review is sent within the timeout it returns `204 No Content`;
the loop reconnects and keeps waiting. Queued batches are persisted. Polling
leases a batch for five minutes by default instead of deleting it, so a crashed
agent cannot lose the work. After completing it, acknowledge the job with its
returned job and lease IDs. An expired lease makes the same job pollable again.

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/api/agent/queue` | Non-destructively list accessible queued and leased review batches. |
| `GET` | `/api/agent/poll?path=docs/spec&timeout=25&lease=300` | Wait up to 30 seconds for and lease a review batch. With `path`, only that document is eligible; otherwise the oldest accessible batch is leased. Leases may be 1–3600 seconds. When `path` has nothing queued, its open comments return at once as `{ job: null, review: { path, file, comments }, prompt }`, with no lease to ack; if another agent holds a lease on that document, the poll waits instead. |
| `POST` | `/api/agent/queue?path=...` | Bundle all open comments on a document and wake a waiting agent. Optional body `{ source }` (e.g. `"viewer"`, `"cli"`, or your router's name, up to 40 characters) is stored on the job and its `queued` event and returned as `source`. Repeated sends for the same document/recipient are coalesced and report the original batch's `source` with `deduplicated: true`; while that batch is leased, new or changed threads go into a follow-up batch instead. Resolving or deleting a comment removes it from queued batches, and a batch with no comments left is dropped. |
| `POST` | `/api/agent/jobs/:jobId/ack` | With `{ leaseId }`, acknowledge and remove a completed leased batch, recording a `completed` event. A batch already dropped because all its comments were resolved acknowledges with `alreadyRemoved: true`. |
| `GET` | `/api/agent/status?path=...` | Report queued batches, `unsent` open comments not in any batch, `sentCommentIds` (the comments queued or leased batches hold), and whether an agent is currently waiting. |

On identity-enabled deployments, the poll request must authenticate through
the same proxy as the reviewer. A batch is addressed to the identity that
clicked the dispatch button, and document permissions are checked again when it
is delivered.

### Batching for a cron

A router that reads the change feed on a schedule should dispatch on `queued`
events rather than on each `created` comment: the reviewer's **Send** in the
viewer writes `queued` with `source: "viewer"`, so the agent gets the whole
batch once the reviewer is done.

For reviewers who never press Send, a stateless cron can ask which documents
are ready instead of tracking the feed:

```bash
# Pages with comments nobody has queued, quiet for 15 minutes or waiting over an hour
curl -s "http://localhost:4747/api/documents?status=unsent&quietFor=900&maxWait=3600"
html-comments list --status unsent --quiet-for 900 --max-wait 3600
```

A document is listed once its unsent threads have had no new comment or reply
for `quietFor` seconds, or its oldest unsent thread is `maxWait` seconds old.
Omit both to list every document with unsent comments. Queue each one with
`html-comments queue <doc> --source router`; queued threads drop out of the
list, so a missed or repeated cron run sends nothing twice.

### Publishing files (opt-in)

Off by default. Set `UPLOADS_ENABLED=1` to allow publishing and deleting files over HTTP; when unset, these routes return 403 and the served directory is never written to, exactly as before.

| Method | Path | Description |
| --- | --- | --- |
| `PUT` | `/api/upload/<path>` | Write the raw request body to `<path>` (a real filename with extension, e.g. `docs/spec.html`). Parent directories are created. Overwriting is the update flow — the doc path, shared links, and comment threads all stay put. Send `X-Document-Modified-At` with the `modifiedAt` value from `/api/file` for conflict-safe edits; a newer file returns `409` with `{ error, path, file, modifiedAt, lastWrite, rawUrl }`. `X-Upload-Source: editor\|cli` labels the write (default `upload`), and `X-Upload-Author` (URI-encoded) names the writer when no verified identity is present. A `cli` upload without `X-Document-Modified-At` is refused if the last write was an in-viewer edit, unless it sends `X-Upload-Force: 1`. The file being replaced is kept as a previous version. Responds `{ path, file, bytes, updated, visibility, modifiedAt, source, previousVersion }` — an identified first upload of a path claims ownership at `DEFAULT_VISIBILITY`, so check `visibility` to know whether the page needs sharing before its link works for others. |
| `DELETE` | `/api/upload/<path>` | Delete a file (doc path or real filename). The comment store is kept, so re-uploading the same path restores its threads. |
| `GET` | `/api/file/versions?path=...` | Previous versions, newest first: `{ path, file, modifiedAt, lastWrite, versions: [{ id, modifiedAt, bytes, source, author, replacedAt, replacedBy }] }`. Up to `VERSIONS_KEEP` (default 20; `VIDEO_VERSIONS_KEEP`, default 3, for videos) are kept per file under `<comments-dir>/versions/`. |
| `GET` | `/api/file/versions/<id>/raw?path=...` | The content of one previous version. |
| `POST` | `/api/file/versions/<id>/restore?path=...` | Make a previous version live again (source `restore`). The content it replaces is kept as a version too. |

```bash
# Publish (or update) a page
curl -s -X PUT --data-binary @spec.html "http://localhost:4747/api/upload/docs/spec.html"

# Bulk publish = one PUT per file
for f in *.png; do curl -s -X PUT --data-binary "@$f" "http://localhost:4747/api/upload/shots/$f"; done
```

Upload paths get the same traversal protection as everything else, must end in a supported extension, may not contain hidden (`.`-prefixed) segments, and are capped at `UPLOAD_MAX_BYTES` (default 20 MB). Writes are atomic (temp file + rename). A write the server cannot make, such as into a folder it has no permission for, returns `500` with JSON `{ error, code, path }` (for example `code: "EACCES"`). Each upload/delete is logged with the client address.

The same flag enables rename and archive:

| Method | Path | Body | Description |
| --- | --- | --- | --- |
| `POST` | `/api/move` | `{ from, to }` | Rename/move a file (`to` is a real filename with extension) or a whole folder. Comment threads are keyed by path, so they migrate with the move — and the old doc path gets a **tombstone**: viewer links shared before the rename redirect to the new location. Refuses to overwrite an existing destination (409). |
| `POST` | `/api/archive?path=...` | `{ archived: true\|false }` | Flag a file archived (or un-archive it). A flag, not a move: the path, shared links, and comments are untouched; `/api/tree` reports `archived: true` and the UI hides it behind a "Show archived" toggle. |

**Security caveat:** with `PAGE_SCRIPTS=on`, uploaded HTML runs its scripts as whoever views it. Turn it on only where everyone who can upload is trusted. See [Security notes](#security-notes).

**Pages with scripts behind a cookie sign-in proxy:** a page with scripts runs in a sandbox with no origin, so the browser sends no sign-in cookie with the files it loads. Put its CSS, JavaScript and images inside the HTML file (images as inline SVG or `data:` URLs). Libraries from public CDNs are fine. Claude artifacts and most agent-written pages already work this way. Publishing a page with scripts that loads files from this site returns `localFiles` and a `warning` naming them, which the Upload dialog shows and `html-comments publish` prints. Pages without scripts load files from their folder as usual.

### Example agent workflow

```bash
# 1. Find files with open comments
curl -s http://localhost:4747/api/tree | jq '..|.path? // empty'

# 2. Read open comments for a file (extension-free path, same as the viewer URL)
curl -s "http://localhost:4747/api/file/comments?path=docs/spec&status=open" | jq

# Each comment includes anchor.quote (the highlighted text), text (the comment),
# author, createdAt, replies, resolved. Image comments have a region anchor:
# { type: "region", x, y, w, h, imageWidth, imageHeight } with x/y/w/h as
# fractions (0..1) of the image. Inline-image anchors also identify the <img>.

# 3. After acting on a comment, reply + resolve:
curl -s -X POST "http://localhost:4747/api/file/comments/<cid>/replies?path=docs/spec" \
  -H 'Content-Type: application/json' \
  -d '{"text":"Fixed in commit abc123","author":"agent"}'

curl -s -X PATCH "http://localhost:4747/api/file/comments/<cid>?path=docs/spec" \
  -H 'Content-Type: application/json' \
  -d '{"resolved":true}'
```

Instead of re-walking the tree, an agent can poll the change feed — pass the previous response's `now` as the next `since`:

```bash
SINCE=$(curl -s http://localhost:4747/api/updates | jq -r .now)
# ... later ...
curl -s "http://localhost:4747/api/updates?since=$SINCE" \
  | jq '.events[] | select(.kind == "created") | {path, commentId, author}'
```

## Configuration

- `HTML_DIR` (or positional arg) — directory of files to serve (default `./html`). It must exist.
- `COMMENTS_DIR` (default `<html-dir>/.html-comments`) — where comment JSON is persisted. If this points at an **empty** store but `<html-dir>/.html-comments` has data — the container images set `COMMENTS_DIR=/comments`, so this is exactly what happens when you move a directory you previously served with bare `node server.js` into Docker — the old store is imported on startup so your comments come along. A non-empty `COMMENTS_DIR` is never touched.
- `BASE_PATH` (default none) — path prefix to mount the whole app under, e.g. `/reviews`.
- `PORT` (default `4747`)
- `HOST` (default `0.0.0.0`)
- `UPLOADS_ENABLED` (default off) — enable the file upload/delete API (and the Upload button in the UI). When off, the served directory is never written to.
- `UPLOAD_MAX_BYTES` (default `20971520`, 20 MB) — per-file upload size cap. The server holds each upload in memory until it is written, and every replaced version is kept as a full copy (see `VERSIONS_KEEP` and `VIDEO_VERSIONS_KEEP`), so raise it with that in mind if you upload videos. Files placed in the served directory directly have no size cap: videos stream from `/raw/` in byte ranges, and the viewer loads only a few seconds of a video until someone plays it.
- `VERSIONS_KEEP` (default `20`) — previous versions kept per file when an upload replaces it; `0` keeps none.
- `VIDEO_VERSIONS_KEEP` (default `3`) — the same for `.mp4` and `.webm` files, which are large, so they keep fewer.
- `NO_CACHE_PATHS` (default none) — comma-separated file paths relative to the served directory, e.g. `index.html,reports/latest.html`, that `/raw/` serves with `Cache-Control: no-store` (plus `Pragma: no-cache` and `Expires: 0`), for generated pages a browser must refetch on every load. Other files keep the default `Cache-Control: public, max-age=0`, which revalidates against the file's ETag.
- `DEFAULT_VISIBILITY` (default `private`) — what a signed-in user's first upload of a path defaults to: `private` (only the uploader until they share it) or `everyone`. Only meaningful alongside `TRUST_IDENTITY_HEADER`; anonymous uploads have no owner and are always visible to everyone.
- `PAGE_SCRIPTS` (default `off`; `on` to enable) — run pages' scripts on the app's origin. Off, a page with scripts runs them in a sandbox with no origin, as described under [Security notes](#security-notes). **On, any page's scripts act as whoever views it**: they can read every document that person can see, change its sharing, and comment as them, so private sharing and owner-only mode don't protect anyone from another uploader. Turn it on only where everyone who can upload or place files in the served directory is trusted. An unrecognized value stops startup with `{"fatal":"invalid_page_scripts"}`.
- `DEFAULT_MUTATIONS` (default `everyone`) — set to `owner` to start a signed-in user's first upload of a path in [owner-only mode](#sharing). Only meaningful alongside `TRUST_IDENTITY_HEADER`. An unrecognized value stops startup with `{"fatal":"invalid_default_mutations"}`.
- `TRUST_IDENTITY_HEADER` (default unset) — name of a request header carrying a verified identity, e.g. `X-Forwarded-Email` from an authenticating reverse proxy. When set, the header value stamps authorship on comments, replies, and uploads (overriding any client-supplied name — the UI shows the signed-in name and locks the field), appears in audit logs, `/api/root` reports it (with a derived home-folder suggestion, e.g. `eric.olson@corp.com` → `eric_olson`), and it is the identity that per-document [sharing](#sharing) is evaluated against. **Only set this when an auth proxy in front of the app strips inbound copies of the header** — otherwise any client can spoof it. Leave unset (the default) and authorship stays client-supplied exactly as before.
- `HOME_SLUG_SEPARATOR` (default `_`; `-` for hyphens) — how the home-folder suggestion joins words. The email local part is lowercased, runs of other characters are collapsed to the separator, and separators are trimmed from both ends. With `_`, hyphens are kept as typed (`mary-jane.o@corp.com` → `mary-jane_o`); with `-`, every run outside `a-z0-9` becomes one hyphen (`mary-jane-o`). Any other value stops startup with `{"fatal":"invalid_home_slug_separator"}`.

### Hardening flags (opt-in)

For deployments that serve sensitive documents behind an authenticating proxy. Each flag defaults to today's behavior. Values are parsed strictly: an unrecognized value stops startup with `{"fatal":"<code>"}` rather than leaving the flag silently off.

- `TRUST_DISPLAY_NAME_HEADER` (default unset) — name of a request header carrying the signed-in person's display name, e.g. `X-Forwarded-Name`. Read only on a request with an identity from `TRUST_IDENTITY_HEADER`. New comments, replies, uploads, versions and change-feed events store it as `authorName` beside `author`, `/api/root` returns it as `identity.name`, and the viewer shows it with the email on hover. It is display text only: ownership, sharing, author-only checks, home folders and the agent queue still use the email. Control and bidirectional-override characters are dropped, it is cut to 80 characters, and a repeated header, or one longer than 320 bytes, is ignored. UTF-8 values are decoded. **Set it only when your proxy strips inbound copies**, like the identity header.
- `TRUST_AGENT_HEADER` (default unset) — name of a request header your proxy sets on requests that used a bearer token instead of a browser session, e.g. `X-Akasa-Via: token`. Read only on a request with an identity; its value is stored as `via` and shown as "via token", so automated writes are marked even when the client sends no agent label. The proxy must strip inbound copies.
- `REQUIRE_IDENTITY` (default `0`; `1` to enable) — identity fails closed. Requires `TRUST_IDENTITY_HEADER` (startup fails with `identity_header_unset` otherwise). Every request except `GET`/`HEAD` of exactly the root `/health` must carry one header line with one email-shaped value of at most 254 characters; anything else (missing, empty, repeated, a comma list, not an email, too long) gets `401 {"error":"identity_required"}` before the body is parsed or any route runs. The value is used unchanged (never trimmed or truncated) for authorship, sharing and events, and a client-supplied `author` is never used.
- `COMMENT_TEXT_EDITS` (default `on`; `off` to disable) — a `PATCH /api/file/comments/:cid` body must be exactly one of `{"resolved": true|false}` (resolve or reopen), `{"anchor": {...}}` (reattach; the old anchor is kept in `previousAnchors` and a `reattached` event is recorded) or `{"deleted": false}` (restore). A body carrying `text` gets `403 {"error":"text_edits_disabled"}`; any other shape (an unknown key, two keys, `deleted: true`, an empty body) gets `400 {"error":"patch_shape"}`. Both are rejected before anything is read or written.
- `LOG_MODE` (default unset; `counts` to enable) — nothing request-derived (body, path, query, identity, error message or stack) is written to stdout or stderr. A final error handler answers every error with a fixed code: `body_parse` (400), `body_too_large` (413), `bad_request` (400, e.g. an undecodable URL), `send_file` (404 or 500) or `internal` (500). Codes, plus `event_write` for a failed event-log append, are summed into one `{"errors":{"<code>":n}}` line on stderr per minute, only when something failed. Audit lines keep only the action (`{"audit":"upload"}`), startup prints `{"info":"listening"}`, and an uncaught exception or unhandled rejection prints `{"fatal":"uncaught_exception"}` / `{"fatal":"unhandled_rejection"}` and exits so the supervisor restarts the process.

## Deployment

Deployment artifacts live in the repo root and `deploy/`:

- **`Dockerfile`** — runs as the non-root `node` user. Mount your files at `/content` (read-only is fine) and a writable volume at `/comments` for comment persistence. Ships a healthcheck against `/health`, which is always served at the server root — healthchecks and probes keep working when `BASE_PATH` is set.
- **`docker-compose.yml`** — one-liner local/server deployment: `HTML_DIR=/path/to/files docker compose up -d`. Comments persist in a named volume. `BASE_PATH` is passed through, and `HTML_DIR` defaults to the sample `html/` directory in this repo so a bare `docker compose up` works.
- **`deploy/helm/html-comments`** — Helm chart with Service, optional Ingress, and a PVC for comments. The served directory can come from an existing PVC (`content.existingClaim`), a `content.hostPath`, or default to an emptyDir you copy files into. Keep `replicaCount: 1` — comments are JSON files on disk, not multi-writer safe. Liveness/readiness probes hit `/health` and are `BASE_PATH`-agnostic.
- **`deploy.sh`** — wrapper for the common flows. `push` publishes the git-SHA tag (primary) and a `:latest` alias. `run` honors `UPLOADS_ENABLED=1` (mounts the content dir writable and passes the upload/identity env through).
- **`Makefile`** — the same flows as one-word targets: `make docker-run`, `make docker-run-writable`, `make compose-up-writable`, `make test`, … (`make help` lists them).

```bash
# Build + run locally in Docker
./deploy.sh run /path/to/your/html

# Build + push to a registry
REGISTRY=ghcr.io/you ./deploy.sh push

# Install/upgrade on Kubernetes (uses the pushed image)
REGISTRY=ghcr.io/you NAMESPACE=reviews ./deploy.sh helm

# Chart values you'll most likely set
helm upgrade --install html-comments deploy/helm/html-comments \
  --set image.repository=ghcr.io/you/html-comments \
  --set image.tag=abc1234 \
  --set content.existingClaim=my-artifacts-pvc \
  --set ingress.enabled=true \
  --set ingress.hosts[0].host=reviews.example.com
```

Chart extension points for common setups:

- **`serviceAccount.create` / `serviceAccount.name` / `serviceAccount.annotations`** — run the pod under a dedicated ServiceAccount; annotations are how cloud IAM binds to pods (EKS IRSA, GKE Workload Identity).
- **`extraContainers`** — sidecars, e.g. an authenticating reverse proxy in front of the app or a process syncing files into `/content`. Rendered through `tpl`, so entries may use template expressions.
- **`extraVolumes` / `extraVolumeMounts`** — additional volumes and mounts for the app container (also `tpl`-rendered).
- **`service.targetPort`** (default `http`) — point the Service at a sidecar's port instead of the app, e.g. when an auth proxy terminates TLS. **`service.annotations`** — e.g. cloud load-balancer healthcheck config.
- **`comments.persistence.keepOnUninstall`** (default `true`) — annotates the comments PVC with `helm.sh/resource-policy: keep`, so `helm uninstall` leaves your comment data behind. Set to `false` if you want the PVC deleted with the release.

Remember there is no built-in authentication (see below) — keep deployments on a private network or behind an authenticating proxy.

### Release images

Each `vX.Y.Z` tag publishes `ghcr.io/olson-eric/html-comments:X.Y.Z` (linux/amd64 and linux/arm64) from [`.github/workflows/release.yml`](.github/workflows/release.yml). There is no `:latest` tag. The chart's default `image.repository` points at this image and its tag defaults to the chart's `appVersion`. To mirror it into an internal registry (Nexus, Artifactory, Harbor, ECR, …), copy it by digest, for example with `crane copy` or `skopeo copy --all`, so the signature and attestations still match. Then set `image.repository` to the mirror.

The same release publishes the Helm chart as a signed OCI artifact, `oci://ghcr.io/olson-eric/charts/html-comments`, with the chart version equal to the app version. Its `image.digest` is set to that release's image, so the chart deploys exactly the signed image:

```bash
helm install html-comments oci://ghcr.io/olson-eric/charts/html-comments --version X.Y.Z \
  --namespace reviews --create-namespace \
  --set content.existingClaim=my-artifacts-pvc
```

To install from an internal mirror, copy the chart with `helm pull` and `helm push` (or `crane copy` to keep its digest and signature), and override `image.repository`. Keep `image.digest`: a mirror copied by digest has the same digest. Set `image.digest=""` only for an image you built yourself.

Each release on the [Releases page](https://github.com/olson-eric/html-comments/releases) also carries files for reviewers and air-gapped installs:

- `html-comments-X.Y.Z-src.tar.gz`: the tagged source. It has no npm dependencies, so it runs with `node` alone.
- `html-comments-X.Y.Z.cdx.json` and `html-comments-X.Y.Z.spdx.json`: CycloneDX and SPDX SBOMs. The only third-party component is the vendored PDF.js. The CycloneDX one is the same SBOM attested on the image.
- `THIRD_PARTY_NOTICES.md`: the license texts of the bundled third-party code (PDF.js and its wasm decoders). The image carries the same file at `/app/THIRD_PARTY_NOTICES.md`. To regenerate it from a checkout, run `node scripts/third-party-notices.js`.
- `SHA256SUMS`, covering those files, and `SHA256SUMS.sigstore.json`, its cosign signature bundle.
- `html-comments-X.Y.Z.intoto.jsonl`: the GitHub build provenance for those files as a Sigstore bundle, for checking without access to GitHub's attestation API (`gh attestation verify <file> --repo olson-eric/html-comments --bundle html-comments-X.Y.Z.intoto.jsonl`).

#### Verifying a release

For the image, use the digest from the release notes or `crane digest ghcr.io/olson-eric/html-comments:X.Y.Z`, and pin deployments to it (`image@sha256:…`).

```bash
IMAGE=ghcr.io/olson-eric/html-comments@sha256:<digest>

# cosign signature: built by this repo's release workflow from a version tag
cosign verify "$IMAGE" \
  --certificate-identity-regexp '^https://github.com/olson-eric/html-comments/\.github/workflows/release\.yml@refs/tags/v' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com

# SLSA build provenance and the CycloneDX SBOM attestation
gh attestation verify "oci://$IMAGE" --repo olson-eric/html-comments
gh attestation verify "oci://$IMAGE" --repo olson-eric/html-comments \
  --predicate-type https://cyclonedx.org/bom

# BuildKit's SPDX SBOM and provenance, stored with the image
docker buildx imagetools inspect "$IMAGE" --format '{{ json .SBOM }}'

# The Helm chart: same signer, plus GitHub build provenance
CHART=ghcr.io/olson-eric/charts/html-comments@sha256:<chart digest from the release notes>
cosign verify "$CHART" \
  --certificate-identity-regexp '^https://github.com/olson-eric/html-comments/\.github/workflows/release\.yml@refs/tags/v' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
gh attestation verify "oci://$CHART" --repo olson-eric/html-comments
```

For the npm package, `npm audit signatures` in a project that depends on it checks the registry signature of every installed package and the provenance attestation of each package that has one, including this one. The package page on npmjs.com links each version to the workflow run that built it.

For the release files, download them into one directory along with `SHA256SUMS` and `SHA256SUMS.sigstore.json`. The bundle carries its certificate and transparency-log proof, so the only other input `cosign verify-blob` needs is Sigstore's trusted root. Online, cosign fetches it. On an air-gapped machine, bring it across with the files: after any online cosign verification it is cached at `~/.sigstore/root/tuf-repo-cdn.sigstore.dev/targets/trusted_root.json`. Then add `--trusted-root trusted_root.json` to the command below.

```bash
# SHA256SUMS was signed by this repo's release workflow from a version tag
cosign verify-blob SHA256SUMS --bundle SHA256SUMS.sigstore.json \
  --certificate-identity-regexp '^https://github.com/olson-eric/html-comments/\.github/workflows/release\.yml@refs/tags/v' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com

# Every file matches it
sha256sum -c SHA256SUMS

# Optional, needs network access: GitHub build provenance for each file
gh attestation verify html-comments-X.Y.Z-src.tar.gz --repo olson-eric/html-comments
```

### Air-gapped install

Each release attaches everything an isolated network needs, all covered by the signed `SHA256SUMS`:

- `html-comments-X.Y.Z-image.oci.tar` (about 130 MB): the image for linux/amd64 and linux/arm64 together with its cosign signature and attestations, as an OCI layout written by `cosign save`.
- `html-comments-X.Y.Z-offline.tar.gz`: the tagged source, for running without containers. There are no npm dependencies, so nothing needs installing.
- `html-comments-X.Y.Z.tgz`: the Helm chart, on releases that publish it.

On a connected machine, download those files, `SHA256SUMS`, `SHA256SUMS.sigstore.json`, and Sigstore's trusted root (`~/.sigstore/root/tuf-repo-cdn.sigstore.dev/targets/trusted_root.json`, present after any online cosign verification), and carry them across. On the isolated side:

```bash
# 1. Verify the files (no network needed)
cosign verify-blob SHA256SUMS --bundle SHA256SUMS.sigstore.json --trusted-root trusted_root.json \
  --certificate-identity-regexp '^https://github.com/olson-eric/html-comments/\.github/workflows/release\.yml@refs/tags/v' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
sha256sum -c SHA256SUMS

# 2a. Into an internal registry, with the signature, then verify it there offline
mkdir image && tar -xf html-comments-X.Y.Z-image.oci.tar -C image
cosign load --dir image registry.internal/html-comments
cosign verify --offline --trusted-root trusted_root.json registry.internal/html-comments@sha256:<digest> \
  --certificate-identity-regexp '^https://github.com/olson-eric/html-comments/\.github/workflows/release\.yml@refs/tags/v' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com

# 2b. Or onto a single Docker host: docker load prints the image ID; tag it
docker load -i html-comments-X.Y.Z-image.oci.tar
docker tag sha256:<digest> html-comments:X.Y.Z

# 3. Kubernetes, from the internal registry
helm install html-comments ./html-comments-X.Y.Z.tgz --set image.repository=registry.internal/html-comments

# Or without containers (Node.js 22 or newer)
tar -xzf html-comments-X.Y.Z-offline.tar.gz
node html-comments-X.Y.Z/cli.js serve /path/to/your/files
```

The image digest (`sha256:<digest>`) is in the release notes and stays the same after `cosign load`, so deployments can pin it. The app makes no outbound network calls at runtime, so nothing else needs to cross the gap.

### Writable deployments and agent access

To enable HTTP publishing (uploads, rename, archive) on a hosted deployment:

- **Local trial**: `make docker-run-writable` builds the image and runs it with uploads enabled and the content mount writable (`HTML_DIR=/path/to/files` to point it at your own directory); `make run-writable` does the same without Docker. `make help` lists all targets.
- **docker-compose**: `UPLOADS_ENABLED=1 CONTENT_MODE=rw docker compose up -d` (the content mount must be writable) — or `make compose-up-writable`.
- **Helm**: set `content.readOnly: false` and `env.UPLOADS_ENABLED: "1"`; add `env.TRUST_IDENTITY_HEADER: "X-Forwarded-Email"` (or whatever your auth proxy sets) so uploads and comments are attributed to the signed-in user.

Be deliberate about the access model — the app itself has no auth; the deployment provides it, and how much it provides determines how much of the sharing feature you get.

**Recommended: an auth sidecar in front of everything.** Run an authenticating proxy (via `extraContainers`, or your gateway of choice) as the *only* route to the app, and have it authenticate both kinds of traffic:

- **Humans** sign in through it (SSO, OIDC, whatever your org uses); the proxy sets the identity header on their requests.
- **Agents** (Claude Code, or anything driving the JSON API) pass a token the proxy understands — a bearer token, API key, or service credential mapped to the user it acts for — and the proxy sets the *same identity header* with that user's identity.

The proxy **must strip inbound copies** of the identity header before setting its own, or any client can spoof identities. With this shape, sharing is fully enforced for every request: your agent sees exactly the documents you can see, and the CEO's private docs are private against humans and agents alike. Teams bringing their own auth just need their sidecar to do one thing: turn "who is this request from" into one trusted header.

#### Agent attribution

An agent that authenticates with its person's token writes as that person, so it can reply to their queued reviews, see their private documents and change their own comments in owner-only mode. To show which writes came from an agent, it adds a label beside the person instead of a separate service identity:

- The `X-Agent-Name` header, or an `agent` field in a comment or reply body (`HTML_COMMENTS_AGENT` in the CLI), names the agent, e.g. `pi`. Only letters, digits, spaces and `._+-` are kept, up to 40 characters; a value longer than 1,000 characters is ignored.
- `TRUST_AGENT_HEADER` lets the proxy mark token requests itself, as `via`.

Both are recorded only on requests with a verified identity and never replace `author`, so a label can't make a write look like someone else's or pass an ownership, sharing, author-only or queue check. The viewer shows them as a badge after the name, e.g. **Alice Liddell** `agent: pi` or `via token`, always as text. The agent label is the client's own claim about which tool it is; treat it as a hint, and `via` as the proxy's word.

**Fallback: a trusted internal route.** If your agents can't carry a token, the older pattern still works: let them reach the pod directly (cluster-internal Service DNS, VPN/Tailscale, `kubectl port-forward`), bypassing the proxy. Requests on that route carry no identity, so they're attributed to the author the agent supplies — and under sharing they're treated as anonymous: they can read and write only "everyone" documents and can never see or modify restricted ones. The consequence to be clear-eyed about: **anyone who can reach the pod directly can read and write every *unrestricted* document under any name.** Only run writable deployments where that network boundary holds (private cluster networks, VPNs).

## Security notes

Evaluating html-comments for a locked-down environment? Start with the one-page [security review guide](docs/SECURITY-REVIEW.md).

A page's scripts never run as the reader. Every response that carries document content (`/raw/`, `/render/`, `/api/file/html`, and old versions) has `Content-Security-Policy: sandbox allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-modals`, so scripts and forms are off, even when someone opens a raw link directly instead of in the viewer. Pages stay on the app's origin, so their relative images and CSS load with the reader's sign-in. PDFs are exempt, since browsers refuse to show them in a sandbox.

The viewer shows an HTML page that contains a `<script>` as `/raw/<page>?hc-frame=<key>` instead, with `Content-Security-Policy: sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-modals`. Its scripts run, but in an origin of their own: they can't read the reader's cookies, call the API as the reader, or reach the viewer or other pages. The server inlines a small page agent that draws highlights and reports selections to the viewer over `postMessage`. The page's own scripts can imitate it, so the viewer takes only text positions and selections from the page and follows only `http(s)` links; posting a comment still takes the reader's click. Browsers that apply `SameSite=Lax` by default, such as Chrome, send no sign-in cookie from such a page, which is why it needs to be self-contained behind a cookie proxy.

`PAGE_SCRIPTS=on` drops both sandboxes, and then a page's scripts act as whoever views it (see `PAGE_SCRIPTS` under [Configuration](#configuration)).

API requests, and any request that changes something, are refused with `403 {"error":"cross_site_request"}` when the browser marks them as coming from another site (`Sec-Fetch-Site: cross-site` or `same-site`) or from a sandboxed page (`Origin: null`). The app's own pages, the CLI and agents are unaffected.

Markdown is rendered with HTML escaped and link/image URLs restricted to http(s)/mailto/relative. There is no authentication — put it behind your dev-server's auth (basic auth, Tailscale, etc.) if you want to share with coworkers over the public internet.

`/raw/` refuses service-worker script requests, so a served page's script can't install a worker that outlives the page.

Display names (`TRUST_DISPLAY_NAME_HEADER`), agent labels (`X-Agent-Name`, `agent`) and the proxy's token marker (`TRUST_AGENT_HEADER`) are stored as untrusted text: bounded in length, stripped of control and bidirectional-override characters with single-pass character-class replacements, recorded only beside a verified identity, and rendered in the viewer with `textContent`, never as HTML. No check ever compares them.

Per-document sharing is an access-control layer *on top of* the deployment's auth, not a replacement for it: it's only as trustworthy as the identity header your proxy sets, and it does nothing on deployments where requests can reach the app without one.

Paths are validated to stay within the configured root. The file API serves `.html`/`.htm`, markdown, JSON/JSONL, PDF, image, and video files; sibling assets (images, CSS, etc.) referenced by relative URLs are served from `/raw/<path>` under the same root, with the same traversal protection. The comment store (comment JSON, `permissions.json`, the event log) is never reachable over HTTP — every path resolver refuses anything inside `COMMENTS_DIR` by location, wherever it's configured to live, so sharing state can only be read or changed through the permissions API and its identity/ownership checks. Direct access to the store requires filesystem access to the pod or its comments volume, which the deployment should treat as operator-only.
