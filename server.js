#!/usr/bin/env node
const web = require('./lib/http.js');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { renderMarkdown } = require('./public/markdown.js');
const { resolveAnchor, nearestPosition } = require('./public/anchor-resolver.js');

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  console.log(`html-comments — render HTML, markdown, JSON, PDFs, images, and videos with inline comments

Usage:
  html-comments [<html-dir>]

Options:
  <html-dir>            Directory of .html/.md/.json/.jsonl/.pdf/image/video files to serve (default: ./html)

Environment:
  HTML_DIR              Same as positional arg
  COMMENTS_DIR          Where to persist comments (default: <html-dir>/.html-comments)
  BASE_PATH             Path prefix to mount the app under, e.g. /reviews (default: none)
  UPLOADS_ENABLED       Set to 1 to enable the upload/delete API (default: off, read-only)
  UPLOAD_MAX_BYTES      Max upload size in bytes (default: 20971520 = 20MB)
  VERSIONS_KEEP         Previous versions kept per file when an upload replaces it (default: 20)
  VIDEO_VERSIONS_KEEP   Previous versions kept per video file, which are large (default: 3)
  NO_CACHE_PATHS        Comma-separated file paths, relative to <html-dir>, that /raw/
                        serves with no-store headers, e.g. index.html (default: none)
  TRUST_IDENTITY_HEADER Header carrying a verified identity from your auth proxy,
                        e.g. X-Forwarded-Email (default: unset, never trusted)
  TRUST_DISPLAY_NAME_HEADER  Header carrying the signed-in person's display name,
                        shown beside their identity, e.g. X-Forwarded-Name
                        (default: unset, never trusted)
  TRUST_AGENT_HEADER    Header your proxy sets on requests that used a bearer
                        token, e.g. X-Akasa-Via: token, shown as "via token"
                        (default: unset, never trusted)
  HOME_SLUG_SEPARATOR   _ or -: joins the words of a signed-in user's suggested
                        home folder, eric.olson@corp.com → eric_olson or eric-olson (default: _)
  REQUIRE_IDENTITY      Set to 1 to reject (401) every request without one valid
                        email in TRUST_IDENTITY_HEADER, except GET /health (default: 0)
  COMMENT_TEXT_EDITS    Set to off to reject comment PATCH bodies that are not exactly
                        one of resolve/reopen, restore, or reattach (default: on)
  PAGE_SCRIPTS          Set to on to run pages' scripts on the app's origin, as whoever
                        views them; only where every uploader is trusted (default: off,
                        scripts run in a sandbox with no origin)
  LOG_MODE              Set to counts to log only fixed codes and counts, never a
                        body, path, query, identity or stack (default: unset)
  PORT                  Listen port (default: 4747)
  HOST                  Listen host (default: 0.0.0.0)
`);
  process.exit(0);
}

const app = web.createApp();
const PORT = process.env.PORT || 4747;
const HOST = process.env.HOST || '0.0.0.0';
const ROOT = onDiskAbs(path.resolve(argv[0] || process.env.HTML_DIR || './html'));
const COMMENTS_DIR = onDiskAbs(path.resolve(process.env.COMMENTS_DIR || path.join(ROOT, '.html-comments')));

// On a case-insensitive disk (APFS on macOS, NTFS on Windows), docs/SECRET.html
// opens docs/secret.html, but permissions, comment stores, and COMMENTS_DIR
// are matched as exact strings. So every requested path is respelled as its
// existing segments are stored on disk before any of those lookups. A
// segment that names an entry without being its stored name (letter case,
// Unicode normalization, a Windows short name) is matched by inode. The
// first missing segment ends the walk: nothing below it exists yet.
// Returns null when an existing segment matches no entry, which fails closed.
function onDiskSegments(dir, parts) {
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    let name = parts[i];
    if (name && name !== '.' && name !== '..') {
      let entries;
      let alias;
      try {
        entries = fs.readdirSync(dir);
        if (!entries.includes(name)) alias = fs.lstatSync(path.join(dir, name), { bigint: true });
      } catch {
        return out.concat(parts.slice(i));
      }
      if (alias) {
        name = entries.find((e) => {
          try {
            const st = fs.lstatSync(path.join(dir, e), { bigint: true });
            return st.ino === alias.ino && st.dev === alias.dev;
          } catch {
            return false;
          }
        });
        if (name === undefined) return null;
      }
    }
    out.push(name);
    dir = path.join(dir, name);
  }
  return out;
}

// rel is a normalized relative path with forward slashes, inside ROOT.
function onDiskRel(rel) {
  const parts = onDiskSegments(ROOT, rel.split('/'));
  return parts && parts.join('/');
}

function onDiskAbs(abs) {
  const { root } = path.parse(abs);
  const parts = onDiskSegments(root, abs.slice(root.length).split(path.sep));
  return parts ? path.join(root, ...parts) : abs;
}

// The comment store (comments, permissions.json, events) is app-internal
// state and must never be readable or writable over HTTP. The default
// location is dot-prefixed and already excluded by the hidden-segment rules,
// but a custom COMMENTS_DIR inside the served root wouldn't be — so every
// path resolver also refuses anything that lands inside it by location.
const inCommentsDir = (abs) => abs === COMMENTS_DIR || abs.startsWith(COMMENTS_DIR + path.sep);

// File mutations (upload/delete) are strictly opt-in. When unset, every
// mutating route 403s and the served directory is never written to — the
// default deployment keeps today's read-only guarantee exactly.
const UPLOADS_ENABLED = /^(1|true|yes)$/i.test(String(process.env.UPLOADS_ENABLED || ''));
const UPLOAD_MAX_BYTES = (() => {
  const n = parseInt(process.env.UPLOAD_MAX_BYTES, 10);
  return Number.isFinite(n) && n > 0 ? n : 20 * 1024 * 1024;
})();
const VERSIONS_KEEP = (() => {
  const n = parseInt(process.env.VERSIONS_KEEP, 10);
  return Number.isFinite(n) && n >= 0 ? n : 20;
})();
const VIDEO_VERSIONS_KEEP = (() => {
  const n = parseInt(process.env.VIDEO_VERSIONS_KEEP, 10);
  return Number.isFinite(n) && n >= 0 ? n : 3;
})();

// Files /raw/ serves with no-store, for generated pages a browser must never
// keep, normalized the same way resolveAsset normalizes the requested path.
const NO_CACHE_PATHS = new Set(
  String(process.env.NO_CACHE_PATHS || '')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => path.posix.normalize(p.replace(/\\/g, '/')))
);

// Name of a request header carrying a verified identity (e.g.
// X-Forwarded-Email set by an authenticating reverse proxy). Only trust it
// when explicitly configured: without a proxy stripping inbound copies, any
// client could spoof it. When set, the header value overrides client-supplied
// author names on comments, replies, and uploads.
const TRUST_IDENTITY_HEADER = String(process.env.TRUST_IDENTITY_HEADER || '').trim().toLowerCase();
// Optional companions, read only on a request that has a verified identity
// and only when configured, under the same rule: the proxy must strip inbound
// copies. TRUST_DISPLAY_NAME_HEADER carries a readable name shown beside the
// identity (authorName); TRUST_AGENT_HEADER marks requests the proxy saw use
// a token rather than a browser session (via). Neither is ever an identity.
const TRUST_DISPLAY_NAME_HEADER = String(process.env.TRUST_DISPLAY_NAME_HEADER || '').trim().toLowerCase();
const TRUST_AGENT_HEADER = String(process.env.TRUST_AGENT_HEADER || '').trim().toLowerCase();

// ----- Opt-in hardening flags -----
// Each defaults to today's behavior. Values are parsed strictly: an
// unrecognized value stops startup rather than silently leaving a flag off.

// A fixed-code line, written synchronously so it survives an immediate exit.
// A failed log write must not fail the request that caused it.
function writeLine(fd, value) {
  try {
    fs.writeSync(fd, JSON.stringify(value) + '\n');
  } catch {}
}

function startupFail(code) {
  writeLine(2, { fatal: code });
  process.exit(1);
}

function envChoice(name, choices, failCode) {
  const raw = String(process.env[name] || '').trim().toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(choices, raw)) startupFail(failCode);
  return choices[raw];
}

// LOG_MODE=counts: nothing request-derived (body, path, query, identity,
// error message or stack) is ever written to stdout or stderr. Errors become
// fixed codes, answered as {"error":"<code>"} and summed into one
// {"errors":{...}} line a minute.
const LOG_COUNTS = envChoice('LOG_MODE', { '': false, counts: true }, 'invalid_log_mode');

// REQUIRE_IDENTITY=1: identity fails closed. Every request except GET/HEAD of
// the root /health needs exactly one email-shaped value in
// TRUST_IDENTITY_HEADER, and that value, unchanged, is the only author.
const REQUIRE_IDENTITY = envChoice('REQUIRE_IDENTITY', { '': false, 0: false, 1: true }, 'invalid_require_identity');
if (REQUIRE_IDENTITY && !TRUST_IDENTITY_HEADER) startupFail('identity_header_unset');

// COMMENT_TEXT_EDITS=off: a comment PATCH must be exactly one of resolve or
// reopen, restore, or reattach; nothing can change a comment's text.
const COMMENT_TEXT_EDITS = envChoice('COMMENT_TEXT_EDITS', { '': true, on: true, off: false }, 'invalid_comment_text_edits');

// PAGE_SCRIPTS=on: served pages run their scripts on the app's origin, as
// whoever views them. Off (the default), every response that carries document
// content is sandboxed without allow-scripts or allow-forms, so an uploaded
// page can't act as its viewer, even when opened directly rather than in the
// viewer. allow-same-origin stays so the viewer can still reach into the page
// and the page's own images and CSS still load with the viewer's sign-in.
// The viewer runs a page's scripts only in the frame below, with no origin.
const PAGE_SCRIPTS = envChoice('PAGE_SCRIPTS', { '': false, off: false, on: true }, 'invalid_page_scripts');
// allow-modals lets the viewer's Export to PDF call print() on the page.
const PAGE_CSP = 'sandbox allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-modals';

// Chrome refuses to show a PDF in a sandboxed document, and its PDF viewer
// doesn't run a document's scripts on the app's origin anyway.
function sandboxPage(res, rel) {
  if (!PAGE_SCRIPTS && fileKind(rel) !== 'pdf') res.set('Content-Security-Policy', PAGE_CSP);
}

// The viewer frames a page with scripts as /raw/<page>?hc-frame=<key>, where
// its scripts run in a sandbox with no origin: they can't reach the API with
// the reader's sign-in, the viewer, or other pages. The page agent is inlined,
// since a page with no origin can't load it with the reader's cookies.
const FRAME_CSP = 'sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-modals';
const FRAME_AGENT = (() => {
  const code = ['doc-anchors.js', 'page-agent.js'].map((name) => fs.readFileSync(path.join(__dirname, 'public', name), 'utf8')).join('\n');
  if (/<\/script/i.test(code)) throw new Error('page agent must not contain </script');
  return `<script>${code}\nPageAgent.connect();</script>`;
})();

function framedPage(html) {
  // After the doctype, which may follow comments, so the page keeps its
  // rendering mode.
  const m = /<!doctype[^>]{0,200}>/i.exec(html.slice(0, 4096));
  const at = m ? m.index + m[0].length : 0;
  return html.slice(0, at) + FRAME_AGENT + html.slice(at);
}

const errorCounts = new Map();
function countError(code) {
  errorCounts.set(code, (errorCounts.get(code) || 0) + 1);
}
function flushErrorCounts() {
  if (!errorCounts.size) return;
  const errors = Object.fromEntries(errorCounts);
  errorCounts.clear();
  writeLine(2, { errors });
}

if (LOG_COUNTS) {
  setInterval(flushErrorCounts, 60 * 1000).unref();
  // Print only a code and exit, so the supervisor restarts a clean process.
  const fatal = (code) => () => {
    flushErrorCounts();
    writeLine(2, { fatal: code });
    process.exit(1);
  };
  process.on('uncaughtException', fatal('uncaught_exception'));
  process.on('unhandledRejection', fatal('unhandled_rejection'));
}

const IDENTITY_MAX = 254;
const EMAIL_SHAPE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+$/;

// The raw header, validated but never trimmed or truncated: exactly one header
// line, one value (no comma), email-shaped, at most 254 characters.
function verifiedIdentity(req) {
  const values = req.headersDistinct[TRUST_IDENTITY_HEADER];
  if (values?.length !== 1 || values[0].length > IDENTITY_MAX || !EMAIL_SHAPE.test(values[0])) return null;
  return values[0];
}

// What a signed-in user's new uploads default to: 'private' (only the
// uploader until they share) or 'everyone'. Only meaningful alongside
// TRUST_IDENTITY_HEADER — anonymous uploads have no owner to be private to,
// so they are always visible to everyone. Unknown values fall back to
// 'private', the safe direction.
const DEFAULT_VISIBILITY =
  String(process.env.DEFAULT_VISIBILITY || '').trim().toLowerCase() === 'everyone' ? 'everyone' : 'private';

// DEFAULT_MUTATIONS=owner: a signed-in user's first upload of a path starts in
// owner-only mode (see canMutateRel and requireCommentAuthor). Like
// DEFAULT_VISIBILITY, only meaningful alongside TRUST_IDENTITY_HEADER.
const DEFAULT_MUTATIONS = envChoice(
  'DEFAULT_MUTATIONS',
  { '': 'everyone', everyone: 'everyone', owner: 'owner' },
  'invalid_default_mutations'
);

function identityFor(req) {
  if (REQUIRE_IDENTITY) return req.verifiedIdentity || null;
  if (!TRUST_IDENTITY_HEADER) return null;
  const v = req.headers[TRUST_IDENTITY_HEADER];
  const s = (Array.isArray(v) ? v[0] : v || '').toString().trim().slice(0, 80);
  return s || null;
}

// HOME_SLUG_SEPARATOR: what joins the words of a suggested home folder name.
// "_" (the default) keeps hyphens and collapses runs of anything else outside
// [a-z0-9] to "_"; "-" collapses every run outside [a-z0-9], hyphens
// included, to "-".
const HOME_SLUG_SEPARATOR = envChoice('HOME_SLUG_SEPARATOR', { '': '_', _: '_', '-': '-' }, 'invalid_home_slug_separator');
const HOME_SLUG_RUNS = HOME_SLUG_SEPARATOR === '-' ? /[^a-z0-9]+/g : /[^a-z0-9-]+/g;
const HOME_SLUG_EDGES = HOME_SLUG_SEPARATOR === '-' ? /^-+|-+$/g : /^_+|_+$/g;

// A user's suggested home folder, derived from their identity: the email
// local part (or the whole value if it isn't email-shaped), lowercased, with
// runs collapsed to HOME_SLUG_SEPARATOR and separators trimmed from the ends.
// eric.olson@corp.com → eric_olson (or eric-olson). Nothing is created until
// they upload into it.
function homeSlugFor(identity) {
  if (!identity) return null;
  const local = identity.includes('@') ? identity.slice(0, identity.indexOf('@')) : identity;
  const slug = local.toLowerCase().replace(HOME_SLUG_RUNS, HOME_SLUG_SEPARATOR).replace(HOME_SLUG_EDGES, '');
  return slug || null;
}

function authorFrom(req, bodyAuthor) {
  // The identity middleware has already refused any request without one.
  if (REQUIRE_IDENTITY) return identityFor(req);
  const who = identityFor(req) || bodyAuthor;
  return (who || 'Anonymous').toString().slice(0, 80);
}

// ----- Attribution beside the identity -----
// A display name, an agent label, and a proxy's token marker are untrusted
// text shown next to the author, never compared, matched or used for access:
// ownership, sharing, author-only checks and the agent queue use the identity
// alone. Each is read only on a request with an identity, so nobody can tag
// someone else's writes, and the viewer renders them as text.
const DISPLAY_NAME_MAX = 80;
const AGENT_LABEL_MAX = 40;
// C0/C1 controls and the bidi overrides/isolates that can reorder what a
// reader sees. One character class each, so every pass is linear.
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g;
const LABEL_UNSAFE = /[^A-Za-z0-9 ._+-]+/g;

function oneHeader(req, name) {
  const values = req.headersDistinct[name];
  return values?.length === 1 ? values[0] : null;
}

// Node reads header bytes as Latin-1; a proxy sending UTF-8 ("José") gets
// its bytes decoded as UTF-8 when they are valid UTF-8.
function headerText(raw) {
  if (raw.length > DISPLAY_NAME_MAX * 4) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(raw, 'latin1'));
  } catch {
    return raw;
  }
}

function cleanDisplayName(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.replace(UNSAFE_TEXT, ' ').replace(/\s+/g, ' ').trim().slice(0, DISPLAY_NAME_MAX).trim();
  return s || null;
}

// A short label such as "pi", "claude-code" or "codex 1.2".
function cleanAgentLabel(raw) {
  if (typeof raw !== 'string' || raw.length > 1000) return null;
  const s = raw.replace(LABEL_UNSAFE, ' ').replace(/\s+/g, ' ').trim().slice(0, AGENT_LABEL_MAX).trim();
  return s || null;
}

// { authorName, agent, via }, each only when present, to store beside author.
// bodyAgent is the agent field of a comment or reply body; X-Agent-Name is
// the header form. via comes only from TRUST_AGENT_HEADER.
function attributionFor(req, bodyAgent) {
  if (!identityFor(req)) return {};
  const out = {};
  if (TRUST_DISPLAY_NAME_HEADER) {
    const raw = oneHeader(req, TRUST_DISPLAY_NAME_HEADER);
    const name = raw === null ? null : cleanDisplayName(headerText(raw));
    if (name) out.authorName = name;
  }
  const agent = cleanAgentLabel(bodyAgent) || cleanAgentLabel(oneHeader(req, 'x-agent-name'));
  if (agent) out.agent = agent;
  if (TRUST_AGENT_HEADER) {
    const via = cleanAgentLabel(oneHeader(req, TRUST_AGENT_HEADER));
    if (via) out.via = via;
  }
  return out;
}

// The signed-in person's display name, as /api/root reports it.
function nameOf(req) {
  const { authorName } = attributionFor(req);
  return authorName ? { name: authorName } : {};
}

// The author recorded on a write's change-feed event. A verified identity
// wins; without one, the client's self-reported name (a body author, else the
// percent-encoded X-Author header), so an anonymous deployment can still tell
// a person from an agent. Never used for ownership or permissions.
function eventAuthor(req, bodyAuthor) {
  const identity = identityFor(req);
  if (identity || REQUIRE_IDENTITY) return identity || undefined;
  let named = typeof bodyAuthor === 'string' ? bodyAuthor : '';
  if (!named.trim()) {
    named = String(req.get('X-Author') || '');
    try {
      named = decodeURIComponent(named);
    } catch {}
  }
  return named.trim().slice(0, 80) || undefined;
}

// An event's author with the attribution beside it.
function eventBy(req, bodyAgent) {
  return { author: eventAuthor(req), ...attributionFor(req, bodyAgent) };
}

// Normalized to "" (mounted at /) or "/prefix" with a leading slash and no
// trailing slash, so it can be prepended to absolute paths verbatim.
const BASE_PATH = (() => {
  let p = String(process.env.BASE_PATH || '').trim();
  if (!p || p === '/') return '';
  if (!p.startsWith('/')) p = '/' + p;
  return p.replace(/\/+$/, '');
})();

if (!fs.existsSync(ROOT) || !fs.statSync(ROOT).isDirectory()) {
  if (LOG_COUNTS) startupFail('html_dir_missing');
  console.error(`html-comments: HTML directory does not exist: ${ROOT}`);
  console.error(`Usage: html-comments [<html-dir>]   (or set HTML_DIR=...)`);
  process.exit(1);
}
fs.mkdirSync(COMMENTS_DIR, { recursive: true });

// Bare `node server.js <dir>` defaults the comment store to
// <dir>/.html-comments, while the container images set COMMENTS_DIR=/comments
// (a volume). Someone moving between the two would find their old comments
// silently gone. If the configured store is empty but the in-content default
// has data, import it once so comments follow the content.
const IN_CONTENT_COMMENTS_DIR = path.resolve(path.join(ROOT, '.html-comments'));
if (COMMENTS_DIR !== IN_CONTENT_COMMENTS_DIR) {
  const dataFiles = (dir) => {
    try {
      return fs.readdirSync(dir).filter((f) => f.endsWith('.json') || f.endsWith('.jsonl'));
    } catch {
      return [];
    }
  };
  if (dataFiles(COMMENTS_DIR).length === 0) {
    const found = dataFiles(IN_CONTENT_COMMENTS_DIR);
    for (const f of found) {
      fs.copyFileSync(path.join(IN_CONTENT_COMMENTS_DIR, f), path.join(COMMENTS_DIR, f));
    }
    if (found.length && LOG_COUNTS) {
      writeLine(1, { info: 'imported', files: found.length });
    } else if (found.length) {
      console.log(`Imported ${found.length} comment file(s) from ${IN_CONTENT_COMMENTS_DIR} into ${COMMENTS_DIR}`);
    }
  }
}

// Upload PUTs carry the file verbatim, whatever its Content-Type — keep the
// JSON body parser away from them so a .json-shaped HTML page or a
// text/html body isn't consumed before the raw parser sees it.
const jsonParser = web.json({ limit: 5 * 1024 * 1024 });
const isRawUpload = (req) => req.method === 'PUT' && /\/api\/upload\//.test(req.path);
// First of all middleware, ahead of the body parsers, static files and every
// route: only GET/HEAD of exactly the root /health (the probes) is exempt.
if (REQUIRE_IDENTITY) {
  app.use((req, res, next) => {
    if (req.path === '/health' && (req.method === 'GET' || req.method === 'HEAD')) return next();
    const identity = verifiedIdentity(req);
    if (!identity) return res.status(401).json({ error: 'identity_required' });
    req.verifiedIdentity = identity;
    next();
  });
}
// Changes, and any API call, come only from this app's own pages and from
// clients that aren't browsers (the CLI and agents send no Sec-Fetch-Site). A
// browser marks a request from another site, or from a sandboxed page with no
// origin, so a form or script elsewhere, including a page's own scripts, can't
// act as the person viewing it. Reads outside the API stay open so pages can
// load their images and CSS.
const API_PREFIX = `${BASE_PATH}/api/`;
app.use((req, res, next) => {
  if ((req.method === 'GET' || req.method === 'HEAD') && !req.path.startsWith(API_PREFIX)) return next();
  const site = req.get('Sec-Fetch-Site');
  if (site === 'cross-site' || site === 'same-site' || req.get('Origin') === 'null') {
    return res.status(403).json({ error: 'cross_site_request' });
  }
  next();
});
app.use((req, res, next) => (isRawUpload(req) ? next() : jsonParser(req, res, next)));
const router = new web.Router();

const newId = () => crypto.randomBytes(6).toString('hex');

const KIND_PATTERNS = [
  ['html', /\.html?$/i],
  ['markdown', /\.(md|markdown)$/i],
  ['json', /\.(json|jsonl)$/i],
  ['pdf', /\.pdf$/i],
  ['image', /\.(png|jpe?g|gif|webp|svg|avif|bmp)$/i],
  ['video', /\.(mp4|webm)$/i],
];

// Priority order for resolving an extension-free doc path to a file.
const EXTENSIONS = ['.html', '.htm', '.md', '.markdown', '.json', '.jsonl', '.pdf', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.avif', '.bmp', '.mp4', '.webm'];

function fileKind(name) {
  for (const [kind, re] of KIND_PATTERNS) {
    if (re.test(name)) return kind;
  }
  return null;
}

function encodePath(rel) {
  return rel.split('/').map(encodeURIComponent).join('/');
}

// Canonical extension-free identifier for a file: "docs/spec" for
// "docs/spec.html". Files are addressed by this doc path in URLs and the API,
// so pasted links don't carry a file extension. When dropping the extension
// would be ambiguous — a sibling earlier in EXTENSIONS priority, or a real
// file named like the bare base — the full relative path stays the identifier
// (resolveFile tries the exact path first, so it remains reachable).
function docPathFor(rel) {
  const lower = rel.toLowerCase();
  const ext = EXTENSIONS.find((e) => lower.endsWith(e));
  if (!ext) return rel;
  const base = rel.slice(0, -ext.length);
  if (!base || base.endsWith('/')) return rel;
  const baseAbs = path.resolve(ROOT, base);
  if (fs.existsSync(baseAbs) && fs.statSync(baseAbs).isFile() && fileKind(base)) return rel;
  for (const e of EXTENSIONS) {
    const abs = path.resolve(ROOT, base + e);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      return base + e === rel ? base : rel;
    }
  }
  return rel;
}

// Accepts either a real relative path ("docs/spec.html") or an extension-free
// doc path ("docs/spec"). Exact match wins; otherwise EXTENSIONS are tried in
// priority order.
function resolveFile(relPath) {
  if (typeof relPath !== 'string' || !relPath) return null;
  if (path.isAbsolute(relPath) || relPath.includes('\0')) return null;
  const norm = path.posix.normalize(relPath.replace(/\\/g, '/'));
  if (norm.startsWith('..') || norm.includes('/../')) return null;
  const tryRel = (candidate) => {
    if (!fs.existsSync(path.resolve(ROOT, candidate))) return null;
    const rel = onDiskRel(candidate);
    if (rel === null) return null;
    // Same rule as /raw/: nothing under a hidden name is served, checked on
    // the stored spelling so another letter case can't slip past it. This
    // covers a leftover <root>/.html-comments after a move to COMMENTS_DIR.
    if (rel.split('/').some((seg) => seg.startsWith('.'))) return null;
    const abs = path.resolve(ROOT, rel);
    if (abs !== ROOT && !abs.startsWith(ROOT + path.sep)) return null;
    if (inCommentsDir(abs)) return null;
    if (!fs.statSync(abs).isFile()) return null;
    const kind = fileKind(abs);
    if (!kind) return null;
    return { abs, rel, kind, doc: docPathFor(rel) };
  };
  const exact = tryRel(norm);
  if (exact) return exact;
  for (const ext of EXTENSIONS) {
    const hit = tryRel(norm + ext);
    if (hit) return hit;
  }
  return null;
}

function resolveAsset(relPath) {
  if (typeof relPath !== 'string' || !relPath) return null;
  if (path.isAbsolute(relPath) || relPath.includes('\0')) return null;
  let norm = path.posix.normalize(relPath.replace(/\\/g, '/'));
  if (norm.startsWith('..') || norm.includes('/../')) return null;
  norm = onDiskRel(norm);
  if (norm === null) return null;
  // Nothing under a hidden name (.git, .env, .html-comments, ...) is served:
  // a served root that is a git checkout must not expose .git/config.
  if (norm.split('/').some((seg) => seg.startsWith('.'))) return null;
  const abs = path.resolve(ROOT, norm);
  if (abs !== ROOT && !abs.startsWith(ROOT + path.sep)) return null;
  if (inCommentsDir(abs)) return null;
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null;
  return { abs, rel: norm };
}

// True when a folder on the way to abs already exists as a file, so writing
// there would fail with ENOTDIR.
function parentIsFile(abs) {
  for (let dir = path.dirname(abs); dir !== ROOT && dir.startsWith(ROOT + path.sep); dir = path.dirname(dir)) {
    if (fs.existsSync(dir)) return !fs.statSync(dir).isDirectory();
  }
  return false;
}

// Upload targets must stay strictly inside the root and be a supported file
// kind. Hidden segments (including .html-comments) are rejected outright —
// the tree never shows them, so an upload there would just vanish.
function resolveUploadTarget(relPath) {
  if (typeof relPath !== 'string' || !relPath) return null;
  if (path.isAbsolute(relPath) || relPath.includes('\0')) return null;
  let norm = path.posix.normalize(relPath.replace(/\\/g, '/'));
  if (norm.startsWith('..') || norm.includes('/../')) return null;
  norm = onDiskRel(norm);
  if (norm === null) return null;
  if (norm.split('/').some((seg) => !seg || seg.startsWith('.') || seg === 'node_modules')) return null;
  if (!fileKind(norm)) return null;
  const abs = path.resolve(ROOT, norm);
  if (abs === ROOT || !abs.startsWith(ROOT + path.sep)) return null;
  if (inCommentsDir(abs) || parentIsFile(abs)) return null;
  if (fs.existsSync(abs) && !fs.statSync(abs).isFile()) return null;
  return { abs, rel: norm };
}

function writeFileAtomic(file, buf) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  try {
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

// A filesystem error from a write becomes a JSON answer naming the path and
// the problem, so a client can fix permissions or pick another folder instead
// of reading the default HTML error page. Anything else is a real bug.
const FS_WRITE_ERRORS = {
  EACCES: 'permission denied: the server process cannot write to this folder',
  EPERM: 'operation not permitted: the server process cannot write to this folder',
  EROFS: 'read-only file system: the content directory is mounted read-only',
  ENOSPC: 'no space left on device',
  EDQUOT: 'disk quota exceeded',
};

function sendWriteError(res, err, rel) {
  const reason = FS_WRITE_ERRORS[err && err.code];
  if (!reason) throw err;
  res.status(500).json({ error: `cannot write ${rel}: ${reason} (${err.code})`, code: err.code, path: rel });
}

function buildTree(absDir, relDir = '', archived = readArchived(), perms = readPerms(), identity = null) {
  let entries;
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch (e) {
    return { name: path.basename(absDir) || 'root', path: relDir, type: 'dir', children: [] };
  }
  const children = [];
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    const childRel = relDir ? `${relDir}/${e.name}` : e.name;
    const childAbs = path.join(absDir, e.name);
    if (inCommentsDir(childAbs)) continue;
    if (e.isDirectory()) {
      const sub = buildTree(childAbs, childRel, archived, perms, identity);
      if (sub.children.length) children.push(sub);
    } else if (e.isFile() && fileKind(e.name)) {
      if (!canReadRel(childRel, identity, perms)) continue;
      const data = readComments(childRel);
      const comments = activeComments(data);
      const open = comments.filter((c) => !c.resolved).length;
      let modifiedAt = null;
      try {
        modifiedAt = fs.statSync(childAbs).mtime.toISOString();
      } catch {}
      const lastCommentAt = latestTimestamp(comments);
      const node = {
        name: e.name,
        path: docPathFor(childRel),
        file: childRel,
        type: 'file',
        kind: fileKind(e.name),
        commentCount: comments.length,
        openCount: open,
        modifiedAt,
        lastCommentAt,
        // Latest activity: the newer of the last document edit and the last
        // comment/reply/resolution, so the index can sort by "what moved".
        activityAt: [modifiedAt, lastCommentAt].filter(Boolean).sort().pop() || null,
      };
      if (archived.has(childRel)) node.archived = true;
      const p = perms[childRel];
      if (p && p.visibility !== 'everyone') node.visibility = p.visibility;
      children.push(node);
    }
  }
  children.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  const activityAt = children.map((c) => c.activityAt).filter(Boolean).sort().pop() || null;
  return { name: path.basename(absDir) || path.basename(ROOT), path: relDir, type: 'dir', activityAt, children };
}

// Newest ISO timestamp anywhere in a comment list (created, edited, resolved,
// replies), or null. Every timestamp field in the store ends in "At".
function latestTimestamp(value) {
  let latest = null;
  const visit = (v) => {
    if (Array.isArray(v)) return v.forEach(visit);
    if (!v || typeof v !== 'object') return;
    for (const [k, x] of Object.entries(v)) {
      if (k.endsWith('At') && typeof x === 'string' && k !== 'deletedAt') {
        if (!latest || x > latest) latest = x;
      } else if (x && typeof x === 'object') visit(x);
    }
  };
  visit(value);
  return latest;
}

// Comments stay keyed by the real relative path (with extension), so existing
// comment stores keep working regardless of how the file was addressed.
function commentsFile(relPath) {
  const hash = crypto.createHash('sha1').update(relPath).digest('hex');
  return path.join(COMMENTS_DIR, `${hash}.json`);
}

function readComments(relPath) {
  const f = commentsFile(relPath);
  if (!fs.existsSync(f)) return { path: relPath, comments: [] };
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return { path: relPath, comments: [] };
  }
}

function activeComments(data) {
  return data.comments.filter((comment) => !comment.deletedAt);
}

// All JSON persistence goes through a temp-file-plus-rename so a crash
// mid-write can't leave a truncated file behind.
function writeJsonAtomic(file, value) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

function writeComments(relPath, data) {
  writeJsonAtomic(commentsFile(relPath), { ...data, path: relPath });
  pruneAgentJobs(relPath, data);
}

// Previous versions live beside the comment stores, one directory per file
// (keyed like comments, by real relative path), so any overwrite, forced or
// not, can be listed and restored. index.json also records the last write the
// server made (when, by whom, and from where), which the publish conflict
// check and its error message use.
function versionsDir(relPath) {
  const hash = crypto.createHash('sha1').update(relPath).digest('hex');
  return path.join(COMMENTS_DIR, 'versions', hash);
}

function readVersionIndex(relPath) {
  try {
    return JSON.parse(fs.readFileSync(path.join(versionsDir(relPath), 'index.json'), 'utf8'));
  } catch {
    return { path: relPath, lastWrite: null, versions: [] };
  }
}

function writeVersionIndex(relPath, index) {
  fs.mkdirSync(versionsDir(relPath), { recursive: true });
  writeJsonAtomic(path.join(versionsDir(relPath), 'index.json'), { ...index, path: relPath });
}

// The recorded last write describes the file only while its mtime still
// matches; otherwise something outside the server changed it since.
function knownLastWrite(index, modifiedAt) {
  return index.lastWrite && index.lastWrite.modifiedAt === modifiedAt ? index.lastWrite : null;
}

const HTML_ENTITIES = {
  amp: '&', apos: "'", gt: '>', lt: '<', nbsp: '\u00a0', quot: '"',
  copy: '©', hellip: '…', mdash: '—', ndash: '–', rsquo: '’', lsquo: '‘',
  rdquo: '”', ldquo: '“', bull: '•', middot: '·', trade: '™', reg: '®',
};

function decodeHtmlEntities(text) {
  return text.replace(/&(#(?:x[0-9a-f]+|\d+)|[a-z][a-z0-9]+);/gi, (whole, entity) => {
    if (entity[0] === '#') {
      const hex = entity[1].toLowerCase() === 'x';
      const value = parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
      try { return Number.isFinite(value) ? String.fromCodePoint(value) : whole; } catch { return whole; }
    }
    return Object.prototype.hasOwnProperty.call(HTML_ENTITIES, entity.toLowerCase())
      ? HTML_ENTITIES[entity.toLowerCase()]
      : whole;
  });
}

// Mirrors collectText(document.body) in the viewer for server-rendered HTML:
// keep text-node boundaries concatenated, discard markup/comments, and decode
// character references. The body slice also excludes title/style text in head.
//
// This used to be three regexes. On an unclosed tag each one rescanned the rest
// of the page from every "<", so a 300 KB upload of "<" blocked the server for
// 30 s. The scans below give the same result, and each search starts where the
// last one stopped.
function htmlBodyText(html) {
  const body = findElement(html, 'body', 0);
  let source;
  if (body) {
    source = html.slice(body.innerStart, body.innerEnd);
  } else {
    source = '';
    let pos = 0;
    for (let head; (head = findElement(html, 'head', pos)); pos = head.end) source += html.slice(pos, head.start);
    source += html.slice(pos);
  }
  return decodeHtmlEntities(stripTags(source));
}

// The first match of /<name\b[^>]*>([\s\S]*?)<\/name\s*>/i at or after from.
// When the first <name has no ">" or no closing tag after it, no later one
// does either, so one try is enough.
function findElement(html, name, from) {
  const open = new RegExp(`<${name}\\b`, 'gi');
  open.lastIndex = from;
  const start = open.exec(html)?.index;
  if (start === undefined) return null;
  const gt = html.indexOf('>', start + name.length + 1);
  if (gt === -1) return null;
  const close = new RegExp(`<\\/${name}\\s*>`, 'gi');
  close.lastIndex = gt + 1;
  const end = close.exec(html);
  return end && { start, innerStart: gt + 1, innerEnd: end.index, end: end.index + end[0].length };
}

// Same as s.replace(/<!--[\s\S]*?-->|<![^>]*>|<[^>]*>/g, ''). A found "-->"
// is reused while it lies ahead, and a missing one is looked for only once.
function stripTags(s) {
  let out = '';
  let pos = 0;
  let commentEnd = 0;
  for (let lt = s.indexOf('<', pos); lt !== -1; lt = s.indexOf('<', pos)) {
    if (s.startsWith('<!--', lt) && commentEnd !== -1) {
      if (commentEnd < lt + 4) commentEnd = s.indexOf('-->', lt + 4);
      if (commentEnd !== -1) {
        out += s.slice(pos, lt);
        pos = commentEnd + 3;
        continue;
      }
    }
    const gt = s.indexOf('>', lt + 1);
    if (gt === -1) break;
    out += s.slice(pos, lt);
    pos = gt + 1;
  }
  return out + s.slice(pos);
}

function renderedTextForFile(f) {
  if (f.kind === 'markdown') return htmlBodyText(markdownDocument(f));
  if (f.kind === 'json') return fs.readFileSync(f.abs, 'utf8').replace(/\r\n?/g, '\n');
  if (f.kind === 'html') return htmlBodyText(fs.readFileSync(f.abs, 'utf8'));
  return null;
}

// An HTML page with scripts can write text the server never sees, so the
// server can't tell that a quote is gone; only the viewer, which runs the
// page, can (see /api/file/anchor-status).
function isScripted(f) {
  return f.kind === 'html' && /<script\b/i.test(fs.readFileSync(f.abs, 'utf8'));
}

function reanchorComments(f) {
  // A replaced video may be a new cut, so a timestamped comment's moment may
  // now show something else. Flag those; whole-video comments still apply.
  if (f.kind === 'video') {
    const data = readComments(f.rel);
    const now = new Date().toISOString();
    let orphaned = 0;
    for (const comment of data.comments) {
      if (comment.deletedAt || typeof comment.anchor?.time !== 'number') continue;
      orphaned++;
      if (!comment.anchor.stale) Object.assign(comment.anchor, { stale: true, staleSince: now });
    }
    if (orphaned) writeComments(f.rel, data);
    return { rewritten: 0, orphaned, fuzzy: 0 };
  }
  const fullText = renderedTextForFile(f);
  if (fullText === null) return { rewritten: 0, orphaned: 0, fuzzy: 0 };
  const scripted = isScripted(f);
  const data = readComments(f.rel);
  let changed = false;
  let rewritten = 0;
  let orphaned = 0;
  let fuzzy = 0;
  const now = new Date().toISOString();

  for (const comment of data.comments) {
    if (comment.deletedAt) continue;
    const anchor = comment.anchor;
    if (!anchor || anchor.type === 'region' || typeof anchor.startIdx !== 'number') continue;
    const match = resolveAnchor(fullText, anchor);
    if (!match && scripted) continue;
    if (!match) {
      orphaned++;
      if (!anchor.stale) {
        anchor.stale = true;
        anchor.staleSince = now;
        changed = true;
      }
      continue;
    }

    const wasStale = !!anchor.stale;
    if (anchor.startIdx !== match.startIdx || anchor.length !== match.length || wasStale) {
      anchor.startIdx = match.startIdx;
      anchor.length = match.length;
      delete anchor.stale;
      delete anchor.staleSince;
      rewritten++;
      if (match.method === 'fuzzy') fuzzy++;
      changed = true;
    }
  }
  if (changed) writeComments(f.rel, data);
  return { rewritten, orphaned, fuzzy };
}

// Archive is a metadata flag, not a move: the file, its doc path, shared
// links, and comment threads all stay put; the tree just marks it archived
// and the UI hides it behind a toggle. Stored as real relative filenames.
const ARCHIVE_FILE = path.join(COMMENTS_DIR, 'archived.json');

function readArchived() {
  try {
    return new Set(JSON.parse(fs.readFileSync(ARCHIVE_FILE, 'utf8')).files);
  } catch {
    return new Set();
  }
}

function writeArchived(set) {
  writeJsonAtomic(ARCHIVE_FILE, { files: [...set].sort() });
}

// Per-document sharing, keyed by real relative filename (same as comment
// stores): { owner, visibility: 'private'|'shared'|'everyone', sharedWith }.
// No entry means visible to everyone — sharing is strictly opt-in per doc, so
// deployments without an identity source behave exactly as before. Identities
// come from TRUST_IDENTITY_HEADER; the recommended deployment runs an auth
// sidecar in front that authenticates humans *and* agents and stamps that
// header, so agent visibility follows the user whose token the agent holds.
const PERMS_FILE = path.join(COMMENTS_DIR, 'permissions.json');
const VISIBILITIES = ['private', 'shared', 'everyone'];
const MUTATIONS = ['everyone', 'owner'];
const SHARED_WITH_MAX = 200;

function readPerms() {
  try {
    return JSON.parse(fs.readFileSync(PERMS_FILE, 'utf8')).files || {};
  } catch {
    return {};
  }
}

function writePerms(files) {
  writeJsonAtomic(PERMS_FILE, { files });
}

const normIdentity = (s) => String(s || '').trim().toLowerCase();

function canReadRel(rel, identity, perms = readPerms()) {
  const p = perms[rel];
  if (!p || p.visibility === 'everyone') return true;
  if (!identity) return false;
  const who = normIdentity(identity);
  if (normIdentity(p.owner) === who) return true;
  return p.visibility === 'shared' && (p.sharedWith || []).some((e) => normIdentity(e) === who);
}

function canRead(req, rel) {
  return canReadRel(rel, identityFor(req));
}

// File mutations (overwrite, delete, move, archive, restore) on a restricted
// doc, or one in owner-only mode, are owner-only. Other docs keep today's
// anyone-can-touch behavior.
const ownerOnly = (p) => !!p && p.mutations === 'owner';

function canMutateRel(rel, identity, perms = readPerms()) {
  const p = perms[rel];
  if (!p || (p.visibility === 'everyone' && !ownerOnly(p))) return true;
  return !!identity && normIdentity(p.owner) === normIdentity(identity);
}

// In owner-only mode, a comment's text, deletion, and restoration belong to its
// author alone, not even the doc owner. The author is compared against the
// verified identity: authorFrom stamps that identity on every identified
// comment, and a request without one can never match.
function requireCommentAuthor(req, res, rel, comment) {
  if (!ownerOnly(readPerms()[rel])) return true;
  const identity = identityFor(req);
  if (identity && normIdentity(comment.author) === normIdentity(identity)) return true;
  res.status(403).json({ error: 'only the comment author can change this comment' });
  return false;
}

// Restricted docs 404 (not 403) for outsiders so their existence doesn't leak.
function requireReadable(req, res, rel) {
  if (canRead(req, rel)) return true;
  res.status(404).json({ error: 'not found' });
  return false;
}

function requireMutable(req, res, rel) {
  if (!requireReadable(req, res, rel)) return false;
  if (canMutateRel(rel, identityFor(req))) return true;
  res.status(403).json({ error: 'only the owner can modify this file' });
  return false;
}

// Renames leave tombstones (old doc path → new doc path) so links pasted
// into chat before a rename keep working: /v/<old> redirects to /v/<new>.
const TOMBSTONES_FILE = path.join(COMMENTS_DIR, 'tombstones.json');

function readTombstones() {
  try {
    return JSON.parse(fs.readFileSync(TOMBSTONES_FILE, 'utf8')).moves || {};
  } catch {
    return {};
  }
}

function recordMove(oldDoc, newDoc) {
  const moves = readTombstones();
  // Repoint older tombstones at the newest location so redirects stay one hop.
  for (const [k, v] of Object.entries(moves)) {
    if (v === oldDoc) moves[k] = newDoc;
  }
  moves[oldDoc] = newDoc;
  delete moves[newDoc]; // the target exists again; no redirect wanted
  writeJsonAtomic(TOMBSTONES_FILE, { moves });
}

// Append-only activity log so agents can poll one endpoint instead of
// re-walking the tree. Kept in the comments dir (never served), JSONL, capped.
const EVENTS_FILE = path.join(COMMENTS_DIR, 'events.jsonl');
const EVENTS_MAX_BYTES = 1024 * 1024;
const EVENTS_KEEP = 500;

function recordEvent(kind, f, extra = {}) {
  const entry = { at: new Date().toISOString(), kind, path: f.doc, file: f.rel, ...extra };
  try {
    fs.appendFileSync(EVENTS_FILE, JSON.stringify(entry) + '\n');
    if (fs.statSync(EVENTS_FILE).size > EVENTS_MAX_BYTES) {
      const lines = fs.readFileSync(EVENTS_FILE, 'utf8').split('\n').filter(Boolean);
      const tmp = `${EVENTS_FILE}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, lines.slice(-EVENTS_KEEP).join('\n') + '\n');
      fs.renameSync(tmp, EVENTS_FILE);
    }
  } catch (e) {
    if (LOG_COUNTS) countError('event_write');
    else console.error(`[events] failed to record: ${e.message}`);
  }
}

function readEvents(since) {
  let raw;
  try {
    raw = fs.readFileSync(EVENTS_FILE, 'utf8');
  } catch {
    return [];
  }
  const events = [];
  for (const line of raw.split('\n')) {
    if (!line) continue;
    try {
      const e = JSON.parse(line);
      if (!since || e.at > since) events.push(e);
    } catch {}
  }
  return events;
}

// Reviewers explicitly bundle the current open threads before an agent sees
// them. Jobs are durable so clicking "Send to agent" is safe even when no
// agent is polling yet. Polling leases rather than removes a job, so a crashed
// agent does not lose it; only an explicit ack removes it.
const AGENT_QUEUE_FILE = path.join(COMMENTS_DIR, 'agent-queue.json');
const AGENT_QUEUE_MAX = 500;
const agentWaiters = new Set();

function readAgentQueue() {
  try {
    const data = JSON.parse(fs.readFileSync(AGENT_QUEUE_FILE, 'utf8'));
    return Array.isArray(data.jobs) ? data.jobs : [];
  } catch {
    return [];
  }
}

function writeAgentQueue(jobs) {
  writeJsonAtomic(AGENT_QUEUE_FILE, { jobs: jobs.slice(-AGENT_QUEUE_MAX) });
}

function agentCanReceive(job, identity) {
  if (job.requestedBy && normIdentity(job.requestedBy) !== normIdentity(identity)) return false;
  return canReadRel(job.file, identity);
}

function leaseExpired(job, now = Date.now()) {
  return !job.lease || Date.parse(job.lease.expiresAt) <= now;
}

// One agent works a page at a time: a follow-up batch waits until the page's
// leased batch is acknowledged or its lease expires.
function leaseAgentJob(identity, leaseSeconds, file = null) {
  const jobs = readAgentQueue();
  const busy = new Set(jobs.filter((job) => !leaseExpired(job)).map((job) => job.file));
  const index = jobs.findIndex(
    (job) => (!file || job.file === file) && !busy.has(job.file) && agentCanReceive(job, identity)
  );
  if (index === -1) return null;
  const job = jobs[index];
  job.lease = {
    id: newId(),
    expiresAt: new Date(Date.now() + leaseSeconds * 1000).toISOString(),
  };
  writeAgentQueue(jobs);
  return job;
}

function requestedLeaseSeconds(value) {
  const requested = Number(value);
  return Number.isFinite(requested) ? Math.max(1, Math.min(3600, requested)) : 300;
}

function agentPrompt(job) {
  return [
    `${job.lease ? 'Review feedback was sent for' : 'Open comments on'} ${job.path} (${job.file}).`,
    'Address each comment below. After making changes, reply to each thread and resolve it through the html-comments API.',
    ...(job.comments.some((comment) => comment.question)
      ? ['Comments with "question": true are questions: answer them in a reply and resolve them. Do not edit the document for them.']
      : []),
    ...(job.lease
      ? [`When finished, acknowledge this job with POST /api/agent/jobs/${job.id}/ack and { "leaseId": "${job.lease.id}" }.`]
      : ['Nothing was queued, so there is no job to acknowledge.']),
    'Then poll /api/agent/poll again when ready for another review round.',
    '',
    JSON.stringify(job.comments, null, 2),
  ].join('\n');
}

function deliverAgentJob(waiter) {
  const job = leaseAgentJob(waiter.identity, waiter.leaseSeconds, waiter.file);
  if (!job) return false;
  clearTimeout(waiter.timer);
  agentWaiters.delete(waiter);
  waiter.res.json({ job, prompt: agentPrompt(job) });
  return true;
}

function wakeAgentWaiters() {
  for (const waiter of [...agentWaiters]) deliverAgentJob(waiter);
}

// Every comment write passes through here, so a queued snapshot never holds a
// thread that has since been resolved or deleted, and a job with nothing left
// to address is dropped even if its agent never acks. A lease is kept: the
// remaining snapshot is a subset of what the agent already received.
// A leased batch dropped this way counts as a finished round, so it records
// the same `completed` event an ack does.
function pruneAgentJobs(relPath, data) {
  const open = new Set(activeComments(data).filter((comment) => !comment.resolved).map((comment) => comment.id));
  const jobs = readAgentQueue();
  let changed = false;
  const finished = [];
  const kept = jobs.filter((job) => {
    if (job.file !== relPath) return true;
    const comments = job.comments.filter((comment) => open.has(comment.id));
    if (comments.length === job.comments.length) return true;
    changed = true;
    job.comments = comments;
    if (!comments.length && job.lease) finished.push(job);
    return comments.length > 0;
  });
  if (!changed) return;
  writeAgentQueue(kept);
  for (const job of finished) recordCompleted(job);
  if (finished.length) wakeAgentWaiters();
}

function recordCompleted(job, by = {}) {
  recordEvent('completed', { doc: job.path, rel: job.file }, {
    ...by,
    source: job.source,
    jobId: job.id,
    unresolvedCount: job.comments.length,
  });
}

function migrateAgentJobs(oldRel, newRel) {
  const jobs = readAgentQueue();
  let changed = false;
  for (const job of jobs) {
    if (job.file !== oldRel) continue;
    job.file = newRel;
    job.path = docPathFor(newRel);
    changed = true;
  }
  if (changed) writeAgentQueue(jobs);
}

// Same as /<title[^>]*>([^<]+)<\/title>/i.exec(html)[1].trim(), which
// rescanned the rest of the page from every unclosed "<title". The next ">"
// and "<" are reused while they lie ahead.
function extractTitle(html) {
  const open = /<title/gi;
  const close = /<\/title>/iy;
  let gt = -1;
  let lt = -1;
  for (let m; (m = open.exec(html)); ) {
    if (gt < m.index + 6) gt = html.indexOf('>', m.index + 6);
    if (gt === -1) return null;
    if (lt <= gt) lt = html.indexOf('<', gt + 1);
    if (lt === -1) return null;
    close.lastIndex = lt;
    if (lt > gt + 1 && close.test(html)) return html.slice(gt + 1, lt).trim();
  }
  return null;
}

// Same as /^#{1,6}\s+(.+?)\s*#*\s*$/m.exec(md)[1].trim(). That regex took
// cubic time on a long heading line: one 4 KB file blocked the server for 25 s.
function extractMarkdownTitle(md) {
  const heading = /^(#{1,6})\s+/m.exec(md);
  if (!heading) return null;
  const start = heading.index + heading[0].length;
  if (start === md.length) {
    // Only white space follows. The regex gave one space or tab back to (.+?),
    // which trims to an empty title; line breaks it could not give back.
    return /[^\n\r\u2028\u2029]/.test(md.slice(heading.index + heading[1].length + 1)) ? '' : null;
  }
  const lineEnd = md.slice(start).search(/[\n\r\u2028\u2029]/);
  const line = lineEnd === -1 ? md.slice(start) : md.slice(start, start + lineEnd);
  // Drop the closing hashes and the white space around them. When nothing is
  // left, the lazy (.+?) still took the line's first character.
  let end = line.trimEnd().length;
  while (end > 0 && line[end - 1] === '#') end--;
  return (line.slice(0, end).trimEnd() || line[0]).trim();
}

function fileTitle(f) {
  if (f.kind === 'html') {
    return extractTitle(fs.readFileSync(f.abs, 'utf8')) || path.basename(f.abs);
  }
  if (f.kind === 'markdown') {
    return extractMarkdownTitle(fs.readFileSync(f.abs, 'utf8')) || path.basename(f.abs);
  }
  return path.basename(f.abs);
}

// Wrap rendered markdown in a standalone HTML document. The <base> tag points
// at the file's directory under /raw/ so relative images and links resolve.
function markdownDocument(f) {
  const md = fs.readFileSync(f.abs, 'utf8');
  const title = extractMarkdownTitle(md) || path.basename(f.abs);
  const dir = path.posix.dirname(f.rel);
  const baseHref =
    `${BASE_PATH}/raw/` + (dir === '.' ? '' : dir.split('/').map(encodeURIComponent).join('/') + '/');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtmlAttr(title)}</title>
<base href="${baseHref}">
<style>
  body {
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, Roboto, sans-serif;
    color: #1f2328; background: #ffffff;
    max-width: 840px; margin: 0 auto; padding: 2.5rem 2rem 4rem;
    line-height: 1.6; font-size: 16px;
  }
  h1, h2, h3, h4, h5, h6 { line-height: 1.25; margin: 1.4em 0 0.5em; }
  h1 { font-size: 1.9em; border-bottom: 1px solid #d8dee4; padding-bottom: 0.3em; }
  h2 { font-size: 1.45em; border-bottom: 1px solid #d8dee4; padding-bottom: 0.3em; }
  h3 { font-size: 1.2em; }
  p, ul, ol, blockquote, pre, table { margin: 0 0 1em; }
  a { color: #0969da; }
  code {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 0.88em; background: rgba(175, 184, 193, 0.2);
    padding: 0.1em 0.35em; border-radius: 4px;
  }
  pre {
    background: #f6f8fa; padding: 0.8em 1em; border-radius: 8px;
    overflow-x: auto; line-height: 1.45;
  }
  pre code { background: none; padding: 0; font-size: 0.85em; }
  blockquote { border-left: 4px solid #d8dee4; padding: 0 1em; color: #59636e; }
  hr { border: none; border-top: 1px solid #d8dee4; margin: 1.5em 0; }
  img { max-width: 100%; }
  table { border-collapse: collapse; display: block; overflow-x: auto; }
  th, td { border: 1px solid #d8dee4; padding: 0.35em 0.8em; text-align: left; }
  th { background: #f6f8fa; }
</style>
</head>
<body>
${renderMarkdown(md, { breaks: false, headingIds: true })}
</body>
</html>
`;
}

// JSON and JSONL are shown as escaped source rather than interpreted markup.
// Keeping the source byte-for-character in one <pre> also makes comment anchor
// offsets stable and lets reanchoring use the file contents directly.
function jsonDocument(f) {
  const source = fs.readFileSync(f.abs, 'utf8');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtmlAttr(path.basename(f.abs))}</title>
<style>
  body { margin: 0; padding: 2rem; color: #1f2328; background: #ffffff; }
  pre {
    margin: 0; white-space: pre; tab-size: 2;
    font: 14px/1.55 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
</style>
</head>
<body><pre>${escapeHtmlAttr(source)}</pre></body>
</html>
`;
}

function escapeHtmlAttr(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

// The app chrome uses relative URLs throughout; a <base href> pointing at the
// app root makes them resolve correctly wherever the app is mounted, including
// under the nested /v/<doc-path> viewer URLs.
function pageHtml(name) {
  return fs
    .readFileSync(path.join(__dirname, 'public', name), 'utf8')
    .replace('<head>', `<head>\n    <base href="${BASE_PATH}/" />`);
}

// Preserve query params (e.g. ?for=name) across redirects, minus `drop`.
function keepQuery(req, drop = []) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(req.query)) {
    if (!drop.includes(k) && typeof v === 'string') qs.set(k, v);
  }
  const s = qs.toString();
  return s ? `?${s}` : '';
}

const healthHandler = (_req, res) => res.json({ ok: true });

router.get('/health', healthHandler);

router.get('/api/root', (req, res) => {
  const user = identityFor(req);
  res.json({
    root: ROOT,
    name: path.basename(ROOT),
    basePath: BASE_PATH,
    uploadsEnabled: UPLOADS_ENABLED,
    uploadMaxBytes: UPLOAD_MAX_BYTES,
    defaultVisibility: DEFAULT_VISIBILITY,
    defaultMutations: DEFAULT_MUTATIONS,
    identity: user ? { user, home: homeSlugFor(user), ...nameOf(req) } : null,
  });
});

router.get('/api/tree', (req, res) => {
  res.json(buildTree(ROOT, '', readArchived(), readPerms(), identityFor(req)));
});

function flattenDocuments(node, documents = []) {
  for (const child of node.children || []) {
    if (child.type === 'dir') flattenDocuments(child, documents);
    else documents.push(child);
  }
  return documents;
}

function visibleDocuments(identity) {
  return flattenDocuments(buildTree(ROOT, '', readArchived(), readPerms(), identity));
}

function filterDocuments(documents, status) {
  if (status === 'open') return documents.filter((doc) => doc.openCount > 0);
  if (status === 'resolved') return documents.filter((doc) => doc.commentCount > 0 && doc.openCount === 0);
  if (status === 'uncommented') return documents.filter((doc) => doc.commentCount === 0);
  return documents;
}

// Open threads that no queued or leased batch holds, from anyone, so a
// router never queues a thread someone else already sent.
function unsentComments(rel, jobs = readAgentQueue()) {
  const sent = new Set(jobs.filter((job) => job.file === rel).flatMap((job) => job.comments.map((c) => c.id)));
  return activeComments(readComments(rel)).filter((comment) => !comment.resolved && !sent.has(comment.id));
}

// status=unsent with quietFor/maxWait (seconds) lets a stateless cron debounce:
// a page is ready once its unsent threads have been quiet for quietFor, or its
// oldest unsent thread has waited maxWait, whichever comes first.
function unsentDocuments(documents, quietFor, maxWait, now = Date.now()) {
  const jobs = readAgentQueue();
  const ready = [];
  for (const doc of documents) {
    if (!doc.openCount) continue;
    const unsent = unsentComments(doc.file, jobs);
    if (!unsent.length) continue;
    const created = unsent.map((comment) => comment.createdAt).sort();
    const firstUnsentAt = created[0];
    const unsentActivityAt = latestTimestamp(unsent);
    const quiet = quietFor === null || now - Date.parse(unsentActivityAt) >= quietFor * 1000;
    const overdue = maxWait !== null && now - Date.parse(firstUnsentAt) >= maxWait * 1000;
    if (quiet || overdue) ready.push({ ...doc, unsentCount: unsent.length, firstUnsentAt, unsentActivityAt });
  }
  return ready.sort((a, b) => a.firstUnsentAt.localeCompare(b.firstUnsentAt));
}

function secondsParam(value) {
  if (value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

// Flat, bounded discovery is easier for agents than recursively walking the
// UI-oriented tree. Defaults to the review inbox: documents needing action.
router.get('/api/documents', (req, res) => {
  const requestedStatus = req.query.status || 'open';
  if (!['all', 'open', 'resolved', 'uncommented', 'unsent'].includes(requestedStatus)) {
    return res.status(400).json({ error: 'status must be one of open, unsent, resolved, uncommented, all' });
  }
  const status = requestedStatus;
  const quietFor = secondsParam(req.query.quietFor);
  const maxWait = secondsParam(req.query.maxWait);
  if (quietFor === undefined || maxWait === undefined) {
    return res.status(400).json({ error: 'quietFor and maxWait must be non-negative numbers of seconds' });
  }
  if ((quietFor !== null || maxWait !== null) && status !== 'unsent') {
    return res.status(400).json({ error: 'quietFor and maxWait only apply to status=unsent' });
  }
  const requestedLimit = Number(req.query.limit);
  if (req.query.limit !== undefined && (!Number.isFinite(requestedLimit) || requestedLimit < 1)) {
    return res.status(400).json({ error: 'limit must be a positive number' });
  }
  const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(200, Math.floor(requestedLimit))) : 50;
  const documents = visibleDocuments(identityFor(req));
  const matching = status === 'unsent' ? unsentDocuments(documents, quietFor, maxWait) : filterDocuments(documents, status);
  res.json({
    count: matching.length,
    status,
    truncated: matching.length > limit,
    documents: matching.slice(0, limit),
  });
});

// One compact call powers the CLI's no-argument dashboard.
router.get('/api/agent/home', (req, res) => {
  const identity = identityFor(req);
  const documents = visibleDocuments(identity);
  const open = filterDocuments(documents, 'open');
  const queued = readAgentQueue().filter((job) => agentCanReceive(job, identity)).length;
  res.json({
    server: { name: path.basename(ROOT), basePath: BASE_PATH, uploadsEnabled: UPLOADS_ENABLED },
    identity: identity || null,
    counts: { documents: documents.length, needingReview: open.length, queuedReviews: queued },
    documents: open.slice(0, 20),
    truncated: open.length > 20,
  });
});

// Recent activity across all files, oldest first. Poll with the returned
// `now` as the next `since` to get exactly-once delivery of new events.
// Events on restricted docs are only shown to identities that can read them.
router.get('/api/updates', (req, res) => {
  const since = typeof req.query.since === 'string' && req.query.since ? req.query.since : null;
  const perms = readPerms();
  const identity = identityFor(req);
  const events = readEvents(since).filter((e) => !e.file || canReadRel(e.file, identity, perms));
  res.json({ now: new Date().toISOString(), since, events });
});

// Long-poll endpoint for an agent. The request returns immediately when an
// unleased review exists, otherwise waits until a reviewer sends one. A 204
// timeout is intentionally easy for agents to retry. The returned lease must
// be acknowledged; if it expires first, the job becomes available again.
// A path-specific poll with nothing queued returns the page's open comments
// at once, unleased, unless another agent holds a lease on that page.
router.get('/api/agent/poll', (req, res) => {
  const identity = identityFor(req);
  let f = null;
  if (req.query.path !== undefined) {
    f = resolveFile(req.query.path);
    if (!f) return res.status(404).json({ error: 'not found' });
    if (!requireReadable(req, res, f.rel)) return;
  }
  const file = f ? f.rel : null;
  const leaseSeconds = requestedLeaseSeconds(req.query.lease);
  const immediate = leaseAgentJob(identity, leaseSeconds, file);
  if (immediate) return res.json({ job: immediate, prompt: agentPrompt(immediate) });
  if (f && !readAgentQueue().some((job) => job.file === f.rel && agentCanReceive(job, identity))) {
    const comments = activeComments(readComments(f.rel)).filter((comment) => !comment.resolved);
    if (comments.length) {
      const review = { path: f.doc, file: f.rel, comments };
      return res.json({ job: null, review, prompt: agentPrompt(review) });
    }
  }

  const requested = Number(req.query.timeout);
  const timeoutSeconds = Number.isFinite(requested) ? Math.max(1, Math.min(30, requested)) : 25;
  const waiter = { res, identity, file, leaseSeconds, timer: null };
  waiter.timer = setTimeout(() => {
    agentWaiters.delete(waiter);
    if (!res.headersSent) res.status(204).end();
  }, timeoutSeconds * 1000);
  agentWaiters.add(waiter);
  res.on('close', () => {
    clearTimeout(waiter.timer);
    agentWaiters.delete(waiter);
  });
});

// Non-destructive queue inspection. Comment snapshots are included so an
// agent can plan work without acquiring a lease.
router.get('/api/agent/queue', (req, res) => {
  const identity = identityFor(req);
  const jobs = readAgentQueue()
    .filter((job) => agentCanReceive(job, identity))
    .map((job) => ({
      ...job,
      lease: job.lease ? { expiresAt: job.lease.expiresAt } : undefined,
      status: leaseExpired(job) ? 'queued' : 'leased',
    }));
  res.json({ count: jobs.length, jobs });
});

router.post('/api/agent/jobs/:jobId/ack', (req, res) => {
  const identity = identityFor(req);
  const leaseId = typeof req.body?.leaseId === 'string' ? req.body.leaseId : '';
  if (!leaseId) return res.status(400).json({ error: 'leaseId is required' });
  const jobs = readAgentQueue();
  const index = jobs.findIndex((job) => job.id === req.params.jobId);
  // Resolving or deleting a job's last comment removes the job, so an agent
  // that resolves everything before acking finds nothing left to remove.
  if (index === -1) return res.json({ acknowledged: true, id: req.params.jobId, alreadyRemoved: true });
  const job = jobs[index];
  if (!agentCanReceive(job, identity)) return res.status(404).json({ error: 'job not found' });
  if (!job.lease || job.lease.id !== leaseId) return res.status(409).json({ error: 'lease does not match' });
  if (leaseExpired(job)) return res.status(409).json({ error: 'lease expired; poll again before acknowledging' });
  jobs.splice(index, 1);
  writeAgentQueue(jobs);
  recordCompleted(job, eventBy(req));
  // The page is free again, so a follow-up batch can go out.
  wakeAgentWaiters();
  res.json({ acknowledged: true, id: job.id, path: job.path });
});

router.get('/api/agent/status', (req, res) => {
  const f = resolveFile(req.query.path);
  if (!f) return res.status(404).json({ error: 'not found' });
  if (!requireReadable(req, res, f.rel)) return;
  const identity = identityFor(req);
  const jobs = readAgentQueue();
  const queued = jobs.filter((job) => job.file === f.rel && agentCanReceive(job, identity)).length;
  const waiting = [...agentWaiters].some((waiter) => normIdentity(waiter.identity) === normIdentity(identity));
  const unsent = unsentComments(f.rel, jobs).length;
  // Lets the viewer count unsent comments as they are added, between polls.
  const sentCommentIds = [...new Set(jobs.filter((job) => job.file === f.rel).flatMap((job) => job.comments.map((c) => c.id)))];
  res.json({ path: f.doc, file: f.rel, queued, unsent, sentCommentIds, agentWaiting: waiting });
});

// Snapshot all currently open threads into one durable job. Comments can keep
// arriving afterward; the reviewer decides when to send the next batch.
// While an agent holds a lease on the page, its batch is left alone and the
// threads it was not handed (new, or changed since) go into one follow-up
// job instead. Every new or changed batch records a `queued` event, so a
// router can dispatch on the reviewer's send rather than on each comment.
router.post('/api/agent/queue', (req, res) => {
  const f = resolveFile(req.query.path);
  if (!f) return res.status(404).json({ error: 'not found' });
  if (!requireReadable(req, res, f.rel)) return;
  const rawSource = (req.body || {}).source;
  if (rawSource !== undefined && typeof rawSource !== 'string') {
    return res.status(400).json({ error: 'source must be a string' });
  }
  // Who asked, e.g. "viewer", "cli" or a router's own name, so consumers of
  // the change feed can tell a reviewer's batch from an automated one.
  const source = (rawSource || '').trim().slice(0, 40) || undefined;
  const comments = activeComments(readComments(f.rel)).filter((comment) => !comment.resolved);
  if (!comments.length) return res.status(400).json({ error: 'no open comments to send' });
  let jobs = readAgentQueue();
  const requestedBy = identityFor(req) || undefined;
  const mine = jobs.filter(
    (job) => job.file === f.rel && normIdentity(job.requestedBy) === normIdentity(requestedBy)
  );
  const inFlight = mine.filter((job) => !leaseExpired(job));
  const handedOut = new Map(inFlight.flatMap((job) => job.comments.map((c) => [c.id, JSON.stringify(c)])));
  const batch = comments.filter((comment) => handedOut.get(comment.id) !== JSON.stringify(comment));
  // Unleased batches (including expired leases) merge into the oldest one.
  const [pending, ...superseded] = mine.filter((job) => leaseExpired(job));
  const existing = pending || inFlight[0];
  const unchanged = pending && !superseded.length && JSON.stringify(pending.comments) === JSON.stringify(batch);
  if (existing && (!batch.length || unchanged)) {
    return res.json({
      id: existing.id,
      path: existing.path,
      commentCount: existing.comments.length,
      source: existing.source,
      deduplicated: true,
    });
  }
  jobs = jobs.filter((job) => !superseded.includes(job));
  let job = pending;
  if (job) {
    job.comments = batch;
    delete job.lease;
  } else {
    job = { id: newId(), createdAt: new Date().toISOString(), requestedBy, source, path: f.doc, file: f.rel, comments: batch };
    jobs.push(job);
  }
  writeAgentQueue(jobs);
  recordEvent('queued', f, {
    ...eventBy(req),
    source,
    commentCount: batch.length,
    commentIds: batch.map((comment) => comment.id),
    jobId: job.id,
    ...(job === pending ? { updated: true } : {}),
    ...(inFlight.length ? { followsJobId: inFlight[0].id } : {}),
  });
  wakeAgentWaiters();
  res.json({
    id: job.id,
    path: job.path,
    commentCount: batch.length,
    source: job.source,
    ...(job === pending ? { deduplicated: true } : {}),
  });
});

router.get('/api/file', (req, res) => {
  const f = resolveFile(req.query.path);
  if (!f) return res.status(404).json({ error: 'not found' });
  if (!requireReadable(req, res, f.rel)) return;
  const stat = fs.statSync(f.abs);
  const data = readComments(f.rel);
  const p = readPerms()[f.rel];
  res.json({
    path: f.doc,
    file: f.rel,
    name: path.basename(f.abs),
    kind: f.kind,
    title: fileTitle(f),
    size: stat.size,
    modifiedAt: stat.mtime.toISOString(),
    archived: readArchived().has(f.rel) || undefined,
    visibility: p ? p.visibility : 'everyone',
    mutations: ownerOnly(p) ? 'owner' : 'everyone',
    editable: UPLOADS_ENABLED && ['html', 'markdown'].includes(f.kind) && canMutateRel(f.rel, identityFor(req)),
    scripted: isScripted(f) || undefined,
    sandboxed: (!PAGE_SCRIPTS && isScripted(f)) || undefined,
    comments: activeComments(data),
  });
});

// Raw HTML for .html files; rendered HTML for markdown and JSON/JSONL (what
// the viewer shows, and the text that comment anchors index into).
router.get('/api/file/html', (req, res) => {
  const f = resolveFile(req.query.path);
  if (!f) return res.status(404).send('not found');
  if (!canRead(req, f.rel)) return res.status(404).send('not found');
  if (['image', 'pdf', 'video'].includes(f.kind)) {
    return res.status(400).json({ error: 'not renderable as html; fetch via /raw/' });
  }
  sandboxPage(res, f.rel);
  if (f.kind === 'markdown') {
    return res.type('text/html; charset=utf-8').send(markdownDocument(f));
  }
  if (f.kind === 'json') {
    return res.type('text/html; charset=utf-8').send(jsonDocument(f));
  }
  res.type('text/html; charset=utf-8').send(fs.readFileSync(f.abs, 'utf8'));
});

router.get('/api/file/comments', (req, res) => {
  const f = resolveFile(req.query.path);
  if (!f) return res.status(404).json({ error: 'not found' });
  if (!requireReadable(req, res, f.rel)) return;
  const data = readComments(f.rel);
  let comments = activeComments(data);
  const status = req.query.status;
  if (status === 'open') comments = comments.filter((c) => !c.resolved);
  if (status === 'resolved') comments = comments.filter((c) => c.resolved);
  if (status === 'deleted') comments = data.comments.filter((c) => c.deletedAt);
  res.json({ path: f.doc, file: f.rel, comments });
});

// Two anchor shapes: text anchors ({startIdx, length, quote, context*}) and
// region anchors ({x, y, w, h} as fractions of an image or PDF page). PDF
// regions require a page number; regions on an inline HTML image also record
// its source and position so the viewer can find it again.
function normalizeAnchor(anchor, fileKind) {
  const nums = ['x', 'y', 'w', 'h'];
  if (nums.every((k) => typeof anchor[k] === 'number' && Number.isFinite(anchor[k]))) {
    if (fileKind === 'pdf' && (!Number.isInteger(anchor.pageNumber) || anchor.pageNumber < 1)) return null;
    const clamp = (v) => Math.max(0, Math.min(1, v));
    const region = { type: 'region', x: clamp(anchor.x), y: clamp(anchor.y), w: clamp(anchor.w), h: clamp(anchor.h) };
    if (Number.isFinite(anchor.imageWidth)) region.imageWidth = Math.round(anchor.imageWidth);
    if (Number.isFinite(anchor.imageHeight)) region.imageHeight = Math.round(anchor.imageHeight);
    if (Number.isInteger(anchor.pageNumber) && anchor.pageNumber > 0) region.pageNumber = anchor.pageNumber;
    if (Number.isFinite(anchor.pageWidth) && anchor.pageWidth > 0) region.pageWidth = anchor.pageWidth;
    if (Number.isFinite(anchor.pageHeight) && anchor.pageHeight > 0) region.pageHeight = anchor.pageHeight;
    if (typeof anchor.imageSrc === 'string') region.imageSrc = anchor.imageSrc;
    if (Number.isInteger(anchor.imageIndex) && anchor.imageIndex >= 0) region.imageIndex = anchor.imageIndex;
    if (Number.isInteger(anchor.imageOccurrence) && anchor.imageOccurrence >= 0) region.imageOccurrence = anchor.imageOccurrence;
    // Seconds into a video: a comment on the frame shown at that moment.
    if (fileKind === 'video' && Number.isFinite(anchor.time) && anchor.time >= 0) region.time = Math.round(anchor.time * 1000) / 1000;
    return region;
  }
  if (fileKind === 'pdf') return null;
  if (typeof anchor.startIdx === 'number' && typeof anchor.length === 'number') {
    return {
      startIdx: anchor.startIdx,
      length: anchor.length,
      quote: anchor.quote || '',
      contextBefore: anchor.contextBefore || '',
      contextAfter: anchor.contextAfter || '',
    };
  }
  return null;
}

// Anyone who can read a doc can comment on it — a reviewer who can't leave
// comments would defeat the point of sharing a doc for review.
router.post('/api/file/comments', (req, res) => {
  const f = resolveFile(req.query.path);
  if (!f) return res.status(404).json({ error: 'not found' });
  if (!requireReadable(req, res, f.rel)) return;
  const { anchor, text, author, question, agent } = req.body || {};
  if (!anchor || typeof anchor !== 'object') return res.status(400).json({ error: 'anchor required' });
  if (question !== undefined && typeof question !== 'boolean') return res.status(400).json({ error: 'question must be a boolean' });
  const stored = normalizeAnchor(anchor, f.kind);
  if (!stored) {
    return res.status(400).json({
      error: f.kind === 'pdf'
        ? 'PDF anchor must have pageNumber and x/y/w/h region coordinates'
        : 'anchor must have startIdx+length (text) or x/y/w/h in 0..1 (image region)',
    });
  }
  if (!text || typeof text !== 'string') return res.status(400).json({ error: 'text required' });
  const data = readComments(f.rel);
  const comment = {
    id: newId(),
    anchor: stored,
    text,
    author: authorFrom(req, author),
    ...attributionFor(req, agent),
    // A question asks the agent for an answer in a reply, not an edit.
    ...(question ? { question: true } : {}),
    resolved: false,
    createdAt: new Date().toISOString(),
    replies: [],
  };
  data.comments.push(comment);
  writeComments(f.rel, data);
  recordEvent('created', f, { commentId: comment.id, ...attributionOf(comment) });
  res.json(comment);
});

// The author fields of a stored comment or reply, for its change-feed event.
function attributionOf({ author, authorName, agent, via }) {
  return { author, authorName, agent, via };
}

// resolvedBy decides whether a later reply reopens the thread.
function markResolved(comment, resolved, by = null) {
  comment.resolved = resolved;
  if (resolved && by) comment.resolvedBy = by;
  else delete comment.resolvedBy;
}

// An agent that rewrote the commented text names the new text (`now`), and the
// comment moves to it. The text must be on the page as published now: when it
// is missing, the reply is refused rather than attached to a guess. Line
// wrapping may differ from the agent's copy, so any run of whitespace matches
// any other. Several matches: the one nearest where the old text was.
function replacementAnchor(f, comment, now) {
  if (typeof now !== 'string' || !now.trim()) return { status: 400, error: 'now must be a non-empty string' };
  const old = comment.anchor;
  if (!old || old.type === 'region' || typeof old.startIdx !== 'number') {
    return { status: 400, error: 'now only applies to comments on text' };
  }
  const fullText = renderedTextForFile(f);
  if (fullText === null) return { status: 400, error: 'now only applies to HTML, Markdown and JSON documents' };
  const words = now.trim().split(/\s+/).map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const matches = [...fullText.matchAll(new RegExp(words.join('\\s+'), 'g'))];
  if (!matches.length) {
    return {
      status: 409,
      error: isScripted(f)
        ? 'now was not found in the published page. Text written by the page\'s scripts can\'t be found; leave out now, or pass text that is in the HTML itself'
        : 'now was not found in the published page; publish first, then reply',
    };
  }
  const origin = nearestPosition(fullText, old).startIdx;
  const best = matches.reduce((a, b) => (Math.abs(b.index - origin) < Math.abs(a.index - origin) ? b : a));
  const startIdx = best.index;
  const end = startIdx + best[0].length;
  return {
    anchor: {
      startIdx,
      length: best[0].length,
      quote: best[0],
      contextBefore: fullText.slice(Math.max(0, startIdx - 40), startIdx),
      contextAfter: fullText.slice(end, end + 40),
      // Only set here: a manual re-attach may pick unrelated text.
      replaces: old.quote || '',
    },
  };
}

// Run before any change, so a refused `now` writes nothing.
function findReplacement(req, res, f, comment) {
  if (req.body.now === undefined) return null;
  const found = replacementAnchor(f, comment, req.body.now);
  if (found.error) {
    res.status(found.status).json({ error: found.error });
    return false;
  }
  return found.anchor;
}

function applyReplacement(comment, anchor) {
  comment.previousAnchors = comment.previousAnchors || [];
  comment.previousAnchors.push(comment.anchor);
  comment.anchor = anchor;
}

router.post('/api/file/comments/:cid/replies', (req, res) => {
  const f = resolveFile(req.query.path);
  if (!f) return res.status(404).json({ error: 'not found' });
  if (!requireReadable(req, res, f.rel)) return;
  const { text, author, agent } = req.body || {};
  if (!text) return res.status(400).json({ error: 'text required' });
  const data = readComments(f.rel);
  const comment = data.comments.find((c) => c.id === req.params.cid);
  if (!comment || comment.deletedAt) return res.status(404).json({ error: 'comment not found' });
  const replacement = findReplacement(req, res, f, comment);
  if (replacement === false) return;
  const reply = {
    id: newId(),
    text,
    author: authorFrom(req, author),
    ...attributionFor(req, agent),
    createdAt: new Date().toISOString(),
  };
  comment.replies.push(reply);
  const wasResolved = comment.resolved;
  // A follow-up from whoever resolved the thread (an agent noting one more
  // change) leaves it resolved; anyone else's reply reopens it. `reopen`
  // overrides either way. Threads resolved before resolvedBy was recorded
  // keep the old behavior: any reply reopens them.
  const reopen = typeof req.body.reopen === 'boolean'
    ? req.body.reopen
    : !comment.resolvedBy || comment.resolvedBy !== reply.author;
  if (reopen) markResolved(comment, false);
  if (replacement) applyReplacement(comment, replacement);
  writeComments(f.rel, data);
  recordEvent('replied', f, { commentId: comment.id, ...attributionOf(reply) });
  if (replacement) recordEvent('reattached', f, { commentId: comment.id, ...attributionOf(reply) });
  if (wasResolved && reopen) recordEvent('unresolved', f, { commentId: comment.id, ...attributionOf(reply) });
  res.json(reply);
});

// The common agent action is one transaction: report what changed and close
// the thread. Keeping it atomic prevents a successful reply followed by a
// failed resolve from leaving ambiguous review state.
router.post('/api/file/comments/:cid/complete', (req, res) => {
  const f = resolveFile(req.query.path);
  if (!f) return res.status(404).json({ error: 'not found' });
  if (!requireReadable(req, res, f.rel)) return;
  const { text, author, agent } = req.body || {};
  if (!text || typeof text !== 'string') return res.status(400).json({ error: 'text required' });
  const data = readComments(f.rel);
  const comment = data.comments.find((candidate) => candidate.id === req.params.cid);
  if (!comment || comment.deletedAt) return res.status(404).json({ error: 'comment not found' });
  const replacement = findReplacement(req, res, f, comment);
  if (replacement === false) return;
  const reply = {
    id: newId(),
    text,
    author: authorFrom(req, author),
    ...attributionFor(req, agent),
    createdAt: new Date().toISOString(),
  };
  comment.replies.push(reply);
  const wasResolved = comment.resolved;
  if (!wasResolved) markResolved(comment, true, reply.author);
  if (replacement) applyReplacement(comment, replacement);
  writeComments(f.rel, data);
  recordEvent('replied', f, { commentId: comment.id, ...attributionOf(reply) });
  if (replacement) recordEvent('reattached', f, { commentId: comment.id, ...attributionOf(reply) });
  if (!wasResolved) recordEvent('resolved', f, { commentId: comment.id, ...attributionOf(reply) });
  res.json({ path: f.doc, file: f.rel, reply, comment });
});

// COMMENT_TEXT_EDITS=off: the body must be exactly one of {resolved: bool},
// {anchor: {...}} or {deleted: false}. Returns the rejection code, or null.
function commentPatchRejection(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'patch_shape';
  if (Object.prototype.hasOwnProperty.call(body, 'text')) return 'text_edits_disabled';
  const keys = Object.keys(body);
  if (keys.length !== 1) return 'patch_shape';
  const value = body[keys[0]];
  if (keys[0] === 'resolved' && typeof value === 'boolean') return null;
  if (keys[0] === 'anchor' && value && typeof value === 'object' && !Array.isArray(value)) return null;
  if (keys[0] === 'deleted' && value === false) return null;
  return 'patch_shape';
}

router.patch('/api/file/comments/:cid', (req, res) => {
  // Checked before anything is looked up, assigned or written.
  if (!COMMENT_TEXT_EDITS) {
    const rejection = commentPatchRejection(req.body);
    if (rejection) return res.status(rejection === 'text_edits_disabled' ? 403 : 400).json({ error: rejection });
  }
  const f = resolveFile(req.query.path);
  if (!f) return res.status(404).json({ error: 'not found' });
  if (!requireReadable(req, res, f.rel)) return;
  const data = readComments(f.rel);
  const comment = data.comments.find((c) => c.id === req.params.cid);
  if (!comment) return res.status(404).json({ error: 'comment not found' });
  const restoring = req.body.deleted === false && !!comment.deletedAt;
  if (comment.deletedAt && !restoring) return res.status(404).json({ error: 'comment not found' });
  // Resolve, reopen, and reattach stay open to every reader.
  if ((typeof req.body.text === 'string' || restoring) && !requireCommentAuthor(req, res, f.rel, comment)) return;
  const wasResolved = comment.resolved;
  if (typeof req.body.resolved === 'boolean' && req.body.resolved !== wasResolved) {
    markResolved(comment, req.body.resolved, identityFor(req));
  }
  if (typeof req.body.text === 'string') comment.text = req.body.text;
  let reattached = false;
  if (restoring) {
    delete comment.deletedAt;
    delete comment.deletedBy;
  }
  if (req.body.anchor && typeof req.body.anchor === 'object') {
    const anchor = normalizeAnchor(req.body.anchor, f.kind);
    if (!anchor) return res.status(400).json({ error: 'invalid anchor' });
    comment.previousAnchors = comment.previousAnchors || [];
    comment.previousAnchors.push(comment.anchor);
    comment.anchor = anchor;
    reattached = true;
  }
  writeComments(f.rel, data);
  if (comment.resolved !== wasResolved) {
    recordEvent(comment.resolved ? 'resolved' : 'unresolved', f, {
      commentId: comment.id,
      ...eventBy(req),
    });
  }
  if (reattached) {
    recordEvent('reattached', f, { commentId: comment.id, ...eventBy(req) });
  }
  if (restoring) {
    recordEvent('restored', f, { commentId: comment.id, ...eventBy(req) });
  }
  res.json(comment);
});

router.delete('/api/file/comments/:cid', (req, res) => {
  const f = resolveFile(req.query.path);
  if (!f) return res.status(404).json({ error: 'not found' });
  if (!requireReadable(req, res, f.rel)) return;
  const data = readComments(f.rel);
  const removed = data.comments.find((c) => c.id === req.params.cid);
  if (!removed || removed.deletedAt) return res.status(404).json({ error: 'comment not found' });
  if (!requireCommentAuthor(req, res, f.rel, removed)) return;
  removed.deletedAt = new Date().toISOString();
  const deletedBy = identityFor(req);
  if (deletedBy) removed.deletedBy = deletedBy;
  writeComments(f.rel, data);
  recordEvent('deleted', f, { commentId: removed.id, ...eventBy(req) });
  res.json({ ok: true, comment: removed });
});

// The viewer reports which text anchors it found in the running page and
// which it didn't. Only for pages with scripts, where republishing can't
// decide (see reanchorComments), and only for the version the viewer loaded.
router.post('/api/file/anchor-status', requireUploads, (req, res) => {
  const f = resolveFile(req.query.path);
  if (!f) return res.status(404).json({ error: 'not found' });
  // Marking threads stale changes what every reader and agent sees, so it
  // takes the same right as changing the page, including owner-only mode.
  if (!requireMutable(req, res, f.rel)) return;
  const { modifiedAt, stale = [], live = [] } = req.body || {};
  const ids = (v) => Array.isArray(v) && v.every((id) => typeof id === 'string');
  if (typeof modifiedAt !== 'string' || !ids(stale) || !ids(live)) {
    return res.status(400).json({ error: 'modifiedAt (string), stale and live (arrays of comment ids) required' });
  }
  if (!isScripted(f)) return res.status(400).json({ error: 'anchor status is reported only for HTML pages with scripts' });
  if (modifiedAt !== fs.statSync(f.abs).mtime.toISOString()) {
    return res.status(409).json({ error: 'document changed since the viewer loaded it' });
  }
  const data = readComments(f.rel);
  const now = new Date().toISOString();
  let orphaned = 0;
  let restored = 0;
  for (const c of data.comments) {
    const anchor = c.anchor;
    if (c.deletedAt || !anchor || anchor.type === 'region' || typeof anchor.startIdx !== 'number') continue;
    if (stale.includes(c.id) && !anchor.stale) {
      anchor.stale = true;
      anchor.staleSince = now;
      orphaned++;
    } else if (live.includes(c.id) && anchor.stale) {
      delete anchor.stale;
      delete anchor.staleSince;
      restored++;
    }
  }
  if (orphaned || restored) writeComments(f.rel, data);
  if (orphaned) recordEvent('anchors_orphaned', f, { count: orphaned });
  res.json({ orphaned, restored });
});

// ----- Sharing -----
// Available regardless of UPLOADS_ENABLED (read-only deployments share too),
// but changing permissions always requires a verified identity — without an
// auth layer stamping TRUST_IDENTITY_HEADER, "private" would be theater.
router.get('/api/file/permissions', (req, res) => {
  const f = resolveFile(req.query.path);
  if (!f) return res.status(404).json({ error: 'not found' });
  if (!requireReadable(req, res, f.rel)) return;
  const p = readPerms()[f.rel];
  res.json({
    path: f.doc,
    file: f.rel,
    visibility: p ? p.visibility : 'everyone',
    owner: (p && p.owner) || null,
    sharedWith: (p && p.sharedWith) || [],
    mutations: ownerOnly(p) ? 'owner' : 'everyone',
  });
});

router.put('/api/file/permissions', (req, res) => {
  const f = resolveFile(req.query.path);
  if (!f) return res.status(404).json({ error: 'not found' });
  if (!requireReadable(req, res, f.rel)) return;
  const identity = identityFor(req);
  if (!identity) {
    return res.status(403).json({ error: 'sharing requires a verified identity (TRUST_IDENTITY_HEADER)' });
  }
  const perms = readPerms();
  const existing = perms[f.rel];
  if (existing && existing.owner && normIdentity(existing.owner) !== normIdentity(identity)) {
    return res.status(403).json({ error: 'only the owner can change sharing' });
  }
  const { visibility, sharedWith, mutations } = req.body || {};
  if (!VISIBILITIES.includes(visibility)) {
    return res.status(400).json({ error: `visibility must be one of ${VISIBILITIES.join(', ')}` });
  }
  if (mutations !== undefined && !MUTATIONS.includes(mutations)) {
    return res.status(400).json({ error: `mutations must be one of ${MUTATIONS.join(', ')}` });
  }
  const entry = { owner: (existing && existing.owner) || identity, visibility };
  // Omitting mutations keeps the doc's current mode.
  if ((mutations || (ownerOnly(existing) ? 'owner' : 'everyone')) === 'owner') entry.mutations = 'owner';
  if (visibility === 'shared') {
    if (!Array.isArray(sharedWith) || sharedWith.some((e) => typeof e !== 'string')) {
      return res.status(400).json({ error: 'sharedWith (array of identity strings) required for visibility "shared"' });
    }
    entry.sharedWith = [...new Set(sharedWith.map(normIdentity).filter(Boolean))].slice(0, SHARED_WITH_MAX);
  }
  perms[f.rel] = entry;
  writePerms(perms);
  audit(req, 'share', `${f.rel} visibility=${visibility} mutations=${entry.mutations || 'everyone'}`);
  recordEvent('shared', f, { author: identity, visibility, mutations: entry.mutations || 'everyone' });
  res.json({ path: f.doc, file: f.rel, ...entry, mutations: entry.mutations || 'everyone' });
});

function requireUploads(_req, res, next) {
  if (!UPLOADS_ENABLED) return res.status(403).json({ error: 'uploads are disabled (set UPLOADS_ENABLED=1)' });
  next();
}

function audit(req, action, detail) {
  // Counts mode keeps the fixed action name only: no path, size or identity.
  if (LOG_COUNTS) return writeLine(1, { audit: action });
  console.log(`[audit] ${action} ${detail} by=${identityFor(req) || 'anonymous'} from=${req.ip}`);
}

function decodedParam(req) {
  try {
    return decodeURIComponent(req.params[0]);
  } catch {
    return null;
  }
}

// Publish a file: raw body, path in the URL. Overwriting an existing path is
// the update flow — comment threads are keyed by that path and survive, which
// is the point of anchors that tolerate edits.
router.put(
  /^\/api\/upload\/(.+)$/,
  requireUploads,
  web.raw({ limit: UPLOAD_MAX_BYTES }),
  (req, res) => {
    const rel = decodedParam(req);
    if (rel === null) return res.status(400).json({ error: 'bad request' });
    const target = resolveUploadTarget(rel);
    if (!target) {
      return res.status(400).json({
        error: 'invalid upload path: must stay inside the served root, contain no hidden segments, and end in a supported extension (.html/.htm/.md/.markdown/.json/.jsonl/.pdf, an image type, .mp4, or .webm)',
      });
    }
    // The permissions entry outlives the file (like its comment store), so a
    // restricted path stays owner-only across delete/re-upload.
    if (!requireMutable(req, res, target.rel)) return;
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || '');
    if (!body.length) return res.status(400).json({ error: 'empty body' });
    const source = uploadSource(req);
    if (fs.existsSync(target.abs)) {
      const currentModifiedAt = fs.statSync(target.abs).mtime.toISOString();
      const lastWrite = knownLastWrite(readVersionIndex(target.rel), currentModifiedAt);
      const expectedModifiedAt = String(req.get('X-Document-Modified-At') || '').trim();
      const force = /^(1|true|yes)$/i.test(String(req.get('X-Upload-Force') || ''));
      // A CLI publisher with no record of this path (a fresh machine, or its
      // first publish over an existing page) must not replace an in-viewer edit.
      const unseenEdit = !expectedModifiedAt && !force && source === 'cli' && lastWrite?.source === 'editor';
      if ((expectedModifiedAt && expectedModifiedAt !== currentModifiedAt) || unseenEdit) {
        return res.status(409).json({
          error: unseenEdit ? 'document was edited in the viewer since this publisher last wrote it' : 'document changed since editing began',
          path: docPathFor(target.rel),
          file: target.rel,
          modifiedAt: currentModifiedAt,
          lastWrite,
          rawUrl: `${BASE_PATH}/raw/${encodePath(target.rel)}`,
        });
      }
    }
    const result = publishFile(req, res, target, body, source);
    if (result) res.json(result);
  }
);

const UPLOAD_SOURCES = new Set(['editor', 'cli', 'upload']);

// Where a write came from, as the client declares it: the viewer's editor,
// the CLI, or anything else (the Upload button, curl). Not a security
// boundary, only a label for the change feed and conflict messages.
function uploadSource(req) {
  const value = String(req.get('X-Upload-Source') || '').trim().toLowerCase();
  return UPLOAD_SOURCES.has(value) ? value : 'upload';
}

// Like authorFrom: a verified identity wins; otherwise the client's own name
// (URI-encoded, since header values are Latin-1 only), so anonymous
// deployments can still tell who overwrote what.
function uploadAuthor(req) {
  const identity = identityFor(req);
  if (identity || REQUIRE_IDENTITY) return identity || null;
  let claimed = '';
  try {
    claimed = decodeURIComponent(String(req.get('X-Upload-Author') || ''));
  } catch {}
  return claimed.trim().slice(0, 80) || null;
}

// Write body to target, first copying any file it replaces into the version
// store. Shared by uploads and version restores. Sends the error and returns
// null when a write fails.
function publishFile(req, res, target, body, source) {
  const updated = fs.existsSync(target.abs);
  const author = uploadAuthor(req);
  const by = { author, ...attributionFor(req) };
  const index = readVersionIndex(target.rel);
  // Each version is a full copy, so videos keep far fewer.
  const keep = fileKind(target.rel) === 'video' ? VIDEO_VERSIONS_KEEP : VERSIONS_KEEP;
  let version = null;
  if (updated && keep) {
    try {
      const stat = fs.statSync(target.abs);
      const modifiedAt = stat.mtime.toISOString();
      const prior = knownLastWrite(index, modifiedAt);
      const id = newId();
      version = {
        id,
        file: id + path.extname(target.rel),
        modifiedAt,
        bytes: stat.size,
        ...(prior ? attributionOf(prior) : {}),
        source: prior?.source || null,
        author: prior?.author || null,
        replacedAt: new Date().toISOString(),
        replacedBy: { source, ...by },
      };
      fs.mkdirSync(versionsDir(target.rel), { recursive: true });
      fs.copyFileSync(target.abs, path.join(versionsDir(target.rel), version.file));
    } catch (err) {
      sendWriteError(res, err, `the version history of ${target.rel} (in the comments directory)`);
      return null;
    }
  }
  try {
    fs.mkdirSync(path.dirname(target.abs), { recursive: true });
    writeFileAtomic(target.abs, body);
  } catch (err) {
    if (version) fs.rmSync(path.join(versionsDir(target.rel), version.file), { force: true });
    sendWriteError(res, err, target.rel);
    return null;
  }
  const modifiedAt = fs.statSync(target.abs).mtime.toISOString();
  if (version) index.versions.push(version);
  // Oldest first; trimmed only after the new content is safely written.
  for (const old of index.versions.splice(0, Math.max(0, index.versions.length - keep))) {
    fs.rmSync(path.join(versionsDir(target.rel), old.file), { force: true });
  }
  index.lastWrite = { at: new Date().toISOString(), modifiedAt, source, ...by };
  try {
    writeVersionIndex(target.rel, index);
  } catch (e) {
    if (LOG_COUNTS) countError('version_index_write');
    else console.error(`[versions] failed to record ${target.rel}: ${e.message}`);
  }
  const published = resolveFile(target.rel);
  const anchorOutcomes = published ? reanchorComments(published) : { rewritten: 0, orphaned: 0, fuzzy: 0 };
  // First identified upload of a path claims ownership at the configured
  // default visibility; an existing entry is never re-stamped.
  const identity = identityFor(req);
  let visibility = 'everyone';
  let mutations = 'everyone';
  {
    const perms = readPerms();
    if (identity && !perms[target.rel]) {
      perms[target.rel] = { owner: identity, visibility: DEFAULT_VISIBILITY };
      if (DEFAULT_MUTATIONS === 'owner') perms[target.rel].mutations = 'owner';
      writePerms(perms);
    }
    if (perms[target.rel]) visibility = perms[target.rel].visibility;
    if (ownerOnly(perms[target.rel])) mutations = 'owner';
  }
  audit(req, updated ? 'update' : 'upload', `${target.rel} ${body.length}b source=${source}`);
  const doc = docPathFor(target.rel);
  recordEvent('uploaded', { doc, rel: target.rel }, {
    ...by,
    author: author || undefined,
    source,
    bytes: body.length,
    updated,
    previousVersion: version ? version.id : undefined,
  });
  if (anchorOutcomes.rewritten) {
    recordEvent('anchors_rewritten', { doc, rel: target.rel }, {
      count: anchorOutcomes.rewritten,
      fuzzy: anchorOutcomes.fuzzy,
    });
  }
  if (anchorOutcomes.orphaned) {
    recordEvent('anchors_orphaned', { doc, rel: target.rel }, { count: anchorOutcomes.orphaned });
  }
  return {
    path: doc,
    file: target.rel,
    bytes: body.length,
    updated,
    visibility,
    mutations,
    modifiedAt,
    source,
    previousVersion: version ? version.id : null,
    ...sandboxedFilesWarning(target, body),
  };
}

// A page with scripts runs with no origin, so behind a sign-in proxy that
// uses cookies, files it loads from this site arrive without the sign-in and
// fail. Tell the publisher which ones, while they can still inline them.
function sandboxedFilesWarning(target, body) {
  if (PAGE_SCRIPTS || fileKind(target.rel) !== 'html') return {};
  const html = body.toString('utf8');
  if (!/<script\b/i.test(html)) return {};
  const files = siteFilesLoaded(html);
  if (!files.length) return {};
  return {
    localFiles: files,
    warning: 'This page has scripts, so it runs sealed off from the reader\'s sign-in. Behind a sign-in proxy that uses cookies, files it loads from this site will not load. Put them inside the page: inline the CSS and JavaScript, and use inline SVG or data: URLs for images. Libraries from public CDNs are fine.',
  };
}

const LOADING_TAG = /<(?:script|img|link|source|video|audio|iframe|embed|object|input)\b/gi;
const LOAD_ATTR = /\s(?:src|href|data|poster)\s*=\s*/gi;
const UNQUOTED = /[^\s>]*/y;

// URLs on this site that a page's tags load, at most 10. Each tag and each
// attribute value is read once, so the scan stays linear in the page size.
function siteFilesLoaded(html) {
  const files = new Set();
  LOADING_TAG.lastIndex = 0;
  let m;
  while (files.size < 10 && (m = LOADING_TAG.exec(html))) {
    const end = html.indexOf('>', m.index);
    if (end === -1) break;
    const tag = html.slice(m.index, end);
    LOADING_TAG.lastIndex = end + 1;
    if (/^<input\b/i.test(tag) && !/\stype\s*=\s*["']?image/i.test(tag)) continue;
    LOAD_ATTR.lastIndex = 0;
    while (LOAD_ATTR.exec(tag)) {
      let from = LOAD_ATTR.lastIndex;
      const quote = tag[from] === '"' || tag[from] === "'" ? tag[from++] : null;
      UNQUOTED.lastIndex = from;
      const to = quote ? tag.indexOf(quote, from) : from + UNQUOTED.exec(tag)[0].length;
      if (to === -1) break;
      LOAD_ATTR.lastIndex = to + 1;
      const url = tag.slice(from, to).trim();
      // Another scheme (https:, data:), another host (//cdn), or a fragment.
      if (url && !/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(url)) files.add(url);
    }
  }
  return [...files];
}

// Versions a file's uploads replaced, newest first, with the last recorded
// write. Readable by anyone who can read the document.
router.get('/api/file/versions', (req, res) => {
  const f = resolveFile(req.query.path);
  if (!f) return res.status(404).json({ error: 'not found' });
  if (!requireReadable(req, res, f.rel)) return;
  const index = readVersionIndex(f.rel);
  const modifiedAt = fs.statSync(f.abs).mtime.toISOString();
  res.json({
    path: f.doc,
    file: f.rel,
    modifiedAt,
    lastWrite: knownLastWrite(index, modifiedAt),
    versions: [...index.versions].reverse().map(({ file, ...version }) => version),
  });
});

function findVersion(f, id) {
  const version = readVersionIndex(f.rel).versions.find((v) => v.id === id);
  if (!version) return null;
  const abs = path.join(versionsDir(f.rel), version.file);
  return fs.existsSync(abs) ? { ...version, abs } : null;
}

router.get('/api/file/versions/:vid/raw', (req, res) => {
  const f = resolveFile(req.query.path);
  if (!f) return res.status(404).json({ error: 'not found' });
  if (!requireReadable(req, res, f.rel)) return;
  const version = findVersion(f, req.params.vid);
  if (!version) return res.status(404).json({ error: 'version not found' });
  sandboxPage(res, f.rel);
  res.type(path.extname(f.rel)).send(fs.readFileSync(version.abs));
});

// Restoring is itself an upload: the current content becomes a version too,
// so a restore can be undone the same way.
router.post('/api/file/versions/:vid/restore', requireUploads, (req, res) => {
  const f = resolveFile(req.query.path);
  if (!f) return res.status(404).json({ error: 'not found' });
  if (!requireMutable(req, res, f.rel)) return;
  const version = findVersion(f, req.params.vid);
  if (!version) return res.status(404).json({ error: 'version not found' });
  const result = publishFile(req, res, f, fs.readFileSync(version.abs), 'restore');
  if (result) res.json({ ...result, restored: version.id });
});

// Deleting a file keeps its comment store: re-uploading the same path
// restores the threads.
router.delete(/^\/api\/upload\/(.+)$/, requireUploads, (req, res) => {
  const rel = decodedParam(req);
  if (rel === null) return res.status(400).json({ error: 'bad request' });
  const f = resolveFile(rel);
  if (!f) return res.status(404).json({ error: 'not found' });
  if (!requireMutable(req, res, f.rel)) return;
  fs.unlinkSync(f.abs);
  audit(req, 'delete', f.rel);
  recordEvent('removed', f, { ...eventBy(req) });
  res.json({ ok: true, path: f.doc, file: f.rel });
});

// Validate a destination directory path (for folder renames): inside the
// root, no hidden segments — same rules as upload targets minus the file-kind
// requirement.
function resolveDirTarget(relPath) {
  if (typeof relPath !== 'string' || !relPath) return null;
  if (path.isAbsolute(relPath) || relPath.includes('\0')) return null;
  let norm = path.posix.normalize(relPath.replace(/\\/g, '/'));
  if (norm.startsWith('..') || norm.includes('/../') || norm === '.') return null;
  norm = onDiskRel(norm);
  if (norm === null) return null;
  if (norm.split('/').some((seg) => !seg || seg.startsWith('.') || seg === 'node_modules')) return null;
  const abs = path.resolve(ROOT, norm);
  if (abs === ROOT || !abs.startsWith(ROOT + path.sep)) return null;
  if (inCommentsDir(abs) || parentIsFile(abs)) return null;
  // A folder that holds the comment store (a custom COMMENTS_DIR inside the
  // root) must never be moved or replaced: that would take every comment,
  // permission, and site record with it.
  if (COMMENTS_DIR.startsWith(abs + path.sep)) return null;
  return { abs, rel: norm };
}

function migrateFileMeta(oldRel, newRel, archived, perms) {
  const oldComments = commentsFile(oldRel);
  if (fs.existsSync(oldComments)) {
    const data = readComments(oldRel);
    writeComments(newRel, data);
    fs.unlinkSync(oldComments);
  }
  if (archived.delete(oldRel)) archived.add(newRel);
  if (perms[oldRel]) {
    // Copy rather than move: change-feed events recorded under the old
    // filename stay filtered for non-readers, and the vacated path keeps its
    // owner (so it can't be re-claimed by someone else), same as a delete.
    perms[newRel] = perms[oldRel];
  }
  migrateAgentJobs(oldRel, newRel);
}

function listSupportedFiles(absDir, relDir) {
  const out = [];
  for (const e of fs.readdirSync(absDir, { withFileTypes: true })) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    if (inCommentsDir(path.join(absDir, e.name))) continue;
    const rel = `${relDir}/${e.name}`;
    if (e.isDirectory()) out.push(...listSupportedFiles(path.join(absDir, e.name), rel));
    else if (e.isFile() && fileKind(e.name)) out.push(rel);
  }
  return out;
}

// Rename/move a file or folder. Comment stores are keyed by relative path, so
// they migrate with the move, and the old doc path gets a tombstone so links
// shared before the rename redirect to the new location.
router.post('/api/move', requireUploads, (req, res) => {
  const { from, to } = req.body || {};
  if (typeof from !== 'string' || typeof to !== 'string' || !from || !to) {
    return res.status(400).json({ error: 'from and to required' });
  }
  const who = eventBy(req);
  const archived = readArchived();
  const perms = readPerms();

  const f = resolveFile(from);
  if (f) {
    if (!requireMutable(req, res, f.rel)) return;
    const target = resolveUploadTarget(to);
    if (!target) {
      return res.status(400).json({ error: 'invalid destination: must stay inside the served root, contain no hidden segments, and end in a supported extension' });
    }
    if (fs.existsSync(target.abs)) return res.status(409).json({ error: 'destination already exists' });
    // A deleted file's permissions entry outlives it, so moving onto that path
    // needs the same rights as re-uploading there.
    if (!requireMutable(req, res, target.rel)) return;
    fs.mkdirSync(path.dirname(target.abs), { recursive: true });
    fs.renameSync(f.abs, target.abs);
    migrateFileMeta(f.rel, target.rel, archived, perms);
    writeArchived(archived);
    writePerms(perms);
    const newDoc = docPathFor(target.rel);
    if (newDoc !== f.doc) recordMove(f.doc, newDoc);
    audit(req, 'move', `${f.rel} -> ${target.rel}`);
    recordEvent('moved', { doc: newDoc, rel: target.rel }, { from: f.doc, ...who });
    return res.json({ path: newDoc, file: target.rel, from: f.doc });
  }

  // Folder move: every descendant migrates its comment store, archive flag,
  // and tombstone.
  const src = resolveDirTarget(from);
  if (!src || !fs.existsSync(src.abs) || !fs.statSync(src.abs).isDirectory()) {
    return res.status(404).json({ error: 'not found' });
  }
  const dst = resolveDirTarget(to);
  if (!dst) {
    return res.status(400).json({ error: 'invalid destination: must stay inside the served root and contain no hidden segments' });
  }
  if (fs.existsSync(dst.abs)) return res.status(409).json({ error: 'destination already exists' });
  if ((dst.rel + '/').startsWith(src.rel + '/')) {
    return res.status(400).json({ error: 'cannot move a folder into itself' });
  }
  const oldDocs = new Map(listSupportedFiles(src.abs, src.rel).map((rel) => [rel, docPathFor(rel)]));
  // A folder move relocates every descendant, so it needs mutate rights on
  // all of them — one restricted doc owned by someone else blocks the move.
  const identity = identityFor(req);
  if ([...oldDocs.keys()].some((rel) => !canMutateRel(rel, identity, perms))) {
    return res.status(403).json({ error: 'folder contains restricted files only their owner can move' });
  }
  // Each destination path may still hold a deleted file's permissions entry.
  const newRels = [...oldDocs.keys()].map((rel) => dst.rel + rel.slice(src.rel.length));
  if (newRels.some((rel) => !canReadRel(rel, identity, perms))) return res.status(404).json({ error: 'not found' });
  if (newRels.some((rel) => !canMutateRel(rel, identity, perms))) {
    return res.status(403).json({ error: 'destination contains paths only their owner can write' });
  }
  fs.mkdirSync(path.dirname(dst.abs), { recursive: true });
  fs.renameSync(src.abs, dst.abs);
  for (const [oldRel, oldDoc] of oldDocs) {
    const newRel = dst.rel + oldRel.slice(src.rel.length);
    migrateFileMeta(oldRel, newRel, archived, perms);
    const newDoc = docPathFor(newRel);
    if (newDoc !== oldDoc) recordMove(oldDoc, newDoc);
  }
  writeArchived(archived);
  writePerms(perms);
  audit(req, 'move', `${src.rel}/ -> ${dst.rel}/`);
  recordEvent('moved', { doc: dst.rel, rel: dst.rel }, { from: src.rel, folder: true, ...who });
  res.json({ path: dst.rel, from: src.rel, folder: true });
});

// Archive / unarchive a file. A flag, not a move — the path, shared links,
// and comments are untouched; the tree reports archived:true and the UI
// hides it behind a "Show archived" toggle.
router.post('/api/archive', requireUploads, (req, res) => {
  const f = resolveFile(req.query.path);
  if (!f) return res.status(404).json({ error: 'not found' });
  if (!requireMutable(req, res, f.rel)) return;
  const flag = (req.body || {}).archived;
  if (typeof flag !== 'boolean') return res.status(400).json({ error: 'archived (boolean) required' });
  const archived = readArchived();
  if (flag) archived.add(f.rel);
  else archived.delete(f.rel);
  writeArchived(archived);
  audit(req, flag ? 'archive' : 'unarchive', f.rel);
  recordEvent(flag ? 'archived' : 'unarchived', f, { ...eventBy(req) });
  res.json({ path: f.doc, file: f.rel, archived: flag });
});

router.get(/^\/raw\/(.+)$/, (req, res, next) => {
  let rel;
  try {
    rel = decodeURIComponent(req.params[0]);
  } catch {
    return res.status(400).send('bad request');
  }
  // Uploaded scripts are served same-origin; refusing service worker script
  // fetches keeps one from installing itself over /raw/ and outliving its page.
  if (req.get('Service-Worker')) return res.status(403).send('service workers are not served');
  const f = resolveAsset(rel);
  if (!f) return res.status(404).send('not found');
  // /raw/ also serves sibling assets (css, fonts) that aren't docs and carry
  // no permissions; anything that IS a doc kind gets the same gate as the
  // rest of the API so restricted pages can't be fetched by real filename.
  if (fileKind(f.rel) && !canRead(req, f.rel)) return res.status(404).send('not found');
  // sendFile keeps a Cache-Control that is already set.
  if (NO_CACHE_PATHS.has(f.rel)) {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
  }
  if (req.query['hc-frame'] !== undefined && !PAGE_SCRIPTS && isScripted({ kind: fileKind(f.rel), abs: f.abs })) {
    res.set('Content-Security-Policy', FRAME_CSP);
    res.set('Cache-Control', 'no-store');
    return res.type('text/html; charset=utf-8').send(framedPage(fs.readFileSync(f.abs, 'utf8')));
  }
  // Every file, not just doc kinds: an .xml or .xhtml asset runs script too.
  sandboxPage(res, f.rel);
  if (LOG_COUNTS) return sendFileCounted(req, res, next, f.abs, req.query.download === '1' ? path.basename(f.rel) : null);
  if (req.query.download === '1') return res.download(f.abs, path.basename(f.rel));
  res.sendFile(f.abs);
});

// Counts mode: a send failure reaches the error boundary as a fresh error
// carrying only a code, never the original message (which names the file).
// A client that went away needs no answer and no count.
function sendFileCounted(req, res, next, abs, downloadName) {
  const done = (err) => {
    if (!err) return;
    if (err.code === 'ECONNABORTED' || err.syscall === 'write') return res.destroy();
    next(Object.assign(new Error('send_file'), { code: 'send_file', status: err.status === 404 ? 404 : 500 }));
  };
  if (downloadName) res.download(abs, downloadName, done);
  else res.sendFile(abs, done);
}

// Text formats rendered as standalone HTML pages (what the viewer's iframe loads).
router.get(/^\/render\/(.+)$/, (req, res) => {
  let rel;
  try {
    rel = decodeURIComponent(req.params[0]);
  } catch {
    return res.status(400).send('bad request');
  }
  const f = resolveFile(rel);
  if (!f || !['markdown', 'json'].includes(f.kind)) return res.status(404).send('not found');
  if (!canRead(req, f.rel)) return res.status(404).send('not found');
  sandboxPage(res, f.rel);
  res.type('text/html; charset=utf-8').send(f.kind === 'markdown' ? markdownDocument(f) : jsonDocument(f));
});

// Includes PDF.js, vendored under public/vendor/pdfjs so PDF review works
// offline and under BASE_PATH.
router.use(web.serveStatic(path.join(__dirname, 'public')));

// Viewer. Files are addressed by extension-free doc path (/v/docs/spec);
// addressing by real path redirects to the canonical extension-free URL.
router.get(/^\/v\/(.+)$/, (req, res) => {
  let rel;
  try {
    rel = decodeURIComponent(req.params[0]);
  } catch {
    return res.status(400).send('bad request');
  }
  const f = resolveFile(rel);
  if (!f) {
    // Renamed? Follow the tombstone so links shared before a rename keep
    // working.
    const dest = readTombstones()[rel];
    if (dest && resolveFile(dest)) {
      return res.redirect(`${BASE_PATH}/v/${encodePath(dest)}${keepQuery(req)}`);
    }
    return res.status(404).send('File not found');
  }
  if (!canRead(req, f.rel)) return res.status(404).send('File not found');
  if (rel !== f.doc) return res.redirect(`${BASE_PATH}/v/${encodePath(f.doc)}${keepQuery(req)}`);
  res.type('text/html; charset=utf-8').send(pageHtml('viewer.html'));
});

// Legacy /v?path=... links redirect to the extension-free form.
router.get('/v', (req, res) => {
  const f = resolveFile(req.query.path);
  if (!f || !canRead(req, f.rel)) return res.status(404).send('File not found');
  res.redirect(`${BASE_PATH}/v/${encodePath(f.doc)}${keepQuery(req, ['path'])}`);
});

router.get('/new', (_req, res) => {
  res.type('text/html; charset=utf-8').send(pageHtml('new.html'));
});

router.get('/', (_req, res) => {
  res.type('text/html; charset=utf-8').send(pageHtml('index.html'));
});

// Health stays at the root even when the app is mounted under BASE_PATH, so
// container healthchecks and Kubernetes probes don't depend on the prefix
// (it also exists under the prefix via the router).
app.get('/health', healthHandler);
if (BASE_PATH) {
  app.get('/', (_req, res) => res.redirect(`${BASE_PATH}/`));
}
app.use(BASE_PATH || '/', router);

// Map any error to a fixed code and status. Body-reading errors carry a
// string `type`; other 4xx errors, such as an undecodable URL parameter, are
// the client's too.
function errorCode(err) {
  const status = Number(err.status) || 500;
  if (err.code === 'send_file') return { code: 'send_file', status };
  if (err.type === 'entity.too.large') return { code: 'body_too_large', status: 413 };
  if (status >= 500 || status < 400) return { code: 'internal', status: 500 };
  return { code: typeof err.type === 'string' ? 'body_parse' : 'bad_request', status: 400 };
}

if (LOG_COUNTS) {
  // The terminal error boundary, after every parser and route. It never calls
  // next(err): the final handler would print the error and its stack.
  app.use((err, req, res, _next) => {
    const { code, status } = errorCode(err);
    countError(code);
    if (res.headersSent) return res.destroy();
    res.status(status).json({ error: code });
  });
} else {
  // Body size rejections come back as JSON like every other API error.
  app.use((err, req, res, next) => {
    if (err && err.type === 'entity.too.large') {
      return res.status(413).json({ error: `body too large (limit ${UPLOAD_MAX_BYTES} bytes for uploads)` });
    }
    next(err);
  });
}

if (require.main === module) {
  app.listen(PORT, HOST, () => {
    if (LOG_COUNTS) return writeLine(1, { info: 'listening' });
    console.log(`html-comments serving ${ROOT}`);
    console.log(`→ http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}${BASE_PATH ? BASE_PATH + '/' : ''}`);
  });
}

module.exports = {
  app, resolveFile, docPathFor, BASE_PATH, flushErrorCounts, extractTitle, extractMarkdownTitle, htmlBodyText,
};
