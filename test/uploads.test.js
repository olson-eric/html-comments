const { test, after } = require('node:test');
const assert = require('node:assert');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Each test file runs in its own process, so this file gets the writable
// configuration while server.test.js keeps asserting the read-only default.
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-up-test-'));
process.env.HTML_DIR = ROOT;
process.env.UPLOADS_ENABLED = '1';
process.env.UPLOAD_MAX_BYTES = '1000';
process.env.VERSIONS_KEEP = '2';
process.env.VIDEO_VERSIONS_KEEP = '1';
process.env.TRUST_IDENTITY_HEADER = 'X-Test-User';
// Signed-in uploads default to private; this file tests the upload flows
// themselves, so pin the open default (permissions.test.js covers sharing).
process.env.DEFAULT_VISIBILITY = 'everyone';
delete process.env.BASE_PATH;

fs.mkdirSync(path.join(ROOT, 'docs'));
fs.writeFileSync(path.join(ROOT, 'docs', 'spec.md'), '# Spec\n');

const { app } = require('../server.js');

test('upload API', async (t) => {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => server.close());

  await t.test('api/root reports uploads enabled, the size cap, and the visibility default', async () => {
    const root = await (await fetch(`${base}/api/root`)).json();
    assert.strictEqual(root.uploadsEnabled, true);
    assert.strictEqual(root.uploadMaxBytes, 1000);
    assert.strictEqual(root.defaultVisibility, 'everyone');
  });

  await t.test('DEFAULT_VISIBILITY=everyone keeps identified uploads open (but still owned)', async () => {
    await fetch(`${base}/api/upload/open/memo.md`, { method: 'PUT', body: '# Memo\n', headers: { 'X-Test-User': 'eric@corp.com' } });
    const p = await (await fetch(`${base}/api/file/permissions?path=open/memo`)).json();
    assert.strictEqual(p.visibility, 'everyone');
    assert.strictEqual(p.owner, 'eric@corp.com');
    // Visible to anonymous requests, like any unrestricted doc.
    assert.strictEqual((await fetch(`${base}/api/file?path=open/memo`)).status, 200);
  });

  await t.test('PUT creates a new file (and parent dirs) and reports doc path', async () => {
    const res = await fetch(`${base}/api/upload/reviews/intro.html`, {
      method: 'PUT',
      body: '<html><body>hello</body></html>',
    });
    assert.strictEqual(res.status, 200);
    const out = await res.json();
    assert.strictEqual(out.path, 'reviews/intro');
    assert.strictEqual(out.file, 'reviews/intro.html');
    assert.strictEqual(out.updated, false);
    assert.strictEqual(fs.readFileSync(path.join(ROOT, 'reviews', 'intro.html'), 'utf8'), '<html><body>hello</body></html>');
  });

  await t.test('PUT accepts JSON and JSONL and JSON comments re-anchor on update', async () => {
    const source = '{"status":"target"}\n';
    const created = await fetch(`${base}/api/upload/data/state.json`, { method: 'PUT', body: source });
    assert.strictEqual(created.status, 200);
    assert.strictEqual((await created.json()).path, 'data/state');

    const comment = await fetch(`${base}/api/file/comments?path=data/state`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        anchor: { startIdx: source.indexOf('target'), length: 6, quote: 'target', contextBefore: '"status":"', contextAfter: '"}\n' },
        text: 'Review this value',
      }),
    });
    assert.strictEqual(comment.status, 200);

    const updatedSource = '{"version":1,"status":"target"}\n';
    assert.strictEqual((await fetch(`${base}/api/upload/data/state.json`, { method: 'PUT', body: updatedSource })).status, 200);
    const comments = await (await fetch(`${base}/api/file/comments?path=data/state`)).json();
    assert.strictEqual(comments.comments[0].anchor.startIdx, updatedSource.indexOf('target'));

    const jsonl = await fetch(`${base}/api/upload/data/events.jsonl`, { method: 'PUT', body: '{"id":1}\n{"id":2}\n' });
    assert.strictEqual(jsonl.status, 200);
    assert.strictEqual((await jsonl.json()).path, 'data/events');
  });

  await t.test('PUT overwrites an existing path and comments survive', async () => {
    const created = await fetch(`${base}/api/upload/docs/spec.md`, { method: 'PUT', body: '# Spec v2\n' });
    assert.strictEqual((await created.json()).updated, true);

    const comment = await fetch(`${base}/api/file/comments?path=docs/spec`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ anchor: { startIdx: 0, length: 4, quote: 'Spec' }, text: 'nice', author: 'rev' }),
    });
    assert.strictEqual(comment.status, 200);

    await fetch(`${base}/api/upload/docs/spec.md`, { method: 'PUT', body: '# Spec v3\n' });
    const after = await (await fetch(`${base}/api/file/comments?path=docs/spec`)).json();
    assert.strictEqual(after.comments.length, 1);
    assert.strictEqual(after.comments[0].text, 'nice');
  });

  await t.test('editable metadata and optimistic write conflicts protect browser edits', async () => {
    const before = await (await fetch(`${base}/api/file?path=docs/spec`)).json();
    assert.strictEqual(before.editable, true);

    const saved = await fetch(`${base}/api/upload/docs/spec.md`, {
      method: 'PUT',
      headers: { 'X-Document-Modified-At': before.modifiedAt },
      body: '# Edited in browser\n',
    });
    assert.strictEqual(saved.status, 200);
    const savedBody = await saved.json();
    assert.match(savedBody.modifiedAt, /^\d{4}-\d\d-\d\dT/);

    const stale = await fetch(`${base}/api/upload/docs/spec.md`, {
      method: 'PUT',
      headers: { 'X-Document-Modified-At': before.modifiedAt },
      body: '# This must not overwrite the newer copy\n',
    });
    assert.strictEqual(stale.status, 409);
    assert.strictEqual((await stale.json()).error, 'document changed since editing began');
    assert.strictEqual(fs.readFileSync(path.join(ROOT, 'docs', 'spec.md'), 'utf8'), '# Edited in browser\n');
  });

  await t.test('inline image region anchors preserve image identity', async () => {
    await fetch(`${base}/api/upload/docs/inline-image.html`, {
      method: 'PUT',
      body: '<html><body><img src="chart.png" alt="Chart"></body></html>',
    });
    const anchor = {
      type: 'region', x: 0.1, y: 0.2, w: 0.3, h: 0.4,
      imageSrc: 'chart.png', imageIndex: 0, imageOccurrence: 0,
      imageWidth: 800, imageHeight: 600,
    };
    const created = await fetch(`${base}/api/file/comments?path=docs/inline-image`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ anchor, text: 'Move this data label' }),
    });
    assert.strictEqual(created.status, 200);
    assert.deepEqual((await created.json()).anchor, anchor);
  });

  await t.test('republish re-anchors exact, repeated, fuzzy, and deleted text', async () => {
    const makeDoc = async (name, text) => {
      await fetch(`${base}/api/upload/anchors/${name}.html`, {
        method: 'PUT',
        body: `<html><body>${text}</body></html>`,
      });
    };
    const comment = async (name, anchor) => {
      const res = await fetch(`${base}/api/file/comments?path=anchors/${name}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ anchor, text: name, author: 'reviewer' }),
      });
      assert.strictEqual(res.status, 200);
      return res.json();
    };
    const comments = async (name) =>
      (await (await fetch(`${base}/api/file?path=anchors/${name}`)).json()).comments;

    await makeDoc('shifted', 'before target after');
    await comment('shifted', { startIdx: 7, length: 6, quote: 'target', contextBefore: 'before ', contextAfter: ' after' });
    await makeDoc('shifted', 'new prefix before target after');
    const shifted = (await comments('shifted'))[0].anchor;
    assert.equal(shifted.startIdx, 18);
    assert.equal(shifted.quote, 'target');
    assert.equal(shifted.stale, undefined);

    await fetch(`${base}/api/upload/anchors/markdown.md`, { method: 'PUT', body: '# Heading\n\nBefore target after\n' });
    await comment('markdown', { startIdx: 15, length: 6, quote: 'target', contextBefore: 'HeadingBefore ', contextAfter: ' after\n' });
    await fetch(`${base}/api/upload/anchors/markdown.md`, { method: 'PUT', body: '# Heading\n\nNew intro\n\nBefore target after\n' });
    assert.equal((await comments('markdown'))[0].anchor.startIdx, 24);

    await makeDoc('repeated', 'right target');
    await comment('repeated', { startIdx: 6, length: 6, quote: 'target', contextBefore: 'right ', contextAfter: ' tail' });
    const repeatedText = 'left target middle right target tail';
    await makeDoc('repeated', repeatedText);
    assert.equal((await comments('repeated'))[0].anchor.startIdx, repeatedText.lastIndexOf('target'));

    await makeDoc('fuzzy', 'before quick brown fox after');
    await comment('fuzzy', { startIdx: 7, length: 15, quote: 'quick brown fox', contextBefore: 'before ', contextAfter: ' after' });
    await makeDoc('fuzzy', 'prefix before quick brown cat after');
    const fuzzy = (await comments('fuzzy'))[0].anchor;
    assert.equal(fuzzy.startIdx, 14);
    assert.equal(fuzzy.length, 15);
    assert.equal(fuzzy.quote, 'quick brown fox');
    assert.equal(fuzzy.stale, undefined);

    await makeDoc('orphan', 'before doomed selection after');
    await comment('orphan', { startIdx: 7, length: 16, quote: 'doomed selection', contextBefore: 'before ', contextAfter: ' after' });
    await makeDoc('orphan', 'before replacement is unrelated after');
    const orphan = (await comments('orphan'))[0].anchor;
    assert.equal(orphan.stale, true);
    assert.match(orphan.staleSince, /^\d{4}-\d\d-\d\dT/);
    assert.equal(orphan.quote, 'doomed selection');

    // A page with scripts: the quote is text the script writes, so the
    // server can't see it and must leave the decision to the viewer.
    const script = '<script>document.body.append("Built by JS")</script>';
    await makeDoc('scripted', `Static intro.${script}`);
    const built = await comment('scripted', { startIdx: 13, length: 11, quote: 'Built by JS', contextBefore: 'Static intro.', contextAfter: '' });
    await makeDoc('scripted', `Static intro, edited.${script}`);
    assert.equal((await comments('scripted'))[0].anchor.stale, undefined);
    const meta = await (await fetch(`${base}/api/file?path=anchors/scripted`)).json();
    assert.equal(meta.scripted, true);
    const report = (body) => fetch(`${base}/api/file/anchor-status?path=anchors/scripted`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    // A report about an older version of the page is refused.
    assert.equal((await report({ modifiedAt: '2000-01-01T00:00:00.000Z', stale: [built.id] })).status, 409);
    assert.deepEqual(await (await report({ modifiedAt: meta.modifiedAt, stale: [built.id] })).json(), { orphaned: 1, restored: 0 });
    assert.equal((await comments('scripted'))[0].anchor.stale, true);
    assert.deepEqual(await (await report({ modifiedAt: meta.modifiedAt, live: [built.id] })).json(), { orphaned: 0, restored: 1 });
    assert.equal((await comments('scripted'))[0].anchor.stale, undefined);
    // Static pages are decided by the server alone.
    const orphanMeta = await (await fetch(`${base}/api/file?path=anchors/orphan`)).json();
    const staticReport = await fetch(`${base}/api/file/anchor-status?path=anchors/orphan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ modifiedAt: orphanMeta.modifiedAt, live: [orphanMeta.comments[0].id] }),
    });
    assert.equal(staticReport.status, 400);

    await makeDoc('manual', 'old selected text');
    const manualComment = await comment('manual', { startIdx: 4, length: 8, quote: 'selected' });
    const newAnchor = { startIdx: 0, length: 3, quote: 'new', contextBefore: '', contextAfter: ' selected text' };
    const patched = await (await fetch(`${base}/api/file/comments/${manualComment.id}?path=anchors/manual`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ anchor: newAnchor }),
    })).json();
    assert.deepEqual(patched.anchor, newAnchor);
    assert.equal(patched.previousAnchors.length, 1);
    assert.equal(patched.previousAnchors[0].quote, 'selected');

    const events = (await (await fetch(`${base}/api/updates`)).json()).events;
    assert.ok(events.some((e) => e.kind === 'anchors_rewritten' && e.path === 'anchors/fuzzy' && e.fuzzy === 1));
    assert.ok(events.some((e) => e.kind === 'anchors_orphaned' && e.path === 'anchors/orphan' && e.count === 1));
    assert.ok(events.some((e) => e.kind === 'reattached' && e.path === 'anchors/manual'));
  });

  await t.test('a reply with now moves the comment to the text that replaced it', async () => {
    const publish = (name, text) =>
      fetch(`${base}/api/upload/replaced/${name}.html`, { method: 'PUT', body: `<html><body>${text}</body></html>` });
    const comment = async (name, quote, text) => {
      const startIdx = text.indexOf(quote);
      const res = await fetch(`${base}/api/file/comments?path=replaced/${name}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          anchor: {
            startIdx, length: quote.length, quote,
            contextBefore: text.slice(Math.max(0, startIdx - 40), startIdx),
            contextAfter: text.slice(startIdx + quote.length, startIdx + quote.length + 40),
          },
          text: 'rewrite this', author: 'reviewer',
        }),
      });
      return res.json();
    };
    const send = (name, id, route, body) => fetch(`${base}/api/file/comments/${id}/${route}?path=replaced/${name}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ author: 'agent', ...body }),
    });
    const stored = async (name) => (await (await fetch(`${base}/api/file?path=replaced/${name}`)).json()).comments[0];

    // The new text also appears in the intro, farther from where the old
    // text was; the nearer copy is chosen. The source wraps it across lines.
    const before = 'Intro: Slack messages, in both directions, are logged. Bullets: A Slack DM. Then email. Footer.';
    await publish('bullet', before);
    const { id } = await comment('bullet', 'A Slack DM', before);
    const after = 'Intro: Slack messages, in both directions, are logged. Bullets: Slack messages,\n  in both directions. Then email. Footer.';
    await publish('bullet', after);
    const done = await send('bullet', id, 'complete', { text: 'Changed: covers both directions', now: 'Slack messages, in both directions' });
    assert.equal(done.status, 200);
    const moved = (await done.json()).comment;
    assert.equal(moved.resolved, true);
    assert.equal(moved.anchor.startIdx, after.lastIndexOf('Slack messages,'));
    assert.equal(moved.anchor.quote, 'Slack messages,\n  in both directions');
    assert.equal(moved.anchor.replaces, 'A Slack DM');
    assert.equal(moved.anchor.contextBefore, after.slice(0, moved.anchor.startIdx).slice(-40));
    assert.equal(moved.anchor.contextAfter, '. Then email. Footer.');
    assert.deepEqual(moved.previousAnchors.map((a) => a.quote), ['A Slack DM']);
    const events = (await (await fetch(`${base}/api/updates`)).json()).events;
    assert.ok(events.some((e) => e.kind === 'reattached' && e.path === 'replaced/bullet' && e.commentId === id && e.author === 'agent'));

    // Republishing with more text above keeps the comment on the new text.
    await publish('bullet', `New first line. ${after}`);
    const republished = await stored('bullet');
    assert.equal(republished.anchor.startIdx, 'New first line. '.length + after.lastIndexOf('Slack messages,'));
    assert.equal(republished.anchor.replaces, 'A Slack DM');
    assert.equal(republished.anchor.stale, undefined);

    // Text that is not on the page is refused, on either route, and nothing
    // is written: no reply, no resolve, no new anchor.
    const text = 'Keep this sentence as it is.';
    await publish('missing', text);
    const missing = await comment('missing', 'as it is', text);
    for (const route of ['complete', 'replies']) {
      const refused = await send('missing', missing.id, route, { text: 'Changed', now: 'not on the page' });
      assert.equal(refused.status, 409);
      assert.match((await refused.json()).error, /now was not found in the published page; publish first/);
    }
    const unchanged = await stored('missing');
    assert.deepEqual(unchanged.replies, []);
    assert.equal(unchanged.resolved, false);
    assert.equal(unchanged.anchor.quote, 'as it is');
    assert.equal(unchanged.previousAnchors, undefined);
    assert.equal((await send('missing', missing.id, 'replies', { text: 'Changed', now: '  ' })).status, 400);

    // A plain reply can carry now too, and leaves the thread open.
    const reply = await send('missing', missing.id, 'replies', { text: 'Changed', now: 'Keep this' });
    assert.equal(reply.status, 200);
    const replaced = await stored('missing');
    assert.equal(replaced.anchor.replaces, 'as it is');
    assert.equal(replaced.replies.length, 1);
    assert.equal(replaced.resolved, false);
  });

  await t.test('identity header stamps authorship, overriding the body author', async () => {
    const res = await fetch(`${base}/api/file/comments?path=docs/spec`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Test-User': 'eric.olson@corp.com' },
      body: JSON.stringify({ anchor: { startIdx: 0, length: 4, quote: 'Spec' }, text: 'signed', author: 'spoofed' }),
    });
    const comment = await res.json();
    assert.strictEqual(comment.author, 'eric.olson@corp.com');

    const reply = await fetch(`${base}/api/file/comments/${comment.id}/replies?path=docs/spec`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Test-User': 'eric.olson@corp.com' },
      body: JSON.stringify({ text: 're', author: 'spoofed' }),
    });
    assert.strictEqual((await reply.json()).author, 'eric.olson@corp.com');
  });

  await t.test('without the header, the body author still applies', async () => {
    const res = await fetch(`${base}/api/file/comments?path=docs/spec`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ anchor: { startIdx: 0, length: 4, quote: 'Spec' }, text: 'plain', author: 'bob' }),
    });
    assert.strictEqual((await res.json()).author, 'bob');
  });

  await t.test('deleting a comment is reversible and hides it from active views', async () => {
    const created = await (await fetch(`${base}/api/file/comments?path=docs/spec`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ anchor: { startIdx: 0, length: 4, quote: 'Spec' }, text: 'restore me', author: 'bob' }),
    })).json();
    const deleted = await (await fetch(`${base}/api/file/comments/${created.id}?path=docs/spec`, {
      method: 'DELETE',
    })).json();
    assert.match(deleted.comment.deletedAt, /^\d{4}-\d\d-\d\dT/);

    const active = await (await fetch(`${base}/api/file?path=docs/spec`)).json();
    assert.equal(active.comments.some((comment) => comment.id === created.id), false);
    const trash = await (await fetch(`${base}/api/file/comments?path=docs/spec&status=deleted`)).json();
    assert.equal(trash.comments.some((comment) => comment.id === created.id), true);

    const restored = await (await fetch(`${base}/api/file/comments/${created.id}?path=docs/spec`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deleted: false }),
    })).json();
    assert.equal(restored.deletedAt, undefined);
    assert.equal(restored.text, 'restore me');
    const after = await (await fetch(`${base}/api/file?path=docs/spec`)).json();
    assert.equal(after.comments.some((comment) => comment.id === created.id), true);
  });

  await t.test('api/root reports identity and the derived home folder slug', async () => {
    const anon = await (await fetch(`${base}/api/root`)).json();
    assert.strictEqual(anon.identity, null);
    const known = await (await fetch(`${base}/api/root`, { headers: { 'X-Test-User': 'Eric.Olson@corp.com' } })).json();
    assert.deepStrictEqual(known.identity, { user: 'Eric.Olson@corp.com', home: 'eric_olson' });
    // The default "_" keeps hyphens as typed and trims only "_" from the ends.
    const home = async (user) => (await (await fetch(`${base}/api/root`, { headers: { 'X-Test-User': user } })).json()).identity.home;
    assert.strictEqual(await home('Mary-Jane.O+Neil@corp.com'), 'mary-jane_o_neil');
    assert.strictEqual(await home('-lead.@corp.com'), '-lead');
  });

  await t.test('traversal, hidden segments, and unsupported extensions are rejected', async () => {
    // Encoded traversal decodes server-side (raw ../ is normalized away by the
    // HTTP client before the request is even sent).
    for (const bad of ['..%2Fescape.html', 'docs%2F..%2F..%2Fescape.html', '.html-comments/x.html', 'docs/.hidden/x.html', 'docs/evil.sh', 'docs/plain.txt']) {
      const res = await fetch(`${base}/api/upload/${bad}`, { method: 'PUT', body: 'x' });
      assert.strictEqual(res.status, 400, `expected 400 for ${bad}`);
    }
    assert.strictEqual(fs.existsSync(path.join(path.dirname(ROOT), 'escape.html')), false);
  });

  await t.test('oversize uploads are rejected with 413', async () => {
    const res = await fetch(`${base}/api/upload/big.html`, { method: 'PUT', body: 'x'.repeat(2000) });
    assert.strictEqual(res.status, 413);
    assert.strictEqual(fs.existsSync(path.join(ROOT, 'big.html')), false);
  });

  await t.test('empty body is rejected', async () => {
    const res = await fetch(`${base}/api/upload/empty.html`, { method: 'PUT' });
    assert.strictEqual(res.status, 400);
  });

  await t.test('DELETE removes the file but keeps its comment store', async () => {
    await fetch(`${base}/api/upload/docs/gone.md`, { method: 'PUT', body: '# Gone\n' });
    await fetch(`${base}/api/file/comments?path=docs/gone`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ anchor: { startIdx: 0, length: 4, quote: 'Gone' }, text: 'bye', author: 'rev' }),
    });
    const del = await fetch(`${base}/api/upload/docs/gone`, { method: 'DELETE' });
    assert.strictEqual(del.status, 200);
    assert.strictEqual(fs.existsSync(path.join(ROOT, 'docs', 'gone.md')), false);

    // Re-upload restores the threads.
    await fetch(`${base}/api/upload/docs/gone.md`, { method: 'PUT', body: '# Gone again\n' });
    const back = await (await fetch(`${base}/api/file/comments?path=docs/gone`)).json();
    assert.strictEqual(back.comments.length, 1);
  });

  await t.test('replaced content is kept as versions, newest first, capped at VERSIONS_KEEP', async () => {
    for (const n of [1, 2, 3, 4]) {
      await fetch(`${base}/api/upload/docs/history.md`, { method: 'PUT', body: `# v${n}\n` });
    }
    const list = await (await fetch(`${base}/api/file/versions?path=docs/history`)).json();
    // VERSIONS_KEEP=2: v1 was dropped, v3 is newest.
    const bodies = await Promise.all(list.versions.map(async (v) =>
      (await fetch(`${base}/api/file/versions/${v.id}/raw?path=docs/history`)).text()));
    assert.deepStrictEqual(bodies, ['# v3\n', '# v2\n']);
    assert.strictEqual(list.lastWrite.source, 'upload');
    // The capped-out copy is gone from disk too, not just from the index.
    const hash = require('crypto').createHash('sha1').update('docs/history.md').digest('hex');
    const stored = fs.readdirSync(path.join(ROOT, '.html-comments', 'versions', hash));
    assert.strictEqual(stored.filter((f) => f !== 'index.json').length, 2);
  });

  await t.test('videos keep VIDEO_VERSIONS_KEEP versions instead of VERSIONS_KEEP', async () => {
    for (const n of [1, 2, 3]) {
      const res = await fetch(`${base}/api/upload/docs/clip.webm`, { method: 'PUT', body: `video ${n}` });
      assert.strictEqual(res.status, 200);
    }
    const list = await (await fetch(`${base}/api/file/versions?path=docs/clip`)).json();
    const bodies = await Promise.all(list.versions.map(async (v) =>
      (await fetch(`${base}/api/file/versions/${v.id}/raw?path=docs/clip`)).text()));
    assert.deepStrictEqual(bodies, ['video 2']);
  });

  await t.test('replacing a video flags timestamped comments until re-timed', async () => {
    await fetch(`${base}/api/upload/docs/cut.mp4`, { method: 'PUT', body: 'cut 1' });
    const post = (anchor) => fetch(`${base}/api/file/comments?path=docs/cut`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ anchor, text: 'note', author: 'r' }),
    }).then((r) => r.json());
    const whole = await post({ x: 0, y: 0, w: 1, h: 1 });
    const timed = await post({ x: 0, y: 0, w: 1, h: 1, time: 7.4 });
    const anchors = async () => Object.fromEntries((await (await fetch(`${base}/api/file/comments?path=docs/cut`)).json())
      .comments.map((c) => [c.id, c.anchor]));

    await fetch(`${base}/api/upload/docs/cut.mp4`, { method: 'PUT', body: 'cut 2' });
    let after = await anchors();
    assert.strictEqual(after[whole.id].stale, undefined);
    assert.strictEqual(after[timed.id].stale, true);
    assert.strictEqual(after[timed.id].time, 7.4);

    await fetch(`${base}/api/file/comments/${timed.id}?path=docs/cut`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ anchor: { x: 0, y: 0, w: 1, h: 1, time: 9 } }),
    });
    after = await anchors();
    assert.strictEqual(after[timed.id].stale, undefined);
    assert.strictEqual(after[timed.id].time, 9);
  });

  await t.test('an unwritable folder returns a JSON error naming the path', async () => {
    fs.mkdirSync(path.join(ROOT, 'locked'));
    fs.chmodSync(path.join(ROOT, 'locked'), 0o555);
    try {
      const res = await fetch(`${base}/api/upload/locked/page.html`, { method: 'PUT', body: '<p>x</p>' });
      assert.strictEqual(res.status, 500);
      const body = await res.json();
      assert.strictEqual(body.code, 'EACCES');
      assert.strictEqual(body.path, 'locked/page.html');
      assert.match(body.error, /cannot write locked\/page\.html: permission denied/);
    } finally {
      fs.chmodSync(path.join(ROOT, 'locked'), 0o755);
    }
  });
});

test('move and archive', async (t) => {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => server.close());
  const post = (url, body) =>
    fetch(`${base}${url}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  await t.test('file rename migrates comments and leaves a redirecting tombstone', async () => {
    await fetch(`${base}/api/upload/mv/old.md`, { method: 'PUT', body: '# Move me\n' });
    await post('/api/file/comments?path=mv/old', { anchor: { startIdx: 0, length: 4, quote: 'Move' }, text: 'keep me', author: 'rev' });

    const res = await post('/api/move', { from: 'mv/old', to: 'mv/new.md' });
    assert.strictEqual(res.status, 200);
    const out = await res.json();
    assert.strictEqual(out.path, 'mv/new');
    assert.strictEqual(fs.existsSync(path.join(ROOT, 'mv', 'new.md')), true);
    assert.strictEqual(fs.existsSync(path.join(ROOT, 'mv', 'old.md')), false);

    const comments = await (await fetch(`${base}/api/file/comments?path=mv/new`)).json();
    assert.strictEqual(comments.comments.length, 1);
    assert.strictEqual(comments.comments[0].text, 'keep me');

    const redir = await fetch(`${base}/v/mv/old`, { redirect: 'manual' });
    assert.strictEqual(redir.status, 302);
    assert.strictEqual(redir.headers.get('location'), '/v/mv/new');
  });

  await t.test('rename onto an existing file is rejected', async () => {
    await fetch(`${base}/api/upload/mv/taken.md`, { method: 'PUT', body: '# Taken\n' });
    const res = await post('/api/move', { from: 'mv/new', to: 'mv/taken.md' });
    assert.strictEqual(res.status, 409);
  });

  await t.test('folder rename migrates every descendant', async () => {
    await fetch(`${base}/api/upload/team/docs/a.md`, { method: 'PUT', body: '# A\n' });
    await fetch(`${base}/api/upload/team/docs/deep/b.md`, { method: 'PUT', body: '# B\n' });
    await post('/api/file/comments?path=team/docs/a', { anchor: { startIdx: 0, length: 1, quote: 'A' }, text: 'on a', author: 'rev' });

    const res = await post('/api/move', { from: 'team/docs', to: 'team/guides' });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(fs.existsSync(path.join(ROOT, 'team', 'guides', 'deep', 'b.md')), true);

    const comments = await (await fetch(`${base}/api/file/comments?path=team/guides/a`)).json();
    assert.strictEqual(comments.comments.length, 1);

    const redir = await fetch(`${base}/v/team/docs/a`, { redirect: 'manual' });
    assert.strictEqual(redir.status, 302);
    assert.strictEqual(redir.headers.get('location'), '/v/team/guides/a');
  });

  await t.test('archive is a flag: link and comments stay, tree reports it', async () => {
    await fetch(`${base}/api/upload/arch/done.md`, { method: 'PUT', body: '# Done\n' });
    const res = await post('/api/archive?path=arch/done', { archived: true });
    assert.strictEqual(res.status, 200);

    const tree = await (await fetch(`${base}/api/tree`)).json();
    const arch = tree.children.find((c) => c.name === 'arch');
    assert.strictEqual(arch.children[0].archived, true);

    // Still viewable and commentable at the same path.
    assert.strictEqual((await fetch(`${base}/v/arch/done`)).status, 200);
    const meta = await (await fetch(`${base}/api/file?path=arch/done`)).json();
    assert.strictEqual(meta.archived, true);

    const undo = await post('/api/archive?path=arch/done', { archived: false });
    assert.strictEqual((await undo.json()).archived, false);
    const tree2 = await (await fetch(`${base}/api/tree`)).json();
    assert.strictEqual(tree2.children.find((c) => c.name === 'arch').children[0].archived, undefined);
  });

  await t.test('archive flag follows a rename', async () => {
    await fetch(`${base}/api/upload/arch/keep.md`, { method: 'PUT', body: '# Keep\n' });
    await post('/api/archive?path=arch/keep', { archived: true });
    await post('/api/move', { from: 'arch/keep', to: 'arch/kept.md' });
    const tree = await (await fetch(`${base}/api/tree`)).json();
    const arch = tree.children.find((c) => c.name === 'arch');
    const kept = arch.children.find((c) => c.name === 'kept.md');
    assert.strictEqual(kept.archived, true);
  });
});

test('change feed', async (t) => {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => server.close());
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const t0 = (await (await fetch(`${base}/api/updates`)).json()).now;
  await sleep(5);

  await fetch(`${base}/api/upload/feed/doc.md`, {
    method: 'PUT',
    body: '# Feed\n',
    headers: { 'X-Test-User': 'eric@corp.com', 'X-Upload-Author': 'mallory' },
  });
  const created = await (await fetch(`${base}/api/file/comments?path=feed/doc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ anchor: { startIdx: 0, length: 4, quote: 'Feed' }, text: 'hi', author: 'rev' }),
  })).json();
  await fetch(`${base}/api/file/comments/${created.id}/replies?path=feed/doc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 're', author: 'rev2' }),
  });
  await fetch(`${base}/api/file/comments/${created.id}?path=feed/doc`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ resolved: true }),
  });
  await fetch(`${base}/api/file/comments/${created.id}?path=feed/doc`, { method: 'DELETE' });
  await fetch(`${base}/api/upload/feed/doc`, { method: 'DELETE', headers: { 'X-Author': 'agent' } });

  const { events, now } = await (await fetch(`${base}/api/updates?since=${encodeURIComponent(t0)}`)).json();
  const kinds = events.filter((e) => e.path === 'feed/doc').map((e) => e.kind);
  assert.deepStrictEqual(kinds, ['uploaded', 'created', 'replied', 'resolved', 'deleted', 'removed']);
  const uploaded = events.find((e) => e.kind === 'uploaded' && e.path === 'feed/doc');
  assert.strictEqual(uploaded.author, 'eric@corp.com');
  assert.strictEqual(uploaded.source, 'upload');
  // Without a verified identity, the client's named author is recorded instead.
  assert.strictEqual(events.find((e) => e.kind === 'removed' && e.path === 'feed/doc').author, 'agent');
  assert.strictEqual(uploaded.file, 'feed/doc.md');
  const replied = events.find((e) => e.kind === 'replied');
  assert.strictEqual(replied.commentId, created.id);
  assert.strictEqual(replied.author, 'rev2');

  // Polling with the returned `now` sees nothing new.
  await sleep(5);
  const again = await (await fetch(`${base}/api/updates?since=${encodeURIComponent(now)}`)).json();
  assert.deepStrictEqual(again.events, []);
});

test('uploads work under BASE_PATH', async (t) => {
  const port = 40000 + Math.floor(Math.random() * 10000);
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), ROOT], {
    env: { ...process.env, BASE_PATH: '/reviews', PORT: String(port), HOST: '127.0.0.1' },
    stdio: 'ignore',
  });
  t.after(() => child.kill());
  const base = `http://127.0.0.1:${port}`;

  let root;
  for (let i = 0; i < 50; i++) {
    try {
      root = await (await fetch(`${base}/reviews/api/root`)).json();
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  assert.ok(root, 'server did not start');
  assert.strictEqual(root.uploadsEnabled, true);

  const res = await fetch(`${base}/reviews/api/upload/prefixed.html`, { method: 'PUT', body: '<html>p</html>' });
  assert.strictEqual(res.status, 200);
  assert.strictEqual((await res.json()).path, 'prefixed');
  assert.strictEqual(fs.existsSync(path.join(ROOT, 'prefixed.html')), true);
});

test('served pages cannot run scripts as their viewer or make changes', async (t) => {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => server.close());
  const put = (rel, body) => fetch(`${base}/api/upload/${rel}`, { method: 'PUT', body });
  const csp = async (url) => (await fetch(`${base}${url}`)).headers.get('content-security-policy');
  const sandboxed = 'sandbox allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-modals';

  const page = '<p>Static</p><script>fetch("api/file/permissions")</script>';
  assert.strictEqual((await put('csp/evil.html', page)).status, 200);
  assert.strictEqual((await put('csp/evil.html', page + '<p>v2</p>')).status, 200);
  await put('csp/pic.svg', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  await put('csp/notes.md', '# Notes\n');
  await put('csp/paper.pdf', '%PDF-1.4\n');
  fs.writeFileSync(path.join(ROOT, 'csp', 'feed.xml'), '<x:script xmlns:x="http://www.w3.org/1999/xhtml">alert(1)</x:script>');

  // Every route that hands a browser document content, and non-doc assets
  // such as XML, which can run script when opened directly.
  for (const url of ['/raw/csp/evil.html', '/raw/csp/pic.svg', '/raw/csp/feed.xml', '/api/file/html?path=csp/evil', '/render/csp/notes.md']) {
    assert.strictEqual(await csp(url), sandboxed, url);
  }
  const versions = (await (await fetch(`${base}/api/file/versions?path=csp/evil`)).json()).versions;
  assert.strictEqual(await csp(`/api/file/versions/${versions[0].id}/raw?path=csp/evil`), sandboxed);
  // Browsers refuse to show a PDF in a sandbox.
  assert.strictEqual(await csp('/raw/csp/paper.pdf'), null);

  // The viewer frames a page with scripts where they run with no origin, and
  // the page agent comes inline, after the doctype so the page keeps its mode.
  const meta = await (await fetch(`${base}/api/file?path=csp/evil`)).json();
  assert.strictEqual(meta.sandboxed, true);
  assert.strictEqual((await (await fetch(`${base}/api/file?path=csp/notes`)).json()).sandboxed, undefined);
  await put('csp/app.html', '<!-- built --><!DOCTYPE html><title>App</title><script>go()</script>');
  const framed = await fetch(`${base}/raw/csp/app.html?hc-frame=abc`);
  assert.strictEqual(framed.headers.get('content-security-policy'), 'sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-modals');
  const html = await framed.text();
  assert.match(html, /^<!-- built --><!DOCTYPE html><script>[\s\S]*PageAgent\.connect\(\);<\/script><title>App<\/title><script>go\(\)<\/script>$/);
  // Publishing a page with scripts that loads files from this site warns,
  // since behind a cookie sign-in proxy those files won't load in the sandbox.
  const loads = '<link rel="stylesheet" href="app.css"><img src=logo.png><a href="other.html">x</a>';
  const warned = await (await put('csp/site.html', `${loads}<script src="https://cdn.example/react.js"></script><script>go()</script>`)).json();
  assert.deepStrictEqual(warned.localFiles, ['app.css', 'logo.png']);
  assert.match(warned.warning, /sign-in proxy that uses cookies/);
  assert.strictEqual((await (await put('csp/static.html', loads)).json()).warning, undefined);
  assert.strictEqual((await (await put('csp/cdn.html', '<script src="https://cdn.example/react.js"></script>')).json()).warning, undefined);

  // A page without scripts, or any other file, is never given scripts.
  assert.strictEqual(await csp('/raw/csp/pic.svg?hc-frame=abc'), sandboxed);
  await put('csp/plain.html', '<p>Plain</p>');
  const plain = await fetch(`${base}/raw/csp/plain.html?hc-frame=abc`);
  assert.strictEqual(plain.headers.get('content-security-policy'), sandboxed);
  assert.strictEqual(await plain.text(), '<p>Plain</p>');

  // A change requested by another site, or by a sandboxed page with no
  // origin, is refused before it is read; the app's own pages and clients
  // that send neither header, like the CLI, still work.
  const comment = (headers) =>
    fetch(`${base}/api/file/comments?path=csp/notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ anchor: { startIdx: 0, length: 5, quote: 'Notes' }, text: 'hi' }),
    });
  for (const headers of [{ 'Sec-Fetch-Site': 'cross-site' }, { 'Sec-Fetch-Site': 'same-site' }, { Origin: 'null' }]) {
    const res = await comment(headers);
    assert.strictEqual(res.status, 403, JSON.stringify(headers));
    assert.deepStrictEqual(await res.json(), { error: 'cross_site_request' });
  }
  assert.strictEqual((await comment({ 'Sec-Fetch-Site': 'same-origin', Origin: base })).status, 200);
  assert.strictEqual((await comment({})).status, 200);
  // Pages' images and CSS keep loading from anywhere, but the API answers
  // only the app's own pages, so a page's scripts can't read or poll it.
  assert.strictEqual((await fetch(`${base}/raw/csp/pic.svg`, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 200);
  for (const headers of [{ 'Sec-Fetch-Site': 'cross-site' }, { Origin: 'null' }]) {
    assert.strictEqual((await fetch(`${base}/api/file/html?path=csp/notes`, { headers })).status, 403);
    assert.strictEqual((await fetch(`${base}/api/agent/queue`, { headers })).status, 403);
  }
  assert.strictEqual((await fetch(`${base}/api/file/html?path=csp/notes`, { headers: { 'Sec-Fetch-Site': 'same-origin' } })).status, 200);
  assert.strictEqual((await comments('csp/notes')).length, 2);

  async function comments(doc) {
    return (await (await fetch(`${base}/api/file/comments?path=${doc}`)).json()).comments;
  }
});

test('PAGE_SCRIPTS=on serves pages without the sandbox', async (t) => {
  const port = 40000 + Math.floor(Math.random() * 10000);
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), ROOT], {
    env: { ...process.env, PAGE_SCRIPTS: 'on', PORT: String(port), HOST: '127.0.0.1' },
    stdio: 'ignore',
  });
  t.after(() => child.kill());
  fs.mkdirSync(path.join(ROOT, 'trusted'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'trusted', 'chart.html'), '<div id="c"></div><script>c.textContent = 1</script>');
  let res;
  for (let i = 0; i < 50 && !res; i++) {
    try {
      res = await fetch(`http://127.0.0.1:${port}/raw/trusted/chart.html`);
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.headers.get('content-security-policy'), null);
  const meta = await (await fetch(`http://127.0.0.1:${port}/api/file?path=trusted/chart`)).json();
  assert.strictEqual(meta.scripted, true);
  assert.strictEqual(meta.sandboxed, undefined);
  // Scripts already run on the app's origin, so there's no sandbox to frame.
  const framed = await fetch(`http://127.0.0.1:${port}/raw/trusted/chart.html?hc-frame=abc`);
  assert.strictEqual(framed.headers.get('content-security-policy'), null);
  assert.doesNotMatch(await framed.text(), /PageAgent/);
});

test('HOME_SLUG_SEPARATOR=- joins home folder words with hyphens', async (t) => {
  const port = 40000 + Math.floor(Math.random() * 10000);
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), ROOT], {
    env: { ...process.env, HOME_SLUG_SEPARATOR: '-', PORT: String(port), HOST: '127.0.0.1' },
    stdio: 'ignore',
  });
  t.after(() => child.kill());
  const home = async (user) => (await (await fetch(`http://127.0.0.1:${port}/api/root`, { headers: { 'X-Test-User': user } })).json()).identity.home;

  let first;
  for (let i = 0; i < 50 && first === undefined; i++) {
    try {
      first = await home('Eric.Olson@corp.com');
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  assert.strictEqual(first, 'eric-olson');
  assert.strictEqual(await home('Mary-Jane.O+Neil@corp.com'), 'mary-jane-o-neil');
  assert.strictEqual(await home('a.-_b@corp.com'), 'a-b');
  assert.strictEqual(await home('-lead_@corp.com'), 'lead');
});

after(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
});
