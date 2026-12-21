// Recovery — tech-design A.4 scenario 15, at the server (leg A2-5). A child that died, in ANY state,
// is folded correctly at startup (castSvc.recover(), awaited by buildApp) and on read; a job id the
// manager no longer knows is never left "running" forever; and recovery itself never sends anything.
//
// The journal is the authority (one writer per file: the child journals, the server folds), never
// the tail and never a guess:
//   * dead mid-batch        → `interrupted`; done images kept; accepted ones `abandoned` (retrievable,
//                             may bill); one caught mid-POST an ambiguous `failed` (may bill); the rest
//                             `not-sent`; ONE ledger row that counts what may have billed
//   * dead before its journal, or never started (the server restarted while it was queued)
//                           → `interrupted`, every image `not-sent`, "nothing was sent (no charge)"
//   * refused before any request (exit 1, no journal) → `failed` with the child's own refusal
//   * could not even start  → `failed`, images `not-sent`
//   * a tail that disagrees with the journal → the journal wins; a tail's journalError is surfaced
//   * a batch held by a live process this server did not start → never killed; its cancel is a 409
//   * a request file draft.json never listed (a writer died between the two) → skipped, never a 409
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { bootCastStudio, HOST_ROOT, token, waitFor, sleep, deadPid, alive } from '../helpers/cast-studio.js';

const cd = await import(path.join(HOST_ROOT, 'src/lib/cast-draft.js'));
const im = await import(path.join(HOST_ROOT, 'src/lib/image-models.js'));
const { solidPng } = await import(path.join(HOST_ROOT, 'test/helpers/png.js'));
const SUNBURST_FAL = 'gpt-image-2.6-sunburst@fal';
const PRICES = { [SUNBURST_FAL]: { perImageUsd: { square: 0.0527, portrait: 0.0412 }, perInputImageUsd: null } };
const BRIEF = { name: 'Bea', description: 'A night-shift baker who sings to her dough', look: '', style: '3d-animated' };

/** A draft on disk with one planned looks batch (request file written, batch listed as queued). */
async function plannedDraft(studio, { count = 4, batchPid = null } = {}) {
  const { draft, draftDir } = await cd.createDraft(studio, { kind: 'scratch', brief: BRIEF, model: SUNBURST_FAL });
  const caps = im.imageCapsFor(SUNBURST_FAL);
  const { request, draftPatch } = cd.planBatch(draft, { kind: 'looks', count }, { caps, prices: PRICES });
  const d = { ...draft, ...draftPatch, batches: draftPatch.batches.map((b) => ({ ...b, pid: batchPid })) };
  await cd.writeRequest(draftDir, request);
  await cd.writeDraft(draftDir, d);
  return { draft: d, draftDir, request };
}

/** A journal as a child leaves it when it is killed mid-batch (state 'running'). */
function midBatchJournal(draftDir, pid) {
  fs.writeFileSync(path.join(draftDir, 'images', 'i001.png'), solidPng(8, 8, [1, 2, 3]));
  const at = new Date().toISOString();
  return cd.writeJournal(draftDir, 'b001', {
    v: 1, batchId: 'b001', pid, startedAt: at, endedAt: null, state: 'running',
    images: {
      i001: { status: 'done', submits: 1, requestId: 'req_a', submittedAt: at, completedAt: at, file: 'images/i001.png', width: 8, height: 8, error: null },
      i002: { status: 'submitted', submits: 1, requestId: 'req_b', statusUrl: null, responseUrl: null, submittedAt: at, error: null },
      i003: { status: 'submitted', submits: 1, requestId: null, submittedAt: at, error: null }, // mid-POST: may have been queued
      i004: { status: 'pending', submits: 0, error: null },
    },
  });
}

// ── at startup ──────────────────────────────────────────────────────────────
const seeded = {};
const DEAD = deadPid();
const S = await bootCastStudio({
  name: 'cast-recovery',
  async beforeBoot(dirs) {
    // R1: the child died mid-batch
    seeded.mid = await plannedDraft(dirs.studio, { count: 4, batchPid: DEAD });
    await midBatchJournal(seeded.mid.draftDir, DEAD);
    // R2: the child died before it claimed its journal (nothing sent)
    seeded.early = await plannedDraft(dirs.studio, { count: 2, batchPid: DEAD });
    // R3: the server died while the batch was still queued (no pid, no journal, no manager entry)
    seeded.queued = await plannedDraft(dirs.studio, { count: 2, batchPid: null });
    // R4: like R1, but a terminal command holds the draft's lock at startup
    seeded.locked = await plannedDraft(dirs.studio, { count: 4, batchPid: DEAD });
    await midBatchJournal(seeded.locked.draftDir, DEAD);
    fs.mkdirSync(path.join(seeded.locked.draftDir, '.writer.lock'));
    fs.writeFileSync(path.join(seeded.locked.draftDir, '.writer.lock', 'owner.json'), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), command: 'cast-images' }));
    seeded.lockedBytes = fs.readFileSync(path.join(seeded.locked.draftDir, 'draft.json'));
    // R5: an unreadable draft.json must not stop recovery of the others
    fs.mkdirSync(path.join(dirs.studio, 'drafts', '20200101-000000-dead'), { recursive: true });
    fs.writeFileSync(path.join(dirs.studio, 'drafts', '20200101-000000-dead', 'draft.json'), '{ not json');
  },
});
test.after(() => S.close());
const { api } = S;
const onDisk = (draftDir) => JSON.parse(fs.readFileSync(path.join(draftDir, 'draft.json'), 'utf8'));
const img = (d, id) => d.images.find((x) => x.id === id);

test('#15 startup: a child that died MID-batch → interrupted; done kept; accepted abandoned; mid-POST ambiguous; the rest not-sent — written by recover(), ZERO requests', () => {
  assert.equal(S.mockRequests(), 0, 'recovery sends nothing');
  const d = onDisk(seeded.mid.draftDir);
  const b = d.batches.find((x) => x.id === 'b001');
  assert.equal(b.state, 'interrupted', 'persisted by startup recovery, before any GET');
  assert.ok(b.endedAt);
  assert.equal(img(d, 'i001').status, 'done', 'a finished image is kept');
  assert.equal(img(d, 'i002').status, 'abandoned', 'accepted: it may still finish and bill');
  assert.equal(img(d, 'i002').provenance.requestId, 'req_b', 'and keeps the id "Check again" needs');
  assert.equal(img(d, 'i003').status, 'failed');
  assert.equal(img(d, 'i003').error.kind, 'ambiguous', 'caught mid-POST: may have been queued and billed, never resent');
  assert.equal(img(d, 'i004').status, 'not-sent');
  const rows = d.ledger.filter((r) => r.batchId === 'b001');
  assert.equal(rows.length, 1, 'one ledger row');
  assert.equal(rows[0].images, 3, 'three requests may have billed');
  assert.equal(rows[0].submits, 3);
  assert.equal(rows[0].estUsd, 0.1581);
  const totals = cd.ledgerTotals(d);
  assert.equal(totals.mayHaveBilledUsd, 0.1054, 'the abandoned and the ambiguous image are "may have billed", never free');
});

test('#15 startup: dead before its journal, or never started at all → interrupted, every image not-sent, "nothing was sent (no charge)"', async () => {
  for (const [what, s] of [['dead before journal', seeded.early], ['queued when the server died', seeded.queued]]) {
    const d = onDisk(s.draftDir);
    const b = d.batches.find((x) => x.id === 'b001');
    assert.equal(b.state, 'interrupted', `${what}: a job id the manager no longer knows is never left running`);
    assert.match(String(b.error), /nothing was sent/i, what);
    assert.match(String(b.error), /no charge/i, what);
    for (const id of b.imageIds) assert.equal(img(d, id).status, 'not-sent', `${what}: ${id}`);
    const row = d.ledger.find((r) => r.batchId === 'b001');
    assert.equal(row.images, 0, what);
    assert.equal(row.estUsd, 0, `${what}: costs nothing`);
  }
  assert.match(String(onDisk(seeded.queued.draftDir).batches[0].error), /never started/i);
  const v = await S.view(seeded.queued.draft.id);
  assert.equal(v.totals.estUsd, 0);
  assert.equal(v.totals.mayHaveBilledUsd, 0);
});

test('#15 startup with a terminal command holding a draft: recovery skips it (never breaks the lock, never throws); reads still fold it in the VIEW', async () => {
  assert.deepEqual(fs.readFileSync(path.join(seeded.locked.draftDir, 'draft.json')), seeded.lockedBytes, 'not written under someone else\'s lock');
  assert.ok(fs.existsSync(path.join(seeded.locked.draftDir, '.writer.lock', 'owner.json')), 'the lock is untouched');
  const v = await S.view(seeded.locked.draft.id);
  assert.equal(v.batches[0].state, 'interrupted', 'the view is folded on read');
  assert.equal(img(v, 'i002').status, 'abandoned');
  assert.deepEqual(fs.readFileSync(path.join(seeded.locked.draftDir, 'draft.json')), seeded.lockedBytes, 'and a GET never writes');
  fs.rmSync(path.join(seeded.locked.draftDir, '.writer.lock'), { recursive: true });
  // the next write section persists the fold
  const r = await api.patch(`/api/cast/drafts/${seeded.locked.draft.id}`, { brief: { look: 'after the lock' } });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(onDisk(seeded.locked.draftDir).batches[0].state, 'interrupted');
});

test('#15 startup: one unreadable draft does not stop the server or the others; it is not listed', async () => {
  assert.equal((await api.get('/api/health')).statusCode, 200);
  const list = await api.get('/api/cast/drafts');
  assert.equal(list.statusCode, 200);
  assert.ok(!list.json().drafts.some((x) => x.id === '20200101-000000-dead'));
});

test('a request file that draft.json never listed (its writer died in between) is skipped — the next batch takes the next id', async () => {
  const d = await S.newDraft({ name: 'Orphan' });
  const dir = S.draftDir(d.id);
  // Even one that names a LIVE pid: the server holds the draft's lock while planning, and the only
  // processes that write request files take that lock — so an unlisted one has no live writer.
  const orphan = JSON.stringify({ v: 1, draftId: d.id, batchId: 'b001', kind: 'looks', model: SUNBURST_FAL, provider: 'fal', items: [], estUsd: 0, pid: process.pid });
  fs.writeFileSync(path.join(dir, 'batches', 'b001.request.json'), orphan);
  const r = await S.order(d.id, { kind: 'looks', count: 1, clientToken: token() });
  assert.equal(r.statusCode, 202, r.body);
  assert.equal(r.json().batch.id, 'b002');
  assert.equal(fs.readFileSync(path.join(dir, 'batches', 'b001.request.json'), 'utf8'), orphan, 'the orphan is left as it was');
  const b = await S.waitBatch(d.id, 'b002');
  assert.equal(b.state, 'done');
});

// ── at run time ─────────────────────────────────────────────────────────────
test('#15 run time: a child killed -9 mid-batch → interrupted; accepted images abandoned; "Check again" fetches them with ZERO POSTs', async () => {
  const d = await S.newDraft({ name: 'Killed' });
  S.fal.opts.imageStatusPending = true;
  try {
    const p0 = S.imagePosts();
    const r = await S.order(d.id, { kind: 'looks', count: 2, clientToken: token() });
    assert.equal(r.statusCode, 202, r.body);
    const bid = r.json().batch.id;
    await waitFor(async () => {
      const v = await S.view(d.id);
      return v.images.filter((x) => x.status === 'submitted' && x.provenance?.requestId).length === 2;
    }, { timeoutMs: 20000, what: 'both images accepted' });
    const child = S.children.filter((c) => c.args.includes(bid) && c.args.some((a) => a.includes(d.id))).at(-1)?.child;
    assert.ok(child, 'the batch child was started through the manager');
    process.kill(child.pid, 'SIGKILL');
    const b = await S.waitBatch(d.id, bid);
    assert.equal(b.state, 'interrupted', JSON.stringify(b));
    const v = await S.view(d.id);
    for (const id of b.imageIds) assert.equal(img(v, id).status, 'abandoned', id);
    assert.equal(S.imagePosts() - p0, 2);
    await S.waitIdle(d.id);

    delete S.fal.opts.imageStatusPending;
    const p1 = S.imagePosts();
    const rt = await api.post(`/api/cast/drafts/${d.id}/batches/${bid}/retrieve`);
    assert.equal(rt.statusCode, 202, rt.body);
    const br = await S.waitBatch(d.id, rt.json().batch.id);
    assert.equal(br.state, 'done');
    assert.equal(S.imagePosts(), p1, 'GETs only');
  } finally { delete S.fal.opts.imageStatusPending; }
});

// A stand-in for `cast-images --batch`, steered by FAKE_CAST_MODE (env overlay):
//   refuse   — print a refusal on stderr and exit 1 before any request (no journal)
//   lying    — journal i001 as done (with its file) and print a tail that says it FAILED
//   jerr     — journal i001 as done and print {ok:false, journalError}
// With FAKE_CAST_GO=<file> it first waits until that file exists (a test decides when it ends).
const FAKE = path.join(S.dirs.tmp, 'fake-cast-images.mjs');
fs.writeFileSync(FAKE, `
import fs from 'node:fs';
import path from 'node:path';
if (process.env.FAKE_CAST_GO) while (!fs.existsSync(process.env.FAKE_CAST_GO)) await new Promise((r) => setTimeout(r, 20));
const a = process.argv.slice(2);
const dir = a[a.indexOf('--draft') + 1];
const bid = a[a.indexOf('--batch') + 1];
const mode = process.env.FAKE_CAST_MODE;
if (mode === 'refuse') {
  process.stderr.write('batch ' + bid + ': the draft is discarded in draft.json — it takes no new paid work, so nothing was sent\\n');
  process.exit(1);
}
const req = JSON.parse(fs.readFileSync(path.join(dir, 'batches', bid + '.request.json'), 'utf8'));
const id = req.items[0].imageId;
const png = Buffer.from(${JSON.stringify([...solidPng(4, 4, [9, 9, 9])])});
if (!((mode === 'jerr-stale' && process.env.FAKE_CAST_NOFILE) || mode === 'jerr-unsent' || mode === 'jerr-receipt')) fs.writeFileSync(path.join(dir, 'images', id + '.png'), png);
const at = new Date().toISOString();
// jerr-stale: the last journal write that succeeded still says "submitted" — the final one failed.
const journal = mode === 'jerr-unsent' || mode === 'jerr-receipt'
  ? { v: 1, batchId: bid, pid: process.pid, startedAt: at, endedAt: null, state: 'running',
    images: { [id]: { status: 'submitted', submits: 1, requestId: null, submittedAt: at, error: null } } }
  : mode === 'jerr-stale' || mode === 'jerr-cancel'
  ? { v: 1, batchId: bid, pid: process.pid, startedAt: at, endedAt: null, state: 'running',
    images: { [id]: { status: 'submitted', submits: 1, requestId: 'req_fake', submittedAt: at, error: null } } }
  : { v: 1, batchId: bid, pid: process.pid, startedAt: at, endedAt: at, state: 'done',
    images: { [id]: { status: 'done', submits: 1, requestId: 'req_fake', submittedAt: at, completedAt: at, file: 'images/' + id + '.png', width: 4, height: 4, error: null } } };
// jerr-cancel: it keeps running until it is cancelled; on SIGTERM it prints what it bought (the final
// journal write having failed) and exits, as cast-images does. Listening BEFORE the journal exists: the
// test cancels as soon as it sees that file.
if (mode === 'jerr-cancel') {
  process.on('SIGTERM', () => {
    const t = { ok: false, journalError: 'batch ' + bid + ' ran, but its journal could not be written (disk full).', draftId: req.draftId, batchId: bid, state: 'cancelled',
      images: [{ imageId: id, status: 'done', file: 'images/' + id + '.png', requestId: 'req_fake', estUsd: 0.0527, billedUsd: 0.07, error: null }],
      submits: 1, estUsd: 0.0527, billedUsd: 0.07, journal: 'batches/' + bid + '.journal.json' };
    process.stdout.write(JSON.stringify(t) + '\\n', () => process.exit(0));
  });
}
fs.writeFileSync(path.join(dir, 'batches', bid + '.journal.json'), JSON.stringify(journal));
// eacces: the journal is written — and then nobody can read the batches folder any more.
if (mode === 'eacces') fs.chmodSync(path.join(dir, 'batches'), 0o000);
if (mode === 'jerr-cancel') {
  setInterval(() => {}, 1000);
} else {
process.stderr.write('▶ Cast batch ' + bid + ' — 1 × ' + req.model + ' (' + req.kind + ')\\n');
const base = process.env.FAL_BASE_URL;
const tail = mode === 'jerr-receipt'
  ? { ok: false, journalError: 'batch ' + bid + ' ran, but its journal could not be written (disk full).', draftId: req.draftId, batchId: bid, state: 'partial',
    images: [{ imageId: id, status: 'abandoned', file: null, requestId: 'req_receipt', statusUrl: base + '/img/st/req_receipt', responseUrl: base + '/img/rs/req_receipt', submits: 1, estUsd: 0.0527, billedUsd: null, error: { kind: 'ambiguous', message: 'accepted; its result was not fetched' } }],
    submits: 1, estUsd: 0.0527, billedUsd: null, journal: 'batches/' + bid + '.journal.json' }
  : mode === 'jerr-unsent'
  ? { ok: false, journalError: 'batch ' + bid + ' ran, but its journal could not be written (disk full).', draftId: req.draftId, batchId: bid, state: 'failed',
    images: [{ imageId: id, status: process.env.FAKE_CAST_UNSENT_STATUS || 'failed', file: null, requestId: null, submits: 0, estUsd: 0.0527, billedUsd: null, error: { kind: 'transient', message: 'Not sent: the connection was refused before the request left (no charge).' } }],
    submits: 0, estUsd: 0.0527, billedUsd: null, journal: 'batches/' + bid + '.journal.json' }
  : mode === 'jerr-stale'
  ? { ok: false, journalError: 'batch ' + bid + ' ran, but its journal could not be written (disk full). The outcomes below are the only full record.', draftId: req.draftId, batchId: bid, state: 'done',
    images: [{ imageId: id, status: 'done', file: 'images/' + id + '.png', requestId: 'req_fake', estUsd: 0.0527, billedUsd: 0.061, error: null },
      // a tail is a child's word: an image of another batch is no evidence
      { imageId: 'i999', status: 'done', file: 'images/i999.png', requestId: 'x', estUsd: 0, billedUsd: 5, error: null }],
    submits: 1, estUsd: 0.0527, billedUsd: 0.061, journal: 'batches/' + bid + '.journal.json' }
  : mode === 'lying'
  ? { ok: true, draftId: req.draftId, batchId: bid, state: 'failed', images: [{ imageId: id, status: 'failed', file: null, requestId: null, estUsd: 0.0527, billedUsd: null, error: { kind: 'unknown', message: 'the tail lies' } }], submits: 0, estUsd: 0.0527, billedUsd: null, journal: 'batches/' + bid + '.journal.json' }
  : { ok: false, journalError: 'batch ' + bid + ' ran, but its journal could not be written (disk full). Do not run this batch again.', draftId: req.draftId, batchId: bid, state: 'done', images: [], submits: 1, estUsd: 0.0527, billedUsd: null, journal: 'batches/' + bid + '.journal.json' };
process.stdout.write(JSON.stringify(tail) + '\\n');
}
`);
S.setSpawnHook((script, args, opts, realSpawn) => {
  if (!S.overlay.FAKE_CAST_MODE || !script.endsWith('cast-images.js')) return undefined;
  if (S.overlay.FAKE_CAST_MODE === 'nospawn') throw new Error('spawn ENOENT (simulated)');
  return realSpawn(FAKE, args, opts);
});
async function withFake(mode, fn) {
  S.overlay.FAKE_CAST_MODE = mode;
  try { return await fn(); } finally { delete S.overlay.FAKE_CAST_MODE; }
}

test('a child that REFUSED before any request (exit 1, no journal) → failed with its own refusal; images not-sent; no charge', async () => {
  await withFake('refuse', async () => {
    const d = await S.newDraft({ name: 'Refused' });
    const r = await S.order(d.id, { kind: 'looks', count: 2, clientToken: token() });
    assert.equal(r.statusCode, 202, r.body);
    const b = await S.waitBatch(d.id, r.json().batch.id);
    assert.equal(b.state, 'failed', JSON.stringify(b));
    assert.match(String(b.error), /it takes no new paid work, so nothing was sent/, 'the child\'s own words, from its log tail');
    const v = await S.view(d.id);
    for (const id of b.imageIds) assert.equal(img(v, id).status, 'not-sent');
    assert.equal(v.ledger.find((x) => x.batchId === b.id).estUsd, 0);
  });
});

test('a child that could not even start → failed, images not-sent, no charge', async () => {
  await withFake('nospawn', async () => {
    const d = await S.newDraft({ name: 'Unstarted' });
    const r = await S.order(d.id, { kind: 'looks', count: 1, clientToken: token() });
    assert.equal(r.statusCode, 202, r.body);
    const b = await S.waitBatch(d.id, r.json().batch.id);
    assert.equal(b.state, 'failed');
    const v = await S.view(d.id);
    assert.equal(img(v, b.imageIds[0]).status, 'not-sent');
    assert.equal(v.ledger.find((x) => x.batchId === b.id).estUsd, 0);
  });
});

// The QUEUE refusing a job (mgr.enqueue throws) is not a spawn failure: by then the request file is
// written and draft.json lists the job, yet no child and no end event will ever come for it. It must be
// ended at once, on disk — left pending, it would block a save, a discard and the draft's two-job limit
// until a restart.
/** Run `fn` while the job manager refuses every enqueue (the service holds the same manager object). */
async function withRefusingQueue(fn) {
  const mgr = S.app.ctx.mgr;
  const enqueue = mgr.enqueue;
  mgr.enqueue = () => { throw new Error('the queue is shut (simulated)'); };
  try { return await fn(); } finally { mgr.enqueue = enqueue; }
}

test('a batch the QUEUE refuses to take is ended at once — `failed`, images not-sent, no charge, a 500 that says so — and nothing is left pending', async () => {
  const d = await S.newDraft({ name: 'Unqueued' });
  const m0 = S.mockRequests();
  const r = await withRefusingQueue(() => S.order(d.id, { kind: 'looks', count: 2, clientToken: token() }));
  assert.equal(r.statusCode, 500, r.body);
  assert.match(r.json().error, /could not be queued/);
  assert.match(r.json().error, /nothing was sent \(no charge\)/);
  const disk = S.draftJson(d.id);
  assert.equal(disk.batches.length, 1);
  const b = disk.batches[0];
  assert.equal(b.state, 'failed', 'ended on disk before the 500 — never left `queued` with no job behind it');
  for (const id of b.imageIds) assert.equal(img(disk, id).status, 'not-sent');
  assert.equal(disk.ledger.find((x) => x.batchId === b.id).estUsd, 0, 'it costs nothing');
  assert.equal((await S.view(d.id)).batches[0].state, 'failed', 'the view agrees');
  await sleep(100);
  assert.equal(S.mockRequests(), m0, 'nothing reached a provider');
  assert.ok(!S.queueIds().some((j) => String(j.runId).startsWith(`cast:${d.id}/`)), 'nothing in the queue');
  // Nothing is pending any more: the next order is taken, and a discard (refused while any job is
  // pending) goes through once it has ended.
  const next = await S.order(d.id, { kind: 'looks', count: 1, clientToken: token() });
  assert.equal(next.statusCode, 202, next.body);
  await S.waitBatch(d.id, next.json().batch.id);
  await S.waitIdle(d.id);
  assert.equal((await api.post(`/api/cast/drafts/${d.id}/discard`)).statusCode, 200);
});

test('a profile draft the QUEUE refuses to take is ended at once — `failed`, "the LLM was not called" — and blocks nothing', async () => {
  const d = await S.newDraft({ name: 'Unqueued Profile' });
  const llm0 = S.llmCalls();
  const r = await withRefusingQueue(() => S.draftProfile(d.id));
  assert.equal(r.statusCode, 500, r.body);
  assert.match(r.json().error, /could not be queued/);
  assert.match(r.json().error, /the LLM was not called/);
  assert.doesNotMatch(r.body, /\bfree\b/i);
  const p = S.draftJson(d.id).profile;
  assert.equal(p.state, 'failed', 'ended on disk before the 500 — never left `queued`');
  assert.equal(p.jobId, null);
  assert.match(p.error, /the LLM was not called/);
  await sleep(100);
  assert.equal(S.llmCalls(), llm0, 'ZERO LLM calls');
  assert.ok(!S.queueIds().some((j) => String(j.runId).startsWith(`cast:${d.id}/`)));
  assert.equal((await api.post(`/api/cast/drafts/${d.id}/discard`)).statusCode, 200, 'a discard is not held off by a job that never existed');
});

test('the JOURNAL is the authority, not the tail: a tail that says "failed" does not override a journalled done image', async () => {
  await withFake('lying', async () => {
    const d = await S.newDraft({ name: 'Liar' });
    const r = await S.order(d.id, { kind: 'looks', count: 1, clientToken: token() });
    const b = await S.waitBatch(d.id, r.json().batch.id);
    assert.equal(b.state, 'done', JSON.stringify(b));
    const v = await S.view(d.id);
    assert.equal(img(v, b.imageIds[0]).status, 'done');
    assert.equal(img(v, b.imageIds[0]).provenance.requestId, 'req_fake');
  });
});

// The child saved the image (and was billed) but its LAST journal write failed, so the journal on disk
// still says "submitted". The tail it printed is then the only full record: its outcomes are kept as
// evidence on the batch — checked first — and folded in for the images the journal left unsettled, so
// a paid, downloaded image is never shown as abandoned. An outcome the journal holds always wins.
test('a tail with journalError: its checked outcomes are kept as evidence — the paid image the stale journal left "submitted" shows DONE with its file and bill, never abandoned', async () => {
  await withFake('jerr-stale', async () => {
    const d = await S.newDraft({ name: 'Evident' });
    const r = await S.order(d.id, { kind: 'looks', count: 1, clientToken: token() });
    assert.equal(r.statusCode, 202, r.body);
    const bid = r.json().batch.id;
    const [first] = r.json().batch.imageIds;
    const b = await S.waitBatch(d.id, bid);
    assert.equal(b.state, 'done', JSON.stringify(b));
    assert.match(String(b.error), /journal could not be written/, 'the warning is still said');
    const v = await S.view(d.id);
    const got = img(v, first);
    assert.equal(got.status, 'done', JSON.stringify(got));
    assert.equal(got.file, `images/${first}.png`);
    assert.ok(got.url, 'and it is shown');
    assert.equal(got.provenance.billedUsd, 0.061, 'with its bill');
    assert.equal(got.provenance.requestId, 'req_fake');
    assert.ok(!v.images.some((x) => x.id === 'i999'), 'an image of another batch is no evidence');
    assert.equal(v.ledger.find((x) => x.batchId === bid).billedUsd, 0.061, 'the ledger counts the bill');
    // …and it stays so: persisted, and folded the same way on every read.
    await waitFor(() => S.draftJson(d.id).batches.find((x) => x.id === bid)?.evidence, { what: 'the evidence persisted' });
    assert.equal(img(await S.view(d.id), first).status, 'done');
    assert.ok(!('evidence' in (await S.view(d.id)).batches.find((x) => x.id === bid)), 'a record for the fold, not part of the view');

    // A tail that says "done" for an image whose file is not there is no evidence: the journal's
    // "submitted" stands, and the image is `abandoned` with its request id — "Check again" fetches it.
    S.overlay.FAKE_CAST_NOFILE = '1';
    try {
      const r2 = await S.order(d.id, { kind: 'looks', count: 1, clientToken: token() });
      assert.equal(r2.statusCode, 202, r2.body);
      const b2 = await S.waitBatch(d.id, r2.json().batch.id);
      assert.equal(b2.state, 'interrupted', JSON.stringify(b2));
      const x = img(await S.view(d.id), r2.json().batch.imageIds[0]);
      assert.equal(x.status, 'abandoned', JSON.stringify(x));
      assert.equal(x.provenance.requestId, 'req_fake');
    } finally { delete S.overlay.FAKE_CAST_NOFILE; }
  });
});

// A journal nobody can read is not a journal that does not exist: "it never started, nothing was sent
// (no charge)" would be a guess. The batch stays pending, saying why, until the journal can be read —
// and is then settled from it.
test('a batch whose journal cannot be READ when its job ends stays pending — never "nothing was sent" — and is settled from the journal once it can be read', async (t) => {
  if (process.getuid?.() === 0) return t.skip('root reads any folder');
  await withFake('eacces', async () => {
    const d = await S.newDraft({ name: 'Unseen' });
    const r = await S.order(d.id, { kind: 'looks', count: 1, clientToken: token() });
    assert.equal(r.statusCode, 202, r.body);
    const bid = r.json().batch.id;
    const batchesDir = path.join(S.draftDir(d.id), 'batches');
    try {
      await S.waitIdle(d.id);
      await waitFor(async () => /cannot be read/.test(String((await S.batchOf(d.id, bid))?.error)), { what: 'the unknown outcome said on the batch' });
      const b = await S.batchOf(d.id, bid);
      assert.ok(['queued', 'running'].includes(b.state), `still pending, not ended: ${JSON.stringify(b)}`);
      assert.doesNotMatch(String(b.error), /nothing was sent/i);
      const v = await S.view(d.id);
      assert.notEqual(img(v, b.imageIds[0]).status, 'not-sent', 'its image is never called unsent');
      const discard = await api.post(`/api/cast/drafts/${d.id}/discard`);
      assert.equal(discard.statusCode, 409, 'a save or a discard waits for it');
    } finally { fs.chmodSync(batchesDir, 0o755); }
    const b = await S.batchOf(d.id, bid);
    assert.equal(b.state, 'done', 'settled from the journal once it can be read');
    assert.equal(img(await S.view(d.id), b.imageIds[0]).status, 'done');
    // …and the next write on the draft records it so.
    assert.equal((await api.patch(`/api/cast/drafts/${d.id}`, { brief: { look: 'seen again' } })).statusCode, 200);
    assert.equal(S.draftJson(d.id).batches.find((x) => x.id === bid).state, 'done');
  });
});

// cast-images stops on SIGTERM and still prints what it bought. When its final journal write failed,
// that tail is the only full record — the manager passes it on for a cancelled job too, and its checked
// outcomes become evidence: the paid, downloaded image shows done, not abandoned.
test('a CANCELLED batch whose last journal write failed: the tail it printed on SIGTERM is kept as evidence — its paid image shows done, never abandoned', async () => {
  await withFake('jerr-cancel', async () => {
    const d = await S.newDraft({ name: 'Stopped' });
    const r = await S.order(d.id, { kind: 'looks', count: 1, clientToken: token() });
    assert.equal(r.statusCode, 202, r.body);
    const bid = r.json().batch.id;
    await waitFor(() => fs.existsSync(path.join(S.draftDir(d.id), 'batches', `${bid}.journal.json`)), { what: 'the batch to start' });
    const c = await api.post(`/api/cast/drafts/${d.id}/batches/${bid}/cancel`);
    assert.equal(c.statusCode, 200, c.body);
    const b = await S.waitBatch(d.id, bid);
    assert.equal(b.state, 'cancelled', JSON.stringify(b));
    const x = img(await S.view(d.id), b.imageIds[0]);
    assert.equal(x.status, 'done', JSON.stringify(x));
    assert.equal(x.provenance.billedUsd, 0.07);
    assert.ok(x.url);
  });
});

// The worker counts a submit (1) before its POST and takes it back (0) when the request provably never
// left. When the journal's last word is that stale 1, the tail's per-image count is the record: an
// image never sent is not counted as possibly billed.
// …and the status a cancel between the pre-POST write and the POST actually leaves: `not-sent`.
test('a tail with journalError carries each image\'s submit count and a `not-sent` end: an image the stale journal left "submitted" but that was never sent counts as no submit — no possible charge', async () => {
  for (const status of ['failed', 'not-sent']) {
    S.overlay.FAKE_CAST_UNSENT_STATUS = status;
    try {
      await withFake('jerr-unsent', async () => {
        const d = await S.newDraft({ name: `Unsent ${status.replace('-', ' ')}` });
        const r = await S.order(d.id, { kind: 'looks', count: 1, clientToken: token() });
        assert.equal(r.statusCode, 202, r.body);
        const b = await S.waitBatch(d.id, r.json().batch.id);
        assert.equal(b.state, 'failed', `${status}: ${JSON.stringify(b)}`);
        const v = await S.view(d.id);
        const x = img(v, b.imageIds[0]);
        assert.equal(x.status, status, `${status}: the tail's end, not the stale "submitted" one`);
        assert.equal(x.provenance.submits, 0, `${status}: never sent, no submit`);
        const row = v.ledger.find((l) => l.batchId === b.id);
        assert.equal(row.submits, 0, status);
        assert.equal(row.estUsd, 0, `${status}: nothing that may have been billed`);
      });
    } finally { delete S.overlay.FAKE_CAST_UNSENT_STATUS; }
  }
});

// An image the provider accepted, whose acceptance the journal never got to record: the tail's receipt
// (request id AND the status/result URLs the provider handed out, which need not be the endpoint's own)
// is kept, so "Check again" asks the provider about THAT job — the paid image stays retrievable.
test('a tail with journalError keeps an accepted image\'s RECEIPT — request id, status and result URLs — and "Check again" asks with exactly that receipt', async () => {
  let d;
  let b;
  await withFake('jerr-receipt', async () => {
    d = await S.newDraft({ name: 'Receipt' });
    const r = await S.order(d.id, { kind: 'looks', count: 1, clientToken: token() });
    assert.equal(r.statusCode, 202, r.body);
    b = await S.waitBatch(d.id, r.json().batch.id);
  });
  const x = img(await S.view(d.id), b.imageIds[0]);
  assert.equal(x.status, 'abandoned', JSON.stringify(x));
  assert.equal(x.provenance.requestId, 'req_receipt');
  assert.equal(x.provenance.statusUrl, `${S.fal.baseUrl}/img/st/req_receipt`);
  assert.equal(x.provenance.responseUrl, `${S.fal.baseUrl}/img/rs/req_receipt`);
  const rt = await api.post(`/api/cast/drafts/${d.id}/batches/${b.id}/retrieve`);
  assert.equal(rt.statusCode, 202, rt.body);
  const req = JSON.parse(fs.readFileSync(path.join(S.draftDir(d.id), 'batches', `${rt.json().batch.id}.request.json`), 'utf8'));
  assert.deepEqual([req.items[0].requestId, req.items[0].statusUrl, req.items[0].responseUrl],
    ['req_receipt', `${S.fal.baseUrl}/img/st/req_receipt`, `${S.fal.baseUrl}/img/rs/req_receipt`], 'the check asks with the receipt the provider gave');
  await S.waitBatch(d.id, rt.json().batch.id);
});

test('a tail\'s journalError is surfaced on the batch and the draft — never swallowed', async () => {
  await withFake('jerr', async () => {
    const d = await S.newDraft({ name: 'Journal' });
    const r = await S.order(d.id, { kind: 'looks', count: 1, clientToken: token() });
    const b = await S.waitBatch(d.id, r.json().batch.id);
    await waitFor(async () => /journal could not be written/.test(String((await S.batchOf(d.id, b.id)).error)), { what: 'the journalError on the batch' });
    const v = await S.view(d.id);
    assert.match(String(v.lastError), /journal could not be written/);
  });
});

test('a job that ends while a terminal command holds the draft: its end waits in memory — shown in every view, never written under the lock — and the next write persists it', async () => {
  const go = path.join(S.dirs.tmp, 'go-held');
  S.overlay.FAKE_CAST_GO = go;
  try {
    await withFake('refuse', async () => {
      const d = await S.newDraft({ name: 'Held' });
      const r = await S.order(d.id, { kind: 'looks', count: 2, clientToken: token() });
      assert.equal(r.statusCode, 202, r.body);
      const bid = r.json().batch.id;
      // 'start' is on disk (pid + queue slot, still `queued`), and the child now waits for the go file.
      await waitFor(() => Number.isInteger(S.draftJson(d.id).batches.find((b) => b.id === bid)?.pid)
        && !fs.existsSync(path.join(S.draftDir(d.id), '.writer.lock')), { what: 'the start recorded (and its write section over)' });
      assert.equal(S.draftJson(d.id).batches.find((b) => b.id === bid).state, 'queued', '"start" never moves the state');
      const { release } = S.holdLock(d.id, { command: 'cast-draft show' });
      try {
        const bytes = S.draftBytes(d.id);
        fs.writeFileSync(go, '');
        await S.waitIdle(d.id);
        const v = await S.view(d.id);
        const b = v.batches.find((x) => x.id === bid);
        assert.equal(b.state, 'failed', 'the end is shown at once, from memory');
        assert.match(String(b.error), /it takes no new paid work, so nothing was sent/, 'with the child\'s own refusal');
        for (const id of b.imageIds) assert.equal(v.images.find((x) => x.id === id).status, 'not-sent');
        assert.equal(v.ledger.find((x) => x.batchId === bid).estUsd, 0);
        await sleep(100);
        assert.deepEqual(S.draftBytes(d.id), bytes, 'nothing is written under someone else\'s lock');
      } finally { release(); }
      const p = await api.patch(`/api/cast/drafts/${d.id}`, { brief: { look: 'after the terminal command' } });
      assert.equal(p.statusCode, 200, p.body);
      const disk = S.draftJson(d.id).batches.find((b) => b.id === bid);
      assert.equal(disk.state, 'failed', 'the next write section persists the end');
      assert.match(String(disk.error), /it takes no new paid work/);
      assert.equal(S.draftJson(d.id).ledger.find((x) => x.batchId === bid).estUsd, 0);
    });
  } finally {
    delete S.overlay.FAKE_CAST_GO;
    fs.rmSync(go, { force: true });
  }
});

test('a batch held by a live process this server did NOT start is never killed: its cancel is a 409 naming the pid', async () => {
  const foreign = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  try {
    const d = await S.newDraft({ name: 'Foreign' });
    const dir = S.draftDir(d.id);
    const draft = await cd.readDraft(dir);
    const { request, draftPatch } = cd.planBatch(draft, { kind: 'looks', count: 1 }, { caps: im.imageCapsFor(SUNBURST_FAL), prices: PRICES });
    await cd.writeRequest(dir, request);
    await cd.writeDraft(dir, { ...draft, ...draftPatch, batches: draftPatch.batches.map((b) => ({ ...b, pid: foreign.pid })) });
    const v = await S.view(d.id);
    assert.ok(['queued', 'running'].includes(v.batches[0].state), 'a live owner keeps it pending — it is not ours to end');
    const r = await api.post(`/api/cast/drafts/${d.id}/batches/b001/cancel`);
    assert.equal(r.statusCode, 409, r.body);
    assert.match(r.json().error, new RegExp(`\\b${foreign.pid}\\b`), 'the refusal names the pid');
    await sleep(100);
    assert.ok(alive(foreign.pid), 'never kill a pid we do not own');
  } finally { foreign.kill('SIGKILL'); }
});

test('an fs error a fold records (an unreadable journal) reaches the client WITHOUT an absolute path, still naming the place', async (t) => {
  if (process.getuid?.() === 0) return t.skip('root reads any file');
  const { draft, draftDir } = await plannedDraft(S.dirs.studio, { count: 1, batchPid: process.pid });
  const journal = path.join(draftDir, 'batches', 'b001.journal.json');
  fs.writeFileSync(journal, '{}\n');
  fs.chmodSync(journal, 0o000); // EACCES: permission denied, open '<absolute path>'
  try {
    const res = await api.get(`/api/cast/drafts/${draft.id}`);
    assert.equal(res.statusCode, 200, res.body);
    const v = res.json().draft;
    assert.match(v.lastError, /its journal could not be read/, 'the fold says what went wrong');
    assert.match(v.lastError, /<studio>\/drafts\//, 'the place is still named, relative to the studio');
    for (const p of new Set([S.dirs.tmp, fs.realpathSync(S.dirs.tmp)])) assert.ok(!res.body.includes(p), `no absolute path in the view (${p})`);
  } finally {
    fs.chmodSync(journal, 0o644);
    fs.rmSync(draftDir, { recursive: true, force: true });
  }
});
