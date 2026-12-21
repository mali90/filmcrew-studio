// Character-bound drafts use the same quote, journal and append transaction as ordinary drafts.
// Only the test server's mock providers are reachable here.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { solidPng } from '../../../../test/helpers/png.js';
import { bootCastStudio, token, tree } from '../helpers/cast-studio.js';

const image = (n) => solidPng(512, 512, [20, 60, n]);
const profile = '# Ann\n\nKeeps bees on a rooftop.\n\n## Voice\n\nQuiet and calm.\n';
const base = '/api/cast/drafts';
const views = (heroId, ...names) => ({ kind: 'views', heroId, views: names.map((view) => ({ view })) });
const bodyOf = (draft, overrides) => ({ expect: { name: draft.brief.name, style: draft.brief.style, ...draft.selection, profile: null, ...overrides } });
const ok = (response, status = 200) => {
  assert.equal(response.statusCode, status, response.body.slice(0, 500));
  return response.json();
};
async function studio(t, numbers = [1, 3]) {
  const server = await bootCastStudio({ name: 'cast-extend' });
  t.after(() => server.close());
  const { dirs } = server;
  fs.writeFileSync(path.join(dirs.profiles, 'ann.md'), profile);
  fs.writeFileSync(path.join(dirs.profiles, 'ann-marie.md'), '# Ann Marie\n');
  fs.writeFileSync(path.join(dirs.refs, 'ann-marie-01.png'), image(97));
  for (const n of numbers) fs.writeFileSync(path.join(dirs.refs, 'ann-0' + n + '.png'), image(n));
  if (numbers.includes(1)) fs.writeFileSync(path.join(dirs.refs, 'ann-01.txt'), 'Ann, from a camera test. view: front\n');
  fs.mkdirSync(path.dirname(dirs.voicesFile), { recursive: true });
  fs.writeFileSync(dirs.voicesFile, '{\n  "ann": {"name":"Ann","voice_id":"fixture"}\n}\n');
  return server;
}
const extend = async (s, over = {}) => ok(await s.api.post(base, { kind: 'extend', target: 'ann', ...over }), 201).draft;
const receipts = (s) => Object.fromEntries([s.dirs.voicesFile, ...[s.dirs.profiles, s.dirs.refs].flatMap((dir) =>
  fs.readdirSync(dir).map((file) => path.join(dir, file)))].map((file) => [file, fs.readFileSync(file)]));
const verifyUnchanged = (before) => {
  for (const [file, bytes] of Object.entries(before)) assert.deepEqual(fs.readFileSync(file), bytes, path.basename(file));
};

test('extend: Ann cannot draw from Ann Marie, a path, or an unknown character', async (t) => {
  const s = await studio(t);
  const list = tree(s.dirs.studio);
  for (const body of [{ target: 'missing' }, { target: '../ann' }, { target: 'ann', heroRef: 'ann-marie-01.png' }, { target: 'ann', heroRef: '../ann-01.png' }]) {
    const response = await s.api.post(base, { kind: 'extend', ...body });
    assert.ok(body.target === 'missing' ? response.statusCode === 404 : [400, 409].includes(response.statusCode), response.body);
  }
  assert.deepEqual(tree(s.dirs.studio), list);
  assert.equal(s.mockRequests(), 0);
});

test('extend: verified owned photos, a new drawing source, remembered style, two paid views, append and replay', async (t) => {
  const s = await studio(t);
  const before = receipts(s);
  const draft = await extend(s);
  const { api } = s;
  const url = base + '/' + draft.id;
  assert.equal(draft.kind, 'extend');
  assert.equal(draft.target.slug, 'ann');
  assert.deepEqual(draft.target.existingRefs, ['ann-01.png', 'ann-03.png']);
  assert.equal(draft.target.heroRef, 'ann-01.png');
  assert.equal(draft.brief.style, null);
  assert.equal(draft.selection.hero, 'i001');
  assert.deepEqual(draft.images.map((i) => [i.role, i.provenance.origin]), [['existing', 'ann-01.png'], ['existing', 'ann-03.png']]);
  assert.equal(draft.images[0].view, 'front');
  assert.ok(draft.images.every((i) => i.url && i.status === 'done' && !i.provenance.submits));
  for (const i of draft.images) {
    const res = await api.get(i.url);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.rawPayload, before[path.join(s.dirs.refs, i.provenance.origin)]);
  }
  assert.equal((await api.post(url + '/profile', { clientToken: token() })).statusCode, 409);
  ok(await api.patch(url, { style: 'claymation', expect: { style: null } }));
  const changed = ok(await api.put(url + '/selection', { hero: 'i002', views: [], expect: { hero: 'i001', views: [] } })).draft;
  assert.equal(changed.target.heroRef, 'ann-03.png');
  assert.equal(s.mockRequests(), 0);
  const body = views('i002', 'profile', 'full-body');
  const estimate = ok(await api.post(url + '/estimate', body));
  const order = { ...body, clientToken: token(), quote: estimate.quote, expectUpdatedAt: estimate.updatedAt };
  const { batch } = ok(await api.post(url + '/batches', order), 202);
  await s.waitBatch(draft.id, batch.id, ['done']);
  await s.waitIdle(draft.id);
  const meta = () => JSON.parse(fs.readFileSync(path.join(s.dirs.studio, 'characters/ann.json')));
  assert.equal(meta().hero, 'ann-03.png');
  assert.equal(meta().style, 'claymation');
  assert.ok(meta().draftIds.includes(draft.id));
  assert.equal(s.imagePosts(), 2);
  for (const job of s.fal.imageJobs) {
    assert.equal(job.args.image_urls.length, 1);
    assert.deepEqual(Buffer.from(job.args.image_urls[0].split(',')[1], 'base64'), image(3));
  }
  const ready = await s.view(draft.id);
  assert.deepEqual(ready.selection.views, ['i003', 'i004']);
  assert.equal((await api.post(url + '/commit', bodyOf(ready, { views: ['i003'] }))).statusCode, 409);
  assert.ok([400, 409].includes((await api.post(url + '/commit', bodyOf(ready, { profile: 'a'.repeat(64) }))).statusCode));
  assert.equal(fs.existsSync(path.join(s.dirs.refs, 'ann-04.png')), false);
  const result = ok(await api.post(url + '/commit', bodyOf(ready)), 201);
  assert.equal(result.mode, 'append');
  assert.equal(result.profile, null);
  assert.deepEqual(result.files.map((f) => f.file), ['ann-04.png', 'ann-05.png']);
  assert.match(fs.readFileSync(path.join(s.dirs.refs, 'ann-04.txt'), 'utf8'), /view:\s*profile\b/);
  assert.equal(fs.existsSync(path.join(s.dirs.refs, 'ann-02.png')), false);
  assert.deepEqual(ok(await api.post(url + '/commit', bodyOf(ready))), result);
  assert.equal(ok(await api.post(url + '/batches', order)).duplicate, true);
  verifyUnchanged(before);
  assert.equal(s.imagePosts(), 2);
  assert.equal(s.llmCalls(), 0);
  assert.equal(meta().draftIds.filter((id) => id === draft.id).length, 1);
  const next = await extend(s);
  assert.equal(next.target.heroRef, 'ann-03.png');
  assert.equal(next.brief.style, 'claymation');
  assert.equal(next.target.remembered, true);
  assert.equal(next.model, ready.model);
  assert.deepEqual(next.images.slice(2).map((i) => i.view), ['profile', 'full-body']);
});

test('extend: the first look for a character without references starts from the profile excerpt and becomes -01', async (t) => {
  const s = await studio(t, []);
  const initial = receipts(s);
  const draft = await extend(s);
  assert.deepEqual(draft.images, []);
  assert.deepEqual(draft.target.existingRefs, []);
  assert.equal(draft.brief.description, 'Keeps bees on a rooftop.');
  assert.ok(draft.brief.style);
  const url = base + '/' + draft.id;
  const { batch } = ok(await s.order(draft.id, { kind: 'looks', count: 1, clientToken: token() }), 202);
  await s.waitBatch(draft.id, batch.id, ['done']);
  await s.waitIdle(draft.id);
  const selected = ok(await s.api.put(url + '/selection', { hero: 'i001', views: [] })).draft;
  const result = ok(await s.api.post(url + '/commit', bodyOf(selected)), 201);
  assert.deepEqual(result.files.map((f) => [f.file, f.view]), [['ann-01.png', 'front']]);
  verifyUnchanged(initial);
  assert.equal(s.imagePosts(), 1);
  assert.equal(s.llmCalls(), 0);
});

test('extend: five existing + three new is refused before any purchase or selection write', async (t) => {
  const s = await studio(t, [1, 2, 3, 4, 5]);
  const { id } = await extend(s);
  const url = base + '/' + id;
  const req = views('i001', 'profile', 'full-body', 'three-quarter');
  const quote = await s.api.post(url + '/estimate', req);
  assert.equal(quote.statusCode, 400);
  assert.match(quote.body, /7/);
  assert.equal((await s.order(id, { ...req, clientToken: token() })).statusCode, 400);
  const ids = await s.seedImages(id, [{ role: 'view', view: 'profile' }, { role: 'view', view: 'full-body' }, { role: 'view', view: 'three-quarter' }]);
  const bytes = s.draftBytes(id);
  const select = await s.api.put(url + '/selection', { hero: 'i001', views: ids });
  assert.equal(select.statusCode, 400);
  assert.deepEqual(s.draftBytes(id), bytes);
  assert.equal(s.mockRequests(), 0);
});

for (const problem of ['changed source', 'changed draft copy', 'lost ownership', 'occupied next name', 'orphaned sidecar', 'extra file', 'lost profile', 'different selection']) {
  test('extend: no payment after ' + problem + ' between quote and purchase', async (t) => {
    const s = await studio(t);
    const draft = await extend(s, { heroRef: 'ann-03.png' });
    const { id } = draft;
    const url = base + '/' + id;
    const data = views('i002', 'profile');
    const estimate = ok(await s.api.post(url + '/estimate', data));
    if (problem === 'changed source') fs.writeFileSync(path.join(s.dirs.refs, 'ann-03.png'), image(23));
    if (problem === 'changed draft copy') fs.writeFileSync(path.join(s.draftDir(id), 'images/i002.png'), image(23));
    if (problem === 'lost ownership') fs.writeFileSync(path.join(s.dirs.profiles, 'ann-03.md'), '# Another person\n');
    if (problem === 'occupied next name') fs.writeFileSync(path.join(s.dirs.profiles, 'ann-04.md'), '# Another person\n');
    if (problem === 'orphaned sidecar') fs.writeFileSync(path.join(s.dirs.refs, 'ann-04.txt'), 'Do not replace');
    if (problem === 'extra file') fs.writeFileSync(path.join(s.dirs.refs, 'ann-04.png'), image(24));
    if (problem === 'lost profile') fs.rmSync(path.join(s.dirs.profiles, 'ann.md'));
    if (problem === 'different selection') ok(await s.api.put(url + '/selection', { hero: 'i001', views: [] }));
    const before = s.draftBytes(id);
    const res = await s.api.post(url + '/batches', { ...data, quote: estimate.quote, clientToken: token() });
    assert.equal(res.statusCode, 409, res.body);
    assert.equal((await s.api.post(url + '/estimate', data)).statusCode, 409);
    assert.deepEqual(s.draftBytes(id), before);
    assert.equal(s.mockRequests(), 0);
    assert.equal(s.queueIds().length, 0);
  });
}

test('extend: changed source blocks save, identical restored bytes allow the append after a profile edit', async (t) => {
  const s = await studio(t);
  const { id } = await extend(s);
  const url = base + '/' + id;
  const [view] = await s.seedImages(id, [{ role: 'view', view: 'profile' }]);
  const draft = ok(await s.api.put(url + '/selection', { hero: 'i001', views: [view] })).draft;
  fs.writeFileSync(path.join(s.dirs.refs, 'ann-01.png'), image(8));
  const stale = await s.api.post(url + '/commit', bodyOf(draft));
  assert.equal(stale.statusCode, 409, stale.body);
  assert.equal(fs.existsSync(path.join(s.dirs.refs, 'ann-04.png')), false);
  fs.writeFileSync(path.join(s.dirs.refs, 'ann-01.png'), image(1));
  const newer = '# Annie\n\nNew profile text.\n';
  fs.writeFileSync(path.join(s.dirs.profiles, 'ann.md'), newer);
  ok(await s.api.post(url + '/commit', bodyOf(draft)), 201);
  assert.equal(fs.readFileSync(path.join(s.dirs.profiles, 'ann.md'), 'utf8'), newer);
  assert.equal(s.mockRequests(), 0);
});

test('extend: simultaneous visits share the first session without remembering a style', async (t) => {
  const s = await studio(t);
  const [first, second] = await Promise.all([extend(s), extend(s)]);
  assert.equal(first.id, second.id);
  assert.equal(first.target.remembered, false);
  assert.equal(second.target.remembered, false);
  const meta = JSON.parse(fs.readFileSync(path.join(s.dirs.studio, 'characters/ann.json')));
  assert.deepEqual(meta.draftIds, [first.id]);
  // A source addition retires that never-used session. The next one must still ask about style.
  fs.writeFileSync(path.join(s.dirs.refs, 'ann-04.png'), image(4));
  const replacement = await extend(s);
  assert.notEqual(replacement.id, first.id);
  assert.equal(replacement.target.remembered, false);
  assert.equal(s.mockRequests(), 0);
});

test('extend: a retained session cannot charge or append after the same character is recreated', async (t) => {
  const s = await studio(t);
  const { id } = await extend(s);
  const url = base + '/' + id;
  const [view] = await s.seedImages(id, [{ role: 'view', view: 'profile' }]);
  const draft = ok(await s.api.put(url + '/selection', { hero: 'i001', views: [view] })).draft;
  const order = views('i001', 'back');
  const { quote } = ok(await s.api.post(url + '/estimate', order));
  const profilePath = path.join(s.dirs.profiles, 'ann.md');
  const metaPath = path.join(s.dirs.studio, 'characters/ann.json');
  fs.rmSync(profilePath);
  fs.rmSync(metaPath);
  fs.writeFileSync(profilePath, profile);
  const replacement = await extend(s);
  assert.notEqual(replacement.id, id);
  const original = s.draftBytes(id);
  const stale = await s.api.post(url + '/commit', bodyOf(draft));
  assert.equal(stale.statusCode, 409, stale.body);
  assert.equal(fs.existsSync(path.join(s.dirs.refs, 'ann-04.png')), false);
  const purchase = await s.api.post(url + '/batches', { ...order, quote, clientToken: token() });
  assert.equal(purchase.statusCode, 409, purchase.body);
  assert.deepEqual(s.draftBytes(id), original);
  assert.deepEqual(JSON.parse(fs.readFileSync(metaPath)).draftIds, [replacement.id]);
  assert.equal(s.mockRequests(), 0);
});

for (const action of ['estimate', 'batches', 'commit', 'promotion']) {
  test('extend: preserves render order before ' + action + ' on a manually named face', async (t) => {
    const s = await studio(t, []);
    fs.writeFileSync(path.join(s.dirs.refs, 'ann-front.jpg'), image(1));
    fs.writeFileSync(path.join(s.dirs.refs, 'ann-smiling.jpg'), image(2));
    const before = receipts(s);
    const { id } = await extend(s);
    const url = base + '/' + id;
    const data = views('i001', 'profile');
    let response;
    if (action === 'estimate') response = await s.api.post(url + '/estimate', data);
    else if (action === 'batches') response = await s.api.post(url + '/batches', { ...data, clientToken: token(), quote: '0'.repeat(64) });
    else {
      const [imageId] = await s.seedImages(id, [{ role: 'view', view: 'profile' }]);
      if (action === 'commit') {
        const { draft } = ok(await s.api.put(url + '/selection', { hero: 'i001', views: [imageId] }));
        response = await s.api.post(url + '/commit', bodyOf(draft));
      } else {
        const character = '/api/cast/profiles/ann';
        const { version } = ok(await s.api.get(character + '/history'));
        response = await s.api.post(character + '/references', { draftId: id, imageId, version });
      }
    }
    assert.equal(response.statusCode, 409, response.body);
    assert.match(response.body, /render order/);
    assert.match(response.body, /ann-01/);
    if (action === 'commit' || action === 'promotion') assert.match(response.json().hint ?? '', /first reference supplies the face/i);
    assert.equal((await extend(s)).id, id);
    assert.equal(s.mockRequests(), 0);
    assert.deepEqual(receipts(s), before);
  });
}

test('extend: a free history promotion retires a quote in another tab without paying for either action', async (t) => {
  const s = await studio(t);
  const { id } = await extend(s);
  const [imageId] = await s.seedImages(id, [{ role: 'view', view: 'profile' }]);
  const url = base + '/' + id;
  const order = views('i001', 'back');
  const { quote } = ok(await s.api.post(url + '/estimate', order));
  const character = '/api/cast/profiles/ann';
  const { version } = ok(await s.api.get(character + '/history'));
  const promoted = await s.api.post(character + '/references', { draftId: id, imageId, version });
  assert.equal(ok(promoted, 201).mode, 'append');
  assert.equal(fs.existsSync(path.join(s.dirs.refs, 'ann-04.png')), true);
  const purchase = await s.api.post(url + '/batches', { ...order, quote, clientToken: token() });
  assert.equal(purchase.statusCode, 409, purchase.body);
  assert.equal(s.imagePosts(), 0);
  assert.equal(s.queueIds().length, 0);
});

test('extend: the child refuses a swapped cache file after queue acceptance with no CDN upload or payment', async (t) => {
  const s = await studio(t);
  const { id } = await extend(s);
  const dir = s.draftDir(id);
  const req = views('i001', 'profile');
  s.overlay.FAL_UPLOAD_MODE = 'storage';
  let original;
  s.setSpawnHook(() => {
    original = fs.readFileSync(path.join(dir, 'batches/b001.request.json'));
    fs.writeFileSync(path.join(dir, 'images/i001.png'), image(70));
  });
  const { batch } = ok(await s.order(id, { ...req, clientToken: token() }), 202);
  const final = await s.waitBatch(id, batch.id);
  await s.waitIdle(id);
  const draft = await s.view(id);
  assert.equal(final.state, 'failed');
  assert.equal(draft.totals.submits, 0);
  assert.equal(s.mockRequests(), 0);
  const result = draft.images.find((i) => i.batchId === batch.id);
  assert.equal(result.provenance.submits, 0);
  assert.equal(result.error.kind, 'validation');
  assert.match(result.error.message, /changed/i);
  assert.deepEqual(JSON.parse(original).items[0].inputSha256, [s.draftJson(id).images[0].provenance.sha256]);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'batches/b001.request.json')), original);
  assert.deepEqual(fs.readFileSync(path.join(s.dirs.refs, 'ann-01.png')), image(1));
});
