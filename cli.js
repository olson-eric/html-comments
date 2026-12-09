#!/usr/bin/env node
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const crypto = require('crypto');

const DEFAULT_SERVER = process.env.HTML_COMMENTS_URL || 'http://localhost:4747';
const DEFAULT_HEADERS = process.env.HTML_COMMENTS_TOKEN
  ? { Authorization: `Bearer ${process.env.HTML_COMMENTS_TOKEN}` }
  : {};
const DEFAULT_AUTHOR = process.env.HTML_COMMENTS_AUTHOR || 'agent';
// Names the agent on writes whose body has no author field (publish, resolve,
// queue), so their change-feed events carry it when no identity header is set.
const AUTHOR_HEADERS = { 'X-Author': encodeURIComponent(DEFAULT_AUTHOR) };
// Fits under common agent tool-call limits; agents re-run poll to keep waiting.
const DEFAULT_POLL_TIMEOUT = 60;
const COMMANDS = new Set(['serve', 'list', 'show', 'queue', 'poll', 'ack', 'reply', 'resolve', 'publish', 'fetch', 'versions', 'restore', 'updates', 'open', 'help']);
// The modifiedAt of each file as this publisher last wrote or fetched it, so
// publish can refuse to overwrite a change it has not seen.
const STATE_FILE = process.env.HTML_COMMENTS_STATE || path.join(os.homedir(), '.config', 'html-comments', 'publish-state.json');

function output(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function fail(code, message, hint, exitCode = 1, details = null) {
  output({ error: { code, message, ...(hint ? { hint } : {}), ...(details ? { details } : {}) } });
  process.exitCode = exitCode;
}

function takeOption(args, name, fallback = null) {
  const index = args.indexOf(name);
  if (index === -1) return fallback;
  const value = args[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`${name} requires a value`);
  args.splice(index, 2);
  return value;
}

function takeFlag(args, name) {
  const index = args.indexOf(name);
  if (index === -1) return false;
  args.splice(index, 1);
  return true;
}

function apiUrl(server, route, query = {}) {
  const base = server.replace(/\/+$/, '');
  const url = new URL(`${base}/${route.replace(/^\/+/, '')}`);
  for (const [key, value] of Object.entries(query)) {
    if (value !== null && value !== undefined) url.searchParams.set(key, value);
  }
  return url;
}

async function request(server, route, options = {}, query = {}) {
  let response;
  try {
    response = await fetch(apiUrl(server, route, query), {
      ...options,
      headers: { ...DEFAULT_HEADERS, ...(options.headers || {}) },
    });
  } catch (error) {
    const wrapped = new Error(`Cannot reach ${server}: ${error.cause?.message || error.message}`);
    wrapped.code = 'SERVER_UNREACHABLE';
    throw wrapped;
  }
  if (response.status === 204) return null;
  const type = response.headers.get('content-type') || '';
  if (options.raw && response.ok) return Buffer.from(await response.arrayBuffer());
  const body = type.includes('json') ? await response.json() : await response.text();
  if (!response.ok) {
    const message = typeof body === 'object' && body?.error ? body.error : String(body || response.statusText);
    const error = new Error(message);
    error.code = `HTTP_${response.status}`;
    error.body = body;
    throw error;
  }
  return body;
}

function encodePath(value) {
  return value.split('/').map(encodeURIComponent).join('/');
}

function stateKey(server, file) {
  return `${server.replace(/\/+$/, '')}|${path.posix.normalize(file.replace(/\\/g, '/'))}`;
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function remember(server, file, modifiedAt) {
  const state = readState();
  state[stateKey(server, file)] = modifiedAt;
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
}

const SOURCE_LABELS = {
  editor: 'an in-viewer edit',
  cli: 'another CLI publish',
  upload: 'an upload',
  restore: 'a version restore',
};

// A refused publish says when the file changed, how, and how to merge.
function conflictError(body, target) {
  const file = body.file || target;
  const doc = body.path || file;
  const last = body.lastWrite;
  const how = last
    ? `${SOURCE_LABELS[last.source] || last.source}${last.author ? ` by ${last.author}` : ''}`
    : 'a change made outside html-comments';
  const error = new Error(`${file} changed at ${body.modifiedAt} (${how}) since this publisher last wrote it. Nothing was overwritten.`);
  error.code = 'PUBLISH_CONFLICT';
  error.hint = `Run \`html-comments fetch ${doc} --out <file>\` to download the live version, merge your changes into it, then publish again. To overwrite it anyway, add --force; the replaced version is kept and \`html-comments versions ${doc}\` lists it.`;
  error.details = { path: doc, file, modifiedAt: body.modifiedAt, lastWrite: last || null, inViewerEdit: last?.source === 'editor' };
  return error;
}

// Every file under dir, as posix paths relative to it, skipping hidden names
// and node_modules (the server refuses those in a site).
function listFiles(dir, rel = '') {
  const out = [];
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    const child = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...listFiles(dir, child));
    else if (e.isFile()) out.push(child);
  }
  return out.sort();
}

// src/href values starting with a single "/" resolve against the app root,
// not the site folder, so they break once the site is published.
function rootAbsoluteRefs(dir, files) {
  const found = [];
  for (const file of files.filter((f) => /\.html?$/i.test(f))) {
    const html = fs.readFileSync(path.join(dir, file), 'utf8');
    for (const m of html.matchAll(/\b(?:src|href)\s*=\s*["']?(\/(?!\/)[^"'\s>]*)/gi)) found.push(`${file}: ${m[1]}`);
  }
  return found;
}

async function siteInfo(server, folder) {
  try {
    return await request(server, '/api/sites', {}, { path: folder });
  } catch (error) {
    if (error.code === 'HTTP_404') return null;
    throw error;
  }
}

async function publishSite(server, dir, args) {
  const to = (takeOption(args, '--to', null) || path.basename(path.resolve(dir))).replace(/\/+$/, '');
  const force = takeFlag(args, '--force');
  const allowAbsolute = takeFlag(args, '--allow-absolute');
  const moves = {};
  for (let move; (move = takeOption(args, '--move', null));) {
    const [from, dest] = move.split('=');
    if (!from || !dest) throw new Error('--move takes old.html=new.html');
    moves[from] = dest;
  }
  if (args.length) throw new Error(`unknown argument: ${args[0]}`);
  const paths = listFiles(dir);
  const absolute = allowAbsolute ? [] : rootAbsoluteRefs(dir, paths);
  if (absolute.length) {
    const error = new Error(`${absolute.length} reference(s) start with "/", which would load from the server root instead of the site: ${absolute.slice(0, 5).join(', ')}`);
    error.code = 'ROOT_ABSOLUTE_PATHS';
    error.hint = 'Build with relative asset paths (for Vite, `vite build --base ./`), or pass --allow-absolute to publish anyway.';
    error.details = { references: absolute };
    throw error;
  }
  const contents = new Map();
  const files = {};
  for (const p of paths) {
    const body = fs.readFileSync(path.join(dir, p));
    const hash = crypto.createHash('sha256').update(body).digest('hex');
    contents.set(hash, body);
    files[p] = { sha256: hash };
  }
  const { missing } = await request(server, '/api/blobs/missing', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hashes: [...contents.keys()] }),
  });
  for (const hash of missing) {
    await request(server, `/api/blobs/${hash}`, { method: 'PUT', body: contents.get(hash) });
  }
  const key = stateKey(server, `${to}/`);
  const seen = readState()[key];
  let result;
  try {
    result = await request(server, '/api/sites/publish', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Upload-Source': 'cli', 'X-Upload-Author': encodeURIComponent(DEFAULT_AUTHOR) },
      body: JSON.stringify({ files, revision: typeof seen === 'number' ? seen : null, force, moves }),
    }, { path: to });
  } catch (error) {
    if (error.body?.code === 'SITE_CONFLICT') {
      const b = error.body;
      error.code = 'PUBLISH_CONFLICT';
      error.message = `The site ${to} is at revision ${b.revision} (published ${b.publishedAt}${b.author ? ` by ${b.author}` : ''}), which this publisher has not seen. Nothing was overwritten.`;
      error.hint = `Run \`html-comments fetch ${to} --out <dir>\` to download the live site and merge, or add --force to replace it; the replaced site is kept and \`html-comments versions ${to}\` lists it.`;
      error.details = b;
    } else if (error.body?.code === 'FOLDER_EXISTS') {
      error.hint = `Add --force to replace the files in ${to} with the site.`;
    }
    throw error;
  }
  remember(server, `${to}/`, result.revision);
  const base = server.replace(/\/+$/, '');
  const index = result.pages.find((p) => /(^|\/)index$/.test(p.path)) || result.pages[0];
  const notes = [`Open ${base}/v/${encodePath(index.path)} for review.`];
  if (result.removedPages.length) {
    notes.push(`${result.removedPages.length} removed page(s) still have open comments: ${result.removedPages.map((p) => p.file).join(', ')}. If a page was renamed, publish again with --move old.html=new.html to carry its threads.`);
  }
  return output({ site: { ...result, uploaded: missing.length }, next_step: notes.join(' ') });
}

function readStdin() {
  return new Promise((resolve, reject) => {
    let input = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { input += chunk; });
    process.stdin.on('end', () => resolve(input));
    process.stdin.on('error', reject);
  });
}

function help() {
  output({
    description: 'Review HTML, markdown, JSON, PDF, and image artifacts with human comments and an agent-friendly workflow.',
    server: DEFAULT_SERVER,
    commands: {
      'html-comments': 'Show documents needing attention and queued feedback',
      'html-comments serve [dir]': 'Start the review server',
      'html-comments list [--status open|unsent|resolved|uncommented|all]': 'List documents',
      'html-comments list --status unsent [--quiet-for seconds] [--max-wait seconds]': 'List pages whose open comments are not queued yet and have gone quiet, or have waited too long; for routers on a cron',
      'html-comments show <doc> [--content]': 'Show a document and its threads, optionally including rendered HTML',
      'html-comments queue': 'Non-destructively list queued feedback',
      'html-comments queue <doc> [--source name]': 'Queue a document\'s open comments for an agent, recording who queued them (default source: cli)',
      'html-comments poll [--path doc] [--timeout seconds] [--lease seconds]': `Lease a feedback batch, waiting up to ${DEFAULT_POLL_TIMEOUT}s by default; with --path and nothing queued, return that page's open comments`,
      'html-comments ack <job-id> <lease-id>': 'Acknowledge and remove a completed feedback batch',
      'html-comments reply <doc> <comment-id> <text> [--resolve] [--reopen] [--stdin]': 'Reply, optionally resolving atomically; a reply leaves a resolved thread resolved unless --reopen is passed',
      'html-comments resolve <doc> <comment-id>': 'Resolve a comment thread',
      'html-comments publish <file> [--to path] [--force]': 'Publish or update an artifact; refuses to overwrite changes made since this publisher last wrote or fetched it unless --force',
      'html-comments publish <dir> [--to folder] [--force] [--move old.html=new.html] [--allow-absolute]': 'Publish a folder (such as a build\'s output) as one site: .html files become pages with comments, everything else is served beside them. Uploads only changed files, removes files the folder no longer has, and refuses asset paths starting with "/" unless --allow-absolute. --move carries a renamed page\'s comments',
      'html-comments fetch <doc> --out <file> [--version id]': 'Download the live file (or a previous version) so local changes can be merged into it; for a site, --out is a folder',
      'html-comments versions <doc|site>': 'List previous versions kept when uploads replaced the file or site',
      'html-comments restore <doc|site> <version-id>': 'Restore a previous version (the current one is kept as a version too); a site restores pages and assets together',
      'html-comments updates [--since ISO-time]': 'Read activity',
      'html-comments open <doc>': 'Print the browser review URL',
    },
    options: {
      '--server <url>': 'Override HTML_COMMENTS_URL',
      HTML_COMMENTS_TOKEN: 'Optional bearer token sent without displaying it',
      HTML_COMMENTS_AUTHOR: 'Author of replies and of publish, resolve, and queue events when no verified proxy identity is present (default: agent)',
      HTML_COMMENTS_STATE: `Where publish remembers what it last wrote (default: ${STATE_FILE})`,
    },
  });
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) return help();
  const server = takeOption(args, '--server', DEFAULT_SERVER);
  let command = args.shift();

  // Preserve the original executable shorthand: `html-comments ./artifacts`.
  if (command && !COMMANDS.has(command) && (command.startsWith('.') || command.includes('/') || fs.existsSync(command))) {
    args.unshift(command);
    command = 'serve';
  }

  if (command && !COMMANDS.has(command)) throw new Error(`unknown command: ${command}`);

  if (!command) {
    const home = await request(server, '/api/agent/home');
    home.next_step = home.counts.queuedReviews
      ? 'Run `html-comments queue` to inspect queued feedback or `html-comments poll` to lease it.'
      : home.counts.needingReview
        ? 'Run `html-comments show <doc>` to inspect open comments.'
        : 'No documents need attention. Run `html-comments list --status all` to browse everything.';
    return output(home);
  }

  if (command === 'help') return help();
  if (command === 'serve') {
    if (args.length > 1) throw new Error('usage: html-comments serve [dir]');
    const child = spawn(process.execPath, [path.join(__dirname, 'server.js'), ...(args[0] ? [args[0]] : [])], {
      stdio: 'inherit',
      env: process.env,
    });
    child.on('exit', (code, signal) => {
      if (signal) process.kill(process.pid, signal);
      else process.exitCode = code || 0;
    });
    return;
  }

  if (command === 'list') {
    const status = takeOption(args, '--status', 'open');
    const limit = takeOption(args, '--limit', '50');
    const quietFor = takeOption(args, '--quiet-for', undefined);
    const maxWait = takeOption(args, '--max-wait', undefined);
    if (args.length) throw new Error(`unknown argument: ${args[0]}`);
    const result = await request(server, '/api/documents', {}, { status, limit, quietFor, maxWait });
    result.next_step = result.count
      ? 'Run `html-comments show <doc>` to inspect a document.'
      : `No ${status} documents found.`;
    return output(result);
  }

  if (command === 'show') {
    const includeContent = takeFlag(args, '--content');
    const doc = args.shift();
    if (!doc || args.length) throw new Error('usage: html-comments show <doc> [--content]');
    const result = await request(server, '/api/file', {}, { path: doc });
    if (includeContent) result.content = await request(server, '/api/file/html', {}, { path: doc });
    result.next_step = result.comments.some((comment) => !comment.resolved)
      ? 'After applying feedback, run `html-comments reply <doc> <comment-id> "what changed" --resolve`.'
      : 'No open comments remain.';
    return output(result);
  }

  if (command === 'queue') {
    const source = takeOption(args, '--source', 'cli');
    const doc = args.shift();
    if (args.length) throw new Error(`unknown argument: ${args[0]}`);
    if (doc) {
      const queued = await request(server, '/api/agent/queue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...AUTHOR_HEADERS },
        body: JSON.stringify({ source }),
      }, { path: doc });
      return output({ ...queued, next_step: 'Feedback queued. An agent picks it up with `html-comments poll`.' });
    }
    const result = await request(server, '/api/agent/queue');
    result.next_step = result.count
      ? 'Run `html-comments poll` to lease the oldest queued review.'
      : 'No feedback is queued.';
    return output(result);
  }

  if (command === 'poll') {
    const doc = takeOption(args, '--path', null);
    const timeoutValue = takeOption(args, '--timeout', String(DEFAULT_POLL_TIMEOUT));
    const leaseValue = takeOption(args, '--lease', '300');
    if (args.length) throw new Error(`unknown argument: ${args[0]}`);
    if (!Number.isFinite(Number(timeoutValue))) throw new Error('--timeout must be a number');
    if (!Number.isFinite(Number(leaseValue)) || Number(leaseValue) < 1) throw new Error('--lease must be a positive number');
    const deadline = Date.now() + Math.max(1, Number(timeoutValue)) * 1000;
    if (process.stderr.isTTY) process.stderr.write('Waiting for review feedback…\n');
    while (Date.now() < deadline) {
      const remaining = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
      const result = await request(server, '/api/agent/poll', {}, {
        path: doc,
        timeout: Math.min(30, remaining),
        lease: leaseValue,
      });
      // The structured review is sufficient; omit the server's duplicate prose prompt.
      const questions = (result?.job || result?.review)?.comments?.some((comment) => comment.question)
        ? ' Comments with "question": true ask for an answer: reply and resolve without editing the document.'
        : '';
      if (result?.job) {
        return output({
          review: result.job,
          next_step: 'Apply each comment, then reply and resolve its thread. Finally run `html-comments ack <job-id> <lease-id>`.' + questions,
        });
      }
      if (result?.review) {
        return output({
          review: result.review,
          next_step: 'Apply each comment, then reply and resolve its thread. Nothing was queued, so there is nothing to ack.' + questions,
        });
      }
    }
    return output({ status: 'timeout', count: 0, next_step: 'Run `html-comments poll` to keep waiting.' });
  }

  if (command === 'ack') {
    const [jobId, leaseId, ...rest] = args;
    if (!jobId || !leaseId || rest.length) throw new Error('usage: html-comments ack <job-id> <lease-id>');
    const result = await request(server, `/api/agent/jobs/${encodeURIComponent(jobId)}/ack`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ leaseId }),
    });
    return output({ ...result, next_step: 'Review acknowledged. Poll again when ready.' });
  }

  if (command === 'reply') {
    const resolve = takeFlag(args, '--resolve');
    const reopen = takeFlag(args, '--reopen');
    const stdin = takeFlag(args, '--stdin');
    const doc = args.shift();
    const commentId = args.shift();
    if (stdin && args.length) throw new Error('reply text cannot be supplied with --stdin');
    const text = stdin ? await readStdin() : args.join(' ');
    if (!doc || !commentId || !text.trim()) throw new Error('usage: html-comments reply <doc> <comment-id> <text> [--resolve] [--reopen] [--stdin]');
    if (resolve && reopen) throw new Error('--resolve and --reopen cannot be combined');
    const route = `/api/file/comments/${encodeURIComponent(commentId)}/${resolve ? 'complete' : 'replies'}`;
    const result = await request(server, route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // An agent's follow-up note on a resolved thread should not reopen it.
      body: JSON.stringify({ text, author: DEFAULT_AUTHOR, ...(resolve ? {} : { reopen }) }),
    }, { path: doc });
    return output({ ...result, next_step: resolve ? 'Thread resolved. Continue with the next open comment.' : 'Reply added.' });
  }

  if (command === 'resolve') {
    const [doc, commentId, ...rest] = args;
    if (!doc || !commentId || rest.length) throw new Error('usage: html-comments resolve <doc> <comment-id>');
    const result = await request(server, `/api/file/comments/${encodeURIComponent(commentId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...AUTHOR_HEADERS },
      body: JSON.stringify({ resolved: true }),
    }, { path: doc });
    return output({ comment: result, next_step: 'Thread resolved.' });
  }

  if (command === 'publish') {
    // The positional argument, skipping option values such as `--to docs`.
    const rest = [...args];
    takeOption(rest, '--to', null);
    while (takeOption(rest, '--move', null));
    const dirArg = rest.find((a) => !a.startsWith('--'));
    if (dirArg && fs.existsSync(dirArg) && fs.statSync(dirArg).isDirectory()) {
      args.splice(args.indexOf(dirArg), 1);
      return publishSite(server, dirArg, args);
    }
    const to = takeOption(args, '--to', null);
    const force = takeFlag(args, '--force');
    const file = args.shift();
    if (!file || args.length) throw new Error('usage: html-comments publish <file> [--to path] [--force]');
    const target = to || path.basename(file);
    const body = fs.readFileSync(file);
    const headers = { 'X-Upload-Source': 'cli', 'X-Upload-Author': encodeURIComponent(DEFAULT_AUTHOR) };
    const seen = readState()[stateKey(server, target)];
    if (force) headers['X-Upload-Force'] = '1';
    else if (seen) headers['X-Document-Modified-At'] = seen;
    let result;
    try {
      result = await request(server, `/api/upload/${encodePath(target)}`, { method: 'PUT', headers, body });
    } catch (error) {
      if (error.code === 'HTTP_409' && error.body?.modifiedAt) throw conflictError(error.body, target);
      throw error;
    }
    remember(server, target, result.modifiedAt);
    return output({ document: result, next_step: `Open ${server.replace(/\/+$/, '')}/v/${encodePath(result.path)} for review.` });
  }

  if (command === 'fetch') {
    const out = takeOption(args, '--out', null);
    const version = takeOption(args, '--version', null);
    const doc = args.shift();
    if (!doc || !out || args.length) throw new Error('usage: html-comments fetch <doc> --out <file> [--version id]');
    const site = version ? null : await siteInfo(server, doc);
    if (site) {
      fs.mkdirSync(out, { recursive: true });
      const root = path.resolve(out);
      for (const p of Object.keys(site.files)) {
        // Paths come from the server: never write outside --out.
        const dest = path.resolve(root, p);
        const safe = !p.includes('\\') && path.posix.normalize(p) === p
          && !p.split('/').some((seg) => !seg || seg === '..' || seg.startsWith('.'))
          && dest.startsWith(root + path.sep);
        if (!safe) {
          const error = new Error(`the server listed an unsafe file path in the site: ${JSON.stringify(p)}; nothing more was written`);
          error.code = 'UNSAFE_SITE_PATH';
          throw error;
        }
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, await request(server, `/raw/${encodePath(`${site.path}/${p}`)}`, { raw: true }));
      }
      // Seeing the live site lets the next publish replace it.
      remember(server, `${site.path}/`, site.revision);
      return output({
        site: site.path,
        revision: site.revision,
        out,
        files: Object.keys(site.files).length,
        next_step: `Merge your changes into ${out} (or into your source and rebuild), then run \`html-comments publish <dir> --to ${site.path}\`.`,
      });
    }
    const meta = await request(server, '/api/file', {}, { path: doc });
    const content = version
      ? await request(server, `/api/file/versions/${encodeURIComponent(version)}/raw`, { raw: true }, { path: doc })
      : await request(server, `/raw/${encodePath(meta.file)}`, { raw: true });
    fs.writeFileSync(out, content);
    // Fetching the live file counts as seeing it: the next publish of this
    // path succeeds unless the file changes again in the meantime.
    if (!version) remember(server, meta.file, meta.modifiedAt);
    return output({
      path: meta.path,
      file: meta.file,
      out,
      bytes: content.length,
      ...(version ? { version } : { modifiedAt: meta.modifiedAt }),
      next_step: version
        ? `Wrote that version to ${out}. Run \`html-comments restore ${meta.path} ${version}\` to make it live again.`
        : `Merge your changes into ${out}, then run \`html-comments publish ${out} --to ${meta.file}\`.`,
    });
  }

  if (command === 'versions') {
    const doc = args.shift();
    if (!doc || args.length) throw new Error('usage: html-comments versions <doc>');
    if (await siteInfo(server, doc)) {
      const result = await request(server, '/api/sites/versions', {}, { path: doc });
      result.count = result.versions.length;
      result.next_step = result.count
        ? `Run \`html-comments restore ${result.path} <id>\` to restore one; pages and assets come back together.`
        : 'No previous versions are kept for this site.';
      return output(result);
    }
    const result = await request(server, '/api/file/versions', {}, { path: doc });
    result.count = result.versions.length;
    result.next_step = result.count
      ? `Run \`html-comments fetch ${result.path} --version <id> --out <file>\` to inspect one, or \`html-comments restore ${result.path} <id>\` to restore it.`
      : 'No previous versions are kept for this file.';
    return output(result);
  }

  if (command === 'restore') {
    const [doc, version, ...rest] = args;
    if (!doc || !version || rest.length) throw new Error('usage: html-comments restore <doc> <version-id>');
    if (await siteInfo(server, doc)) {
      const result = await request(server, `/api/sites/versions/${encodeURIComponent(version)}/restore`, {
        method: 'POST',
        headers: { 'X-Upload-Author': encodeURIComponent(DEFAULT_AUTHOR) },
      }, { path: doc });
      remember(server, `${result.path}/`, result.revision);
      return output({ site: result, next_step: `Restored as revision ${result.revision}. The replaced site is kept as version ${result.previousVersion}.` });
    }
    const result = await request(server, `/api/file/versions/${encodeURIComponent(version)}/restore`, {
      method: 'POST',
      headers: { 'X-Upload-Author': encodeURIComponent(DEFAULT_AUTHOR) },
    }, { path: doc });
    remember(server, result.file, result.modifiedAt);
    return output({ document: result, next_step: result.previousVersion ? `Restored. The replaced content is kept as version ${result.previousVersion}.` : 'Restored.' });
  }

  if (command === 'updates') {
    const since = takeOption(args, '--since', null);
    if (args.length) throw new Error(`unknown argument: ${args[0]}`);
    const result = await request(server, '/api/updates', {}, { since });
    result.count = result.events.length;
    result.next_step = `Use --since ${result.now} on the next request.`;
    return output(result);
  }

  if (command === 'open') {
    const doc = args.shift();
    if (!doc || args.length) throw new Error('usage: html-comments open <doc>');
    return output({ path: doc, url: `${server.replace(/\/+$/, '')}/v/${encodePath(doc)}`, next_step: 'Share this URL with the reviewer.' });
  }
}

main().catch((error) => {
  const validation = !error.code;
  const hint = error.hint || (validation ? 'Run `html-comments --help` for command syntax.' : 'Check the server URL and command arguments.');
  fail(error.code || 'USAGE_ERROR', error.message, hint, validation ? 2 : 1, error.details);
});
