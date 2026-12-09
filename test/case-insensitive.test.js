const { test } = require('node:test');
const assert = require('node:assert');
const { once } = require('node:events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { makeCaseInsensitive } = require('./fixtures/case-insensitive-fs');

// On a case-insensitive disk (macOS, Windows), docs/SECRET.html opens
// docs/secret.html. Permissions, comment stores, and COMMENTS_DIR must see the
// stored spelling, or a different letter case slips past every check. This
// file runs the server on a simulated case-insensitive disk;
// HC_REAL_CASE_INSENSITIVE_DIR runs it on a real one, such as a Mac's APFS.
const REAL = process.env.HC_REAL_CASE_INSENSITIVE_DIR;
const ROOT = fs.mkdtempSync(path.join(REAL || os.tmpdir(), 'hc-case-test-'));
if (!REAL) makeCaseInsensitive(ROOT);
process.env.HTML_DIR = ROOT;
process.env.UPLOADS_ENABLED = '1';
process.env.TRUST_IDENTITY_HEADER = 'X-Test-User';
// A visible COMMENTS_DIR inside the root: the shape #84 guards against.
process.env.COMMENTS_DIR = path.join(ROOT, 'team', 'comments');
delete process.env.DEFAULT_VISIBILITY;
delete process.env.DEFAULT_MUTATIONS;
delete process.env.BASE_PATH;

fs.mkdirSync(path.join(ROOT, 'docs'));
fs.mkdirSync(path.join(ROOT, 'team'));

const { app } = require('../server.js');
const ALICE = 'alice@corp.com';

test('letter case does not get past permissions on a case-insensitive disk', async (t) => {
  // Confirms the disk really ignores case; otherwise every check below passes trivially.
  fs.writeFileSync(path.join(ROOT, 'probe.txt'), '');
  assert.ok(fs.existsSync(path.join(ROOT, 'PROBE.txt')), 'disk under test is case-sensitive');

  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => server.close());
  const req = (method, url, user, body) =>
    fetch(`${base}${url}`, {
      method,
      redirect: 'manual',
      headers: { ...(user ? { 'X-Test-User': user } : {}), ...(typeof body === 'object' ? { 'Content-Type': 'application/json' } : {}) },
      body: typeof body === 'object' ? JSON.stringify(body) : body,
    });
  const secret = () => fs.readFileSync(path.join(ROOT, 'docs', 'secret.html'), 'utf8');

  assert.strictEqual((await req('PUT', '/api/upload/docs/secret.html', ALICE, '<p>alice only</p>')).status, 200);
  const comment = await req('POST', '/api/file/comments?path=docs/secret', ALICE, {
    anchor: { startIdx: 0, length: 5, quote: 'alice' },
    text: 'private note',
  });
  assert.strictEqual(comment.status, 200);

  await t.test('reads under another spelling are refused for outsiders', async () => {
    for (const url of [
      '/api/file/html?path=docs/SECRET.html',
      '/api/file/html?path=DOCS/secret.html',
      '/api/file/html?path=docs/secret.HTML',
      '/api/file?path=docs/Secret',
      '/api/file/comments?path=docs/SECRET',
      '/api/file/versions?path=docs/SECRET',
      '/raw/docs/Secret.html',
      '/v/docs/SECRET',
    ]) {
      const res = await req('GET', url);
      assert.strictEqual(res.status, 404, url);
      assert.ok(!(await res.text()).includes('alice only'), url);
    }
  });

  await t.test('the owner reaches the same doc and comments under any spelling', async () => {
    const meta = await (await req('GET', '/api/file?path=docs/SECRET', ALICE)).json();
    assert.strictEqual(meta.file, 'docs/secret.html');
    assert.strictEqual(meta.path, 'docs/secret');
    assert.deepStrictEqual(meta.comments.map((c) => c.text), ['private note']);
    const viewer = await req('GET', '/v/docs/SECRET', ALICE);
    assert.strictEqual(viewer.status, 302);
    assert.strictEqual(viewer.headers.get('location'), '/v/docs/secret');
  });

  await t.test('writes, moves, and deletes under another spelling are refused for outsiders', async () => {
    assert.strictEqual((await req('PUT', '/api/upload/docs/SECRET.html', null, '<p>pwned</p>')).status, 404);
    assert.strictEqual((await req('PUT', '/api/upload/Docs/secret.html', null, '<p>pwned</p>')).status, 404);
    assert.strictEqual((await req('POST', '/api/move', null, { from: 'docs/SECRET.html', to: 'docs/mine.html' })).status, 404);
    assert.strictEqual((await req('POST', '/api/move', null, { from: 'DOCS', to: 'mine' })).status, 403);
    assert.strictEqual((await req('DELETE', '/api/upload/docs/Secret.html')).status, 404);
    assert.strictEqual((await req('PUT', '/api/file/permissions?path=docs/SECRET', null, { visibility: 'everyone' })).status, 404);
    assert.strictEqual((await req('POST', '/api/file/anchor-status?path=docs/SECRET', null, { modifiedAt: '', stale: [] })).status, 404);
    assert.strictEqual(secret(), '<p>alice only</p>');
  });

  await t.test('a folder holding COMMENTS_DIR cannot be moved under another spelling', async () => {
    assert.notStrictEqual((await req('POST', '/api/move', null, { from: 'TEAM', to: 'moved' })).status, 200);
    assert.ok(fs.existsSync(path.join(ROOT, 'team', 'comments', 'permissions.json')));
    assert.strictEqual((await req('GET', '/api/file/html?path=docs/secret')).status, 404);
    assert.strictEqual((await req('GET', '/api/file/html?path=TEAM/comments/permissions.json')).status, 404);
  });

  await t.test('a hidden folder stays hidden under another spelling', async () => {
    // A store left at the default location after moving to COMMENTS_DIR.
    fs.mkdirSync(path.join(ROOT, '.html-comments'));
    fs.writeFileSync(path.join(ROOT, '.html-comments', 'permissions.json'), '{"note":"LEFTOVER-SECRET"}');
    for (const p of ['.HTML-Comments/permissions.json', '.Html-Comments/PERMISSIONS', '.html-comments/Permissions.JSON']) {
      for (const url of [`/api/file?path=${p}`, `/api/file/html?path=${p}`, `/raw/${p}`, `/v?path=${p}`]) {
        const res = await req('GET', url);
        assert.strictEqual(res.status, 404, url);
        assert.ok(!(await res.text()).includes('LEFTOVER-SECRET'), url);
      }
    }
  });

  await t.test('a new file under an existing folder takes the folder\'s stored spelling', async () => {
    const res = await req('PUT', '/api/upload/DOCS/notes.md', null, '# Notes\n');
    assert.strictEqual(res.status, 200);
    assert.strictEqual((await res.json()).file, 'docs/notes.md');
    const tree = await (await req('GET', '/api/tree')).json();
    const docs = tree.children.find((c) => c.name === 'docs');
    assert.deepStrictEqual(docs.children.map((c) => c.file), ['docs/notes.md']);
  });
});
