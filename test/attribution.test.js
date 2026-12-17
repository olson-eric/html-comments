const { test } = require('node:test');
const assert = require('node:assert');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

// A proxy that stamps an email, a display name, and a token marker. The
// display name and agent label sit beside the email; nothing about access may
// depend on them.
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-attribution-test-'));
process.env.HTML_DIR = ROOT;
process.env.UPLOADS_ENABLED = '1';
process.env.TRUST_IDENTITY_HEADER = 'X-Test-User';
process.env.TRUST_DISPLAY_NAME_HEADER = 'X-Test-Name';
process.env.TRUST_AGENT_HEADER = 'X-Test-Via';
process.env.DEFAULT_VISIBILITY = 'everyone';
process.env.DEFAULT_MUTATIONS = 'owner';
for (const name of ['BASE_PATH', 'REQUIRE_IDENTITY', 'COMMENTS_DIR', 'LOG_MODE', 'COMMENT_TEXT_EDITS']) delete process.env[name];

const { app } = require('../server.js');

const ALICE = 'alice@corp.com';
const BOB = 'bob@corp.com';
const anchor = { startIdx: 2, length: 5, quote: 'Title' };

// node:http, so a test can send raw header bytes and repeated header lines.
function send(base, method, url, { headers = {}, body, raw } = {}) {
  return new Promise((resolve, reject) => {
    const payload = raw !== undefined ? Buffer.from(raw) : body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const h = Array.isArray(headers) ? [...headers] : Object.entries(headers).flat();
    // A raw header list gets no Host added for it.
    h.push('host', new URL(base).host);
    if (payload) h.push('content-length', String(payload.length));
    if (body !== undefined) h.push('content-type', 'application/json');
    const req = http.request(`${base}${url}`, { method, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json;
        try {
          json = JSON.parse(text);
        } catch {}
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('display name and agent label sit beside the verified identity', async (t) => {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => server.close());
  const as = (user, extra = {}) => ({ 'X-Test-User': user, ...extra });

  const up = await send(base, 'PUT', '/api/upload/doc.md', { raw: '# Title\n\nbody\n', headers: as(ALICE, { 'X-Test-Name': 'Alice Liddell' }) });
  assert.strictEqual(up.status, 200, up.text);

  await t.test('/api/root returns the display name only when the proxy sent one', async () => {
    const named = await send(base, 'GET', '/api/root', { headers: as(ALICE, { 'X-Test-Name': 'Alice Liddell' }) });
    assert.deepStrictEqual(named.json.identity, { user: ALICE, home: 'alice', name: 'Alice Liddell' });
    const plain = await send(base, 'GET', '/api/root', { headers: as(ALICE) });
    assert.deepStrictEqual(plain.json.identity, { user: ALICE, home: 'alice' });
  });

  await t.test('a UTF-8 display name from the proxy is decoded, not shown as Latin-1', async () => {
    const latin1 = Buffer.from('José Núñez', 'utf8').toString('latin1');
    const res = await send(base, 'GET', '/api/root', { headers: as(ALICE, { 'X-Test-Name': latin1 }) });
    assert.strictEqual(res.json.identity.name, 'José Núñez');
  });

  let comment;
  await t.test('a comment keeps the email as author, with the name and agent beside it', async () => {
    const res = await send(base, 'POST', '/api/file/comments?path=doc', {
      headers: as(ALICE, { 'X-Test-Name': 'Alice Liddell' }),
      // The body's author and agent are the client's claims.
      body: { anchor, text: 'hi', author: BOB, agent: 'pi' },
    });
    comment = res.json;
    assert.strictEqual(comment.author, ALICE);
    assert.strictEqual(comment.authorName, 'Alice Liddell');
    assert.strictEqual(comment.agent, 'pi');
    assert.strictEqual(comment.via, undefined);
  });

  await t.test('X-Agent-Name and the proxy token marker tag replies', async () => {
    const res = await send(base, 'POST', `/api/file/comments/${comment.id}/replies?path=doc`, {
      headers: as(ALICE, { 'X-Agent-Name': 'claude-code', 'X-Test-Via': 'token' }),
      body: { text: 'done' },
    });
    assert.deepStrictEqual(
      { author: res.json.author, agent: res.json.agent, via: res.json.via, authorName: res.json.authorName },
      { author: ALICE, agent: 'claude-code', via: 'token', authorName: undefined }
    );
  });

  await t.test('the change feed carries the same attribution', async () => {
    const { events } = (await send(base, 'GET', '/api/updates', { headers: as(ALICE) })).json;
    const created = events.find((e) => e.kind === 'created' && e.commentId === comment.id);
    assert.deepStrictEqual([created.author, created.authorName, created.agent], [ALICE, 'Alice Liddell', 'pi']);
    const replied = events.find((e) => e.kind === 'replied' && e.commentId === comment.id);
    assert.deepStrictEqual([replied.author, replied.agent, replied.via], [ALICE, 'claude-code', 'token']);
  });

  await t.test('untrusted text is cleaned: markup characters, controls and bidi marks, and length', async () => {
    const res = await send(base, 'POST', '/api/file/comments?path=doc', {
      headers: as(ALICE, { 'X-Test-Name': `<img src=x onerror=alert(1)>\u0085${'N'.repeat(200)}` }),
      body: { anchor, text: 'x', agent: '<script>alert("pi")</script>\u202e\n' + 'a'.repeat(100) },
    });
    // Names may hold any printable text; the viewer sets it as text.
    assert.strictEqual(res.json.authorName.length, 80);
    assert.ok(res.json.authorName.startsWith('<img src=x onerror=alert(1)> NNN'));
    assert.doesNotMatch(res.json.agent, /[<>()"\u202e\n]/);
    assert.ok(res.json.agent.length <= 40);
    assert.ok(res.json.agent.startsWith('script alert pi'));
  });

  await t.test('a bidi override in a display name is dropped', async () => {
    const res = await send(base, 'GET', '/api/root', { headers: as(ALICE, { 'X-Test-Name': Buffer.from('Eve\u202eecilA', 'utf8').toString('latin1') }) });
    assert.strictEqual(res.json.identity.name, 'Eve ecilA');
  });

  await t.test('repeated, oversized, or blank values are ignored', async () => {
    const twice = await send(base, 'POST', '/api/file/comments?path=doc', {
      headers: ['X-Test-User', ALICE, 'X-Test-Name', 'One', 'X-Test-Name', 'Two', 'X-Agent-Name', 'a', 'X-Agent-Name', 'b'],
      body: { anchor, text: 'x' },
    });
    assert.strictEqual(twice.json.authorName, undefined);
    assert.strictEqual(twice.json.agent, undefined);
    const huge = await send(base, 'POST', '/api/file/comments?path=doc', {
      headers: as(ALICE, { 'X-Test-Name': 'N'.repeat(5000) }),
      body: { anchor, text: 'x', agent: 'a'.repeat(50000) },
    });
    assert.strictEqual(huge.json.authorName, undefined);
    assert.strictEqual(huge.json.agent, undefined);
    const blank = await send(base, 'POST', '/api/file/comments?path=doc', {
      headers: as(ALICE, { 'X-Agent-Name': '<<<>>>' }),
      body: { anchor, text: 'x', agent: 42 },
    });
    assert.strictEqual(blank.json.agent, undefined);
  });

  await t.test('without an identity, names and agent labels are not recorded', async () => {
    const res = await send(base, 'POST', '/api/file/comments?path=doc', {
      headers: { 'X-Test-Name': 'Alice Liddell', 'X-Agent-Name': 'pi', 'X-Test-Via': 'token' },
      body: { anchor, text: 'x', author: 'someone', agent: 'pi' },
    });
    assert.strictEqual(res.json.author, 'someone');
    assert.deepStrictEqual([res.json.authorName, res.json.agent, res.json.via], [undefined, undefined, undefined]);
  });

  await t.test('author-only checks follow the email, never the name or agent', async () => {
    // Bob claims Alice's name and email as his display name and agent label.
    const bob = as(BOB, { 'X-Test-Name': 'Alice Liddell', 'X-Agent-Name': ALICE });
    const del = await send(base, 'DELETE', `/api/file/comments/${comment.id}?path=doc`, { headers: bob });
    assert.strictEqual(del.status, 403);
    const own = await send(base, 'DELETE', `/api/file/comments/${comment.id}?path=doc`, { headers: as(ALICE, { 'X-Agent-Name': 'pi' }) });
    assert.strictEqual(own.status, 200);
  });

  await t.test('uploads record attribution on the last write and on replaced versions', async () => {
    await send(base, 'PUT', '/api/upload/doc.md', { raw: '# Title\n\nv2\n', headers: as(ALICE, { 'X-Agent-Name': 'codex', 'X-Test-Via': 'token' }) });
    await send(base, 'PUT', '/api/upload/doc.md', { raw: '# Title\n\nv3\n', headers: as(ALICE, { 'X-Test-Name': 'Alice Liddell' }) });
    const { json } = await send(base, 'GET', '/api/file/versions?path=doc', { headers: as(ALICE) });
    assert.deepStrictEqual([json.lastWrite.author, json.lastWrite.authorName, json.lastWrite.agent], [ALICE, 'Alice Liddell', undefined]);
    const [newest] = json.versions;
    // The replaced content was v2, written by Alice's agent over a token.
    assert.deepStrictEqual([newest.author, newest.agent, newest.via], [ALICE, 'codex', 'token']);
    assert.deepStrictEqual([newest.replacedBy.author, newest.replacedBy.authorName], [ALICE, 'Alice Liddell']);
    const { events } = (await send(base, 'GET', '/api/updates', { headers: as(ALICE) })).json;
    const uploads = events.filter((e) => e.kind === 'uploaded');
    assert.deepStrictEqual(uploads.map((e) => e.agent), [undefined, 'codex', undefined]);
  });

  await t.test("an agent with the person's token receives the person's queued review", async () => {
    await send(base, 'POST', '/api/file/comments?path=doc', { headers: as(ALICE), body: { anchor, text: 'please fix' } });
    const queued = await send(base, 'POST', '/api/agent/queue?path=doc', { headers: as(ALICE), body: { source: 'viewer' } });
    assert.strictEqual(queued.status, 200);
    const bobs = await send(base, 'GET', '/api/agent/poll?timeout=1', { headers: as(BOB, { 'X-Agent-Name': 'pi' }) });
    assert.strictEqual(bobs.status, 204);
    const polled = await send(base, 'GET', '/api/agent/poll?timeout=1', { headers: as(ALICE, { 'X-Agent-Name': 'pi', 'X-Test-Via': 'token' }) });
    assert.strictEqual(polled.status, 200);
    assert.strictEqual(polled.json.job.requestedBy, ALICE);
  });
});

test('display name and token headers are ignored unless configured', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-attribution-off-'));
  fs.writeFileSync(path.join(root, 'doc.md'), '# Title\n');
  const port = 41000 + Math.floor(Math.random() * 9000);
  const env = { ...process.env, PORT: String(port), HOST: '127.0.0.1', TRUST_IDENTITY_HEADER: 'X-Test-User' };
  delete env.TRUST_DISPLAY_NAME_HEADER;
  delete env.TRUST_AGENT_HEADER;
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), root], { env, stdio: 'ignore' });
  t.after(() => {
    child.kill();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${port}`;
  let up = false;
  for (let i = 0; i < 50 && !up; i++) {
    try {
      up = (await fetch(`${base}/health`)).ok;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  assert.ok(up, 'server did not start');
  const headers = { 'X-Test-User': ALICE, 'X-Test-Name': 'Alice Liddell', 'X-Test-Via': 'token', 'X-Agent-Name': 'pi' };
  const res = await send(base, 'POST', '/api/file/comments?path=doc', { headers, body: { anchor, text: 'x' } });
  assert.strictEqual(res.json.author, ALICE);
  assert.strictEqual(res.json.authorName, undefined);
  assert.strictEqual(res.json.via, undefined);
  // The agent label is the client's own, so it needs no proxy setting.
  assert.strictEqual(res.json.agent, 'pi');
  const root2 = await send(base, 'GET', '/api/root', { headers });
  assert.deepStrictEqual(root2.json.identity, { user: ALICE, home: 'alice' });
});
