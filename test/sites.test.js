const { test } = require('node:test');
const assert = require('node:assert');
const { once } = require('node:events');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-site-test-'));
process.env.HTML_DIR = ROOT;
process.env.UPLOADS_ENABLED = '1';
process.env.VERSIONS_KEEP = '2';
process.env.TRUST_IDENTITY_HEADER = 'X-Test-User';
process.env.DEFAULT_VISIBILITY = 'everyone';
// Inside the served root, so tests can try to replace or move it.
process.env.COMMENTS_DIR = path.join(ROOT, 'data', 'comments');
process.env.SITE_MAX_BYTES = '4000';
process.env.PENDING_BLOBS_MAX_BYTES = '6000';
delete process.env.BASE_PATH;

const { app } = require('../server.js');

const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');

test('sites', async (t) => {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => server.close());

  const json = async (url, { method = 'GET', body, headers = {} } = {}) => {
    const res = await fetch(`${base}${url}`, {
      method,
      headers: body === undefined ? headers : { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  // Publish { path: text } as the site at folder, uploading only missing blobs.
  const publish = async (folder, contents, extra = {}, headers = {}) => {
    const files = Object.fromEntries(Object.entries(contents).map(([p, text]) => [p, { sha256: sha(text) }]));
    const { body } = await json('/api/blobs/missing', { method: 'POST', body: { hashes: Object.values(files).map((f) => f.sha256) } });
    for (const text of Object.values(contents)) {
      if (body.missing.includes(sha(text))) await fetch(`${base}/api/blobs/${sha(text)}`, { method: 'PUT', body: text });
    }
    return json(`/api/sites/publish?path=${folder}`, { method: 'POST', body: { files, ...extra }, headers });
  };
  const raw = async (rel, headers = {}) => {
    const res = await fetch(`${base}/raw/${rel}`, { headers });
    return { status: res.status, text: await res.text() };
  };
  const site = (css, js = 'console.log(1)') => ({
    'index.html': '<html><head><link rel="stylesheet" href="assets/app.css"></head><body><p>Welcome home</p><a href="about.html">About</a></body></html>',
    'about.html': '<html><body><p>About this site</p></body></html>',
    'assets/app.css': css,
    [`assets/app.${sha(js).slice(0, 6)}.js`]: js,
  });

  await t.test('a blob must match its hash', async () => {
    const res = await fetch(`${base}/api/blobs/${sha('a')}`, { method: 'PUT', body: 'b' });
    assert.strictEqual(res.status, 400);
  });

  await t.test('publish writes pages and assets; the tree lists only pages', async () => {
    const first = await publish('docs/app', site('h1{color:red}'));
    assert.strictEqual(first.status, 200, JSON.stringify(first.body));
    assert.strictEqual(first.body.revision, 1);
    assert.deepEqual(first.body.pages.map((p) => p.path), ['docs/app/about', 'docs/app/index']);
    assert.strictEqual((await raw('docs/app/assets/app.css')).text, 'h1{color:red}');
    const tree = (await json('/api/tree')).body;
    const app = tree.children.find((c) => c.name === 'docs').children.find((c) => c.name === 'app');
    assert.strictEqual(app.site, true);
    assert.deepEqual(app.children.map((c) => c.name), ['about.html', 'index.html']);
    const meta = (await json('/api/file?path=docs/app/index')).body;
    assert.strictEqual(meta.site, 'docs/app');
    assert.strictEqual(meta.editable, false);
  });

  await t.test('republish swaps the build, removes old files, and keeps comments', async () => {
    const created = await json('/api/file/comments?path=docs/app/index', {
      method: 'POST',
      body: { anchor: { startIdx: 0, length: 12, quote: 'Welcome home' }, text: 'Warmer greeting?' },
    });
    assert.strictEqual(created.status, 200);
    const oldJs = Object.keys(site('')).find((p) => p.endsWith('.js'));
    const second = await publish('docs/app', site('h1{color:blue}', 'console.log(2)'), { revision: 1 });
    assert.strictEqual(second.status, 200, JSON.stringify(second.body));
    assert.strictEqual(second.body.revision, 2);
    assert.deepEqual(second.body.changed, ['assets/app.css']);
    assert.deepEqual(second.body.removed, [oldJs]);
    assert.strictEqual((await raw(`docs/app/${oldJs}`)).status, 404);
    assert.strictEqual((await raw('docs/app/assets/app.css')).text, 'h1{color:blue}');
    const comments = (await json('/api/file?path=docs/app/index')).body.comments;
    assert.strictEqual(comments[0].text, 'Warmer greeting?');
    // No staging or swap folders are left behind.
    assert.deepEqual(fs.readdirSync(path.join(ROOT, 'docs')), ['app']);
  });

  await t.test('a publish over a revision the client has not seen is refused unless forced', async () => {
    const stale = await publish('docs/app', site('h1{color:green}'), { revision: 1 });
    assert.strictEqual(stale.status, 409);
    assert.strictEqual(stale.body.code, 'SITE_CONFLICT');
    assert.strictEqual(stale.body.revision, 2);
    assert.strictEqual((await raw('docs/app/assets/app.css')).text, 'h1{color:blue}');
    const forced = await publish('docs/app', site('h1{color:green}'), { force: true });
    assert.strictEqual(forced.body.revision, 3);
  });

  await t.test('single files in a site change only by republishing it', async () => {
    const upload = await fetch(`${base}/api/upload/docs/app/about.html`, { method: 'PUT', body: '<p>x</p>' });
    assert.strictEqual(upload.status, 409);
    assert.strictEqual((await upload.json()).code, 'SITE_FILE');
    assert.strictEqual((await fetch(`${base}/api/upload/docs/app/about.html`, { method: 'DELETE' })).status, 409);
    const move = await json('/api/move', { method: 'POST', body: { from: 'docs/app/about.html', to: 'docs/about.html' } });
    assert.strictEqual(move.status, 409);
    const into = await json('/api/move', { method: 'POST', body: { from: 'docs/app/assets', to: 'elsewhere' } });
    assert.strictEqual(into.status, 409);
  });

  await t.test('a removed page with open comments is reported; a move carries its threads', async () => {
    const pages = site('h1{color:green}');
    const renamed = { ...pages, 'welcome.html': pages['index.html'] };
    delete renamed['index.html'];
    const dropped = await publish('docs/app', renamed, { revision: 3 });
    assert.deepEqual(dropped.body.removedPages, [{ path: 'docs/app/index', file: 'docs/app/index.html', openCount: 1 }]);
    // Put index back, then rename it with a move.
    await publish('docs/app', pages, { revision: 4 });
    const moved = await publish('docs/app', renamed, { revision: 5, moves: { 'index.html': 'welcome.html' } });
    assert.strictEqual(moved.status, 200, JSON.stringify(moved.body));
    assert.deepEqual(moved.body.removedPages, []);
    assert.strictEqual((await json('/api/file?path=docs/app/welcome')).body.comments[0].text, 'Warmer greeting?');
    const redirect = await fetch(`${base}/v/docs/app/index`, { redirect: 'manual' });
    assert.match(redirect.headers.get('location'), /\/v\/docs\/app\/welcome$/);
  });

  await t.test('restoring a site version brings back its pages and assets together', async () => {
    const { body } = await json('/api/sites/versions?path=docs/app');
    assert.strictEqual(body.versions.length, 2);
    const withIndex = body.versions.find((v) => v.revision === 5);
    const restored = await json(`/api/sites/versions/${withIndex.id}/restore?path=docs/app`, { method: 'POST' });
    assert.strictEqual(restored.status, 200, JSON.stringify(restored.body));
    assert.strictEqual(restored.body.revision, 7);
    assert.strictEqual((await raw('docs/app/index.html')).status, 200);
    assert.strictEqual((await raw('docs/app/welcome.html')).status, 404);
  });

  await t.test('publishing over a folder of loose files needs force', async () => {
    await fetch(`${base}/api/upload/notes/readme.md`, { method: 'PUT', body: '# Notes\n' });
    const refused = await publish('notes', site('a{}'));
    assert.strictEqual(refused.status, 409);
    assert.strictEqual(refused.body.code, 'FOLDER_EXISTS');
    assert.strictEqual(fs.existsSync(path.join(ROOT, 'notes', 'readme.md')), true);
    assert.strictEqual((await publish('notes/inner', site('a{}'))).status, 200);
    const nested = await publish('notes', site('a{}'), { force: true });
    assert.strictEqual(nested.status, 400);
  });

  await t.test('one permissions entry covers every page and asset of a site', async () => {
    const owner = { 'X-Test-User': 'eric@corp.com' };
    const first = await publish('private/app', site('p{}'), {}, owner);
    assert.strictEqual(first.status, 200);
    const shared = await json('/api/file/permissions?path=private/app/about', { method: 'PUT', body: { visibility: 'private' }, headers: owner });
    assert.strictEqual(shared.status, 200);
    assert.strictEqual(shared.body.owner, 'eric@corp.com');
    assert.strictEqual((await raw('private/app/assets/app.css')).status, 404);
    assert.strictEqual((await raw('private/app/index.html')).status, 404);
    assert.strictEqual((await raw('private/app/assets/app.css', owner)).status, 200);
    assert.strictEqual((await json('/api/sites?path=private/app')).status, 404);
    const intruder = await publish('private/app', site('p{color:red}'), { force: true }, { 'X-Test-User': 'mallory@corp.com' });
    assert.strictEqual(intruder.status, 404);
    assert.strictEqual((await raw('private/app/assets/app.css', owner)).text, 'p{}');
  });

  await t.test('owner-only mode on a site covers every page and its comments', async () => {
    const owner = { 'X-Test-User': 'eric@corp.com' };
    const other = { 'X-Test-User': 'ann@corp.com' };
    assert.strictEqual((await publish('team/app', site('q{}'), {}, owner)).status, 200);
    const set = await json('/api/file/permissions?path=team/app/index', { method: 'PUT', body: { visibility: 'everyone', mutations: 'owner' }, headers: owner });
    assert.strictEqual(set.status, 200);
    assert.strictEqual((await json('/api/sites?path=team/app')).body.mutations, 'owner');
    // Anyone still reads and comments; only the owner republishes or deletes.
    assert.strictEqual((await raw('team/app/assets/app.css')).status, 200);
    assert.strictEqual((await publish('team/app', site('q{color:red}'), { force: true }, other)).status, 403);
    assert.strictEqual((await json('/api/sites?path=team/app', { method: 'DELETE', headers: other })).status, 403);
    const archive = await json('/api/archive?path=team/app/about', { method: 'POST', body: { archived: true }, headers: other });
    assert.strictEqual(archive.status, 403);
    const comment = await json('/api/file/comments?path=team/app/about', {
      method: 'POST',
      body: { anchor: { startIdx: 0, length: 5, quote: 'About' }, text: 'mine' },
      headers: other,
    });
    assert.strictEqual(comment.status, 200);
    const ownerDelete = await json(`/api/file/comments/${comment.body.id}?path=team/app/about`, { method: 'DELETE', headers: owner });
    assert.strictEqual(ownerDelete.status, 403);
    assert.strictEqual((await publish('team/app', site('q{color:blue}'), { force: true }, owner)).status, 200);
  });

  await t.test('deleted restricted files and sites keep their path claimed', async () => {
    const owner = { 'X-Test-User': 'eric@corp.com' };
    const mallory = { 'X-Test-User': 'mallory@corp.com' };
    // A private document, deleted: its comments and entry stay.
    await fetch(`${base}/api/upload/claimed/notes.md`, { method: 'PUT', body: '# Notes\n', headers: owner });
    await json('/api/file/permissions?path=claimed/notes', { method: 'PUT', body: { visibility: 'private' }, headers: owner });
    await fetch(`${base}/api/upload/claimed/notes.md`, { method: 'DELETE', headers: owner });
    assert.strictEqual((await publish('claimed', site('x{}'), { force: true }, mallory)).status, 403);
    // A private site, deleted: no one else can move a folder onto its path.
    assert.strictEqual((await json('/api/sites?path=private/app', { method: 'DELETE', headers: owner })).status, 200);
    await publish('loose/app', site('y{}'), {}, mallory);
    const takeover = await json('/api/move', { method: 'POST', body: { from: 'loose/app', to: 'private/app' }, headers: mallory });
    assert.strictEqual(takeover.status, 403);
    assert.strictEqual((await publish('private/app', site('z{}'), {}, mallory)).status, 404);
  });

  await t.test('a deleted or moved restricted site keeps covering its folder', async () => {
    const owner = { 'X-Test-User': 'eric@corp.com' };
    const mallory = { 'X-Test-User': 'mallory@corp.com' };
    await publish('vault', site('v{}'), {}, owner);
    await json('/api/file/permissions?path=vault/about', { method: 'PUT', body: { visibility: 'private' }, headers: owner });
    await json('/api/file/comments?path=vault/about', { method: 'POST', body: { anchor: { startIdx: 0, length: 5, quote: 'About' }, text: 'secret thread' }, headers: owner });
    await json('/api/sites?path=vault', { method: 'DELETE', headers: owner });
    const upload = await fetch(`${base}/api/upload/vault/about.html`, { method: 'PUT', body: '<p>About</p>', headers: mallory });
    assert.strictEqual(upload.status, 404);
    assert.strictEqual((await publish('vault/sub', site('m{}'), {}, mallory)).status, 404);
    assert.strictEqual((await publish('vault', site('v{}'), {}, owner)).status, 200);
    assert.strictEqual((await json('/api/file?path=vault/about', { headers: owner })).body.comments[0].text, 'secret thread');
    // Moved away: the old folder stays claimed too.
    assert.strictEqual((await json('/api/move', { method: 'POST', body: { from: 'vault', to: 'vault2' }, headers: owner })).status, 200);
    const squat = await fetch(`${base}/api/upload/vault/about.html`, { method: 'PUT', body: '<p>x</p>', headers: mallory });
    assert.strictEqual(squat.status, 404);
  });

  await t.test('a folder holding the comment store can be neither replaced nor moved', async () => {
    assert.strictEqual((await publish('data', site('d{}'), { force: true })).status, 400);
    assert.strictEqual((await json('/api/move', { method: 'POST', body: { from: 'data', to: 'data2' } })).status, 404);
    assert.ok(fs.existsSync(path.join(ROOT, 'data', 'comments', 'sites.json')));
  });

  await t.test('force replaces documents but never hidden or other files', async () => {
    fs.mkdirSync(path.join(ROOT, 'project', '.git'), { recursive: true });
    fs.writeFileSync(path.join(ROOT, 'project', '.git', 'config'), '[core]');
    fs.writeFileSync(path.join(ROOT, 'project', 'main.c'), 'int main;');
    fs.writeFileSync(path.join(ROOT, 'project', 'README.md'), '# R');
    const refused = await publish('project', site('p{}'), { force: true });
    assert.strictEqual(refused.status, 409);
    assert.strictEqual(refused.body.code, 'FOLDER_HAS_OTHER_FILES');
    assert.deepEqual(refused.body.files.sort(), ['project/.git/config', 'project/main.c']);
    assert.ok(fs.existsSync(path.join(ROOT, 'project', 'main.c')));
  });

  await t.test('the size cap counts a repeated file once per path', async () => {
    const big = 'x'.repeat(1000);
    const files = { 'index.html': '<p>hi</p>' };
    for (let i = 0; i < 5; i++) files[`copy${i}.txt`] = big;
    const res = await publish('big', files);
    assert.strictEqual(res.status, 413);
    assert.strictEqual(fs.existsSync(path.join(ROOT, 'big')), false);
  });

  await t.test('only someone who may change a page reports anchor status', async () => {
    const owner = { 'X-Test-User': 'eric@corp.com' };
    await publish('locked', { 'index.html': '<p>Text</p><script>1</script>' }, {}, owner);
    await json('/api/file/permissions?path=locked/index', { method: 'PUT', body: { visibility: 'everyone', mutations: 'owner' }, headers: owner });
    const c = await json('/api/file/comments?path=locked/index', { method: 'POST', body: { anchor: { startIdx: 0, length: 4, quote: 'Text' }, text: 'n' }, headers: owner });
    const { modifiedAt } = (await json('/api/file?path=locked/index')).body;
    const anon = await json('/api/file/anchor-status?path=locked/index', { method: 'POST', body: { modifiedAt, stale: [c.body.id] } });
    assert.strictEqual(anon.status, 403);
    const own = await json('/api/file/anchor-status?path=locked/index', { method: 'POST', body: { modifiedAt, stale: [c.body.id] }, headers: owner });
    assert.strictEqual(own.status, 200);
  });

  await t.test("checking for content doesn't reveal a private site's files", async () => {
    const owner = { 'X-Test-User': 'eric@corp.com' };
    const secret = 'top secret css';
    await publish('hidden', { 'index.html': '<p>h</p>', 'a.css': secret }, {}, owner);
    await json('/api/file/permissions?path=hidden/index', { method: 'PUT', body: { visibility: 'private' }, headers: owner });
    const check = (headers) => json('/api/blobs/missing', { method: 'POST', body: { hashes: [sha(secret)] }, headers });
    assert.deepEqual((await check({})).body.missing, [sha(secret)]);
    assert.deepEqual((await check(owner)).body.missing, []);
  });

  await t.test('moving a site folder moves its record, and deleting it keeps comments', async () => {
    await json('/api/file/comments?path=docs/app/about', {
      method: 'POST',
      body: { anchor: { startIdx: 0, length: 10, quote: 'About this' }, text: 'Say more' },
    });
    const move = await json('/api/move', { method: 'POST', body: { from: 'docs/app', to: 'apps/main' } });
    assert.strictEqual(move.status, 200, JSON.stringify(move.body));
    assert.strictEqual((await json('/api/sites?path=apps/main')).body.revision, 7);
    assert.strictEqual((await json('/api/sites?path=docs/app')).status, 404);
    assert.strictEqual((await json('/api/file?path=apps/main/about')).body.comments[0].text, 'Say more');
    const del = await json('/api/sites?path=apps/main', { method: 'DELETE' });
    assert.strictEqual(del.status, 200);
    assert.strictEqual(fs.existsSync(path.join(ROOT, 'apps', 'main')), false);
    await publish('apps/main', site('h1{}'));
    assert.strictEqual((await json('/api/file?path=apps/main/about')).body.comments[0].text, 'Say more');
  });

  await t.test('unpublished uploads have a quota', async () => {
    const put = (text) => fetch(`${base}/api/blobs/${sha(text)}`, { method: 'PUT', body: text });
    assert.strictEqual((await put('a'.repeat(2500))).status, 200);
    const over = await put('b'.repeat(3600));
    assert.strictEqual(over.status, 507);
    assert.strictEqual((await over.json()).code, 'BLOB_QUOTA');
  });
});
