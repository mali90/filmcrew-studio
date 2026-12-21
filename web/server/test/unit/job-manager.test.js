// Queue semantics with a stubbed child spawner: FIFO within a lane, lane isolation, cancel of
// queued vs active work, and the event feed (log lines → parsed events → done with the JSON tail).
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { createJobManager } from '../../lib/job-manager.js';

/** A controllable fake child: push stderr/stdout, then exit(code). */
function fakeChild() {
  const child = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdout = new EventEmitter();
  child.pid = Math.floor(Math.random() * 100000) + 1000;
  child.killed = false;
  child.kill = () => { child.killed = true; child.emit('close', null, 'SIGTERM'); };
  return child;
}

function makeManager() {
  const spawned = [];
  const events = [];
  const mgr = createJobManager({
    spawnCli: (script, args, opts) => {
      const child = fakeChild();
      spawned.push({ script, args, opts, child });
      return child;
    },
    onEvent: (runId, evt) => events.push({ runId, ...evt }),
  });
  return { mgr, spawned, events };
}

test('FIFO within a lane: the second spend job waits for the first to exit', async () => {
  const { mgr, spawned } = makeManager();
  const a = mgr.enqueue({ runId: 'r1', lane: 'spend', kind: 'render', script: 's.js', args: [] });
  const b = mgr.enqueue({ runId: 'r2', lane: 'spend', kind: 'render', script: 's.js', args: [] });
  assert.equal(a.position, 0);
  assert.equal(b.position, 1);
  await sleep(10);
  assert.equal(spawned.length, 1, 'only the first job is running');
  spawned[0].child.stdout.emit('data', '{"ok":true}\n');
  spawned[0].child.emit('close', 0);
  await sleep(10);
  assert.equal(spawned.length, 2, 'second job started after the first finished');
  spawned[1].child.emit('close', 0);
});

test('lane isolation: a plan job runs concurrently with a spend job', async () => {
  const { mgr, spawned } = makeManager();
  mgr.enqueue({ runId: 'r1', lane: 'spend', kind: 'render', script: 's.js', args: [] });
  mgr.enqueue({ runId: 'r2', lane: 'plan', kind: 'plan', script: 'e.js', args: [] });
  await sleep(10);
  assert.equal(spawned.length, 2, 'both lanes active at once');
  for (const s of spawned) s.child.emit('close', 0);
});

test('events: stderr lines feed log + parsed events; exit 0 emits done with the stdout JSON tail', async () => {
  const { mgr, spawned, events } = makeManager();
  mgr.enqueue({ runId: 'r1', lane: 'plan', kind: 'plan', script: 'e.js', args: [] });
  await sleep(10);
  const { child } = spawned[0];
  child.stderr.emit('data', '▶ Engine — agent 0-showrunner.md\nplain chatter\n');
  child.stdout.emit('data', 'noise before\n{"passed":true}\n');
  child.emit('close', 0);
  await sleep(10);
  const types = events.map((e) => e.type);
  assert.ok(types.includes('log'), 'raw lines stream as log events');
  assert.deepEqual(events.find((e) => e.type === 'agent'), { runId: 'r1', type: 'agent', idx: 0, state: 'started' });
  const done = events.find((e) => e.type === 'done');
  assert.equal(done.kind, 'plan');
  assert.deepEqual(done.result, { passed: true });
});

test('non-zero exit emits error with the last log lines attached', async () => {
  const { mgr, spawned, events } = makeManager();
  mgr.enqueue({ runId: 'r1', lane: 'spend', kind: 'render', script: 's.js', args: [] });
  await sleep(10);
  spawned[0].child.stderr.emit('data', 'ERR something exploded\n');
  spawned[0].child.emit('close', 1);
  await sleep(10);
  const err = events.find((e) => e.type === 'error');
  assert.equal(err.kind, 'render');
  assert.match(err.message, /exit(ed)? 1/i);
  assert.ok(err.logTail.some((l) => l.includes('exploded')));
});

test('cancel: a queued job is removed; an active job is killed', async () => {
  const { mgr, spawned, events } = makeManager();
  const a = mgr.enqueue({ runId: 'r1', lane: 'spend', kind: 'render', script: 's.js', args: [] });
  const b = mgr.enqueue({ runId: 'r2', lane: 'spend', kind: 'render', script: 's.js', args: [] });
  await sleep(10);
  assert.equal(mgr.cancel(b.id), 'queued');
  assert.equal(mgr.cancel(a.id), 'active');
  await sleep(10);
  assert.equal(spawned[0].child.killed, true);
  assert.equal(spawned.length, 1, 'the cancelled queued job never spawned');
  assert.equal(mgr.cancel('nope'), false);
  const cancelled = events.filter((e) => e.type === 'error' && /cancelled/i.test(e.message));
  assert.equal(cancelled.length, 2, 'both cancellations notify their runs');
  assert.equal(cancelled.filter((e) => /while queued/.test(e.message)).length, 1);
});

// ── the `cast` lane (leg A2-2) ──────────────────────────────────────────────
// Image batches for the cast creator ride their own serial lane: a look must never wait behind a
// 20-minute render (spend) or a planner run (plan), and two image batches never run at once (each
// one already fans out to up to 4 provider requests of its own).
const castJob = (draft, bid) => ({ runId: `cast:${draft}/${bid}`, lane: 'cast', kind: 'cast-looks', script: 'src/cli/cast-images.js', args: ['--draft', `/studio/drafts/${draft}`, '--batch', bid] });
const DRAFT = '20261212-100000-a3f9';

test('cast lane: two cast jobs run FIFO, one at a time', async () => {
  const { mgr, spawned } = makeManager();
  const a = mgr.enqueue(castJob(DRAFT, 'b001'));
  const b = mgr.enqueue(castJob(DRAFT, 'b002'));
  assert.equal(a.position, 0);
  assert.equal(b.position, 1, 'the second batch waits its turn in the cast lane');
  await sleep(10);
  assert.equal(spawned.length, 1, 'only one image batch runs at a time');
  assert.deepEqual(spawned[0].args, ['--draft', `/studio/drafts/${DRAFT}`, '--batch', 'b001'], 'FIFO: b001 first');
  spawned[0].child.emit('close', 0);
  await sleep(10);
  assert.equal(spawned.length, 2);
  assert.deepEqual(spawned[1].args.slice(-1), ['b002']);
  spawned[1].child.emit('close', 0);
});

test('cast lane is isolated: a cast job starts while the spend lane is busy (and while plan is busy)', async () => {
  const { mgr, spawned } = makeManager();
  mgr.enqueue({ runId: 'r1', lane: 'spend', kind: 'render', script: 's.js', args: [] });
  mgr.enqueue({ runId: 'r2', lane: 'spend', kind: 'render', script: 's.js', args: [] }); // spend is backed up
  mgr.enqueue({ runId: 'r3', lane: 'plan', kind: 'plan', script: 'e.js', args: [] });
  const c = mgr.enqueue(castJob(DRAFT, 'b001'));
  assert.equal(c.position, 0, 'nothing ahead of it in ITS lane');
  await sleep(10);
  assert.ok(spawned.some((s) => s.args.includes('b001')), 'the look started without waiting for the render');
  assert.equal(spawned.length, 3, 'spend (1 of 2), plan and cast each run one');
  for (const s of spawned) s.child.emit('close', 0);
  await sleep(10);
  for (const s of spawned.slice(3)) s.child.emit('close', 0);
});

test('an unknown lane throws, and the message names the cast lane among the valid ones', () => {
  const { mgr, spawned } = makeManager();
  assert.throws(() => mgr.enqueue({ runId: 'x', lane: 'images', kind: 'cast-looks', script: 's.js' }),
    (e) => /unknown lane "images"/.test(e.message) && /plan\|spend\|free\|cast/.test(e.message));
  assert.equal(spawned.length, 0);
  assert.deepEqual(mgr.snapshot(), { active: [], queued: [] }, 'nothing was queued');
});

test('cancel by runId on a QUEUED cast job removes it, never spawns it, and tells that job (cancelled while queued)', async () => {
  const { mgr, spawned, events } = makeManager();
  mgr.enqueue(castJob(DRAFT, 'b001'));
  mgr.enqueue(castJob(DRAFT, 'b002'));
  await sleep(10);
  assert.equal(mgr.cancel(`cast:${DRAFT}/b002`), 'queued');
  const err = events.find((e) => e.runId === `cast:${DRAFT}/b002` && e.type === 'error');
  assert.ok(err, 'the cancelled job gets its own error event');
  assert.match(err.message, /cancelled while queued/);
  assert.equal(err.kind, 'cast-looks');
  assert.ok(!events.some((e) => e.runId === `cast:${DRAFT}/b001` && e.type === 'error'), 'the running batch is untouched');
  spawned[0].child.emit('close', 0);
  await sleep(10);
  assert.equal(spawned.length, 1, 'b002 never spawned — its images were never requested');
  assert.deepEqual(mgr.snapshot().queued, []);
});

test('snapshot reports lane "cast" for an active and a queued image batch', async () => {
  const { mgr, spawned } = makeManager();
  const a = mgr.enqueue(castJob(DRAFT, 'b001'));
  const b = mgr.enqueue(castJob(DRAFT, 'b002'));
  await sleep(10);
  const q = mgr.snapshot();
  const active = q.active.find((j) => j.id === a.id);
  assert.equal(active.lane, 'cast');
  assert.equal(active.runId, `cast:${DRAFT}/b001`);
  assert.equal(active.kind, 'cast-looks');
  const queued = q.queued.find((j) => j.id === b.id);
  assert.equal(queued.lane, 'cast');
  assert.equal(queued.runId, `cast:${DRAFT}/b002`);
  for (const s of spawned) s.child.emit('close', 0);
  await sleep(10);
  for (const s of spawned.slice(1)) s.child.emit('close', 0);
});

test('queue snapshot lists active + queued in order', async () => {
  const { mgr, spawned } = makeManager();
  mgr.enqueue({ runId: 'r1', lane: 'spend', kind: 'render', script: 's.js', args: [] });
  mgr.enqueue({ runId: 'r2', lane: 'spend', kind: 'render', script: 's.js', args: [] });
  mgr.enqueue({ runId: 'r3', lane: 'spend', kind: 'upscale', script: 's.js', args: [] });
  await sleep(10);
  const q = mgr.snapshot();
  assert.equal(q.active.find((j) => j.lane === 'spend').runId, 'r1');
  assert.deepEqual(q.queued.map((j) => j.runId), ['r2', 'r3']);
  for (const s of spawned) s.child.emit('close', 0);
});

// cast-images stops on SIGTERM and still prints its JSON tail — what it bought by then. When its final
// journal write failed that tail is the only full record, so a cancelled job's end carries it along
// (marked `cancelled`, so nobody reads it as a success); a child that printed nothing carries none.
test('a cancelled job\'s end carries the JSON tail it printed while stopping (cancelled:true); one that printed none carries no result', async () => {
  const { mgr, spawned, events } = makeManager();
  const a = mgr.enqueue({ runId: 'cast:20261212-100000-abcd/b001', lane: 'cast', kind: 'cast-looks', script: 'c.js', args: [] });
  await sleep(10);
  const child = spawned[0].child;
  child.kill = () => {
    child.killed = true;
    child.stdout.emit('data', '{"ok":false,"journalError":"disk full","state":"cancelled","images":[]}\n');
    child.emit('close', 0, null);
  };
  assert.equal(mgr.cancel(a.id), 'active');
  await sleep(10);
  const end = events.find((e) => e.runId === 'cast:20261212-100000-abcd/b001' && e.type === 'error');
  assert.ok(end, 'the cancel is an error event, never done');
  assert.equal(end.cancelled, true);
  assert.deepEqual(end.result, { ok: false, journalError: 'disk full', state: 'cancelled', images: [] });

  const b = mgr.enqueue({ runId: 'r9', lane: 'spend', kind: 'render', script: 's.js', args: [] });
  await sleep(10);
  assert.equal(mgr.cancel(b.id), 'active');
  await sleep(10);
  const quiet = events.find((e) => e.runId === 'r9' && e.type === 'error');
  assert.equal(quiet.cancelled, true);
  assert.ok(!('result' in quiet), 'no tail, no result');
});

// A run may be NAMED like a queue id ("j1" is a valid run id). A caller that resolved one job by its
// queue id must cancel exactly that job — never a queued run that merely shares the name.
test('cancel with exactId matches the QUEUE id only: the active job j1 is cancelled, not a queued run named "j1"', async () => {
  const { mgr, spawned } = makeManager();
  const a = mgr.enqueue({ runId: 'r-active', lane: 'spend', kind: 'render', script: 's.js', args: [] });
  const b = mgr.enqueue({ runId: 'j1', lane: 'spend', kind: 'render', script: 's.js', args: [] });
  await sleep(10);
  assert.equal(a.id, 'j1');
  assert.equal(mgr.cancel('j1', { exactId: true }), 'active', 'the job whose queue id is j1');
  assert.ok(spawned[0].child.killed);
  await sleep(10);
  assert.ok(mgr.snapshot().active.some((j) => j.id === b.id) || mgr.snapshot().queued.some((j) => j.id === b.id), 'the run named "j1" is untouched');
  // without exactId the old lookup (queued first, by id or run id) still answers for run ids
  assert.equal(mgr.cancel('j1'), 'active');
});
