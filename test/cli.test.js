const { test, after } = require('node:test');
const assert = require('node:assert');
const { execFile, spawn } = require('node:child_process');
const { once } = require('node:events');
const { promisify } = require('node:util');
const fs = require('fs');
const os = require('os');
const path = require('path');

const exec = promisify(execFile);
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-cli-test-'));
process.env.HTML_DIR = ROOT;
process.env.UPLOADS_ENABLED = '1';
// Children inherit this, so publish state never touches the real home dir.
process.env.HTML_COMMENTS_STATE = path.join(ROOT, '.state', 'publish-state.json');
delete process.env.BASE_PATH;
delete process.env.TRUST_IDENTITY_HEADER;

fs.writeFileSync(path.join(ROOT, 'review.md'), '# Review\n\nSome copy.\n');

const { app } = require('../server.js');
const CLI = path.join(__dirname, '..', 'cli.js');

function runWithInput(args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve(stdout) : reject(new Error(stderr || stdout)));
    child.stdin.end(input);
  });
}

test('agent CLI supports the review workflow', async (t) => {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => server.close());

  const created = await fetch(`${base}/api/file/comments?path=review`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      anchor: { startIdx: 0, length: 6, quote: 'Review' },
      text: 'Clarify this section',
      author: 'reviewer',
    }),
  });
  const comment = await created.json();

  const run = async (...args) => JSON.parse((await exec(process.execPath, [CLI, ...args, '--server', base])).stdout);

  const home = await run();
  assert.strictEqual(home.counts.needingReview, 1);
  assert.match(home.next_step, /show/);

  const list = await run('list');
  assert.strictEqual(list.count, 1);
  assert.strictEqual(list.documents[0].path, 'review');

  const shown = await run('show', 'review', '--content');
  assert.match(shown.content, /<h1 id="review">Review<\/h1>/);

  const unqueued = await run('poll', '--path', 'review', '--timeout', '2');
  assert.strictEqual(unqueued.review.comments[0].id, comment.id);
  assert.strictEqual(unqueued.review.lease, undefined);
  assert.match(unqueued.next_step, /nothing to ack/);

  const sent = await run('queue', 'review');
  assert.strictEqual(sent.source, 'cli');
  const queued = await run('queue');
  assert.strictEqual(queued.count, 1);
  assert.strictEqual(queued.jobs[0].status, 'queued');
  assert.strictEqual(queued.jobs[0].source, 'cli');
  const queuedEvent = (await run('updates')).events.find((e) => e.kind === 'queued');
  assert.strictEqual(queuedEvent.author, 'agent');
  assert.strictEqual(queuedEvent.source, 'cli');

  const polled = await run('poll', '--path', 'review', '--timeout', '2', '--lease', '30');
  assert.strictEqual(polled.review.path, 'review');
  assert.strictEqual(polled.review.comments.length, 1);
  assert.strictEqual(polled.prompt, undefined);

  const replied = JSON.parse(await runWithInput(
    ['reply', 'review', comment.id, '--stdin', '--resolve', '--server', base],
    'Updated the copy\nwith more detail'
  ));
  assert.strictEqual(replied.comment.resolved, true);
  assert.strictEqual(replied.reply.text, 'Updated the copy\nwith more detail');
  assert.strictEqual(replied.reply.author, 'agent');

  const acked = await run('ack', polled.review.id, polled.review.lease.id);
  assert.strictEqual(acked.acknowledged, true);
  assert.strictEqual((await run('queue')).count, 0);

  const empty = await run('list');
  assert.strictEqual(empty.count, 0);
  assert.match(empty.next_step, /No open documents/);
});

test('publish refuses to overwrite an in-viewer edit it has not seen', async (t) => {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => server.close());
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const run = async (args, env = {}) => {
    try {
      const { stdout } = await exec(process.execPath, [CLI, ...args, '--server', base], { env: { ...process.env, ...env } });
      return { code: 0, json: JSON.parse(stdout) };
    } catch (error) {
      return { code: error.code, json: JSON.parse(error.stdout) };
    }
  };
  const local = path.join(ROOT, '.state', 'page.html');
  const live = () => fs.readFileSync(path.join(ROOT, 'pages', 'page.html'), 'utf8');
  fs.mkdirSync(path.dirname(local), { recursive: true });
  fs.writeFileSync(local, '<p>generated v1</p>');

  const first = await run(['publish', local, '--to', 'pages/page.html']);
  assert.strictEqual(first.code, 0);
  assert.strictEqual(first.json.document.source, 'cli');

  // The reviewer saves in the viewer's editor, exactly as viewer.js does.
  await sleep(10);
  const meta = await (await fetch(`${base}/api/file?path=pages/page`)).json();
  const saved = await fetch(`${base}/api/upload/pages/page.html`, {
    method: 'PUT',
    headers: { 'X-Document-Modified-At': meta.modifiedAt, 'X-Upload-Source': 'editor', 'X-Upload-Author': encodeURIComponent('Zoë') },
    body: '<p>reviewer edit</p>',
  });
  assert.strictEqual(saved.status, 200);

  // The agent regenerates and republishes: refused, with when and how it changed.
  await sleep(10);
  fs.writeFileSync(local, '<p>generated v2</p>');
  const refused = await run(['publish', local, '--to', 'pages/page.html']);
  assert.strictEqual(refused.code, 1);
  assert.strictEqual(refused.json.error.code, 'PUBLISH_CONFLICT');
  assert.match(refused.json.error.message, /an in-viewer edit by Zoë/);
  assert.strictEqual(refused.json.error.details.inViewerEdit, true);
  assert.strictEqual(refused.json.error.details.modifiedAt, (await saved.clone().json()).modifiedAt);
  assert.match(refused.json.error.hint, /html-comments fetch pages\/page --out/);
  assert.strictEqual(live(), '<p>reviewer edit</p>');

  // A publisher with no memory of the path (fresh machine) is refused too.
  const fresh = await run(['publish', local, '--to', 'pages/page.html'], { HTML_COMMENTS_STATE: path.join(ROOT, '.state', 'other.json') });
  assert.strictEqual(fresh.json.error?.code, 'PUBLISH_CONFLICT');
  assert.strictEqual(live(), '<p>reviewer edit</p>');

  // Fetch, merge, publish succeeds without --force.
  const merged = path.join(ROOT, '.state', 'merged.html');
  const fetched = await run(['fetch', 'pages/page', '--out', merged]);
  assert.strictEqual(fs.readFileSync(merged, 'utf8'), '<p>reviewer edit</p>');
  assert.strictEqual(fetched.json.file, 'pages/page.html');
  fs.writeFileSync(merged, '<p>reviewer edit</p><p>generated v2</p>');
  await sleep(10);
  const republished = await run(['publish', merged, '--to', 'pages/page.html']);
  assert.strictEqual(republished.code, 0, JSON.stringify(republished.json));
  assert.strictEqual(live(), '<p>reviewer edit</p><p>generated v2</p>');

  // --force overwrites, but every replaced version is kept and restorable.
  await sleep(10);
  const forced = await run(['publish', local, '--to', 'pages/page.html', '--force'], { HTML_COMMENTS_STATE: path.join(ROOT, '.state', 'other.json') });
  assert.strictEqual(forced.code, 0);
  assert.strictEqual(live(), '<p>generated v2</p>');
  const versions = await run(['versions', 'pages/page']);
  assert.deepStrictEqual(versions.json.versions.map((v) => v.source), ['cli', 'editor', 'cli']);
  const editorVersion = versions.json.versions[1];
  assert.strictEqual(editorVersion.author, 'Zoë');
  assert.deepStrictEqual(editorVersion.replacedBy, { source: 'cli', author: 'agent' });
  const old = path.join(ROOT, '.state', 'old.html');
  await run(['fetch', 'pages/page', '--version', editorVersion.id, '--out', old]);
  assert.strictEqual(fs.readFileSync(old, 'utf8'), '<p>reviewer edit</p>');
  await sleep(10);
  const restored = await run(['restore', 'pages/page', editorVersion.id]);
  assert.strictEqual(restored.code, 0);
  assert.strictEqual(live(), '<p>reviewer edit</p>');
  assert.strictEqual(restored.json.document.source, 'restore');

  const sources = (await (await fetch(`${base}/api/updates`)).json()).events
    .filter((e) => e.kind === 'uploaded' && e.file === 'pages/page.html')
    .map((e) => e.source);
  assert.deepStrictEqual(sources, ['cli', 'editor', 'cli', 'cli', 'restore']);
});

test('reply leaves a resolved thread resolved unless --reopen is passed', async (t) => {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => server.close());
  fs.writeFileSync(path.join(ROOT, 'replies.md'), '# Replies\n');
  const comment = await (await fetch(`${base}/api/file/comments?path=replies`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ anchor: { startIdx: 0, length: 7, quote: 'Replies' }, text: 'Fix', author: 'reviewer' }),
  })).json();
  const run = async (...args) => JSON.parse((await exec(process.execPath, [CLI, ...args, '--server', base])).stdout);
  const state = async () => (await (await fetch(`${base}/api/file/comments?path=replies&status=all`)).json()).comments[0];

  await run('reply', 'replies', comment.id, 'Fixed', '--resolve');
  // An anonymous PATCH resolve records no resolver, so the CLI's opt-out matters.
  await fetch(`${base}/api/file/comments/${comment.id}?path=replies`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ resolved: false }),
  });
  await fetch(`${base}/api/file/comments/${comment.id}?path=replies`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ resolved: true }),
  });
  await run('reply', 'replies', comment.id, 'Also renamed the heading');
  assert.strictEqual((await state()).resolved, true);
  await run('reply', 'replies', comment.id, 'Needs another look', '--reopen');
  assert.strictEqual((await state()).resolved, false);
});

test('agent CLI fails loudly on unknown commands', async () => {
  await assert.rejects(
    exec(process.execPath, [CLI, 'lsit']),
    (error) => {
      assert.strictEqual(error.code, 2);
      const body = JSON.parse(error.stdout);
      assert.strictEqual(body.error.code, 'USAGE_ERROR');
      assert.match(body.error.message, /unknown command/);
      return true;
    }
  );
});

after(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
});

test('publish <dir> publishes a site, uploading only changed files', async (t) => {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => server.close());
  const run = async (args, env = {}) => {
    try {
      const { stdout } = await exec(process.execPath, [CLI, ...args, '--server', base], { env: { ...process.env, ...env } });
      return { code: 0, json: JSON.parse(stdout) };
    } catch (error) {
      return { code: error.code, json: JSON.parse(error.stdout) };
    }
  };
  const dist = path.join(ROOT, '.state', 'dist');
  fs.mkdirSync(path.join(dist, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(dist, 'index.html'), '<link rel="stylesheet" href="assets/app.css"><p>Home</p>');
  fs.writeFileSync(path.join(dist, 'assets', 'app.css'), 'p{color:red}');

  const first = await run(['publish', dist, '--to', 'apps/demo']);
  assert.strictEqual(first.code, 0, JSON.stringify(first.json));
  assert.strictEqual(first.json.site.uploaded, 2);
  fs.writeFileSync(path.join(dist, 'assets', 'app.css'), 'p{color:blue}');
  const second = await run(['publish', dist, '--to', 'apps/demo']);
  assert.strictEqual(second.json.site.uploaded, 1);
  assert.deepStrictEqual(second.json.site.changed, ['assets/app.css']);
  assert.strictEqual(await (await fetch(`${base}/raw/apps/demo/assets/app.css`)).text(), 'p{color:blue}');

  // Another publisher that never saw revision 2 is refused until it fetches.
  const other = { HTML_COMMENTS_STATE: path.join(ROOT, '.state', 'site-other.json') };
  const refused = await run(['publish', dist, '--to', 'apps/demo'], other);
  assert.strictEqual(refused.json.error.code, 'PUBLISH_CONFLICT');
  const out = path.join(ROOT, '.state', 'fetched');
  assert.strictEqual((await run(['fetch', 'apps/demo', '--out', out], other)).json.revision, 2);
  assert.strictEqual(fs.readFileSync(path.join(out, 'assets', 'app.css'), 'utf8'), 'p{color:blue}');
  assert.strictEqual((await run(['publish', dist, '--to', 'apps/demo'], other)).code, 0);

  fs.writeFileSync(path.join(dist, 'index.html'), '<script type="module" src="/assets/index.js"></script>');
  const absolute = await run(['publish', dist, '--to', 'apps/demo']);
  assert.strictEqual(absolute.json.error.code, 'ROOT_ABSOLUTE_PATHS');
});
