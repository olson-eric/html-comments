#!/usr/bin/env node
const web = require('./lib/http.js');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { renderMarkdown } = require('./public/markdown.js');
const { resolveAnchor } = require('./public/anchor-resolver.js');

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
  HOME_SLUG_SEPARATOR   _ or -: joins the words of a signed-in user's suggested
                        home folder, eric.olson@corp.com → eric_olson or eric-olson (default: _)
  REQUIRE_IDENTITY      Set to 1 to reject (401) every request without one valid
                        email in TRUST_IDENTITY_HEADER, except GET /health (default: 0)
  COMMENT_TEXT_EDITS    Set to off to reject comment PATCH bodies that are not exactly
                        one of resolve/reopen, restore, or reattach (default: on)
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
const ROOT = path.resolve(argv[0] || process.env.HTML_DIR || './html');
const COMMENTS_DIR = path.resolve(process.env.COMMENTS_DIR || path.join(ROOT, '.html-comments'));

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
const isRawUpload = (req) => req.method === 'PUT' && /\/api\/(upload|blobs)\//.test(req.path);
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
  const tryRel = (rel) => {
    const abs = path.resolve(ROOT, rel);
    if (abs !== ROOT && !abs.startsWith(ROOT + path.sep)) return null;
    if (inCommentsDir(abs)) return null;
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null;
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
  const norm = path.posix.normalize(relPath.replace(/\\/g, '/'));
  if (norm.startsWith('..') || norm.includes('/../')) return null;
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
  const norm = path.posix.normalize(relPath.replace(/\\/g, '/'));
  if (norm.startsWith('..') || norm.includes('/../')) return null;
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
      if (loadSites()[childRel]) sub.site = true;
      if (sub.children.length) children.push(sub);
    } else if (e.isFile() && fileKind(e.name)) {
      if (siteOf(childRel) && !isSitePage(childRel)) continue;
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
      const p = perms[permKey(childRel, perms)];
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
function htmlBodyText(html) {
  const body = /<body\b[^>]*>([\s\S]*?)<\/body\s*>/i.exec(html);
  let source = body ? body[1] : html.replace(/<head\b[^>]*>[\s\S]*?<\/head\s*>/gi, '');
  source = source.replace(/<!--[\s\S]*?-->|<![^>]*>|<[^>]*>/g, '');
  return decodeHtmlEntities(source);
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

// Sites: folders published as one unit (see the Sites routes). Keyed by
// folder path: { revision, files: { "<path in site>": { sha256, size } },
// publishedAt, author, source, versions }. Read on every permission check,
// so it is cached until the file changes.
const SITES_FILE = path.join(COMMENTS_DIR, 'sites.json');
let sitesCache = { mtimeMs: -1, sites: {} };

function loadSites() {
  let mtimeMs = 0;
  try {
    mtimeMs = fs.statSync(SITES_FILE).mtimeMs;
  } catch {}
  if (mtimeMs !== sitesCache.mtimeMs) {
    let sites = {};
    try {
      sites = JSON.parse(fs.readFileSync(SITES_FILE, 'utf8')).sites || {};
    } catch {}
    sitesCache = { mtimeMs, sites };
  }
  return sitesCache.sites;
}

// A copy the caller may change and pass to writeSites.
function readSites() {
  return structuredClone(loadSites());
}

function writeSites(sites) {
  writeJsonAtomic(SITES_FILE, { sites });
  sitesCache = { mtimeMs: -1, sites: {} };
}

// The site folder a relative path lies in, or null.
function siteOf(rel, sites = loadSites()) {
  return Object.keys(sites).find((s) => rel === s || rel.startsWith(s + '/')) || null;
}

// In a site only HTML files are pages (in the tree, with comments); the rest
// are assets the pages load.
const isSitePage = (rel) => /\.html?$/i.test(rel);

// A site has one permissions entry, keyed by its folder with a trailing
// slash, which every page and asset in it shares. Everything else is keyed by
// its own filename.
//
// A folder entry outlives its site, like a file's entry outlives the file:
// after a site is deleted or moved away, its kept entry still covers every
// path under the folder, so nobody else can re-upload there and read the
// kept comments. The nearest covering folder entry wins.
function permKey(rel, perms = readPerms()) {
  const site = siteOf(rel);
  if (site) return `${site}/`;
  const parts = rel.replace(/\/+$/, '').split('/');
  for (let i = parts.length; i > 0; i--) {
    const key = `${parts.slice(0, i).join('/')}/`;
    if (perms[key]) return key;
  }
  return rel;
}

function canReadRel(rel, identity, perms = readPerms()) {
  const p = perms[permKey(rel, perms)];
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
  return entryMutable(perms[permKey(rel, perms)], identity);
}

function entryMutable(p, identity) {
  if (!p || (p.visibility === 'everyone' && !ownerOnly(p))) return true;
  return !!identity && normIdentity(p.owner) === normIdentity(identity);
}

// Whether writing a folder at rel (a site publish or a folder move's
// destination) would take over an entry someone else owns: a file or site
// there now, or one deleted with its comments and permissions kept.
function folderClaimed(rel, identity, perms = readPerms()) {
  return Object.keys(perms).some((key) => (key === `${rel}/` || key.startsWith(`${rel}/`)) && !entryMutable(perms[key], identity));
}

// In owner-only mode, a comment's text, deletion, and restoration belong to its
// author alone, not even the doc owner. The author is compared against the
// verified identity: authorFrom stamps that identity on every identified
// comment, and a request without one can never match.
function requireCommentAuthor(req, res, rel, comment) {
  if (!ownerOnly(readPerms()[permKey(rel)])) return true;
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

// Pages and assets of a site change only by republishing the whole site, so
// the next publish can't silently undo a one-file change.
function refuseSiteFile(res, rel) {
  const site = siteOf(rel);
  if (!site) return false;
  res.status(409).json({ error: `${rel} is part of the site ${site}; republish the site instead`, code: 'SITE_FILE', site });
  return true;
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

function recordCompleted(job, author) {
  recordEvent('completed', { doc: job.path, rel: job.file }, {
    author,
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

function extractTitle(html) {
  const m = /<title[^>]*>([^<]+)<\/title>/i.exec(html);
  return m ? m[1].trim() : null;
}

function extractMarkdownTitle(md) {
  const m = /^#{1,6}\s+(.+?)\s*#*\s*$/m.exec(md);
  return m ? m[1].trim() : null;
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
    identity: user ? { user, home: homeSlugFor(user) } : null,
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
  recordCompleted(job, eventAuthor(req));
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
    author: eventAuthor(req),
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
  const p = readPerms()[permKey(f.rel)];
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
    // Site pages are build output: edit the source and republish instead.
    editable: UPLOADS_ENABLED && ['html', 'markdown'].includes(f.kind) && !siteOf(f.rel) && canMutateRel(f.rel, identityFor(req)),
    site: siteOf(f.rel) || undefined,
    scripted: isScripted(f) || undefined,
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
  const { anchor, text, author, question } = req.body || {};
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
    // A question asks the agent for an answer in a reply, not an edit.
    ...(question ? { question: true } : {}),
    resolved: false,
    createdAt: new Date().toISOString(),
    replies: [],
  };
  data.comments.push(comment);
  writeComments(f.rel, data);
  recordEvent('created', f, { commentId: comment.id, author: comment.author });
  res.json(comment);
});

// resolvedBy decides whether a later reply reopens the thread.
function markResolved(comment, resolved, by = null) {
  comment.resolved = resolved;
  if (resolved && by) comment.resolvedBy = by;
  else delete comment.resolvedBy;
}

router.post('/api/file/comments/:cid/replies', (req, res) => {
  const f = resolveFile(req.query.path);
  if (!f) return res.status(404).json({ error: 'not found' });
  if (!requireReadable(req, res, f.rel)) return;
  const { text, author } = req.body || {};
  if (!text) return res.status(400).json({ error: 'text required' });
  const data = readComments(f.rel);
  const comment = data.comments.find((c) => c.id === req.params.cid);
  if (!comment || comment.deletedAt) return res.status(404).json({ error: 'comment not found' });
  const reply = {
    id: newId(),
    text,
    author: authorFrom(req, author),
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
  writeComments(f.rel, data);
  recordEvent('replied', f, { commentId: comment.id, author: reply.author });
  if (wasResolved && reopen) recordEvent('unresolved', f, { commentId: comment.id, author: reply.author });
  res.json(reply);
});

// The common agent action is one transaction: report what changed and close
// the thread. Keeping it atomic prevents a successful reply followed by a
// failed resolve from leaving ambiguous review state.
router.post('/api/file/comments/:cid/complete', (req, res) => {
  const f = resolveFile(req.query.path);
  if (!f) return res.status(404).json({ error: 'not found' });
  if (!requireReadable(req, res, f.rel)) return;
  const { text, author } = req.body || {};
  if (!text || typeof text !== 'string') return res.status(400).json({ error: 'text required' });
  const data = readComments(f.rel);
  const comment = data.comments.find((candidate) => candidate.id === req.params.cid);
  if (!comment || comment.deletedAt) return res.status(404).json({ error: 'comment not found' });
  const reply = {
    id: newId(),
    text,
    author: authorFrom(req, author),
    createdAt: new Date().toISOString(),
  };
  comment.replies.push(reply);
  const wasResolved = comment.resolved;
  if (!wasResolved) markResolved(comment, true, reply.author);
  writeComments(f.rel, data);
  recordEvent('replied', f, { commentId: comment.id, author: reply.author });
  if (!wasResolved) recordEvent('resolved', f, { commentId: comment.id, author: reply.author });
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
      author: eventAuthor(req),
    });
  }
  if (reattached) {
    recordEvent('reattached', f, { commentId: comment.id, author: eventAuthor(req) });
  }
  if (restoring) {
    recordEvent('restored', f, { commentId: comment.id, author: eventAuthor(req) });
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
  recordEvent('deleted', f, { commentId: removed.id, author: eventAuthor(req) });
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
  // A site page reports, and changes, its site's entry.
  const p = readPerms()[permKey(f.rel)];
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
  const key = permKey(f.rel);
  const existing = perms[key];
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
  perms[key] = entry;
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
    if (refuseSiteFile(res, target.rel)) return;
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
        source: prior?.source || null,
        author: prior?.author || null,
        replacedAt: new Date().toISOString(),
        replacedBy: { source, author },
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
  index.lastWrite = { at: new Date().toISOString(), modifiedAt, source, author };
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
  };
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
  res.type(path.extname(f.rel)).send(fs.readFileSync(version.abs));
});

// Restoring is itself an upload: the current content becomes a version too,
// so a restore can be undone the same way.
router.post('/api/file/versions/:vid/restore', requireUploads, (req, res) => {
  const f = resolveFile(req.query.path);
  if (!f) return res.status(404).json({ error: 'not found' });
  if (!requireMutable(req, res, f.rel)) return;
  if (refuseSiteFile(res, f.rel)) return;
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
  if (refuseSiteFile(res, f.rel)) return;
  fs.unlinkSync(f.abs);
  audit(req, 'delete', f.rel);
  recordEvent('removed', f, { author: eventAuthor(req) });
  res.json({ ok: true, path: f.doc, file: f.rel });
});

// Validate a destination directory path (for folder renames): inside the
// root, no hidden segments — same rules as upload targets minus the file-kind
// requirement.
function resolveDirTarget(relPath) {
  if (typeof relPath !== 'string' || !relPath) return null;
  if (path.isAbsolute(relPath) || relPath.includes('\0')) return null;
  const norm = path.posix.normalize(relPath.replace(/\\/g, '/'));
  if (norm.startsWith('..') || norm.includes('/../') || norm === '.') return null;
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
  const who = eventAuthor(req);
  const archived = readArchived();
  const perms = readPerms();

  const f = resolveFile(from);
  if (f) {
    if (!requireMutable(req, res, f.rel)) return;
    if (refuseSiteFile(res, f.rel)) return;
    const target = resolveUploadTarget(to);
    if (!target) {
      return res.status(400).json({ error: 'invalid destination: must stay inside the served root, contain no hidden segments, and end in a supported extension' });
    }
    if (refuseSiteFile(res, target.rel)) return;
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
    recordEvent('moved', { doc: newDoc, rel: target.rel }, { from: f.doc, author: who });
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
  // A whole site moves like any folder; a folder inside one doesn't, and
  // nothing moves into one.
  const sites = readSites();
  if (siteOf(src.rel, sites) && !sites[src.rel]) return refuseSiteFile(res, src.rel);
  if (refuseSiteFile(res, dst.rel)) return;
  if (folderClaimed(dst.rel, identityFor(req), perms)) {
    return res.status(403).json({ error: 'destination holds restricted files, present or deleted, only their owner can replace' });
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
  // Sites at or under the folder keep their record and permissions entry,
  // which is copied like a file's so the old path stays claimed.
  for (const site of Object.keys(sites)) {
    if (site !== src.rel && !site.startsWith(src.rel + '/')) continue;
    const moved = dst.rel + site.slice(src.rel.length);
    sites[moved] = sites[site];
    delete sites[site];
    if (perms[`${site}/`]) perms[`${moved}/`] = perms[`${site}/`];
  }
  writeSites(sites);
  writeArchived(archived);
  writePerms(perms);
  audit(req, 'move', `${src.rel}/ -> ${dst.rel}/`);
  recordEvent('moved', { doc: dst.rel, rel: dst.rel }, { from: src.rel, folder: true, author: who });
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
  // A site is archived as a whole: every page goes with the one named.
  const site = siteOf(f.rel);
  const rels = site ? sitePages(site).map((page) => `${site}/${page}`) : [f.rel];
  for (const rel of rels) {
    if (flag) archived.add(rel);
    else archived.delete(rel);
  }
  writeArchived(archived);
  audit(req, flag ? 'archive' : 'unarchive', f.rel);
  recordEvent(flag ? 'archived' : 'unarchived', f, { author: eventAuthor(req) });
  res.json({ path: f.doc, file: f.rel, archived: flag });
});

// ----- Sites -----
// A site is a folder published as one unit, such as a build's index.html with
// its CSS and JS bundles. A client uploads file contents as blobs addressed by
// their SHA-256 (skipping ones the server already has), then publishes a
// manifest of path -> hash. The server builds the folder in a hidden staging
// directory and swaps it in, so a reader never sees half a build, and files
// left out of the manifest are removed. Blobs double as the version store: a
// site version is a manifest.
const BLOBS_DIR = path.join(COMMENTS_DIR, 'blobs');
const SHA256_RE = /^[0-9a-f]{64}$/;
const SITE_MAX_FILES = 5000;
// Uploaded blobs no manifest uses yet stay this long, so a publish in
// progress can still reference them.
const BLOB_GRACE_MS = 60 * 60 * 1000;
const bytesEnv = (name, fallback) => {
  const n = parseInt(process.env[name], 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
// The most a site's files may add up to on disk, counting a repeated file
// once per path, since each path is its own copy.
const SITE_MAX_BYTES = bytesEnv('SITE_MAX_BYTES', 200 * 1024 * 1024);
// The most uploaded contents no site uses yet may take, so uploads that are
// never published can't fill the disk.
const PENDING_BLOBS_MAX_BYTES = bytesEnv('PENDING_BLOBS_MAX_BYTES', SITE_MAX_BYTES);

const blobPath = (hash) => path.join(BLOBS_DIR, hash);
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function sitePages(site, sites = loadSites()) {
  return Object.keys(sites[site].files).filter(isSitePage).sort();
}

// A path inside a site: relative, normalized, and with no hidden segments.
function siteFilePath(p) {
  if (typeof p !== 'string' || !p || p.length > 1024 || p.includes('\0') || p.includes('\\')) return null;
  if (path.posix.normalize(p) !== p) return null;
  if (p.split('/').some((seg) => !seg || seg === '.' || seg === '..' || seg.startsWith('.') || seg === 'node_modules')) return null;
  return p;
}

// Checks a manifest: returns { error } or { files } (sorted, validated).
function validateManifest(files) {
  if (!files || typeof files !== 'object' || Array.isArray(files)) return { error: 'files (object of path -> { sha256, size }) required' };
  const paths = Object.keys(files);
  if (!paths.length) return { error: 'a site needs at least one file' };
  if (paths.length > SITE_MAX_FILES) return { error: `a site can have at most ${SITE_MAX_FILES} files` };
  const out = {};
  for (const p of paths.sort()) {
    if (!siteFilePath(p)) return { error: `invalid file path: ${p}` };
    const entry = files[p];
    if (!entry || typeof entry.sha256 !== 'string' || !SHA256_RE.test(entry.sha256)) return { error: `invalid sha256 for ${p}` };
    out[p] = { sha256: entry.sha256, size: fs.existsSync(blobPath(entry.sha256)) ? fs.statSync(blobPath(entry.sha256)).size : null };
  }
  const set = new Set(paths);
  for (const p of paths) {
    const parts = p.split('/');
    for (let i = 1; i < parts.length; i++) {
      if (set.has(parts.slice(0, i).join('/'))) return { error: `${parts.slice(0, i).join('/')} is both a file and a folder` };
    }
  }
  if (!paths.some(isSitePage)) return { error: 'a site needs at least one .html page' };
  return { files: out };
}

// Every entry under dir, relative to it, hidden ones included. Anything that
// isn't a plain file or folder (a symlink, say) is listed with a trailing
// slash so callers treat it as foreign.
function listAllEntries(dir, rel = '') {
  const out = [];
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const child = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...listAllEntries(dir, child));
    else if (e.isFile()) out.push(child);
    else out.push(`${child}/`);
  }
  return out;
}

// Hashes a site uses, now or in a kept version; with identity, only sites
// that identity can read.
function siteBlobs(identity) {
  const used = new Set();
  for (const [name, site] of Object.entries(loadSites())) {
    if (identity !== undefined && !canReadRel(`${name}/`, identity)) continue;
    for (const manifest of [site.files, ...(site.versions || []).map((v) => v.files)]) {
      for (const entry of Object.values(manifest)) used.add(entry.sha256);
    }
  }
  return used;
}

// Remove blobs no site uses once their grace period is over. Returns the
// bytes the unused ones still within it take.
function collectBlobs() {
  const used = siteBlobs();
  let pending = 0;
  let names = [];
  try {
    names = fs.readdirSync(BLOBS_DIR);
  } catch {}
  const now = Date.now();
  for (const name of names) {
    if (used.has(name)) continue;
    const abs = path.join(BLOBS_DIR, name);
    try {
      const stat = fs.statSync(abs);
      if (now - stat.mtimeMs > BLOB_GRACE_MS) fs.rmSync(abs, { force: true });
      else pending += stat.size;
    } catch {}
  }
  return pending;
}
setInterval(collectBlobs, 10 * 60 * 1000).unref();

function siteSummary(site, record, perms = readPerms()) {
  const p = perms[`${site}/`];
  return {
    path: site,
    revision: record.revision,
    publishedAt: record.publishedAt,
    author: record.author || null,
    source: record.source || null,
    visibility: p ? p.visibility : 'everyone',
    mutations: ownerOnly(p) ? 'owner' : 'everyone',
    owner: (p && p.owner) || null,
    pages: sitePages(site).map((page) => ({ path: docPathFor(`${site}/${page}`), file: `${site}/${page}` })),
  };
}

// The site a request names in ?path=, or sends 404.
function requireSite(req, res) {
  const site = typeof req.query.path === 'string' ? req.query.path.replace(/\/+$/, '') : '';
  const record = site && loadSites()[site];
  if (!record || !canRead(req, `${site}/`)) {
    res.status(404).json({ error: 'site not found' });
    return null;
  }
  return { site, record };
}

router.post('/api/blobs/missing', requireUploads, (req, res) => {
  const { hashes } = req.body || {};
  if (!Array.isArray(hashes) || !hashes.every((h) => typeof h === 'string' && SHA256_RE.test(h))) {
    return res.status(400).json({ error: 'hashes (array of sha256 hex strings) required' });
  }
  // Content only a site this request can't read uses counts as missing, so
  // the answer doesn't confirm what a private site contains. Re-uploading it
  // is harmless.
  const all = siteBlobs();
  const readable = siteBlobs(identityFor(req));
  const present = (h) => fs.existsSync(blobPath(h)) && (readable.has(h) || !all.has(h));
  res.json({ missing: [...new Set(hashes)].filter((h) => !present(h)) });
});

router.put(/^\/api\/blobs\/([0-9a-f]{64})$/, requireUploads, web.raw({ limit: UPLOAD_MAX_BYTES }), (req, res) => {
  const hash = req.params[0];
  const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  if (sha256(body) !== hash) return res.status(400).json({ error: 'body does not match its sha256' });
  try {
    fs.mkdirSync(BLOBS_DIR, { recursive: true });
    if (fs.existsSync(blobPath(hash))) fs.utimesSync(blobPath(hash), new Date(), new Date());
    else {
      if (collectBlobs() + body.length > PENDING_BLOBS_MAX_BYTES) {
        return res.status(507).json({
          error: `uploaded files waiting to be published would exceed ${PENDING_BLOBS_MAX_BYTES} bytes; publish or wait for unused uploads to expire`,
          code: 'BLOB_QUOTA',
        });
      }
      writeFileAtomic(blobPath(hash), body);
    }
  } catch (err) {
    return sendWriteError(res, err, 'the blob store (in the comments directory)');
  }
  res.json({ sha256: hash, bytes: body.length });
});

// Build the site folder from a manifest and swap it in. Shared by publish and
// restore. Sends the response.
function commitSite(req, res, dir, files, { source, moves = {}, record = null }) {
  const missing = [...new Set(Object.values(files).map((e) => e.sha256))].filter((h) => !fs.existsSync(blobPath(h)));
  if (missing.length) return res.status(400).json({ error: 'some file contents were never uploaded', code: 'MISSING_BLOBS', missing });
  const totalBytes = Object.values(files).reduce((sum, e) => sum + fs.statSync(blobPath(e.sha256)).size, 0);
  if (totalBytes > SITE_MAX_BYTES) {
    return res.status(413).json({ error: `the site's files add up to ${totalBytes} bytes, over the ${SITE_MAX_BYTES} byte limit (SITE_MAX_BYTES)`, code: 'SITE_TOO_LARGE' });
  }
  const oldFiles = record ? record.files : {};
  for (const [from, to] of Object.entries(moves)) {
    if (!isSitePage(from) || !oldFiles[from] || files[from] || !isSitePage(to) || !files[to] || oldFiles[to]) {
      return res.status(400).json({ error: `invalid move ${from} -> ${to}: it must name a page this publish removes and a new page it adds` });
    }
  }
  // Doc paths depend on which files exist, so take the old ones before the swap.
  const oldDocs = new Map(Object.keys(oldFiles).filter(isSitePage).map((p) => [p, docPathFor(`${dir.rel}/${p}`)]));
  const id = newId();
  const parent = path.dirname(dir.abs);
  const staging = path.join(parent, `.${path.basename(dir.abs)}.staging-${id}`);
  const old = path.join(parent, `.${path.basename(dir.abs)}.old-${id}`);
  try {
    for (const [p, entry] of Object.entries(files)) {
      const dest = path.join(staging, p);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(blobPath(entry.sha256), dest);
    }
    const replacing = fs.existsSync(dir.abs);
    if (replacing) fs.renameSync(dir.abs, old);
    try {
      fs.renameSync(staging, dir.abs);
    } catch (err) {
      if (replacing) {
        try {
          fs.renameSync(old, dir.abs);
        } catch (rollback) {
          // Nothing is served now; say where the old build is so an operator
          // can move it back.
          if (LOG_COUNTS) countError('site_rollback');
          else console.error(`[sites] ${dir.rel}: swap and rollback both failed; the previous build is in ${old} (${rollback.code})`);
        }
      }
      throw err;
    }
  } catch (err) {
    fs.rmSync(staging, { recursive: true, force: true });
    return sendWriteError(res, err, dir.rel);
  }

  const now = new Date().toISOString();
  const author = uploadAuthor(req);
  const sites = readSites();
  const versions = record ? [...(record.versions || [])] : [];
  let previousVersion = null;
  if (record && VERSIONS_KEEP) {
    previousVersion = newId();
    versions.push({ id: previousVersion, revision: record.revision, files: record.files, publishedAt: record.publishedAt, author: record.author || null, source: record.source || null, replacedAt: now });
  }
  versions.splice(0, Math.max(0, versions.length - VERSIONS_KEEP));
  const revision = (record ? record.revision : 0) + 1;
  sites[dir.rel] = { revision, files, publishedAt: now, author, source, versions };
  writeSites(sites);

  // First identified publish claims the site, as with a document.
  const perms = readPerms();
  const archived = readArchived();
  const identity = identityFor(req);
  if (identity && !perms[`${dir.rel}/`]) {
    perms[`${dir.rel}/`] = { owner: identity, visibility: DEFAULT_VISIBILITY };
    if (DEFAULT_MUTATIONS === 'owner') perms[`${dir.rel}/`].mutations = 'owner';
  }
  for (const [from, to] of Object.entries(moves)) {
    migrateFileMeta(`${dir.rel}/${from}`, `${dir.rel}/${to}`, archived, perms);
    const newDoc = docPathFor(`${dir.rel}/${to}`);
    if (newDoc !== oldDocs.get(from)) recordMove(oldDocs.get(from), newDoc);
  }
  writePerms(perms);
  writeArchived(archived);

  const added = Object.keys(files).filter((p) => !oldFiles[p]);
  const changed = Object.keys(files).filter((p) => oldFiles[p] && oldFiles[p].sha256 !== files[p].sha256);
  const removed = Object.keys(oldFiles).filter((p) => !files[p]);
  const movedTo = new Set(Object.values(moves));
  for (const page of [...added, ...changed].filter(isSitePage)) {
    const f = resolveFile(`${dir.rel}/${page}`);
    if (!f) continue;
    const outcomes = reanchorComments(f);
    recordEvent('uploaded', f, { author: author || undefined, source, site: dir.rel, updated: changed.includes(page) || movedTo.has(page) });
    if (outcomes.rewritten) recordEvent('anchors_rewritten', f, { count: outcomes.rewritten, fuzzy: outcomes.fuzzy });
    if (outcomes.orphaned) recordEvent('anchors_orphaned', f, { count: outcomes.orphaned });
  }
  // Removed pages keep their comment stores, like a deleted file; the
  // publisher hears about any that still have open threads.
  const removedPages = removed
    .filter((p) => isSitePage(p) && !moves[p])
    .map((p) => {
      const rel = `${dir.rel}/${p}`;
      return { path: oldDocs.get(p), file: rel, openCount: activeComments(readComments(rel)).filter((c) => !c.resolved).length };
    })
    .filter((p) => p.openCount);
  for (const page of removed.filter((p) => isSitePage(p) && !moves[p])) {
    recordEvent('removed', { doc: oldDocs.get(page), rel: `${dir.rel}/${page}` }, { author: author || undefined, site: dir.rel });
  }
  recordEvent('site_published', { doc: dir.rel, rel: `${dir.rel}/` }, {
    author: author || undefined, source, revision, added: added.length, changed: changed.length, removed: removed.length,
  });
  audit(req, 'site_publish', `${dir.rel}/ revision=${revision} files=${Object.keys(files).length} source=${source}`);
  // The new build is live and recorded, so failing to clear the old one
  // doesn't fail the publish; it is a hidden folder nothing serves.
  try {
    fs.rmSync(old, { recursive: true, force: true });
  } catch (err) {
    if (LOG_COUNTS) countError('site_cleanup');
    else console.error(`[sites] could not remove ${old}: ${err.code}`);
  }
  collectBlobs();
  res.json({ ...siteSummary(dir.rel, sites[dir.rel], perms), added, changed, removed, removedPages, previousVersion });
}

// Publish a site. Body: { files: { path: { sha256 } }, revision?, force?,
// moves?: { oldPage: newPage } }. `revision` is the one the client last saw;
// a newer one on the server refuses the publish unless `force`.
router.post('/api/sites/publish', requireUploads, (req, res) => {
  const dir = resolveDirTarget(typeof req.query.path === 'string' ? req.query.path.replace(/\/+$/, '') : '');
  if (!dir) return res.status(400).json({ error: 'invalid site path: must be a folder inside the served root with no hidden segments' });
  const { files, revision = null, force = false, moves = {} } = req.body || {};
  if (!moves || typeof moves !== 'object' || Array.isArray(moves) || Object.values(moves).some((v) => typeof v !== 'string')) {
    return res.status(400).json({ error: 'moves must be an object of old page -> new page' });
  }
  const sites = loadSites();
  const record = sites[dir.rel] || null;
  const other = Object.keys(sites).find((s) => s !== dir.rel && (s.startsWith(dir.rel + '/') || dir.rel.startsWith(s + '/')));
  if (other) return res.status(400).json({ error: `${dir.rel} would overlap the site ${other}; sites can't nest` });
  if (!requireMutable(req, res, `${dir.rel}/`)) return;
  if (folderClaimed(dir.rel, identityFor(req))) {
    return res.status(403).json({ error: 'folder contains restricted files, present or deleted, only their owner can replace' });
  }
  if (fs.existsSync(dir.abs)) {
    if (!fs.statSync(dir.abs).isDirectory()) return res.status(400).json({ error: `${dir.rel} is a file` });
    // Publishing replaces the whole folder. It may replace documents (with
    // force) and the site's own files, but never anything no other route
    // could change: hidden files such as .git or .env, other file types, or
    // links.
    const known = record ? record.files : {};
    const unknown = listAllEntries(dir.abs).filter((p) => !known[p]);
    const foreign = unknown.filter((p) => p.endsWith('/') || p.split('/').some((seg) => seg.startsWith('.') || seg === 'node_modules') || !fileKind(p));
    if (foreign.length) {
      return res.status(409).json({
        error: `${dir.rel} holds files that only the server's own disk can manage, so a site can't replace it: ${foreign.slice(0, 20).join(', ')}`,
        code: 'FOLDER_HAS_OTHER_FILES',
        files: foreign.map((p) => `${dir.rel}/${p}`),
      });
    }
    if (unknown.length && !force) {
      return res.status(409).json({
        error: `${dir.rel} already holds files that publishing a site there would replace; pass force to replace them`,
        code: 'FOLDER_EXISTS',
        files: unknown.map((p) => `${dir.rel}/${p}`),
      });
    }
  }
  if (record && !force && revision !== record.revision) {
    return res.status(409).json({
      error: `site changed since this publisher last saw it (now revision ${record.revision})`,
      code: 'SITE_CONFLICT',
      path: dir.rel,
      revision: record.revision,
      publishedAt: record.publishedAt,
      author: record.author || null,
      source: record.source || null,
    });
  }
  const checked = validateManifest(files);
  if (checked.error) return res.status(400).json({ error: checked.error });
  commitSite(req, res, dir, checked.files, { source: uploadSource(req), moves, record });
});

router.get('/api/sites', (req, res) => {
  const found = requireSite(req, res);
  if (!found) return;
  res.json({ ...siteSummary(found.site, found.record), files: found.record.files });
});

router.get('/api/sites/versions', (req, res) => {
  const found = requireSite(req, res);
  if (!found) return;
  const versions = [...(found.record.versions || [])].reverse().map(({ files, ...v }) => ({ ...v, fileCount: Object.keys(files).length }));
  res.json({ path: found.site, revision: found.record.revision, publishedAt: found.record.publishedAt, versions });
});

// Restoring is a publish of the old manifest, so it can be undone the same way.
router.post('/api/sites/versions/:vid/restore', requireUploads, (req, res) => {
  const found = requireSite(req, res);
  if (!found) return;
  if (!requireMutable(req, res, `${found.site}/`)) return;
  const version = (found.record.versions || []).find((v) => v.id === req.params.vid);
  if (!version) return res.status(404).json({ error: 'version not found' });
  const dir = resolveDirTarget(found.site);
  commitSite(req, res, dir, version.files, { source: 'restore', record: found.record });
});

// Delete a site's files and record. Comment stores and the permissions entry
// stay, as for a deleted file, so republishing the same path brings the
// threads back and can't be done by someone else when it was restricted.
router.delete('/api/sites', requireUploads, (req, res) => {
  const found = requireSite(req, res);
  if (!found) return;
  if (!requireMutable(req, res, `${found.site}/`)) return;
  try {
    fs.rmSync(path.resolve(ROOT, found.site), { recursive: true, force: true });
  } catch (err) {
    return sendWriteError(res, err, found.site);
  }
  const sites = readSites();
  delete sites[found.site];
  writeSites(sites);
  collectBlobs();
  audit(req, 'site_delete', `${found.site}/`);
  recordEvent('removed', { doc: found.site, rel: `${found.site}/` }, { author: eventAuthor(req), site: found.site });
  res.json({ ok: true, path: found.site });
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
  // A site's assets share its permissions entry.
  if ((fileKind(f.rel) || siteOf(f.rel)) && !canRead(req, f.rel)) return res.status(404).send('not found');
  // sendFile keeps a Cache-Control that is already set.
  if (NO_CACHE_PATHS.has(f.rel)) {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
  }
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

module.exports = { app, resolveFile, docPathFor, BASE_PATH, flushErrorCounts };
