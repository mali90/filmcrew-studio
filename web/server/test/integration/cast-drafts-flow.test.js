// The cast creator's server, end to end (leg A2): the draft routes, the image-model catalogue, the
// settings default, the per-draft and global event streams, paid image batches run by the REAL
// `cast-images --batch` child against the mock providers, the LLM profile draft run by the REAL
// `cast-profile --server` child against the fake LLM, and the save.
//
// Contracts pinned here (tech-design A.3 "Routes", as refined for A2):
//   GET  /api/cast/image-models          {models:[{id, model, provider, label, providerLabel, family,
//                                         recommended, billedCost, maxRefs, prices:{square,portrait}|null,
//                                         available}], default, defaultSource:'env'|'auto', keys:{fal,segmind}, custom}
//   GET  /api/cast/drafts[?status=]      {drafts} — only drafts with ≥1 image or an active batch
//   POST /api/cast/drafts                201 {draft}; kind 'upload'/'extend' → 400 (not in this version)
//   GET|PATCH|DELETE /api/cast/drafts/:id   {draft}; PATCH {brief?:{name,description,look}, style?, model?}
//   POST …/estimate                      {estUsd, perImage, unknownPrice?, model} — writes NOTHING
//   POST …/batches                       202 {batch, queued:{id,position}, estUsd, unknownPrice?}
//                                         — body REQUIRES clientToken (/^[A-Za-z0-9_-]{8,64}$/)
//   PUT  …/selection {hero, views, descriptions?, expect?:{hero, views}}: `expect` is the set the caller
//                                         worked from — a 409, with nothing written, when the draft holds another
//   POST|PUT …/profile · POST …/commit {expect:{name, style, hero, views, descriptions, profile}} · POST …/discard
//   PUT …/profile {markdown, expect?, pending?} → {draft, textRev}: `expect` is the text the edit was based on (its
//                                         textRev) — a 409, with nothing written, when the draft holds another
//   GET  …/events                        SSE: snapshot first, then the draft's own events
// Unknown body fields and wrong types are a 400 BEFORE anything is written; no absolute path ever
// leaves the server; a terminal command holding the draft's writer lock turns every write into a
// 409 carrying the lock's own message, while reads keep answering.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bootCastStudio, HOST_ROOT, DRAFT_ID_RE, NO_QUOTE, NO_REV, tree, token, waitFor, sleep } from '../helpers/cast-studio.js';

const im = await import(path.join(HOST_ROOT, 'src/lib/image-models.js'));
const cd = await import(path.join(HOST_ROOT, 'src/lib/cast-draft.js'));
const { IMAGE_MODEL_IDS } = im;
const estimator = await import('../../lib/estimator.js');

const S = await bootCastStudio({ name: 'cast-flow' });
// A second install: no fal key anywhere, a Segmind key in the .env FILE only (read as data).
const SG_ONLY = await bootCastStudio({ name: 'cast-flow-sg', falKey: false, mocks: false, envText: 'SEGMIND_API_KEY=sk-from-file\n' });
test.after(async () => { await S.close(); await SG_ONLY.close(); });
const { api } = S;

const SUNBURST_FAL = 'gpt-image-2.6-sunburst@fal';
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const setEnv = (text = '') => fs.writeFileSync(S.envFile, text);
const studioTree = () => tree(S.dirs.studio);
/** No absolute path of this machine leaves the server — not the tmp root, not its realpath. */
function noAbsolutePaths(res, what) {
  for (const p of new Set([S.dirs.tmp, fs.realpathSync(S.dirs.tmp)])) assert.ok(!res.body.includes(p), `${what}: the response carries an absolute path`);
}
const errOf = (res) => `${res.json().error ?? ''} ${res.json().hint ?? ''}`;

// ── the image-model catalogue ───────────────────────────────────────────────
test('GET /api/cast/image-models: every registry model with caps, prices and availability; keys as booleans; the default and where it came from', async () => {
  setEnv('');
  const res = await api.get('/api/cast/image-models');
  assert.equal(res.statusCode, 200, res.body);
  const body = res.json();
  assert.deepEqual(body.models.map((m) => m.id).sort(), [...IMAGE_MODEL_IDS].sort(), 'exactly the runnable registry ids');
  for (const m of body.models) {
    for (const k of ['id', 'model', 'provider', 'label', 'providerLabel', 'family', 'recommended', 'billedCost', 'maxRefs', 'prices', 'available']) {
      assert.ok(k in m, `${m.id} carries ${k}`);
    }
    assert.equal(typeof m.recommended, 'boolean');
    assert.equal(typeof m.billedCost, 'boolean');
    assert.equal(typeof m.available, 'boolean');
    assert.equal(m.id, `${m.model}@${m.provider}`);
    assert.equal(m.available, m.provider === 'fal', `${m.id}: available only where a key is set (this install has FAL_KEY only)`);
  }
  const sunburst = body.models.find((m) => m.id === SUNBURST_FAL);
  assert.deepEqual(sunburst.prices, { square: 0.0527, portrait: 0.0412 });
  const nano = body.models.find((m) => m.id === 'nano-banana-3@fal');
  assert.deepEqual(nano.prices, { square: 0.0414, portrait: 0.0414 });
  assert.deepEqual(nano.editPrices, { square: 0.0512, portrait: 0.0512 });
  assert.equal(sunburst.recommended, true);
  assert.deepEqual(body.models.find((m) => m.id === 'nano-banana-3@segmind').prices, { square: 0.0393, portrait: 0.0393 });
  assert.deepEqual(body.keys, { fal: true, segmind: false }, 'presence only');
  assert.equal(body.default, SUNBURST_FAL);
  assert.equal(body.defaultSource, 'auto');
  assert.ok('custom' in body);
  assert.ok(!res.body.includes('fal-test'), 'a key VALUE never leaves the server');

  setEnv('IMAGE_MODEL=nano-banana-3@fal\n');
  const env = (await api.get('/api/cast/image-models')).json();
  assert.equal(env.default, 'nano-banana-3@fal');
  assert.equal(env.defaultSource, 'env', 'IMAGE_MODEL in .env, read as data the way a child would read it');
  setEnv('');
});

test('a Segmind-only install: keys come from the .env file, the default moves to Segmind, and a new draft uses it', async () => {
  const body = (await SG_ONLY.api.get('/api/cast/image-models')).json();
  assert.deepEqual(body.keys, { fal: false, segmind: true });
  assert.equal(body.default, 'gpt-image-2.6-sunburst@segmind');
  assert.equal(body.defaultSource, 'auto');
  assert.ok(!JSON.stringify(body).includes('sk-from-file'));
  const d = await SG_ONLY.newDraft();
  assert.equal(d.model, 'gpt-image-2.6-sunburst@segmind');
});

// ── create ──────────────────────────────────────────────────────────────────
test('POST /api/cast/drafts: 201 with the draft; the model defaults from IMAGE_MODEL, then from the keys; an explicit model wins', async () => {
  setEnv('');
  const res = await api.post('/api/cast/drafts', { name: 'Bea', description: 'A night-shift baker who sings to her dough', look: 'silver hair', style: '3d-animated' });
  assert.equal(res.statusCode, 201, res.body);
  const { draft } = res.json();
  assert.match(draft.id, DRAFT_ID_RE);
  assert.equal(draft.status, 'open');
  assert.equal(draft.kind, 'scratch');
  assert.deepEqual(draft.brief, { name: 'Bea', description: 'A night-shift baker who sings to her dough', look: 'silver hair', style: '3d-animated' });
  assert.equal(draft.model, SUNBURST_FAL, 'no IMAGE_MODEL: the default for the keys on file (fal)');
  assert.ok(fs.existsSync(path.join(S.draftDir(draft.id), 'draft.json')), 'under <elementsRoot>/studio/drafts — buildApp\'s default castStudioDir');
  noAbsolutePaths(res, 'create');

  setEnv('IMAGE_MODEL=nano-banana-3@segmind\n');
  assert.equal((await S.newDraft()).model, 'nano-banana-3@segmind', 'IMAGE_MODEL wins over the key-based default');
  assert.equal((await S.newDraft({ model: 'gpt-image-2.6-flare@fal' })).model, 'gpt-image-2.6-flare@fal', 'an explicit model wins');
  setEnv('');
});

test('POST /api/cast/drafts refusals: forged upload/extend targets, reserved and bad names, a taken name, bad fields — and NOTHING is written', async () => {
  setEnv('');
  fs.writeFileSync(path.join(S.dirs.profiles, 'taken.md'), '# Taken\n');
  await S.newDraft(); // the studio exists before the snapshot
  const before = studioTree();
  const cases = [
    [{ kind: 'upload', target: 'ann' }, 400, /target/i],
    [{ kind: 'extend', target: { slug: 'ann', name: 'Ann' } }, 400, /target/i],
    [{ kind: 'bogus', description: 'x' }, 400],
    [{ name: 'new', description: 'x' }, 400, /reserved|new/i],
    [{ name: '../evil', description: 'x' }, 400],
    [{ name: 'Taken', description: 'x' }, 409, /taken/i],
    [{ name: 'Bea', description: '' }, 400],
    [{ name: 'Bea', description: 'x'.repeat(2001) }, 400, /2000/],
    [{ name: 'Bea', description: 'x', look: 'y'.repeat(1001) }, 400, /1000/],
    [{ name: 'Bea', description: 'x', style: 'watercolour' }, 400],
    [{ name: 'Bea', description: 'x', model: 'bogus@fal' }, 400, /gpt-image-2\.6-sunburst@fal/],
    [{ name: 'Bea', description: 'x', model: 'custom@fal' }, 400, /IMAGE_CUSTOM/],
    [{ name: 'Bea', description: 'x', bogus: 1 }, 400, /bogus/],
    [{ name: 'Bea', description: 5 }, 400],
    [{ name: 7, description: 'x' }, 400],
    [{ name: 'Bea', description: 'x', studioDir: '/tmp/elsewhere' }, 400],
  ];
  for (const [body, status, match] of cases) {
    const res = await api.post('/api/cast/drafts', body);
    assert.equal(res.statusCode, status, `${JSON.stringify(body).slice(0, 80)} → ${res.body}`);
    assert.ok(res.json().error, 'errors are {error, hint}');
    if (match) assert.match(errOf(res), match, JSON.stringify(body).slice(0, 80));
  }
  assert.deepEqual(studioTree(), before, 'not one file or folder was created by a refused create');
  fs.rmSync(path.join(S.dirs.profiles, 'taken.md'));
});

// ── read and list ───────────────────────────────────────────────────────────
test('GET a draft, and the list: only drafts with an image or an active batch; ?status filters; unknown → 404', async () => {
  const d = await S.newDraft({ name: 'Lister' });
  const got = await api.get(`/api/cast/drafts/${d.id}`);
  assert.equal(got.statusCode, 200);
  assert.equal(got.json().draft.id, d.id);
  assert.ok('totals' in got.json().draft, 'the client view carries ledger totals');
  assert.equal((await api.get('/api/cast/drafts/20200101-000000-0000')).statusCode, 404, 'a well-formed id with no draft');

  const listed = async (q = '') => (await api.get(`/api/cast/drafts${q}`)).json().drafts.map((x) => x.id);
  assert.ok(!(await listed()).includes(d.id), 'an empty draft is not listed (nothing paid for, nothing pending)');
  await S.seedImages(d.id, 1);
  const rows = (await api.get('/api/cast/drafts')).json().drafts;
  const row = rows.find((x) => x.id === d.id);
  assert.ok(row, 'a draft with an image is listed');
  assert.equal(row.images, 1);
  assert.equal(row.status, 'open');
  assert.equal(row.name, 'Lister');
  assert.ok((await listed('?status=open')).includes(d.id));
  assert.ok(!(await listed('?status=discarded')).includes(d.id));
  assert.equal((await api.get('/api/cast/drafts?status=bogus')).statusCode, 400);
});

// ── PATCH ───────────────────────────────────────────────────────────────────
test('PATCH a draft: brief, style and model change; unknown fields and wrong types are a 400 with draft.json byte-identical', async () => {
  setEnv('');
  const d = await S.newDraft({ name: 'Patchy' });
  let res = await api.patch(`/api/cast/drafts/${d.id}`, { brief: { look: 'round glasses', name: 'Patchy Two' } });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().draft.brief.look, 'round glasses');
  assert.equal(res.json().draft.brief.name, 'Patchy Two');
  res = await api.patch(`/api/cast/drafts/${d.id}`, { style: 'claymation', model: 'nano-banana-3@fal' });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().draft.brief.style, 'claymation');
  assert.equal(res.json().draft.model, 'nano-banana-3@fal');
  assert.equal(S.draftJson(d.id).model, 'nano-banana-3@fal', 'persisted');

  fs.writeFileSync(path.join(S.dirs.profiles, 'taken.md'), '# Taken\n');
  const bytes = S.draftBytes(d.id);
  for (const [body, status] of [
    [{ bogus: 1 }, 400],
    [{ brief: { bogus: 1 } }, 400],
    [{ brief: 'x' }, 400],
    [{ brief: { name: 5 } }, 400],
    [{ brief: { name: '../x' } }, 400],
    [{ brief: { name: 'new' } }, 400],
    [{ brief: { name: 'Taken' } }, 409],
    [{ brief: { description: 'x'.repeat(2001) } }, 400],
    [{ brief: { look: 'x'.repeat(1001) } }, 400],
    [{ brief: { description: '   ' } }, 400], // a scratch draft is drawn from its description
    [{ style: null }, 400], // …in an art style
    [{}, 400], // nothing to change is a mistake, never a silent 200
    [{ brief: {} }, 400],
    [{ style: 'watercolour' }, 400],
    [{ style: 3 }, 400],
    [{ model: 'bogus@fal' }, 400],
    [{ model: '__proto__@fal' }, 400],
    [{ model: 'custom@fal' }, 400], // no IMAGE_CUSTOM_* on file
    [{ status: 'committed' }, 400], // the server's field, never the client's
    [{ images: [] }, 400],
  ]) {
    const r = await api.patch(`/api/cast/drafts/${d.id}`, body);
    assert.equal(r.statusCode, status, `${JSON.stringify(body)} → ${r.body}`);
  }
  assert.deepEqual(S.draftBytes(d.id), bytes, 'every refusal left draft.json byte-identical');
  fs.rmSync(path.join(S.dirs.profiles, 'taken.md'));
  assert.equal((await api.patch('/api/cast/drafts/20200101-000000-0000', { style: 'anime' })).statusCode, 404);
});

// ── estimate ────────────────────────────────────────────────────────────────
test('POST …/estimate: the server\'s own figures, nothing written, nothing sent; a custom model is UNKNOWN, never $0', async () => {
  setEnv('');
  const d = await S.newDraft({ name: 'Quote', model: SUNBURST_FAL });
  const m0 = S.mockRequests();
  const res = await api.post(`/api/cast/drafts/${d.id}/estimate`, { kind: 'looks', count: 4 });
  assert.equal(res.statusCode, 200, res.body);
  const want = estimator.estimateImages(SUNBURST_FAL, [{ shape: 'square' }, { shape: 'square' }, { shape: 'square' }, { shape: 'square' }]);
  assert.equal(res.json().estUsd, 0.2108);
  assert.equal(res.json().estUsd, want.totalUsd, 'the same figure estimateImages gives');
  assert.deepEqual(res.json().perImage, want.perImage);
  assert.equal(res.json().model, SUNBURST_FAL);
  assert.ok(!res.json().unknownPrice);

  await S.seedImages(d.id, 1);
  const views = await api.post(`/api/cast/drafts/${d.id}/estimate`, { kind: 'views', heroId: 'i001', views: [{ view: 'three-quarter' }, { view: 'full-body' }] });
  assert.equal(views.statusCode, 200, views.body);
  assert.equal(views.json().estUsd, 0.0939, 'a full-body view is portrait (0.0412), a three-quarter square (0.0527)');

  // (draft.json changed only by the seed above, never by an estimate)
  const after = S.draftBytes(d.id);
  const studioBefore = studioTree();
  await api.post(`/api/cast/drafts/${d.id}/estimate`, { kind: 'looks', count: 2 });
  await api.post(`/api/cast/drafts/${d.id}/estimate`, { kind: 'more', imageId: 'i001', count: 4 });
  assert.deepEqual(S.draftBytes(d.id), after, 'an estimate never writes draft.json');
  assert.deepEqual(studioTree(), studioBefore, 'nor anything else in the studio (no request file, no lock left behind)');
  assert.equal(tree(S.draftDir(d.id)).filter((f) => f.startsWith('batches/') && f !== 'batches/').length, 0, 'no request file');
  assert.equal(S.mockRequests(), m0, 'an estimate sends nothing');

  for (const body of [
    { kind: 'looks', count: 2, clientToken: 'tok-estimate-1' }, // a quote is not an order
    { kind: 'looks', count: 2, quote: 'a'.repeat(64) }, // …and takes no quote
    { kind: 'looks', count: 9 },
    { kind: 'looks', count: 2, bogus: 1 },
    { kind: 'looks', count: 2, model: 'nano-banana-3@fal' },
  ]) {
    const r = await api.post(`/api/cast/drafts/${d.id}/estimate`, body);
    assert.equal(r.statusCode, 400, `${JSON.stringify(body)} → ${r.body}`);
  }

  setEnv('IMAGE_CUSTOM_FAMILY=gpt-image\nIMAGE_CUSTOM_T2I=my/custom-t2i\n');
  const c = await S.newDraft({ name: 'Customer', model: 'custom@fal' });
  assert.equal(c.model, 'custom@fal');
  assert.deepEqual(c.custom, { provider: 'fal', family: 'gpt-image', t2i: 'my/custom-t2i', edit: null }, 'the endpoints are snapshotted into the draft');
  const unknown = await api.post(`/api/cast/drafts/${c.id}/estimate`, { kind: 'looks', count: 2 });
  assert.equal(unknown.statusCode, 200, unknown.body);
  assert.equal(unknown.json().estUsd, null, 'unknown is null');
  assert.notEqual(unknown.json().estUsd, 0, 'never $0');
  assert.equal(unknown.json().unknownPrice, true);
  setEnv('');
});

// ── selection ───────────────────────────────────────────────────────────────
test('PUT …/selection: hero + views (+ one-line descriptions) recorded; a bad pick is a 400 with draft.json byte-identical', async () => {
  const d = await S.newDraft({ name: 'Picky' });
  await S.seedImages(d.id, 3);
  const res = await api.put(`/api/cast/drafts/${d.id}/selection`, { hero: 'i001', views: ['i002'], descriptions: { i002: 'from the left' } });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(res.json().draft.selection, { hero: 'i001', views: ['i002'], descriptions: { i002: 'from the left' } });
  assert.deepEqual(S.draftJson(d.id).selection, { hero: 'i001', views: ['i002'], descriptions: { i002: 'from the left' } });
  const bytes = S.draftBytes(d.id);
  for (const body of [
    { hero: 'i009', views: [] },
    { hero: '../i001', views: [] },
    { hero: 'i001', views: 'i002' },
    { hero: 'i001', views: ['i001'] },
    { hero: 'i001', views: [], bogus: 1 },
    { hero: 'i001', views: [], descriptions: { i002: 'x'.repeat(201) } },
    { hero: 'i001', views: [], descriptions: 'front' },
  ]) {
    const r = await api.put(`/api/cast/drafts/${d.id}/selection`, body);
    assert.equal(r.statusCode, 400, `${JSON.stringify(body)} → ${r.body}`);
  }
  assert.deepEqual(S.draftBytes(d.id), bytes);
});

/**
 * A draft whose look (i001) is chosen and for which a child that is still alive (this process) is drawing one view per
 * name. `arrive(id, …)` is what that child does as each is finished: the picture, then its journal. draft.json is the
 * server's, and stays as it is.
 */
async function drawingViews(name, views) {
  const d = await S.newDraft({ name });
  await S.seedImages(d.id, 1);
  assert.equal((await api.put(`/api/cast/drafts/${d.id}/selection`, { hero: 'i001', views: [], descriptions: { i001: 'front, smiling' } })).statusCode, 200);
  const dir = S.draftDir(d.id);
  const stored = await cd.readDraft(dir);
  const { request, draftPatch } = cd.planBatch(stored, { kind: 'views', heroId: 'i001', views: views.map((view) => ({ view })) }, { caps: im.imageCapsFor(stored.model), prices: {} });
  await cd.writeRequest(dir, request);
  await cd.writeDraft(dir, { ...stored, ...draftPatch, batches: draftPatch.batches.map((b) => ({ ...b, pid: process.pid })) });
  const at = new Date().toISOString();
  const journal = { v: 1, batchId: request.batchId, pid: process.pid, startedAt: at, endedAt: null, state: 'running', images: {} };
  const arrive = async (id, state = 'running') => {
    fs.copyFileSync(path.join(dir, 'images', 'i001.png'), path.join(dir, 'images', `${id}.png`));
    journal.images[id] = { status: 'done', submits: 1, requestId: `req_${id}`, submittedAt: at, completedAt: at, file: `images/${id}.png`, error: null };
    await cd.writeJournal(dir, request.batchId, { ...journal, state, endedAt: state === 'running' ? null : at });
  };
  return { id: d.id, arrive };
}
const setOf = (d) => [d.selection.hero, ...d.selection.views];

test('a view that arrives is in the set of the next GET, before anything is written; the next write keeps image and set together; taken out, it stays out, over a restart too', async () => {
  const { id, arrive } = await drawingViews('Joiner', ['profile', 'three-quarter']);
  const bytes = S.draftBytes(id);
  await arrive('i002');
  for (let n = 0; n < 2; n += 1) assert.deepEqual((await S.view(id)).selection, { hero: 'i001', views: ['i002'], descriptions: { i001: 'front, smiling' } });
  assert.deepEqual(S.draftBytes(id), bytes, 'a GET writes nothing');
  assert.equal((await api.patch(`/api/cast/drafts/${id}`, { brief: { look: 'grey bun' } })).statusCode, 200);
  assert.deepEqual([S.draftJson(id).images[1].status, setOf(S.draftJson(id))], ['done', ['i001', 'i002']]);

  const out = await api.put(`/api/cast/drafts/${id}/selection`, { hero: 'i001', views: [], expect: { hero: 'i001', views: ['i002'] } });
  assert.equal(out.statusCode, 200, out.body);
  await arrive('i003', 'done');
  assert.deepEqual(setOf(await S.view(id)), ['i001', 'i003'], 'the one that arrived since, and not the one that was taken out');

  // The server stops here: i003 is in its journal, and nowhere in draft.json.
  assert.equal(S.draftJson(id).images[2].status, 'pending');
  const again = await bootCastStudio({
    name: 'cast-flow-again', mocks: false,
    beforeBoot: (dirs) => fs.cpSync(S.draftDir(id), path.join(dirs.studio, 'drafts', id), { recursive: true }),
  });
  try {
    assert.deepEqual([again.draftJson(id).images[2].status, setOf(again.draftJson(id))], ['done', ['i001', 'i003']], 'both written by the startup\'s recovery');
    assert.deepEqual(setOf(await again.view(id)), ['i001', 'i003']);
  } finally { await again.close(); }
});

test('whichever write first holds a view that arrived holds the set it joined, too: an edit, a profile, a cancel, an order, a job that ends, a discard', async () => {
  const landed = (id) => [S.draftJson(id).images.find((x) => x.id === 'i002')?.status, setOf(S.draftJson(id))];
  for (const [what, write] of [
    ['Edit', (id) => api.patch(`/api/cast/drafts/${id}`, { brief: { description: 'Somebody else' } })],
    ['Profile', (id) => api.put(`/api/cast/drafts/${id}/profile`, { markdown: '# Writer\n' })],
    ['Cancel', (id) => api.post(`/api/cast/drafts/${id}/batches/b001/cancel`)],
    ['Order', (id) => S.order(id, { kind: 'looks', count: 1, clientToken: token() })],
    ['Draft', (id) => S.draftProfile(id)],
  ]) {
    const { id, arrive } = await drawingViews(`Writer ${what}`, ['profile']);
    await arrive('i002');
    const r = await write(id);
    assert.ok(r.statusCode < 300, `${what}: ${r.body}`);
    assert.deepEqual(landed(id), ['done', ['i001', 'i002']], what);
    await S.waitIdle(id);
  }
  const gone = await drawingViews('Writer Discard', ['profile']);
  await gone.arrive('i002', 'done');
  assert.equal((await api.post(`/api/cast/drafts/${gone.id}/discard`)).statusCode, 200);
  assert.deepEqual([S.draftJson(gone.id).status, ...landed(gone.id)], ['discarded', 'done', ['i001', 'i002']]);

  // Drawn by the real child: nobody but the end of its job writes.
  const d = await S.newDraft({ name: 'Writer End' });
  await S.seedImages(d.id, 1);
  assert.equal((await api.put(`/api/cast/drafts/${d.id}/selection`, { hero: 'i001', views: [] })).statusCode, 200);
  const order = await S.order(d.id, { kind: 'views', heroId: 'i001', views: [{ view: 'full-body' }, { view: 'three-quarter' }], clientToken: token() });
  assert.equal(order.statusCode, 202, order.body);
  await S.waitBatch(d.id, order.json().batch.id);
  assert.deepEqual(setOf(S.draftJson(d.id)), ['i001', 'i003', 'i002'], 'in send order');
});

test('PUT …/selection with `expect`: the set the page worked from — one that moved meanwhile, be it only by a view that arrived, is a 409 with draft.json byte-identical', async () => {
  const { id, arrive } = await drawingViews('Expectant', ['three-quarter', 'profile']);
  const put = (body) => api.put(`/api/cast/drafts/${id}/selection`, body);
  await arrive('i002');
  const bytes = S.draftBytes(id);
  for (const expect of [{ hero: 'i001', views: [] }, { hero: null, views: [] }, { hero: 'i002', views: ['i002'] }, { hero: 'i001', views: ['i003'] }, { hero: 'i001', views: ['i002', 'i003'] }]) {
    // what is asked for could not be saved either (i003 is not there yet): the set that moved is what has to be said
    const r = await put({ hero: 'i001', views: ['i003'], expect });
    assert.equal(r.statusCode, 409, `${JSON.stringify(expect)} → ${r.body}`);
    assert.match(r.json().error, /changed since this page showed it — nothing was changed/);
    assert.match(r.json().hint, /i001, i002/, 'and what it holds now');
  }
  assert.deepEqual(S.draftBytes(id), bytes, 'not even the fold was written');

  for (const expect of [null, 'i001', [], {}, { hero: 'i001' }, { views: [] }, { hero: 7, views: [] }, { hero: 'i001', views: 'i002' }, { hero: 'i001', views: [2] },
    { hero: '../i001', views: [] }, { hero: 'i001', views: ['x'] }, { hero: 'i001', views: ['i002'], descriptions: {} }]) {
    const r = await put({ hero: 'i001', views: ['i002'], expect });
    assert.equal(r.statusCode, 400, `${JSON.stringify(expect)} → ${r.body}`);
  }
  assert.deepEqual(S.draftBytes(id), bytes);

  const ok = await put({ hero: 'i001', views: [], expect: { hero: 'i001', views: ['i002'] } });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.deepEqual(S.draftJson(id).selection, { hero: 'i001', views: [], descriptions: { i001: 'front, smiling' } }, 'descriptions left out stay as they are');

  // In order: each view is a numbered file of the save.
  await arrive('i003');
  assert.equal((await put({ hero: 'i001', views: ['i002', 'i003'], expect: { hero: 'i001', views: ['i003'] } })).statusCode, 200);
  assert.equal((await put({ hero: 'i001', views: [], expect: { hero: 'i001', views: ['i003', 'i002'] } })).statusCode, 409);

  const fresh = await S.newDraft({ name: 'Unchosen' });
  await S.seedImages(fresh.id, 1);
  const first = await api.put(`/api/cast/drafts/${fresh.id}/selection`, { hero: 'i001', views: [], expect: { hero: null, views: [] } });
  assert.equal(first.statusCode, 200, first.body);
});

// ── discard and delete ──────────────────────────────────────────────────────
test('POST …/discard is soft (then the draft takes no work); DELETE needs the image count — wrong or missing count is refused, the right one removes the folder', async () => {
  const d = await S.newDraft({ name: 'Gone' });
  await S.seedImages(d.id, 2);
  const res = await api.post(`/api/cast/drafts/${d.id}/discard`);
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().draft.status, 'discarded');
  assert.equal(S.draftJson(d.id).status, 'discarded');
  const p0 = S.imagePosts();
  assert.equal((await api.patch(`/api/cast/drafts/${d.id}`, { style: 'anime' })).statusCode, 409);
  assert.equal((await api.post(`/api/cast/drafts/${d.id}/estimate`, { kind: 'looks', count: 1 })).statusCode, 409);
  assert.equal((await S.order(d.id, { kind: 'looks', count: 1, clientToken: token() })).statusCode, 409);
  assert.equal(S.imagePosts(), p0, 'a discarded draft buys nothing');

  for (const q of ['?images=3', '?images=1', '', '?images=abc', '?images=-2', '?images=2.0x']) {
    const r = await api.del(`/api/cast/drafts/${d.id}${q}`);
    assert.ok([400, 409].includes(r.statusCode), `${q || '(no count)'} → ${r.statusCode}`);
    if (/^\?images=\d+$/.test(q)) assert.equal(r.statusCode, 409, `${q}: a count that does not match is a 409`);
    assert.ok(fs.existsSync(path.join(S.draftDir(d.id), 'draft.json')), `${q}: the draft is still on disk`);
  }
  const ok = await api.del(`/api/cast/drafts/${d.id}?images=2&done=2&updatedAt=${encodeURIComponent((await S.view(d.id)).updatedAt)}`);
  assert.equal(ok.statusCode, 200, ok.body);
  assert.ok(!fs.existsSync(S.draftDir(d.id)), 'the folder is gone');
  assert.ok(!fs.readdirSync(path.join(S.dirs.studio, 'drafts')).some((f) => f.includes(d.id)), 'and no tombstone is left behind');
  assert.equal((await api.get(`/api/cast/drafts/${d.id}`)).statusCode, 404);

  const open = await S.newDraft({ name: 'Open' });
  assert.equal((await api.del(`/api/cast/drafts/${open.id}?images=0&done=0&updatedAt=${encodeURIComponent((await S.view(open.id)).updatedAt)}`)).statusCode, 200, 'an open draft with nothing pending can be deleted too');
});

// ── settings default ────────────────────────────────────────────────────────
test('/api/settings/defaults gains imageModel ↔ IMAGE_MODEL: valid saved, invalid 400 (naming the ids) with .env untouched, "" clears', async () => {
  setEnv('');
  let d = (await api.get('/api/settings/defaults')).json();
  assert.equal(d.imageModel, null);
  assert.ok('backend' in d, 'the render defaults are still there');

  let res = await api.post('/api/settings/defaults', { imageModel: 'nano-banana-3@segmind' });
  assert.equal(res.statusCode, 200, res.body);
  assert.match(fs.readFileSync(S.envFile, 'utf8'), /^IMAGE_MODEL=nano-banana-3@segmind$/m);
  assert.equal((await api.get('/api/settings/defaults')).json().imageModel, 'nano-banana-3@segmind');

  const envBytes = fs.readFileSync(S.envFile);
  for (const bad of ['bogus', 'gpt-image-2.6-sunburst', '__proto__@fal', 'nano-banana-3@replicate', 7]) {
    res = await api.post('/api/settings/defaults', { imageModel: bad });
    assert.equal(res.statusCode, 400, `${bad} → ${res.body}`);
    assert.match(errOf(res), /gpt-image-2\.6-sunburst@fal/, 'the refusal names the accepted ids');
  }
  assert.deepEqual(fs.readFileSync(S.envFile), envBytes, 'a refused value writes nothing');

  res = await api.post('/api/settings/defaults', { imageModel: '' });
  assert.equal(res.statusCode, 200, res.body);
  d = (await api.get('/api/settings/defaults')).json();
  assert.equal(d.imageModel, null, 'cleared');
  assert.doesNotMatch(fs.readFileSync(S.envFile, 'utf8'), /^IMAGE_MODEL=\S/m);
  setEnv('');
});

// ── events ──────────────────────────────────────────────────────────────────
test('GET …/events (SSE over a real socket): the snapshot first, then this draft\'s events; the global stream gets cast-status and never run-activity for cast: channels', async () => {
  const d = await S.newDraft({ name: 'Streamer' });
  const s = await S.sse(`/api/cast/drafts/${d.id}/events`);
  assert.equal(s.status, 200);
  assert.match(String(s.headers['content-type']), /text\/event-stream/);
  const g = await S.sse('/api/events');
  const snap = await s.next();
  assert.equal(snap.type, 'snapshot', 'the first event is the snapshot');
  assert.equal(snap.draft.id, d.id);

  const res = await api.patch(`/api/cast/drafts/${d.id}`, { brief: { look: 'streamed' } });
  assert.equal(res.statusCode, 200);
  const evt = await s.next((e) => e.type === 'draft');
  assert.ok(evt, 'a PATCH is announced on the draft\'s own stream');
  const status = await g.next((e) => e.type === 'cast-status' && e.draftId === d.id);
  assert.equal(status.status, 'open');
  assert.ok('active' in status && 'updatedAt' in status);
  await sleep(300);
  assert.ok(!g.events.some((e) => e.type === 'run-activity' && String(e.runId).startsWith('cast:')),
    'a cast channel is not a run: the global stream never wraps it as run-activity');
  s.close();
  g.close();

  assert.equal((await api.get('/api/cast/drafts/20200101-000000-0000/events')).statusCode, 404);
  assert.ok([400, 404].includes((await api.get('/api/cast/drafts/..%2f..%2fx/events')).statusCode));
});

// ── body limits ─────────────────────────────────────────────────────────────
test('an oversized body is a 413 that quotes THE ROUTE\'s limit (not the global 8 MiB), and nothing is written', async () => {
  const d = await S.newDraft({ name: 'Bulky' });
  const before = studioTree();
  const bytes = S.draftBytes(d.id);
  const big = 'x'.repeat(256 * 1024);
  for (const [method, url, body] of [
    ['POST', '/api/cast/drafts', { name: 'Huge', description: big }],
    ['PATCH', `/api/cast/drafts/${d.id}`, { brief: { look: big } }],
    ['POST', `/api/cast/drafts/${d.id}/batches`, { kind: 'edit', imageId: 'i001', instruction: big, clientToken: token() }],
  ]) {
    const res = await api.raw(method, url, body);
    assert.equal(res.statusCode, 413, `${method} ${url} → ${res.statusCode}`);
    const m = /(\d+)-byte/.exec(res.json().error);
    assert.ok(m, `the 413 states the limit in bytes: ${res.json().error}`);
    const limit = Number(m[1]);
    assert.ok(limit > 0 && limit < 1024 * 1024, `${method} ${url}: a cast route has a small limit of its own (got ${limit})`);
    assert.notEqual(limit, 8 * 1024 ** 2, 'not the global ceiling');
    assert.match(res.json().hint, /nothing was saved|nothing was (written|sent)/i);
  }
  assert.deepEqual(studioTree(), before);
  assert.deepEqual(S.draftBytes(d.id), bytes);
});

// ── a terminal command holding the draft ────────────────────────────────────
test('a terminal command holds the draft\'s writer lock: every write is a 409 with the lock\'s own message, reads still answer, and the lock is never broken', async () => {
  const d = await S.newDraft({ name: 'Locked' });
  await S.seedImages(d.id, 1);
  const bytes = S.draftBytes(d.id);
  const { lock, release } = S.holdLock(d.id, { command: 'cast-images' });
  const owner = fs.readFileSync(path.join(lock, 'owner.json'));
  const p0 = S.imagePosts();
  try {
    for (const [method, url, body] of [
      ['PATCH', `/api/cast/drafts/${d.id}`, { brief: { look: 'x' } }],
      ['PUT', `/api/cast/drafts/${d.id}/selection`, { hero: 'i001', views: [] }],
      ['POST', `/api/cast/drafts/${d.id}/discard`, {}],
      ['POST', `/api/cast/drafts/${d.id}/batches`, { kind: 'looks', count: 1, clientToken: token(), quote: NO_QUOTE }],
      ['DELETE', `/api/cast/drafts/${d.id}?images=1`, undefined],
    ]) {
      const res = await api.raw(method, url, body);
      assert.equal(res.statusCode, 409, `${method} ${url} → ${res.body}`);
      assert.match(res.json().error, /already working on draft/, 'the lock\'s own refusal');
      assert.match(res.json().error, /cast-images \(pid \d+/, 'naming who holds it');
      assert.ok(res.json().hint, 'with the way out');
      // The engine's refusal names the lock by its full path (right in a terminal); on the wire it
      // is the studio-relative path, still enough to find a leftover lock.
      noAbsolutePaths(res, `${method} under a held lock`);
      assert.ok(res.json().error.includes(`<studio>/drafts/${d.id}/.writer.lock`), `it names the lock to delete: ${res.json().error}`);
    }
    assert.equal((await api.get(`/api/cast/drafts/${d.id}`)).statusCode, 200, 'a read never waits on (or takes) the lock');
    assert.equal((await api.get('/api/cast/drafts')).statusCode, 200);
    assert.equal((await api.post(`/api/cast/drafts/${d.id}/estimate`, { kind: 'looks', count: 1 })).statusCode, 200, 'a quote writes nothing, so it still answers');
    assert.deepEqual(S.draftBytes(d.id), bytes, 'draft.json unchanged');
    assert.equal(S.imagePosts(), p0, 'nothing was sent');
    assert.ok(fs.existsSync(path.join(S.draftDir(d.id), 'images', 'i001.png')), 'nothing was deleted');
    assert.deepEqual(fs.readFileSync(path.join(lock, 'owner.json')), owner, 'the lock is never broken or taken over');
  } finally { release(); }
  const after = await api.patch(`/api/cast/drafts/${d.id}`, { brief: { look: 'now' } });
  assert.equal(after.statusCode, 200, 'once the terminal command is done, the studio writes again');
  assert.ok(!fs.existsSync(lock), 'and the studio released its own lock');
});

// ── paid batches, end to end (leg A2-5) ─────────────────────────────────────
let main; // the draft the rest of this file builds a character from
const queueSeen = []; // every job the global stream showed, for the kind/lane map

test('looks: 202 with the quote and the queue slot; the request file is written first; the real child buys exactly one image per POST; the view serves the images', async () => {
  const g = await S.sse('/api/events');
  const d = await S.newDraft({ name: 'Bea', model: SUNBURST_FAL });
  main = d.id;
  const own = await S.sse(`/api/cast/drafts/${main}/events`);
  const p0 = S.imagePosts();
  const res = await S.order(main, { kind: 'looks', count: 2, clientToken: token() });
  assert.equal(res.statusCode, 202, res.body);
  const body = res.json();
  assert.equal(body.batch.id, 'b001');
  assert.equal(body.batch.kind, 'looks');
  assert.equal(body.batch.state, 'queued');
  assert.equal(body.batch.jobId, `cast:${main}/b001`);
  assert.match(body.queued.id, /^j\d+$/);
  assert.equal(typeof body.queued.position, 'number');
  assert.equal(body.estUsd, 0.1054);
  assert.ok(!body.unknownPrice);
  noAbsolutePaths(res, 'batch');

  const reqFile = path.join(S.draftDir(main), 'batches', 'b001.request.json');
  assert.ok(fs.existsSync(reqFile), 'the work order exists before anyone can run it');
  const request = JSON.parse(fs.readFileSync(reqFile, 'utf8'));
  assert.equal(request.kind, 'looks');
  assert.equal(request.model, SUNBURST_FAL);
  assert.equal(request.estUsd, 0.1054, 'priced with the server\'s table — the quote and the order are one document');
  assert.equal(request.pid, process.pid, 'the writer\'s pid rides in the request');

  const b = await S.waitBatch(main, 'b001');
  assert.equal(b.state, 'done', JSON.stringify(b));
  assert.equal(S.imagePosts() - p0, 2, 'exactly one paid POST per image');
  assert.equal(b.queueId, body.queued.id, 'the queue slot is recorded on the batch');
  assert.ok(Number.isInteger(b.pid) && b.pid > 0, 'and the child\'s pid');

  const v = await S.view(main);
  for (const id of ['i001', 'i002']) {
    const img = v.images.find((x) => x.id === id);
    assert.equal(img.status, 'done');
    assert.equal(img.role, 'look');
    assert.equal(img.url, `/api/media/elements/studio/drafts/${main}/images/${id}.png`, 'served by the existing media route');
    const media = await api.get(img.url);
    assert.equal(media.statusCode, 200);
    assert.ok(media.rawPayload.subarray(0, 8).equals(PNG_SIG), 'real PNG bytes');
  }
  assert.equal(v.totals.estUsd, 0.1054);
  assert.equal(v.totals.billedUsd, 0, 'fal GPT Image reports no bill: the estimate stands, labelled as one');
  const disk = S.draftJson(main);
  const rows = disk.ledger.filter((r) => r.batchId === 'b001');
  assert.equal(rows.length, 1, 'one ledger row per batch, persisted');
  assert.equal(rows[0].images, 2);
  assert.equal(rows[0].estUsd, 0.1054);

  const job = await g.next((e) => e.type === 'job-status' && e.jobId === `cast:${main}/b001` && e.state === 'done', 20000);
  assert.equal(job.draftId, main);
  assert.equal(job.kind, 'cast-looks');
  const states = g.events.filter((e) => e.type === 'job-status' && e.jobId === `cast:${main}/b001`).map((e) => e.state);
  assert.deepEqual(states, ['queued', 'running', 'done'], 'the global stream follows the job from the queue to its end');
  assert.ok(g.events.some((e) => e.type === 'cast-status' && e.draftId === main), 'and the draft\'s status');
  assert.ok(!g.events.some((e) => e.type === 'run-activity'), 'a cast job is not a run: the global stream never reports it as run activity');
  // The draft's own stream: every image's outcome as the child reported it, then the batch's end.
  await own.next((e) => e.type === 'batch' && e.batchId === 'b001' && e.state === 'done', 10000);
  for (const id of ['i001', 'i002']) {
    assert.ok(own.events.some((e) => e.type === 'image' && e.batchId === 'b001' && e.imageId === id && e.state === 'done'), `${id} done on the draft's stream`);
  }
  queueSeen.push(...g.events.filter((e) => e.type === 'queue').flatMap((e) => [...(e.active ?? []), ...(e.queued ?? [])]));
  g.close();
  own.close();
});

test('billed replaces estimated: when the provider reports a cost (nano-banana-3@fal), the totals and the ledger show the BILL, not the quote', async () => {
  const d = await S.newDraft({ name: 'Biller', model: 'nano-banana-3@fal' });
  S.fal.opts.imageCost = 0.039;
  try {
    const p0 = S.imagePosts();
    const res = await S.order(d.id, { kind: 'looks', count: 2, clientToken: token() });
    assert.equal(res.statusCode, 202, res.body);
    assert.equal(res.json().estUsd, 0.0828, 'quoted at the table rate before the click');
    const b = await S.waitBatch(d.id, res.json().batch.id);
    assert.equal(b.state, 'done', JSON.stringify(b));
    assert.equal(S.imagePosts() - p0, 2);
    assert.equal(b.billedUsd, 0.078);
    const v = await S.view(d.id);
    assert.equal(v.totals.billedUsd, 0.078, 'what fal reported it charged');
    assert.equal(v.totals.estUsd, 0, 'an estimate never stands beside a bill for the same image');
    for (const id of b.imageIds) assert.equal(v.images.find((x) => x.id === id).provenance.billedUsd, 0.039);
    const row = S.draftJson(d.id).ledger.find((r) => r.batchId === b.id);
    assert.equal(row.billedUsd, 0.078);
    assert.equal(row.billedSource, 'provider');
    const listed = (await api.get('/api/cast/drafts')).json().drafts.find((x) => x.id === d.id);
    assert.equal(listed.totals.billedUsd, 0.078, 'the list shows the same bill');
    const edit = { kind: 'edit', imageId: b.imageIds[0], preset: 'clean-front' };
    const quote = await api.post(`/api/cast/drafts/${d.id}/estimate`, edit);
    assert.equal(quote.statusCode, 200, quote.body);
    assert.equal(quote.json().estUsd, 0.0512);
    assert.equal(S.imagePosts() - p0, 2, 'quoting a clean front is free');
    const paid = await S.order(d.id, { ...edit, clientToken: token() });
    assert.equal(paid.statusCode, 202, paid.body);
    const request = JSON.parse(fs.readFileSync(path.join(S.draftDir(d.id), 'batches', 'b002.request.json'), 'utf8'));
    assert.equal(request.items[0].estUsd, 0.0512);
    assert.equal(request.estUsd, quote.json().estUsd);
    assert.equal((await S.waitBatch(d.id, paid.json().batch.id)).billedUsd, 0.039);
    assert.equal(S.imagePosts() - p0, 3);
  } finally { delete S.fal.opts.imageCost; }
});

test('an UNPRICED model (custom@fal): the order says estUsd null + unknownPrice — never $0 — its row stays unknown, and a cost the provider returns is adopted as the bill', async () => {
  setEnv('IMAGE_CUSTOM_FAMILY=gpt-image\nIMAGE_CUSTOM_T2I=my/custom-t2i\n');
  S.fal.opts.imagePaths = ['my/custom-t2i']; // the mock serves the custom endpoint as an image model
  try {
    const d = await S.newDraft({ name: 'Unpriced', model: 'custom@fal' });
    const p0 = S.imagePosts();
    const res = await S.order(d.id, { kind: 'looks', count: 2, clientToken: token() });
    assert.equal(res.statusCode, 202, res.body);
    assert.equal(res.json().estUsd, null, 'an unknown price is null on the order');
    assert.notEqual(res.json().estUsd, 0, 'never $0');
    assert.equal(res.json().unknownPrice, true, 'and the order says it is unknown');
    const reqFile = path.join(S.draftDir(d.id), 'batches', `${res.json().batch.id}.request.json`);
    const request = JSON.parse(fs.readFileSync(reqFile, 'utf8'));
    assert.equal(request.estUsd, null, 'the work order carries no made-up price');
    assert.ok(request.items.every((it) => it.estUsd == null), 'nor does any image in it');
    const b = await S.waitBatch(d.id, res.json().batch.id);
    assert.equal(b.state, 'done', JSON.stringify(b));
    assert.equal(S.imagePosts() - p0, 2, 'one POST per image, to the custom endpoint');
    const v = await S.view(d.id);
    assert.equal(v.totals.unpriced, true, 'the totals say a price is unknown');
    const row = v.ledger.find((r) => r.batchId === b.id);
    assert.equal(row.estUsd, null, 'the row reads unknown, never "$0.00"');
    assert.equal(row.unpriced, true);
    assert.equal((await api.get('/api/cast/drafts')).json().drafts.find((x) => x.id === d.id).totals.unpriced, true, 'the list says so too');
    // A page names this model by its endpoint: the draft's own, which the settings may have left since, and each image's.
    setEnv('IMAGE_CUSTOM_FAMILY=gpt-image\nIMAGE_CUSTOM_T2I=my/other-t2i\n');
    assert.equal((await api.get('/api/cast/image-models')).json().custom.t2i, 'my/other-t2i');
    const told = await S.view(d.id);
    assert.deepEqual([told.custom.t2i, ...told.images.map((i) => i.provenance.target)], ['my/custom-t2i', 'my/custom-t2i', 'my/custom-t2i']);

    // The provider reports what it charged: that is the bill (a custom model has no price of its own).
    S.fal.opts.imageCost = 0.031;
    const again = await S.order(d.id, { kind: 'looks', count: 1, clientToken: token() });
    assert.equal(again.statusCode, 202, again.body);
    assert.equal(again.json().estUsd, null, 'still quoted as unknown before the click');
    assert.equal(again.json().unknownPrice, true);
    const b2 = await S.waitBatch(d.id, again.json().batch.id);
    assert.equal(b2.state, 'done', JSON.stringify(b2));
    assert.equal(b2.billedUsd, 0.031);
    const v2 = await S.view(d.id);
    const row2 = v2.ledger.find((r) => r.batchId === b2.id);
    assert.equal(row2.billedUsd, 0.031, 'the provider\'s own figure is the bill');
    assert.equal(row2.billedSource, 'provider');
    assert.equal(v2.totals.billedUsd, 0.031);
    assert.equal(v2.totals.unpriced, true, 'the first batch stays unknown — a later bill never prices it after the fact');
  } finally {
    delete S.fal.opts.imagePaths;
    delete S.fal.opts.imageCost;
    setEnv('');
  }
});

test('views, edit, more and restyle each run on the mock at their quoted price, one POST per image, on the cast lane under their queue kinds', async () => {
  const g = await S.sse('/api/events');
  const run = async (body, est, n) => {
    const p0 = S.imagePosts();
    const res = await S.order(main, { ...body, clientToken: token() });
    assert.equal(res.statusCode, 202, `${body.kind}: ${res.body}`);
    assert.equal(res.json().estUsd, est, `${body.kind}: the quoted price`);
    const b = await S.waitBatch(main, res.json().batch.id);
    assert.equal(b.state, 'done', `${body.kind}: ${JSON.stringify(b)}`);
    assert.equal(S.imagePosts() - p0, n, `${body.kind}: exactly ${n} POST(s)`);
    return res.json().batch;
  };
  const views = await run({ kind: 'views', heroId: 'i001', views: [{ view: 'three-quarter' }, { view: 'full-body' }] }, 0.0939, 2);
  const edit = await run({ kind: 'edit', imageId: 'i001', instruction: 'make the apron blue' }, 0.0527, 1);
  const more = await run({ kind: 'more', imageId: 'i001', count: 1 }, 0.0527, 1);
  const restyle = await run({ kind: 'restyle', imageId: 'i001' }, 0.0527, 1);

  const v = await S.view(main);
  const [i3, i4] = views.imageIds.map((id) => v.images.find((x) => x.id === id));
  assert.deepEqual([i3.role, i3.view, i3.parentId], ['view', 'three-quarter', 'i001']);
  assert.deepEqual([i4.role, i4.view, i4.parentId], ['view', 'full-body', 'i001'], 'every view is drawn from the hero');
  assert.equal(v.images.find((x) => x.id === edit.imageIds[0]).role, 'edit');
  assert.equal(v.images.find((x) => x.id === more.imageIds[0]).role, 'variation');
  assert.equal(v.images.find((x) => x.id === restyle.imageIds[0]).parentId, 'i001');

  queueSeen.push(...g.events.filter((e) => e.type === 'queue').flatMap((e) => [...(e.active ?? []), ...(e.queued ?? [])]));
  g.close();
  const kindOf = (bid) => queueSeen.find((j) => j.runId === `cast:${main}/${bid}`);
  for (const [bid, kind] of [['b001', 'cast-looks'], [views.id, 'cast-views'], [edit.id, 'cast-edit'], [more.id, 'cast-looks'], [restyle.id, 'cast-edit']]) {
    const j = kindOf(bid);
    assert.ok(j, `${bid} was seen in the queue`);
    assert.equal(j.lane, 'cast', `${bid} rides the cast lane`);
    assert.equal(j.kind, kind, `${bid} is queued as ${kind}`);
  }
});

test('"Check again" with nothing accepted-but-unfetched is a 400 — and sends nothing', async () => {
  const p0 = S.mockRequests();
  const res = await api.post(`/api/cast/drafts/${main}/batches/b001/retrieve`);
  assert.equal(res.statusCode, 400, res.body);
  assert.match(res.json().error, /nothing to check/i);
  assert.equal(S.mockRequests(), p0);
});

// ── the profile draft (LLM, plan lane) ──────────────────────────────────────
test('POST …/profile drafts it with your LLM on the PLAN lane — one LLM call, no image spend — and records profile/draft-1.md', async () => {
  const g = await S.sse('/api/events');
  const llm0 = S.llmCalls();
  const p0 = S.imagePosts();
  const before = await S.view(main);
  const res = await S.draftProfile(main);
  assert.equal(res.statusCode, 202, res.body);
  assert.match(res.json().queued.id, /^j\d+$/);
  assert.match(res.json().note, /^Uses your LLM, no image spend/, 'the cost is said: the person\'s LLM, and no image');
  assert.equal(res.json().profile.state, 'queued');
  assert.doesNotMatch(res.body, /\bfree\b/i, 'LLM work is never called free');
  const v = await waitFor(async () => {
    const x = await S.view(main);
    return ['ready', 'failed'].includes(x.profile?.state) && x;
  }, { timeoutMs: 30000, what: 'the profile draft' });
  assert.equal(v.profile.state, 'ready', JSON.stringify(v.profile));
  assert.equal(v.profile.file, 'profile/draft-1.md', 'draft-relative, never absolute');
  assert.equal(v.profile.drafts.length, 1);
  assert.equal(v.profile.drafts[0].file, 'profile/draft-1.md');
  assert.equal(v.profile.drafts[0].provider, 'claude');
  assert.equal(v.profile.drafts[0].model, 'fake');
  assert.ok(fs.existsSync(path.join(S.draftDir(main), 'profile', 'draft-1.md')));
  assert.equal(S.llmCalls() - llm0, 1, 'one LLM call');
  assert.equal(S.imagePosts(), p0, 'no image spend');
  // The LLM call is on the ledger, as the person's LLM cost — and never summed into the image spend.
  const rows = v.ledger.filter((r) => r.llm);
  assert.equal(rows.length, 1, 'one LLM row for one LLM call');
  assert.equal(rows[0].action, 'profile');
  assert.equal(rows[0].estUsd, null, 'an LLM cost is not ours to price — unknown, never $0');
  assert.equal(rows[0].billedUsd, null);
  assert.match(rows[0].note, /LLM cost, no image spend/);
  assert.deepEqual(v.totals, before.totals, 'the image totals are unchanged by an LLM row');
  assert.equal(v.ledger.length, before.ledger.length + 1);
  await waitFor(() => S.draftJson(main).profile?.state === 'ready', { what: 'the profile persisted in draft.json' });
  const q = g.events.filter((e) => e.type === 'queue').flatMap((e) => [...(e.active ?? []), ...(e.queued ?? [])]);
  const job = q.find((j) => new RegExp(`^cast:${main}/p\\d+$`).test(j.runId));
  assert.ok(job, 'queued as cast:<draft>/p<N>');
  assert.equal(job.lane, 'plan', 'LLM work stays in the LLM lane');
  assert.equal(job.kind, 'cast-profile');
  g.close();
});

test('while a profile job is pending, commit, discard, delete and a second profile are refused (409) — the paid answer would be thrown away', async () => {
  // A valid selection and a matching expectation: without the pending-job guard this commit would SAVE.
  assert.equal((await api.put(`/api/cast/drafts/${main}/selection`, { hero: 'i001', views: [] })).statusCode, 200);
  S.overlay.FAKE_LLM_SLEEP_MS = '4000';
  try {
    const res = await S.draftProfile(main);
    assert.equal(res.statusCode, 202, res.body);
    const imgs = (await S.view(main)).images.length;
    for (const [method, url, body] of [
      ['POST', `/api/cast/drafts/${main}/commit`, await S.expectFor(main)],
      ['POST', `/api/cast/drafts/${main}/discard`, {}],
      ['DELETE', `/api/cast/drafts/${main}?images=${imgs}`, undefined],
      ['POST', `/api/cast/drafts/${main}/profile`, { clientToken: token() }],
      // an edit would be overtaken in the person's view by the answer that is about to land
      ['PUT', `/api/cast/drafts/${main}/profile`, { markdown: '# Bea\n\nTyped while drafting.\n' }],
    ]) {
      const r = await api.raw(method, url, body);
      assert.equal(r.statusCode, 409, `${method} ${url} → ${r.body}`);
    }
    assert.equal(S.draftJson(main).status, 'open');
    assert.deepEqual(fs.readdirSync(S.dirs.refs), [], 'nothing was saved');
    assert.ok(!fs.existsSync(path.join(S.draftDir(main), 'profile', 'edited.md')), 'no edit was written');
    await waitFor(async () => (await S.view(main)).profile?.drafts?.length === 2, { timeoutMs: 30000, what: 'the second profile draft' });
  } finally { delete S.overlay.FAKE_LLM_SLEEP_MS; }
});

test('POST …/profile refusals before any LLM call: no name (400), a name that is now taken (409)', async () => {
  const llm0 = S.llmCalls();
  const nameless = await S.newDraft({ name: '' });
  const r1 = await S.draftProfile(nameless.id);
  assert.equal(r1.statusCode, 400, r1.body);
  const late = await S.newDraft({ name: 'Latecomer' });
  fs.writeFileSync(path.join(S.dirs.profiles, 'latecomer.md'), '# Latecomer\n');
  try {
    const r2 = await S.draftProfile(late.id);
    assert.equal(r2.statusCode, 409, r2.body);
  } finally { fs.rmSync(path.join(S.dirs.profiles, 'latecomer.md')); }
  await sleep(300);
  assert.equal(S.llmCalls(), llm0, 'ZERO LLM calls');
});

test('a profile draft whose LLM answers nothing ends `failed` with the child\'s own reason — no file, no LLM row, and it says the LLM may have been called', async () => {
  const d = await S.newDraft({ name: 'Quiet' });
  const llm0 = S.llmCalls();
  S.overlay.FAKE_LLM_PROFILE = 'empty';
  try {
    const res = await S.draftProfile(d.id);
    assert.equal(res.statusCode, 202, res.body);
    const v = await waitFor(async () => {
      const x = await S.view(d.id);
      return !['queued', 'running'].includes(x.profile.state) && x;
    }, { timeoutMs: 30000, what: 'the profile job to end' });
    assert.equal(v.profile.state, 'failed', JSON.stringify(v.profile));
    assert.match(v.profile.error, /empty profile/, 'the child\'s own refusal, not a generic "it failed"');
    assert.match(v.profile.error, /may have been called/, 'the LLM WAS asked: that is said, never hidden');
    assert.doesNotMatch(v.profile.error, /\bfree\b/i);
    assert.equal(v.profile.jobId, null, 'nothing is left pending');
    assert.deepEqual(v.profile.drafts, []);
    assert.ok(!v.ledger.some((r) => r.llm), 'no answer, no LLM row');
    assert.deepEqual(fs.readdirSync(path.join(S.draftDir(d.id), 'profile')).filter((f) => f.endsWith('.md')), [], 'no profile text written');
    assert.equal(JSON.parse(fs.readFileSync(path.join(S.draftDir(d.id), 'profile', 'p1.journal.json'), 'utf8')).state, 'failed', 'the job\'s own journal says how it ended');
    assert.equal(S.llmCalls() - llm0, 1);
    await waitFor(() => S.draftJson(d.id).profile?.state === 'failed', { what: 'the failure persisted' });
    // …and it is no longer pending: the draft takes a save, a discard, or another try.
    assert.equal((await api.post(`/api/cast/drafts/${d.id}/discard`)).statusCode, 200);
  } finally { delete S.overlay.FAKE_LLM_PROFILE; }
});

test('a profile folder that LINKS out of the draft is refused — no edit written through it, no LLM call for it', async () => {
  const d = await S.newDraft({ name: 'Linked' });
  const outside = path.join(S.dirs.tmp, 'outside-profile');
  fs.mkdirSync(outside, { recursive: true });
  const folder = path.join(S.draftDir(d.id), 'profile');
  fs.rmSync(folder, { recursive: true, force: true });
  fs.symlinkSync(outside, folder);
  const bytes = S.draftBytes(d.id);
  const llm0 = S.llmCalls();
  try {
    const put = await api.put(`/api/cast/drafts/${d.id}/profile`, { markdown: '# Linked\n\nWritten through a link?\n' });
    assert.equal(put.statusCode, 409, put.body);
    assert.match(put.json().error, /links elsewhere/);
    const post = await S.draftProfile(d.id);
    assert.equal(post.statusCode, 409, post.body);
    await sleep(300);
    assert.deepEqual(fs.readdirSync(outside), [], 'nothing written outside the draft');
    assert.deepEqual(S.draftBytes(d.id), bytes, 'draft.json byte-identical');
    assert.equal(S.llmCalls(), llm0, 'ZERO LLM calls');
  } finally { fs.rmSync(folder, { force: true }); fs.mkdirSync(folder); }

  // An edited.md that is itself a link out of the draft is REPLACED by the edit, never written through.
  const victim = path.join(outside, 'victim.md');
  fs.writeFileSync(victim, 'not yours\n');
  fs.symlinkSync(victim, path.join(folder, 'edited.md'));
  const res = await api.put(`/api/cast/drafts/${d.id}/profile`, { markdown: '# Linked\n\nMine.\n' });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(fs.readFileSync(victim, 'utf8'), 'not yours\n', 'the link target is untouched');
  assert.ok(fs.lstatSync(path.join(folder, 'edited.md')).isFile(), 'edited.md is now the draft\'s own file');
  assert.equal(fs.readFileSync(path.join(folder, 'edited.md'), 'utf8'), '# Linked\n\nMine.\n');
});

test('PUT …/profile saves the person\'s edit as profile/edited.md (≤ 6000 chars); bad bodies are a 400', async () => {
  const text = '# Bea\n\nEdited by hand.\n';
  const res = await api.put(`/api/cast/drafts/${main}/profile`, { markdown: text });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().draft.profile.state, 'edited');
  assert.equal(res.json().draft.profile.file, 'profile/edited.md');
  assert.equal(fs.readFileSync(path.join(S.draftDir(main), 'profile', 'edited.md'), 'utf8'), text);
  for (const body of [{ markdown: 'x'.repeat(6001) }, { markdown: 7 }, {}, { markdown: 'x', extra: 1 }]) {
    const r = await api.put(`/api/cast/drafts/${main}/profile`, body);
    assert.equal(r.statusCode, 400, `${JSON.stringify(body).slice(0, 60)} → ${r.body}`);
  }
  assert.equal(fs.readFileSync(path.join(S.draftDir(main), 'profile', 'edited.md'), 'utf8'), text, 'a refused edit changes nothing');
});

// A PUT replaces the whole text, so of two tabs the one typed into last would write over the other. An edit therefore names
// the text it was typed into (`expect`, the textRev of GET …/profile or of the last PUT), and over another one it is refused.
test('PUT …/profile with `expect`: over another text than it was based on, a 409 with profile/ and draft.json byte-identical; a writer who goes on from each answer, or whose answers are lost, is never refused', async () => {
  const d = await S.newDraft({ name: 'Two Writers' });
  const folder = path.join(S.draftDir(d.id), 'profile');
  const put = (body) => api.put(`/api/cast/drafts/${d.id}/profile`, body);
  const read = async () => (await api.get(`/api/cast/drafts/${d.id}/profile`)).json();
  const onDisk = () => [S.draftBytes(d.id), ...tree(folder).map((f) => [f, fs.readFileSync(path.join(folder, f))])];
  const taken = async (what, body) => {
    const r = await put(body);
    assert.equal(r.statusCode, 200, `${what}: ${r.body}`);
    const { textRev } = r.json();
    const now = await read();
    assert.equal(textRev, now.textRev, `${what}: the answer names the text the draft holds now`);
    if (body.markdown) assert.equal(now.text, body.markdown, what);
    return textRev;
  };
  const refused = async (what, body) => {
    const before = onDisk();
    const r = await put(body);
    assert.equal(r.statusCode, 409, `${what}: ${r.statusCode} ${r.body}`);
    assert.match(r.json().error, /changed since this page showed it.*nothing was written/, what);
    assert.deepEqual(onDisk(), before, `${what}: byte-identical`);
  };

  // No text of its own is null — also under another name, which makes another template.
  assert.deepEqual([(await read()).source, (await read()).textRev], ['template', null]);
  assert.equal((await api.patch(`/api/cast/drafts/${d.id}`, { brief: { name: 'Two Authors' } })).statusCode, 200);
  const first = await taken('the first words', { markdown: '# A', expect: null });
  await refused('the first words, in another tab', { markdown: '# B', expect: null });

  let rev = first;
  for (const markdown of ['# A\n\nShe hums.', '# A\n\nShe hums. Loudly.']) rev = await taken('one save after the other', { markdown, expect: rev });
  await refused('typed into the first words, in a tab that has not heard of the rest', { markdown: '# A, too', expect: first });

  // An answer that was lost: the same again, or more words since. The draft may hold that text by now.
  await taken('a save whose answer is lost', { markdown: 'One.', expect: rev });
  await taken('sent again', { markdown: 'One.', expect: rev });
  await taken('with what was typed since', { markdown: 'One. Two.', expect: rev, pending: 'One.' });
  await refused('another tab, whose lost save never arrived', { markdown: 'Uno. Due.', expect: rev, pending: 'Uno.' });

  // The revision is of the whole text: a save to the cast keeps 4000 characters of this one.
  const long = `${'x'.repeat(3000)}\n${'y'.repeat(1500)}`;
  rev = await taken('a long one', { markdown: long, expect: (await read()).textRev });
  const { rev: saved, capped } = await read();
  const after = await taken('a change past what a save keeps', { markdown: `${long}!`, expect: rev });
  assert.deepEqual([capped, (await read()).rev], [true, saved], 'a save would write the same');
  await refused('… is a change all the same', { markdown: `${long}?`, expect: rev });

  assert.equal(await taken('emptied: the template again', { markdown: '', expect: after }), null);
  await taken('emptied, and the answer lost', { markdown: '', expect: after });
  rev = await taken('and typed into', { markdown: 'Anew.', expect: null });

  // A new LLM draft takes the place of the text. The one it replaced is not brought back by a late save.
  assert.equal((await S.draftProfile(d.id)).statusCode, 202);
  await waitFor(() => S.draftJson(d.id).profile?.state === 'ready', { what: 'the LLM draft, on disk' });
  await S.waitIdle(d.id);
  await refused('words typed into the text that a draft replaced', { markdown: 'Anew. More.', expect: rev });
  await refused('… nor that very text', { markdown: 'Anew.', expect: rev });
  await taken('words typed into the new one', { markdown: 'Over it.', expect: (await read()).textRev });

  await taken('without `expect` the text is replaced as it is', { markdown: 'Whatever was there.' });
  const before = onDisk();
  for (const more of [{ expect: 7 }, { expect: 'rev' }, { expect: 'A'.repeat(64) }, { expect: null, pending: 7 }, { pending: 'x'.repeat(6001) }]) {
    const r = await put({ markdown: 'x', ...more });
    assert.equal(r.statusCode, 400, `${JSON.stringify(more).slice(0, 60)} → ${r.body}`);
  }
  assert.deepEqual(onDisk(), before);
});

// ── the save ────────────────────────────────────────────────────────────────
test('POST …/commit: the expectation must be what the person reviewed — the hero, the views IN ORDER, the profile rev; then the character is saved once — references, sidecars, profile, studio file', async () => {
  const sel = await api.put(`/api/cast/drafts/${main}/selection`, { hero: 'i001', views: ['i003', 'i004'], descriptions: { i003: 'three-quarter, calm' } });
  assert.equal(sel.statusCode, 200, sel.body);
  const { expect: E } = await S.expectFor(main);
  assert.deepEqual([E.name, E.hero, E.views, E.descriptions], ['Bea', 'i001', ['i003', 'i004'], { i003: 'three-quarter, calm' }]);
  assert.match(E.profile, /^[0-9a-f]{64}$/, 'GET …/profile gives the rev a save confirms');
  for (const [body, status, why] of [
    [{}, 400],
    [{ expect: { ...E, profile: undefined } }, 400, 'no profile rev'],
    [{ expect: { ...E, name: undefined } }, 400, 'no name'],
    [{ expect: { ...E, style: undefined } }, 400, 'no style'],
    [{ expect: { ...E, descriptions: undefined } }, 400, 'no descriptions'],
    [{ expect: { ...E, descriptions: { '../i001': 'x' } } }, 400],
    [{ expect: { ...E, descriptions: { i001: 7 } } }, 400],
    [{ expect: { ...E, name: 3 } }, 400],
    [{ expect: { ...E, style: 3 } }, 400],
    [{ expect: { ...E }, bogus: 1 }, 400],
    [{ expect: { ...E, force: true } }, 400],
    [{ expect: { hero: 'i001', count: 3, profile: E.profile } }, 400, 'the old {hero, count} shape is refused, never half-read'],
    [{ expect: { ...E, views: 'i003' } }, 400],
    [{ expect: { ...E, views: ['../i003'] } }, 400],
    [{ expect: { ...E, views: [3, 4] } }, 400],
    [{ expect: { ...E, views: ['i002', 'i003', 'i004', 'i005', 'i006', 'i007', 'i008'] } }, 400, 'a save is the hero plus 0–6 views'],
    [{ expect: { ...E, hero: '../i001' } }, 400],
    [{ expect: { ...E, profile: 'abc' } }, 400],
    [{ expect: 'i001' }, 400],
    [{ expect: { ...E, hero: 'i002' } }, 409, 'another hero'],
    [{ expect: { ...E, views: ['i003'] } }, 409, 'fewer views'],
    // The same hero and the same NUMBER of views — but not the set the person reviewed: each view is
    // a numbered reference file (-02, -03), so a reorder or a swap saves different files.
    [{ expect: { ...E, views: ['i004', 'i003'] } }, 409, 'the views reordered in another tab'],
    [{ expect: { ...E, views: ['i003', 'i002'] } }, 409, 'one view replaced in another tab'],
    [{ expect: { ...E, profile: NO_REV } }, 409, 'a profile other than the one reviewed'],
    // …and the name every file is called by, and the descriptions written beside each reference.
    [{ expect: { ...E, name: 'Bee' } }, 409, 'the character renamed in another tab'],
    [{ expect: { ...E, style: 'anime' } }, 409, 'another art style picked in another tab'],
    [{ expect: { ...E, descriptions: { ...E.descriptions, i003: 'a description nobody stored' } } }, 409, 'a description changed in another tab'],
  ]) {
    const r = await api.post(`/api/cast/drafts/${main}/commit`, body);
    assert.equal(r.statusCode, status, `${why ?? JSON.stringify(body)} → ${r.body}`);
  }
  assert.deepEqual(fs.readdirSync(S.dirs.refs), [], 'nothing saved by a refused commit');
  assert.ok(!fs.existsSync(path.join(S.dirs.profiles, 'bea.md')), 'no profile saved by a refused commit');
  assert.equal(S.draftJson(main).status, 'open');

  const res = await api.post(`/api/cast/drafts/${main}/commit`, { expect: E });
  assert.equal(res.statusCode, 201, res.body);
  const body = res.json();
  assert.equal(body.slug, 'bea');
  assert.equal(body.mode, 'create');
  assert.equal(body.files.length, 3);
  noAbsolutePaths(res, 'commit');
  const refs = fs.readdirSync(S.dirs.refs).sort();
  assert.deepEqual(refs, ['bea-01.png', 'bea-01.txt', 'bea-02.png', 'bea-02.txt', 'bea-03.png', 'bea-03.txt']);
  assert.deepEqual(fs.readFileSync(path.join(S.dirs.refs, 'bea-01.png')), fs.readFileSync(path.join(S.draftDir(main), 'images', 'i001.png')), 'the hero is -01');
  assert.deepEqual(fs.readFileSync(path.join(S.dirs.refs, 'bea-02.png')), fs.readFileSync(path.join(S.draftDir(main), 'images', 'i003.png')), 'the views in the order reviewed');
  assert.match(fs.readFileSync(path.join(S.dirs.refs, 'bea-02.txt'), 'utf8'), /three-quarter, calm/, 'with the description reviewed');
  assert.match(fs.readFileSync(path.join(S.dirs.profiles, 'bea.md'), 'utf8'), /Edited by hand\./, 'the person\'s edit wins over the LLM draft');
  const character = JSON.parse(fs.readFileSync(path.join(S.dirs.studio, 'characters', 'bea.json'), 'utf8'));
  assert.deepEqual(character.draftIds, [main]);
  assert.equal(S.draftJson(main).status, 'committed');

  const again = await api.post(`/api/cast/drafts/${main}/commit`, { expect: E });
  assert.equal(again.statusCode, 200, 'already saved: the same result, nothing written twice');
  assert.equal(again.json().slug, 'bea');
  assert.deepEqual(fs.readdirSync(S.dirs.refs).sort(), refs);

  const chars = (await api.get('/api/cast/characters')).json().characters;
  assert.equal(chars.find((c) => c.slug === 'bea')?.refs.length, 3, 'the cast page sees the new character');
});

test('a saved draft takes no more work, and is not deleted on its own (it goes with its character)', async () => {
  const p0 = S.imagePosts();
  const imgs = (await S.view(main)).images.length;
  for (const [method, url, body] of [
    ['PATCH', `/api/cast/drafts/${main}`, { brief: { look: 'x' } }],
    ['POST', `/api/cast/drafts/${main}/batches`, { kind: 'looks', count: 1, clientToken: token(), quote: NO_QUOTE }],
    ['POST', `/api/cast/drafts/${main}/discard`, {}],
    ['POST', `/api/cast/drafts/${main}/profile`, { clientToken: token() }],
    ['DELETE', `/api/cast/drafts/${main}?images=${imgs}`, undefined],
  ]) {
    const r = await api.raw(method, url, body);
    assert.equal(r.statusCode, 409, `${method} ${url} → ${r.body}`);
  }
  assert.equal(S.imagePosts(), p0);
});

// The drafts a character was saved from hold PAID images — the references are copies, and the looks
// and views never chosen exist only there. They go with the character only when the request confirms
// the count it was shown (GET …/drafts); another count is a 409 that deletes NOTHING. Without a count
// (the Cast page's delete as it is today) the character goes and its drafts STAY, each deletable on
// its own — a paid image is never deleted unconfirmed. A character made by hand deletes as before.
test('a character delete takes its drafts only with a confirmed image count (?draftImages=<n>, from GET …/drafts): a wrong count is a 409 that deletes NOTHING; no count deletes the character and KEEPS its paid drafts', async () => {
  const d = await S.newDraft({ name: 'Vera' });
  await S.seedImages(d.id, 3);
  assert.equal((await api.put(`/api/cast/drafts/${d.id}/selection`, { hero: 'i001', views: ['i002'] })).statusCode, 200);
  assert.equal((await S.commit(d.id)).statusCode, 201);
  const scope = await api.get('/api/cast/profiles/vera/drafts');
  assert.equal(scope.statusCode, 200, scope.body);
  assert.deepEqual(scope.json(), { slug: 'vera', drafts: [{ id: d.id, images: 3, references: 2 }], draftImages: 3, unused: 1 });
  const before = () => ({ profiles: fs.readdirSync(S.dirs.profiles).sort(), refs: fs.readdirSync(S.dirs.refs).sort(), draft: S.draftBytes(d.id), history: fs.existsSync(path.join(S.dirs.studio, 'characters', 'vera.json')) });
  const b0 = before();
  for (const url of ['/api/cast/profiles/vera?draftImages=2', '/api/cast/profiles/vera?draftImages=4&deleteRefs=1', '/api/cast/profiles/vera?draftImages=0']) {
    const r = await api.del(url);
    assert.equal(r.statusCode, 409, `${url} → ${r.body}`);
    assert.match(r.json().error, /3 paid images, 1 of them never used as a reference — not the \d+ confirmed; nothing was deleted/);
  }
  for (const url of ['/api/cast/profiles/vera?draftImages=x', '/api/cast/profiles/vera?draftImages=-1']) assert.equal((await api.del(url)).statusCode, 400, url);
  assert.deepEqual(before(), b0, 'nothing was deleted');

  // No count: the character goes, its paid drafts stay — and each one is deletable on its own.
  const keep = await api.del('/api/cast/profiles/vera');
  assert.equal(keep.statusCode, 200, keep.body);
  assert.equal(keep.json().draftsDeleted, 0);
  assert.equal(keep.json().draftsKept, 1);
  assert.ok(!fs.existsSync(path.join(S.dirs.profiles, 'vera.md')), 'the character is gone');
  assert.ok(!fs.existsSync(path.join(S.dirs.studio, 'characters', 'vera.json')), 'with its studio history');
  assert.deepEqual(fs.readdirSync(path.join(S.draftDir(d.id), 'images')).sort(), ['i001.png', 'i002.png', 'i003.png'], 'every paid image is still there');
  assert.equal((await api.del(`/api/cast/drafts/${d.id}?images=3&done=3&updatedAt=${encodeURIComponent((await S.view(d.id)).updatedAt)}`)).statusCode, 200, 'and the draft can now be deleted on its own');

  // A character made by hand on the Cast page: no studio drafts (released behaviour).
  assert.equal((await api.post('/api/cast/profiles', { name: 'Handmade', description: 'By hand.' })).statusCode, 201);
  assert.deepEqual((await api.get('/api/cast/profiles/handmade/drafts')).json().drafts, []);
  const hand = await api.del('/api/cast/profiles/handmade');
  assert.equal(hand.statusCode, 200, hand.body);
  assert.deepEqual([hand.json().draftsDeleted, hand.json().draftsKept], [0, 0]);
});

test('deleting the character (routes/cast.js) also removes its studio file and its committed draft — never another draft', async () => {
  const other = await S.newDraft({ name: 'Cal' });
  await S.seedImages(other.id, 1);
  const res = await api.del(`/api/cast/profiles/bea?draftImages=${(await api.get('/api/cast/profiles/bea/drafts')).json().draftImages}`);
  assert.equal(res.statusCode, 200, res.body);
  assert.ok(!fs.existsSync(path.join(S.dirs.studio, 'characters', 'bea.json')), 'the studio history file goes with the character');
  assert.ok(!fs.existsSync(S.draftDir(main)), 'and so does the draft it was saved from');
  assert.ok(fs.existsSync(path.join(S.draftDir(other.id), 'draft.json')), 'another draft is untouched');
  assert.ok(fs.existsSync(path.join(S.dirs.refs, 'bea-01.png')), 'references are unlinked, not deleted, unless asked (unchanged behaviour)');
});

// ── review fixes (A2): the profile redraft, a repeated save, character deletes, the media route ─────
/** A draft with one done image, saved as `name` (a 201). Returns its id and the save's body. */
async function savedDraft(name) {
  const d = await S.newDraft({ name });
  await S.seedImages(d.id, 1);
  assert.equal((await api.put(`/api/cast/drafts/${d.id}/selection`, { hero: 'i001', views: [] })).statusCode, 200);
  const res = await S.commit(d.id);
  assert.equal(res.statusCode, 201, res.body);
  return { id: d.id, saved: res.json() };
}
const profileSettled = (id) => waitFor(async () => {
  const x = await S.view(id);
  return !['queued', 'running'].includes(x.profile?.state) && x;
}, { timeoutMs: 30000, what: `the profile job on ${id} to end` });

test('a Studio redraft replaces the reviewed on-disk edit even if the manifest never knew about it', async () => {
  const d = await S.newDraft({ name: 'Cora' });
  await S.seedImages(d.id, 1);
  const base = `/api/cast/drafts/${d.id}`;
  assert.equal((await api.put(base + '/selection', { hero: 'i001', views: [] })).statusCode, 200);
  const folder = path.join(S.draftDir(d.id), 'profile');
  const file = path.join(folder, 'edited.md');
  const before = S.draftBytes(d.id);
  const calls = S.llmCalls();
  const review = async () => ({
    clientToken: token(),
    expect: { updatedAt: (await S.view(d.id)).updatedAt, textRev: (await api.get(base + '/profile')).json().textRev },
  });
  fs.writeFileSync(file, 'Earlier words');
  const stale = await review();
  const mine = '# Cora\n\nWritten outside Studio.\n';
  fs.writeFileSync(file, mine);
  assert.equal((await api.post(base + '/profile', stale)).statusCode, 409);
  assert.deepEqual(S.draftBytes(d.id), before);
  assert.equal(S.llmCalls(), calls);
  const order = await review();
  const accepted = await api.post(base + '/profile', order);
  assert.equal(accepted.statusCode, 202, accepted.body);
  await profileSettled(d.id);
  await waitFor(() => S.draftJson(d.id).profile.state === 'ready', { what: 'redraft persisted' });
  const replay = await api.post(base + '/profile', order);
  assert.equal(replay.statusCode, 200, replay.body);
  assert.ok(replay.json().duplicate);
  assert.equal(S.llmCalls() - calls, 1);
  const shown = (await api.get(base + '/profile')).json();
  assert.equal(shown.source, 'profile/draft-1.md');
  assert.match(shown.text, /fake-llm cast profile/);
  assert.ok(!fs.existsSync(file));
  assert.equal(fs.readFileSync(path.join(folder, 'edited-before-draft-1.md'), 'utf8'), mine);
  assert.equal((await S.commit(d.id)).statusCode, 201);
  assert.equal(fs.readFileSync(path.join(S.dirs.profiles, 'cora.md'), 'utf8'), shown.text);
});

test('a failed Studio redraft over an on-disk edit keeps the reviewed profile with the failure', async () => {
  const d = await S.newDraft({ name: 'Nell' });
  const file = path.join(S.draftDir(d.id), 'profile', 'edited.md');
  fs.writeFileSync(file, 'My own words');
  S.overlay.FAKE_LLM_PROFILE = 'empty';
  try {
    assert.equal((await S.draftProfile(d.id)).statusCode, 202);
    const { profile } = await profileSettled(d.id);
    assert.equal(profile.state, 'edited');
    assert.equal(profile.file, 'profile/edited.md');
    assert.match(profile.error, /empty profile/);
    assert.deepEqual(profile.drafts, []);
    assert.equal(fs.readFileSync(file, 'utf8'), 'My own words');
  } finally { delete S.overlay.FAKE_LLM_PROFILE; }
});

test('a newer local edit while the LLM is drafting stays active and the paid answer remains available', async () => {
  const d = await S.newDraft({ name: 'Etta' });
  const route = `/api/cast/drafts/${d.id}/profile`;
  const folder = path.join(S.draftDir(d.id), 'profile');
  const file = path.join(folder, 'edited.md');
  assert.equal((await api.put(route, { markdown: 'Original' })).statusCode, 200);
  S.overlay.FAKE_LLM_SLEEP_MS = '1000';
  try {
    assert.equal((await S.draftProfile(d.id)).statusCode, 202);
    fs.writeFileSync(file, 'Updated after approval');
    const v = await profileSettled(d.id);
    assert.equal(v.profile.state, 'edited');
    assert.equal(v.profile.file, 'profile/edited.md');
    assert.match(v.profile.error, /draft-1\.md/);
    assert.equal(v.profile.drafts.length, 1);
    assert.equal(v.ledger.filter((row) => row.llm).length, 1);
    assert.equal((await api.get(route)).json().text, 'Updated after approval');
    assert.match(fs.readFileSync(path.join(folder, 'draft-1.md'), 'utf8'), /fake-llm cast profile/);
    assert.ok(!fs.existsSync(path.join(folder, 'edited-before-draft-1.md')));
  } finally { delete S.overlay.FAKE_LLM_SLEEP_MS; }
});

test('"Draft again" over the person\'s edit: the new LLM draft replaces the text — what the page shows is what the save writes — and the edit is kept beside it', async () => {
  const d = await S.newDraft({ name: 'Redo' });
  await S.seedImages(d.id, 1);
  const mine = '# Redo\n\nMy own words.\n';
  assert.equal((await api.put(`/api/cast/drafts/${d.id}/profile`, { markdown: mine })).statusCode, 200);
  const res = await S.draftProfile(d.id);
  assert.equal(res.statusCode, 202, res.body);
  const v = await profileSettled(d.id);
  assert.equal(v.profile.state, 'ready', JSON.stringify(v.profile));
  assert.equal(v.profile.file, 'profile/draft-1.md');
  assert.ok(!('setAsideEdit' in v.profile), 'a note to the writer, never part of the view');
  await waitFor(() => S.draftJson(d.id).profile?.state === 'ready', { what: 'the redraft persisted' });
  assert.ok(!('setAsideEdit' in S.draftJson(d.id).profile), 'never written into draft.json');
  const folder = path.join(S.draftDir(d.id), 'profile');
  assert.ok(!fs.existsSync(path.join(folder, 'edited.md')), 'the old edit no longer overrides the draft the page shows');
  assert.equal(fs.readFileSync(path.join(folder, 'edited-before-draft-1.md'), 'utf8'), mine, 'the edit is kept, never deleted');

  assert.equal((await api.put(`/api/cast/drafts/${d.id}/selection`, { hero: 'i001', views: [] })).statusCode, 200);
  const saved = await S.commit(d.id);
  assert.equal(saved.statusCode, 201, saved.body);
  const profile = fs.readFileSync(path.join(S.dirs.profiles, 'redo.md'), 'utf8');
  assert.match(profile, /fake-llm cast profile/, 'the LLM draft the page showed is the profile saved');
  assert.doesNotMatch(profile, /My own words/);
});

test('a redraft that fails over the person\'s edit leaves the edit as the profile — `edited`, the failure said — and the save writes the edit', async () => {
  const d = await S.newDraft({ name: 'Keep' });
  await S.seedImages(d.id, 1);
  const mine = '# Keep\n\nStill mine.\n';
  assert.equal((await api.put(`/api/cast/drafts/${d.id}/profile`, { markdown: mine })).statusCode, 200);
  S.overlay.FAKE_LLM_PROFILE = 'empty';
  let v;
  try {
    assert.equal((await S.draftProfile(d.id)).statusCode, 202);
    v = await profileSettled(d.id);
  } finally { delete S.overlay.FAKE_LLM_PROFILE; }
  assert.equal(v.profile.state, 'edited', `the edit is still what a save writes — not "failed": ${JSON.stringify(v.profile)}`);
  assert.equal(v.profile.file, 'profile/edited.md');
  assert.match(v.profile.error, /empty profile/, 'the failure is said');
  assert.match(v.profile.error, /may have been called/);
  await waitFor(() => S.draftJson(d.id).profile?.state === 'edited', { what: 'the end persisted' });
  assert.equal(fs.readFileSync(path.join(S.draftDir(d.id), 'profile', 'edited.md'), 'utf8'), mine);

  assert.equal((await api.put(`/api/cast/drafts/${d.id}/selection`, { hero: 'i001', views: [] })).statusCode, 200);
  assert.equal((await S.commit(d.id)).statusCode, 201);
  assert.match(fs.readFileSync(path.join(S.dirs.profiles, 'keep.md'), 'utf8'), /Still mine\./);
});

// A terminal's own `cast-profile` writes profile/draft-N.md without telling draft.json. A web profile
// job that then fails must end with ITS failure: the old fallback ("a draft-N.md past the recorded ones
// is the answer") credited the terminal's file to it — hiding the job's error, and, over the person's
// edit, setting that edit aside for an answer nobody asked the web app for. The job's journal names
// its answer; this job's names none.
test('a failed web profile job is never credited with a draft-N.md it did not write — its own error is shown, nothing is recorded, and the person\'s edit stays the profile', async () => {
  const d = await S.newDraft({ name: 'Tess' });
  const folder = path.join(S.draftDir(d.id), 'profile');
  fs.writeFileSync(path.join(folder, 'draft-1.md'), '# Tess\n\nWritten by a terminal run.\n');
  const failOnce = async () => {
    S.overlay.FAKE_LLM_PROFILE = 'empty';
    try {
      assert.equal((await S.draftProfile(d.id)).statusCode, 202);
      return await profileSettled(d.id);
    } finally { delete S.overlay.FAKE_LLM_PROFILE; }
  };
  const v1 = await failOnce();
  assert.equal(v1.profile.state, 'failed', JSON.stringify(v1.profile));
  assert.match(v1.profile.error, /empty profile/, 'the job\'s own failure, not hidden');
  assert.deepEqual(v1.profile.drafts, [], 'the terminal\'s file is not recorded as this job\'s answer');
  assert.ok(!v1.ledger.some((r) => r.llm), 'no LLM row for an answer this job never gave');

  const mine = '# Tess\n\nMy own words.\n';
  assert.equal((await api.put(`/api/cast/drafts/${d.id}/profile`, { markdown: mine })).statusCode, 200);
  const v2 = await failOnce();
  assert.equal(v2.profile.state, 'edited', JSON.stringify(v2.profile));
  assert.equal(v2.profile.file, 'profile/edited.md');
  assert.match(v2.profile.error, /empty profile/);
  await waitFor(() => S.draftJson(d.id).profile?.state === 'edited' && S.draftJson(d.id).profile?.jobId === null, { what: 'the end persisted' });
  assert.equal(fs.readFileSync(path.join(folder, 'edited.md'), 'utf8'), mine, 'the edit is still the profile');
  assert.ok(!fs.readdirSync(folder).some((f) => f.startsWith('edited-before-')), 'and was never set aside');
  const p = (await api.get(`/api/cast/drafts/${d.id}/profile`)).json();
  assert.equal(p.source, 'profile/edited.md', 'what a save would write is the edit');
  assert.equal(p.text, mine);
});

// ── GET …/profile: the text a save would write ─────────────────────────────
// The browser could not read a generated profile at all (the view names the file; the media route
// rightly refuses studio records). GET …/profile returns the text a save would write — the save's own
// reader, through the draft's own files only, size-limited — and its `rev`, which the save confirms.
test('GET …/profile returns the text a save would write: the LLM\'s answer after POST …/profile, the person\'s text after PUT; a profile that links out of the draft returns nothing from outside it', async () => {
  const d = await S.newDraft({ name: 'Reader' });
  const folder = path.join(S.draftDir(d.id), 'profile');
  const get = () => api.get(`/api/cast/drafts/${d.id}/profile`);
  const none = await get();
  assert.equal(none.statusCode, 200, none.body);
  assert.equal(none.json().state, 'none');
  assert.equal(none.json().source, 'template', 'no profile yet: a save writes the template — and shows it');
  assert.match(none.json().text, /Reader/);

  assert.equal((await S.draftProfile(d.id)).statusCode, 202);
  await profileSettled(d.id);
  const llm = await get();
  assert.equal(llm.statusCode, 200, llm.body);
  assert.equal(llm.json().state, 'ready');
  assert.equal(llm.json().file, 'profile/draft-1.md');
  assert.equal(llm.json().source, 'profile/draft-1.md');
  assert.equal(llm.json().text, fs.readFileSync(path.join(folder, 'draft-1.md'), 'utf8'), 'the LLM\'s answer, as written');
  assert.match(llm.json().text, /fake-llm cast profile/);
  assert.match(llm.json().rev, /^[0-9a-f]{64}$/);
  assert.equal(llm.json().capped, false);
  noAbsolutePaths(llm, 'GET profile');

  const mine = `# Reader\n\n${'My own words. '.repeat(320)}\n`; // ~4.5k: past what a save keeps
  assert.equal((await api.put(`/api/cast/drafts/${d.id}/profile`, { markdown: mine })).statusCode, 200);
  const edited = (await get()).json();
  assert.equal(edited.state, 'edited');
  assert.equal(edited.source, 'profile/edited.md');
  assert.equal(edited.text, mine, 'the person\'s text, whole (the editor shows all of it)');
  assert.equal(edited.capped, true, 'and it says a save keeps less');
  assert.notEqual(edited.rev, llm.json().rev);

  // profile/ replaced by a link out of the draft: refused — nothing outside is read or returned.
  const outside = path.join(S.dirs.tmp, 'outside-reader');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'edited.md'), 'SECRET outside text\n');
  fs.writeFileSync(path.join(outside, 'draft-9.md'), 'SECRET outside draft\n');
  const kept = path.join(S.draftDir(d.id), 'profile-kept');
  fs.renameSync(folder, kept);
  fs.symlinkSync(outside, folder);
  try {
    const r = await get();
    assert.equal(r.statusCode, 409, r.body);
    assert.doesNotMatch(r.body, /SECRET/);
    noAbsolutePaths(r, 'a linked profile folder');
  } finally { fs.rmSync(folder, { force: true }); fs.renameSync(kept, folder); }
  // …and an edited.md that is itself a link out of the draft.
  fs.rmSync(path.join(folder, 'edited.md'));
  fs.symlinkSync(path.join(outside, 'edited.md'), path.join(folder, 'edited.md'));
  try {
    const r = await get();
    assert.ok([400, 409].includes(r.statusCode), r.body);
    assert.doesNotMatch(r.body, /SECRET/);
  } finally { fs.rmSync(path.join(folder, 'edited.md'), { force: true }); }
  // …and a file far past any profile is refused, never read whole.
  fs.writeFileSync(path.join(folder, 'edited.md'), 'x'.repeat(300 * 1024));
  try {
    const r = await get();
    assert.equal(r.statusCode, 409, r.body);
    assert.match(r.json().error, /bytes/);
  } finally { fs.rmSync(path.join(folder, 'edited.md'), { force: true }); }
  assert.equal((await api.get('/api/cast/drafts/20991212-000000-ffff/profile')).statusCode, 404);
  assert.equal((await api.get('/api/cast/drafts/..%2f..%2fx/profile')).statusCode, 400);
});

// A redraft that landed over the person's edit while a terminal command held the draft's lock is
// held in memory: the view shows the LLM draft, while profile/edited.md — which a save reads first —
// is still on disk. The save persists the fold (setting that edit aside) BEFORE it plans, so the plan
// reads what the page showed; GET …/profile already shows it so.
test('a save right after a blocking lock is released saves the redraft the page showed — not the edit it replaced, which a held fold had not set aside yet', async () => {
  const d = await S.newDraft({ name: 'Latch' });
  await S.seedImages(d.id, 1);
  assert.equal((await api.put(`/api/cast/drafts/${d.id}/selection`, { hero: 'i001', views: [] })).statusCode, 200);
  const folder = path.join(S.draftDir(d.id), 'profile');
  const mine = '# Latch\n\nThe edit a redraft replaced.\n';
  assert.equal((await api.put(`/api/cast/drafts/${d.id}/profile`, { markdown: mine })).statusCode, 200);
  S.overlay.FAKE_LLM_SLEEP_MS = '1500';
  let hold;
  try {
    assert.equal((await S.draftProfile(d.id)).statusCode, 202);
    await waitFor(() => fs.existsSync(path.join(folder, 'p1.journal.json')), { timeoutMs: 15000, what: 'the profile child to claim its job' });
    hold = S.holdLock(d.id, { command: 'cast-draft commit' });
    await S.waitIdle(d.id);
    await waitFor(async () => (await S.view(d.id)).profile.state === 'ready', { timeoutMs: 15000, what: 'the redraft in the view' });
  } finally { delete S.overlay.FAKE_LLM_SLEEP_MS; }
  assert.ok(['queued', 'running'].includes(S.draftJson(d.id).profile.state), 'held in memory: draft.json was not written under the terminal\'s lock');
  assert.equal(fs.readFileSync(path.join(folder, 'edited.md'), 'utf8'), mine, 'and the edit is still on disk');
  hold.release();

  const shown = (await api.get(`/api/cast/drafts/${d.id}/profile`)).json();
  assert.equal(shown.source, 'profile/draft-1.md', 'GET …/profile reads as the save will: the edit set aside');
  assert.match(shown.text, /fake-llm cast profile/);
  const late = await api.put(`/api/cast/drafts/${d.id}/profile`, { markdown: mine, expect: null });
  assert.equal(late.statusCode, 409, `the edit, sent again because its answer was lost: it is on disk, and replaced all the same — ${late.body}`);
  const res = await api.post(`/api/cast/drafts/${d.id}/commit`, { expect: { name: 'Latch', style: d.brief.style, hero: 'i001', views: [], descriptions: {}, profile: shown.rev } });
  assert.equal(res.statusCode, 201, res.body);
  const saved = fs.readFileSync(path.join(S.dirs.profiles, 'latch.md'), 'utf8');
  assert.match(saved, /fake-llm cast profile/, 'the redraft the page showed is the profile saved');
  assert.doesNotMatch(saved, /The edit a redraft replaced/);
  assert.equal(fs.readFileSync(path.join(folder, 'edited-before-draft-1.md'), 'utf8'), mine, 'the replaced edit is kept, never deleted');
});

// A profile is paid LLM work (or the person's own writing): a draft holding one is worth coming back
// to, images or not — otherwise the list drops it the moment the answer lands. An empty draft stays out.
test('the draft list keeps a draft whose only work is a profile (drafted, or written by hand); an empty one stays out', async () => {
  const drafted = await S.newDraft({ name: 'Prosa' });
  const written = await S.newDraft({ name: 'Scribe' });
  const empty = await S.newDraft({ name: 'Blank' });
  assert.equal((await S.draftProfile(drafted.id)).statusCode, 202);
  await profileSettled(drafted.id);
  assert.equal((await api.put(`/api/cast/drafts/${written.id}/profile`, { markdown: '# Scribe\n\nBy hand.\n' })).statusCode, 200);
  const ids = (await api.get('/api/cast/drafts')).json().drafts.map((x) => x.id);
  assert.ok(ids.includes(drafted.id), 'a drafted profile keeps it listed');
  assert.ok(ids.includes(written.id), 'so does a profile written by hand');
  assert.ok(!ids.includes(empty.id), 'an empty draft is not listed');
  const row = (await api.get('/api/cast/drafts')).json().drafts.find((x) => x.id === drafted.id);
  assert.equal(row.profile, 'ready');
});

// The profile job reads the name, description and style when it starts its LLM call: changed under
// it, the paid answer would land on a character it no longer describes. Those edits wait for it; the
// model (no input of the profile) does not.
test('while a profile draft is being written, a change to the name, description, look or style is a 409 that changes nothing; the model may change; after it lands, all may', async () => {
  const d = await S.newDraft({ name: 'Steady' });
  S.overlay.FAKE_LLM_SLEEP_MS = '2500';
  try {
    assert.equal((await S.draftProfile(d.id)).statusCode, 202);
    const bytes = S.draftBytes(d.id);
    for (const body of [{ brief: { name: 'Shifty' } }, { brief: { description: 'someone else entirely' } }, { brief: { look: 'a hat' } }, { style: 'anime' }]) {
      const r = await api.patch(`/api/cast/drafts/${d.id}`, body);
      assert.equal(r.statusCode, 409, `${JSON.stringify(body)} → ${r.body}`);
      assert.match(r.json().error, /profile draft is already being written/);
    }
    assert.equal(S.draftJson(d.id).brief.name, 'Steady');
    assert.equal(S.draftJson(d.id).brief.style, JSON.parse(bytes).brief.style);
    assert.equal((await api.patch(`/api/cast/drafts/${d.id}`, { model: 'nano-banana-3@fal' })).statusCode, 200, 'the model is no input of the profile');
    await profileSettled(d.id);
  } finally { delete S.overlay.FAKE_LLM_SLEEP_MS; }
  assert.equal((await api.patch(`/api/cast/drafts/${d.id}`, { brief: { name: 'Steadier' } })).statusCode, 200);
});

// A save that stopped half way resumes its RECORDED plan — with the profile it recorded, whatever the
// draft's files say now. GET …/profile must give THAT revision, or the reload a 409 suggests would
// never let the person finish the save.
test('a save that stopped half way: GET …/profile gives the RECORDED profile and revision, and a save with it resumes — even after the draft\'s own profile file changed', async () => {
  const d = await S.newDraft({ name: 'Resa' });
  await S.seedImages(d.id, 1);
  assert.equal((await api.put(`/api/cast/drafts/${d.id}/selection`, { hero: 'i001', views: [] })).statusCode, 200);
  assert.equal((await api.put(`/api/cast/drafts/${d.id}/profile`, { markdown: '# Resa\n\nAs saved.\n' })).statusCode, 200);
  assert.equal((await S.commit(d.id)).statusCode, 201);
  // A crash after the profile was placed: the draft says `committing`, the save not finished…
  const raw = S.draftJson(d.id);
  fs.writeFileSync(path.join(S.draftDir(d.id), 'draft.json'), `${JSON.stringify({ ...raw, status: 'committing', commit: { ...raw.commit, committedAt: null } }, null, 2)}\n`);
  // …and the draft's own profile file edited by hand since.
  fs.writeFileSync(path.join(S.draftDir(d.id), 'profile', 'edited.md'), '# Resa\n\nChanged after the crash.\n');
  const p = (await api.get(`/api/cast/drafts/${d.id}/profile`)).json();
  assert.equal(p.source, 'recorded');
  assert.equal(p.rev, raw.commit.profileSha256, 'the revision the resumed save writes');
  assert.match(p.text, /As saved\./);
  const again = await S.commit(d.id);
  assert.ok([200, 201].includes(again.statusCode), again.body);
  assert.equal(S.draftJson(d.id).status, 'committed', 'the save finished');
  assert.match(fs.readFileSync(path.join(S.dirs.profiles, 'resa.md'), 'utf8'), /As saved\./);
});

// A profile draft is a paid LLM call: a client that lost the 202 and retries — even after the job has
// ended — must not pay again. One clientToken per click, as the image orders: the same token answers
// with the job it already asked for; "Draft again" is a new click, with a new token.
test('a profile generation checks the reviewed brief and text under the lock, but an answered click still replays', async () => {
  const d = await S.newDraft({ name: 'Robin' });
  const base = `/api/cast/drafts/${d.id}`;
  const ask = (expect, clientToken = token()) => api.post(`${base}/profile`, { clientToken, expect });
  const initial = { updatedAt: d.updatedAt, textRev: null };
  const before = S.llmCalls();
  for (const expect of [{}, { ...initial, textRev: 'abc' }, { ...initial, force: true }]) {
    assert.equal((await ask(expect)).statusCode, 400);
  }
  const change = await api.patch(base, { brief: { description: 'A watchmaker' } });
  assert.equal(change.statusCode, 200);
  assert.equal((await ask(initial)).statusCode, 409, 'an unseen brief');
  const saved = await api.put(`${base}/profile`, { markdown: 'The other tab saved this.' });
  assert.equal(saved.statusCode, 200);
  const { draft, textRev } = saved.json();
  const guard = { updatedAt: draft.updatedAt, textRev };
  const bytes = S.draftBytes(d.id);
  const stale = await ask({ ...guard, textRev: null });
  assert.equal(stale.statusCode, 409, stale.body);
  assert.match(stale.json().error, /LLM was not called/);
  assert.deepEqual(S.draftBytes(d.id), bytes);
  assert.equal((await api.get(`${base}/profile`)).json().text, 'The other tab saved this.');
  assert.equal(S.llmCalls(), before);
  const key = token();
  const reply = await ask(guard, key);
  assert.equal(reply.statusCode, 202, reply.body);
  await profileSettled(d.id);
  const replay = await ask(guard, key);
  assert.equal(replay.statusCode, 200, replay.body);
  assert.ok(replay.json().duplicate);
  assert.equal(S.llmCalls() - before, 1);
});

test('POST …/profile takes one clientToken per click: the same token again — while pending or after it landed — is a 200 duplicate that calls NOTHING; a new token drafts again', async () => {
  const d = await S.newDraft({ name: 'Once' });
  const llm0 = S.llmCalls();
  for (const body of [{}, { clientToken: 'short' }, { clientToken: 12345678 }, { clientToken: token(), force: true }]) {
    const r = await api.post(`/api/cast/drafts/${d.id}/profile`, body);
    assert.equal(r.statusCode, 400, `${JSON.stringify(body)} → ${r.body}`);
  }
  const tok = token();
  S.overlay.FAKE_LLM_SLEEP_MS = '1200';
  let first;
  try {
    first = await S.draftProfile(d.id, tok);
    assert.equal(first.statusCode, 202, first.body);
    const pending = await S.draftProfile(d.id, tok);
    assert.equal(pending.statusCode, 200, pending.body);
    assert.equal(pending.json().duplicate, true);
    await profileSettled(d.id);
  } finally { delete S.overlay.FAKE_LLM_SLEEP_MS; }
  const late = await S.draftProfile(d.id, tok);
  assert.equal(late.statusCode, 200, 'a retry after it landed is the same request');
  assert.equal(late.json().duplicate, true);
  assert.equal(late.json().profile.state, 'ready');
  await sleep(300);
  assert.equal(S.llmCalls() - llm0, 1, 'ONE LLM call for one click, however often it was sent');
  assert.ok(!('jobs' in late.json().profile), 'the click record is not part of the profile view');
  const again = await S.draftProfile(d.id);
  assert.equal(again.statusCode, 202, 'a new click drafts again');
  await profileSettled(d.id);
  assert.equal(S.llmCalls() - llm0, 2);
});

test('a lost profile draft is ended even when draft.json names some OTHER live job as its jobId — the job id is derived, never read', async () => {
  const a = await S.newDraft({ name: 'Ada' });
  const b = await S.newDraft({ name: 'Bo' });
  const live = `cast:${a.id}/p1`;
  S.overlay.FAKE_LLM_SLEEP_MS = '3000';
  try {
    assert.equal((await S.draftProfile(a.id)).statusCode, 202);
    await waitFor(() => S.queueIds().some((j) => j.runId === live), { what: 'Ada\'s profile job in the queue' });
    // Bo's draft.json, edited by hand: its profile "running" under Ada's live job id, queued by no server.
    const raw = S.draftJson(b.id);
    fs.writeFileSync(path.join(S.draftDir(b.id), 'draft.json'), `${JSON.stringify({ ...raw, seq: { ...raw.seq, profile: 1 }, profile: { ...raw.profile, state: 'running', jobId: live, error: null } }, null, 2)}\n`);
    assert.ok(S.queueIds().some((j) => j.runId === live), 'that other job is still live');
    const v = await S.view(b.id);
    assert.equal(v.profile.state, 'failed', `ended as lost, not left pending: ${JSON.stringify(v.profile)}`);
    assert.match(v.profile.error, /never started/, 'no journal and no worker: it never ran — and the LLM was not called for it');
    assert.match(v.profile.error, /LLM was not called/);
    assert.equal((await api.post(`/api/cast/drafts/${b.id}/discard`)).statusCode, 200, 'it no longer blocks a discard');
  } finally { delete S.overlay.FAKE_LLM_SLEEP_MS; }
  await S.waitIdle(a.id);
});

test('a repeated save of a saved draft is the 200 with the recorded result even while a "Check again" runs on it — never a 409', async () => {
  const { id, saved } = await savedDraft('Rex');
  // A retrieve still pending on the saved draft, its child alive (this process stands in for it).
  const raw = S.draftJson(id);
  const pending = { id: 'b001', kind: 'retrieve', state: 'running', pid: process.pid, imageIds: [], createdAt: new Date().toISOString() };
  fs.writeFileSync(path.join(S.draftDir(id), 'draft.json'), `${JSON.stringify({ ...raw, batches: [...(raw.batches ?? []), pending] }, null, 2)}\n`);
  try {
    assert.equal((await S.batchOf(id, 'b001'))?.state, 'running', 'the retrieve reads as pending');
    const again = await api.post(`/api/cast/drafts/${id}/commit`, { expect: { name: 'Rex', style: raw.brief.style, hero: 'i001', views: [], descriptions: {}, profile: NO_REV } });
    assert.equal(again.statusCode, 200, again.body);
    assert.deepEqual(again.json(), saved, 'the same answer as the first save');
  } finally {
    fs.writeFileSync(path.join(S.draftDir(id), 'draft.json'), `${JSON.stringify(raw, null, 2)}\n`);
  }
});

test('deleting a character whose saved draft cannot be moved is a 409 that deletes NOTHING — not the profile, not the draft, not the studio file', async (t) => {
  if (process.getuid?.() === 0) return t.skip('root ignores folder permissions');
  const { id } = await savedDraft('Hal');
  const draftsRoot = path.join(S.dirs.studio, 'drafts');
  fs.chmodSync(draftsRoot, 0o555); // the draft cannot be renamed out of the way
  let res;
  try { res = await api.del('/api/cast/profiles/hal?draftImages=1'); } finally { fs.chmodSync(draftsRoot, 0o755); }
  assert.equal(res.statusCode, 409, res.body);
  assert.match(res.json().error, /nothing was deleted/);
  noAbsolutePaths(res, 'the refusal');
  assert.ok(fs.existsSync(path.join(S.dirs.profiles, 'hal.md')), 'the profile stays');
  assert.ok(fs.existsSync(path.join(S.draftDir(id), 'draft.json')), 'the draft stays');
  assert.ok(fs.existsSync(path.join(S.dirs.studio, 'characters', 'hal.json')), 'the studio file stays');
  assert.ok(!fs.readdirSync(draftsRoot).some((n) => n.startsWith('.')), 'no tombstone left behind');
  assert.ok(!fs.existsSync(path.join(S.draftDir(id), '.writer.lock')), 'its writer lock was released');

  const ok = await api.del('/api/cast/profiles/hal?draftImages=1');
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().draftsDeleted, 1);
  assert.ok(!fs.existsSync(S.draftDir(id)));
  assert.ok(!fs.existsSync(path.join(S.dirs.profiles, 'hal.md')));
});

test('a character delete while a save holds the studio-wide save lock is a 409 that deletes NOTHING — a save copies its references before its profile', async () => {
  const { id } = await savedDraft('Jo');
  const lock = path.join(S.dirs.studio, 'characters', '.saves.lock');
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, 'owner.json'), `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), command: 'cast-draft commit' })}\n`);
  let res;
  try { res = await api.del('/api/cast/profiles/jo?deleteRefs=1&draftImages=1'); } finally { fs.rmSync(lock, { recursive: true, force: true }); }
  assert.equal(res.statusCode, 409, res.body);
  assert.match(res.json().error, /character saves/);
  noAbsolutePaths(res, 'the refusal');
  assert.ok(fs.existsSync(path.join(S.dirs.profiles, 'jo.md')), 'the profile stays');
  assert.ok(fs.existsSync(path.join(S.dirs.refs, 'jo-01.png')), 'its references stay');
  assert.ok(fs.existsSync(path.join(S.draftDir(id), 'draft.json')), 'the draft stays');
  assert.ok(fs.existsSync(path.join(S.dirs.studio, 'characters', 'jo.json')));
});

// A save can finish between the delete's first read of characters/<slug>.json and the save lock (a
// terminal append, say): the draft it added was never held or checked, and deleting the character
// would orphan it. The history is read again under the lock; a change is a 409 that deletes nothing.
test('a character delete re-reads its history UNDER the save lock: a draft a save added after the first read is a 409 that deletes NOTHING; the next delete takes both', async () => {
  const { id: a } = await savedDraft('Kit');
  const b = (await S.newDraft({ name: 'Kitty' })).id;
  const rawB = S.draftJson(b);
  const at = new Date().toISOString();
  // b: appended to kit from a terminal (saved as kit), and not listed by kit's history — yet.
  fs.writeFileSync(path.join(S.draftDir(b), 'draft.json'), `${JSON.stringify({
    ...rawB, kind: 'scratch', status: 'committed',
    commit: { slug: 'kit', name: 'Kit', mode: 'append', files: [], profileFile: null, profileSha256: null, startedAt: at, committedAt: at },
  }, null, 2)}\n`);
  const charFile = path.join(S.dirs.studio, 'characters', 'kit.json');
  const history = JSON.parse(fs.readFileSync(charFile, 'utf8'));
  assert.deepEqual(history.draftIds, [a]);
  // The append lands right after the delete's first read of the history.
  const readFile = fs.promises.readFile;
  let landed = false;
  fs.promises.readFile = async function patched(file, ...rest) {
    const out = await readFile.call(this, file, ...rest);
    if (!landed && String(file) === charFile) {
      landed = true;
      fs.writeFileSync(charFile, `${JSON.stringify({ ...history, draftIds: [a, b] }, null, 2)}\n`);
    }
    return out;
  };
  let res;
  try { res = await api.del('/api/cast/profiles/kit?draftImages=1'); } finally { fs.promises.readFile = readFile; }
  assert.ok(landed, 'the append landed in the window');
  assert.equal(res.statusCode, 409, res.body);
  assert.match(res.json().error, new RegExp(`added draft ${b}.*nothing was deleted`));
  assert.ok(fs.existsSync(path.join(S.dirs.profiles, 'kit.md')), 'the profile stays');
  assert.ok(fs.existsSync(path.join(S.draftDir(a), 'draft.json')), 'the first draft stays');
  assert.ok(fs.existsSync(path.join(S.draftDir(b), 'draft.json')), 'the appended draft stays');
  assert.deepEqual(JSON.parse(fs.readFileSync(charFile, 'utf8')).draftIds, [a, b], 'the history stays');
  assert.ok(!fs.readdirSync(path.join(S.dirs.studio, 'drafts')).some((n) => n.startsWith('.')), 'no tombstone left behind');

  const ok = await api.del(`/api/cast/profiles/kit?draftImages=${(await api.get('/api/cast/profiles/kit/drafts')).json().draftImages}`);
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().draftsDeleted, 2, 'both drafts go with the character');
  assert.ok(!fs.existsSync(S.draftDir(a)) && !fs.existsSync(S.draftDir(b)));
});

// applyCommit places the references and the profile BEFORE it writes characters/<slug>.json; a save
// that stopped in between leaves a visible character, and a `committing` draft its history does not
// list. Deleting the character then would succeed — and resuming that save would bring it back. Every
// save holds the studio-wide save lock while it runs, so a draft `committing` as the slug under that
// lock is one that stopped: the delete is a 409 that deletes nothing.
test('a character delete refuses while ANY draft is mid-save as that slug — a stopped save is listed nowhere, and resumed it would bring the character back', async () => {
  const { id } = await savedDraft('Wyn');
  const stray = (await S.newDraft({ name: 'Wynne' })).id;
  const raw = S.draftJson(stray);
  const at = new Date().toISOString();
  fs.writeFileSync(path.join(S.draftDir(stray), 'draft.json'), `${JSON.stringify({
    ...raw, status: 'committing',
    commit: { slug: 'wyn', name: 'Wyn', mode: 'append', files: [], profileFile: null, profileSha256: null, startedAt: at, committedAt: null },
  }, null, 2)}\n`);
  const charFile = path.join(S.dirs.studio, 'characters', 'wyn.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(charFile, 'utf8')).draftIds, [id], 'the stopped save is not in the history');
  try {
    const r = await api.del('/api/cast/profiles/wyn?draftImages=1');
    assert.equal(r.statusCode, 409, r.body);
    assert.match(r.json().error, new RegExp(`draft ${stray} is mid-save as wyn.*nothing was deleted`));
    noAbsolutePaths(r, 'the refusal');
    assert.ok(fs.existsSync(path.join(S.dirs.profiles, 'wyn.md')), 'the profile stays');
    assert.ok(fs.existsSync(path.join(S.draftDir(id), 'draft.json')), 'the saved draft stays');
    assert.ok(fs.existsSync(charFile), 'the history stays');
  } finally {
    fs.writeFileSync(path.join(S.draftDir(stray), 'draft.json'), `${JSON.stringify(raw, null, 2)}\n`);
  }
  assert.equal((await api.del('/api/cast/profiles/wyn?draftImages=1')).statusCode, 200, 'once that save is settled, the delete goes through');
});

// A history that cannot be read is not "no history": taken for a character made by hand, the delete
// would remove the profile and the file and orphan the drafts it lists. It is a 409 that deletes nothing.
test('a character whose studio history cannot be read (not JSON, not its own, unreadable) is a 409 that deletes NOTHING — never taken for a character made by hand', async (t) => {
  const { id } = await savedDraft('Zed');
  const charFile = path.join(S.dirs.studio, 'characters', 'zed.json');
  const good = fs.readFileSync(charFile);
  const cases = [['not JSON', () => fs.writeFileSync(charFile, '{"slug":"zed","draftIds":[')],
    ['another character\'s', () => fs.writeFileSync(charFile, JSON.stringify({ v: 1, slug: 'zack', draftIds: [] }))],
    ['no draftIds', () => fs.writeFileSync(charFile, JSON.stringify({ v: 1, slug: 'zed' }))]];
  if (process.getuid?.() !== 0) cases.push(['unreadable', () => fs.chmodSync(charFile, 0o000)]);
  for (const [what, spoil] of cases) {
    spoil();
    try {
      for (const r of [await api.del('/api/cast/profiles/zed?draftImages=1'), await api.del('/api/cast/profiles/zed?draftImages=0'), await api.del('/api/cast/profiles/zed')]) {
        assert.equal(r.statusCode, 409, `${what}: ${r.body}`);
        assert.match(r.json().error, /which drafts go with zed is unknown/, what);
        noAbsolutePaths(r, what);
      }
      assert.equal((await api.get('/api/cast/profiles/zed/drafts')).statusCode, 409, `${what}: the scope is unknown too`);
      assert.ok(fs.existsSync(path.join(S.dirs.profiles, 'zed.md')), `${what}: the profile stays`);
      assert.ok(fs.existsSync(path.join(S.draftDir(id), 'draft.json')), `${what}: the draft stays`);
    } finally { fs.chmodSync(charFile, 0o644); fs.writeFileSync(charFile, good); }
  }
  assert.equal((await api.del('/api/cast/profiles/zed?draftImages=1')).statusCode, 200, 'with its history back, it deletes');
  assert.ok(!fs.existsSync(S.draftDir(id)));
});

// With deleteRefs=1 the references go before the profile: a removal that fails half way leaves the
// character — and so the delete — there to run again, never a 404 on retry with references and the
// studio history left behind.
test('a character delete whose reference removal fails leaves the character there (profile, history, drafts) — and the same delete then finishes', async (t) => {
  if (process.getuid?.() === 0) return t.skip('root ignores folder permissions');
  const { id } = await savedDraft('Remy');
  assert.ok(fs.existsSync(path.join(S.dirs.refs, 'remy-01.png')));
  fs.chmodSync(S.dirs.refs, 0o555); // nothing in references/ can be removed
  let res;
  try { res = await api.del('/api/cast/profiles/remy?deleteRefs=1&draftImages=1'); } finally { fs.chmodSync(S.dirs.refs, 0o755); }
  assert.ok(res.statusCode >= 400, res.body);
  noAbsolutePaths(res, 'the failure');
  assert.ok(fs.existsSync(path.join(S.dirs.profiles, 'remy.md')), 'the profile is still there: the delete can be run again');
  assert.ok(fs.existsSync(path.join(S.dirs.studio, 'characters', 'remy.json')), 'with its history');
  assert.ok(fs.existsSync(path.join(S.draftDir(id), 'draft.json')), 'and its draft (put back)');
  const again = await api.del('/api/cast/profiles/remy?deleteRefs=1&draftImages=1');
  assert.equal(again.statusCode, 200, again.body);
  assert.deepEqual([again.json().refsDeleted, again.json().draftsDeleted], [1, 1]);
  assert.ok(!fs.existsSync(path.join(S.dirs.profiles, 'remy.md')) && !fs.existsSync(path.join(S.dirs.refs, 'remy-01.png')));
  assert.ok(!fs.existsSync(path.join(S.dirs.studio, 'characters', 'remy.json')) && !fs.existsSync(S.draftDir(id)));
});

// A character deleted with its drafts KEPT, then a new character of the same name: the old draft is no
// longer held by any character (the new one's history does not list it, and its delete would never
// take it) — so it is deletable on its own, not stuck behind "delete the character".
test('a kept draft of a deleted character stays deletable on its own after a NEW character of the same name appears — ownership is the history, not the name', async () => {
  const { id } = await savedDraft('Otto');
  assert.equal((await api.del('/api/cast/profiles/otto')).statusCode, 200, 'deleted, drafts kept');
  assert.ok(fs.existsSync(path.join(S.draftDir(id), 'draft.json')));
  assert.equal((await api.post('/api/cast/profiles', { name: 'Otto', description: 'A different Otto.' })).statusCode, 201);
  const r = await api.del(`/api/cast/drafts/${id}?images=1&done=1&updatedAt=${encodeURIComponent((await S.view(id)).updatedAt)}`);
  assert.equal(r.statusCode, 200, r.body);
  assert.ok(!fs.existsSync(S.draftDir(id)));
  // …while a draft the character's history DOES list still goes only with the character.
  const { id: held } = await savedDraft('Pia');
  const blocked = await api.del(`/api/cast/drafts/${held}?images=1`);
  assert.equal(blocked.statusCode, 409, blocked.body);
  assert.match(blocked.json().error, /goes with its character/);
});

test('a saved draft whose character profile is gone (deleted by hand) can be deleted on its own — its paid images are never stuck', async () => {
  const { id } = await savedDraft('Ivy');
  fs.rmSync(path.join(S.dirs.profiles, 'ivy.md'));
  assert.equal((await api.del('/api/cast/profiles/ivy')).statusCode, 404, 'the Cast page has nothing left to delete it by');
  const imgs = (await S.view(id)).images.length;
  const res = await api.del(`/api/cast/drafts/${id}?images=${imgs}&done=${imgs}&updatedAt=${encodeURIComponent((await S.view(id)).updatedAt)}`);
  assert.equal(res.statusCode, 200, res.body);
  assert.ok(!fs.existsSync(S.draftDir(id)));
});

test('/api/media/elements/* serves a draft\'s images and NONE of the studio\'s records — draft.json, request files, journals, a lock, character files — however the path is spelled', async () => {
  const d = await S.newDraft({ name: 'Med' });
  await S.seedImages(d.id, 1);
  const dir = S.draftDir(d.id);
  fs.writeFileSync(path.join(dir, 'batches', 'b009.request.json'), '{}');
  fs.writeFileSync(path.join(dir, 'batches', 'b009.journal.json'), '{}');
  fs.mkdirSync(path.join(S.dirs.studio, 'characters'), { recursive: true });
  fs.writeFileSync(path.join(S.dirs.studio, 'characters', 'zz.json'), '{}');
  const peek = path.join(S.dirs.elements, 'peek');
  fs.symlinkSync(dir, peek); // a link elsewhere under elements/ that leads into the studio
  const lockDir = path.join(dir, '.writer.lock');
  fs.mkdirSync(lockDir);
  fs.writeFileSync(path.join(lockDir, 'owner.json'), '{}');
  try {
    const at = `/api/media/elements/studio/drafts/${d.id}`;
    const img = await api.get(`${at}/images/i001.png`);
    assert.equal(img.statusCode, 200, img.body);
    assert.deepEqual(img.rawPayload.subarray(0, 8), PNG_SIG);
    assert.equal((await api.get('/api/media/elements/peek/images/i001.png')).statusCode, 200, 'an image is an image by any path');
    for (const url of [
      `${at}/draft.json`, `${at}/batches/b009.request.json`, `${at}/batches/b009.journal.json`, `${at}/.writer.lock/owner.json`,
      '/api/media/elements/studio/characters/zz.json', `/api/media/elements/STUDIO/drafts/${d.id}/draft.json`,
      `/api/media/elements/studio/drafts/${d.id}/%64raft.json`, '/api/media/elements/peek/draft.json',
    ]) {
      const res = await api.get(url);
      assert.equal(res.statusCode, 404, `${url} → ${res.statusCode}`);
    }
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
    fs.rmSync(peek, { force: true });
  }
});
