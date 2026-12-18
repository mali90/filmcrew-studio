import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mkTmp } from '../../../../test/helpers/tmp.js';
import { solidPng } from '../../../../test/helpers/png.js';
import { createDraft, readDraft, writeDraft } from '../../../../src/lib/cast-draft.js';
import { planCommit, applyCommit, withCastSaveLock, writeCharacterMeta } from '../../../../src/lib/cast-commit.js';
import { addLocalImage, assertBinding, cacheReferences, readBinding, rememberBinding } from '../../lib/cast-binding.js';

const bytes = (n) => solidPng(16, 16, [7, 12, n]);
function fixture(t, count = 2) {
  const { dir, cleanup } = mkTmp('cast-binding');
  t.after(cleanup);
  const dirs = { studioDir: path.join(dir, 'studio'), profilesDir: path.join(dir, 'profiles'), refsDir: path.join(dir, 'refs') };
  for (const folder of Object.values(dirs)) fs.mkdirSync(folder);
  const profile = path.join(dirs.profilesDir, 'bee.md');
  const ref = (n) => path.join(dirs.refsDir, 'bee-0' + n + '.png');
  fs.writeFileSync(profile, '# Bee\n\nI mend bridges.\n\n## Role\n\nA builder.');
  for (let i = 1; i <= count; i++) fs.writeFileSync(ref(i), bytes(i));
  return { dirs, profile, ref };
}

async function open(dirs) {
  const binding = await readBinding(dirs, 'bee');
  const { draft, draftDir } = await createDraft(dirs.studioDir, { kind: 'extend', target: binding.target, brief: binding.brief });
  const next = await cacheReferences(draftDir, draft, binding);
  await writeCharacterMeta(path.join(dirs.studioDir, 'characters'), { slug: 'bee', name: binding.target.name, draftIds: [draft.id] });
  return { draftDir, draft: await writeDraft(draftDir, next), binding };
}

test('registration alone never counts as choosing Match', async (t) => {
  const { dirs } = fixture(t);
  await open(dirs);
  assert.equal((await readBinding(dirs, 'bee')).target.remembered, false);
  await writeCharacterMeta(path.join(dirs.studioDir, 'characters'), { slug: 'bee', style: 'claymation' });
  assert.equal((await readBinding(dirs, 'bee')).target.remembered, true);
});

test('detached sessions cannot become payable again when a profile and identical sources return', async (t) => {
  const { dirs } = fixture(t);
  const { draftDir, draft } = await open(dirs);
  const check = () => assertBinding(dirs, draftDir, draft, { kind: 'views', heroId: 'i001', views: [{ view: 'back' }] });
  await check();
  fs.rmSync(path.join(dirs.studioDir, 'characters/bee.json'));
  await assert.rejects(check(), { statusCode: 409 });
  await open(dirs);
  await assert.rejects(check(), { statusCode: 409 });
});

test('remembering a Match selection never changes the source revision or strands an editor after a rename', async (t) => {
  const { dirs, profile } = fixture(t);
  const { binding, draftDir, draft } = await open(dirs);
  assert.ok(!binding.target.remembered);
  const update = { ...draft, selection: { ...draft.selection, hero: 'i002' }, target: { ...draft.target, heroRef: 'bee-02.png' } };
  await withCastSaveLock(path.join(dirs.studioDir, 'characters'), () => rememberBinding(dirs, update));
  const remembered = await readBinding(dirs, 'bee');
  assert.equal(remembered.revision, binding.revision);
  assert.equal(remembered.target.remembered, true);
  assert.equal(remembered.target.heroRef, 'bee-02.png');
  assert.equal(remembered.brief.style, null);
  fs.writeFileSync(profile, '# Bell\n\nA new description');
  assert.notEqual((await readBinding(dirs, 'bee')).revision, binding.revision);
  await assertBinding(dirs, draftDir, update, { kind: 'views', heroId: 'i002', views: [{ view: 'profile' }] });
});

test('resume accepts only the recorded partial copies and refuses changes made to other references', async (t) => {
  const { dirs, ref } = fixture(t);
  const { draftDir, draft } = await open(dirs);
  const one = await addLocalImage(draftDir, draft, { bytes: bytes(3), ext: '.png', role: 'view', parentId: 'i001', view: 'back' });
  const two = await addLocalImage(draftDir, one.draft, { bytes: bytes(4), ext: '.png', role: 'view', parentId: 'i001', view: 'profile' });
  const selected = { ...two.draft, selection: { ...draft.selection, views: [one.image.id, two.image.id] } };
  const args = { ...dirs, draftDir, draft: await writeDraft(draftDir, selected) };
  const plan = await planCommit(args);
  const record = { slug: plan.slug, name: plan.name, mode: plan.mode, files: plan.files, startedAt: new Date().toISOString() };
  await writeDraft(draftDir, { ...selected, commit: record, status: 'committing' });
  fs.copyFileSync(path.join(draftDir, one.image.file), ref(3));
  const resume = () => applyCommit(plan, { guard: (d) => assertBinding(dirs, draftDir, d) });
  fs.writeFileSync(ref(1), bytes(8));
  await assert.rejects(resume(), { statusCode: 409 });
  assert.ok(!fs.existsSync(ref(4)));
  fs.writeFileSync(ref(1), bytes(1));
  fs.writeFileSync(ref(5), bytes(5));
  await assert.rejects(resume(), { statusCode: 409 });
  fs.rmSync(ref(5));
  await resume();
  await resume();
  assert.deepEqual(fs.readFileSync(ref(4)), bytes(4));
  assert.equal((await readDraft(draftDir)).status, 'committed');
});

test('reference symlinks, foreign files and a swapped cache folder are never copied', async (t) => {
  const { dirs, ref } = fixture(t);
  const binding = await readBinding(dirs, 'bee');
  fs.writeFileSync(ref(1), bytes(12));
  const { draftDir, draft } = await createDraft(dirs.studioDir, { kind: 'extend', target: binding.target, brief: binding.brief });
  await assert.rejects(cacheReferences(draftDir, draft, binding), { statusCode: 409 });
  fs.rmSync(ref(1));
  fs.symlinkSync(ref(2), ref(1));
  await assert.rejects(readBinding(dirs, 'bee'), { statusCode: 409 });
  fs.rmdirSync(path.join(draftDir, 'images'));
  fs.symlinkSync(dirs.refsDir, path.join(draftDir, 'images'), 'dir');
  await assert.rejects(addLocalImage(draftDir, draft, { bytes: bytes(42), ext: '.png' }), { statusCode: 409 });
  assert.ok(!fs.existsSync(path.join(dirs.refsDir, 'i001.png')));
});

test('adding a local image neither overwrites bytes nor writes the manifest, and respects the image cap', async (t) => {
  const { dirs } = fixture(t, 0);
  const { draftDir, draft } = await open(dirs);
  const file = path.join(draftDir, 'images/i001.png');
  const source = { bytes: bytes(1), ext: '.png', width: 16, height: 16 };
  const { image, draft: updated } = await addLocalImage(draftDir, draft, source);
  assert.equal(image.id, 'i001');
  assert.equal(image.provenance.source, 'upload');
  assert.equal(image.provenance.width, 16);
  assert.equal(image.provenance.submits, 0);
  assert.equal(updated.seq.image, 1);
  assert.equal((await readDraft(draftDir)).images.length, 0, 'only the service writes the manifest');
  // The server exited after writing bytes but before saving the manifest. The
  // upload can be retried, without adopting the orphan or rewriting its bytes.
  const retry = await addLocalImage(draftDir, draft, { ...source, bytes: bytes(2) });
  assert.equal(retry.image.id, 'i002');
  assert.equal(retry.draft.seq.image, 2);
  assert.deepEqual(retry.draft.images, [retry.image]);
  assert.deepEqual(fs.readFileSync(path.join(draftDir, retry.image.file)), bytes(2));
  assert.deepEqual(fs.readFileSync(file), bytes(1));
  await assert.rejects(addLocalImage(draftDir, { ...updated, images: Array(64).fill(image) }, source), { statusCode: 409 });
  assert.ok(!fs.existsSync(path.join(draftDir, 'images/i003.png')));
});

test('caching references skips orphan ids across file formats without following links', async (t) => {
  const { dirs, ref } = fixture(t);
  const binding = await readBinding(dirs, 'bee', 'bee-02.png');
  const { draftDir, draft } = await createDraft(dirs.studioDir, { kind: 'extend', target: binding.target, brief: binding.brief });
  const file = (name) => path.join(draftDir, 'images', name);
  fs.writeFileSync(file('i001.png'), bytes(10));
  fs.writeFileSync(file('i002.jpg'), bytes(11));
  fs.symlinkSync(ref(1), file('i003.png'));
  const cached = await cacheReferences(draftDir, draft, binding);
  assert.equal(cached.selection.hero, 'i005');
  assert.deepEqual(cached.images.map((i) => i.id), ['i004', 'i005']);
  assert.equal(cached.seq.image, 5);
  assert.deepEqual(fs.readFileSync(file('i001.png')), bytes(10));
  assert.deepEqual(fs.readFileSync(file('i002.jpg')), bytes(11));
  assert.equal(fs.readlinkSync(file('i003.png')), ref(1));
  assert.deepEqual(fs.readFileSync(ref(1)), bytes(1));
  assert.deepEqual(fs.readFileSync(file('i004.png')), bytes(1));
  assert.deepEqual(fs.readFileSync(file('i005.png')), bytes(2));
});

test('an occupied final upload id never wraps the sequence or writes outside the draft', async (t) => {
  const { dirs } = fixture(t, 0);
  const { draftDir, draft } = await open(dirs);
  const source = { bytes: bytes(1), ext: '.png' };
  const last = { ...draft, seq: { ...draft.seq, image: 998 } };
  fs.writeFileSync(path.join(draftDir, 'images/i999.png'), bytes(2));
  await assert.rejects(addLocalImage(draftDir, last, source), { statusCode: 409 });
  const link = path.join(dirs.studioDir, 'drafts/alias');
  fs.symlinkSync(draftDir, link, 'dir');
  await assert.rejects(addLocalImage(link, draft, source), { statusCode: 409 });
  assert.deepEqual(fs.readdirSync(path.join(draftDir, 'images')), ['i999.png']);
});

test('newly promoted history references retire earlier quotes, even while there is still room', async (t) => {
  const { dirs, ref } = fixture(t);
  const { draftDir, draft: original, binding } = await open(dirs);
  const spare = await addLocalImage(draftDir, original, { bytes: bytes(9), ext: '.png' });
  const draft = await writeDraft(draftDir, spare.draft);
  const order = { kind: 'views', heroId: 'i001', views: [{ view: 'profile' }] };
  await assertBinding(dirs, draftDir, draft, order);
  const promotion = await createDraft(dirs.studioDir, { kind: 'extend', target: binding.target, brief: binding.brief });
  const photo = await addLocalImage(promotion.draftDir, promotion.draft, {
    bytes: fs.readFileSync(path.join(draftDir, spare.image.file)), ext: '.png',
  });
  const promoted = {
    ...photo.draft,
    target: { ...photo.draft.target, promote: { draftId: draft.id, imageId: spare.image.id } },
    selection: { ...photo.draft.selection, hero: photo.image.id },
  };
  const plan = await planCommit({ ...dirs, draftDir: promotion.draftDir, draft: await writeDraft(promotion.draftDir, promoted) });
  await applyCommit(plan, { guard: (d) => assertBinding(dirs, promotion.draftDir, d) });
  assert.deepEqual(fs.readFileSync(ref(3)), bytes(9));
  assert.notEqual((await readBinding(dirs, 'bee')).revision, binding.revision);
  await assert.rejects(assertBinding(dirs, draftDir, draft, order), { statusCode: 409 });
});

test('an order must fit every intended reference filename, including the second face or view', async (t) => {
  const { dirs } = fixture(t);
  const { draftDir, draft } = await open(dirs);
  const order = { kind: 'views', heroId: 'i001', views: [{ view: 'profile' }] };
  fs.writeFileSync(path.join(dirs.profilesDir, 'bee-04.md'), '# Another bee\n');
  await assertBinding(dirs, draftDir, draft, order); // bee-03 is free
  await assert.rejects(assertBinding(dirs, draftDir, draft, { ...order, views: [...order.views, { view: 'back' }] }), { statusCode: 409 });
  fs.writeFileSync(path.join(dirs.profilesDir, 'bee-03.md'), '# Third bee\n');
  await assert.rejects(assertBinding(dirs, draftDir, draft, order), { statusCode: 409 });
});

test('order eligibility counts any pending views, but a redraw uses the same place', async (t) => {
  const { dirs } = fixture(t);
  const { draftDir, draft } = await open(dirs);
  fs.writeFileSync(path.join(dirs.profilesDir, 'bee-04.md'), '# Another bee\n');
  const order = { kind: 'views', heroId: 'i001', views: [{ view: 'profile' }] };
  const pending = {
    ...draft,
    images: [...draft.images, { id: 'i003', parentId: 'i001', role: 'view', view: 'profile', status: 'pending' }],
    batches: [{ state: 'running', imageIds: ['i003'] }],
  };
  await assertBinding(dirs, draftDir, pending, order);
  await assert.rejects(assertBinding(dirs, draftDir, pending, { ...order, views: [{ view: 'back' }] }), { statusCode: 409 });
});

test('without references, do not sell an unusable first look under an occupied -01 slug', async (t) => {
  const { dirs } = fixture(t, 0);
  const { draftDir, draft } = await open(dirs);
  fs.writeFileSync(path.join(dirs.profilesDir, 'bee-01.md'), '# Another bee\n');
  const order = { kind: 'looks', count: 4 };
  await assert.rejects(assertBinding(dirs, draftDir, draft, order), { statusCode: 409 });
});

test('a selected source with inconsistent identity or a missing selected file is refused', async (t) => {
  const { dirs } = fixture(t);
  const { draftDir, draft } = await open(dirs);
  const body = { kind: 'views', heroId: 'i001', views: [{ view: 'profile' }] };
  const missing = { id: 'i003', role: 'view', view: 'profile', status: 'done', file: 'images/i003.png' };
  await assert.rejects(assertBinding(dirs, draftDir, { ...draft, target: { ...draft.target, heroRef: 'bee-02.png' } }, body), { statusCode: 409 });
  await assert.rejects(assertBinding(dirs, draftDir, {
    ...draft, images: [...draft.images, missing], selection: { ...draft.selection, views: ['i003'] },
  }, body), { statusCode: 409 });
});

test('selected or explicitly requested bytes are verified for ordinary drafts too', async (t) => {
  const { dirs } = fixture(t);
  const { draftDir, draft } = await createDraft(dirs.studioDir, { kind: 'upload', brief: { name: 'Bess' } });
  const hero = await addLocalImage(draftDir, draft, { bytes: bytes(1), ext: '.png' });
  const spare = await addLocalImage(draftDir, hero.draft, { bytes: bytes(2), ext: '.png' });
  const selected = { ...spare.draft, selection: { ...draft.selection, hero: hero.image.id } };
  const check = (body) => assertBinding(dirs, draftDir, selected, body);
  await check();
  fs.writeFileSync(path.join(draftDir, spare.image.file), bytes(3));
  await check(); // the changed image isn't included in a save
  await assert.rejects(check({ kind: 'edit', imageId: spare.image.id, preset: 'clean-front' }), { statusCode: 409 });
  await assert.rejects(check({ kind: 'views', heroId: spare.image.id, views: [{ view: 'back' }] }), { statusCode: 409 });
  fs.writeFileSync(path.join(draftDir, hero.image.file), bytes(4));
  await assert.rejects(check(), { statusCode: 409 });
  await check({ kind: 'retrieve' }); // a free receipt still works
});

test('unowned sidecars prevent paying for the affected slots and never change a reference number', async (t) => {
  const { dirs } = fixture(t);
  const { draftDir, draft } = await open(dirs);
  const order = { kind: 'views', heroId: 'i001', views: [{ view: 'back' }] };
  const leftover = path.join(dirs.refsDir, 'bee-04.txt');
  fs.writeFileSync(leftover, 'Earlier notes');
  await assertBinding(dirs, draftDir, draft, order); // only -03 is needed
  await assert.rejects(assertBinding(dirs, draftDir, draft, { ...order, views: [...order.views, { view: 'profile' }] }), { statusCode: 409 });
  assert.equal(fs.readFileSync(leftover, 'utf8'), 'Earlier notes');
  fs.symlinkSync('missing.txt', path.join(dirs.refsDir, 'bee-03.txt'));
  await assert.rejects(assertBinding(dirs, draftDir, draft, order), { statusCode: 409 });
});

test('old uploads with a file and no status are guarded whenever a digest is available', async (t) => {
  const { dirs } = fixture(t);
  const { draftDir, draft } = await createDraft(dirs.studioDir, { kind: 'upload', brief: { name: 'Bee' } });
  const { draft: withPhoto, image } = await addLocalImage(draftDir, draft, { bytes: bytes(1), ext: '.png' });
  delete image.status;
  const check = () => assertBinding(dirs, draftDir, withPhoto, { kind: 'edit', imageId: image.id, preset: 'clean-front' });
  await check();
  fs.writeFileSync(path.join(draftDir, image.file), bytes(4));
  await assert.rejects(check(), { statusCode: 409 });
});
