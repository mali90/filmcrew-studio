// `npm run cast-images` end to end — a real child process against the fal and Segmind mocks.
//
//   web mode    --draft <dir> --batch <bid>       executes the server-written request file; NEVER
//                                                 writes draft.json (the server folds the journal)
//   standalone  --new --name … --description … [--look …] [--style 3d-animated] [--model …] [--count 4]
//               --draft <dir|id> --looks [--count 4]
//               --draft <dir> --views three-quarter,profile,full-body --hero i003
//               --draft <dir> --edit i003 --instruction "…"
//               --draft <dir> --more i003 --count 2
//               (standalone runs plan the batch, run it, and fold the journal into draft.json — there
//                is no server; prices are an EMPTY table, so estimates are unknown and a cost the
//                provider returns is adopted)
//
// stdout ends with the JSON tail {ok, draftId, batchId, state, images:[…], submits, estUsd, billedUsd,
// journal}. Exit 0 whenever the batch reached an end — even if every image failed (the job manager
// reads the tail only on exit 0, and per-image outcomes live in the journal). Exit 1 only BEFORE any
// submit: bad args, a missing key. The protocol lines go to stderr at ANY LOG_LEVEL (runCli runs at
// LOG_LEVEL=error) — they are the job manager's progress feed, not log chatter.
//
// TDD (red first, leg A1-8): src/cli/cast-images.js does not exist yet.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { runCli, jsonTail } from '../helpers/cli.js';
import { mkTmp } from '../helpers/tmp.js';
import { ROOT } from '../helpers/fixtures.js';
import { pending } from '../helpers/tdd.js';
import { startFalServer } from '../helpers/fal-server.js';
import { startSegmindServer } from '../helpers/segmind-server.js';
import { PRICES, makeBatch, protocolLines, LINE, isPng, falPosts, sgPosts, allPosts } from '../helpers/cast-fixtures.js';

const SCRIPT = 'src/cli/cast-images.js';
const P = pending(fs.existsSync(path.join(ROOT, SCRIPT)), `A1-8: ${SCRIPT}`);

const fal = await startFalServer();
const sg = await startSegmindServer();
const { dir: TMP, cleanup } = mkTmp('cast-images-cli');
const STUDIO = path.join(TMP, 'studio');
test.after(async () => { await fal.close(); await sg.close(); cleanup(); });
test.afterEach(() => { for (const k of ['imageRefusal', 'imageCost', 'imageStatusFail', 'imageStatusPending', 'imageSubmitHang', 'imageDelayMs']) delete fal.opts[k]; });

const T2I = 'openai/gpt-image-2.6/sunburst/text-to-image';
const EDIT = 'openai/gpt-image-2.6/sunburst/edit';
const env = (extra = {}) => ({
  FAL_BASE_URL: fal.baseUrl, FAL_KEY: 'fal-test', FAL_UPLOAD_MODE: 'data-uri', FAL_MAX_RETRIES: '2', FAL_RETRY_BACKOFF_MS: '1',
  FAL_STORAGE_INITIATE_URL: `${fal.baseUrl}/storage/upload/initiate`,
  SEGMIND_BASE_URL: sg.baseUrl, SEGMIND_API_KEY: '', SEGMIND_UPLOAD_MODE: 'data-uri', SEGMIND_MAX_RETRIES: '2', SEGMIND_RETRY_BACKOFF_MS: '1',
  CAST_STUDIO_DIR: STUDIO, CAST_IMAGE_TIMEOUT_MS: '20000', CACHE_DIR: path.join(TMP, 'cache'), IMAGE_MODEL: '',
  ELEMENTS_REFERENCES_DIR: path.join(TMP, 'refs'), PROFILES_DIR: path.join(TMP, 'profiles'),
  ...extra,
});
const NEW = ['--new', '--name', 'Bea', '--description', 'A night-shift baker who sings to her dough', '--look', 'short silver hair, round glasses'];
const draftDirOf = (tail) => path.join(STUDIO, 'drafts', tail.draftId);
const readDraft = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'draft.json'), 'utf8'));
const sumSubmits = (d, bid) => d.ledger.filter((r) => r.batchId === bid).reduce((s, r) => s + (r.submits || 0), 0);
const repoDrafts = () => { try { return fs.readdirSync(path.join(ROOT, 'elements/studio/drafts')).length; } catch { return 0; } };
const studioDrafts = () => { try { return fs.readdirSync(path.join(STUDIO, 'drafts')).sort(); } catch { return []; } };
const TAIL_KEYS = ['ok', 'draftId', 'batchId', 'state', 'images', 'submits', 'estUsd', 'billedUsd', 'journal'];
// `submits`, `statusUrl`, `responseUrl` (leg A2): the tail is the only record when the journal could not
// be written to the end — an image never sent (0) must not be counted as possibly billed, and an
// accepted one must stay retrievable by its own receipt.
const TAIL_IMAGE_KEYS = ['imageId', 'status', 'file', 'requestId', 'statusUrl', 'responseUrl', 'submits', 'estUsd', 'billedUsd', 'error'];

test('a queued web profile prevents a standalone image order from changing the reviewed style', P, async () => {
  const cd = await import('../../src/lib/cast-draft.js');
  const { draft, draftDir } = await cd.createDraft(STUDIO, {
    kind: 'scratch', brief: { name: 'Pip', description: 'A gardener', style: 'anime' }, model: 'gpt-image-2.6-sunburst@fal',
  });
  await cd.writeDraft(draftDir, { ...draft, profile: { ...draft.profile, state: 'queued', jobId: `cast:${draft.id}/p1`, serverPid: process.pid } });
  const initial = readDraft(draftDir);
  const before = allPosts(fal).length;
  const follow = (style) => runCli(SCRIPT, ['--draft', draftDir, '--looks', '--count', '1', '--style', style], { env: env() });
  const blocked = await follow('chibi');
  assert.equal(allPosts(fal).length, before);
  assert.equal(blocked.code, 1);
  assert.match(blocked.stderr, /profile draft is still being written/);
  assert.deepEqual(readDraft(draftDir), initial);
  assert.deepEqual(fs.readdirSync(path.join(draftDir, 'batches')), []);
  const unchanged = await follow('anime');
  assert.equal(unchanged.code, 0, unchanged.stderr);
  assert.equal(allPosts(fal).length, before + 1);
});

test('--new with every default: 4 looks on the fal default, exactly the A.3 tail, ▶/◆ lines, one ledger row, an honest unknown price', P, async () => {
  const before = falPosts(fal, T2I).length;
  const { code, stdout, stderr } = await runCli(SCRIPT, NEW, { env: env({ LOG_LEVEL: 'info' }) });
  assert.equal(code, 0, stderr);
  assert.equal(falPosts(fal, T2I).length - before, 4, 'the default is 4 looks, one POST each');

  const tail = jsonTail(stdout);
  assert.deepEqual(Object.keys(tail).sort(), [...TAIL_KEYS].sort(), 'exactly the A.3 tail');
  for (const x of tail.images) assert.deepEqual(Object.keys(x).sort(), [...TAIL_IMAGE_KEYS].sort());
  assert.deepEqual(tail.images.map((x) => [x.imageId, x.status, x.file]), ['i001', 'i002', 'i003', 'i004'].map((id) => [id, 'done', `images/${id}.png`]));
  assert.equal(tail.state, 'done');
  assert.equal(tail.submits, 4);
  assert.equal(tail.estUsd, null, 'no price table in the standalone CLI: unknown, never 0');
  const dir = draftDirOf(tail);
  for (const x of tail.images) assert.ok(isPng(fs.readFileSync(path.join(dir, x.file))), `${x.file} is under the tmp CAST_STUDIO_DIR`);

  const d = readDraft(dir);
  assert.equal(d.model, 'gpt-image-2.6-sunburst@fal', 'auto by key: a fal key → the fal default');
  assert.equal(d.brief.style, '3d-animated', 'no --style → the recommended preset');
  assert.deepEqual(d.images.map((x) => x.status), ['done', 'done', 'done', 'done']);
  assert.equal(d.batches[0].state, 'done');
  assert.equal(d.ledger.length, 1, 'one ledger row for the batch');
  assert.equal(d.ledger[0].submits, 4);
  assert.equal(d.ledger[0].estUsd, null, 'the ledger keeps the unknown as null too');

  const lines = protocolLines(stderr);
  assert.ok(lines.includes('▶ Cast batch b001 — 4 × gpt-image-2.6-sunburst@fal (looks)'), 'the batch header');
  assert.ok(lines.includes('◆ cast b001/i001 done images/i001.png'));
  assert.match(stderr, /no rate on file/, 'an unknown price is said as such');
  assert.doesNotMatch(stderr, /\bfree\b/i, 'paid images are never called free');
});

test('--new on fal: two looks, the JSON tail, a folded draft.json, protocol lines at LOG_LEVEL=error', P, async () => {
  const before = falPosts(fal, T2I).length;
  const repoBefore = repoDrafts();
  const { code, stdout, stderr } = await runCli(SCRIPT, [...NEW, '--style', 'anime', '--model', 'gpt-image-2.6-sunburst@fal', '--count', '2'], { env: env() });
  assert.equal(code, 0, stderr);
  assert.equal(falPosts(fal, T2I).length - before, 2, 'one POST per image');

  const tail = jsonTail(stdout);
  assert.ok(tail, 'a JSON tail on stdout');
  assert.equal(tail.ok, true);
  assert.ok(tail.draftId);
  assert.equal(tail.batchId, 'b001');
  assert.equal(tail.state, 'done');
  assert.equal(tail.submits, 2);
  assert.equal(tail.estUsd, null, 'the standalone CLI has no price table — unknown, never 0');
  assert.equal(tail.billedUsd, null, 'GPT Image on fal reports no cost');
  const dir = draftDirOf(tail);
  assert.ok(fs.existsSync(path.resolve(dir, tail.journal)), 'the journal path resolves');
  assert.equal(tail.images.length, 2);
  for (const x of tail.images) {
    for (const k of ['imageId', 'status', 'file', 'requestId', 'estUsd', 'billedUsd', 'error']) assert.ok(k in x, `tail image carries ${k}`);
    assert.equal(x.status, 'done');
    assert.equal(x.estUsd, null);
    assert.ok(isPng(fs.readFileSync(path.join(dir, x.file))));
  }

  const d = readDraft(dir);
  assert.equal(d.brief.style, 'anime');
  assert.equal(d.model, 'gpt-image-2.6-sunburst@fal');
  assert.deepEqual(d.images.map((x) => x.status), ['done', 'done'], 'standalone: the journal is folded into draft.json');
  assert.equal(d.batches[0].state, 'done');
  assert.equal(sumSubmits(d, 'b001'), 2);

  const lines = protocolLines(stderr);
  assert.ok(lines.some((l) => LINE.header.test(l) && l.includes('b001 — 2 ×') && l.endsWith('(looks)')), 'the batch header');
  for (const id of ['i001', 'i002']) {
    assert.ok(lines.some((l) => LINE.submitted.test(l) && l.includes(`b001/${id} submitted`)), `${id} submitted`);
    assert.ok(lines.includes(`◆ cast b001/${id} done images/${id}.png`), `${id} done`);
  }
  assert.equal(repoDrafts(), repoBefore, 'nothing was written under the repo\'s own elements/studio');
});

test('follow-ups on a standalone draft: --views from the hero, --edit, --more', P, async () => {
  const first = jsonTail((await runCli(SCRIPT, [...NEW, '--model', 'gpt-image-2.6-sunburst@fal', '--count', '1'], { env: env() })).stdout);
  assert.equal(first?.state, 'done');
  const dir = draftDirOf(first);

  let before = falPosts(fal, EDIT).length;
  const views = await runCli(SCRIPT, ['--draft', dir, '--views', 'three-quarter,full-body', '--hero', 'i001'], { env: env() });
  assert.equal(views.code, 0, views.stderr);
  const vt = jsonTail(views.stdout);
  assert.equal(vt.batchId, 'b002');
  assert.equal(vt.state, 'done');
  assert.equal(falPosts(fal, EDIT).length - before, 2, 'one edit POST per view');
  const d = readDraft(dir);
  assert.deepEqual(d.images.filter((x) => x.role === 'view').map((x) => [x.view, x.parentId, x.status]), [['three-quarter', 'i001', 'done'], ['full-body', 'i001', 'done']]);

  before = falPosts(fal, EDIT).length;
  const edit = await runCli(SCRIPT, ['--draft', dir, '--edit', 'i001', '--instruction', 'make the apron blue'], { env: env() });
  assert.equal(edit.code, 0, edit.stderr);
  assert.equal(jsonTail(edit.stdout).batchId, 'b003');
  assert.equal(falPosts(fal, EDIT).length - before, 1);
  const editArgs = JSON.parse(falPosts(fal, EDIT).at(-1).body);
  assert.match(editArgs.prompt, /make the apron blue/);
  assert.equal(editArgs.image_urls.length, 1, 'the one image being edited');
  assert.match(editArgs.image_urls[0], /^data:image\/png;base64,/, 'FAL_UPLOAD_MODE=data-uri: the draft image travels inline');

  before = falPosts(fal, EDIT).length;
  const more = await runCli(SCRIPT, ['--draft', dir, '--more', 'i001', '--count', '2'], { env: env() });
  assert.equal(more.code, 0, more.stderr);
  assert.equal(jsonTail(more.stdout).batchId, 'b004');
  assert.equal(falPosts(fal, EDIT).length - before, 2);
});

test('--looks on a draft that has none yet (e.g. from `cast-draft new`), addressed by its bare id', P, async () => {
  const cd = await import('../../src/lib/cast-draft.js');
  const { draft, draftDir } = await cd.createDraft(STUDIO, { kind: 'scratch', brief: { name: 'Pip', description: 'A rooftop gardener robot', look: '', style: 'claymation' }, model: 'gpt-image-2.6-sunburst@fal', now: new Date().toISOString() });
  const before = falPosts(fal, T2I).length;
  const { code, stdout, stderr } = await runCli(SCRIPT, ['--draft', draft.id, '--looks', '--count', '2'], { env: env() });
  assert.equal(code, 0, stderr);
  assert.equal(falPosts(fal, T2I).length - before, 2);
  const tail = jsonTail(stdout);
  assert.equal(tail.draftId, draft.id);
  assert.equal(tail.batchId, 'b001');
  assert.equal(tail.state, 'done');
  assert.deepEqual(readDraft(draftDir).images.map((x) => [x.id, x.role, x.status]), [['i001', 'look', 'done'], ['i002', 'look', 'done']]);
});

test('web mode (--draft --batch): runs the server-written request and leaves draft.json byte-identical', P, async () => {
  const { draftDir, request } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@fal', body: { kind: 'looks', count: 1 }, prices: {} });
  const draftBytes = fs.readFileSync(path.join(draftDir, 'draft.json'));
  const before = falPosts(fal, T2I).length;
  const { code, stdout, stderr } = await runCli(SCRIPT, ['--draft', draftDir, '--batch', request.batchId], { env: env() });
  assert.equal(code, 0, stderr);
  assert.equal(jsonTail(stdout).state, 'done');
  assert.equal(falPosts(fal, T2I).length - before, 1);
  assert.deepEqual(fs.readFileSync(path.join(draftDir, 'draft.json')), draftBytes, 'one writer per file: the child never touches draft.json');
  assert.ok(fs.existsSync(path.join(draftDir, 'batches', `${request.batchId}.journal.json`)));
});

test('only a Segmind key → the Segmind default model; the cost Segmind reports is adopted', P, async () => {
  sg.opts.cost = 0.0555;
  const before = sgPosts(sg, 'gpt-image-2.6-sunburst').length;
  const falBefore = allPosts(fal).length;
  const { code, stdout, stderr } = await runCli(SCRIPT, [...NEW, '--count', '1'], { env: env({ FAL_KEY: '', SEGMIND_API_KEY: 'sk-test' }) });
  assert.equal(code, 0, stderr);
  assert.equal(sgPosts(sg, 'gpt-image-2.6-sunburst').length - before, 1);
  assert.equal(allPosts(fal).length - falBefore, 0, 'only the Segmind mock received a POST');
  const tail = jsonTail(stdout);
  assert.equal(readDraft(draftDirOf(tail)).model, 'gpt-image-2.6-sunburst@segmind');
  assert.equal(tail.estUsd, null);
  assert.equal(tail.billedUsd, 0.0555);
});

test('IMAGE_MODEL picks the model when --model is absent', P, async () => {
  const before = falPosts(fal, 'google/nano-banana-3').length;
  const { code, stderr } = await runCli(SCRIPT, [...NEW, '--count', '1'], { env: env({ IMAGE_MODEL: 'nano-banana-3@fal' }) });
  assert.equal(code, 0, stderr);
  assert.equal(falPosts(fal, 'google/nano-banana-3').length - before, 1);
});

test('every image refused → still exit 0 (the batch reached an end), state failed, ✕ lines', P, async () => {
  fal.opts.imageRefusal = 'nsfw';
  const { code, stdout, stderr } = await runCli(SCRIPT, [...NEW, '--model', 'gpt-image-2.6-sunburst@fal', '--count', '2'], { env: env() });
  assert.equal(code, 0, stderr);
  const tail = jsonTail(stdout);
  assert.equal(tail.state, 'failed');
  for (const x of tail.images) {
    assert.equal(x.status, 'refused');
    assert.equal(x.error.kind, 'refused');
  }
  assert.equal(protocolLines(stderr).filter((l) => /^✕ cast b001\/i00[12] refused: /.test(l)).length, 2);
});

test('--retrieve: an accepted image whose result could not be read is fetched later with GETs only', P, async () => {
  fal.opts.imageStatusFail = true; // fal took the job, then its status service went away
  const before = falPosts(fal, T2I).length;
  const first = await runCli(SCRIPT, [...NEW, '--model', 'gpt-image-2.6-sunburst@fal', '--count', '1'], { env: env() });
  assert.equal(first.code, 0, `the batch reached an end — ${first.stderr}`);
  assert.equal(falPosts(fal, T2I).length - before, 1, 'accepted once, never re-POSTed');
  const t1 = jsonTail(first.stdout);
  assert.equal(t1.state, 'failed');
  assert.equal(t1.images[0].status, 'abandoned');
  assert.ok(t1.images[0].requestId, 'abandoned WITH its request id');
  const dir = draftDirOf(t1);

  delete fal.opts.imageStatusFail;
  const posts = allPosts(fal).length;
  const again = await runCli(SCRIPT, ['--draft', dir, '--retrieve'], { env: env() });
  assert.equal(again.code, 0, again.stderr);
  assert.equal(allPosts(fal).length - posts, 0, 'ZERO POSTs — a retrieve never buys anything');
  const t2 = jsonTail(again.stdout);
  assert.equal(t2.batchId, 'b002');
  assert.equal(t2.state, 'done');
  assert.equal(t2.submits, 0);
  const d = readDraft(dir);
  const img = d.images.find((x) => x.id === 'i001');
  assert.equal(img.status, 'done');
  assert.ok(isPng(fs.readFileSync(path.join(dir, img.file))));
  assert.equal(sumSubmits(d, 'b001'), 1, 'the one submit is counted once, by the batch that sent it');
  assert.equal(sumSubmits(d, 'b002'), 0);
});

// ── exit 1, before any submit ───────────────────────────────────────────────
const counts = () => [fal.requests.length, sg.requests.length];

test('#7 no key at all → exit 1, ZERO requests at either mock, and no draft is created', P, async () => {
  const c0 = counts();
  const drafts0 = studioDrafts();
  const { code, stderr } = await runCli(SCRIPT, [...NEW, '--count', '1'], { env: env({ FAL_KEY: '', SEGMIND_API_KEY: '' }) });
  assert.equal(code, 1);
  assert.match(stderr, /FAL_KEY|SEGMIND_API_KEY/);
  assert.deepEqual(counts(), c0);
  assert.deepEqual(studioDrafts(), drafts0, 'the key is checked before anything is written');
});

test('#7 a fal model with only a Segmind key → exit 1, ZERO requests, the missing key named', P, async () => {
  const c0 = counts();
  const drafts0 = studioDrafts();
  const { code, stderr } = await runCli(SCRIPT, [...NEW, '--model', 'gpt-image-2.6-sunburst@fal', '--count', '1'], { env: env({ FAL_KEY: '', SEGMIND_API_KEY: 'sk-test' }) });
  assert.equal(code, 1);
  assert.match(stderr, /FAL_KEY/);
  assert.match(stderr, /gpt-image-2\.6-sunburst@segmind/, 'the one-flag fix is named');
  assert.deepEqual(counts(), c0);
  assert.deepEqual(studioDrafts(), drafts0);
});

test('#7 a follow-up with no key → exit 1, ZERO requests, and draft.json untouched', P, async () => {
  const first = jsonTail((await runCli(SCRIPT, [...NEW, '--model', 'gpt-image-2.6-sunburst@fal', '--count', '1'], { env: env() })).stdout);
  const dir = draftDirOf(first);
  const bytes = fs.readFileSync(path.join(dir, 'draft.json'));
  const c0 = counts();
  const { code, stderr } = await runCli(SCRIPT, ['--draft', dir, '--edit', 'i001', '--instruction', 'blue apron'], { env: env({ FAL_KEY: '' }) });
  assert.equal(code, 1);
  assert.match(stderr, /FAL_KEY/);
  assert.deepEqual(counts(), c0);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'draft.json')), bytes, 'no batch was recorded');
  assert.deepEqual(fs.readdirSync(path.join(dir, 'batches')).filter((f) => f.startsWith('b002')), [], 'no request file was written');
});

test('bad arguments → exit 1 and ZERO requests', P, async () => {
  for (const args of [
    ['--new', '--name', 'Bea'], // no description
    [...NEW, '--model', 'dall-e@fal'],
    [...NEW, '--style', 'pixar'],
    [...NEW, '--count', '9'],
    ['--draft', path.join(TMP, 'no-such-draft'), '--batch', 'b001'],
    ['--draft', path.join(TMP, 'no-such-draft'), '--views', 'profile', '--hero', 'i001'],
    [],
  ]) {
    const c0 = counts();
    const drafts0 = studioDrafts();
    const { code, stderr } = await runCli(SCRIPT, args, { env: env() });
    assert.equal(code, 1, `${args.join(' ')} → exit 1 (${stderr.slice(-200)})`);
    assert.deepEqual(counts(), c0, `${args.join(' ')}: nothing sent`);
    assert.deepEqual(studioDrafts(), drafts0, `${args.join(' ')}: no draft created`);
  }
  const { stderr } = await runCli(SCRIPT, [...NEW, '--model', 'dall-e@fal'], { env: env() });
  assert.match(stderr, /gpt-image-2\.6-sunburst@fal/, 'an unknown model lists the accepted ids');
});

// ── one writer per draft.json ───────────────────────────────────────────────
test('a standalone follow-up refuses a draft with a batch still pending (the web app\'s queue) — exit 1, zero requests, draft.json untouched', P, async () => {
  const { draftDir } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@fal', body: { kind: 'looks', count: 1 }, prices: {} });
  const bytes = fs.readFileSync(path.join(draftDir, 'draft.json'));
  const c0 = counts();
  const { code, stderr } = await runCli(SCRIPT, ['--draft', draftDir, '--looks', '--count', '1'], { env: env() });
  assert.equal(code, 1);
  assert.match(stderr, /b001 \(queued\) is still pending/);
  assert.match(stderr, /one writer per draft/);
  assert.deepEqual(counts(), c0);
  assert.deepEqual(fs.readFileSync(path.join(draftDir, 'draft.json')), bytes);
});

// ── kill and cancel: what the job manager does (SIGTERM), and worse (SIGKILL) ─
/** Spawn the CLI and keep the handle, so a test can signal it. */
function spawnCli(args, extraEnv = {}) {
  const child = spawn(process.execPath, [path.join(ROOT, SCRIPT), ...args], {
    cwd: ROOT,
    env: {
      ...process.env, DOTENV_CONFIG_PATH: '/nonexistent/.env.for.tests', LOG_LEVEL: 'error',
      FAL_API_KEY: '', LLM_API_KEY: '', ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', GEMINI_API_KEY: '', // never a real key (as runCli)
      ...env(extraEnv),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const out = { stdout: '', stderr: '' };
  child.stdout.on('data', (d) => (out.stdout += d));
  child.stderr.on('data', (d) => (out.stderr += d));
  const closed = new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal, ...out })));
  return { child, out, closed };
}

/** Wait until `pred()` holds (checked every 10 ms), or fail after `ms`. */
async function until(pred, ms, what) {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

test('SIGKILL while two submits are in flight → both fold as "may have been queued and billed", never "not sent"', P, async () => {
  fal.opts.imageSubmitHang = true; // the POSTs arrive and are never answered
  const { draftDir } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@fal', body: { kind: 'looks', count: 2 }, prices: PRICES });
  const p0 = falPosts(fal, T2I).length;
  const run = spawnCli(['--draft', draftDir, '--batch', 'b001']);
  await until(() => falPosts(fal, T2I).length - p0 === 2, 15000, 'two image POSTs at the mock');
  run.child.kill('SIGKILL');
  const { signal } = await run.closed;
  assert.equal(signal, 'SIGKILL');
  assert.equal(falPosts(fal, T2I).length - p0, 2, 'the provider holds two possibly-billed jobs');

  const cd = await import('../../src/lib/cast-draft.js');
  const d = await cd.foldJournals(await cd.readDraft(draftDir), draftDir); // the real pid check: the child is dead
  assert.equal(d.batches[0].state, 'interrupted');
  for (const img of d.images) {
    assert.equal(img.status, 'failed', img.id);
    assert.equal(img.error.kind, 'ambiguous', img.id);
    assert.equal(img.provenance.submits, 1, `${img.id}: its POST is counted`);
  }
  const totals = cd.ledgerTotals(d);
  assert.equal(totals.submits, 2, 'one possibly-billed submit per POST the mock received');
  assert.equal(totals.counts.unconfirmed, 2);
  assert.ok(totals.mayHaveBilledUsd > 0, 'their estimates are at risk, not free');
  const row = d.ledger.find((r) => r.batchId === 'b001');
  assert.equal(row.submits, 2);
  assert.doesNotMatch(row.note, /not sent/, row.note);
});

test('SIGTERM during hung submits: the child waits for them, journals both as ambiguous, prints the tail and exits 0', P, async () => {
  fal.opts.imageSubmitHang = true;
  const { draftDir } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@fal', body: { kind: 'looks', count: 2 }, prices: PRICES });
  const p0 = falPosts(fal, T2I).length;
  const run = spawnCli(['--draft', draftDir, '--batch', 'b001'], { CAST_IMAGE_TIMEOUT_MS: '1500' }); // bounds each submit too
  await until(() => falPosts(fal, T2I).length - p0 === 2, 15000, 'two image POSTs at the mock');
  run.child.kill('SIGTERM');
  const { code, stdout, stderr } = await run.closed;
  assert.equal(code, 0, stderr);
  assert.equal(falPosts(fal, T2I).length - p0, 2, 'no POST after the cancel');
  const tail = jsonTail(stdout);
  assert.equal(tail.state, 'cancelled');
  assert.equal(tail.submits, 2);
  for (const x of tail.images) {
    assert.equal(x.status, 'failed');
    assert.equal(x.error.kind, 'ambiguous');
  }
  assert.equal(JSON.parse(fs.readFileSync(path.join(draftDir, 'batches', 'b001.journal.json'), 'utf8')).state, 'cancelled', 'the journal is final');
});

test('SIGTERM while accepted jobs are still working: exits 0 at once, images abandoned WITH request ids, polling stops', P, async () => {
  fal.opts.imageStatusPending = true; // accepted, and never finishing on their own
  const { draftDir } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@fal', body: { kind: 'looks', count: 2 }, prices: PRICES });
  const run = spawnCli(['--draft', draftDir, '--batch', 'b001']); // CAST_IMAGE_TIMEOUT_MS 20 s
  await until(() => protocolLines(run.out.stderr).filter((l) => LINE.submitted.test(l)).length === 2, 15000, 'two ◇ submitted lines');
  const t0 = Date.now();
  run.child.kill('SIGTERM');
  const { code, stdout, stderr } = await run.closed;
  assert.equal(code, 0, stderr);
  assert.ok(Date.now() - t0 < 5000, `exited at the cancel, not at the image timeout (${Date.now() - t0} ms)`);
  const tail = jsonTail(stdout);
  assert.equal(tail.state, 'cancelled');
  for (const x of tail.images) {
    assert.equal(x.status, 'abandoned');
    assert.ok(x.requestId, 'what "Check again" needs');
  }
  const statusGets = () => fal.requests.filter((q) => q.method === 'GET' && q.path.startsWith('/img/st/')).length;
  const n = statusGets();
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(statusGets(), n, 'nothing polls after the exit');
});

// ── two standalone planners on one draft ────────────────────────────────────
// Two runs that read the same idle draft plan the same batch id and image ids. The exclusive create
// of the request file is the arbiter: it is written BEFORE draft.json, so a loser has written
// nothing at all when it is refused — no draft.json, no "Not run" on the winner's batch, no POST.
const listing = (dir) => Object.fromEntries(['', 'batches', 'images'].map((sub) => [sub || '.', fs.readdirSync(path.join(dir, sub)).sort()]));

/** A one-look standalone draft, and the request file another planner of b002 would have written. */
async function draftWithRivalRequest(pid) {
  const first = jsonTail((await runCli(SCRIPT, [...NEW, '--count', '1'], { env: env() })).stdout);
  assert.equal(first?.state, 'done');
  const dir = draftDirOf(first);
  const b001 = JSON.parse(fs.readFileSync(path.join(dir, 'batches', 'b001.request.json'), 'utf8'));
  const rival = path.join(dir, 'batches', 'b002.request.json');
  fs.writeFileSync(rival, JSON.stringify({ ...b001, batchId: 'b002', pid }, null, 2));
  return { dir, rival, rivalBytes: fs.readFileSync(rival) };
}

test('a planner that loses the request file to another live run is refused having written NOTHING and sent nothing', P, async () => {
  const { dir, rival, rivalBytes } = await draftWithRivalRequest(process.pid); // this test process: alive
  const draftBytes = fs.readFileSync(path.join(dir, 'draft.json'));
  const before = listing(dir);
  const f0 = fal.requests.length;
  const { code, stdout, stderr } = await runCli(SCRIPT, ['--draft', dir, '--edit', 'i001', '--instruction', 'make the apron blue'], { env: env() });
  assert.equal(code, 1);
  assert.match(stderr, /another writer holds batch id b002 on this draft .*; nothing was sent/);
  assert.equal(jsonTail(stdout), null, 'no tail: nothing ran');
  assert.equal(fal.requests.length - f0, 0, 'zero requests of any kind');
  assert.deepEqual(fs.readFileSync(path.join(dir, 'draft.json')), draftBytes, 'draft.json untouched — no batch, no "Not run"');
  assert.deepEqual(fs.readFileSync(rival), rivalBytes, 'the winner\'s request untouched');
  assert.deepEqual(listing(dir), before, 'no file created or removed');
});

test('a request file left by a planner that DIED before recording it is planned past (b003): the draft is never wedged, and the orphan never runs', P, async () => {
  const dead = spawnSync(process.execPath, ['-e', '0']).pid; // exited: no such process now
  const { dir, rival, rivalBytes } = await draftWithRivalRequest(dead);
  const p0 = falPosts(fal, EDIT).length;
  const { code, stdout, stderr } = await runCli(SCRIPT, ['--draft', dir, '--edit', 'i001', '--instruction', 'make the apron blue'], { env: env() });
  assert.equal(code, 0, stderr);
  const tail = jsonTail(stdout);
  assert.equal(tail.batchId, 'b003');
  assert.equal(tail.state, 'done');
  assert.equal(falPosts(fal, EDIT).length - p0, 1);
  const d = readDraft(dir);
  assert.deepEqual(d.batches.map((b) => [b.id, b.state]), [['b001', 'done'], ['b003', 'done']]);
  assert.deepEqual(fs.readFileSync(rival), rivalBytes, 'the orphan is left as it is');
  const f0 = fal.requests.length;
  const web = await runCli(SCRIPT, ['--draft', dir, '--batch', 'b002'], { env: env() });
  assert.equal(web.code, 1, 'draft.json never listed b002, so it can never run');
  assert.equal(fal.requests.length - f0, 0);
});

test('two standalone runs started together on one idle draft: exactly one is refused before ANY write; manifest, request, images and ledger agree', P, async () => {
  const first = jsonTail((await runCli(SCRIPT, [...NEW, '--count', '1'], { env: env() })).stdout);
  const dir = draftDirOf(first);
  // The winner's batch outlasts the loser's start, whichever refusal (the request file, or the
  // pending batch) the loser meets.
  fal.opts.imageDelayMs = 1500;
  const p0 = falPosts(fal, EDIT).length;
  const [a, b] = await Promise.all([
    runCli(SCRIPT, ['--draft', dir, '--more', 'i001', '--count', '2'], { env: env() }),
    runCli(SCRIPT, ['--draft', dir, '--edit', 'i001', '--instruction', 'make the apron blue'], { env: env() }),
  ]);
  assert.deepEqual([a.code, b.code].sort(), [0, 1], `${a.stderr}\n---\n${b.stderr}`);
  const [win, lose, kind, n] = a.code === 0 ? [a, b, 'more', 2] : [b, a, 'edit', 1];
  // …or the lock's third refusal: the loser looked between the winner's mkdir and its owner file.
  assert.match(lose.stderr, /already working on draft|may be starting on draft|another writer holds batch id|is still pending/);
  const tail = jsonTail(win.stdout);
  assert.equal(tail.batchId, 'b002');
  assert.equal(tail.state, 'done');
  assert.equal(falPosts(fal, EDIT).length - p0, n, 'POSTs = the winner\'s images; none for the loser');

  const d = readDraft(dir);
  assert.deepEqual(d.batches.map((x) => [x.id, x.kind, x.state]), [['b001', 'looks', 'done'], ['b002', kind, 'done']]);
  const req = JSON.parse(fs.readFileSync(path.join(dir, 'batches', 'b002.request.json'), 'utf8'));
  assert.equal(req.kind, kind, 'the request is the manifest\'s batch');
  assert.deepEqual(req.items.map((it) => it.imageId), d.batches[1].imageIds);
  const ids = ['i001', ...d.batches[1].imageIds];
  assert.deepEqual(d.images.map((x) => [x.id, x.batchId, x.status]), ids.map((id, k) => [id, k ? 'b002' : 'b001', 'done']));
  assert.deepEqual(fs.readdirSync(path.join(dir, 'images')).sort(), ids.map((id) => `${id}.png`), 'the images on disk are the manifest\'s');
  assert.deepEqual(fs.readdirSync(path.join(dir, 'batches')).sort(), ['b001.journal.json', 'b001.request.json', 'b002.journal.json', 'b002.request.json']);
  assert.equal(sumSubmits(d, 'b002'), n, 'the ledger counts exactly the winner\'s submits');
  assert.ok(!d.batches.some((x) => /Not run/.test(String(x.error ?? ''))), 'the loser marked nothing');
});

// ── the tail survives a manifest that cannot be written ─────────────────────
test('the final draft.json update failing after paid submits still prints the tail — exit 0, ok:false, manifestError', P, async (t) => {
  if (process.getuid?.() === 0) return t.skip('root ignores directory permissions');
  const first = jsonTail((await runCli(SCRIPT, [...NEW, '--count', '1'], { env: env() })).stdout);
  const dir = draftDirOf(first);
  fal.opts.imageDelayMs = 600; // room to lock the folder between the two images
  const p0 = falPosts(fal, EDIT).length;
  const run = spawnCli(['--draft', dir, '--more', 'i001', '--count', '2'], { CAST_IMAGE_CONCURRENCY: '1' });
  let res;
  try {
    await until(() => /◆ cast b002\/i002 done/.test(run.out.stderr), 15000, 'the first image');
    fs.chmodSync(dir, 0o555); // draft.json can no longer be replaced; batches/ and images/ still can
    res = await run.closed;
  } finally { fs.chmodSync(dir, 0o755); }
  assert.equal(res.code, 0, res.stderr);
  const tail = jsonTail(res.stdout);
  assert.equal(tail.ok, false);
  assert.match(tail.manifestError, /draft\.json could not be updated/);
  assert.equal(tail.state, 'done');
  assert.equal(tail.submits, 2, 'the paid submits are in the tail');
  assert.deepEqual(tail.images.map((x) => [x.imageId, x.status]), [['i002', 'done'], ['i003', 'done']]);
  assert.equal(falPosts(fal, EDIT).length - p0, 2);
  const j = JSON.parse(fs.readFileSync(path.join(dir, 'batches', 'b002.journal.json'), 'utf8'));
  assert.equal(j.state, 'done', 'the journal holds the record');
});

// ── a paid command never guesses what it was told ───────────────────────────
test('an option this CLI does not read (`--count=1`, a typo, a stray word) → exit 1 BEFORE anything: zero requests, no draft', P, async () => {
  for (const args of [
    [...NEW, '--count=1'], // parseArgs reads this as a flag named "count=1": silently it would buy 4
    [...NEW, '--cuont', '1'],
    [...NEW, 'extra'],
  ]) {
    const c0 = counts();
    const drafts0 = studioDrafts();
    const { code, stderr } = await runCli(SCRIPT, args, { env: env() });
    assert.equal(code, 1, args.join(' '));
    assert.match(stderr, /unknown option|unexpected argument/, args.join(' '));
    assert.deepEqual(counts(), c0, `${args.join(' ')}: nothing sent`);
    assert.deepEqual(studioDrafts(), drafts0, `${args.join(' ')}: no draft created`);
  }
  const { stderr } = await runCli(SCRIPT, [...NEW, '--count=1'], { env: env() });
  assert.match(stderr, /write it as --count 1/);
});

// ── no standalone command can name a draft later, so it is named before it buys ──
test('--new without --name, or a follow-up on a nameless draft → exit 1 BEFORE any request (its images could never be saved)', P, async () => {
  const c0 = counts();
  const drafts0 = studioDrafts();
  const noName = await runCli(SCRIPT, ['--new', '--description', 'A night-shift baker'], { env: env() });
  assert.equal(noName.code, 1);
  assert.match(noName.stderr, /--name is required/);
  assert.deepEqual(counts(), c0);
  assert.deepEqual(studioDrafts(), drafts0, 'no draft created');

  const cd = await import('../../src/lib/cast-draft.js');
  const { draftDir } = await cd.createDraft(STUDIO, { kind: 'scratch', brief: { name: '', description: 'A rooftop gardener robot', look: '', style: 'claymation' }, model: 'gpt-image-2.6-sunburst@fal', now: new Date().toISOString() });
  const bytes = fs.readFileSync(path.join(draftDir, 'draft.json'));
  const looks = await runCli(SCRIPT, ['--draft', draftDir, '--looks', '--count', '1'], { env: env() });
  assert.equal(looks.code, 1);
  assert.match(looks.stderr, /cannot be saved under its name/);
  assert.deepEqual(counts(), c0, 'zero requests');
  assert.deepEqual(fs.readFileSync(path.join(draftDir, 'draft.json')), bytes, 'draft.json untouched');
  assert.deepEqual(fs.readdirSync(path.join(draftDir, 'batches')), [], 'no request file');
});


test('a name the save would refuse (blank, "New") → exit 1 BEFORE any request; a flag the action does not read (--views … --count 1) → exit 1 too', P, async () => {
  for (const args of [
    ['--new', '--name', '   ', '--description', 'A night-shift baker'],
    ['--new', '--name', 'New', '--description', 'A night-shift baker'],
  ]) {
    const c0 = counts();
    const drafts0 = studioDrafts();
    const { code, stderr } = await runCli(SCRIPT, args, { env: env() });
    assert.equal(code, 1, args.join(' '));
    assert.match(stderr, /cannot be saved/, args.join(' '));
    assert.deepEqual(counts(), c0, `${args.join(' ')}: nothing sent`);
    assert.deepEqual(studioDrafts(), drafts0, `${args.join(' ')}: no draft created`);
  }
  const first = jsonTail((await runCli(SCRIPT, [...NEW, '--count', '1'], { env: env() })).stdout);
  const dir = draftDirOf(first);
  const bytes = fs.readFileSync(path.join(dir, 'draft.json'));
  for (const args of [
    ['--draft', dir, '--views', 'profile,full-body', '--hero', 'i001', '--count', '1'],
    ['--draft', dir, '--edit', 'i001', '--instruction', 'make the apron blue', '--count', '2'],
    ['--draft', dir, '--more', 'i001', '--hero', 'i001'],
  ]) {
    const c0 = counts();
    const { code, stderr } = await runCli(SCRIPT, args, { env: env() });
    assert.equal(code, 1, args.join(' '));
    assert.match(stderr, /does not apply to/, args.join(' '));
    assert.deepEqual(counts(), c0, `${args.join(' ')}: nothing sent`);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'draft.json')), bytes, `${args.join(' ')}: draft.json untouched`);
  }
});


test('a name another character already has (a profile, or a profile that owns <name>-01) → exit 1 BEFORE any request; --preset with --instruction → exit 1', P, async () => {
  const profiles = path.join(TMP, 'profiles');
  fs.mkdirSync(profiles, { recursive: true });
  fs.writeFileSync(path.join(profiles, 'quinn.md'), '# Quinn\n');
  fs.writeFileSync(path.join(profiles, 'rex-01.md'), '# Rex 01\n');
  try {
    for (const name of ['Quinn', 'Rex']) {
      const c0 = counts();
      const drafts0 = studioDrafts();
      const { code, stderr } = await runCli(SCRIPT, ['--new', '--name', name, '--description', 'A night-shift baker'], { env: env() });
      assert.equal(code, 1, name);
      assert.match(stderr, /cannot be saved/, name);
      assert.deepEqual(counts(), c0, `${name}: nothing sent`);
      assert.deepEqual(studioDrafts(), drafts0, `${name}: no draft created`);
    }
  } finally {
    fs.rmSync(path.join(profiles, 'quinn.md'));
    fs.rmSync(path.join(profiles, 'rex-01.md'));
  }
  const first = jsonTail((await runCli(SCRIPT, [...NEW, '--count', '1'], { env: env() })).stdout);
  const dir = draftDirOf(first);
  const c0 = counts();
  const { code, stderr } = await runCli(SCRIPT, ['--draft', dir, '--edit', 'i001', '--preset', 'clean-front', '--instruction', 'make the apron blue'], { env: env() });
  assert.equal(code, 1);
  assert.match(stderr, /two different edits/);
  assert.deepEqual(counts(), c0);
});

// ── the draft's writer lock ─────────────────────────────────────────────────
// Every standalone command that rewrites a draft holds `<draft>/.writer.lock` (an exclusive mkdir)
// from its read to its last write; a second one is refused at once. A leftover lock is never taken
// over — the refusal names it, and the person deletes it.
const lockOf = (dir) => path.join(dir, '.writer.lock');

test('LOCK (a): a discard that lands while a standalone image run holds the draft is refused; the draft stays open with its paid batch recorded', P, async () => {
  const first = jsonTail((await runCli(SCRIPT, [...NEW, '--count', '1'], { env: env() })).stdout);
  const dir = draftDirOf(first);
  fal.opts.imageDelayMs = 1500; // the run is mid-batch for a while
  const run = spawnCli(['--draft', dir, '--more', 'i001', '--count', '1']);
  await until(() => /◇ cast b002\/i002 submitted/.test(run.out.stderr), 15000, 'the paid submit');
  const discard = await runCli('src/cli/cast-draft.js', ['discard', '--draft', dir], { env: env() });
  assert.equal(discard.code, 1);
  assert.match(discard.stderr, /already working on draft .* cast-images \(pid \d+, since .*\) is still running/);
  const res = await run.closed;
  assert.equal(res.code, 0, res.stderr);
  const d = readDraft(dir);
  assert.equal(d.status, 'open', 'the discard changed nothing');
  assert.deepEqual(d.batches.map((b) => [b.id, b.state]), [['b001', 'done'], ['b002', 'done']], 'the paid batch is recorded');
  assert.equal(fs.existsSync(lockOf(dir)), false, '(c) released after success');
});

test('LOCK (b): a standalone image run started while a discard holds the draft is refused — ZERO requests, nothing written', P, async () => {
  const first = jsonTail((await runCli(SCRIPT, [...NEW, '--count', '1'], { env: env() })).stdout);
  const dir = draftDirOf(first);
  const cd = await import('../../src/lib/cast-draft.js');
  await cd.withDraftLock(dir, async () => {
    const bytes = fs.readFileSync(path.join(dir, 'draft.json'));
    const before = listing(dir);
    const c0 = counts();
    const { code, stderr } = await runCli(SCRIPT, ['--draft', dir, '--more', 'i001', '--count', '1'], { env: env() });
    assert.equal(code, 1);
    assert.match(stderr, /already working on draft .* cast-draft discard .* is still running\. Nothing was sent or changed/);
    assert.deepEqual(counts(), c0, 'zero requests');
    assert.deepEqual(fs.readFileSync(path.join(dir, 'draft.json')), bytes);
    assert.deepEqual(listing(dir), before, 'no request file, no image');
    const profile = await runCli('src/cli/cast-profile.js', ['--draft', dir], { env: env() });
    assert.equal(profile.code, 1, 'cast-profile waits its turn too (before any LLM call)');
    assert.match(profile.stderr, /already working on draft/);
  }, { command: 'cast-draft discard' });
  assert.equal(fs.existsSync(lockOf(dir)), false);
});

test('LOCK (c): released after a refusal under the lock, and after a cancelled run that left a stalled upload behind (the process still exits at once)', P, async () => {
  const first = jsonTail((await runCli(SCRIPT, [...NEW, '--count', '1'], { env: env() })).stdout);
  const dir = draftDirOf(first);
  const refused = await runCli(SCRIPT, ['--draft', dir, '--more', 'i099', '--count', '1'], { env: env() }); // no i099: refused while planning
  assert.equal(refused.code, 1);
  assert.equal(fs.existsSync(lockOf(dir)), false, 'released after a refusal');

  // A reference upload that answers its headers and then stalls: only a cancel ends this run.
  const stall = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"upload_url":'); });
  await new Promise((r) => stall.listen(0, '127.0.0.1', r));
  try {
    const p0 = falPosts(fal, EDIT).length;
    const run = spawnCli(['--draft', dir, '--views', 'profile', '--hero', 'i001'], { FAL_UPLOAD_MODE: 'storage', FAL_STORAGE_INITIATE_URL: `http://127.0.0.1:${stall.address().port}/init` });
    await until(() => fs.existsSync(path.join(dir, 'batches', 'b002.journal.json')), 15000, 'the batch to start');
    await new Promise((r) => setTimeout(r, 200));
    const t0 = Date.now();
    run.child.kill('SIGTERM');
    const res = await run.closed;
    assert.ok(Date.now() - t0 < 5000, `exited at the cancel (${Date.now() - t0} ms), though its upload socket is still open`);
    assert.equal(res.code, 0, res.stderr);
    assert.equal(jsonTail(res.stdout).images[0].status, 'not-sent');
    assert.equal(falPosts(fal, EDIT).length - p0, 0, 'nothing paid was sent');
    assert.equal(fs.existsSync(lockOf(dir)), false, 'released after a cancelled run');
  } finally { await new Promise((r) => { stall.closeAllConnections?.(); stall.close(r); }); }
});

test('LOCK (d): a leftover lock (its owner gone) refuses with its path — ZERO requests — and is never taken over', P, async () => {
  const first = jsonTail((await runCli(SCRIPT, [...NEW, '--count', '1'], { env: env() })).stdout);
  const dir = draftDirOf(first);
  fs.mkdirSync(lockOf(dir));
  fs.writeFileSync(path.join(lockOf(dir), 'owner.json'), JSON.stringify({ pid: spawnSync(process.execPath, ['-e', '0']).pid, startedAt: '2026-12-12T09:00:00.000Z', command: 'cast-images' }));
  const c0 = counts();
  const { code, stderr } = await runCli(SCRIPT, ['--draft', dir, '--more', 'i001', '--count', '1'], { env: env() });
  assert.equal(code, 1);
  assert.match(stderr, /is no longer running/);
  assert.ok(stderr.includes(lockOf(dir)), 'the exact path to delete');
  assert.deepEqual(counts(), c0, 'zero requests');
  assert.ok(fs.existsSync(lockOf(dir)), 'not taken over');
  fs.rmSync(lockOf(dir), { recursive: true });
  const after = await runCli(SCRIPT, ['--draft', dir, '--more', 'i001', '--count', '1'], { env: env() });
  assert.equal(after.code, 0, 'deleted by the person, the draft works again');
});

test('--new with a value (`--new false`), or a name whose <name>-01 file already exists → exit 1 BEFORE any request', P, async () => {
  const refs = path.join(TMP, 'refs');
  fs.mkdirSync(refs, { recursive: true });
  fs.writeFileSync(path.join(refs, 'tia-01.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
  try {
    for (const args of [['--new', 'false', ...NEW.slice(1)], ['--new', '--name', 'Tia', '--description', 'A night-shift baker']]) {
      const c0 = counts();
      const drafts0 = studioDrafts();
      const { code } = await runCli(SCRIPT, args, { env: env() });
      assert.equal(code, 1, args.join(' '));
      assert.deepEqual(counts(), c0, `${args.join(' ')}: nothing sent`);
      assert.deepEqual(studioDrafts(), drafts0, `${args.join(' ')}: no draft created`);
    }
  } finally { fs.rmSync(path.join(refs, 'tia-01.jpg')); }
});

test('a view modifier for a view not asked for (--views profile --expression smiling) → exit 1 BEFORE any request', P, async () => {
  const first = jsonTail((await runCli(SCRIPT, [...NEW, '--count', '1'], { env: env() })).stdout);
  const dir = draftDirOf(first);
  for (const args of [['--views', 'profile', '--hero', 'i001', '--expression', 'smiling'], ['--views', 'profile', '--hero', 'i001', '--text', 'holding a whisk']]) {
    const c0 = counts();
    const { code, stderr } = await runCli(SCRIPT, ['--draft', dir, ...args], { env: env() });
    assert.equal(code, 1, args.join(' '));
    assert.match(stderr, /add it to --views/, args.join(' '));
    assert.deepEqual(counts(), c0, `${args.join(' ')}: nothing sent`);
  }
});

// A retrieve checks each image on the provider and model that made it: --model/--style could only
// rewrite what the draft says about itself.
test('--retrieve with --model or --style → exit 1 BEFORE any request, and the draft\'s model and style are unchanged', P, async () => {
  fal.opts.imageStatusFail = true;
  let dir;
  try {
    const first = await runCli(SCRIPT, [...NEW, '--model', 'gpt-image-2.6-sunburst@fal', '--count', '1'], { env: env() });
    assert.equal(first.code, 0, first.stderr);
    dir = draftDirOf(jsonTail(first.stdout));
  } finally { delete fal.opts.imageStatusFail; }
  const before = readDraft(dir);
  for (const args of [['--model', 'nano-banana-3@fal'], ['--style', 'chibi']]) {
    const c0 = counts();
    const { code, stderr } = await runCli(SCRIPT, ['--draft', dir, '--retrieve', ...args], { env: env() });
    assert.equal(code, 1, args.join(' '));
    assert.match(stderr, /does not apply to --retrieve/, args.join(' '));
    assert.deepEqual(counts(), c0, `${args.join(' ')}: nothing sent`);
    const d = readDraft(dir);
    assert.equal(d.model, before.model, `${args.join(' ')}: model unchanged`);
    assert.equal(d.brief.style, before.brief.style, `${args.join(' ')}: style unchanged`);
    assert.equal(d.batches.length, before.batches.length, `${args.join(' ')}: no batch planned`);
  }
});

// A profile with no references starts in Look, with nothing selected yet.
// A terminal may be the only client choosing its first face.
async function firstLookSession(slug, legacy = false) {
  const { createDraft, writeDraft } = await import('../../src/lib/cast-draft.js');
  const { readBinding } = await import('../../src/lib/cast-binding.js');
  const { writeCharacterMeta } = await import('../../src/lib/cast-commit.js');
  const dirs = { studioDir: STUDIO, profilesDir: env().PROFILES_DIR, refsDir: env().ELEMENTS_REFERENCES_DIR };
  fs.mkdirSync(dirs.profilesDir, { recursive: true });
  fs.mkdirSync(dirs.refsDir, { recursive: true });
  fs.writeFileSync(path.join(dirs.profilesDir, slug + '.md'), '# ' + slug + '\n\nA baker.\n');
  const { target, brief } = await readBinding(dirs, slug);
  if (legacy) delete target.revision;
  const { draft, draftDir } = await createDraft(STUDIO, { kind: 'extend', target, brief, model: 'gpt-image-2.6-sunburst@fal' });
  if (!legacy) await writeCharacterMeta(path.join(STUDIO, 'characters'), { slug, draftIds: [draft.id] });
  const run = (...args) => runCli(SCRIPT, ['--draft', draftDir, ...args], { env: env() });
  const looks = await run('--looks', '--count', '2');
  assert.equal(looks.code, 0, looks.stderr);
  const initial = readDraft(draftDir);
  assert.equal(initial.selection.hero, null);
  initial.selection.descriptions.i001 = 'Keep this other take.';
  await writeDraft(draftDir, initial);
  return { draftDir, dirs, run, before: readDraft(draftDir) };
}

for (const legacy of [false, true]) {
  const kind = legacy ? 'legacy' : 'registered';
  test('bound first look on a ' + kind + ' draft: explicit --hero joins its new views and preserves other work', P, async () => {
    const { draftDir, run, before } = await firstLookSession('first-' + kind, legacy);
    const posts = falPosts(fal, EDIT).length;
    const result = await run('--views', 'profile', '--hero', 'i002');
    assert.equal(result.code, 0, result.stderr);
    const after = readDraft(draftDir);
    assert.deepEqual(after.selection, { hero: 'i002', views: ['i003'], descriptions: before.selection.descriptions });
    assert.equal(after.images[2].parentId, 'i002');
    assert.deepEqual(after.images.slice(0, 2), before.images);
    assert.deepEqual(after.target, before.target);
    assert.equal(falPosts(fal, EDIT).length, posts + 1);
    const input = JSON.parse(falPosts(fal, EDIT).at(-1).body).image_urls[0];
    assert.deepEqual(Buffer.from(input.split(',')[1], 'base64'), fs.readFileSync(path.join(draftDir, 'images/i002.png')));
    const stale = await run('--views', 'back', '--hero', 'i001');
    assert.equal(stale.code, 1, stale.stderr);
    assert.deepEqual(readDraft(draftDir), after);
    assert.equal(falPosts(fal, EDIT).length, posts + 1);
    const next = await run('--views', 'back', '--hero', 'i002');
    assert.equal(next.code, 0, next.stderr);
    assert.deepEqual(readDraft(draftDir).selection.views, ['i003', 'i004']);
    assert.equal(falPosts(fal, EDIT).length, posts + 2);
  });

  for (const issue of ['swapped', 'late-reference', 'over-cap']) {
    test('bound first look on a ' + kind + ' draft rejects ' + issue + ' before selecting or paying', P, async () => {
      const slug = kind + '-' + issue;
      const { draftDir, dirs, run, before } = await firstLookSession(slug, legacy);
      const file = path.join(draftDir, 'images/i001.png');
      if (issue === 'swapped') fs.writeFileSync(file, 'replaced bytes');
      if (issue === 'late-reference') fs.copyFileSync(file, path.join(dirs.refsDir, slug + '-01.png'));
      const posts = fal.requests.length;
      const views = issue === 'over-cap' ? 'front,three-quarter,profile,back,full-body,expression,profile' : 'profile';
      const refused = await run('--views', views, '--hero', 'i001');
      assert.equal(refused.code, 1, refused.stderr);
      if (issue === 'over-cap') assert.match(refused.stderr, /at most 7/);
      assert.deepEqual(readDraft(draftDir), before);
      assert.equal(fal.requests.length, posts);
    });
  }
}
