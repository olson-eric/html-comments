// The security-sensitive parts of lib/http.js, through the real server:
// path containment for /raw/ and static files, Content-Type and
// Content-Disposition, byte ranges and conditional requests, body limits,
// query and URL parameter parsing, and BASE_PATH mounting.
const { test, after } = require('node:test');
const assert = require('node:assert');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const PARENT = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-http-'));
const ROOT = path.join(PARENT, 'root');
const SECRET = 'TOP-SECRET-OUTSIDE-ROOT';
process.env.HTML_DIR = ROOT;
delete process.env.BASE_PATH;
delete process.env.COMMENTS_DIR;
process.env.UPLOADS_ENABLED = '1';
process.env.UPLOAD_MAX_BYTES = '1000';

fs.mkdirSync(path.join(ROOT, 'docs'), { recursive: true });
fs.writeFileSync(path.join(PARENT, 'secret.html'), SECRET);
fs.writeFileSync(path.join(PARENT, 'secret.txt'), SECRET);
// 26 bytes: offsets are easy to check by eye.
const ALPHABET = 'abcdefghijklmnopqrstuvwxyz';
fs.writeFileSync(path.join(ROOT, 'docs', 'alpha.pdf'), ALPHABET);
fs.writeFileSync(path.join(ROOT, 'docs', 'page.html'), '<html><body>page</body></html>');
fs.writeFileSync(path.join(ROOT, '.env'), SECRET);
fs.mkdirSync(path.join(ROOT, '.git'));
fs.writeFileSync(path.join(ROOT, '.git', 'config'), SECRET);
fs.mkdirSync(path.join(ROOT, 'docs', '.cache'));
fs.writeFileSync(path.join(ROOT, 'docs', '.cache', 'page.css'), SECRET);
fs.writeFileSync(path.join(ROOT, 'x.constructor'), 'not a known type');
fs.writeFileSync(path.join(ROOT, 'quo"te\r\nX-Injected: 1.md'), '# q\n');
fs.writeFileSync(path.join(ROOT, 'résumé €.md'), '# r\n');

const { app } = require('../server.js');
// The default comment store lives inside the served root.
fs.writeFileSync(path.join(ROOT, '.html-comments', 'permissions.json'), JSON.stringify({ files: {}, note: SECRET }));

after(() => fs.rmSync(PARENT, { recursive: true, force: true }));

// Raw HTTP, so paths reach the server exactly as written (fetch would
// normalize "../" away before sending).
function request(port, method, url, { headers = {}, body, chunks } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers, agent: false }, (res) => {
      const parts = [];
      res.on('data', (c) => parts.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts).toString('utf8') }));
    });
    req.on('error', reject);
    if (chunks) for (const c of chunks) req.write(c);
    req.end(body);
  });
}

test('lib/http.js behavior', { timeout: 30000 }, async (t) => {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  t.after(() => server.close());
  const get = (url, headers) => request(port, 'GET', url, { headers });

  await t.test('no request path reaches a file outside the served root, the comment store or a dotfile', async () => {
    const attempts = [
      '/raw/../secret.html',
      '/raw/docs/../../secret.html',
      '/raw/..%2fsecret.html',
      '/raw/%2e%2e/secret.html',
      '/raw/%2e%2e%2fsecret.txt',
      '/raw/docs%2f..%2f..%2fsecret.txt',
      '/raw/..%5csecret.txt',
      '/raw/%2fetc%2fpasswd',
      '/raw/.env',
      '/raw/.git/config',
      '/raw/%2egit/config',
      '/raw/docs/.cache/page.css',
      '/raw/docs/./.cache/page.css',
      '/raw/.html-comments/permissions.json',
      '/raw/docs/.%2e/.%2e/secret.txt',
      '/raw/docs/page.html%00.txt',
      '/render/..%2fsecret.html',
      '/v/..%2fsecret',
      '/api/file?path=..%2fsecret.html',
      '/api/file/html?path=../secret',
      // Static files: public/ sits next to server.js and lib/.
      '/../server.js',
      '/..%2fserver.js',
      '/%2e%2e/server.js',
      '/vendor/..%2f..%2fserver.js',
      '/..%5clib%5chttp.js',
      '/%2e%2e%5cpackage.json',
    ];
    for (const url of attempts) {
      const res = await get(url);
      assert.ok([400, 404].includes(res.status), `${url} answered ${res.status}`);
      assert.ok(!res.body.includes(SECRET), `${url} leaked the secret`);
      assert.ok(!res.body.includes('require('), `${url} leaked source code`);
    }
  });

  await t.test('content types come from a fixed table; unknown and prototype-named extensions are octet-stream', async () => {
    const cases = [
      ['/raw/docs/page.html', 'text/html; charset=UTF-8'],
      ['/raw/docs/alpha.pdf', 'application/pdf'],
      ['/raw/x.constructor', 'application/octet-stream'],
      // PDF.js is loaded as a module script, which browsers refuse unless it is JavaScript.
      ['/vendor/pdfjs/pdf.min.mjs', 'application/javascript; charset=UTF-8'],
      ['/vendor/pdfjs/wasm/openjpeg.wasm', 'application/wasm'],
      ['/styles.css', 'text/css; charset=UTF-8'],
    ];
    for (const [url, type] of cases) {
      const res = await get(url);
      assert.strictEqual(res.status, 200, url);
      assert.strictEqual(res.headers['content-type'], type, url);
    }
  });

  await t.test('download names are quoted or encoded, never able to break the header', async () => {
    const quoted = await get(`/raw/${encodeURIComponent('quo"te\r\nX-Injected: 1.md')}?download=1`);
    assert.strictEqual(quoted.status, 200);
    assert.strictEqual(quoted.headers['x-injected'], undefined);
    assert.strictEqual(
      quoted.headers['content-disposition'],
      `attachment; filename="quo\\"te??X-Injected: 1.md"; filename*=UTF-8''quo%22te%0D%0AX-Injected%3A%201.md`
    );
    // Latin-1 stays readable in the quoted name; anything else is only in filename*.
    const unicode = await get(`/raw/${encodeURIComponent('résumé €.md')}?download=1`);
    assert.strictEqual(
      unicode.headers['content-disposition'],
      `attachment; filename="résumé ?.md"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%E2%82%AC.md`
    );
  });

  await t.test('byte ranges: one range is served, unsatisfiable ones are 416, anything else gets the whole file', async () => {
    const url = '/raw/docs/alpha.pdf';
    const first = await get(url, { range: 'bytes=2-5' });
    assert.strictEqual(first.status, 206);
    assert.strictEqual(first.body, 'cdef');
    assert.strictEqual(first.headers['content-range'], 'bytes 2-5/26');
    assert.strictEqual(first.headers['content-length'], '4');

    const suffix = await get(url, { range: 'bytes=-3' });
    assert.strictEqual(suffix.status, 206);
    assert.strictEqual(suffix.body, 'xyz');

    const open = await get(url, { range: 'bytes=24-' });
    assert.strictEqual(open.body, 'yz');
    // The end is clamped to the file, never read past it.
    const clamped = await get(url, { range: 'bytes=20-9999' });
    assert.strictEqual(clamped.status, 206);
    assert.strictEqual(clamped.body, 'uvwxyz');
    assert.strictEqual(clamped.headers['content-range'], 'bytes 20-25/26');

    const beyond = await get(url, { range: 'bytes=26-30' });
    assert.strictEqual(beyond.status, 416);
    assert.strictEqual(beyond.headers['content-range'], 'bytes */26');
    assert.ok(!beyond.body.includes('abc'));

    // Overlapping and adjacent ranges merge into one; disjoint ones fall back to 200.
    const merged = await get(url, { range: 'bytes=0-2,3-4,1-3' });
    assert.strictEqual(merged.status, 206);
    assert.strictEqual(merged.body, 'abcde');
    const disjoint = await get(url, { range: 'bytes=0-1,5-6' });
    assert.strictEqual(disjoint.status, 200);
    assert.strictEqual(disjoint.body, ALPHABET);

    const etag = first.headers.etag;
    assert.strictEqual((await get(url, { range: 'bytes=0-0', 'if-range': etag })).body, 'a');
    assert.strictEqual((await get(url, { range: 'bytes=0-0', 'if-range': '"stale"' })).body, ALPHABET);
  });

  await t.test('conditional requests: a matching ETag is 304 without a body, a failed If-Match is 412', async () => {
    const full = await get('/raw/docs/page.html');
    const cached = await get('/raw/docs/page.html', { 'if-none-match': full.headers.etag });
    assert.strictEqual(cached.status, 304);
    assert.strictEqual(cached.body, '');
    assert.strictEqual(cached.headers['content-type'], undefined);
    // A no-cache request revalidates in full.
    assert.strictEqual((await get('/raw/docs/page.html', { 'if-none-match': full.headers.etag, 'cache-control': 'no-cache' })).status, 200);
    assert.strictEqual((await get('/raw/docs/page.html', { 'if-match': '"other"' })).status, 412);

    const tree = await get('/api/tree');
    assert.match(tree.headers.etag, /^W\/"/);
    assert.strictEqual((await get('/api/tree', { 'if-none-match': tree.headers.etag })).status, 304);
  });

  await t.test('bodies over the limit are 413 whether or not they declare a length, and nothing is written', async () => {
    const declared = await request(port, 'PUT', '/api/upload/big.md', { body: 'x'.repeat(1001) });
    assert.strictEqual(declared.status, 413);
    const streamed = await request(port, 'PUT', '/api/upload/big.md', { chunks: Array(40).fill('x'.repeat(100)) });
    assert.strictEqual(streamed.status, 413);
    assert.strictEqual(fs.existsSync(path.join(ROOT, 'big.md')), false);
    const atLimit = await request(port, 'PUT', '/api/upload/fits.md', { body: 'x'.repeat(1000) });
    assert.strictEqual(atLimit.status, 200);

    const json = { 'content-type': 'application/json' };
    const bigJson = JSON.stringify({ text: 'x'.repeat(5 * 1024 * 1024) });
    const comment = await request(port, 'POST', '/api/file/comments?path=docs/page', { headers: json, chunks: [bigJson] });
    assert.strictEqual(comment.status, 413);
    assert.match(JSON.parse(comment.body).error, /^body too large/);
    // A missing body is an empty upload, not a crash.
    const empty = await new Promise((resolve) => {
      const socket = require('net').connect(port, '127.0.0.1', () =>
        socket.end('PUT /api/upload/none.md HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n')
      );
      let out = '';
      socket.on('data', (d) => (out += d));
      socket.on('end', () => resolve(out));
    });
    assert.match(empty, /^HTTP\/1.1 400 /);
    assert.match(empty, /"empty body"/);
  });

  await t.test('JSON bodies: only objects and arrays, only UTF-8, never compressed', async () => {
    const post = (headers, body) => request(port, 'POST', '/api/file/comments?path=docs/page', { headers, body });
    assert.strictEqual((await post({ 'content-type': 'application/json' }, '"just a string"')).status, 400);
    assert.strictEqual((await post({ 'content-type': 'application/json' }, '{"broken"')).status, 400);
    assert.strictEqual((await post({ 'content-type': 'application/json; charset=latin1' }, '{}')).status, 415);
    assert.strictEqual((await post({ 'content-type': 'application/json', 'content-encoding': 'gzip' }, '{}')).status, 415);
    // Not JSON-typed: ignored rather than parsed, so the route sees no anchor.
    const plain = await post({ 'content-type': 'text/plain' }, '{"anchor":{"startIdx":0,"length":1},"text":"x"}');
    assert.deepStrictEqual(JSON.parse(plain.body), { error: 'anchor required' });
  });

  await t.test('repeated or bracketed query keys never select a file', async () => {
    assert.strictEqual((await get('/api/file?path=docs/page')).status, 200);
    assert.strictEqual((await get('/api/file?path=docs/page&path=docs/page')).status, 404);
    assert.strictEqual((await get('/api/file?path[]=docs/page')).status, 404);
    assert.strictEqual((await get('/api/file?path[a]=docs/page')).status, 404);
  });

  await t.test('routes ignore case and one trailing slash; undecodable parameters are 400', async () => {
    assert.strictEqual((await get('/API/TREE/')).status, 200);
    assert.strictEqual((await get('/api/tree//')).status, 404);
    assert.strictEqual((await get('/raw/%E0%A4%A')).status, 400);
    assert.strictEqual((await request(port, 'DELETE', '/api/file/comments/%E0?path=docs/page')).status, 400);
    const missing = await get('/no/such/<route>');
    assert.strictEqual(missing.status, 404);
    assert.ok(!missing.body.includes('<route>'));
    assert.strictEqual(missing.headers['content-security-policy'], "default-src 'none'");
  });
});

test('under BASE_PATH, only the prefix is served, and the bare prefix redirects to add its slash', { timeout: 30000 }, async (t) => {
  const port = 40000 + Math.floor(Math.random() * 10000);
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), ROOT], {
    env: { ...process.env, BASE_PATH: '/reviews', PORT: String(port), HOST: '127.0.0.1', NODE_ENV: 'production' },
    stdio: 'ignore',
  });
  t.after(() => child.kill());
  for (let i = 0; i < 50; i++) {
    try {
      await request(port, 'GET', '/health');
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  const get = (url) => request(port, 'GET', url);

  const bare = await get('/reviews?x=1');
  assert.strictEqual(bare.status, 301);
  assert.strictEqual(bare.headers.location, '/reviews/?x=1');
  assert.strictEqual((await get('/reviews/')).status, 200);
  assert.match((await get('/reviews/')).body, /<base href="\/reviews\/" \/>/);
  assert.strictEqual((await get('/reviews/vendor/pdfjs/pdf.min.mjs')).status, 200);
  assert.strictEqual((await get('/reviews/raw/docs/page.html')).status, 200);
  assert.strictEqual((await get('/REVIEWS/api/tree')).status, 200);
  assert.strictEqual((await get('/')).headers.location, '/reviews/');
  assert.strictEqual((await get('/health')).status, 200);
  for (const url of ['/raw/docs/page.html', '/vendor/pdfjs/pdf.min.mjs', '/api/tree', '/reviewsx/api/tree', '/reviews/..%2fserver.js']) {
    assert.strictEqual((await get(url)).status, 404, url);
  }
});
