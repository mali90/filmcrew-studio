// src/lib/cast-draft.js — the draft on disk, and the one function that turns a click into a priced,
// immutable work order. Config-free (web/server imports it lazily; the CLIs call the same functions).
//
// The money rules this file pins:
//   * planBatch is PURE: (draft, body, {caps, prices, now}) → {request, draftPatch}. The request is
//     the immutable work order (`batches/<bid>.request.json`, exclusive-create): the price quoted and
//     the work paid for come from the same document. It never carries image data.
//   * Caps are enforced before anything is queued: looks 1–8, more 1–4, a hero + at most 6 views
//     (7 references — the most a render can use; A.4 #10), instruction ≤ 500, custom text ≤ 200,
//     64 images per draft, parents must be `done`, committed drafts take no new work.
//   * foldJournals turns each child's journal into the manifest. A dead child's batch becomes
//     `interrupted`: done images are kept, submitted ones become `abandoned` (they may bill), pending
//     ones `not-sent` (they cannot). Folding twice changes nothing — no ledger row is ever counted twice.
//   * The ledger counts every submit that may have created a job — including refused and ambiguous
//     ones — and never a `not-sent` image. The LLM profile draft is never in the image totals.
//   * A view joins the set a save copies in the fold that first sees it finished, and never again: what is not in
//     the set is not saved, and what the person then takes out stays out.
//
// Ledger granularity (one row per batch or one per image) is the implementer's choice; every ledger
// assertion below sums the rows of a batch, so either passes.
//
// TDD (red first, leg A1-5): src/lib/cast-draft.js does not exist yet.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkTmp } from '../helpers/tmp.js';
import { armed, pending } from '../helpers/tdd.js';

const cd = await armed(() => import('../../src/lib/cast-draft.js'), [
  'DRAFT_ID_RE', 'BATCH_ID_RE', 'IMAGE_ID_RE', 'createDraft', 'readDraft', 'writeDraft', 'planBatch',
  'writeRequest', 'readRequest', 'readJournal', 'writeJournal', 'foldJournals', 'draftView', 'ledgerTotals',
  'draftDirFor', 'listDrafts', 'setSelection', 'MAX_REFS', 'MAX_DRAFT_IMAGES', 'MAX_PENDING_BATCHES',
]);
const im = await armed(() => import('../../src/lib/image-models.js'), ['imageCapsFor']);
const ia = await armed(() => import('../../src/lib/image-args.js'), ['buildImageArgs']);
const cp = await armed(() => import('../../src/lib/cast-prompts.js'), ['styleById', 'heroPrompt', 'viewPrompt', 'editPrompt', 'variationPrompt', 'restylePrompt']);
const P = pending(cd && im && ia && cp, 'A1-5: src/lib/cast-draft.js');
const {
  DRAFT_ID_RE, BATCH_ID_RE, IMAGE_ID_RE, createDraft, readDraft, writeDraft, planBatch,
  writeRequest, readRequest, readJournal, writeJournal, foldJournals, draftView, ledgerTotals,
} = cd ?? {};

const { dir: STUDIO, cleanup } = mkTmp('cast-draft');
test.after(cleanup);

const NOW = '2026-12-12T10:00:00.000Z';
const LATER = '2026-12-12T10:05:00.000Z';
const MODEL = 'gpt-image-2.6-sunburst@fal';
const BRIEF = { name: 'Bea', description: 'A night-shift baker who sings to her dough', look: 'short silver hair, round glasses', style: '3d-animated' };
const PRICES = { [MODEL]: { perImageUsd: { square: 0.0527, portrait: 0.0412 }, perInputImageUsd: null } };
const caps = () => im.imageCapsFor(MODEL);
const near = (a, b, label) => assert.ok(Math.abs(a - b) < 1e-9, `${label}: ${a} ≈ ${b}`);
const sum = (rows, k) => rows.reduce((s, r) => s + (Number(r[k]) || 0), 0);

/** A sync throw or an async rejection, matched the same way. */
const refuses = (fn, check) => assert.rejects(async () => fn(), check);
const status = (code) => (e) => { assert.equal(e.statusCode, code, `${e.message} → ${code}`); return true; };

async function newDraft(over = {}) {
  return createDraft(STUDIO, { kind: 'scratch', brief: { ...BRIEF }, model: MODEL, now: NOW, ...over });
}
const merge = (d, patch) => ({ ...d, ...patch });
const markDone = (d, ids) => ({ ...d, images: d.images.map((x) => (ids.includes(x.id) ? { ...x, status: 'done', file: `images/${x.id}.png` } : x)) });

/** A draft with two done looks (i001, i002) and no batch in flight. */
async function draftWithLooks() {
  const { draft, draftDir } = await newDraft();
  const { draftPatch } = await planBatch(draft, { kind: 'looks', count: 2 }, { caps: caps(), prices: PRICES, now: NOW });
  const d = markDone(merge(draft, draftPatch), ['i001', 'i002']);
  d.batches = d.batches.map((b) => ({ ...b, state: 'done' }));
  return { draft: d, draftDir };
}

// ── ids ─────────────────────────────────────────────────────────────────────
test('id regexes: batch bNNN, image iNNN, and draft ids that are path- and job-id-safe', P, async () => {
  for (const ok of ['b001', 'b042', 'b999']) assert.ok(BATCH_ID_RE.test(ok), ok);
  for (const bad of ['b1', 'B001', 'b001/..', '../b001', 'b001.json', '', 'b-001']) assert.ok(!BATCH_ID_RE.test(bad), bad);
  for (const ok of ['i001', 'i064']) assert.ok(IMAGE_ID_RE.test(ok), ok);
  for (const bad of ['i1', 'I001', 'i001.png', '../i001', '', 'i001 ']) assert.ok(!IMAGE_ID_RE.test(bad), bad);
  const { draft } = await newDraft();
  assert.ok(DRAFT_ID_RE.test(draft.id), `a created id (${draft.id}) passes`);
  // ':' would collide with the job-id namespace (cast:<draftId>/<bid>); '/' and '..' escape the studio.
  for (const bad of ['', '.', '..', 'a/b', 'a\\b', 'a:b', '%2e%2e', ' d1', 'd1 ', 'x'.repeat(200)]) assert.ok(!DRAFT_ID_RE.test(bad), JSON.stringify(bad));
});

// ── createDraft / readDraft / writeDraft ────────────────────────────────────
test('createDraft writes drafts/<id>/draft.json in the v1 shape', P, async () => {
  const { draft, draftDir } = await newDraft();
  assert.equal(draftDir, path.join(STUDIO, 'drafts', draft.id));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(draftDir, 'draft.json'), 'utf8')), draft);
  assert.deepEqual(await readDraft(draftDir), draft);
  const { id, ...rest } = draft;
  assert.ok(id);
  assert.deepEqual(rest, {
    v: 1, kind: 'scratch', status: 'open', createdAt: NOW, updatedAt: NOW,
    brief: { name: 'Bea', description: BRIEF.description, look: BRIEF.look, style: '3d-animated' },
    target: null, model: MODEL, custom: null,
    seq: { image: 0, batch: 0, profile: 0 },
    batches: [], images: [],
    selection: { hero: null, views: [], descriptions: {} },
    profile: { state: 'none', jobId: null, drafts: [], file: null, error: null },
    ledger: [], commit: null, lastError: null,
  });
});

test('two drafts never share an id or a directory', P, async () => {
  const a = await newDraft();
  const b = await newDraft();
  assert.notEqual(a.draft.id, b.draft.id);
  assert.notEqual(a.draftDir, b.draftDir);
});

test('a custom model snapshots its endpoints into the draft (the draft keeps its own facts)', P, async () => {
  const { draft } = await newDraft({ model: 'custom@fal', custom: { family: 'nano-banana', t2i: 'acme/img', edit: 'acme/img/edit' } });
  assert.equal(draft.model, 'custom@fal');
  assert.deepEqual(draft.custom, { provider: 'fal', family: 'nano-banana', t2i: 'acme/img', edit: 'acme/img/edit' });
});

test('createDraft refuses bad briefs with 400 and writes nothing', P, async () => {
  const before = fs.existsSync(path.join(STUDIO, 'drafts')) ? fs.readdirSync(path.join(STUDIO, 'drafts')).length : 0;
  await refuses(() => newDraft({ brief: { ...BRIEF, description: 'x'.repeat(2001) } }), status(400));
  await refuses(() => newDraft({ brief: { ...BRIEF, look: 'x'.repeat(1001) } }), status(400));
  await refuses(() => newDraft({ brief: { ...BRIEF, description: '   ' } }), status(400));
  await refuses(() => newDraft({ brief: { ...BRIEF, style: 'pixar' } }), status(400));
  await refuses(() => newDraft({ model: 'dall-e@fal' }), status(400));
  const after = fs.existsSync(path.join(STUDIO, 'drafts')) ? fs.readdirSync(path.join(STUDIO, 'drafts')).length : 0;
  assert.equal(after, before, 'no draft directory was created');
  // the limits themselves are inclusive
  await newDraft({ brief: { ...BRIEF, description: 'x'.repeat(2000), look: 'y'.repeat(1000) } });
  // a name is optional until save
  const { draft } = await newDraft({ brief: { ...BRIEF, name: '' } });
  assert.ok(!draft.brief.name);
});

test('writeDraft is atomic: an unserialisable draft leaves the old file intact and no temp behind', P, async () => {
  const { draft, draftDir } = await newDraft();
  const next = { ...draft, updatedAt: LATER, lastError: 'x' };
  await writeDraft(draftDir, next);
  assert.deepEqual(await readDraft(draftDir), next);
  const bad = { ...next };
  bad.self = bad; // circular → JSON.stringify throws
  await refuses(() => writeDraft(draftDir, bad), () => true);
  assert.deepEqual(await readDraft(draftDir), next, 'the previous draft.json survives');
  assert.deepEqual(fs.readdirSync(draftDir).filter((f) => f !== 'draft.json' && !fs.statSync(path.join(draftDir, f)).isDirectory()), [], 'no temp file left');
});

test('readDraft of a missing draft throws', P, async () => {
  await refuses(() => readDraft(path.join(STUDIO, 'drafts', 'nope')), () => true);
});

// ── planBatch: looks ────────────────────────────────────────────────────────
test('looks: priced work order with one t2i item per image, no image data, and a pure draft patch', P, async () => {
  const { draft } = await newDraft();
  const snapshot = JSON.stringify(draft);
  const { request, draftPatch } = await planBatch(draft, { kind: 'looks', count: 2 }, { caps: caps(), prices: PRICES, now: NOW });
  assert.equal(JSON.stringify(draft), snapshot, 'planBatch does not mutate the draft');

  const style = cp.styleById('3d-animated');
  const prompt = cp.heroPrompt({ brief: draft.brief, style });
  const args = ia.buildImageArgs(caps(), { mode: 't2i', prompt, shape: 'square' });
  assert.equal(request.v, 1);
  assert.equal(request.draftId, draft.id);
  assert.equal(request.batchId, 'b001');
  assert.equal(request.kind, 'looks');
  assert.equal(request.model, MODEL);
  assert.equal(request.provider, 'fal');
  assert.equal(request.family, 'gpt-image');
  assert.equal(request.createdAt, NOW);
  near(request.estUsd, 0.1054, 'request.estUsd');
  assert.equal(request.items.length, 2);
  for (const [i, item] of request.items.entries()) {
    assert.equal(item.imageId, `i00${i + 1}`);
    assert.equal(item.mode, 't2i');
    assert.equal(item.target, 'openai/gpt-image-2.6/sunburst/text-to-image');
    assert.deepEqual(item.args, args, 'exactly the builder\'s args');
    assert.deepEqual(item.inputs, []);
    assert.equal(item.inputArg, 'image_urls');
    assert.equal(item.shape, 'square');
    assert.equal(item.estUsd, 0.0527);
    assert.equal(item.role, 'look');
    assert.ok(item.view == null);
    assert.ok(item.parentId == null);
  }
  assert.ok(!/data:|image_urls"\s*:/.test(JSON.stringify(request)), 'the request file never holds image data');

  const next = merge(draft, draftPatch);
  assert.deepEqual(next.seq, { image: 2, batch: 1, profile: 0 });
  assert.equal(next.batches.length, 1);
  const b = next.batches[0];
  assert.equal(b.id, 'b001');
  assert.equal(b.kind, 'looks');
  assert.equal(b.state, 'queued');
  assert.equal(b.jobId, `cast:${draft.id}/b001`);
  assert.equal(b.model, MODEL);
  assert.equal(b.provider, 'fal');
  assert.deepEqual(b.imageIds, ['i001', 'i002']);
  near(b.estUsd, 0.1054, 'batch.estUsd');
  assert.equal(b.billedUsd, null);
  assert.equal(b.createdAt, NOW);
  assert.deepEqual(next.images.map((x) => [x.id, x.batchId, x.role, x.status]), [['i001', 'b001', 'look', 'pending'], ['i002', 'b001', 'look', 'pending']]);
  assert.equal(next.images[0].prompt, prompt);
  assert.equal(next.images[0].provenance.source, 'generated');
  assert.equal(next.images[0].provenance.estUsd, 0.0527);
  assert.equal(next.images[0].error, null);
  assert.deepEqual(next.ledger, draft.ledger, 'planning charges nothing — the ledger only moves when work is submitted');
});

test('ids keep counting across batches (b002, i003…)', P, async () => {
  const { draft } = await draftWithLooks();
  const { request, draftPatch } = await planBatch(draft, { kind: 'looks', count: 1 }, { caps: caps(), prices: PRICES, now: LATER });
  assert.equal(request.batchId, 'b002');
  assert.deepEqual(request.items.map((i) => i.imageId), ['i003']);
  assert.deepEqual(merge(draft, draftPatch).seq, { image: 3, batch: 2, profile: 0 });
});

test('an empty or missing price table plans the same work with unknown prices — never 0', P, async () => {
  const { draft } = await newDraft();
  for (const prices of [{}, undefined]) {
    const { request, draftPatch } = await planBatch(draft, { kind: 'looks', count: 2 }, { caps: caps(), prices, now: NOW });
    assert.equal(request.estUsd, null);
    for (const item of request.items) assert.equal(item.estUsd, null);
    assert.equal(merge(draft, draftPatch).batches[0].estUsd, null);
  }
});

test('a custom model is priced unknown even when the table has a row for it', P, async () => {
  const custom = { family: 'nano-banana', t2i: 'acme/img', edit: 'acme/img/edit' };
  const { draft } = await newDraft({ model: 'custom@fal', custom });
  const c = im.imageCapsFor('custom@fal', { custom });
  const { request } = await planBatch(draft, { kind: 'looks', count: 1 }, { caps: c, prices: { 'custom@fal': { perImageUsd: { square: 0.01, portrait: 0.01 } } }, now: NOW });
  assert.equal(request.estUsd, null);
  assert.equal(request.items[0].estUsd, null);
  assert.equal(request.items[0].target, 'acme/img');
});

// ── planBatch: views, edit, more, restyle ───────────────────────────────────
test('views: one edit item per view, drawn from the hero, shaped per view, identity restated', P, async () => {
  const { draft } = await draftWithLooks();
  const views = [{ view: 'three-quarter' }, { view: 'profile' }, { view: 'full-body' }];
  const { request, draftPatch } = await planBatch(draft, { kind: 'views', heroId: 'i001', views }, { caps: caps(), prices: PRICES, now: LATER });
  const style = cp.styleById('3d-animated');
  assert.equal(request.kind, 'views');
  assert.deepEqual(request.items.map((i) => i.imageId), ['i003', 'i004', 'i005']);
  assert.deepEqual(request.items.map((i) => i.shape), ['square', 'square', 'portrait']);
  assert.deepEqual(request.items.map((i) => i.estUsd), [0.0527, 0.0527, 0.0412]);
  near(request.estUsd, 0.1466, 'mixed-shape total');
  for (const [k, item] of request.items.entries()) {
    assert.equal(item.mode, 'edit');
    assert.equal(item.target, 'openai/gpt-image-2.6/sunburst/edit');
    assert.deepEqual(item.inputs, ['images/i001.png'], 'every view is drawn from the hero, never from another view');
    assert.equal(item.inputArg, 'image_urls');
    assert.equal(item.role, 'view');
    assert.equal(item.view, views[k].view);
    assert.equal(item.parentId, 'i001');
    const prompt = cp.viewPrompt({ brief: draft.brief, style, view: views[k].view });
    assert.deepEqual(item.args, ia.buildImageArgs(caps(), { mode: 'edit', prompt, shape: item.shape }));
    assert.ok(!('image_urls' in item.args));
  }
  const next = merge(draft, draftPatch);
  assert.deepEqual(next.images.slice(2).map((x) => [x.id, x.role, x.view, x.parentId, x.status]),
    [['i003', 'view', 'three-quarter', 'i001', 'pending'], ['i004', 'view', 'profile', 'i001', 'pending'], ['i005', 'view', 'full-body', 'i001', 'pending']]);
});

test('views: expression and custom text reach the prompt; custom text over 200 chars is refused', P, async () => {
  const { draft } = await draftWithLooks();
  const { request } = await planBatch(draft, { kind: 'views', heroId: 'i001', views: [{ view: 'expression', expression: 'laughing' }, { view: 'custom', text: 'holding a loaf' }] }, { caps: caps(), prices: PRICES, now: LATER });
  assert.ok(request.items[0].args.prompt.includes('laughing'));
  assert.ok(request.items[1].args.prompt.includes('holding a loaf'));
  await refuses(() => planBatch(draft, { kind: 'views', heroId: 'i001', views: [{ view: 'custom', text: 'x'.repeat(201) }] }, { caps: caps(), prices: PRICES, now: LATER }), status(400));
  await refuses(() => planBatch(draft, { kind: 'views', heroId: 'i001', views: [{ view: 'side' }] }, { caps: caps(), prices: PRICES, now: LATER }), status(400));
  await refuses(() => planBatch(draft, { kind: 'views', heroId: 'i001', views: [] }, { caps: caps(), prices: PRICES, now: LATER }), status(400));
});

test('A.4 #10 — a hero plus at most six views: seven references, the most a render can use', P, async () => {
  const { draft } = await draftWithLooks();
  const six = ['front', 'three-quarter', 'profile', 'full-body', 'expression', 'back'].map((view) => ({ view, ...(view === 'expression' ? { expression: 'calm' } : {}) }));
  const ok = await planBatch(draft, { kind: 'views', heroId: 'i001', views: six }, { caps: caps(), prices: PRICES, now: LATER });
  assert.equal(ok.request.items.length, 6);
  await refuses(() => planBatch(draft, { kind: 'views', heroId: 'i001', views: [...six, { view: 'custom', text: 'one too many' }] }, { caps: caps(), prices: PRICES, now: LATER }), (e) => {
    assert.equal(e.statusCode, 400);
    assert.match(e.message, /7/);
    return true;
  });
});

test('edit: one edit item from the parent, the instruction verbatim, the parent\'s shape', P, async () => {
  const { draft } = await draftWithLooks();
  const { request, draftPatch } = await planBatch(draft, { kind: 'edit', imageId: 'i002', instruction: 'make the apron blue' }, { caps: caps(), prices: PRICES, now: LATER });
  assert.equal(request.items.length, 1);
  const [item] = request.items;
  assert.equal(item.mode, 'edit');
  assert.deepEqual(item.inputs, ['images/i002.png']);
  assert.equal(item.parentId, 'i002');
  assert.equal(item.role, 'edit');
  assert.equal(item.shape, 'square');
  assert.equal(item.args.prompt, cp.editPrompt({ instruction: 'make the apron blue', brief: draft.brief, style: cp.styleById('3d-animated') }));
  const next = merge(draft, draftPatch);
  assert.equal(next.batches.at(-1).instruction, 'make the apron blue');
  assert.equal(next.batches.at(-1).parentId, 'i002');
  await refuses(() => planBatch(draft, { kind: 'edit', imageId: 'i002', instruction: 'x'.repeat(501) }, { caps: caps(), prices: PRICES, now: LATER }), status(400));
  await refuses(() => planBatch(draft, { kind: 'edit', imageId: 'i002', instruction: '  ' }, { caps: caps(), prices: PRICES, now: LATER }), status(400));
});

test('more: 1–4 variations of one image', P, async () => {
  const { draft } = await draftWithLooks();
  const { request } = await planBatch(draft, { kind: 'more', imageId: 'i001', count: 2 }, { caps: caps(), prices: PRICES, now: LATER });
  assert.equal(request.items.length, 2);
  for (const item of request.items) {
    assert.equal(item.role, 'variation');
    assert.equal(item.parentId, 'i001');
    assert.equal(item.mode, 'edit');
    assert.deepEqual(item.inputs, ['images/i001.png']);
    assert.equal(item.args.prompt, cp.variationPrompt({ brief: draft.brief, style: cp.styleById('3d-animated') }));
  }
  for (const count of [0, 5, 1.5, -1]) {
    await refuses(() => planBatch(draft, { kind: 'more', imageId: 'i001', count }, { caps: caps(), prices: PRICES, now: LATER }), status(400));
  }
});

test('restyle: one edit item that converts the parent to the draft\'s current style', P, async () => {
  const { draft } = await draftWithLooks();
  const anime = { ...draft, brief: { ...draft.brief, style: 'anime' } };
  const { request } = await planBatch(anime, { kind: 'restyle', imageId: 'i001' }, { caps: caps(), prices: PRICES, now: LATER });
  assert.equal(request.items.length, 1);
  assert.equal(request.items[0].mode, 'edit');
  assert.equal(request.items[0].parentId, 'i001');
  assert.equal(request.items[0].args.prompt, cp.restylePrompt({ brief: anime.brief, style: cp.styleById('anime') }));
});

test('looks: count is a whole number 1–8', P, async () => {
  const { draft } = await newDraft();
  for (const count of [0, 9, 2.5, -1, undefined]) {
    await refuses(() => planBatch(draft, { kind: 'looks', count }, { caps: caps(), prices: PRICES, now: NOW }), status(400));
  }
  const eight = await planBatch(draft, { kind: 'looks', count: 8 }, { caps: caps(), prices: PRICES, now: NOW });
  assert.equal(eight.request.items.length, 8);
});

test('a parent that is not done, or does not exist, is refused with 400', P, async () => {
  const { draft } = await newDraft();
  const { draftPatch } = await planBatch(draft, { kind: 'looks', count: 1 }, { caps: caps(), prices: PRICES, now: NOW });
  const pendingDraft = merge(draft, draftPatch); // i001 is still pending
  await refuses(() => planBatch(pendingDraft, { kind: 'views', heroId: 'i001', views: [{ view: 'profile' }] }, { caps: caps(), prices: PRICES, now: NOW }), status(400));
  await refuses(() => planBatch(pendingDraft, { kind: 'edit', imageId: 'i001', instruction: 'x' }, { caps: caps(), prices: PRICES, now: NOW }), status(400));
  await refuses(() => planBatch(pendingDraft, { kind: 'more', imageId: 'i999', count: 1 }, { caps: caps(), prices: PRICES, now: NOW }), status(400));
  await refuses(() => planBatch(pendingDraft, { kind: 'edit', imageId: '../i001', instruction: 'x' }, { caps: caps(), prices: PRICES, now: NOW }), status(400));
});

test('an unknown kind is 400; a committed or discarded draft takes no new work (409); 64 images per draft (409)', P, async () => {
  const { draft } = await draftWithLooks();
  await refuses(() => planBatch(draft, { kind: 'upscale' }, { caps: caps(), prices: PRICES, now: LATER }), status(400));
  for (const s of ['committed', 'discarded']) {
    await refuses(() => planBatch({ ...draft, status: s }, { kind: 'looks', count: 1 }, { caps: caps(), prices: PRICES, now: LATER }), status(409));
  }
  const full = { ...draft, seq: { ...draft.seq, image: 62 }, images: Array.from({ length: 62 }, (_, i) => ({ ...draft.images[0], id: `i${String(i + 1).padStart(3, '0')}` })) };
  await refuses(() => planBatch(full, { kind: 'looks', count: 4 }, { caps: caps(), prices: PRICES, now: LATER }), status(409));
  const ok = await planBatch(full, { kind: 'looks', count: 2 }, { caps: caps(), prices: PRICES, now: LATER });
  assert.deepEqual(ok.request.items.map((i) => i.imageId), ['i063', 'i064'], 'exactly 64 is allowed');
});

// ── the immutable request file ──────────────────────────────────────────────
test('writeRequest is exclusive-create: the quoted work order can never be rewritten', P, async () => {
  const { draft, draftDir } = await newDraft();
  const { request } = await planBatch(draft, { kind: 'looks', count: 1 }, { caps: caps(), prices: PRICES, now: NOW });
  await writeRequest(draftDir, request);
  assert.ok(fs.existsSync(path.join(draftDir, 'batches', 'b001.request.json')));
  assert.deepEqual(await readRequest(draftDir, 'b001'), request);
  await refuses(() => writeRequest(draftDir, { ...request, estUsd: 0 }), () => true);
  assert.deepEqual(await readRequest(draftDir, 'b001'), request, 'unchanged');
  await refuses(() => readRequest(draftDir, '../draft'), () => true);
});

test('writeRequest lands whole or not at all: a write that fails leaves no request file, so the batch id is free again', P, async () => {
  const { draft, draftDir } = await newDraft();
  const { request } = await planBatch(draft, { kind: 'looks', count: 1 }, { caps: caps(), prices: PRICES, now: NOW });
  const realLink = fs.promises.link;
  fs.promises.link = async () => { throw Object.assign(new Error('i/o error'), { code: 'EIO' }); }; // the process "dies" at the last step
  try {
    await refuses(() => writeRequest(draftDir, request), () => true);
  } finally { fs.promises.link = realLink; }
  assert.deepEqual(fs.readdirSync(path.join(draftDir, 'batches')), [], 'no half request, no temp file');
  await writeRequest(draftDir, request);
  assert.deepEqual(await readRequest(draftDir, 'b001'), request);
});

test('writeRequest on a filesystem without hard links is refused (ENOLINKS), writing nothing — never a weaker, overwritable or half-written file', P, async () => {
  const { draft, draftDir } = await newDraft();
  const { request } = await planBatch(draft, { kind: 'looks', count: 1 }, { caps: caps(), prices: PRICES, now: NOW });
  const realLink = fs.promises.link;
  fs.promises.link = async () => { throw Object.assign(new Error('operation not supported'), { code: 'ENOTSUP' }); };
  let results;
  try {
    results = await Promise.allSettled([writeRequest(draftDir, request), writeRequest(draftDir, { ...request, estUsd: 9 })]);
  } finally { fs.promises.link = realLink; }
  for (const r of results) {
    assert.equal(r.status, 'rejected');
    assert.equal(r.reason.code, 'ENOLINKS');
  }
  assert.deepEqual(fs.readdirSync(path.join(draftDir, 'batches')), [], 'nothing written, no temp file');
});

// ── journals ────────────────────────────────────────────────────────────────
test('writeJournal / readJournal round-trip atomically; a missing journal reads as null', P, async () => {
  const { draftDir } = await newDraft();
  assert.equal(await readJournal(draftDir, 'b001'), null);
  const j = { v: 1, batchId: 'b001', pid: 123, startedAt: NOW, endedAt: null, state: 'running', images: { i001: { status: 'submitted', requestId: 'req_2', submits: 1 } } };
  await writeJournal(draftDir, 'b001', j);
  assert.ok(fs.existsSync(path.join(draftDir, 'batches', 'b001.journal.json')));
  assert.deepEqual(await readJournal(draftDir, 'b001'), j);
  await writeJournal(draftDir, 'b001', { ...j, state: 'done' });
  assert.equal((await readJournal(draftDir, 'b001')).state, 'done');
  assert.deepEqual(fs.readdirSync(path.join(draftDir, 'batches')), ['b001.journal.json'], 'no temp file left');
  await refuses(() => writeJournal(draftDir, '../../x', j), () => true);
});

// ── folding ─────────────────────────────────────────────────────────────────
const doneImage = (id, over = {}) => ({
  status: 'done', requestId: `req_${id}`, statusUrl: `http://q/st/${id}`, responseUrl: `http://q/rs/${id}`, submits: 1,
  submittedAt: NOW, completedAt: LATER, file: `images/${id}.png`, sha256: 'a'.repeat(64), width: 1024, height: 1024,
  seed: null, billedUsd: null, error: null, ...over,
});

async function plannedLooks(count, model = MODEL, prices = PRICES) {
  const { draft, draftDir } = await newDraft({ model });
  const { request, draftPatch } = await planBatch(draft, { kind: 'looks', count }, { caps: im.imageCapsFor(model), prices, now: NOW });
  const d = merge(draft, draftPatch);
  await writeDraft(draftDir, d);
  await writeRequest(draftDir, request);
  return { draft: d, draftDir, request };
}

test('fold: a done journal lands in images, the batch and the ledger', P, async () => {
  const { draft, draftDir } = await plannedLooks(2);
  await writeJournal(draftDir, 'b001', { v: 1, batchId: 'b001', pid: 1, startedAt: NOW, endedAt: LATER, state: 'done', images: { i001: doneImage('i001'), i002: doneImage('i002') } });
  const snapshot = JSON.stringify(draft);
  const next = await foldJournals(draft, draftDir, { isAlive: () => false });
  assert.equal(JSON.stringify(draft), snapshot, 'the input draft is not mutated');

  const b = next.batches[0];
  assert.equal(b.state, 'done');
  assert.equal(b.startedAt, NOW);
  assert.equal(b.endedAt, LATER);
  assert.equal(b.billedUsd, null, 'GPT Image on fal reports no cost');
  for (const id of ['i001', 'i002']) {
    const x = next.images.find((i) => i.id === id);
    assert.equal(x.status, 'done');
    assert.equal(x.file, `images/${id}.png`);
    assert.equal(x.provenance.requestId, `req_${id}`);
    assert.equal(x.provenance.sha256, 'a'.repeat(64));
    assert.equal(x.provenance.width, 1024);
    assert.equal(x.provenance.height, 1024);
    assert.equal(x.provenance.submits, 1);
    assert.equal(x.provenance.completedAt, LATER);
    assert.equal(x.error, null);
  }
  const rows = next.ledger.filter((r) => r.batchId === 'b001');
  assert.ok(rows.length >= 1, 'the finished batch is in the ledger');
  assert.equal(sum(rows, 'images'), 2);
  assert.equal(sum(rows, 'submits'), 2);
  near(sum(rows, 'estUsd'), 0.1054, 'ledger estimate');
  for (const r of rows) {
    assert.equal(r.provider, 'fal');
    assert.equal(r.model, MODEL);
    assert.equal(r.action, 'looks');
    assert.equal(r.billedSource, 'none');
    assert.equal(r.billedUsd, null);
    assert.ok(r.ts, 'timestamped');
  }
});

// A journal is a child-written file on disk: it may only ever point an image at a file inside its own
// draft (a commit copies `file` into the references folder), and only its own batch's images move.
test('fold: a journal can only report a draft image file, only for its own batch\'s images', P, async () => {
  const { draft, draftDir } = await plannedLooks(2);
  await writeJournal(draftDir, 'b001', { v: 1, batchId: 'b001', pid: 1, startedAt: NOW, endedAt: LATER, state: 'done', images: {
    i001: doneImage('i001', { file: '../../../../etc/passwd' }),
    i002: doneImage('i002', { file: '/tmp/i002.png' }),
    i009: doneImage('i009'), // not this batch's image
  } });
  const next = await foldJournals(draft, draftDir, { isAlive: () => false });
  for (const id of ['i001', 'i002']) assert.equal(next.images.find((x) => x.id === id).file, null, `${id}: a path outside images/ is never recorded`);
  assert.ok(!next.images.some((x) => x.id === 'i009'), 'a stray entry adds no image');
  assert.equal(draftView(next, draftDir, (abs) => abs).images.filter((x) => x.url).length, 0, 'and nothing is served for them');

  // A journal that names ANOTHER batch is not folded into this one.
  const other = await plannedLooks(1);
  await writeJournal(other.draftDir, 'b001', { v: 1, batchId: 'b007', pid: 1, startedAt: NOW, endedAt: LATER, state: 'done', images: { i001: doneImage('i001') } });
  const o = await foldJournals(other.draft, other.draftDir, { isAlive: () => false });
  assert.equal(o.images[0].status, 'pending');
  assert.equal(o.batches[0].state, 'queued');
  assert.deepEqual(o.ledger, []);
});

test('fold is idempotent — folding twice never counts a submit twice', P, async () => {
  const { draft, draftDir } = await plannedLooks(2);
  await writeJournal(draftDir, 'b001', { v: 1, batchId: 'b001', pid: 1, startedAt: NOW, endedAt: LATER, state: 'done', images: { i001: doneImage('i001'), i002: doneImage('i002') } });
  const once = await foldJournals(draft, draftDir, { isAlive: () => false });
  const twice = await foldJournals(once, draftDir, { isAlive: () => false });
  assert.deepEqual(twice, once);
});

test('fold: Segmind\'s billed cost is adopted (billedSource provider)', P, async () => {
  const sgModel = 'nano-banana-3@segmind';
  const { draft, draftDir } = await plannedLooks(2, sgModel, { [sgModel]: { perImageUsd: { square: 0.0392, portrait: 0.0392 } } });
  await writeJournal(draftDir, 'b001', { v: 1, batchId: 'b001', pid: 1, startedAt: NOW, endedAt: LATER, state: 'done',
    images: { i001: doneImage('i001', { billedUsd: 0.04 }), i002: doneImage('i002', { billedUsd: 0.041 }) } });
  const next = await foldJournals(draft, draftDir, { isAlive: () => false });
  near(next.batches[0].billedUsd, 0.081, 'batch billed');
  assert.equal(next.images[0].provenance.billedUsd, 0.04);
  const rows = next.ledger.filter((r) => r.batchId === 'b001');
  near(sum(rows, 'billedUsd'), 0.081, 'ledger billed');
  for (const r of rows) assert.equal(r.billedSource, 'provider');
});

test('fold: refused and ambiguous images still count as possibly billed; not-sent ones never do', P, async () => {
  const { draft, draftDir } = await plannedLooks(4);
  await writeJournal(draftDir, 'b001', { v: 1, batchId: 'b001', pid: 1, startedAt: NOW, endedAt: LATER, state: 'partial', images: {
    i001: doneImage('i001'),
    i002: { ...doneImage('i002'), status: 'refused', file: null, sha256: null, error: { kind: 'refused', message: 'fal …: the generated image was flagged by content moderation as sensitive (content_policy_violation)' } },
    i003: { status: 'failed', requestId: null, statusUrl: null, responseUrl: null, submits: 1, submittedAt: NOW, completedAt: null, file: null, sha256: null, width: null, height: null, seed: null, billedUsd: null, error: { kind: 'ambiguous', message: 'fal …: the submit MAY already have been queued and billed — NOT retried' } },
    i004: { status: 'not-sent', requestId: null, submits: 0, file: null, error: null },
  } });
  const next = await foldJournals(draft, draftDir, { isAlive: () => false });
  assert.equal(next.batches[0].state, 'partial');
  assert.deepEqual(next.images.map((x) => x.status), ['done', 'refused', 'failed', 'not-sent']);
  assert.equal(next.images[1].error.kind, 'refused');
  assert.equal(next.images[2].error.kind, 'ambiguous');
  const rows = next.ledger.filter((r) => r.batchId === 'b001');
  assert.equal(sum(rows, 'submits'), 3, 'done + refused + ambiguous may all bill');
  assert.equal(sum(rows, 'images'), 3);
  near(sum(rows, 'estUsd'), 0.0527 * 3, 'the not-sent image costs nothing');
});

test('fold: a dead child\'s batch is interrupted — done kept, submitted abandoned, pending not-sent', P, async () => {
  const { draft, draftDir } = await plannedLooks(3);
  await writeJournal(draftDir, 'b001', { v: 1, batchId: 'b001', pid: 999999, startedAt: NOW, endedAt: null, state: 'running', images: {
    i001: doneImage('i001'),
    i002: { status: 'submitted', requestId: 'req_i002', statusUrl: 'http://q/st/i002', responseUrl: 'http://q/rs/i002', submits: 1, submittedAt: NOW },
    i003: { status: 'pending', submits: 0 },
  } });
  const next = await foldJournals(draft, draftDir, { isAlive: (pid) => { assert.equal(pid, 999999); return false; } });
  assert.equal(next.batches[0].state, 'interrupted');
  assert.deepEqual(next.images.map((x) => x.status), ['done', 'abandoned', 'not-sent']);
  assert.equal(next.images[1].provenance.requestId, 'req_i002', 'the abandoned image keeps what a retrieve needs');
  const rows = next.ledger.filter((r) => r.batchId === 'b001');
  assert.equal(sum(rows, 'submits'), 2, 'the cost of what was sent is recorded');
});

test('fold: a batch recorded as interrupted stays interrupted when its old pid is later reused by an unrelated process', P, async () => {
  const { draft, draftDir } = await plannedLooks(2);
  await writeJournal(draftDir, 'b001', { v: 1, batchId: 'b001', pid: 999999, startedAt: NOW, endedAt: null, state: 'running', images: {
    i001: doneImage('i001'), i002: { status: 'submitted', requestId: 'req_i002', submits: 1, submittedAt: NOW },
  } });
  const once = await foldJournals(draft, draftDir, { isAlive: () => false });
  assert.equal(once.batches[0].state, 'interrupted');
  const again = await foldJournals(once, draftDir, { isAlive: () => true }); // pid 999999 now belongs to someone else
  assert.equal(again.batches[0].state, 'interrupted', 'not revived to running — commit and discard would wait on a stranger');
  assert.deepEqual(again.images.map((x) => x.status), ['done', 'abandoned']);
  assert.deepEqual(again.ledger, once.ledger, 'one ledger row, unchanged');
});

test('fold: a live child\'s batch stays running', P, async () => {
  const { draft, draftDir } = await plannedLooks(2);
  await writeJournal(draftDir, 'b001', { v: 1, batchId: 'b001', pid: process.pid, startedAt: NOW, endedAt: null, state: 'running', images: {
    i001: doneImage('i001'), i002: { status: 'submitted', requestId: 'req_x', submits: 1, submittedAt: NOW },
  } });
  const next = await foldJournals(draft, draftDir, { isAlive: () => true });
  assert.equal(next.batches[0].state, 'running');
  assert.deepEqual(next.images.map((x) => x.status), ['done', 'submitted']);
});

test('fold: a queued batch with no journal is left alone', P, async () => {
  const { draft, draftDir } = await plannedLooks(1);
  const next = await foldJournals(draft, draftDir, { isAlive: () => false });
  assert.equal(next.batches[0].state, 'queued');
  assert.equal(next.images[0].status, 'pending');
  assert.equal(next.ledger.filter((r) => r.batchId === 'b001').reduce((s, r) => s + (r.submits || 0), 0), 0, 'no ledger charge');
});

// image-gen journals `submitted` (submits 1, no request id yet) BEFORE each POST. A child killed while
// the POST is in flight therefore leaves exactly this on disk — and it must never fold as "not sent".
test('fold: a dead child caught mid-POST (submitted, no request id) → an ambiguous, possibly-billed image, counted in the ledger', P, async () => {
  const { draft, draftDir } = await plannedLooks(3);
  await writeJournal(draftDir, 'b001', { v: 1, batchId: 'b001', pid: 999999, startedAt: NOW, endedAt: null, state: 'running', images: {
    i001: doneImage('i001'),
    i002: { status: 'submitted', requestId: null, statusUrl: null, responseUrl: null, submits: 1, submittedAt: NOW, completedAt: null, file: null, error: null },
    i003: { status: 'pending', submits: 0 },
  } });
  const next = await foldJournals(draft, draftDir, { isAlive: () => false });
  assert.equal(next.batches[0].state, 'interrupted');
  const [, mid, never] = next.images;
  assert.equal(mid.status, 'failed', 'no request id: nothing to "check again", so it ends like an ambiguous submit');
  assert.equal(mid.error.kind, 'ambiguous');
  assert.match(mid.error.message, /MAY have been queued and billed/);
  assert.match(mid.error.message, new RegExp(NOW.replace(/[.]/g, '\\.')), 'says when to look for it on the dashboard');
  assert.equal(mid.provenance.submits, 1);
  assert.equal(never.status, 'not-sent');

  const rows = next.ledger.filter((r) => r.batchId === 'b001');
  assert.equal(sum(rows, 'submits'), 2, 'done + the mid-POST one; the pending one costs nothing');
  assert.equal(sum(rows, 'images'), 2);
  near(sum(rows, 'estUsd'), 0.0527 * 2, 'the mid-POST image is priced as possibly billed');
  const notes = rows.map((r) => r.note).join(' | ');
  assert.match(notes, /1 unconfirmed \(may have been billed\)/, notes);
  assert.match(notes, /1 not sent \(no charge\)/, `only the pending one is called unsent: ${notes}`);
  const totals = ledgerTotals(next);
  assert.equal(totals.submits, 2);
  assert.equal(totals.counts.unconfirmed, 1, 'unconfirmed — may have been billed');
  near(totals.mayHaveBilledUsd, 0.0527, 'its estimate is at risk, not free');
  assert.deepEqual(await foldJournals(next, draftDir, { isAlive: () => false }), next, 'idempotent');

  // A cancelled run that ended normally can leave the same entry; it settles the same way.
  const ended = await plannedLooks(1);
  await writeJournal(ended.draftDir, 'b001', { v: 1, batchId: 'b001', pid: 1, startedAt: NOW, endedAt: LATER, state: 'cancelled', images: {
    i001: { status: 'submitted', requestId: null, submits: 1, submittedAt: NOW },
  } });
  const e = await foldJournals(ended.draft, ended.draftDir, { isAlive: () => false });
  assert.equal(e.images[0].status, 'failed');
  assert.equal(e.images[0].error.kind, 'ambiguous');
  assert.equal(ledgerTotals(e).submits, 1);
});

test('fold: a queued batch whose recorded owner died before claiming its journal ends interrupted — nothing sent, no charge', P, async () => {
  const { draft, draftDir } = await plannedLooks(2);
  const owned = { ...draft, batches: draft.batches.map((b) => ({ ...b, pid: 424242 })) };
  const live = await foldJournals(owned, draftDir, { isAlive: () => true });
  assert.equal(live.batches[0].state, 'queued', 'a live owner may still claim it');

  const next = await foldJournals(owned, draftDir, { isAlive: (pid) => { assert.equal(pid, 424242); return false; } });
  assert.equal(next.batches[0].state, 'interrupted');
  assert.ok(next.batches[0].endedAt);
  assert.match(next.batches[0].error, /nothing was sent/);
  assert.deepEqual(next.images.map((x) => x.status), ['not-sent', 'not-sent']);
  const rows = next.ledger.filter((r) => r.batchId === 'b001');
  assert.equal(sum(rows, 'submits'), 0, 'the journal is claimed before any request: no journal, no request');
  assert.equal(ledgerTotals(next).submits, 0);
  // …and it no longer counts as pending, so the draft takes new work again.
  const again = planBatch(next, { kind: 'looks', count: 1 }, { caps: caps(), prices: PRICES, now: LATER });
  assert.equal(again.request.batchId, 'b002');
});

test('fold: a journal written between the first read and the death check is read again — never settled from a stale copy', P, async () => {
  const { draft, draftDir } = await plannedLooks(2);
  await writeJournal(draftDir, 'b001', { v: 1, batchId: 'b001', pid: 999999, startedAt: NOW, endedAt: null, state: 'running', images: {
    i001: { status: 'pending', submits: 0 }, i002: { status: 'pending', submits: 0 },
  } });
  // The child's last write lands just before it dies: i001 went out, i002 was accepted.
  const next = await foldJournals(draft, draftDir, {
    isAlive: () => {
      fs.writeFileSync(path.join(draftDir, 'batches', 'b001.journal.json'), JSON.stringify({ v: 1, batchId: 'b001', pid: 999999, startedAt: NOW, endedAt: null, state: 'running', images: {
        i001: { status: 'submitted', requestId: null, submits: 1, submittedAt: NOW },
        i002: { status: 'submitted', requestId: 'req_2', statusUrl: 'http://q/st/2', responseUrl: 'http://q/rs/2', submits: 1, submittedAt: NOW },
      } }));
      return false;
    },
  });
  assert.equal(next.batches[0].state, 'interrupted');
  assert.deepEqual(next.images.map((x) => [x.status, x.error?.kind]), [['failed', 'ambiguous'], ['abandoned', 'ambiguous']]);
  assert.equal(ledgerTotals(next).submits, 2, 'both possibly-billed submits are counted');
});

// ── a view that arrives joins the set ───────────────────────────────────────
// Judged by the folded draft alone: what is written back is what the fold returned (or what the person made of it).
// `now` is fixed: a batch that ended without saying when gets the time of the fold.
const dead = { isAlive: () => false, now: LATER };
const alive = { isAlive: () => true, now: LATER };
const viewsOf = (d) => d.selection.views;
/** Two looks (i001 is chosen) and one batch of views per list, planned and not yet run: b002, b003, … with images from i003 on. */
async function plannedViews(lists, { heroId = 'i001', ...over } = {}) {
  const { draft, draftDir } = await draftWithLooks();
  let d = { ...draft, selection: { hero: 'i001', views: [], descriptions: { i001: 'front, smiling' } }, ...over };
  for (const views of lists) {
    const { request, draftPatch } = planBatch(d, { kind: 'views', heroId, views: views.map((view) => ({ view })) }, { caps: caps(), prices: PRICES, now: NOW });
    await writeRequest(draftDir, request);
    d = merge(d, draftPatch);
  }
  return { draft: d, draftDir };
}
/** The journal of a batch whose named images are done; `rest` adds entries of any other kind. */
const arrive = (draftDir, bid, ids, { state = 'done', rest = {} } = {}) => writeJournal(draftDir, bid, {
  v: 1, batchId: bid, pid: 1, startedAt: NOW, endedAt: state === 'running' ? null : LATER, state, images: { ...Object.fromEntries(ids.map((id) => [id, doneImage(id)])), ...rest },
});

test('a view joins the set in the fold that first sees it finished — every read shows the same set, and folding what was written changes nothing', P, async () => {
  const { draft, draftDir } = await plannedViews([['three-quarter', 'profile']]);
  await arrive(draftDir, 'b002', ['i003'], { state: 'running', rest: { i004: { status: 'submitted', requestId: 'req_i004', submits: 1, submittedAt: NOW } } });
  const before = JSON.stringify(draft);
  const first = await foldJournals(draft, draftDir, alive);
  assert.deepEqual(first.selection, { hero: 'i001', views: ['i003'], descriptions: { i001: 'front, smiling' } }, 'the one that is there; nothing else of the selection moves');
  assert.equal(JSON.stringify(draft), before, 'the input draft is not mutated');
  assert.deepEqual(await foldJournals(draft, draftDir, alive), first, 'read again before anything is written: the same');
  assert.deepEqual(await foldJournals(first, draftDir, alive), first, 'written, and folded again: the same');
  await arrive(draftDir, 'b002', ['i003', 'i004']);
  assert.deepEqual(viewsOf(await foldJournals(first, draftDir, dead)), ['i003', 'i004']);
});

test('what the person makes of the set once a view has arrived is never undone by a fold: a view taken out, an older take put back', P, async () => {
  const { draft, draftDir } = await plannedViews([['three-quarter', 'profile'], ['three-quarter']]);
  await arrive(draftDir, 'b002', ['i003', 'i004']);
  await arrive(draftDir, 'b003', ['i005']);
  const folded = await foldJournals(draft, draftDir, dead);
  assert.deepEqual(viewsOf(folded), ['i005', 'i004']);
  for (const views of [['i005'], ['i003', 'i004'], []]) {
    const written = { ...folded, selection: cd.setSelection(folded, { hero: 'i001', views }) };
    assert.deepEqual(await foldJournals(written, draftDir, dead), written, JSON.stringify(views));
  }
});

test('a newer take takes the place of the one in the set; an older one that comes late stays beside it — together, the newer is in', P, async () => {
  const { draft, draftDir } = await plannedViews([['three-quarter', 'profile'], ['three-quarter']]);
  await arrive(draftDir, 'b002', ['i003'], { state: 'running' });
  const first = await foldJournals(draft, draftDir, alive);
  await arrive(draftDir, 'b003', ['i005']);
  assert.deepEqual(viewsOf(await foldJournals(first, draftDir, alive)), ['i005'], 'the redraw is in its place');

  const late = await plannedViews([['three-quarter'], ['three-quarter']]);
  await arrive(late.draftDir, 'b003', ['i004']);
  const newer = await foldJournals(late.draft, late.draftDir, alive);
  assert.deepEqual(viewsOf(newer), ['i004']);
  await arrive(late.draftDir, 'b002', ['i003']);
  const both = await foldJournals(newer, late.draftDir, dead);
  assert.equal(both.images.find((x) => x.id === 'i003').status, 'done', 'it is kept in the draft');
  assert.deepEqual(viewsOf(both), ['i004']);
  assert.deepEqual(viewsOf(await foldJournals(late.draft, late.draftDir, dead)), ['i004'], 'the same when one fold sees them both');
});

test('only a view of the look that is chosen now joins — and it takes the place of one drawn from another, however new that is', P, async () => {
  for (const hero of ['i002', null]) {
    const { draft, draftDir } = await plannedViews([['three-quarter']], { selection: { hero, views: [], descriptions: {} } });
    await arrive(draftDir, 'b002', ['i003']);
    const next = await foldJournals(draft, draftDir, dead);
    assert.equal(next.images.at(-1).status, 'done');
    assert.deepEqual(next.selection, draft.selection, `the chosen look is ${hero}`);
  }
  const { draft, draftDir } = await plannedViews([['three-quarter']]);
  const other = planBatch(draft, { kind: 'views', heroId: 'i002', views: [{ view: 'three-quarter' }] }, { caps: caps(), prices: PRICES, now: NOW });
  const d = markDone(merge(draft, other.draftPatch), ['i004']);
  await arrive(draftDir, 'b002', ['i003']);
  assert.deepEqual(viewsOf(await foldJournals({ ...d, selection: { ...d.selection, views: ['i004'] } }, draftDir, dead)), ['i003']);
});

test('an image that is not a view never joins by itself: a change to the chosen look, or more like it, is for the person to choose', P, async () => {
  const { draft, draftDir } = await plannedViews([]);
  const { request, draftPatch } = planBatch(draft, { kind: 'more', imageId: 'i001', count: 2 }, { caps: caps(), prices: PRICES, now: NOW });
  await writeRequest(draftDir, request);
  await arrive(draftDir, 'b002', ['i003', 'i004']);
  assert.deepEqual((await foldJournals(merge(draft, draftPatch), draftDir, dead)).selection, draft.selection);
});

test('the set stays in send order, whatever arrives first; what shows no view comes behind', P, async () => {
  const { draft, draftDir } = await plannedViews([['expression', 'full-body'], ['three-quarter']], { selection: { hero: 'i001', views: ['i002'], descriptions: {} } });
  await arrive(draftDir, 'b002', ['i003', 'i004']);
  const first = await foldJournals(draft, draftDir, alive);
  assert.deepEqual(viewsOf(first), ['i004', 'i003', 'i002'], 'full body, expression, and a second look');
  await arrive(draftDir, 'b003', ['i005']);
  assert.deepEqual(viewsOf(await foldJournals(first, draftDir, dead)), ['i005', 'i004', 'i003', 'i002']);
});

test('different custom views both join and a redraw replaces only the take with matching words', P, async () => {
  const { draft, draftDir } = await plannedViews([]);
  let d = draft;
  const order = async (...words) => {
    const views = words.map((text) => ({ view: 'custom', text }));
    const { request, draftPatch } = planBatch(d, { kind: 'views', heroId: 'i001', views }, { caps: caps(), prices: PRICES, now: NOW });
    await writeRequest(draftDir, request);
    await arrive(draftDir, request.batchId, request.items.map((i) => i.imageId));
    d = await foldJournals(merge(d, draftPatch), draftDir, dead);
    return viewsOf(d);
  };
  assert.deepEqual(await order('waving', 'asleep'), ['i003', 'i004']);
  assert.deepEqual(await order('waving'), ['i005', 'i004'], 'the other custom view stays in its place');
  assert.deepEqual(await foldJournals(d, draftDir, dead), d);
});

test('a separately drawn front counts against capacity, from ordering until arrival, but redraws fit', P, async () => {
  const { draft, draftDir } = await plannedViews([['front', 'three-quarter', 'profile', 'full-body', 'expression', 'back']]);
  const order = (d, view) => planBatch(d, { kind: 'views', heroId: 'i001', views: [view] }, { caps: caps(), prices: PRICES, now: NOW });
  await arrive(draftDir, 'b002', ['i003', 'i004', 'i005', 'i006', 'i007', 'i008']);
  const done = await foldJournals(draft, draftDir, dead);
  assert.deepEqual(viewsOf(done), ['i003', 'i004', 'i005', 'i006', 'i007', 'i008']);
  for (const d of [draft, done]) {
    assert.throws(() => order(d, { view: 'custom', text: 'waving' }), (e) => e.statusCode === 400 && /at most 7/.test(e.message));
    assert.equal(order(d, { view: 'front' }).request.items.length, 1);
    assert.equal(order(d, { view: 'profile' }).request.items.length, 1);
  }
});

test('a view the 7-reference cap has no room for stays beside the set — an extended character\'s own references count; a redraw always fits', P, async () => {
  const { draft, draftDir } = await newDraft({
    kind: 'extend', brief: { style: '3d-animated' }, target: { slug: 'ann', name: 'Ann', heroRef: 'ann-01.png', existingRefs: ['ann-01.png', 'ann-02.png', 'ann-03.png', 'ann-04.png', 'ann-05.png'] },
  });
  let d = {
    ...draft, seq: { ...draft.seq, image: 1 }, selection: { hero: 'i001', views: [], descriptions: {} },
    images: [{ id: 'i001', batchId: null, role: 'existing', view: null, parentId: null, file: 'images/i001.png', prompt: null, status: 'done', error: null, provenance: { source: 'existing', submits: 0 } }],
  };
  const order = async (bid, ids, views, atOrder = d) => {
    const { request, draftPatch } = planBatch(atOrder, { kind: 'views', heroId: 'i001', views: views.map((view) => ({ view })) }, { caps: caps(), prices: PRICES, now: NOW });
    await writeRequest(draftDir, request);
    await arrive(draftDir, bid, ids);
    d = await foldJournals(merge(d, draftPatch), draftDir, dead);
    return viewsOf(d);
  };
  assert.deepEqual(await order('b001', ['i002', 'i003'], ['profile', 'full-body']), ['i002', 'i003'], '5 + 2 = 7; her own look is one of the five');
  await assert.rejects(order('b002', ['i004'], ['back']), (e) => e.statusCode === 400 && /at most 7/.test(e.message));
  const room = { ...d, selection: { ...d.selection, views: ['i002'] } };
  assert.deepEqual(await order('b002', ['i004'], ['back'], room), ['i002', 'i003'], 'if the person filled the set after ordering, an eighth stays beside');
  assert.equal(d.images.find((x) => x.id === 'i004').status, 'done');
  assert.deepEqual(await order('b003', ['i005'], ['profile']), ['i005', 'i003']);
});

test('a draft that is not open keeps its set as it is, though a view of its look arrives', P, async () => {
  const { draft, draftDir } = await plannedViews([['three-quarter']]);
  await arrive(draftDir, 'b002', ['i003']);
  for (const status of ['committing', 'committed', 'discarded']) {
    const next = await foldJournals({ ...draft, status }, draftDir, dead);
    assert.equal(next.images.at(-1).status, 'done', status);
    assert.deepEqual(next.selection, draft.selection, status);
  }
});

test('a view that arrives by the evidence of a tail, or by a check, joins like any other — and once, whatever becomes of the check\'s journal', P, async () => {
  const stale = { status: 'submitted', requestId: 'req_i003', submits: 1, submittedAt: NOW };
  const byTail = await plannedViews([['three-quarter']]);
  await arrive(byTail.draftDir, 'b002', [], { state: 'running', rest: { i003: stale } });
  const evidence = { state: 'done', images: { i003: { status: 'done', file: 'images/i003.png', requestId: 'req_i003', error: null } }, at: LATER, source: 'tail' };
  const told = { ...byTail.draft, batches: byTail.draft.batches.map((b) => (b.id === 'b002' ? { ...b, evidence } : b)) };
  assert.deepEqual(viewsOf(await foldJournals(told, byTail.draftDir, dead)), ['i003']);

  const { draft, draftDir } = await plannedViews([['three-quarter']]);
  await arrive(draftDir, 'b002', [], { state: 'running', rest: { i003: stale } });
  const lost = await foldJournals(draft, draftDir, dead);
  assert.equal(lost.images.at(-1).status, 'abandoned');
  assert.deepEqual(viewsOf(lost), []);
  const { request, draftPatch } = planBatch(lost, { kind: 'retrieve' }, { caps: caps(), prices: PRICES, now: LATER });
  await writeRequest(draftDir, request);
  await arrive(draftDir, 'b003', ['i003']);
  const fetched = await foldJournals(merge(lost, draftPatch), draftDir, dead);
  assert.deepEqual(viewsOf(fetched), ['i003']);

  // Taken out: its first batch's journal still says "submitted", and for a while nobody can read the check's.
  const out = { ...fetched, selection: cd.setSelection(fetched, { hero: 'i001', views: [] }) };
  const journal = path.join(draftDir, 'batches', 'b003.journal.json');
  const bytes = fs.readFileSync(journal);
  for (const broken of [() => fs.writeFileSync(journal, '{ half'), () => fs.rmSync(journal)]) {
    broken();
    const meanwhile = await foldJournals(out, draftDir, dead);
    assert.equal(meanwhile.images.at(-1).status, 'done', 'a picture that is there is not "abandoned" again');
    fs.writeFileSync(journal, bytes);
    assert.deepEqual(viewsOf(await foldJournals(meanwhile, draftDir, dead)), [], 'and does not arrive a second time');
  }
});

// ── retrieve planning ───────────────────────────────────────────────────────
test('retrieve: an abandoned image is re-fetched by GET only — no new image id, no new price', P, async () => {
  const { draft, draftDir } = await plannedLooks(2);
  await writeJournal(draftDir, 'b001', { v: 1, batchId: 'b001', pid: 1, startedAt: NOW, endedAt: LATER, state: 'partial', images: {
    i001: doneImage('i001'),
    i002: { status: 'abandoned', requestId: 'req_i002', statusUrl: 'http://q/st/i002', responseUrl: 'http://q/rs/i002', submits: 1, submittedAt: NOW, error: { kind: 'transient', message: 'poll failed' } },
  } });
  const folded = await foldJournals(draft, draftDir, { isAlive: () => false });
  const { request, draftPatch } = await planBatch(folded, { kind: 'retrieve', imageId: 'i002' }, { caps: caps(), prices: PRICES, now: LATER });
  assert.equal(request.kind, 'retrieve');
  assert.equal(request.batchId, 'b002');
  assert.equal(request.items.length, 1);
  assert.deepEqual(
    { imageId: request.items[0].imageId, requestId: request.items[0].requestId, statusUrl: request.items[0].statusUrl, responseUrl: request.items[0].responseUrl },
    { imageId: 'i002', requestId: 'req_i002', statusUrl: 'http://q/st/i002', responseUrl: 'http://q/rs/i002' },
  );
  assert.ok(!('args' in request.items[0]) || request.items[0].args == null, 'nothing to submit');
  const next = merge(folded, draftPatch);
  assert.equal(next.seq.image, folded.seq.image, 'no new image id');
  assert.equal(next.images.length, folded.images.length);
  assert.deepEqual(next.batches.at(-1).imageIds, ['i002']);
});

test('retrieve is refused for a done image and for one with no request id (an ambiguous submit)', P, async () => {
  const { draft, draftDir } = await plannedLooks(2);
  await writeJournal(draftDir, 'b001', { v: 1, batchId: 'b001', pid: 1, startedAt: NOW, endedAt: LATER, state: 'partial', images: {
    i001: doneImage('i001'),
    i002: { status: 'failed', requestId: null, submits: 1, error: { kind: 'ambiguous', message: 'may already have been queued and billed' } },
  } });
  const folded = await foldJournals(draft, draftDir, { isAlive: () => false });
  await refuses(() => planBatch(folded, { kind: 'retrieve', imageId: 'i001' }, { caps: caps(), prices: PRICES, now: LATER }), status(400));
  await refuses(() => planBatch(folded, { kind: 'retrieve', imageId: 'i002' }, { caps: caps(), prices: PRICES, now: LATER }), status(400));
});

// ── totals and the client view ──────────────────────────────────────────────
test('ledgerTotals: billed and estimated kept apart, unpriced flagged, the LLM never counted', P, () => {
  const rows = [
    { ts: NOW, batchId: 'b001', action: 'looks', provider: 'segmind', model: 'nano-banana-3@segmind', images: 2, submits: 2, estUsd: 0.0784, billedUsd: 0.08, billedSource: 'provider' },
    { ts: NOW, batchId: 'b002', action: 'views', provider: 'fal', model: MODEL, images: 2, submits: 2, estUsd: 0.1054, billedUsd: null, billedSource: 'none' },
    { ts: NOW, batchId: 'p1', action: 'profile', llm: true, provider: 'claude', model: 'claude-opus-5-5', images: 0, submits: 1, estUsd: 0.2, billedUsd: 0.3, billedSource: 'none', note: 'your LLM' },
  ];
  const t = ledgerTotals({ ledger: rows });
  near(t.billedUsd, 0.08, 'billed');
  near(t.estUsd, 0.1054, 'estimated (only rows without a billed amount)');
  assert.equal(t.unpriced, false);

  const t2 = ledgerTotals({ ledger: [...rows, { ts: NOW, batchId: 'b003', action: 'looks', provider: 'fal', model: 'custom@fal', images: 1, submits: 1, estUsd: null, billedUsd: null, billedSource: 'none', unpriced: true }] });
  assert.equal(t2.unpriced, true);
  near(t2.estUsd, 0.1054, 'an unpriced row adds no number — and no NaN');
  assert.ok(Number.isFinite(t2.billedUsd) && Number.isFinite(t2.estUsd));

  const empty = ledgerTotals({ ledger: [] });
  assert.equal(empty.billedUsd, 0);
  assert.equal(empty.estUsd, 0);
  assert.equal(empty.unpriced, false);
});

test('draftView: a url for every image on disk (via urlFor), null otherwise; the draft is not mutated', P, async () => {
  const { draft, draftDir } = await plannedLooks(2);
  const d = markDone(draft, ['i001']);
  const snapshot = JSON.stringify(d);
  const seen = [];
  const urlFor = (abs) => { seen.push(abs); return `/media/${path.relative(STUDIO, abs).split(path.sep).join('/')}`; };
  const view = await draftView(d, draftDir, urlFor);
  assert.equal(JSON.stringify(d), snapshot);
  assert.ok(seen.includes(path.join(draftDir, 'images', 'i001.png')), 'urlFor receives the absolute file path');
  assert.equal(view.images[0].url, urlFor(path.join(draftDir, 'images', 'i001.png')));
  assert.equal(view.images[1].url ?? null, null);
  assert.equal(view.id, d.id);
});

// ── more ids, caps and guards (leg A1-5 acceptance) ─────────────────────────
test('traversal-shaped ids never pass, and draftDirFor refuses them before any path is built', P, () => {
  for (const bad of ['../x', 'i1/..', '%2e%2e', 'b1', 'i0001x']) {
    assert.ok(!DRAFT_ID_RE.test(bad) && !BATCH_ID_RE.test(bad) && !IMAGE_ID_RE.test(bad), bad);
    assert.throws(() => cd.draftDirFor(STUDIO, bad), (e) => e.statusCode === 400, bad);
  }
  for (const bad of [null, undefined, 42, '20261212-100000-a3f9/..', '20261212-100000-A3F9']) {
    assert.throws(() => cd.draftDirFor(STUDIO, bad), (e) => e.statusCode === 400, String(bad));
  }
  assert.equal(cd.draftDirFor(STUDIO, '20261212-100000-a3f9'), path.join(STUDIO, 'drafts', '20261212-100000-a3f9'));
  assert.deepEqual([cd.MAX_REFS, cd.MAX_DRAFT_IMAGES, cd.MAX_PENDING_BATCHES], [7, 64, 2]);
});

test('20 interleaved writeDraft calls: draft.json is always whole JSON, and no temp file is left', P, async () => {
  const { draft, draftDir } = await newDraft();
  const file = path.join(draftDir, 'draft.json');
  const seen = [];
  await Promise.all([
    ...Array.from({ length: 20 }, (_, k) => writeDraft(draftDir, { ...draft, lastError: `w${k}` })),
    ...Array.from({ length: 20 }, async () => { seen.push(JSON.parse(await fs.promises.readFile(file, 'utf8')).id); }),
  ]);
  assert.ok(seen.every((id) => id === draft.id), 'every read parsed');
  assert.match((await readDraft(draftDir)).lastError, /^w\d+$/);
  assert.deepEqual(fs.readdirSync(draftDir).filter((f) => !fs.statSync(path.join(draftDir, f)).isDirectory()), ['draft.json'], 'no temp file left');
});

test('writeDraft bumps updatedAt only when told the time, and never writes into another draft\'s folder', P, async () => {
  const a = await newDraft();
  const b = await newDraft();
  const written = await writeDraft(a.draftDir, a.draft, { now: LATER });
  assert.equal(written.updatedAt, LATER);
  assert.equal((await readDraft(a.draftDir)).updatedAt, LATER);
  await refuses(() => writeDraft(b.draftDir, a.draft), () => true);
  assert.equal((await readDraft(b.draftDir)).id, b.draft.id, 'b is untouched');
});

test('two batches queued or running is the limit (409) — a retrieve counts too', P, async () => {
  const { draft } = await newDraft();
  const one = merge(draft, (await planBatch(draft, { kind: 'looks', count: 1 }, { caps: caps(), prices: PRICES, now: NOW })).draftPatch);
  const two = merge(one, (await planBatch(one, { kind: 'looks', count: 1 }, { caps: caps(), prices: PRICES, now: NOW })).draftPatch);
  await refuses(() => planBatch(two, { kind: 'looks', count: 1 }, { caps: caps(), prices: PRICES, now: NOW }), status(409));
  await refuses(() => planBatch(two, { kind: 'retrieve' }, { caps: caps(), prices: PRICES, now: NOW }), status(409));
  // once one of them has ended, there is room again
  const ended = { ...two, batches: two.batches.map((b, k) => (k === 0 ? { ...b, state: 'done' } : b)) };
  const ok = await planBatch(ended, { kind: 'looks', count: 1 }, { caps: caps(), prices: PRICES, now: NOW });
  assert.equal(ok.request.batchId, 'b003');
});

test('a custom model without an edit endpoint can make looks, but views and edits are refused (400)', P, async () => {
  const custom = { family: 'gpt-image', t2i: 'acme/img' };
  const { draft } = await newDraft({ model: 'custom@fal', custom });
  const c = im.imageCapsFor('custom@fal', { custom: draft.custom });
  const { draftPatch } = await planBatch(draft, { kind: 'looks', count: 1 }, { caps: c, prices: PRICES, now: NOW });
  const d = markDone(merge(draft, draftPatch), ['i001']);
  d.batches = d.batches.map((b) => ({ ...b, state: 'done' }));
  for (const body of [
    { kind: 'views', heroId: 'i001', views: [{ view: 'profile' }] },
    { kind: 'edit', imageId: 'i001', instruction: 'make the apron blue' },
    { kind: 'more', imageId: 'i001', count: 1 },
    { kind: 'restyle', imageId: 'i001' },
  ]) {
    await refuses(() => planBatch(d, body, { caps: c, prices: PRICES, now: LATER }), (e) => {
      assert.equal(e.statusCode, 400, body.kind);
      assert.match(e.message, /edit/i);
      return true;
    });
  }
});

test('retrieve with nothing abandoned is refused: "nothing to check — no request id"', P, async () => {
  const { draft } = await draftWithLooks();
  await refuses(() => planBatch(draft, { kind: 'retrieve' }, { caps: caps(), prices: PRICES, now: LATER }), (e) => {
    assert.equal(e.statusCode, 400);
    assert.match(e.message, /nothing to check — no request id/);
    return true;
  });
});

test('retrieve settles a billed figure on the image: totals never count it twice (estimate + bill)', P, async () => {
  const sgModel = 'nano-banana-3@segmind';
  const prices = { [sgModel]: { perImageUsd: { square: 0.0392, portrait: 0.0392 } } };
  const { draft, draftDir } = await plannedLooks(1, sgModel, prices);
  await writeJournal(draftDir, 'b001', { v: 1, batchId: 'b001', pid: 1, startedAt: NOW, endedAt: LATER, state: 'failed', images: {
    i001: { status: 'abandoned', requestId: 'req_1', statusUrl: null, responseUrl: null, submits: 1, submittedAt: NOW, error: { kind: 'transient', message: 'poll failed' } },
  } });
  const folded = await foldJournals(draft, draftDir, { isAlive: () => false });
  near(ledgerTotals(folded).estUsd, 0.0392, 'before the retrieve: the estimate');
  assert.equal(ledgerTotals(folded).counts.unconfirmed, 1);

  const { request, draftPatch } = await planBatch(folded, { kind: 'retrieve' }, { caps: im.imageCapsFor(sgModel), prices, now: LATER });
  const planned = merge(folded, draftPatch);
  // a retrieve journal: a GET, no submit — even if the child reported one, it is not adopted
  await writeJournal(draftDir, request.batchId, { v: 1, batchId: request.batchId, pid: 1, startedAt: LATER, endedAt: LATER, state: 'done', images: {
    i001: { status: 'done', submits: 0, completedAt: LATER, file: 'images/i001.png', sha256: 'b'.repeat(64), width: 1024, height: 1024, billedUsd: 0.04, error: null },
  } });
  const after = await foldJournals(planned, draftDir, { isAlive: () => false });
  const img = after.images[0];
  assert.equal(img.status, 'done');
  assert.equal(img.provenance.submits, 1, 'the original submit is kept');
  assert.equal(img.provenance.requestId, 'req_1');
  const t = ledgerTotals(after);
  near(t.billedUsd, 0.04, 'billed');
  near(t.estUsd, 0, 'the estimate is replaced by the bill, not added to it');
  assert.equal(t.counts.unconfirmed, 0);
  const rrows = after.ledger.filter((r) => r.batchId === request.batchId);
  assert.equal(sum(rrows, 'submits'), 0);
  assert.equal(sum(rrows, 'estUsd'), 0);
});

test('a retrieve that learns no new amount keeps the bill already known — it never erases a charge', P, async () => {
  const sgModel = 'nano-banana-3@segmind';
  const prices = { [sgModel]: { perImageUsd: { square: 0.0392, portrait: 0.0392 } } };
  const { draft, draftDir } = await plannedLooks(1, sgModel, prices);
  // Billed (the provider reported its cost), then the download failed: abandoned WITH a known bill.
  await writeJournal(draftDir, 'b001', { v: 1, batchId: 'b001', pid: 1, startedAt: NOW, endedAt: LATER, state: 'failed', images: {
    i001: { status: 'abandoned', requestId: 'req_1', statusUrl: null, responseUrl: null, submits: 1, submittedAt: NOW, billedUsd: 0.041, error: { kind: 'download', message: 'download failed' } },
  } });
  let d = await foldJournals(draft, draftDir, { isAlive: () => false });
  near(ledgerTotals(d).billedUsd, 0.041, 'the known bill');

  // "Check again" times out while polling: still abandoned, and its journal knows no cost.
  const check = async (entry) => {
    const { request, draftPatch } = await planBatch(d, { kind: 'retrieve' }, { caps: im.imageCapsFor(sgModel), prices, now: LATER });
    await writeJournal(draftDir, request.batchId, { v: 1, batchId: request.batchId, pid: 1, startedAt: LATER, endedAt: LATER, state: 'failed', images: { i001: entry } });
    d = await foldJournals(merge(d, draftPatch), draftDir, { isAlive: () => false });
  };
  await check({ status: 'abandoned', requestId: 'req_1', submits: 0, completedAt: LATER, billedUsd: null, error: { kind: 'transient', message: 'timed out' } });
  assert.equal(d.images[0].provenance.billedUsd, 0.041, 'null is "no new receipt", not "no charge"');
  near(ledgerTotals(d).billedUsd, 0.041, 'the charge is still counted');
  near(ledgerTotals(d).estUsd, 0, 'and not swapped back for the estimate');

  // A later check that does report an amount replaces it.
  await check({ status: 'done', submits: 0, completedAt: LATER, file: 'images/i001.png', sha256: 'c'.repeat(64), width: 1024, height: 1024, billedUsd: 0.0392, error: null });
  assert.equal(d.images[0].provenance.billedUsd, 0.0392);
  near(ledgerTotals(d).billedUsd, 0.0392, 'one figure per image, never two');
});

test('fold: a batch that ended without a journal (cancelled while queued) leaves nothing pending and charges nothing', P, async () => {
  const { draft, draftDir } = await plannedLooks(2);
  const cancelled = { ...draft, batches: draft.batches.map((b) => ({ ...b, state: 'cancelled', endedAt: LATER })) };
  const next = await foldJournals(cancelled, draftDir, { isAlive: () => false });
  assert.deepEqual(next.images.map((x) => x.status), ['not-sent', 'not-sent']);
  const rows = next.ledger.filter((r) => r.batchId === 'b001');
  assert.equal(rows.length, 1);
  assert.equal(sum(rows, 'submits'), 0);
  assert.equal(sum(rows, 'estUsd'), 0);
  assert.deepEqual(await foldJournals(next, draftDir, { isAlive: () => false }), next, 'idempotent');
});

test('ledgerTotals from the images: billed and estimate split, refused/unconfirmed counted, not-sent and uploads cost 0', P, () => {
  const img = (id, status, prov, error = null) => ({ id, status, error, provenance: { source: 'generated', submits: 1, estUsd: 0.0527, billedUsd: null, ...prov } });
  const d = {
    images: [
      img('i001', 'done', {}),
      img('i002', 'refused', {}, { kind: 'refused', message: 'generated image … content_policy_violation' }),
      img('i003', 'failed', {}, { kind: 'ambiguous', message: 'may have been billed' }),
      img('i004', 'not-sent', { submits: 0 }),
      img('i005', 'done', { estUsd: 0.0392, billedUsd: 0.04 }),
      img('i006', 'done', { source: 'upload', submits: 0, estUsd: null }),
      img('i007', 'abandoned', { estUsd: 0.0412 }, { kind: 'ambiguous', message: 'may still be billed' }),
    ],
    // rows are NOT summed when images exist: this one would double count i005, the LLM row is never an image cost
    ledger: [{ batchId: 'b009', action: 'retrieve', images: 0, submits: 0, estUsd: 0, billedUsd: 0.04, billedSource: 'provider' },
      { batchId: 'p1', llm: true, submits: 1, estUsd: 0.2, billedUsd: 0.3 }],
  };
  const t = ledgerTotals(d);
  near(t.billedUsd, 0.04, 'billed');
  near(t.estUsd, 0.0527 * 3 + 0.0412, 'estimated: done + refused + ambiguous + abandoned, without a bill');
  near(t.mayHaveBilledUsd, 0.0527 * 2 + 0.0412, 'the part that may or may not be charged');
  assert.deepEqual(t.counts, { refused: 1, unconfirmed: 2 });
  assert.equal(t.submits, 5);
  assert.equal(t.unpriced, false);

  const u = ledgerTotals({ images: [img('i001', 'done', { estUsd: null })], ledger: [] });
  assert.equal(u.unpriced, true, 'an unknown price is flagged…');
  assert.equal(u.estUsd, 0, '…and adds no number');
  assert.equal(ledgerTotals({ images: [img('i001', 'not-sent', { submits: 0, estUsd: null })], ledger: [] }).unpriced, false, 'a not-sent image has no price to know');
});

test('draftView: no absolute path leaves the server, and totals ride along', P, async () => {
  const { draft, draftDir } = await plannedLooks(1);
  const d = {
    ...markDone(draft, ['i001']),
    profile: { ...draft.profile, state: 'edited', file: 'profile/edited.md', drafts: [{ n: 1, file: 'profile/draft-1.md', at: NOW, provider: 'claude', model: 'm' }] },
    commit: { slug: 'bea', mode: 'create', files: [{ from: 'images/i001.png', to: path.join(STUDIO, '..', 'refs', 'bea-01.png'), sha256: 'a'.repeat(64) }], profileFile: path.join(STUDIO, '..', 'profiles', 'bea.md'), startedAt: NOW, committedAt: LATER },
  };
  const view = draftView(d, draftDir, (abs) => `/api/media/elements/studio/${path.relative(STUDIO, abs).split(path.sep).join('/')}`);
  const json = JSON.stringify(view);
  for (const abs of [STUDIO, draftDir, path.dirname(STUDIO)]) assert.ok(!json.includes(abs), `no ${abs} in the view`);
  assert.equal(view.commit.files[0].to, 'bea-01.png');
  assert.equal(view.commit.profileFile, 'bea.md');
  assert.equal(view.profile.file, 'profile/edited.md');
  assert.equal(view.images[0].url, `/api/media/elements/studio/drafts/${d.id}/images/i001.png`);
  assert.deepEqual(view.totals, ledgerTotals(d));
});

test('setSelection: usable ids, no duplicates, one-line descriptions, at most 7 references', P, async () => {
  const { draft } = await draftWithLooks();
  const sel = cd.setSelection(draft, { hero: 'i001', views: ['i002'], descriptions: { i002: 'Bea,\n  three-quarter view ' } });
  assert.deepEqual(sel, { hero: 'i001', views: ['i002'], descriptions: { i002: 'Bea, three-quarter view' } });
  assert.deepEqual(cd.setSelection(draft, {}), { hero: null, views: [], descriptions: {} }, 'clearing is allowed');
  for (const bad of [
    { hero: 'i001', views: ['i001'] },
    { hero: null, views: ['i002'] },
    { hero: 'i009', views: [] },
    { hero: '../i001', views: [] },
    { hero: 'i001', views: [], descriptions: { i077: 'x' } },
    { hero: 'i001', views: [], descriptions: { i001: 'x'.repeat(201) } },
  ]) {
    assert.throws(() => cd.setSelection(draft, bad), (e) => e.statusCode === 400, JSON.stringify(bad));
  }
  const pendingOne = merge(draft, (await planBatch(draft, { kind: 'looks', count: 1 }, { caps: caps(), prices: PRICES, now: LATER })).draftPatch);
  assert.throws(() => cd.setSelection(pendingOne, { hero: 'i003', views: [] }), (e) => e.statusCode === 400, 'a pending image cannot be chosen');

  const eight = { ...draft, images: Array.from({ length: 8 }, (_, i) => ({ ...draft.images[0], id: `i00${i + 1}`, file: `images/i00${i + 1}.png` })) };
  const ids = eight.images.map((x) => x.id);
  assert.equal(cd.setSelection(eight, { hero: ids[0], views: ids.slice(1, 7) }).views.length, 6);
  assert.throws(() => cd.setSelection(eight, { hero: ids[0], views: ids.slice(1) }), (e) => e.statusCode === 400 && /7/.test(e.message));
});

test('A.4 #10 on an extend draft: the character\'s existing references count toward the 7', P, async () => {
  const existingRefs = ['ann-01.png', 'ann-02.png', 'ann-03.png', 'ann-04.png', 'ann-05.png'];
  const { draft } = await newDraft({ kind: 'extend', brief: { style: '3d-animated' }, target: { slug: 'ann', name: 'Ann', heroRef: 'ann-01.png', existingRefs } });
  assert.equal(draft.kind, 'extend');
  assert.deepEqual(draft.target, { slug: 'ann', name: 'Ann', heroRef: 'ann-01.png', existingRefs });
  // the character's hero, copied into the draft as role `existing` (it IS ann-01, so it is not counted twice)
  const d = { ...draft, seq: { ...draft.seq, image: 1 }, images: [{ id: 'i001', batchId: null, role: 'existing', view: null, parentId: null, file: 'images/i001.png', prompt: null, status: 'done', error: null,
    provenance: { source: 'existing', origin: 'ann-01.png', submits: 0, estUsd: null, billedUsd: null } }] };
  const two = await planBatch(d, { kind: 'views', heroId: 'i001', views: [{ view: 'profile' }, { view: 'full-body' }] }, { caps: caps(), prices: PRICES, now: NOW });
  assert.equal(two.request.items.length, 2, '5 existing + 2 new = 7');
  await refuses(() => planBatch(d, { kind: 'views', heroId: 'i001', views: [{ view: 'profile' }, { view: 'full-body' }, { view: 'back' }] }, { caps: caps(), prices: PRICES, now: NOW }), (e) => {
    assert.equal(e.statusCode, 400);
    assert.match(e.message, /7/);
    return true;
  });
  const done = markDone(merge(d, two.draftPatch), ['i002', 'i003']);
  assert.deepEqual(cd.setSelection(done, { hero: 'i001', views: ['i002', 'i003'] }).views, ['i002', 'i003']);
  const more = { ...done, images: [...done.images, { ...done.images[1], id: 'i004', file: 'images/i004.png' }] };
  assert.throws(() => cd.setSelection(more, { hero: 'i001', views: ['i002', 'i003', 'i004'] }), (e) => e.statusCode === 400 && /7/.test(e.message), '5 existing + 3 new is refused');
});

test('listDrafts: every draft under the studio with its image count, newest first; strays ignored', P, async () => {
  const { dir, cleanup: done } = mkTmp('cast-draft-list');
  try {
    assert.deepEqual(await cd.listDrafts(dir), [], 'no studio yet');
    const a = await createDraft(dir, { kind: 'scratch', brief: { ...BRIEF }, model: MODEL, now: NOW });
    const b = await createDraft(dir, { kind: 'scratch', brief: { ...BRIEF, name: 'Pip' }, model: MODEL, now: LATER });
    await writeDraft(b.draftDir, merge(b.draft, (await planBatch(b.draft, { kind: 'looks', count: 3 }, { caps: caps(), prices: PRICES, now: LATER })).draftPatch));
    fs.mkdirSync(path.join(dir, 'drafts', 'junk'));
    fs.mkdirSync(path.join(dir, 'drafts', '20261212-100000-ffff')); // a well-formed id with no draft.json
    const list = await cd.listDrafts(dir);
    assert.deepEqual(list.map((x) => [x.id, x.status, x.images, x.updatedAt]), [[b.draft.id, 'open', 3, LATER], [a.draft.id, 'open', 0, NOW]]);
    assert.equal(list[0].active, 1);
    assert.equal(list[0].name, 'Pip');
  } finally { done(); }
});

// ── edges of the manifest ───────────────────────────────────────────────────
test('createDraft with a fixed id that already exists → 409, and the existing draft is untouched', P, async () => {
  const { draft, draftDir } = await newDraft();
  const bytes = fs.readFileSync(path.join(draftDir, 'draft.json'));
  await refuses(() => createDraft(STUDIO, { kind: 'scratch', brief: { ...BRIEF, name: 'Other' }, model: MODEL, now: NOW }, { id: draft.id }), status(409));
  assert.deepEqual(fs.readFileSync(path.join(draftDir, 'draft.json')), bytes, 'never overwritten');
  await refuses(() => createDraft(STUDIO, { kind: 'scratch', brief: { ...BRIEF }, model: MODEL, now: NOW }, { id: '../escape' }), status(400));
  assert.ok(!fs.existsSync(path.join(STUDIO, 'escape')), 'a bad fixed id builds no path at all');
});

test('a damaged or newer draft.json is refused (500) on read — and is never written either', P, async () => {
  const { draft, draftDir } = await newDraft();
  const file = path.join(draftDir, 'draft.json');
  for (const bad of [{ ...draft, v: 2 }, { ...draft, id: '../x' }, [], null]) {
    fs.writeFileSync(file, JSON.stringify(bad));
    await refuses(() => readDraft(draftDir), status(500));
    await refuses(() => writeDraft(draftDir, bad), status(500));
  }
  fs.writeFileSync(file, '{ not json');
  await refuses(() => readDraft(draftDir), () => true);
  assert.deepEqual(await cd.listDrafts(path.dirname(path.dirname(draftDir))).then((l) => l.some((x) => x.id === draft.id)), false, 'listDrafts skips it instead of failing');
});

test('an upload draft with no style ("Match my image"): edits, variations and views plan; looks and restyle need a style (400)', P, async () => {
  const { draft } = await newDraft({ kind: 'upload', brief: { name: 'Ula', description: 'a lighthouse keeper', look: '', style: null } });
  assert.equal(draft.brief.style, null, 'an upload may keep its own style');
  const d = { ...draft, seq: { ...draft.seq, image: 1 }, images: [{ id: 'i001', batchId: null, role: 'upload', view: null, parentId: null, file: 'images/i001.png', prompt: null, status: 'done', error: null,
    provenance: { source: 'upload', origin: 'me.png', submits: 0, estUsd: null, billedUsd: null, width: 600, height: 900 } }] };
  const opts = { caps: caps(), prices: PRICES, now: NOW };
  await refuses(() => planBatch(d, { kind: 'looks', count: 1 }, opts), (e) => e.statusCode === 400 && /style/.test(e.message));
  await refuses(() => planBatch(d, { kind: 'restyle', imageId: 'i001' }, opts), (e) => e.statusCode === 400 && /style/.test(e.message));
  const edit = await planBatch(d, { kind: 'edit', imageId: 'i001', instruction: 'make the coat yellow' }, opts);
  assert.equal(edit.request.items[0].shape, 'portrait', 'a tall upload keeps a tall frame');
  assert.deepEqual(edit.request.items[0].inputs, ['images/i001.png']);
  const clean = await planBatch(d, { kind: 'edit', imageId: 'i001', preset: 'clean-front' }, opts);
  assert.equal(clean.request.items[0].shape, 'square', 'the clean front view is a hero candidate');
  await refuses(() => planBatch(d, { kind: 'edit', imageId: 'i001', preset: 'make-it-pop' }, opts), status(400));
  assert.equal((await planBatch(d, { kind: 'more', imageId: 'i001', count: 2 }, opts)).request.items.length, 2);
  assert.equal((await planBatch(d, { kind: 'views', heroId: 'i001', views: [{ view: 'profile' }] }, opts)).request.items.length, 1);
});

test('an extend draft names its character by slug and its references by bare file name (400 otherwise, nothing written)', P, async () => {
  const before = fs.readdirSync(path.join(STUDIO, 'drafts')).length;
  for (const target of [
    null,
    { slug: '../ann', name: 'Ann', existingRefs: [] },
    { slug: 'Ann Marie', name: 'Ann', existingRefs: [] },
    { slug: 'ann', name: 'Ann', existingRefs: ['../ann-01.png'] },
    { slug: 'ann', name: 'Ann', existingRefs: ['refs/ann-01.png'] },
    { slug: 'ann', name: 'Ann', existingRefs: [''] },
    { slug: 'ann', name: 'Ann', existingRefs: 'ann-01.png' },
  ]) {
    await refuses(() => newDraft({ kind: 'extend', brief: { style: '3d-animated' }, target }), status(400));
  }
  assert.equal(fs.readdirSync(path.join(STUDIO, 'drafts')).length, before, 'no draft directory was created');
});

// ── the config-free canary (the runs-caps walker) ───────────────────────────
test('src/lib/cast-draft.js\'s STATIC import graph never reaches config.js, util.js, logger.js, queue-transport.js or dotenv', () => {
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const seen = new Set();
  const visit = (file) => {
    if (seen.has(file) || !fs.existsSync(file)) return;
    seen.add(file);
    const src = fs.readFileSync(file, 'utf8');
    const specifiers = [
      ...src.matchAll(/^\s*import\b[^;]*?from\s+['"]([^'"]+)['"]/gm),
      ...src.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm),
      ...src.matchAll(/^\s*export\b[^;]*?from\s+['"]([^'"]+)['"]/gm),
    ].map((m) => m[1]);
    for (const spec of specifiers) {
      assert.ok(!/^dotenv/.test(spec), `${path.relative(ROOT, file)} must not load dotenv`);
      if (!spec.startsWith('.')) continue; // node: builtins carry no repo config
      const resolved = path.resolve(path.dirname(file), spec);
      for (const banned of ['config.js', 'util.js', 'logger.js', 'queue-transport.js']) {
        assert.notEqual(path.basename(resolved), banned, `${path.relative(ROOT, file)} statically imports ${banned}`);
      }
      visit(resolved);
    }
  };
  visit(path.join(ROOT, 'src/lib/cast-draft.js'));
  assert.ok(seen.size > 1, 'the walker followed the relative imports');
  assert.ok([...seen].some((f) => f.endsWith(path.join('src', 'lib', 'image-models.js'))), 'it reads the zero-import registry');
});

// ── the writer lock ─────────────────────────────────────────────────────────
test('withDraftLock: one holder at a time — a second is refused at once (409) naming the owner and the path; released after success and after a throw', P, async () => {
  const { draftDir } = await newDraft();
  const lock = path.join(draftDir, '.writer.lock');
  let inner;
  const out = await cd.withDraftLock(draftDir, async () => {
    assert.ok(fs.existsSync(lock), 'held while fn runs');
    const owner = JSON.parse(fs.readFileSync(path.join(lock, 'owner.json'), 'utf8'));
    assert.equal(owner.pid, process.pid);
    assert.equal(owner.command, 'test-holder');
    await refuses(() => cd.withDraftLock(draftDir, async () => { inner = 'ran'; }, { command: 'second' }), (e) => {
      assert.equal(e.statusCode, 409);
      assert.match(e.message, /already working on draft .* test-holder \(pid \d+, since .*\) is still running/);
      assert.ok(e.message.includes(lock), 'the exact path to delete');
      assert.match(e.message, /Nothing was sent or changed/);
      return true;
    });
    return 'done';
  }, { command: 'test-holder' });
  assert.equal(out, 'done');
  assert.equal(inner, undefined, 'the second holder never ran');
  assert.equal(fs.existsSync(lock), false, 'released after success');
  await refuses(() => cd.withDraftLock(draftDir, async () => { throw new Error('boom'); }), /boom/);
  assert.equal(fs.existsSync(lock), false, 'released after a throw');
});

test('withDraftLock: a lock left by a process that is gone is NEVER taken over — refused with "no longer running" and the path to delete', P, async () => {
  const { draftDir } = await newDraft();
  const lock = path.join(draftDir, '.writer.lock');
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: 2 ** 22 + 12345, startedAt: NOW, command: 'cast-images' }));
  let ran = false;
  await refuses(() => cd.withDraftLock(draftDir, async () => { ran = true; }), (e) => {
    assert.equal(e.statusCode, 409);
    assert.match(e.message, /is no longer running/);
    assert.ok(e.message.includes(lock));
    return true;
  });
  assert.equal(ran, false);
  assert.ok(fs.existsSync(lock), 'left for the person to delete');
});

test('listDrafts reports a batch whose process died as ended — folded, as `show` does — not as active forever', P, async () => {
  const studio = path.join(STUDIO, 'list-fold');
  const { draft, draftDir } = await createDraft(studio, { kind: 'scratch', brief: { ...BRIEF }, model: MODEL, now: NOW });
  const { request, draftPatch } = await planBatch(draft, { kind: 'looks', count: 1 }, { caps: caps(), prices: PRICES, now: NOW });
  await writeDraft(draftDir, { ...draft, ...draftPatch });
  await writeRequest(draftDir, request);
  await writeJournal(draftDir, 'b001', { v: 1, batchId: 'b001', pid: 2 ** 22 + 12345, startedAt: NOW, endedAt: null, state: 'running', images: { i001: { status: 'pending', submits: 0 } } });
  const [row] = await cd.listDrafts(studio);
  assert.equal(row.active, 0, 'its process is gone: interrupted, not pending');
});

test('withDraftLock: a lock with no owner recorded yet (a command starting right now) says "try again", never "delete it" first', P, async () => {
  const { draftDir } = await newDraft();
  const lock = path.join(draftDir, '.writer.lock');
  fs.mkdirSync(lock); // created, owner.json not written yet
  await refuses(() => cd.withDraftLock(draftDir, async () => {}), (e) => {
    assert.equal(e.statusCode, 409);
    assert.match(e.message, /may be starting/);
    assert.doesNotMatch(e.message, /delete/, 'deleting it now could let two writers in');
    assert.match(e.hint, /run this again in a moment/);
    return true;
  });
  fs.rmSync(lock, { recursive: true });
});

test('a bare retrieve over two providers NAMES the images it leaves for the other one (skipped), never drops them silently', P, async () => {
  const { draft, draftDir } = await plannedLooks(2);
  await writeJournal(draftDir, 'b001', { v: 1, batchId: 'b001', pid: 1, startedAt: NOW, endedAt: LATER, state: 'failed', images: {
    i001: { status: 'abandoned', requestId: 'req_a', submits: 1, submittedAt: NOW, error: { kind: 'transient', message: 'poll failed' } },
    i002: { status: 'abandoned', requestId: 'req_b', submits: 1, submittedAt: NOW, error: { kind: 'transient', message: 'poll failed' } },
  } });
  const folded = await foldJournals(draft, draftDir, { isAlive: () => false });
  folded.images[1].provenance.provider = 'segmind'; // the draft switched providers between batches
  folded.images[1].provenance.model = 'gpt-image-2.6-sunburst@segmind';
  const planned = await planBatch(folded, { kind: 'retrieve' }, { caps: caps(), prices: PRICES, now: LATER });
  assert.deepEqual(planned.request.items.map((it) => it.imageId), ['i001']);
  assert.deepEqual(planned.skipped, ['i002'], 'named, so it can be checked on its own');
});

test('ledger-only totals agree with the image totals when one image of a batch reported a bill and another only has its estimate', P, async () => {
  const { draft, draftDir } = await plannedLooks(2);
  await writeJournal(draftDir, 'b001', { v: 1, batchId: 'b001', pid: 1, startedAt: NOW, endedAt: LATER, state: 'partial', images: {
    i001: doneImage('i001', { billedUsd: 0.06 }),
    i002: { status: 'abandoned', requestId: 'req_i002', submits: 1, submittedAt: NOW, billedUsd: null, error: { kind: 'transient', message: 'poll failed' } },
  } });
  const d = await foldJournals(draft, draftDir, { isAlive: () => false });
  const byImages = ledgerTotals(d);
  const byLedger = ledgerTotals({ ledger: d.ledger });
  near(byImages.billedUsd, 0.06, 'images: billed');
  near(byImages.estUsd, 0.0527, 'images: the unbilled image\'s estimate');
  near(byLedger.billedUsd, byImages.billedUsd, 'ledger: billed');
  near(byLedger.estUsd, byImages.estUsd, 'ledger: the same estimate, not $0 and not both');
});

// ── a bill first learned by a retrieve reaches the batch that submitted the image ───────────────
test('a bill first learned by a retrieve reaches the ORIGINAL batch\'s ledger row: the ledger summed row by row agrees with the images', P, async () => {
  const sgModel = 'nano-banana-3@segmind';
  const prices = { [sgModel]: { perImageUsd: { square: 0.0392, portrait: 0.0392 } } };
  const { draft, draftDir } = await plannedLooks(1, sgModel, prices);
  await writeJournal(draftDir, 'b001', { v: 1, batchId: 'b001', pid: 1, startedAt: NOW, endedAt: LATER, state: 'failed', images: {
    i001: { status: 'abandoned', requestId: 'req_1', statusUrl: null, responseUrl: null, submits: 1, submittedAt: NOW, error: { kind: 'transient', message: 'poll failed' } },
  } });
  const folded = await foldJournals(draft, draftDir, { isAlive: () => false });
  near(ledgerTotals({ ledger: folded.ledger }).estUsd, 0.0392, 'before: the row holds the estimate');

  const { request, draftPatch } = await planBatch(folded, { kind: 'retrieve' }, { caps: im.imageCapsFor(sgModel), prices, now: LATER });
  await writeJournal(draftDir, request.batchId, { v: 1, batchId: request.batchId, pid: 1, startedAt: LATER, endedAt: LATER, state: 'done', images: {
    i001: { status: 'done', submits: 0, completedAt: LATER, file: 'images/i001.png', sha256: 'b'.repeat(64), width: 1024, height: 1024, billedUsd: 0.04, error: null },
  } });
  const after = await foldJournals(merge(folded, draftPatch), draftDir, { isAlive: () => false });

  const byImages = ledgerTotals(after);
  const byRows = ledgerTotals({ ledger: after.ledger });
  near(byRows.billedUsd, 0.04, 'row by row: the bill');
  near(byRows.estUsd, 0, 'row by row: no estimate left beside it');
  near(byRows.billedUsd, byImages.billedUsd, 'rows and images agree on billed');
  near(byRows.estUsd, byImages.estUsd, 'rows and images agree on estimated');
  assert.equal(byRows.submits, 1, 'still ONE submit — the retrieve added none');
  const rows = after.ledger.filter((r) => !r.llm);
  assert.deepEqual(rows.map((r) => r.batchId), ['b001', request.batchId], 'one row per batch, never a third');
  const original = rows[0];
  assert.equal(original.billedUsd, 0.04);
  assert.equal(original.billedSource, 'provider');
  assert.equal(original.ts, LATER, 'the row keeps the time its batch ended');
  assert.equal(rows[1].billedUsd, null, 'the retrieve row still records no charge of its own');
  assert.deepEqual(await foldJournals(after, draftDir, { isAlive: () => false }), after, 'idempotent');
});

// ── a request is written into the draft's OWN batches folder ────────────────
test('writeRequest refuses a batches folder that links out of the draft (409): nothing is written through the link', P, async () => {
  const { draft, draftDir } = await newDraft();
  const { request } = await planBatch(draft, { kind: 'looks', count: 1 }, { caps: im.imageCapsFor(MODEL), prices: PRICES, now: NOW });
  const outside = path.join(path.dirname(draftDir), `outside-${draft.id}`);
  fs.mkdirSync(outside, { recursive: true });
  try {
    fs.rmSync(path.join(draftDir, 'batches'), { recursive: true, force: true });
    fs.symlinkSync(outside, path.join(draftDir, 'batches'));
    await refuses(() => writeRequest(draftDir, request), (e) => {
      assert.equal(e.statusCode, 409);
      assert.match(e.message, /links elsewhere/);
      return true;
    });
    assert.deepEqual(fs.readdirSync(outside), [], 'not the request, not a temp file');
  } finally { fs.rmSync(outside, { recursive: true, force: true }); }
});

// ── a web profile job's journal (leg A2) ────────────────────────────────────
// The web profile job's own record: claimed once (exclusive), ended once, read only as the draft's own
// small regular file — and profileJobStatus judges a pending job by its WORKER, never only by the
// server that queued it (a child can outlive its server and still write its answer).
test('profile journal: claimed once, ended atomically, read only as the draft\'s own file of a journal\'s size', P, async () => {
  const { draft, draftDir } = await newDraft();
  const entry = { v: 1, jobId: `cast:${draft.id}/p1`, pid: 4242, state: 'running' };
  assert.equal(await cd.readProfileJournal(draftDir, 'p1'), null, 'none yet');
  assert.equal(await cd.claimProfileJournal(draftDir, 'p1', entry), true);
  assert.equal(await cd.claimProfileJournal(draftDir, 'p1', { ...entry, pid: 1 }), false, 'a job is claimed once');
  assert.deepEqual(await cd.readProfileJournal(draftDir, 'p1'), entry);
  await cd.writeProfileJournal(draftDir, 'p1', { ...entry, state: 'done', file: 'profile/draft-1.md' });
  assert.equal((await cd.readProfileJournal(draftDir, 'p1')).state, 'done');
  for (const bad of ['1', 'p', '../p1', 'p1/../x', 'q1']) await refuses(() => cd.readProfileJournal(draftDir, bad), status(400));
  // A journal that links out of the draft is no record of this job; nor is a file of no journal's size.
  const outside = path.join(STUDIO, `outside-journal-${draft.id}.json`);
  fs.writeFileSync(outside, JSON.stringify({ state: 'done', file: 'profile/draft-1.md' }));
  fs.symlinkSync(outside, path.join(draftDir, 'profile', 'p2.journal.json'));
  await refuses(() => cd.readProfileJournal(draftDir, 'p2'), (e) => e.notInDraft === true);
  fs.writeFileSync(path.join(draftDir, 'profile', 'p3.journal.json'), `{"x":"${'y'.repeat(70 * 1024)}"}`);
  await refuses(() => cd.readProfileJournal(draftDir, 'p3'), /not a profile job's journal/);
});

test('profileJobStatus: the worker decides — its journal\'s pid once claimed, the pid recorded at its start before that, the queuing server only before it ever started', P, () => {
  const live = new Set([10, 20]);
  const o = { workerAlive: (pid) => live.has(pid), serverAlive: (pid) => live.has(pid) };
  const st = (profile, journal) => cd.profileJobStatus(profile, journal, o);
  assert.equal(st({ serverPid: 99 }, { state: 'done', pid: 99 }), 'ended');
  assert.equal(st({ serverPid: 99 }, { state: 'failed', pid: 10 }), 'ended', 'an ended journal is ended, whoever is alive');
  assert.equal(st({ serverPid: 99 }, { state: 'running', pid: 10 }), 'running', 'a live worker of a DEAD server is still running');
  assert.equal(st({ serverPid: 10 }, { state: 'running', pid: 99 }), 'lost', 'a dead worker of a live server is lost');
  assert.equal(st({ serverPid: 99, pid: 20 }, null), 'running', 'started, not claimed yet: its recorded pid');
  assert.equal(st({ serverPid: 10 }, null), 'queued');
  assert.equal(st({ serverPid: 99, pid: 98 }, null), 'never-started');
  assert.equal(st({}, null), 'never-started');
  assert.equal(st({ serverPid: 99 }, { unreadable: true }), 'unknown', 'a journal that cannot be read says nothing about its worker');
  assert.equal(st({ serverPid: 99, pid: 20 }, { unreadable: true }), 'running');
});

test('extend preserves the source revision and the remembered Match flag when creating the manifest', P, async () => {
  const target = { slug: 'ann', name: 'Ann', heroRef: 'ann-01.png', existingRefs: ['ann-01.png'], revision: 'e'.repeat(64), remembered: true };
  const { draft } = await newDraft({ kind: 'extend', target, brief: { style: null } });
  assert.deepEqual(draft.target, target);
});

test('orders bind each reference to its stored digest without putting image bytes in the request', P, async () => {
  for (const source of ['generated', 'existing', 'upload']) {
    const { draft } = await draftWithLooks();
    const parent = draft.images[0];
    parent.provenance.sha256 = 'b'.repeat(64);
    parent.provenance.source = source;
    if (source !== 'generated') parent.role = source;
    const views = [{ view: 'back' }, { view: 'profile' }];
    const orders = [{ kind: 'views', heroId: parent.id, views }, { kind: 'edit', imageId: parent.id, preset: 'clean-front' },
      { kind: 'more', imageId: parent.id, count: 2 }, { kind: 'restyle', imageId: parent.id }];
    for (const order of orders) {
      const { request } = await planBatch(draft, order, { caps: caps(), prices: PRICES, now: LATER });
      for (const item of request.items) assert.deepEqual(item.inputSha256, [parent.provenance.sha256], order.kind);
      assert.ok(!JSON.stringify(request).includes('data:image'));
    }
    delete parent.provenance.sha256;
    const legacy = await planBatch(draft, orders[0], { caps: caps(), prices: PRICES, now: LATER });
    assert.equal(legacy.request.items[0].inputSha256, undefined);
  }
});

test('a candidate records the requested style, including explicit Match for a clean front', P, async () => {
  const { draft } = await draftWithLooks();
  for (const [order, style] of [
    [{ kind: 'looks', count: 1 }, draft.brief.style],
    [{ kind: 'edit', imageId: 'i001', preset: 'clean-front' }, null],
    [{ kind: 'restyle', imageId: 'i001' }, draft.brief.style],
  ]) {
    const { draftPatch } = await planBatch(draft, order, { caps: caps(), prices: PRICES, now: NOW });
    assert.equal(draftPatch.images.at(-1).provenance.style, style, order.kind);
  }
});
