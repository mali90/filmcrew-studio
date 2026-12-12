// POST /api/queue/:queueId/cancel resolves ONE job (by its queue id, else by its exact run id) and
// must cancel exactly that job. A run may be named like a queue id ("j1" is a valid run id), so the
// cancel that follows the lookup goes by the resolved job's queue id alone — never a second lookup
// that could take a queued run sharing the name while the job the answer names keeps running.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOST_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const { buildApp } = await import('../../app.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kva-queue-cancel-'));
const children = [];
const app = await buildApp({
  root: HOST_ROOT, runsDir: path.join(tmp, 'runs'), outDir: path.join(tmp, 'out'), envRoot: tmp,
  profilesDir: path.join(tmp, 'profiles'), elementsRoot: path.join(tmp, 'elements'), voicesFile: path.join(tmp, 'voices', 'voices.json'),
  childEnv: { PATH: process.env.PATH, HOME: process.env.HOME },
  // Children that run until killed: nothing real is spawned.
  spawnCli: () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 900000 + children.length;
    child.kill = () => { child.killed = true; queueMicrotask(() => child.emit('close', null, 'SIGTERM')); };
    children.push(child);
    return child;
  },
});
test.after(async () => { await app.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

test('cancelling the ACTIVE job j1 cancels it — not a queued run that is named "j1"', async () => {
  const { mgr } = app.ctx;
  const active = mgr.enqueue({ runId: 'r-active', lane: 'spend', kind: 'render', script: 's.js', args: [] });
  const namesake = mgr.enqueue({ runId: active.id, lane: 'spend', kind: 'render', script: 's.js', args: [] });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(active.id, 'j1');
  const res = await app.inject({ method: 'POST', url: `/api/queue/${active.id}/cancel` });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(res.json(), { cancelled: 'active', jobId: 'j1', runId: 'r-active' });
  assert.ok(children[0].killed, 'the job the answer names was stopped');
  await new Promise((r) => setTimeout(r, 20));
  const q = mgr.snapshot();
  assert.ok([...q.active, ...q.queued].some((j) => j.id === namesake.id && j.runId === 'j1'), 'the run named "j1" was not touched');
  mgr.cancel(namesake.id, { exactId: true });
});
