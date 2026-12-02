const { test, after } = require('node:test');
const assert = require('node:assert');
const { once } = require('node:events');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-agent-queue-test-'));
process.env.HTML_DIR = ROOT;
delete process.env.BASE_PATH;
delete process.env.TRUST_IDENTITY_HEADER;

fs.writeFileSync(path.join(ROOT, 'review.md'), '# Review\n\nSome copy.\n');
fs.writeFileSync(path.join(ROOT, 'other.md'), '# Other\n\nMore copy.\n');
fs.writeFileSync(path.join(ROOT, 'clean.md'), '# Clean\n\nNo comments.\n');
fs.writeFileSync(path.join(ROOT, 'batch.md'), '# Batch\n\nLong review.\n');
fs.writeFileSync(path.join(ROOT, 'quiet.md'), '# Quiet\n\nCron review.\n');
fs.writeFileSync(path.join(ROOT, 'asks.md'), '# Asks\n\nManager review.\n');

const { app } = require('../server.js');

test('review batches wake agents and remain durable until polled', async (t) => {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => server.close());

  const queue = () => fetch(`${base}/api/agent/queue?path=review`, { method: 'POST' });
  const create = (text) =>
    fetch(`${base}/api/file/comments?path=review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        anchor: { startIdx: 0, length: 6, quote: 'Review' },
        text,
        author: 'reviewer',
      }),
    });

  await t.test('an empty review cannot be queued', async () => {
    const res = await queue();
    assert.strictEqual(res.status, 400);
  });

  await create('First change');
  await create('Second change');

  await t.test('poll leases a durable batch until it is acknowledged', async () => {
    const queued = await queue();
    assert.strictEqual(queued.status, 200);
    assert.strictEqual((await queued.json()).commentCount, 2);

    const duplicate = await queue();
    assert.strictEqual(duplicate.status, 200);
    assert.strictEqual((await duplicate.json()).deduplicated, true);

    const status = await (await fetch(`${base}/api/agent/status?path=review`)).json();
    assert.strictEqual(status.queued, 1);

    const listed = await (await fetch(`${base}/api/agent/queue`)).json();
    assert.strictEqual(listed.count, 1);
    assert.strictEqual(listed.jobs[0].status, 'queued');

    const polled = await fetch(`${base}/api/agent/poll?timeout=1&lease=10`);
    assert.strictEqual(polled.status, 200);
    const payload = await polled.json();
    assert.strictEqual(payload.job.path, 'review');
    assert.deepStrictEqual(payload.job.comments.map((comment) => comment.text), ['First change', 'Second change']);
    assert.match(payload.prompt, /Address each comment/);

    const afterPoll = await (await fetch(`${base}/api/agent/status?path=review`)).json();
    assert.strictEqual(afterPoll.queued, 1);
    const leased = await (await fetch(`${base}/api/agent/queue`)).json();
    assert.strictEqual(leased.jobs[0].status, 'leased');

    const secondPoll = await fetch(`${base}/api/agent/poll?timeout=1`);
    assert.strictEqual(secondPoll.status, 204);

    const wrongAck = await fetch(`${base}/api/agent/jobs/${payload.job.id}/ack`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ leaseId: 'wrong' }),
    });
    assert.strictEqual(wrongAck.status, 409);

    const ack = await fetch(`${base}/api/agent/jobs/${payload.job.id}/ack`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ leaseId: payload.job.lease.id }),
    });
    assert.strictEqual(ack.status, 200);
    assert.strictEqual((await ack.json()).acknowledged, true);
    assert.strictEqual((await (await fetch(`${base}/api/agent/queue`)).json()).count, 0);
  });

  await t.test('an expired lease makes a job available again', async () => {
    await queue();
    const first = await (await fetch(`${base}/api/agent/poll?timeout=1&lease=1`)).json();
    await new Promise((resolve) => setTimeout(resolve, 1050));
    const second = await (await fetch(`${base}/api/agent/poll?timeout=1&lease=10`)).json();
    assert.strictEqual(second.job.id, first.job.id);
    assert.notStrictEqual(second.job.lease.id, first.job.lease.id);
    await fetch(`${base}/api/agent/jobs/${second.job.id}/ack`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ leaseId: second.job.lease.id }),
    });
  });

  await t.test('sending feedback wakes a waiting poll', async () => {
    const poll = fetch(`${base}/api/agent/poll?timeout=3`);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const status = await (await fetch(`${base}/api/agent/status?path=review`)).json();
    assert.strictEqual(status.agentWaiting, true);

    await queue();
    const response = await poll;
    assert.strictEqual(response.status, 200);
    const payload = await response.json();
    assert.strictEqual(payload.job.comments.length, 2);
    await fetch(`${base}/api/agent/jobs/${payload.job.id}/ack`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ leaseId: payload.job.lease.id }),
    });
  });

  await t.test('a path-specific poll leases only the selected document', async () => {
    await fetch(`${base}/api/file/comments?path=other`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        anchor: { startIdx: 0, length: 5, quote: 'Other' },
        text: 'Change the other document',
        author: 'reviewer',
      }),
    });
    await fetch(`${base}/api/agent/queue?path=other`, { method: 'POST' });
    await queue();

    const selected = await (await fetch(`${base}/api/agent/poll?path=review&timeout=1`)).json();
    assert.strictEqual(selected.job.path, 'review');
    await fetch(`${base}/api/agent/jobs/${selected.job.id}/ack`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ leaseId: selected.job.lease.id }),
    });

    const remaining = await (await fetch(`${base}/api/agent/poll?timeout=1`)).json();
    assert.strictEqual(remaining.job.path, 'other');
    await fetch(`${base}/api/agent/jobs/${remaining.job.id}/ack`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ leaseId: remaining.job.lease.id }),
    });
  });

  await t.test('a path-specific poll with nothing queued returns open comments', async () => {
    const res = await fetch(`${base}/api/agent/poll?path=review&timeout=1`);
    assert.strictEqual(res.status, 200);
    const payload = await res.json();
    assert.strictEqual(payload.job, null);
    assert.strictEqual(payload.review.path, 'review');
    assert.deepStrictEqual(payload.review.comments.map((comment) => comment.text), ['First change', 'Second change']);
    assert.strictEqual(payload.review.lease, undefined);
    assert.doesNotMatch(payload.prompt, /\/ack/);
    assert.strictEqual((await (await fetch(`${base}/api/agent/queue`)).json()).count, 0);

    const clean = await fetch(`${base}/api/agent/poll?path=clean&timeout=1`);
    assert.strictEqual(clean.status, 204);

    // Another agent holds the page's queued job, so its comments are not handed out twice.
    await queue();
    const leased = await (await fetch(`${base}/api/agent/poll?path=review&timeout=1&lease=10`)).json();
    const blocked = await fetch(`${base}/api/agent/poll?path=review&timeout=1`);
    assert.strictEqual(blocked.status, 204);
    await fetch(`${base}/api/agent/jobs/${leased.job.id}/ack`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ leaseId: leased.job.lease.id }),
    });
  });

  await t.test('resolving or deleting queued comments shrinks and then drops the batch', async () => {
    const add = async (text) => {
      const res = await fetch(`${base}/api/file/comments?path=clean`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ anchor: { startIdx: 0, length: 5, quote: 'Clean' }, text, author: 'reviewer' }),
      });
      return (await res.json()).id;
    };
    const queued = async () => (await (await fetch(`${base}/api/agent/queue`)).json()).jobs;
    const first = await add('Fix one');
    const second = await add('Fix two');
    await fetch(`${base}/api/agent/queue?path=clean`, { method: 'POST' });
    const leased = await (await fetch(`${base}/api/agent/poll?path=clean&timeout=1&lease=10`)).json();

    await fetch(`${base}/api/file/comments/${first}/complete?path=clean`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Done', author: 'agent' }),
    });
    const [remaining] = await queued();
    assert.deepStrictEqual(remaining.comments.map((comment) => comment.id), [second]);
    assert.strictEqual(remaining.status, 'leased');

    await fetch(`${base}/api/file/comments/${second}?path=clean`, { method: 'DELETE' });
    assert.deepStrictEqual(await queued(), []);

    // The agent's ack after resolving everything still succeeds.
    const ack = await fetch(`${base}/api/agent/jobs/${leased.job.id}/ack`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ leaseId: leased.job.lease.id }),
    });
    assert.strictEqual(ack.status, 200);
    assert.strictEqual((await ack.json()).alreadyRemoved, true);

    // An unleased batch is dropped too, so no later poll is handed resolved comments.
    const third = await add('Fix three');
    await fetch(`${base}/api/agent/queue?path=clean`, { method: 'POST' });
    await fetch(`${base}/api/file/comments/${third}?path=clean`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resolved: true }),
    });
    assert.deepStrictEqual(await queued(), []);
    assert.strictEqual((await fetch(`${base}/api/agent/poll?timeout=1`)).status, 204);
  });

  await t.test('a batch records its source, and anonymous events carry the named author', async () => {
    const since = new Date().toISOString();
    const comments = await (await fetch(`${base}/api/file/comments?path=review`)).json();
    const target = comments.comments[0];
    // Header values must be Latin-1, so clients percent-encode the name.
    const reviewer = { 'X-Author': encodeURIComponent('Zoë 李') };
    await fetch(`${base}/api/file/comments/${target.id}?path=review`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...reviewer },
      body: JSON.stringify({ resolved: true }),
    });
    await fetch(`${base}/api/file/comments/${target.id}?path=review`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...reviewer },
      body: JSON.stringify({ resolved: false }),
    });

    const bad = await fetch(`${base}/api/agent/queue?path=review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: 7 }),
    });
    assert.strictEqual(bad.status, 400);

    const queued = await fetch(`${base}/api/agent/queue?path=review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Author': 'review-router' },
      body: JSON.stringify({ source: ' router ' }),
    });
    const job = await queued.json();
    assert.strictEqual(job.source, 'router');
    // A repeat send from elsewhere joins the existing batch and reports who queued it.
    const repeat = await (await fetch(`${base}/api/agent/queue?path=review`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source: 'viewer' }),
    })).json();
    assert.strictEqual(repeat.deduplicated, true);
    assert.strictEqual(repeat.source, 'router');

    const listed = await (await fetch(`${base}/api/agent/queue`)).json();
    assert.strictEqual(listed.jobs.find((j) => j.id === job.id).source, 'router');

    const { events } = await (await fetch(`${base}/api/updates?since=${encodeURIComponent(since)}`)).json();
    const byKind = (kind) => events.filter((e) => e.kind === kind);
    assert.deepStrictEqual(byKind('resolved').map((e) => e.author), ['Zoë 李']);
    assert.deepStrictEqual(byKind('unresolved').map((e) => e.author), ['Zoë 李']);
    assert.deepStrictEqual(
      byKind('queued').map(({ author, source, jobId }) => ({ author, source, jobId })),
      [{ author: 'review-router', source: 'router', jobId: job.id }]
    );

    const leased = await (await fetch(`${base}/api/agent/poll?path=review&timeout=1&lease=10`)).json();
    await fetch(`${base}/api/agent/jobs/${leased.job.id}/ack`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ leaseId: leased.job.lease.id }),
    });
  });

  await t.test('sending again while an agent works queues a follow-up batch and keeps its lease', async () => {
    const since = new Date().toISOString();
    const add = async (text) => {
      const res = await fetch(`${base}/api/file/comments?path=batch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ anchor: { startIdx: 0, length: 5, quote: 'Batch' }, text, author: 'reviewer' }),
      });
      return (await res.json()).id;
    };
    const send = async () =>
      (await fetch(`${base}/api/agent/queue?path=batch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source: 'viewer' }),
      })).json();
    const ack = (job) =>
      fetch(`${base}/api/agent/jobs/${job.id}/ack`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Author': 'agent' },
        body: JSON.stringify({ leaseId: job.lease.id }),
      });

    const a = await add('Fix A');
    const first = await send();
    const working = (await (await fetch(`${base}/api/agent/poll?path=batch&timeout=1&lease=30`)).json()).job;
    assert.strictEqual(working.id, first.id);

    const b = await add('Fix B');
    const followUp = await send();
    assert.notStrictEqual(followUp.id, first.id);
    assert.strictEqual(followUp.commentCount, 1);
    // The follow-up waits for the page's current round instead of going to a second agent.
    assert.strictEqual((await fetch(`${base}/api/agent/poll?path=batch&timeout=1`)).status, 204);
    assert.strictEqual((await send()).deduplicated, true);

    const c = await add('Fix C');
    const grown = await send();
    assert.strictEqual(grown.id, followUp.id);
    assert.strictEqual(grown.commentCount, 2);

    // The working agent's lease survived every send, so its ack succeeds.
    const acked = await ack(working);
    assert.strictEqual(acked.status, 200);
    const next = (await (await fetch(`${base}/api/agent/poll?path=batch&timeout=1&lease=30`)).json()).job;
    assert.strictEqual(next.id, followUp.id);
    assert.deepStrictEqual(next.comments.map((comment) => comment.id), [b, c]);

    for (const id of [a, b, c]) {
      await fetch(`${base}/api/file/comments/${id}/complete?path=batch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'Done', author: 'agent' }),
      });
    }
    assert.deepStrictEqual((await (await fetch(`${base}/api/agent/queue`)).json()).jobs, []);

    const { events } = await (await fetch(`${base}/api/updates?since=${encodeURIComponent(since)}`)).json();
    const ofKind = (kind) => events.filter((e) => e.kind === kind && e.path === 'batch');
    assert.deepStrictEqual(
      ofKind('queued').map(({ jobId, commentIds, source, updated, followsJobId }) => ({ jobId, commentIds, source, updated, followsJobId })),
      [
        { jobId: first.id, commentIds: [a], source: 'viewer', updated: undefined, followsJobId: undefined },
        { jobId: followUp.id, commentIds: [b], source: 'viewer', updated: undefined, followsJobId: first.id },
        { jobId: followUp.id, commentIds: [b, c], source: 'viewer', updated: true, followsJobId: first.id },
      ]
    );
    // One event per finished round: the ack (A still open then), and the
    // follow-up dropped once its last comment was resolved.
    assert.deepStrictEqual(
      ofKind('completed').map(({ jobId, unresolvedCount, author }) => ({ jobId, unresolvedCount, author })),
      [
        { jobId: first.id, unresolvedCount: 1, author: 'agent' },
        { jobId: followUp.id, unresolvedCount: 0, author: undefined },
      ]
    );
  });

  await t.test('status=unsent lists pages with unqueued comments once they go quiet or wait too long', async () => {
    const list = async (query) => {
      const res = await fetch(`${base}/api/documents?status=unsent${query}`);
      assert.strictEqual(res.status, 200);
      return (await res.json()).documents.filter((doc) => doc.path === 'quiet');
    };
    const add = (text) =>
      fetch(`${base}/api/file/comments?path=quiet`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ anchor: { startIdx: 0, length: 5, quote: 'Quiet' }, text, author: 'reviewer' }),
      });
    await add('One');
    await add('Two');

    const [row] = await list('');
    assert.strictEqual(row.unsentCount, 2);
    // Fresh comments are not quiet for an hour, but maxWait=0 makes them overdue.
    assert.deepStrictEqual(await list('&quietFor=3600'), []);
    assert.strictEqual((await list('&quietFor=3600&maxWait=0')).length, 1);
    assert.strictEqual((await list('&quietFor=0')).length, 1);

    const queued = await (await fetch(`${base}/api/agent/queue?path=quiet`, { method: 'POST' })).json();
    assert.deepStrictEqual(await list(''), []);
    const status = await (await fetch(`${base}/api/agent/status?path=quiet`)).json();
    assert.strictEqual(status.unsent, 0);

    await add('Three');
    assert.strictEqual((await list(''))[0].unsentCount, 1);
    assert.strictEqual((await fetch(`${base}/api/documents?status=open&quietFor=5`)).status, 400);
    assert.strictEqual((await fetch(`${base}/api/documents?status=unsent&maxWait=-1`)).status, 400);

    const leased = await (await fetch(`${base}/api/agent/poll?path=quiet&timeout=1&lease=10`)).json();
    assert.strictEqual(leased.job.id, queued.id);
    await fetch(`${base}/api/agent/jobs/${leased.job.id}/ack`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ leaseId: leased.job.lease.id }),
    });
  });

  await t.test('a question is stored on the comment and tells the agent to answer, not edit', async () => {
    const post = (body) =>
      fetch(`${base}/api/file/comments?path=asks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ anchor: { startIdx: 0, length: 4, quote: 'Asks' }, author: 'manager', ...body }),
      });
    assert.strictEqual((await post({ text: 'Why?', question: 'yes' })).status, 400);
    const change = await (await post({ text: 'Shorten this' })).json();
    assert.strictEqual(change.question, undefined);

    // A page with only change requests gets no question instruction.
    const plain = await (await fetch(`${base}/api/agent/poll?path=asks&timeout=1`)).json();
    assert.doesNotMatch(plain.prompt, /questions/);

    const question = await (await post({ text: 'Why this approach?', question: true })).json();
    assert.strictEqual(question.question, true);
    await fetch(`${base}/api/agent/queue?path=asks`, { method: 'POST' });
    const status = await (await fetch(`${base}/api/agent/status?path=asks`)).json();
    assert.deepStrictEqual(status.sentCommentIds.sort(), [change.id, question.id].sort());

    const leased = await (await fetch(`${base}/api/agent/poll?path=asks&timeout=1&lease=10`)).json();
    assert.deepStrictEqual(leased.job.comments.map((c) => c.question), [undefined, true]);
    assert.match(leased.prompt, /"question": true are questions: answer them in a reply/);
    await fetch(`${base}/api/agent/jobs/${leased.job.id}/ack`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ leaseId: leased.job.lease.id }),
    });
  });

  await t.test('poll timeout returns no content', async () => {
    const res = await fetch(`${base}/api/agent/poll?timeout=1`);
    assert.strictEqual(res.status, 204);
  });
});

after(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
});
