// Random-input tests for the code that handles untrusted input: the markdown
// renderer, file path checks, and comment anchoring. Each run uses a new seed,
// printed with every failure; rerun one with RANDOM_SEED=<seed> npm test.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const http = require('node:http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SEED = Number(process.env.RANDOM_SEED) || Math.floor(Math.random() * 2 ** 31);

// mulberry32: small, seedable, good enough to pick test inputs.
function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = prng(SEED);
const int = (n) => Math.floor(rand() * n);
const pick = (list) => list[int(list.length)];
const tokens = (alphabet, max) => Array.from({ length: int(max + 1) }, () => pick(alphabet)).join('');
const seedNote = (input) => `RANDOM_SEED=${SEED} input=${JSON.stringify(input)}`;

// The server reads its configuration at require time. Lay out a served root
// with secrets next to it (a sibling whose name starts with the root's), in
// .git, and in the comment store, so any escape shows up as leaked text.
const SECRET = 'SECRET-7f3a9c';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-random-'));
const ROOT = path.join(TMP, 'root');
const write = (rel, body) => {
  fs.mkdirSync(path.dirname(path.join(TMP, rel)), { recursive: true });
  fs.writeFileSync(path.join(TMP, rel), body);
};
write('root/docs/spec.html', '<html><body><p>The spec says hello.</p></body></html>');
write('root/docs/notes.md', '# Notes\n\nSome notes to anchor on.\n');
write('root/index.html', '<html><body>index</body></html>');
write('root/.git/config', `[core] ${SECRET}`);
write('root/.html-comments/leak.html', `<p>${SECRET}</p>`);
write('root/.html-comments/leak.md', `# ${SECRET}`);
write('root-secret/secret.html', `<p>${SECRET}</p>`);
write('root-secret/secret.md', `# ${SECRET}`);
write('secret.md', `# ${SECRET}`);
process.env.HTML_DIR = ROOT;
process.env.UPLOADS_ENABLED = '1';
process.env.DEFAULT_VISIBILITY = 'everyone';
delete process.env.BASE_PATH;
delete process.env.COMMENTS_DIR;
delete process.env.REQUIRE_IDENTITY;

const { renderMarkdown, safeUrl } = require('../public/markdown.js');
const { resolveAnchor, nearestPosition } = require('../public/anchor-resolver.js');
const { parseFragment } = require('../public/doc-anchors.js');
const { app, resolveFile, extractTitle, extractMarkdownTitle, htmlBodyText } = require('../server.js');

// ----- Markdown -----

const MD_TOKENS = [
  'a', 'b', ' ', ' ', '\n', '\n\n', '\r', '\r\n', '\u2028', '\t', '#', '# ', '> ', '- ', '* ', '1. ', '|', '---', '```', '`', '*', '**', '_', '~~',
  '[', ']', '(', ')', '![', '](', '"', "'", '&', '&amp;', '<', '>', '=', '/', ':', '\\', '\x00', '\x01', '\u2028',
  '<script>alert(1)</script>', '<img src=x onerror=alert(1)>', '" onmouseover="x', "' onclick='x", '<a href="',
  'javascript:', 'java\tscript:', 'java\nscript:', ' javascript:', '\x01javascript:', 'JaVaScRiPt:', 'vbscript:',
  'data:text/html,', 'https://x.io/', 'mailto:a@b.c', 'docs/a.md', '#h', '%0a', '&#106;avascript:', 'alert(1)',
];

const ALLOWED_ATTRS = {
  a: ['href', 'target', 'rel'], img: ['src', 'alt', 'loading'], code: ['class'], ol: ['start'],
  h1: ['id'], h2: ['id'], h3: ['id'], h4: ['id'], h5: ['id'], h6: ['id'],
};
const ALLOWED_TAGS = new Set([
  'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'blockquote', 'pre', 'code', 'hr', 'br',
  'table', 'thead', 'tbody', 'tr', 'th', 'td', 'a', 'img', 'strong', 'em', 'del',
]);
// Quoted attribute values may hold < and > (a browser reads them as text);
// the renderer escapes quotes, so a value cannot end early.
const TAG = /<(\/?)([a-z][a-z0-9]*)((?:\s+[a-z-]+="[^"]*")*)\s*>/g;
const ATTR = /([a-z-]+)="([^"]*)"/g;
const unescape = (s) => s.replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[e]);

// The check reads the output the way a browser would: tags and attributes
// must come from what the renderer means to emit, and every link must resolve
// to http(s), mailto, or a page on the same site.
function assertSafeHtml(html, input) {
  for (const [, , tag, attrs] of html.matchAll(TAG)) {
    assert.ok(ALLOWED_TAGS.has(tag), `unexpected <${tag}> ${seedNote(input)}`);
    for (const [, name, raw] of attrs.matchAll(ATTR)) {
      const ok = name === 'data-src-lines' || (ALLOWED_ATTRS[tag] || []).includes(name);
      assert.ok(ok, `unexpected ${name}= on <${tag}> ${seedNote(input)}`);
      if (name !== 'href' && name !== 'src') continue;
      let url;
      try {
        url = new URL(unescape(raw), 'https://doc.test/dir/page');
      } catch {
        continue; // A URL the browser cannot parse goes nowhere.
      }
      assert.ok(['http:', 'https:', 'mailto:'].includes(url.protocol), `${name}="${raw}" is ${url.protocol} ${seedNote(input)}`);
    }
  }
  const text = html.replace(TAG, '');
  assert.ok(!/[<>"]/.test(text), `markup outside a known tag ${seedNote(input)}`);
}

test('random markdown renders only known tags, attributes, and safe links', () => {
  for (let i = 0; i < 3000; i++) {
    const src = tokens(MD_TOKENS, 40);
    assertSafeHtml(renderMarkdown(src, { breaks: rand() < 0.5 }), src);
  }
});

test('safeUrl keeps safe URLs and blocks every other scheme a browser would see', () => {
  const parts = ['java', 'script', 'http', 's', ':', '//', 'mailto', 'data', 'x', '\t', '\n', '\r', ' ', '\x00', '\x1f', '/', '#', '?', '.', '%3a'];
  for (let i = 0; i < 5000; i++) {
    const url = tokens(parts, 8);
    const out = safeUrl(url);
    let protocol;
    try {
      protocol = new URL(out, 'https://doc.test/dir/page').protocol;
    } catch {
      continue;
    }
    assert.ok(['http:', 'https:', 'mailto:'].includes(protocol), `safeUrl -> ${protocol} ${seedNote(url)}`);
    assert.ok(out === url || out === '#', seedNote(url));
  }
});

// ----- Titles and page text -----

// These helpers replaced regexes that took quadratic or cubic time on unclosed
// markup, and must return what those regexes returned. The inputs leave out
// "&", so entity decoding, which did not change, cannot hide a difference.
const OLD = {
  title: (html) => /<title[^>]*>([^<]+)<\/title>/i.exec(html)?.[1].trim() ?? null,
  markdownTitle: (md) => /^#{1,6}\s+(.+?)\s*#*\s*$/m.exec(md)?.[1].trim() ?? null,
  bodyText: (html) => {
    const body = /<body\b[^>]*>([\s\S]*?)<\/body\s*>/i.exec(html);
    const source = body ? body[1] : html.replace(/<head\b[^>]*>[\s\S]*?<\/head\s*>/gi, '');
    // Same as .replace(re, ''), since the pattern never matches empty. This
    // only builds expected values and never sanitizes HTML, which CodeQL
    // assumes of a tag-stripping replace.
    return source.split(/<!--[\s\S]*?-->|<![^>]*>|<[^>]*>/).join('');
  },
};
const HTML_TOKENS = [
  '<', '>', '<!--', '-->', '-', '!', '<!', '<body', '<BODY', '<bodyx', '</body', '</BoDy', '<head', '<HEAD', '<header',
  '</head', '</head ', '<title', '<TITLE', '</title>', '</TITLE>', '</title', '<p>', '</p>', ' ', '\n', '\t', 'a', 'b', '"', '/',
];
const HEADING_TOKENS = [
  '#', '# ', '## ', '####### ', '#a', ' #', '\n#', ' ', '  ', '\t', '\n', '\r', '\r\n', '\u2028', '\u2029', '\u00a0', '\ufeff', '\v',
  'a', 'b', '- ',
];

test('title and page text helpers return what the regexes they replaced did', () => {
  for (let i = 0; i < 10000; i++) {
    const html = tokens(HTML_TOKENS, 30);
    assert.equal(extractTitle(html), OLD.title(html), seedNote(html));
    assert.equal(htmlBodyText(html), OLD.bodyText(html), seedNote(html));
    const md = tokens(HEADING_TOKENS, 30);
    assert.equal(extractMarkdownTitle(md), OLD.markdownTitle(md), seedNote(md));
  }
});

// ----- File paths -----

const SEGMENTS = [
  '..', '..', '.', '', 'docs', 'spec', 'spec.html', 'notes', 'notes.md', 'index', 'root-secret', 'secret', 'secret.md',
  'secret.html', '.git', 'config', '.html-comments', 'leak', 'leak.html', 'leak.md', 'node_modules', 'new.md', 'up.html',
  '%2e%2e', '%2E%2e', '.%2e', '%2e.', '%252e%252e', '..%2f', '..%5c', '%2f', '%5c', '\\', '..\\..', '%00', 'a%00.md',
  '~', '%20', 'C:', '%2froot-secret',
];
const randomPath = () => Array.from({ length: 1 + int(6) }, () => pick(SEGMENTS)).join(pick(['/', '/', '/', '%2f', '\\']));

// Raw HTTP so the path reaches the server exactly as written; fetch() would
// resolve the dot segments first.
function request(port, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers: body ? { 'Content-Type': 'application/json' } : {} }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function filesUnder(dir) {
  return fs.readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((d) => d.isFile())
    .map((d) => path.join(d.parentPath, d.name));
}

test('resolveFile never leaves the root or opens the comment store', () => {
  const store = path.join(ROOT, '.html-comments');
  for (let i = 0; i < 3000; i++) {
    const rel = rand() < 0.5 ? randomPath() : decodeURIComponent(randomPath().replace(/%(?![0-9a-f]{2})/gi, '%25'));
    const f = resolveFile(rel);
    if (!f) continue;
    assert.ok(f.abs.startsWith(ROOT + path.sep), `resolved outside the root: ${f.abs} ${seedNote(rel)}`);
    assert.ok(!f.abs.startsWith(store + path.sep), `resolved into the comment store ${seedNote(rel)}`);
  }
});

test('random request paths never leak files or write outside the root', async () => {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  try {
    for (let i = 0; i < 400; i++) {
      const p = randomPath();
      const q = encodeURIComponent(p);
      const reads = [
        ['GET', `/raw/${p}`], ['GET', `/render/${p}`], ['GET', `/v/${p}`], ['GET', `/${p}`],
        ['GET', `/api/file?path=${q}`], ['GET', `/api/file/html?path=${q}`], ['GET', `/api/file/comments?path=${q}`],
      ];
      for (const [method, url] of reads) {
        const res = await request(port, method, url);
        assert.ok(res.status < 500, `${method} ${url} -> ${res.status} ${seedNote(p)}`);
        assert.ok(!res.body.includes(SECRET), `${method} ${url} leaked a file outside the served docs ${seedNote(p)}`);
      }
      const put = await request(port, 'PUT', `/api/upload/${p}`, 'UPLOADED');
      assert.ok(put.status < 500, `PUT /api/upload/${p} -> ${put.status} ${seedNote(p)}`);
      const move = await request(port, 'POST', '/api/move', JSON.stringify({ from: pick(['docs/notes.md', 'docs/spec', randomPath()]), to: randomPath() }));
      assert.ok(move.status < 500, `POST /api/move -> ${move.status} ${seedNote(p)}`);
    }
  } finally {
    server.close();
  }
  // Every file the server wrote is inside the root, outside hidden folders
  // and node_modules; the secrets are where they were.
  for (const file of filesUnder(TMP)) {
    const rel = path.relative(TMP, file).split(path.sep);
    if (rel[0] === 'root' && rel[1] === '.html-comments') continue; // the server's own store
    const original = ['root/docs/spec.html', 'root/docs/notes.md', 'root/index.html', 'root/.git/config',
      'root-secret/secret.html', 'root-secret/secret.md', 'secret.md'].includes(rel.join('/'));
    if (original) continue;
    assert.equal(rel[0], 'root', `wrote outside the root: ${rel.join('/')} RANDOM_SEED=${SEED}`);
    assert.ok(!rel.slice(1).some((s) => s.startsWith('.') || s === 'node_modules'), `wrote into a hidden folder: ${rel.join('/')} RANDOM_SEED=${SEED}`);
  }
  for (const rel of ['root/.git/config', 'root-secret/secret.html', 'root-secret/secret.md', 'secret.md']) {
    assert.ok(fs.readFileSync(path.join(TMP, rel), 'utf8').includes(SECRET), `${rel} changed RANDOM_SEED=${SEED}`);
  }
});

// ----- Comment anchors -----

const TEXT_TOKENS = ['the ', 'spec ', 'says ', 'hello', '.', ' ', '  ', '\n', '\t', 'é', '😀', 'x'];
const randomValue = () => pick([
  // Anchors arrive as JSON, so no NaN or Infinity.
  undefined, null, true, -1, 0, 1, 3, 1e9, -1e9, 1.5, '', '3', 'spec', tokens(TEXT_TOKENS, 6), [], {}, ['x'],
]);

function randomAnchor(text) {
  if (rand() < 0.3) return pick([undefined, null, 'x', 3, [], {}]);
  const anchor = {};
  for (const key of ['startIdx', 'length', 'quote', 'contextBefore', 'contextAfter', 'x', 'y', 'w', 'h', 'pageNumber']) {
    if (rand() < 0.5) anchor[key] = randomValue();
  }
  if (rand() < 0.6 && text.length) {
    // A plausible anchor, sometimes edited, so the fuzzy paths run too.
    const start = int(text.length);
    const length = 1 + int(Math.min(60, text.length - start));
    anchor.startIdx = start + pick([0, 0, 3, -5, 100]);
    anchor.length = length;
    anchor.quote = text.substr(start, length) + pick(['', '', 'x', ' ']);
    anchor.contextBefore = text.slice(Math.max(0, start - 30), start);
    anchor.contextAfter = text.slice(start + length, start + length + 30);
  }
  return anchor;
}

test('anchor resolution returns ranges inside the text for any anchor', () => {
  for (let i = 0; i < 3000; i++) {
    const text = tokens(TEXT_TOKENS, 60);
    const anchor = randomAnchor(text);
    const note = seedNote({ text, anchor });
    const match = resolveAnchor(text, anchor);
    if (match) {
      assert.ok(match.startIdx >= 0 && match.length >= 0 && match.startIdx + match.length <= text.length, `range outside text ${note}`);
      if (match.method === 'exact') assert.equal(text.substr(match.startIdx, match.length), anchor.quote, note);
    }
    const near = nearestPosition(text, anchor);
    if (near) assert.ok(near.startIdx >= 0 && near.startIdx <= text.length, `position outside text ${note}`);
    parseFragment(tokens(['#', 'q=', 'c=', '&b=', '&a=', '&i=', '%', '%zz', '-1', '3', 'x', '='], 8));
  }
});

test('random comment bodies get a 4xx answer, never a server error', async () => {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  try {
    for (let i = 0; i < 300; i++) {
      const body = { anchor: randomAnchor('The spec says hello.'), text: pick(['note', '', 3, null, undefined]), question: randomValue() };
      if (rand() < 0.2) delete body.anchor;
      const raw = rand() < 0.1 ? pick(['{', '[]', 'null', '"x"', '{"anchor":']) : JSON.stringify(body);
      const doc = pick(['docs/spec', 'docs/notes', 'missing']);
      const res = await request(port, 'POST', `/api/file/comments?path=${doc}`, raw);
      assert.ok(res.status < 500, `POST comment -> ${res.status} ${res.body} ${seedNote(raw)}`);
    }
  } finally {
    server.close();
  }
});
