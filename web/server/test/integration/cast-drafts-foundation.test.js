// The cast service's own guards (leg A2-4) that the route specs do not reach: what it refuses to read
// or write through, whose pending work it leaves alone, and what startup recovery cleans up. Every
// claim is proven on disk (bytes, listings) or at the route, never from a log line; each test fails
// if the guard it names is taken out.
//
//   * a draft folder that is a LINK out of the studio, or a COPY under another id, is never served,
//     listed or written (the studio would read and write some other folder's draft and lock);
//   * a leftover lock — even one whose owner is dead — is never broken: writes 409, reads still answer;
//   * a queued batch whose queuing server is ANOTHER live process stays pending (it is that server's);
//     one whose queuing server is gone is ended "never started — nothing was sent (no charge)";
//   * a profile draft whose job is gone keeps a profile/draft-N.md the child got to write, or says
//     it stopped; one queued by another live server is left alone;
//   * a deleted draft's tombstone is removed at startup;
//   * a bad IMAGE_MODEL in the settings is named as such — never silently replaced by another model.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { bootCastStudio, HOST_ROOT, deadPid, tree } from '../helpers/cast-studio.js';

const cd = await import(path.join(HOST_ROOT, 'src/lib/cast-draft.js'));
const im = await import(path.join(HOST_ROOT, 'src/lib/image-models.js'));
const SUNBURST_FAL = 'gpt-image-2.6-sunburst@fal';
const PRICES = { [SUNBURST_FAL]: { perImageUsd: { square: 0.0527, portrait: 0.0412 }, perInputImageUsd: null } };
const BRIEF = { name: 'Bea', description: 'A night-shift baker who sings to her dough', look: '', style: '3d-animated' };

/** A draft with one planned looks batch whose request file names `writerPid` (the queuing server). */
async function queuedBatch(studio, writerPid) {
  const { draft, draftDir } = await cd.createDraft(studio, { kind: 'scratch', brief: BRIEF, model: SUNBURST_FAL });
  const { request, draftPatch } = cd.planBatch(draft, { kind: 'looks', count: 2 }, { caps: im.imageCapsFor(SUNBURST_FAL), prices: PRICES });
  await cd.writeRequest(draftDir, { ...request, pid: writerPid });
  await cd.writeDraft(draftDir, { ...draft, ...draftPatch });
  return { id: draft.id, dir: draftDir };
}

/**
 * A draft whose profile draft was queued or running when its job went away. `file` puts a
 * profile/draft-1.md on disk; `journal` writes the job's own journal (profile/p1.journal.json) as its
 * child would; `pid` is the worker pid the server recorded at its start; `serverPid` the queuing server.
 */
async function pendingProfile(studio, { file = false, journal = null, pid, serverPid } = {}) {
  const { draft, draftDir } = await cd.createDraft(studio, { kind: 'scratch', brief: BRIEF, model: SUNBURST_FAL });
  if (file) fs.writeFileSync(path.join(draftDir, 'profile', 'draft-1.md'), '# Bea\n\nA drafted profile.\n');
  if (journal) {
    fs.mkdirSync(path.join(draftDir, 'profile'), { recursive: true });
    const at = new Date().toISOString();
    fs.writeFileSync(path.join(draftDir, 'profile', 'p1.journal.json'), `${JSON.stringify({ v: 1, jobId: `cast:${draft.id}/p1`, draftId: draft.id, startedAt: at, endedAt: journal.state === 'running' ? null : at, ...journal }, null, 2)}\n`);
  }
  const profile = { ...draft.profile, state: 'running', jobId: `cast:${draft.id}/p1`, ...(serverPid ? { serverPid } : {}), ...(pid ? { pid } : {}) };
  await cd.writeDraft(draftDir, { ...draft, seq: { ...draft.seq, profile: 1 }, profile });
  return { id: draft.id, dir: draftDir };
}

const onDisk = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'draft.json'), 'utf8'));

const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' });
const DEAD = deadPid();
const seeded = {};
const S = await bootCastStudio({
  name: 'cast-foundation',
  mocks: false,
  async beforeBoot(dirs) {
    seeded.foreignQueue = await queuedBatch(dirs.studio, sleeper.pid);
    seeded.lostQueue = await queuedBatch(dirs.studio, DEAD);
    // Its child wrote draft-1.md and ended its journal naming it; the server stopped before it heard.
    seeded.profileWritten = await pendingProfile(dirs.studio, { file: true, serverPid: DEAD, journal: { state: 'done', pid: DEAD, file: 'profile/draft-1.md', provider: 'claude', model: 'fake' } });
    // A draft-1.md a TERMINAL's own run wrote — and a web job that never claimed its journal.
    seeded.profileTerminalFile = await pendingProfile(dirs.studio, { file: true, serverPid: DEAD });
    // Claimed, and its worker is gone without ending the journal.
    seeded.profileLost = await pendingProfile(dirs.studio, { serverPid: DEAD, journal: { state: 'running', pid: DEAD } });
    // Claimed, and it stopped on an error it recorded.
    seeded.profileFailed = await pendingProfile(dirs.studio, { serverPid: DEAD, journal: { state: 'failed', pid: DEAD, error: 'claude refused to answer' } });
    // Never claimed, nobody running it: it never started.
    seeded.profileNeverStarted = await pendingProfile(dirs.studio, { serverPid: DEAD });
    // The queuing server is ANOTHER live process: its queue, its job.
    seeded.profileForeign = await pendingProfile(dirs.studio, { serverPid: sleeper.pid });
    seeded.profileForeignBytes = fs.readFileSync(path.join(seeded.profileForeign.dir, 'draft.json'));
    // The queuing server is GONE, but its child outlived it and is still calling the LLM (its journal
    // names a live worker) — or started and has not claimed yet (the pid recorded at its start).
    seeded.profileWorker = await pendingProfile(dirs.studio, { serverPid: DEAD, journal: { state: 'running', pid: sleeper.pid } });
    seeded.profileWorkerBytes = fs.readFileSync(path.join(seeded.profileWorker.dir, 'draft.json'));
    seeded.profileStarted = await pendingProfile(dirs.studio, { serverPid: DEAD, pid: sleeper.pid });
    // Claimed, but its journal cannot be read: nothing says whether its worker still drafts.
    seeded.profileUnreadable = await pendingProfile(dirs.studio, { serverPid: DEAD });
    fs.writeFileSync(path.join(seeded.profileUnreadable.dir, 'profile', 'p1.journal.json'), '{"state":"runn');
    seeded.profileStartedBytes = fs.readFileSync(path.join(seeded.profileStarted.dir, 'draft.json'));
    // A delete that renamed its folder away and then stopped before removing it.
    seeded.tomb = path.join(dirs.studio, 'drafts', `.20200101-000000-dead.deleted-${process.pid}-1`);
    fs.mkdirSync(path.join(seeded.tomb, 'images'), { recursive: true });
    fs.writeFileSync(path.join(seeded.tomb, 'images', 'i001.png'), 'x');
  },
});
test.after(async () => { sleeper.kill('SIGKILL'); await S.close(); });
const { api } = S;

// ── startup ─────────────────────────────────────────────────────────────────
test('startup removes a deleted draft\'s tombstone (a delete that stopped between its rename and its removal)', () => {
  assert.ok(!fs.existsSync(seeded.tomb));
});

test('a queued batch whose QUEUING server is another live process stays pending — never ended from here', async () => {
  const b = onDisk(seeded.foreignQueue.dir).batches[0];
  assert.equal(b.state, 'queued', 'not written as interrupted at startup');
  assert.equal((await S.view(seeded.foreignQueue.id)).batches[0].state, 'queued', 'nor shown as ended');
});

test('a queued batch whose queuing server is gone is ended at startup: never started, nothing was sent (no charge)', () => {
  const d = onDisk(seeded.lostQueue.dir);
  const b = d.batches[0];
  assert.equal(b.state, 'interrupted');
  assert.match(b.error, /never started/i);
  assert.match(b.error, /nothing was sent \(no charge\)/i);
  for (const id of b.imageIds) assert.equal(d.images.find((x) => x.id === id).status, 'not-sent');
  assert.equal(d.ledger.find((r) => r.batchId === b.id).estUsd, 0, 'costs nothing');
});

test('a profile draft whose job is gone is settled by ITS journal: the answer it names is kept (ready); a claimed job whose worker died stopped (the LLM may have been called); one that never claimed never started (the LLM was not called) — never called free', async () => {
  const kept = onDisk(seeded.profileWritten.dir).profile;
  assert.equal(kept.state, 'ready');
  assert.equal(kept.jobId, null);
  assert.equal(kept.file, 'profile/draft-1.md');
  assert.deepEqual(kept.drafts.map((x) => [x.file, x.provider, x.model]), [['profile/draft-1.md', 'claude', 'fake']], 'credited from the journal, with its LLM');
  assert.equal(kept.error, null);

  const lost = onDisk(seeded.profileLost.dir).profile;
  assert.equal(lost.state, 'failed');
  assert.match(lost.error, /stopped before it finished/);
  assert.match(lost.error, /may already have been called/);
  assert.match(lost.error, /uses your LLM, no image spend/);
  assert.doesNotMatch(lost.error, /\bfree\b/i);
  assert.equal((await api.post(`/api/cast/drafts/${seeded.profileLost.id}/discard`)).statusCode, 200, 'nothing is pending any more');

  const failed = onDisk(seeded.profileFailed.dir).profile;
  assert.equal(failed.state, 'failed');
  assert.match(failed.error, /claude refused to answer/, 'the error its journal recorded');
  assert.match(failed.error, /may have been called/);

  const never = onDisk(seeded.profileNeverStarted.dir).profile;
  assert.equal(never.state, 'failed');
  assert.match(never.error, /never started/);
  assert.match(never.error, /LLM was not called/);
});

// The finding behind this one: a standalone `cast-profile` writes draft-N.md without telling
// draft.json, and the old fallback ("a draft-N.md past the recorded ones is the child's answer")
// credited it to whatever web job had just been lost — hiding that job's own end. Attribution is by
// the job's journal now, never by the newest file in the folder.
test('a draft-N.md a TERMINAL wrote is never credited to a lost web job: no journal, so the job never started — the file is not recorded as its answer', async () => {
  const p = onDisk(seeded.profileTerminalFile.dir).profile;
  assert.equal(p.state, 'failed', JSON.stringify(p));
  assert.match(p.error, /never started/);
  assert.deepEqual(p.drafts, [], 'not recorded as the job\'s answer');
  assert.ok(!onDisk(seeded.profileTerminalFile.dir).ledger.some((r) => r.llm), 'and no LLM row for a call this job never made');
  assert.ok(fs.existsSync(path.join(seeded.profileTerminalFile.dir, 'profile', 'draft-1.md')), 'the terminal\'s file stays where it is');
});

// The finding behind this one: the queuing server's pid said nothing about the CHILD, which can
// outlive it and still write its answer. While the worker is alive the job stays pending — not ended,
// not written — and a save or a discard waits for it.
test('a profile job whose queuing server is gone but whose WORKER is alive stays pending — by its journal\'s pid, or by the pid recorded at its start — never ended or written from here', async () => {
  for (const [what, seed, bytes] of [['claimed', seeded.profileWorker, seeded.profileWorkerBytes], ['started, not claimed yet', seeded.profileStarted, seeded.profileStartedBytes]]) {
    assert.deepEqual(fs.readFileSync(path.join(seed.dir, 'draft.json')), bytes, `${what}: not written at startup`);
    assert.equal((await S.view(seed.id)).profile.state, 'running', `${what}: still shown as pending`);
    const r = await api.post(`/api/cast/drafts/${seed.id}/discard`);
    assert.equal(r.statusCode, 409, `${what}: ${r.body}`);
    assert.match(r.json().error, /profile draft/);
    assert.deepEqual(fs.readFileSync(path.join(seed.dir, 'draft.json')), bytes, `${what}: the refusal wrote nothing`);
  }
});

test('a profile draft queued by ANOTHER live server is left alone — not written, and still pending (discard waits for it)', async () => {
  assert.deepEqual(fs.readFileSync(path.join(seeded.profileForeign.dir, 'draft.json')), seeded.profileForeignBytes);
  assert.equal((await S.view(seeded.profileForeign.id)).profile.state, 'running');
  const r = await api.post(`/api/cast/drafts/${seeded.profileForeign.id}/discard`);
  assert.equal(r.statusCode, 409, r.body);
  assert.match(r.json().error, /profile draft/);
});

// ── what the studio never reads or writes through ───────────────────────────
test('a draft folder that LINKS out of the studio is never served, listed or written — and its target is untouched', async () => {
  const outside = path.join(S.dirs.tmp, 'outside-studio');
  const { draft, draftDir } = await cd.createDraft(outside, { kind: 'scratch', brief: BRIEF, model: SUNBURST_FAL });
  fs.writeFileSync(path.join(draftDir, 'images', 'i001.png'), 'x');
  await cd.writeDraft(draftDir, { ...draft, images: [{ id: 'i001', status: 'done', file: 'images/i001.png', role: 'look', provenance: {} }] });
  const bytes = fs.readFileSync(path.join(draftDir, 'draft.json'));
  fs.mkdirSync(path.join(S.dirs.studio, 'drafts'), { recursive: true });
  fs.symlinkSync(draftDir, S.draftDir(draft.id));
  const before = tree(outside);
  try {
    for (const [method, url, body] of [
      ['GET', `/api/cast/drafts/${draft.id}`],
      ['PATCH', `/api/cast/drafts/${draft.id}`, { brief: { look: 'x' } }],
      ['POST', `/api/cast/drafts/${draft.id}/estimate`, { kind: 'looks', count: 1 }],
      ['POST', `/api/cast/drafts/${draft.id}/discard`, {}],
      ['DELETE', `/api/cast/drafts/${draft.id}?images=1`],
    ]) {
      const r = await api.raw(method, url, body);
      assert.equal(r.statusCode, 409, `${method} ${url} → ${r.body}`);
      assert.match(r.json().error, /links elsewhere/);
    }
    assert.ok(!(await api.get('/api/cast/drafts')).json().drafts.some((x) => x.id === draft.id), 'not listed');
    assert.deepEqual(fs.readFileSync(path.join(draftDir, 'draft.json')), bytes, 'the linked draft.json is untouched');
    assert.deepEqual(tree(outside), before, 'no lock, no tombstone, nothing created or removed through the link');
  } finally { fs.rmSync(S.draftDir(draft.id), { force: true }); }
});

test('a draft folder COPIED under another id is left alone: never served, listed or written', async () => {
  const d = await S.newDraft({ name: 'Original' });
  await S.seedImages(d.id, 1);
  const copyId = '20200101-000000-c0de';
  fs.cpSync(S.draftDir(d.id), S.draftDir(copyId), { recursive: true });
  const bytes = S.draftBytes(copyId);
  try {
    for (const [method, url, body] of [
      ['GET', `/api/cast/drafts/${copyId}`],
      ['PATCH', `/api/cast/drafts/${copyId}`, { brief: { look: 'x' } }],
      ['PUT', `/api/cast/drafts/${copyId}/selection`, { hero: 'i001', views: [] }],
    ]) {
      const r = await api.raw(method, url, body);
      assert.equal(r.statusCode, 409, `${method} ${url} → ${r.body}`);
      assert.match(r.json().error, /copied folder/);
    }
    const ids = (await api.get('/api/cast/drafts')).json().drafts.map((x) => x.id);
    assert.ok(ids.includes(d.id) && !ids.includes(copyId), 'the original is listed, the copy is not');
    assert.deepEqual(S.draftBytes(copyId), bytes);
  } finally { fs.rmSync(S.draftDir(copyId), { recursive: true, force: true }); }
});

test('a lock left behind by a DEAD command is never broken: writes are its 409 (with the path to delete), reads and quotes still answer', async () => {
  const d = await S.newDraft({ name: 'Leftover' });
  const bytes = S.draftBytes(d.id);
  const { lock, release } = S.holdLock(d.id, { pid: DEAD, command: 'cast-images' });
  const owner = fs.readFileSync(path.join(lock, 'owner.json'));
  try {
    const r = await api.patch(`/api/cast/drafts/${d.id}`, { brief: { look: 'x' } });
    assert.equal(r.statusCode, 409, r.body);
    assert.match(r.json().error, /is no longer running/);
    assert.match(`${r.json().error} ${r.json().hint}`, /\.writer\.lock/, 'it names the lock to delete');
    assert.equal((await api.get(`/api/cast/drafts/${d.id}`)).statusCode, 200);
    assert.equal((await api.post(`/api/cast/drafts/${d.id}/estimate`, { kind: 'looks', count: 1 })).statusCode, 200);
    assert.deepEqual(fs.readFileSync(path.join(lock, 'owner.json')), owner, 'never taken over');
    assert.deepEqual(S.draftBytes(d.id), bytes);
  } finally { release(); }
});

// ── the model a draft runs on ───────────────────────────────────────────────
test('a bad IMAGE_MODEL in the settings is named as such: a new draft is refused (not quietly given another model), and the catalogue says why', async () => {
  fs.writeFileSync(S.envFile, 'IMAGE_MODEL=gpt-image-1@fal\n');
  try {
    const before = tree(S.dirs.studio);
    const r = await api.post('/api/cast/drafts', { name: 'Bea', description: 'x' });
    assert.equal(r.statusCode, 400, r.body);
    assert.match(r.json().error, /IMAGE_MODEL/);
    assert.match(r.json().error, /gpt-image-2\.6-sunburst@fal/, 'naming the accepted ids');
    assert.deepEqual(tree(S.dirs.studio), before, 'nothing written');
    const cat = (await api.get('/api/cast/image-models')).json();
    assert.equal(cat.defaultSource, 'auto');
    assert.match(cat.defaultError, /IMAGE_MODEL/);
    const explicit = await api.post('/api/cast/drafts', { name: 'Bea', description: 'x', model: 'nano-banana-3@fal' });
    assert.equal(explicit.statusCode, 201, 'a model picked for the draft still works');
  } finally { fs.writeFileSync(S.envFile, ''); }
});

test('PATCH to custom@<provider> snapshots IMAGE_CUSTOM_* into the draft; a later settings change does not re-point it', async () => {
  const d = await S.newDraft({ name: 'Snap' });
  fs.writeFileSync(S.envFile, 'IMAGE_CUSTOM_FAMILY=nano-banana\nIMAGE_CUSTOM_T2I=my/t2i\nIMAGE_CUSTOM_EDIT=my/edit\n');
  try {
    const r = await api.patch(`/api/cast/drafts/${d.id}`, { model: 'custom@fal' });
    assert.equal(r.statusCode, 200, r.body);
    assert.deepEqual(S.draftJson(d.id).custom, { provider: 'fal', family: 'nano-banana', t2i: 'my/t2i', edit: 'my/edit' });
    fs.writeFileSync(S.envFile, 'IMAGE_CUSTOM_FAMILY=gpt-image\nIMAGE_CUSTOM_T2I=other/t2i\n');
    const q = await api.post(`/api/cast/drafts/${d.id}/estimate`, { kind: 'looks', count: 1 });
    assert.equal(q.statusCode, 200, q.body);
    assert.equal(q.json().estUsd, null, 'a custom model is never priced');
    assert.equal(q.json().unknownPrice, true);
    assert.equal(S.draftJson(d.id).custom.t2i, 'my/t2i', 'the snapshot stands');
  } finally { fs.writeFileSync(S.envFile, ''); }
});

// A journal that cannot be read is not a recorded failure: nothing then says the worker stopped, and
// it may still be drafting a paid answer. The job stays pending (a save, a discard, a delete wait) and
// the profile says why, with the way out.
test('a profile job whose journal cannot be read stays PENDING — never settled as failed — and says why; a discard waits for it', async () => {
  const v = await S.view(seeded.profileUnreadable.id);
  assert.equal(v.profile.state, 'running', JSON.stringify(v.profile));
  assert.match(v.profile.error, /p1\.journal\.json cannot be read/);
  assert.match(v.profile.error, /delete that file/);
  assert.equal(onDisk(seeded.profileUnreadable.dir).profile.state, 'running', 'not settled on disk either');
  const r = await api.post(`/api/cast/drafts/${seeded.profileUnreadable.id}/discard`);
  assert.equal(r.statusCode, 409, r.body);
  // The way out: with the unreadable record gone, nothing says it ever started.
  fs.rmSync(path.join(seeded.profileUnreadable.dir, 'profile', 'p1.journal.json'));
  assert.equal((await S.view(seeded.profileUnreadable.id)).profile.state, 'failed');
});

// A worker that outlived its server ends its journal and exits in the instant between a fold's read of
// that journal ("running") and its pid check ("dead"). Settled on that first read, its paid answer
// would be recorded as lost — and a write section (here a PATCH) persists what it folds, once. The
// fold reads the record again once the worker is known dead.
test('a fold reads a profile job\'s journal AGAIN after finding its worker dead — an answer written in that instant is recorded, not lost', async () => {
  const RACER = 2 ** 22 + 4321;
  let seed = null;
  const finish = () => {
    const at = new Date().toISOString();
    fs.writeFileSync(path.join(seed.dir, 'profile', 'p1.journal.json'), `${JSON.stringify({ v: 1, jobId: `cast:${seed.id}/p1`, draftId: seed.id, pid: RACER, state: 'done', file: 'profile/draft-1.md', provider: 'claude', model: 'fake', startedAt: at, endedAt: at }, null, 2)}\n`);
  };
  const R = await bootCastStudio({
    name: 'cast-foundation-race',
    mocks: false,
    // The worker finishes (journal ended, answer on disk) and exits exactly when its pid is checked.
    isAlive: (pid) => {
      if (pid === RACER) { if (seed) finish(); return false; }
      try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
    },
  });
  try {
    seed = await pendingProfile(R.dirs.studio, { file: true, serverPid: DEAD, journal: { state: 'running', pid: RACER } });
    const r = await R.api.patch(`/api/cast/drafts/${seed.id}`, { brief: { look: 'a red scarf' } });
    assert.equal(r.statusCode, 200, r.body);
    const p = onDisk(seed.dir).profile;
    assert.equal(p.state, 'ready', `persisted by the PATCH's own fold: ${JSON.stringify(p)}`);
    assert.equal(p.file, 'profile/draft-1.md');
    assert.deepEqual(p.drafts.map((x) => x.file), ['profile/draft-1.md']);
    assert.equal(onDisk(seed.dir).ledger.filter((x) => x.llm).length, 1, 'its LLM call is on the ledger');
  } finally { await R.close(); }
});

// A character delete takes its drafts out of the way as `.deleting-<slug>` tombstones BEFORE it removes
// the profile — they are its rollback copies — and renames them `.deleted` only once the delete has
// happened. Recovery tells the two apart, under the studio-wide save lock a delete under way holds:
// a `.deleting-` tombstone whose character still has its profile is a delete that never happened, and
// is PUT BACK (its paid images with it); one whose character is gone is removed; and while another
// live process holds the save lock (a delete running right now) they are left alone.
test('startup settles a stopped character delete under the save lock: a draft (and a studio history) whose character still has its profile is put back; one whose character is gone is removed; a held save lock leaves them alone', async () => {
  const LIVE_LOCK = sleeper.pid;
  const seeds = {};
  const tombOf = async (studio, slug, { lockedBy } = {}) => {
    const { draft, draftDir } = await cd.createDraft(studio, { kind: 'scratch', brief: { ...BRIEF, name: slug }, model: SUNBURST_FAL });
    fs.writeFileSync(path.join(draftDir, 'images', 'i001.png'), 'paid image bytes');
    // The delete held the draft's writer lock when it moved the folder; the lock moved with it.
    if (lockedBy) {
      fs.mkdirSync(path.join(draftDir, '.writer.lock'));
      fs.writeFileSync(path.join(draftDir, '.writer.lock', 'owner.json'), JSON.stringify({ pid: lockedBy, startedAt: new Date().toISOString(), command: 'the web studio' }));
    }
    const name = `.${draft.id}.deleting-${slug}-${lockedBy ?? DEAD}-1700000000000`;
    fs.renameSync(draftDir, path.join(studio, 'drafts', name));
    return { id: draft.id, name };
  };
  const boot = (name, before) => bootCastStudio({ name, mocks: false, beforeBoot: before });
  const A = await boot('cast-foundation-deleting', async (dirs) => {
    seeds.kept = await tombOf(dirs.studio, 'ann', { lockedBy: DEAD });
    fs.writeFileSync(path.join(dirs.profiles, 'ann.md'), '# Ann\n'); // the delete never happened
    seeds.gone = await tombOf(dirs.studio, 'bob'); // bob.md is gone: the delete happened
    // …and the studio histories those deletes had taken out of the way.
    const chars = path.join(dirs.studio, 'characters');
    fs.mkdirSync(chars, { recursive: true });
    fs.writeFileSync(path.join(chars, `.ann.json.deleting-${DEAD}-1700000000000`), JSON.stringify({ v: 1, slug: 'ann', draftIds: [seeds.kept.id] }));
    fs.writeFileSync(path.join(chars, `.bob.json.deleting-${DEAD}-1700000000000`), JSON.stringify({ v: 1, slug: 'bob', draftIds: [seeds.gone.id] }));
    // a character deleted with its drafts KEPT has no tombstone at all — only its history
    fs.writeFileSync(path.join(dirs.profiles, 'dee.md'), '# Dee\n');
    fs.writeFileSync(path.join(chars, `.dee.json.deleting-${DEAD}-1700000000000`), JSON.stringify({ v: 1, slug: 'dee', draftIds: [] }));
    fs.writeFileSync(path.join(chars, `.eve.json.deleting-${DEAD}-1700000000000`), JSON.stringify({ v: 1, slug: 'eve', draftIds: [] }));
  });
  try {
    const drafts = path.join(A.dirs.studio, 'drafts');
    assert.ok(!fs.existsSync(path.join(drafts, seeds.kept.name)), 'the rollback copy is put back…');
    assert.equal(fs.readFileSync(path.join(drafts, seeds.kept.id, 'images', 'i001.png'), 'utf8'), 'paid image bytes', '…with its paid images');
    assert.ok(!fs.existsSync(path.join(drafts, seeds.kept.id, '.writer.lock')), 'the stopped delete\'s own lock inside it (its owner dead) does not come back with it');
    assert.equal((await A.api.get(`/api/cast/drafts/${seeds.kept.id}`)).statusCode, 200, 'and it reads as a draft again');
    assert.ok(!fs.existsSync(path.join(drafts, seeds.gone.name)), 'a delete that happened is finished');
    assert.ok(!fs.existsSync(path.join(drafts, seeds.gone.id)));
    const chars = fs.readdirSync(path.join(A.dirs.studio, 'characters')).filter((n) => n !== '.saves.lock').sort();
    assert.deepEqual(chars, ['ann.json', 'dee.json'], 'a history whose character still has its profile is put back; one whose character is gone is removed');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(A.dirs.studio, 'characters', 'ann.json'), 'utf8')).draftIds, [seeds.kept.id]);
  } finally { await A.close(); }

  const B = await boot('cast-foundation-deleting-locked', async (dirs) => {
    seeds.held = await tombOf(dirs.studio, 'cy');
    fs.writeFileSync(path.join(dirs.profiles, 'cy.md'), '# Cy\n');
    fs.mkdirSync(path.join(dirs.studio, 'characters'), { recursive: true });
    fs.writeFileSync(path.join(dirs.studio, 'characters', `.cy.json.deleting-${LIVE_LOCK}-1700000000000`), '{"v":1,"slug":"cy","draftIds":[]}');
    const lock = path.join(dirs.studio, 'characters', '.saves.lock');
    fs.mkdirSync(lock, { recursive: true });
    fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: LIVE_LOCK, startedAt: new Date().toISOString(), command: 'the web studio' }));
  });
  try {
    const drafts = path.join(B.dirs.studio, 'drafts');
    assert.ok(fs.existsSync(path.join(drafts, seeds.held.name)), 'a delete another live process is running keeps its rollback copy');
    assert.ok(!fs.existsSync(path.join(drafts, seeds.held.id)), 'and nothing is put back under it');
    assert.ok(fs.existsSync(path.join(B.dirs.studio, 'characters', '.saves.lock', 'owner.json')), 'its lock is never broken');
    assert.ok(fs.existsSync(path.join(B.dirs.studio, 'characters', `.cy.json.deleting-${LIVE_LOCK}-1700000000000`)), 'nor its history touched');
    assert.ok(!fs.existsSync(path.join(B.dirs.studio, 'characters', 'cy.json')));
  } finally { await B.close(); }
});
