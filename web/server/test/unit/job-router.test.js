// lib/job-router.js — the one place a job-manager event decides whose it is (leg A2-2).
//
// The manager is built before either consumer exists, so the router takes LATE-BOUND getters:
//   createJobRouter({ runs: () => svc, cast: () => castSvc }) → (runId, evt) => void
// and routes:
//   '*' (queue snapshots)          → runs().onEvent — exactly as today
//   'cast:<draftId>/<bNNN|pN>'     → cast().onEvent — a ':' can never appear in a run id
//                                    (web/server/lib/paths.js), so the namespaces cannot collide
//   everything else                → runs().onEvent — run ids AND today's voice-<name> mint ids
// The router is called from inside the manager's child 'close' handler: a throw (or a rejected
// promise) out of a handler must never escape into it — that would skip the lane's pump and wedge
// the queue, or crash the server on an unhandled rejection.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOST_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const { armed, pending } = await import(path.join(HOST_ROOT, 'test/helpers/tdd.js'));
const jr = await armed(() => import('../../lib/job-router.js'), ['createJobRouter']);
const P = pending(jr, 'A2-2: web/server/lib/job-router.js#createJobRouter');

function recorder() {
  const calls = [];
  return { calls, onEvent: (runId, evt) => { calls.push([runId, evt]); } };
}
const DRAFT = '20261212-100000-a3f9';

test('"*" queue snapshots go to the run service', P, () => {
  const runs = recorder();
  const cast = recorder();
  const route = jr.createJobRouter({ runs: () => runs, cast: () => cast });
  const evt = { type: 'queue', active: [], queued: [] };
  route('*', evt);
  assert.deepEqual(runs.calls, [['*', evt]]);
  assert.deepEqual(cast.calls, []);
});

test('cast:<draft>/<batch> and cast:<draft>/p<N> go to the cast service, untouched', P, () => {
  const runs = recorder();
  const cast = recorder();
  const route = jr.createJobRouter({ runs: () => runs, cast: () => cast });
  const a = { type: 'start', kind: 'cast-looks', jobIdRef: 'j1', pid: 123 };
  const b = { type: 'done', kind: 'cast-profile', jobIdRef: 'j2', result: { ok: true } };
  route(`cast:${DRAFT}/b001`, a);
  route(`cast:${DRAFT}/p1`, b);
  assert.deepEqual(cast.calls, [[`cast:${DRAFT}/b001`, a], [`cast:${DRAFT}/p1`, b]]);
  assert.deepEqual(runs.calls, [], 'a cast job never reaches the run service (no run-activity, no manifest)');
});

test('run ids and voice-<name> mint ids go to the run service exactly as before', P, () => {
  const runs = recorder();
  const cast = recorder();
  const route = jr.createJobRouter({ runs: () => runs, cast: () => cast });
  for (const id of ['web-20261212-ocean-lighthouse', 'my.run_1', 'voice-Bea', 'voice-The Keeper', 'castle-run', 'cast-run']) {
    route(id, { type: 'log', line: 'x' });
  }
  assert.deepEqual(runs.calls.map(([id]) => id), ['web-20261212-ocean-lighthouse', 'my.run_1', 'voice-Bea', 'voice-The Keeper', 'castle-run', 'cast-run'],
    'only the "cast:" prefix (with its colon) is the cast namespace');
  assert.deepEqual(cast.calls, []);
});

test('late binding: services assigned AFTER the router was created are the ones reached', P, () => {
  let svc;
  let castSvc;
  const route = jr.createJobRouter({ runs: () => svc, cast: () => castSvc });
  svc = recorder();
  castSvc = recorder();
  route('*', { type: 'queue' });
  route(`cast:${DRAFT}/b002`, { type: 'start' });
  route('web-run', { type: 'start' });
  assert.equal(svc.calls.length, 2);
  assert.equal(castSvc.calls.length, 1);
});

test('an event that arrives before a service is bound is dropped, not thrown', P, () => {
  const route = jr.createJobRouter({ runs: () => undefined, cast: () => undefined });
  assert.doesNotThrow(() => route('*', { type: 'queue' }));
  assert.doesNotThrow(() => route(`cast:${DRAFT}/b001`, { type: 'start' }));
  assert.doesNotThrow(() => route('web-run', { type: 'log', line: 'x' }));
});

test('a THROWING cast handler never throws out of the router (the manager\'s close handler must keep pumping)', P, () => {
  const runs = recorder();
  const route = jr.createJobRouter({ runs: () => runs, cast: () => ({ onEvent: () => { throw new Error('cast handler blew up'); } }) });
  const logged = [];
  const orig = console.error;
  console.error = (...a) => logged.push(a.join(' '));
  try {
    assert.doesNotThrow(() => route(`cast:${DRAFT}/b001`, { type: 'done', result: {} }));
  } finally { console.error = orig; }
  assert.deepEqual(runs.calls, [], 'and it is not re-routed to the run service');
});

test('a cast handler that returns a REJECTED promise never becomes an unhandled rejection', P, async () => {
  const route = jr.createJobRouter({ runs: () => recorder(), cast: () => ({ onEvent: async () => { throw new Error('async cast handler failed'); } }) });
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  const orig = console.error;
  console.error = () => {};
  try {
    assert.doesNotThrow(() => route(`cast:${DRAFT}/b001`, { type: 'error', message: 'x' }));
    await new Promise((r) => setTimeout(r, 30)); // let the rejection settle
  } finally {
    console.error = orig;
    process.removeListener('unhandledRejection', onUnhandled);
  }
  assert.deepEqual(unhandled, [], 'an async failure in the cast service must not crash the server');
});

test('the router module has no imports at all and defines no function named `enqueue` (the spawn canary\'s word)', P, async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(path.join(HOST_ROOT, 'web/server/lib/job-router.js'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.ok(!/^\s*import\b/m.test(src) && !/\bimport\s*\(/.test(src) && !/\brequire\s*\(/.test(src), 'zero imports');
  assert.ok(!/\benqueue\s*\(/.test(src), 'no `enqueue(` here — upscale-flag-pin would read it as a spawn site');
});
