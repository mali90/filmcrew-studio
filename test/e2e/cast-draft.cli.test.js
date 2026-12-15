// `npm run cast-draft` end to end:  new | list | show --draft | commit --draft [--hero i003 --views i005,i006] | discard --draft
//
// `commit` runs the same config-free cast-commit.js the web server runs in-process, against
// ELEMENTS_REFERENCES_DIR / PROFILES_DIR / CAST_STUDIO_DIR — all pointed at a temp dir here, so no
// test can ever write into the repo's real (proprietary, gitignored) cast folders. Its tail is
// {ok, slug, files, profile, mode}; a refusal (conflict, bad name, cap) exits 1 and writes nothing.
//
// The chain test is the whole standalone story with zero spend: cast-images (mock) → cast-profile
// (fake LLM) → cast-draft commit — and the committed profile is the one the LLM drafted.
//
// TDD (red first, leg A1-8): src/cli/cast-draft.js does not exist yet.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runCli, jsonTail } from '../helpers/cli.js';
import { mkTmp } from '../helpers/tmp.js';
import { ROOT } from '../helpers/fixtures.js';
import { pending } from '../helpers/tdd.js';
import { startFalServer } from '../helpers/fal-server.js';
import { isPng } from '../helpers/cast-fixtures.js';

const SCRIPT = 'src/cli/cast-draft.js';
const READY = ['src/cli/cast-draft.js', 'src/cli/cast-images.js', 'src/cli/cast-profile.js'].every((f) => fs.existsSync(path.join(ROOT, f)));
const P = pending(READY, 'A1-8: src/cli/cast-draft.js (+ cast-images.js, cast-profile.js for the chain)');

const fal = await startFalServer();
const FAKE = path.join(ROOT, 'test/helpers/fake-llm.mjs');
fs.chmodSync(FAKE, 0o755);
const { dir: TMP, cleanup } = mkTmp('cast-draft-cli');
const STUDIO = path.join(TMP, 'studio');
const REFS = path.join(TMP, 'refs');
const PROFILES = path.join(TMP, 'profiles');
fs.mkdirSync(REFS, { recursive: true });
fs.mkdirSync(PROFILES, { recursive: true });
test.after(async () => { await fal.close(); cleanup(); });

const env = (extra = {}) => ({
  FAL_BASE_URL: fal.baseUrl, FAL_KEY: 'fal-test', FAL_UPLOAD_MODE: 'data-uri', FAL_MAX_RETRIES: '2', FAL_RETRY_BACKOFF_MS: '1',
  SEGMIND_API_KEY: '', CAST_STUDIO_DIR: STUDIO, CAST_IMAGE_TIMEOUT_MS: '20000', CACHE_DIR: path.join(TMP, 'cache'), IMAGE_MODEL: '',
  ELEMENTS_REFERENCES_DIR: REFS, PROFILES_DIR: PROFILES,
  LLM_PROVIDER: 'claude', LLM_TRANSPORT: 'cli', LLM_CLI_BIN: FAKE, LLM_MODEL: 'fake',
  ...extra,
});
const draftDirOf = (id) => path.join(STUDIO, 'drafts', id);
const readDraft = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'draft.json'), 'utf8'));
const fileName = (f) => path.basename(typeof f === 'string' ? f : (f.to ?? f.file));
const refsFor = (slug) => fs.readdirSync(REFS).filter((f) => f.startsWith(`${slug}-`)).sort();

const COMMIT_TAIL_KEYS = ['ok', 'slug', 'files', 'profile', 'mode'];
const listing = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);

/**
 * A draft whose looks are seeded straight onto disk (solidPng, marked done) — no CLI, no mock: the
 * commit tests need images, not the path that made them.
 */
async function seededDraft(name, count = 2) {
  const cd = await import('../../src/lib/cast-draft.js');
  const { solidPng } = await import('../helpers/png.js');
  const now = new Date().toISOString();
  const model = 'gpt-image-2.6-sunburst@fal';
  const { draft, draftDir } = await cd.createDraft(STUDIO, { kind: 'scratch', brief: { name, description: `${name}, a lighthouse keeper`, look: '', style: '3d-animated' }, model, now });
  const images = [];
  for (let k = 1; k <= count; k += 1) {
    const id = `i${String(k).padStart(3, '0')}`;
    fs.writeFileSync(path.join(draftDir, 'images', `${id}.png`), solidPng(8, 8, [k * 40, 90, 200]));
    images.push({
      id, batchId: null, role: 'look', view: null, parentId: null, file: `images/${id}.png`, prompt: 'seeded', status: 'done', error: null,
      provenance: { source: 'generated', origin: null, model, provider: 'fal', target: 't', requestId: `req_seed_${k}`, seed: null, width: 8, height: 8, sha256: null, submits: 1, submittedAt: now, completedAt: now, estUsd: null, billedUsd: null },
    });
  }
  await cd.writeDraft(draftDir, { ...draft, seq: { ...draft.seq, image: count }, images });
  return { id: draft.id, dir: draftDir };
}

/** A draft with `count` done looks, made by the real cast-images CLI against the mock. */
async function draftWithLooks(name, count = 2) {
  const r = await runCli('src/cli/cast-images.js', ['--new', '--name', name, '--description', `${name}, a night-shift baker`, '--model', 'gpt-image-2.6-sunburst@fal', '--count', String(count)], { env: env() });
  assert.equal(r.code, 0, r.stderr);
  const tail = jsonTail(r.stdout);
  return { id: tail.draftId, dir: draftDirOf(tail.draftId) };
}

test('new → a draft.json under CAST_STUDIO_DIR; show prints it', P, async () => {
  const { code, stdout, stderr } = await runCli(SCRIPT, ['new', '--name', 'Pip', '--description', 'A retired robot who tends a rooftop garden', '--look', 'copper plating', '--style', 'claymation'], { env: env() });
  assert.equal(code, 0, stderr);
  const tail = jsonTail(stdout);
  assert.equal(tail.ok, true);
  assert.ok(tail.draftId);
  const d = readDraft(draftDirOf(tail.draftId));
  assert.equal(d.status, 'open');
  assert.deepEqual(d.brief, { name: 'Pip', description: 'A retired robot who tends a rooftop garden', look: 'copper plating', style: 'claymation' });
  assert.equal(d.model, 'gpt-image-2.6-sunburst@fal', 'auto by key: a fal key → the fal default');

  const show = await runCli(SCRIPT, ['show', '--draft', draftDirOf(tail.draftId)], { env: env() });
  assert.equal(show.code, 0, show.stderr);
  assert.equal(jsonTail(show.stdout).draft.id, tail.draftId);
});

test('new needs no key and sends nothing', P, async () => {
  const before = fal.requests.length;
  const { code, stdout, stderr } = await runCli(SCRIPT, ['new', '--name', 'Quill', '--description', 'A lighthouse cat'], { env: env({ FAL_KEY: '', SEGMIND_API_KEY: '' }) });
  assert.equal(code, 0, stderr);
  const d = readDraft(draftDirOf(jsonTail(stdout).draftId));
  assert.equal(d.status, 'open');
  assert.equal(d.model, 'gpt-image-2.6-sunburst@fal', 'with no key at all, the recommended default');
  assert.equal(fal.requests.length, before, 'no request of any kind');
});

test('new refuses a bad brief (exit 1, no draft written)', P, async () => {
  const before = fs.existsSync(path.join(STUDIO, 'drafts')) ? fs.readdirSync(path.join(STUDIO, 'drafts')).length : 0;
  for (const args of [['new', '--name', 'Pip'], ['new', '--description', 'x', '--style', 'pixar'], ['new', '--description', 'x', '--model', 'dall-e@fal']]) {
    const { code } = await runCli(SCRIPT, args, { env: env() });
    assert.equal(code, 1, args.join(' '));
  }
  const after = fs.existsSync(path.join(STUDIO, 'drafts')) ? fs.readdirSync(path.join(STUDIO, 'drafts')).length : 0;
  assert.equal(after, before);
});

test('the whole standalone story: images → views → profile (fake LLM) → commit; commit again changes nothing', P, async () => {
  const { id, dir } = await draftWithLooks('Bea', 2);
  const views = await runCli('src/cli/cast-images.js', ['--draft', dir, '--views', 'three-quarter', '--hero', 'i001'], { env: env() });
  assert.equal(views.code, 0, views.stderr);
  const prof = await runCli('src/cli/cast-profile.js', ['--draft', dir], { env: env() });
  assert.equal(prof.code, 0, prof.stderr);

  const { code, stdout, stderr } = await runCli(SCRIPT, ['commit', '--draft', dir, '--hero', 'i001', '--views', 'i003'], { env: env() });
  assert.equal(code, 0, stderr);
  const tail = jsonTail(stdout);
  assert.equal(tail.ok, true);
  assert.equal(tail.slug, 'bea');
  assert.equal(tail.mode, 'create');
  assert.deepEqual(tail.files.map(fileName), ['bea-01.png', 'bea-02.png']);
  assert.ok(tail.profile);

  assert.deepEqual(refsFor('bea'), ['bea-01.png', 'bea-01.txt', 'bea-02.png', 'bea-02.txt']);
  for (const f of ['bea-01.png', 'bea-02.png']) assert.ok(isPng(fs.readFileSync(path.join(REFS, f))), `${f} is a PNG`);
  assert.match(fs.readFileSync(path.join(PROFILES, 'bea.md'), 'utf8'), /fake-llm cast profile/, 'the LLM\'s draft became the profile');
  assert.ok(fs.existsSync(path.join(STUDIO, 'characters', 'bea.json')));
  const d = readDraft(dir);
  assert.equal(d.status, 'committed');
  assert.equal(d.selection.hero, 'i001');
  assert.deepEqual(d.selection.views, ['i003']);

  const again = await runCli(SCRIPT, ['commit', '--draft', dir], { env: env() });
  assert.equal(again.code, 0, again.stderr);
  assert.equal(jsonTail(again.stdout).slug, 'bea');
  assert.deepEqual(refsFor('bea'), ['bea-01.png', 'bea-01.txt', 'bea-02.png', 'bea-02.txt'], 'idempotent: no new files');

  const list = await runCli(SCRIPT, ['list'], { env: env() });
  assert.equal(list.code, 0, list.stderr);
  assert.ok(jsonTail(list.stdout).drafts.some((x) => x.id === id), 'list includes the draft');
});

test('a view of the chosen look joins the set on whichever draft.json write first holds it — cast-images\' own, or the commit\'s — and a commit without flags saves it', P, async () => {
  const cd = await import('../../src/lib/cast-draft.js');
  const { imageCapsFor } = await import('../../src/lib/image-models.js');
  const { dir } = await draftWithLooks('Joan', 1);
  const looks = await cd.readDraft(dir);
  await cd.writeDraft(dir, { ...looks, selection: cd.setSelection(looks, { hero: 'i001', views: [] }) }); // the look is chosen in the web app
  const drawn = await runCli('src/cli/cast-images.js', ['--draft', dir, '--views', 'profile', '--hero', 'i001'], { env: env() });
  assert.equal(drawn.code, 0, drawn.stderr);
  assert.deepEqual(readDraft(dir).selection, { hero: 'i001', views: ['i002'], descriptions: {} });

  // Another one drawn for the web app, whose server stopped before it could fold it in.
  const d = await cd.readDraft(dir);
  const { request, draftPatch } = cd.planBatch(d, { kind: 'views', heroId: 'i001', views: [{ view: 'three-quarter' }] }, { caps: imageCapsFor(d.model), prices: {} });
  await cd.writeRequest(dir, request);
  await cd.writeDraft(dir, { ...d, ...draftPatch });
  const web = await runCli('src/cli/cast-images.js', ['--draft', dir, '--batch', request.batchId], { env: env() });
  assert.equal(web.code, 0, web.stderr);
  assert.deepEqual(readDraft(dir).selection.views, ['i002'], '--batch never writes draft.json');

  const { code, stdout, stderr } = await runCli(SCRIPT, ['commit', '--draft', dir], { env: env() });
  assert.equal(code, 0, stderr);
  assert.deepEqual(jsonTail(stdout).files.map((f) => [fileName(f), f.imageId]), [['joan-01.png', 'i001'], ['joan-02.png', 'i003'], ['joan-03.png', 'i002']], 'in send order');
  assert.deepEqual(readDraft(dir).selection.views, ['i003', 'i002']);
});

test('commit on a seeded draft: <slug>-01/-02 + sidecars, the profile, the character file; a repeat prints the same tail', P, async () => {
  const { id, dir } = await seededDraft('Kit', 2);
  const before = fal.requests.length;
  const { code, stdout, stderr } = await runCli(SCRIPT, ['commit', '--draft', dir, '--hero', 'i001', '--views', 'i002'], { env: env() });
  assert.equal(code, 0, stderr);
  const tail = jsonTail(stdout);
  assert.deepEqual(Object.keys(tail).sort(), [...COMMIT_TAIL_KEYS].sort(), 'exactly {ok, slug, files, profile, mode}');
  assert.equal(tail.ok, true);
  assert.equal(tail.slug, 'kit');
  assert.equal(tail.mode, 'create');
  assert.deepEqual(tail.files.map(fileName), ['kit-01.png', 'kit-02.png'], 'the hero is -01, then the views in order');
  assert.equal(path.basename(tail.profile), 'kit.md');

  assert.deepEqual(refsFor('kit'), ['kit-01.png', 'kit-01.txt', 'kit-02.png', 'kit-02.txt']);
  assert.deepEqual(fs.readFileSync(path.join(REFS, 'kit-01.png')), fs.readFileSync(path.join(dir, 'images', 'i001.png')), 'the hero, byte for byte');
  assert.deepEqual(fs.readFileSync(path.join(REFS, 'kit-02.png')), fs.readFileSync(path.join(dir, 'images', 'i002.png')));
  for (const f of ['kit-01.txt', 'kit-02.txt']) {
    const side = fs.readFileSync(path.join(REFS, f), 'utf8');
    assert.match(side, /^Kit\b/, `${f} names the character`);
    assert.equal(side.trimEnd().split('\n').length, 1, `${f} is one line`);
  }
  assert.match(fs.readFileSync(path.join(PROFILES, 'kit.md'), 'utf8'), /^# Kit\n/, 'no profile draft → the Wren-style template');
  const meta = JSON.parse(fs.readFileSync(path.join(STUDIO, 'characters', 'kit.json'), 'utf8'));
  assert.deepEqual(meta.refs.map((r) => r.file), ['kit-01.png', 'kit-02.png']);
  assert.deepEqual(meta.draftIds, [id]);
  assert.equal(readDraft(dir).status, 'committed');
  assert.equal(fal.requests.length, before, 'a commit is file-only');

  const again = await runCli(SCRIPT, ['commit', '--draft', dir], { env: env() });
  assert.equal(again.code, 0, again.stderr);
  assert.deepEqual(jsonTail(again.stdout), tail, 'a repeat commit prints the same tail');
  assert.deepEqual(refsFor('kit'), ['kit-01.png', 'kit-01.txt', 'kit-02.png', 'kit-02.txt'], 'and writes nothing new');
});

test('#11 prefix takeover: "Ann" beside Ann Marie\'s references → exit 1, the file named, nothing written', P, async () => {
  fs.writeFileSync(path.join(PROFILES, 'ann-marie.md'), '# Ann Marie\n');
  const { solidPng } = await import('../helpers/png.js');
  fs.writeFileSync(path.join(REFS, 'ann-marie-01.png'), solidPng(4, 4, [1, 2, 3]));
  const { dir } = await seededDraft('Ann', 1);
  const draftBytes = fs.readFileSync(path.join(dir, 'draft.json'));
  const refs0 = listing(REFS);
  const profiles0 = listing(PROFILES);
  const { code, stderr } = await runCli(SCRIPT, ['commit', '--draft', dir, '--hero', 'i001'], { env: env() });
  assert.equal(code, 1);
  assert.match(stderr, /ann-marie-01\.png/, 'the file it would claim is named');
  assert.deepEqual(listing(REFS), refs0, 'no reference written');
  assert.deepEqual(listing(PROFILES), profiles0, 'no profile written');
  assert.ok(!fs.existsSync(path.join(STUDIO, 'characters', 'ann.json')), 'no character file');
  assert.deepEqual(fs.readFileSync(path.join(dir, 'draft.json')), draftBytes, 'not even the selection is recorded');
});

test('commit refuses an existing profile (create mode): exit 1, the file named, nothing written', P, async () => {
  // The profile appears AFTER the looks were bought (cast-images refuses a taken name up front).
  const { dir } = await draftWithLooks('Zed', 1);
  fs.writeFileSync(path.join(PROFILES, 'zed.md'), '# Zed\n\nALREADY HERE\n');
  const { code, stderr } = await runCli(SCRIPT, ['commit', '--draft', dir, '--hero', 'i001'], { env: env() });
  assert.equal(code, 1);
  assert.match(stderr, /zed/i);
  assert.deepEqual(refsFor('zed'), []);
  assert.equal(fs.readFileSync(path.join(PROFILES, 'zed.md'), 'utf8'), '# Zed\n\nALREADY HERE\n');
  assert.equal(readDraft(dir).status, 'open');
});

test('commit refuses a reserved or missing name (exit 1, nothing written)', P, async () => {
  // The name is optional until save, so the reserved word is only refused here — rename by hand.
  const reserved = await draftWithLooks('Neu', 1);
  const d = readDraft(reserved.dir);
  fs.writeFileSync(path.join(reserved.dir, 'draft.json'), JSON.stringify({ ...d, brief: { ...d.brief, name: 'new' } }, null, 2));
  const r1 = await runCli(SCRIPT, ['commit', '--draft', reserved.dir, '--hero', 'i001'], { env: env() });
  assert.equal(r1.code, 1);
  assert.match(r1.stderr, /reserved|new/i);
  assert.deepEqual(refsFor('new'), []);

  const made = await runCli(SCRIPT, ['new', '--description', 'nameless'], { env: env() });
  assert.equal(made.code, 0, made.stderr);
  const r2 = await runCli(SCRIPT, ['commit', '--draft', draftDirOf(jsonTail(made.stdout).draftId)], { env: env() });
  assert.equal(r2.code, 1);
  assert.match(r2.stderr, /name/i);
});

test('discard is a soft discard: status discarded, every file kept', P, async () => {
  const { dir } = await seededDraft('Tmp', 2);
  const files0 = listing(path.join(dir, 'images'));
  const { code, stderr } = await runCli(SCRIPT, ['discard', '--draft', dir], { env: env() });
  assert.equal(code, 0, stderr);
  assert.equal(readDraft(dir).status, 'discarded');
  assert.deepEqual(listing(path.join(dir, 'images')), files0, 'the paid images stay');
  assert.deepEqual(files0, ['i001.png', 'i002.png']);

  // A discarded draft takes no new work and cannot be saved.
  const commit = await runCli(SCRIPT, ['commit', '--draft', dir, '--hero', 'i001'], { env: env() });
  assert.equal(commit.code, 1);
  assert.deepEqual(refsFor('tmp'), []);
});

test('a saved draft cannot be discarded (exit 1): it stays committed and its references stay', P, async () => {
  const { dir } = await seededDraft('Vic', 1);
  const saved = await runCli(SCRIPT, ['commit', '--draft', dir, '--hero', 'i001'], { env: env() });
  assert.equal(saved.code, 0, saved.stderr);
  const bytes = fs.readFileSync(path.join(dir, 'draft.json'));
  const { code, stderr } = await runCli(SCRIPT, ['discard', '--draft', dir], { env: env() });
  assert.equal(code, 1);
  assert.match(stderr, /committed as vic/);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'draft.json')), bytes, 'draft.json untouched');
  assert.deepEqual(refsFor('vic'), ['vic-01.png', 'vic-01.txt']);
});

test('an unknown subcommand, or no subcommand, exits 1', P, async () => {
  for (const args of [[], ['frobnicate'], ['show'], ['commit']]) {
    const { code } = await runCli(SCRIPT, args, { env: env() });
    assert.equal(code, 1, args.join(' ') || '(none)');
  }
});

// "409 jobs pending" means QUEUED or running: a batch the web app planned (no journal yet) still buys
// its images when it runs, so committing or discarding under it would strand paid work.
test('commit and discard refuse while a batch is QUEUED (exit 1, nothing written); a dead owner\'s queued batch no longer blocks', P, async () => {
  const cd = await import('../../src/lib/cast-draft.js');
  const im = await import('../../src/lib/image-models.js');
  const { dir } = await seededDraft('Ula', 1);
  const d = await cd.readDraft(dir);
  const { request, draftPatch } = cd.planBatch(d, { kind: 'more', imageId: 'i001', count: 1 }, { caps: im.imageCapsFor(d.model), prices: {} });
  await cd.writeDraft(dir, { ...d, ...draftPatch });
  await cd.writeRequest(dir, request); // queued, pid null, no journal: the server's queue owns it
  const bytes = fs.readFileSync(path.join(dir, 'draft.json'));
  const refs0 = listing(REFS);
  const profiles0 = listing(PROFILES);

  for (const args of [['commit', '--draft', dir, '--hero', 'i001'], ['discard', '--draft', dir]]) {
    const { code, stderr } = await runCli(SCRIPT, args, { env: env() });
    assert.equal(code, 1, `${args[0]}: ${stderr}`);
    assert.match(stderr, new RegExp(`${request.batchId} \\(queued\\) is still pending`), `${args[0]} names the pending batch`);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'draft.json')), bytes, `${args[0]}: draft.json untouched`);
  }
  assert.deepEqual(listing(REFS), refs0, 'no reference written');
  assert.deepEqual(listing(PROFILES), profiles0, 'no profile written');

  // The same batch recorded by a standalone run whose process is gone: it never claimed its journal,
  // so nothing was sent — the fold ends it, and discard proceeds.
  const deadPid = 2 ** 22 + 12345; // above every default pid_max (Linux 4194304, macOS 99998): never live
  const owned = await cd.readDraft(dir);
  await cd.writeDraft(dir, { ...owned, batches: owned.batches.map((b) => (b.id === request.batchId ? { ...b, pid: deadPid } : b)) });
  const { code, stderr } = await runCli(SCRIPT, ['discard', '--draft', dir], { env: env() });
  assert.equal(code, 0, stderr);
  const after = readDraft(dir);
  assert.equal(after.status, 'discarded');
  const b = after.batches.find((x) => x.id === request.batchId);
  assert.equal(b.state, 'interrupted');
  assert.equal(after.images.find((x) => x.id === request.items[0].imageId).status, 'not-sent');
  assert.equal(after.ledger.filter((r) => r.batchId === request.batchId).reduce((s, r) => s + (r.submits || 0), 0), 0, 'no charge');
});

// The web app drafts a profile with `cast-profile --server`, which holds no lock: draft.json records
// the job (queued or running) with the pid of the server that queued it. A save from here under it
// would never apply that paid LLM answer, and a discard would strand it.
test('commit and discard refuse while the web app is drafting the profile (exit 1, nothing written) — judged by the WORKER: a live child of a dead server still blocks; a dead worker no longer does', P, async () => {
  const cd = await import('../../src/lib/cast-draft.js');
  const { dir } = await seededDraft('Wes', 1);
  const d = await cd.readDraft(dir);
  const pendingProfile = (serverPid) => ({ ...d, seq: { ...d.seq, profile: 1 }, profile: { ...d.profile, state: 'running', jobId: `cast:${d.id}/p1`, serverPid, error: null } });
  await cd.writeDraft(dir, pendingProfile(process.pid)); // this test process: a live server
  const bytes = fs.readFileSync(path.join(dir, 'draft.json'));
  const refs0 = listing(REFS);
  const profiles0 = listing(PROFILES);
  for (const args of [['commit', '--draft', dir, '--hero', 'i001'], ['discard', '--draft', dir]]) {
    const { code, stderr } = await runCli(SCRIPT, args, { env: env() });
    assert.equal(code, 1, `${args[0]}: ${stderr}`);
    assert.match(stderr, /profile draft is still being written for this draft in the web app/, `${args[0]} says why`);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'draft.json')), bytes, `${args[0]}: draft.json untouched`);
  }
  assert.deepEqual(listing(REFS), refs0, 'no reference written');
  assert.deepEqual(listing(PROFILES), profiles0, 'no profile written');

  // The server that queued it is gone — but its CHILD outlived it and is still calling the LLM: the
  // job's journal names a live worker (this test process stands in for it). Its answer may still
  // land, so the save and the discard still wait — the queuing server's pid says nothing about it.
  const DEAD = 2 ** 22 + 12345;
  await cd.writeDraft(dir, pendingProfile(DEAD));
  const journal = path.join(dir, 'profile', 'p1.journal.json');
  fs.mkdirSync(path.dirname(journal), { recursive: true });
  const claim = (pid, state = 'running') => fs.writeFileSync(journal, `${JSON.stringify({ v: 1, jobId: `cast:${d.id}/p1`, draftId: d.id, pid, state, startedAt: new Date().toISOString(), endedAt: null })}\n`);
  claim(process.pid);
  const bytes2 = fs.readFileSync(path.join(dir, 'draft.json'));
  for (const args of [['commit', '--draft', dir, '--hero', 'i001'], ['discard', '--draft', dir]]) {
    const { code, stderr } = await runCli(SCRIPT, args, { env: env() });
    assert.equal(code, 1, `${args[0]}: ${stderr}`);
    assert.match(stderr, /profile draft is still being written/, `${args[0]}: the live worker blocks it`);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'draft.json')), bytes2, `${args[0]}: draft.json untouched`);
  }
  // …and the worker gone too (claimed, never ended): nobody will write or record that job any more.
  claim(DEAD);
  const { code, stderr } = await runCli(SCRIPT, ['commit', '--draft', dir, '--hero', 'i001'], { env: env() });
  assert.equal(code, 0, stderr);
  assert.ok(fs.existsSync(path.join(PROFILES, 'wes.md')));
  assert.equal(readDraft(dir).status, 'committed');
});

// A web redraft over the person's edit: the worker wrote its answer and ended its journal `done`, but
// the server stopped before recording it — and it is the server that sets the replaced edit aside. A
// save from here would read the old profile/edited.md first and save THAT, not the paid answer. So
// the save (and the discard) wait until the web app records it; a job that stopped on an error, whose
// answer there is none of, blocks nothing — the edit is the profile.
test('commit and discard refuse while a FINISHED web profile draft is not recorded yet (the save would write the replaced edit); a failed one blocks nothing', P, async () => {
  const cd = await import('../../src/lib/cast-draft.js');
  const { dir } = await seededDraft('Una', 1);
  const d = await cd.readDraft(dir);
  const DEAD = 2 ** 22 + 12345;
  fs.writeFileSync(path.join(dir, 'profile', 'edited.md'), '# Una\n\nThe edit the redraft replaced.\n');
  fs.writeFileSync(path.join(dir, 'profile', 'draft-1.md'), '# Una\n\nThe paid LLM answer.\n');
  await cd.writeDraft(dir, { ...d, seq: { ...d.seq, profile: 1 }, profile: { ...d.profile, state: 'running', jobId: `cast:${d.id}/p1`, file: 'profile/edited.md', serverPid: DEAD, pid: DEAD, error: null } });
  const journal = (state, extra = {}) => fs.writeFileSync(path.join(dir, 'profile', 'p1.journal.json'), `${JSON.stringify({ v: 1, jobId: `cast:${d.id}/p1`, draftId: d.id, pid: DEAD, state, startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), ...extra })}\n`);
  journal('done', { file: 'profile/draft-1.md', provider: 'claude', model: 'fake' });
  const bytes = fs.readFileSync(path.join(dir, 'draft.json'));
  const profiles0 = listing(PROFILES);
  for (const args of [['commit', '--draft', dir, '--hero', 'i001'], ['discard', '--draft', dir]]) {
    const { code, stderr } = await runCli(SCRIPT, args, { env: env() });
    assert.equal(code, 1, `${args[0]}: ${stderr}`);
    assert.match(stderr, /has not recorded it yet/, `${args[0]} says why`);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'draft.json')), bytes, `${args[0]}: draft.json untouched`);
  }
  assert.deepEqual(listing(PROFILES), profiles0, 'the replaced edit was not saved as the profile');

  // A record that cannot be read says nothing about whether the job still drafts: refused too.
  fs.writeFileSync(path.join(dir, 'profile', 'p1.journal.json'), '{"state":"do');
  for (const args of [['commit', '--draft', dir, '--hero', 'i001'], ['discard', '--draft', dir]]) {
    const { code, stderr } = await runCli(SCRIPT, args, { env: env() });
    assert.equal(code, 1, `${args[0]}: ${stderr}`);
    assert.match(stderr, /cannot be read/, `${args[0]} says why`);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'draft.json')), bytes, `${args[0]}: draft.json untouched`);
  }

  // The job stopped on an error instead: there is no answer to apply, and the edit IS the profile.
  journal('failed', { error: 'claude refused to answer' });
  const { code, stderr } = await runCli(SCRIPT, ['commit', '--draft', dir, '--hero', 'i001'], { env: env() });
  assert.equal(code, 0, stderr);
  assert.match(fs.readFileSync(path.join(PROFILES, 'una.md'), 'utf8'), /The edit the redraft replaced/);
});

test('an option this CLI does not read (`--hero=i002`, a stray word) → exit 1, nothing written — the stored selection is never saved in its place', P, async () => {
  const { dir } = await seededDraft('Opt', 2);
  const bytes = fs.readFileSync(path.join(dir, 'draft.json'));
  const refs0 = listing(REFS);
  for (const args of [['commit', '--draft', dir, '--hero=i002'], ['commit', 'now', '--draft', dir]]) {
    const { code, stderr } = await runCli(SCRIPT, args, { env: env() });
    assert.equal(code, 1, args.join(' '));
    assert.match(stderr, /unknown option|unexpected argument/, args.join(' '));
    assert.deepEqual(fs.readFileSync(path.join(dir, 'draft.json')), bytes, `${args.join(' ')}: draft.json untouched`);
    assert.deepEqual(listing(REFS), refs0, `${args.join(' ')}: no reference written`);
  }
});

// Each selection flag overrides its own half: a save cannot be repeated to add views it dropped.
test('commit --hero <id> without --views keeps the views the draft stores', P, async () => {
  const { dir } = await seededDraft('Pip', 3);
  const cd = await import('../../src/lib/cast-draft.js');
  const d = await cd.readDraft(dir);
  await cd.writeDraft(dir, { ...d, selection: cd.setSelection(d, { hero: 'i001', views: ['i002'] }) });
  const { code, stdout, stderr } = await runCli(SCRIPT, ['commit', '--draft', dir, '--hero', 'i003'], { env: env() });
  assert.equal(code, 0, stderr);
  assert.deepEqual(jsonTail(stdout).files.map(fileName), ['pip-01.png', 'pip-02.png'], 'the new hero, then the stored view');
  assert.deepEqual(fs.readFileSync(path.join(REFS, 'pip-01.png')), fs.readFileSync(path.join(dir, 'images', 'i003.png')), '-01 is the hero given');
  assert.deepEqual(fs.readFileSync(path.join(REFS, 'pip-02.png')), fs.readFileSync(path.join(dir, 'images', 'i002.png')), '-02 is the view that was stored');
});
