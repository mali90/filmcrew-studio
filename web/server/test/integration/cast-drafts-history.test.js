// The history is a view of the original drafts. Only a fresh, explicit deletion
// may remove it. Promoting a picture is an ordinary, resumable local append.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bootCastStudio, token, tree } from '../helpers/cast-studio.js';

const base = '/api/cast/profiles/bea';
const draftUrl = '/api/cast/drafts';
const ok = (r, status = 200) => {
  assert.equal(r.statusCode, status, r.body.slice(0, 400));
  return r.json();
};
const history = async (s) => ok(await s.api.get(base + '/history'));
const promote = (s, source, version) => s.api.post(base + '/references', { ...source, version });
const remove = (s, { version, draftImages }) => s.api.del(base + '?deleteRefs=1&draftImages=' + draftImages + '&historyVersion=' + version);
const ref = (s, name = 'bea-01.png') => path.join(s.dirs.refs, name);
const file = (s, id, image = 'i002') => path.join(s.draftDir(id), 'images', image + '.png');
const roster = async (s) => ok(await s.api.get('/api/cast/characters')).characters.find((c) => c.slug === 'bea');
const extend = async (s) => ok(await s.api.post(draftUrl, { kind: 'extend', target: 'bea' }), 201).draft;

async function scene(t, count = 3) {
  const s = await bootCastStudio({ falKey: false, name: 'cast-history' });
  t.after(() => s.close());
  const { id } = await s.newDraft();
  await s.seedImages(id, [...Array.from({ length: count }, () => ({})), { status: 'failed' }]);
  ok(await s.api.put(draftUrl + '/' + id + '/selection', { hero: 'i001', views: [] }));
  ok(await s.commit(id), 201);
  return { s, id, source: { draftId: id, imageId: 'i002' } };
}

test('nine images and a failure count as nine, and only the current nine-image confirmation takes the drafts', async (t) => {
  const { s, id } = await scene(t, 9);
  const h = await history(s);
  assert.deepEqual([h.draftImages, h.generated, h.uploads, h.unused], [9, 9, 0, 8]);
  assert.deepEqual(h.used, { [id]: ['i001'] });
  assert.equal(h.drafts[0].images.filter((i) => i.url).length, 9);
  assert.ok(!JSON.stringify(h).includes(s.dirs.studio));
  assert.match(h.version, /^[a-f0-9]{64}$/);
  assert.deepEqual(await history(s), h);
  assert.equal((await remove(s, { ...h, draftImages: 10 })).statusCode, 409);
  assert.equal((await remove(s, { ...h, version: 'bad' })).statusCode, 400);
  assert.equal((await s.api.del(base + '?historyVersion=' + h.version)).statusCode, 400);
  const gone = ok(await remove(s, h));
  assert.equal(gone.draftImages, 9);
  assert.equal(gone.draftsDeleted, 1);
  assert.equal(fs.existsSync(s.draftDir(id)), false);
  assert.equal(fs.existsSync(path.join(s.dirs.studio, 'characters/bea.json')), false);
  assert.equal((await s.api.get(base + '/history')).statusCode, 404);
  assert.equal(s.mockRequests(), 0);
});

for (const reason of ['profile', 'reference', 'unused image', 'new session', 'sidecar']) {
  test('same image count with a different ' + reason + ' invalidates Delete and Add without a write', async (t) => {
    const { s, id, source } = await scene(t);
    const shown = await history(s);
    if (reason === 'profile') ok(await s.api.put(base, { description: 'A different story.' }));
    if (reason === 'reference') fs.copyFileSync(file(s, id, 'i003'), ref(s));
    if (reason === 'unused image') fs.copyFileSync(file(s, id, 'i003'), file(s, id));
    if (reason === 'new session') await extend(s);
    if (reason === 'sidecar') fs.writeFileSync(ref(s, 'bea-01.txt'), 'Different framing');
    const before = tree(s.dirs.studio);
    const fresh = await history(s);
    assert.equal(shown.draftImages, fresh.draftImages);
    assert.notEqual(fresh.version, shown.version);
    assert.equal((await remove(s, shown)).statusCode, 409);
    assert.equal((await promote(s, source, shown.version)).statusCode, 409);
    assert.ok(await roster(s));
    assert.deepEqual(tree(s.dirs.studio), before);
    assert.equal(s.mockRequests(), 0);
  });
}

test('an unused image is added from its own bytes once, never re-billed or counted twice', async (t) => {
  const { s, id, source } = await scene(t);
  const original = s.draftBytes(id);
  const before = await history(s);
  const send = () => promote(s, source, before.version);
  const pair = await Promise.all([send(), send()]);
  assert.deepEqual(pair.map((r) => r.statusCode).sort(), [201, 409]);
  const result = ok(pair.find((r) => r.statusCode === 201), 201);
  assert.deepEqual([result.mode, result.profile, result.files[0].file, result.files[0].imageId], ['append', null, 'bea-02.png', 'i002']);
  assert.deepEqual(fs.readFileSync(ref(s, 'bea-02.png')), fs.readFileSync(file(s, id)));
  assert.deepEqual(s.draftBytes(id), original);
  const h = await history(s);
  assert.deepEqual([h.draftImages, h.generated, h.unused, h.drafts.length], [3, 3, 1, 1]);
  assert.deepEqual(h.used[id], ['i001', 'i002']);
  assert.equal((await promote(s, source, h.version)).statusCode, 409);
  assert.equal(fs.existsSync(ref(s, 'bea-03.png')), false);
  assert.equal((await remove(s, before)).statusCode, 409);
  ok(await remove(s, h));
  assert.deepEqual(fs.readdirSync(path.dirname(s.draftDir(id))), []);
  assert.equal(s.mockRequests(), 0);
});

test('an unfinished bound draft stays with the character, and its unused views appear in the roster', async (t) => {
  const { s, id } = await scene(t);
  const extra = await extend(s);
  const [imageId] = await s.seedImages(extra.id, [{ role: 'view', view: 'profile', w: 24 }, { role: 'view', view: 'back', w: 24 }]);
  const current = await s.view(extra.id);
  const h = await history(s);
  assert.equal(h.draftImages, 5, 'the existing source cache does not count');
  assert.deepEqual(h.drafts.map((d) => d.id).sort(), [id, extra.id].sort());
  assert.equal((await roster(s)).waitingViews, 2);
  const url = draftUrl + '/' + extra.id;
  assert.equal((await s.api.del(url + '?images=3&done=3&updatedAt=' + current.updatedAt)).statusCode, 409);
  assert.equal((await s.api.post(url + '/discard')).statusCode, 409);
  ok(await promote(s, { draftId: extra.id, imageId }, h.version), 201);
  assert.equal((await roster(s)).waitingViews, 1);
  const after = await history(s);
  assert.equal(after.unused, 3);
  assert.equal((await remove(s, h)).statusCode, 409);
  ok(await remove(s, after));
  assert.equal(fs.existsSync(s.draftDir(extra.id)), false);
  assert.equal(s.mockRequests(), 0);
});

test('history never adds a failed, foreign, already used, untrusted or eighth image', async (t) => {
  const { s, id, source } = await scene(t);
  const foreign = await s.newDraft({ name: 'Other' });
  await s.seedImages(foreign.id, 2);
  const h = await history(s);
  for (const key of [{ ...source, draftId: foreign.id }, { ...source, imageId: 'i004' }, { ...source, imageId: 'i001' },
    { ...source, draftId: '../other' }, { ...source, imageId: '../../other' }]) {
    assert.ok([400, 409].includes((await promote(s, key, h.version)).statusCode));
  }
  assert.equal((await s.api.post(base + '/references', source)).statusCode, 400);
  fs.rmSync(file(s, id));
  fs.symlinkSync(file(s, foreign.id), file(s, id));
  const safe = await history(s);
  assert.equal(safe.draftImages, 2);
  assert.equal((await promote(s, source, safe.version)).statusCode, 409);
  for (let n = 2; n <= 7; n++) fs.copyFileSync(ref(s), ref(s, 'bea-0' + n + '.png'));
  const full = await history(s);
  assert.equal((await promote(s, { ...source, imageId: 'i003' }, full.version)).statusCode, 409);
  assert.equal((await roster(s)).refs.length, 7);
  assert.equal(s.mockRequests(), 0);
});

test('an interrupted promotion resumes after the image copy, even with a full roster', async (t) => {
  const { s, source } = await scene(t);
  for (let n = 2; n <= 6; n++) fs.copyFileSync(ref(s), ref(s, 'bea-0' + n + '.png'));
  const before = await history(s);
  const link = fs.promises.link;
  fs.promises.link = async (from, to) => {
    if (to === ref(s, 'bea-07.txt')) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return link(from, to);
  };
  let first;
  try { first = await promote(s, source, before.version); } finally { fs.promises.link = link; }
  assert.ok(first.statusCode >= 400, first.body);
  assert.ok(fs.existsSync(ref(s, 'bea-07.png')));
  const pending = await history(s);
  assert.deepEqual(pending.resume, source);
  assert.equal((await remove(s, pending)).statusCode, 409);
  assert.equal((await s.api.post('/api/cast/references/bea-07/assign', { character: null })).statusCode, 409);
  assert.equal((await s.api.del('/api/cast/references/bea-07')).statusCode, 409);
  const result = ok(await promote(s, source, pending.version), 201);
  assert.equal(result.files[0].file, 'bea-07.png');
  assert.ok(fs.existsSync(ref(s, 'bea-07.txt')));
  assert.equal((await roster(s)).refs.length, 7);
  assert.equal((await history(s)).unused, 1);
  assert.equal(s.mockRequests(), 0);
});

test('open work, manual profile edits and deletion notify other tabs, even without a saved draft', async (t) => {
  const s = await bootCastStudio({ name: 'history-events', falKey: false });
  t.after(() => s.close());
  const events = await s.sse('/api/events');
  ok(await s.api.post('/api/cast/profiles', { name: 'Bea' }), 201);
  await events.next((e) => e.type === 'cast-changed' && e.slug === 'bea', 1500);
  const draft = await extend(s);
  await events.next((e) => e.type === 'cast-status' && e.slug === 'bea' && e.draftId === draft.id, 1500);
  ok(await remove(s, await history(s)));
  await events.next((e) => e.type === 'cast-changed' && e.slug === 'bea' && e.deleted, 1500);
  assert.equal(s.mockRequests(), 0);
});

test('a stopped free Add blocks further generation and can resume with the original request', async (t) => {
  const { s, source } = await scene(t);
  const before = await history(s);
  const link = fs.promises.link;
  fs.promises.link = async (from, to) => {
    if (to === ref(s, 'bea-02.png')) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return link(from, to);
  };
  let first;
  try { first = await promote(s, source, before.version); } finally { fs.promises.link = link; }
  assert.ok(first.statusCode >= 400, first.body);
  assert.deepEqual((await history(s)).resume, source);
  const attempt = await s.api.post(draftUrl, { kind: 'extend', target: 'bea' });
  assert.equal(attempt.statusCode, 409);
  assert.equal((await s.api.get(draftUrl + '?status=open')).json().drafts.length, 0);
  ok(await promote(s, source, before.version), 201);
  assert.equal((await history(s)).resume, undefined);
  assert.equal((await roster(s)).refs.length, 2);
  assert.equal(s.mockRequests(), 0);
});

test('Add cannot leave a hidden copy if the studio refuses the write under the save lock', async (t) => {
  const { s, id, source } = await scene(t);
  const before = await history(s);
  const lock = path.join(s.dirs.studio, 'characters', '.saves.lock');
  fs.mkdirSync(lock);
  const result = await promote(s, source, before.version);
  fs.rmSync(lock, { recursive: true, force: true });
  assert.equal(result.statusCode, 409);
  assert.deepEqual(fs.readdirSync(path.dirname(s.draftDir(id))), [id]);
  assert.deepEqual(await history(s), before);
  assert.equal(s.mockRequests(), 0);
});

test('history ties the exact owned file list to the deletion version', async (t) => {
  const { s } = await scene(t);
  const old = await history(s);
  assert.deepEqual(old.refs, ['bea-01.png']);
  fs.copyFileSync(ref(s), ref(s, 'bea-03.png'));
  const current = await history(s);
  assert.deepEqual(current.refs, ['bea-01.png', 'bea-03.png']);
  assert.notEqual(current.version, old.version);
  assert.equal((await remove(s, old)).statusCode, 409);
  assert.equal((await roster(s)).refs.length, 2);
});

test('an interrupted initial save cannot be edited or superseded by a paid session before registration', async (t) => {
  const s = await bootCastStudio({ falKey: true, name: 'cast-hold-create' });
  t.after(() => s.close());
  const { id } = await s.newDraft();
  await s.seedImages(id, 1);
  ok(await s.api.put(draftUrl + '/' + id + '/selection', { hero: 'i001', views: [] }));
  const charter = path.join(s.dirs.studio, 'characters/bea.json');
  const rename = fs.promises.rename;
  fs.promises.rename = async (from, to) => {
    if (to === charter) throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    return rename(from, to);
  };
  let first;
  try { first = await s.commit(id); } finally { fs.promises.rename = rename; }
  assert.ok(first.statusCode >= 400, first.body);
  assert.equal(s.draftJson(id).status, 'committing');
  assert.equal(fs.existsSync(charter), false);
  const profile = path.join(s.dirs.profiles, 'bea.md');
  const before = fs.readFileSync(profile);
  const open = await s.api.post(draftUrl, { kind: 'extend', target: 'bea' });
  assert.equal(open.statusCode, 409, open.body);
  assert.match(open.json().error, /finish|saving/i);
  assert.equal((await s.api.put(base, { description: 'An unsaved change' })).statusCode, 409);
  assert.equal((await s.api.del('/api/cast/references/bea-01')).statusCode, 409);
  assert.deepEqual(fs.readFileSync(profile), before);
  assert.equal(fs.existsSync(charter), false);
  ok(await s.commit(id), 201);
  const extra = await extend(s);
  assert.deepEqual((await history(s)).drafts.map((d) => d.id).sort(), [id, extra.id].sort());
  assert.equal(s.mockRequests(), 0);
});

test('a new session whose remembered custom model was removed can use the available default locally', async (t) => {
  const { s } = await scene(t);
  const charter = path.join(s.dirs.studio, 'characters/bea.json');
  const prior = JSON.parse(fs.readFileSync(charter));
  fs.writeFileSync(charter, JSON.stringify({ ...prior, imageModel: 'custom@fal' }));
  const d = await extend(s);
  assert.equal(d.model, ok(await s.api.get('/api/cast/image-models')).default);
  assert.equal(d.target.unavailableModel, 'custom@fal');
  assert.equal((await extend(s)).id, d.id);
  assert.equal(s.mockRequests(), 0);
});

for (const issue of ['cache', 'register', 'promotion probe']) {
  test('failed ' + issue + ' leaves no hidden draft, metadata or source copies', async (t) => {
    const { s, source } = await scene(t);
    fs.copyFileSync(ref(s), ref(s, 'bea-02.png'));
    const snapshot = await history(s);
    const before = tree(s.dirs.studio);
    const charter = path.join(s.dirs.studio, 'characters/bea.json');
    const prior = fs.readFileSync(charter);
    const op = issue === 'register' ? 'rename' : 'link';
    const original = fs.promises[op];
    let failed = false;
    fs.promises[op] = async (from, to) => {
      if (issue === 'register' ? to === charter
        : issue === 'cache' ? to.endsWith('/images/i002.png')
        : path.dirname(to) === s.dirs.refs && to.includes('link-probe')) {
        failed = true;
        throw Object.assign(new Error('Disk full'), { code: 'ENOSPC' });
      }
      return original(from, to);
    };
    let answer;
    try {
      answer = issue === 'promotion probe' ? await promote(s, source, snapshot.version)
        : await s.api.post(draftUrl, { kind: 'extend', target: 'bea' });
    } finally { fs.promises[op] = original; }
    assert.ok(failed, answer.body);
    assert.ok(answer.statusCode >= 400, answer.body);
    assert.deepEqual(tree(s.dirs.studio), before);
    assert.deepEqual(fs.readFileSync(charter), prior);
    assert.deepEqual(await history(s), snapshot);
    assert.equal(s.mockRequests(), 0);
  });
}

test('startup makes a private append stopped between plan and registration finishable without a second copy', async (t) => {
  const { s, id, source } = await scene(t);
  const shown = await history(s);
  const charter = path.join(s.dirs.studio, 'characters/bea.json');
  const held = path.join(s.dirs.tmp, 'stopped');
  const rename = fs.promises.rename;
  let privateId;
  fs.promises.rename = async (from, to) => {
    if (to === charter) {
      privateId = fs.readdirSync(path.dirname(s.draftDir(id))).find((item) => item !== id);
      // Save the exact state left on disk by a process exit before metadata
      // publication. A restart only proceeds once verified stale locks are gone.
      fs.cpSync(s.draftDir(privateId), held, { recursive: true, filter: (file) => !file.endsWith('.writer.lock') });
      throw Object.assign(new Error('abrupt stop'), { code: 'ENOSPC' });
    }
    return rename(from, to);
  };
  let first;
  try { first = await promote(s, source, shown.version); } finally { fs.promises.rename = rename; }
  assert.ok(first.statusCode >= 400, first.body);
  assert.ok(privateId);
  fs.cpSync(held, s.draftDir(privateId), { recursive: true });
  assert.equal(s.draftJson(privateId).status, 'committing');
  assert.equal(fs.existsSync(ref(s, 'bea-02.png')), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(charter)).draftIds, [id]);
  const lock = s.holdLock(privateId);
  try { await s.app.ctx.castSvc.recover(); } finally { lock.release(); }
  assert.deepEqual(JSON.parse(fs.readFileSync(charter)).draftIds, [id]);
  await s.app.ctx.castSvc.recover();
  await s.app.ctx.castSvc.recover();
  const pending = await history(s);
  assert.deepEqual(pending.resume, source);
  assert.deepEqual(JSON.parse(fs.readFileSync(charter)).draftIds.sort(), [id, privateId].sort());
  assert.equal(fs.existsSync(ref(s, 'bea-02.png')), false, 'recovery does not commit on its own');
  ok(await promote(s, source, pending.version), 201);
  assert.deepEqual(fs.readFileSync(ref(s, 'bea-02.png')), fs.readFileSync(file(s, id)));
  assert.equal((await history(s)).resume, undefined);
  assert.equal((await roster(s)).refs.length, 2);
  assert.equal(fs.existsSync(ref(s, 'bea-03.png')), false);
  assert.equal(s.mockRequests(), 0);
});

test('a stopped creation reserves both its profile and reference before any file is published', async (t) => {
  const s = await bootCastStudio({ falKey: false, name: 'cast-reserved' });
  t.after(() => s.close());
  const { id } = await s.newDraft();
  await s.seedImages(id, 1);
  ok(await s.api.put(draftUrl + '/' + id + '/selection', { hero: 'i001', views: [] }));
  const link = fs.promises.link;
  fs.promises.link = async (from, to) => {
    if (to === ref(s)) throw Object.assign(new Error('Disk full'), { code: 'ENOSPC' });
    return link(from, to);
  };
  let first;
  try { first = await s.commit(id); } finally { fs.promises.link = link; }
  assert.ok(first.statusCode >= 400);
  assert.equal(s.draftJson(id).status, 'committing');
  assert.equal(fs.existsSync(ref(s)), false);
  const r = await s.api.post('/api/cast/profiles', { name: 'Bea', description: 'Unrelated' });
  assert.equal(r.statusCode, 409, r.body);
  const shadow = await s.api.post('/api/cast/profiles', { name: 'Bea 01' });
  assert.equal(shadow.statusCode, 409, shadow.body);
  const body = '--test\r\nContent-Disposition: form-data; name="file"; filename="bea-01.jpg"\r\nContent-Type: image/jpeg\r\n\r\nother\r\n--test--\r\n';
  const manual = await s.api.raw('POST', '/api/cast/references', Buffer.from(body), { 'content-type': 'multipart/form-data; boundary=test' });
  assert.equal(manual.statusCode, 409, manual.body);
  ok(await s.commit(id), 201);
  assert.equal((await roster(s)).refs.length, 1);
  assert.equal((await s.api.post('/api/cast/profiles', { name: 'Bea 01' })).statusCode, 409);
  assert.equal((await roster(s)).refs.length, 1, 'an existing source cannot be stolen by a new, longer slug');
  assert.equal(s.mockRequests(), 0);
});

test('a new profile can still adopt an unowned manual reference without stealing another character’s image', async (t) => {
  const { s } = await scene(t);
  fs.copyFileSync(ref(s), ref(s, 'loose-01.png'));
  ok(await s.api.post('/api/cast/profiles', { name: 'Loose' }), 201);
  const all = ok(await s.api.get('/api/cast/characters')).characters;
  assert.deepEqual(all.find((c) => c.slug === 'loose').refs.map((r) => r.id), ['loose-01']);
  assert.equal((await roster(s)).refs.length, 1);
});

test('an interrupted append wins over an older open session for the same restored source bytes', async (t) => {
  const { s, id } = await scene(t);
  fs.copyFileSync(file(s, id), ref(s, 'bea-02.png'));
  const old = await extend(s);
  // Give the earlier registered draft a deterministic earlier id; the ids
  // created within one second otherwise differ by a random suffix.
  const earlier = '20260101-000000-aabb';
  const meta = path.join(s.dirs.studio, 'characters/bea.json');
  const json = s.draftJson(old.id);
  fs.renameSync(s.draftDir(old.id), s.draftDir(earlier));
  fs.writeFileSync(path.join(s.draftDir(earlier), 'draft.json'), JSON.stringify({ ...json, id: earlier }));
  fs.writeFileSync(meta, fs.readFileSync(meta, 'utf8').replace(old.id, earlier));
  ok(await s.api.del('/api/cast/references/bea-02'));
  const latest = await extend(s);
  const [view] = await s.seedImages(latest.id, [{ role: 'view', view: 'profile' }]);
  const url = draftUrl + '/' + latest.id;
  const d = ok(await s.api.put(url + '/selection', { hero: 'i001', views: [view] })).draft;
  const body = { expect: { ...d.selection, name: d.brief.name, style: d.brief.style, profile: null } };
  const link = fs.promises.link;
  fs.promises.link = async (from, to) => {
    if (to === ref(s, 'bea-02.txt')) throw Object.assign(new Error('Disk full'), { code: 'ENOSPC' });
    return link(from, to);
  };
  let first;
  try { first = await s.api.post(url + '/commit', body); } finally { fs.promises.link = link; }
  assert.ok(first.statusCode >= 400, first.body);
  assert.deepEqual(fs.readFileSync(ref(s, 'bea-02.png')), fs.readFileSync(file(s, id)));
  const opened = await extend(s);
  assert.equal(opened.id, latest.id);
  assert.equal(opened.status, 'committing');
  ok(await s.api.post(url + '/commit', body), 201);
  assert.equal(s.mockRequests(), 0);
});

async function stoppedCreate(t, prefixExists = false, suffix = 'Jane') {
  const s = await bootCastStudio({ name: 'cast-prefix' });
  if (prefixExists) ok(await s.api.post('/api/cast/profiles', { name: 'Bea' }), 201);
  t.after(() => s.close());
  const { id } = await s.newDraft({ name: 'Bea ' + suffix });
  await s.seedImages(id, 1);
  ok(await s.api.put(draftUrl + '/' + id + '/selection', { hero: 'i001', views: [] }));
  const link = fs.promises.link;
  fs.promises.link = async (from, to) => {
    if (to === path.join(s.dirs.profiles, 'bea-' + suffix.toLowerCase() + '.md')) throw Object.assign(new Error('Disk full'), { code: 'ENOSPC' });
    return link(from, to);
  };
  let first;
  try { first = await s.commit(id); } finally { fs.promises.link = link; }
  assert.ok(first.statusCode >= 400);
  assert.equal(s.draftJson(id).status, 'committing');
  assert.equal(fs.existsSync(ref(s, 'bea-' + suffix.toLowerCase() + '-01.png')), true);
  return { s, id };
}

test('a shorter name cannot adopt the face of a character whose profile save stopped', async (t) => {
  const { s, id } = await stoppedCreate(t);
  const r = await s.api.post('/api/cast/profiles', { name: 'Bea' });
  assert.equal(r.statusCode, 409, r.body);
  assert.equal(fs.existsSync(path.join(s.dirs.profiles, 'bea.md')), false);
  ok(await s.commit(id), 201);
  ok(await s.api.post('/api/cast/profiles', { name: 'Bea' }), 201);
  assert.equal((await roster(s)).refs.length, 0);
  assert.equal(s.mockRequests(), 0);
});

for (const action of ['open', 'buy', 'save', 'delete']) {
  test('an existing shorter name cannot ' + action + ' using an interrupted creation’s reference', async (t) => {
    // The reserved name also sorts before bea-01. Without the ownership
    // check, the guard against changing the render order would allow this.
    const { s, id } = await stoppedCreate(t, true, '00');
    const bytes = fs.readFileSync(ref(s, 'bea-00-01.png'));
    let result;
    if (action === 'open') result = await s.api.post(draftUrl, { kind: 'extend', target: 'bea' });
    else if (action === 'delete') result = await remove(s, await history(s));
    else {
      // A pre-existing session cached this file before we knew its true owner.
      const draftDir = s.draftDir(id);
      const held = draftDir + '.held';
      fs.renameSync(draftDir, held);
      const d = await extend(s);
      const url = draftUrl + '/' + d.id;
      const order = { kind: 'views', heroId: 'i001', views: [{ view: 'back' }] };
      const { quote } = ok(await s.api.post(url + '/estimate', order));
      const [view] = await s.seedImages(d.id, [{ role: 'view', view: 'profile' }]);
      const fresh = ok(await s.api.put(url + '/selection', { hero: 'i001', views: [view] })).draft;
      fs.renameSync(held, draftDir);
      if (action === 'buy') {
        result = await s.api.post(url + '/batches', { ...order, quote, clientToken: token() });
        assert.equal((await s.api.post(url + '/estimate', order)).statusCode, 409);
      } else result = await s.api.post(url + '/commit', { expect: { ...fresh.selection, name: fresh.brief.name, style: fresh.brief.style, profile: null } });
    }
    assert.equal(result.statusCode, 409, result.body);
    assert.deepEqual(fs.readFileSync(ref(s, 'bea-00-01.png')), bytes);
    ok(await s.commit(id), 201);
    assert.equal((await roster(s)).refs.length, 0);
    assert.equal((await extend(s)).target.existingRefs.length, 0);
    assert.equal(s.mockRequests(), 0);
  });
}

for (const prefixExists of [true, false]) {
  test('neither the roster nor the loose reference picker shows unfinished images with ' + (prefixExists ? 'a shorter profile' : 'no owner'), async (t) => {
    const { s, id } = await stoppedCreate(t, prefixExists);
    fs.copyFileSync(ref(s, 'bea-jane-01.png'), ref(s, 'manual-01.png'));
    const listed = async () => ok(await s.api.get('/api/cast/characters'));
    const available = async () => ok(await s.api.get('/api/cast/references')).references.map((r) => r.id);
    const before = await listed();
    assert.deepEqual(before.characters.flatMap((c) => c.refs), []);
    assert.deepEqual(before.unassigned.references.map((r) => r.id), ['manual-01']);
    assert.deepEqual(await available(), ['manual-01']);
    ok(await s.commit(id), 201);
    const after = await listed();
    assert.deepEqual(after.characters.find((c) => c.slug === 'bea-jane').refs.map((r) => r.id), ['bea-jane-01']);
    assert.deepEqual(after.unassigned.references.map((r) => r.id), ['manual-01']);
    assert.deepEqual(await available(), ['bea-jane-01', 'manual-01']);
    assert.equal(s.mockRequests(), 0);
  });
}

async function waitingReceipt(t) {
  const s = await bootCastStudio({ falKey: false, name: 'cast-receipt' });
  t.after(() => s.close());
  ok(await s.api.post('/api/cast/profiles', { name: 'Bea' }), 201);
  const { id } = await extend(s);
  await s.seedImages(id, [{ status: 'abandoned', requestId: 'accepted-123' }, { status: 'abandoned' }, { status: 'failed' }]);
  return { s, id };
}

test('a character with no finished pictures still has a recoverable generation to confirm', async (t) => {
  const { s, id } = await waitingReceipt(t);
  const h = await history(s);
  assert.equal(h.draftImages, 0);
  const before = tree(s.dirs.studio);
  const denied = await remove(s, h);
  assert.equal(denied.statusCode, 409, denied.body);
  assert.equal(h.recoverable, 1);
  assert.match(denied.json().error, /recover|check again/i);
  const url = base + '?draftImages=0&historyVersion=' + h.version;
  for (const n of ['0', '2', '1.1', 'junk']) {
    const answer = await s.api.del(url + '&abandonRequests=' + n);
    assert.ok([400, 409].includes(answer.statusCode), answer.body);
  }
  assert.equal((await s.api.del(base + '?draftImages=0&abandonRequests=1')).statusCode, 409);
  assert.deepEqual(tree(s.dirs.studio), before);
  ok(await s.api.del(url + '&abandonRequests=1'));
  assert.equal(fs.existsSync(s.draftDir(id)), false);
  assert.equal(s.mockRequests(), 0);
});

test('a different paid receipt with the same count requires a new abandonment confirmation', async (t) => {
  const { s, id } = await waitingReceipt(t);
  const h = await history(s);
  const draft = s.draftJson(id);
  draft.images[0].provenance.requestId = 'another-receipt';
  fs.writeFileSync(path.join(s.draftDir(id), 'draft.json'), JSON.stringify(draft));
  const after = await history(s);
  const reply = await s.api.del(base + '?draftImages=0&historyVersion=' + h.version + '&abandonRequests=1');
  assert.equal(reply.statusCode, 409, reply.body);
  assert.notEqual(after.version, h.version);
  assert.equal(after.recoverable, 1);
  assert.equal(fs.existsSync(s.draftDir(id)), true);
  assert.ok(await roster(s));
  assert.equal(s.mockRequests(), 0);
});

test('statusless local uploads are counted and their actual bytes are part of deletion and free Add', async (t) => {
  const { s, id, source } = await scene(t, 2);
  const draft = s.draftJson(id);
  const original = draft.images[1];
  delete original.status;
  original.role = 'upload';
  original.provenance = { source: 'upload', submits: 0 };
  fs.writeFileSync(path.join(s.draftDir(id), 'draft.json'), JSON.stringify(draft));
  const before = await history(s);
  assert.deepEqual([before.draftImages, before.generated, before.uploads], [2, 1, 1]);
  assert.ok(before.drafts[0].images[1].url);
  const { solidPng } = await import('../../../../test/helpers/png.js');
  const bytes = solidPng(25, 32);
  fs.writeFileSync(file(s, id), bytes);
  const after = await history(s);
  assert.notEqual(after.version, before.version);
  assert.equal((await remove(s, before)).statusCode, 409);
  assert.equal((await promote(s, source, before.version)).statusCode, 409);
  ok(await promote(s, source, after.version), 201);
  assert.deepEqual(fs.readFileSync(ref(s, 'bea-02.png')), bytes);
  assert.equal(s.mockRequests(), 0);
});

test('a new idle session can replace a full one without losing its pictures or starting twice', async (t) => {
  const { s } = await scene(t);
  const d = await extend(s);
  const next = (draft) => s.api.post(draftUrl, { kind: 'extend', target: 'bea', replace: draft.id, expectUpdatedAt: draft.updatedAt });
  await s.seedImages(d.id, [{ role: 'view', view: 'profile' }, ...Array.from({ length: 62 }, () => ({ status: 'failed' }))]);
  const current = await extend(s);
  const bytes = s.draftBytes(d.id);
  assert.equal(current.id, d.id, 'ordinary reopening still gives access to the previous set');
  assert.equal(current.target.restartReason, 'full');
  assert.equal((await next({ ...current, updatedAt: 'moved' })).statusCode, 409);
  const lock = s.holdLock(d.id);
  try { assert.equal((await next(current)).statusCode, 409); } finally { lock.release(); }
  const [a, b] = (await Promise.all([next(current), next(current)])).map((r) => ok(r, 201).draft);
  assert.equal(a.id, b.id);
  assert.notEqual(a.id, d.id);
  assert.deepEqual(a.target.existingRefs, ['bea-01.png']);
  assert.equal(a.images.length, 1);
  assert.ok(!a.target.restartReason);
  assert.equal((await next(a)).statusCode, 409, 'a normal draft cannot just be replaced');
  assert.equal((await extend(s)).id, a.id);
  assert.deepEqual(s.draftBytes(d.id), bytes);
  const h = await history(s);
  assert.equal(h.drafts.length, 3);
  assert.equal(h.drafts.find((row) => row.id === d.id).images.length, 64);
  assert.equal(h.draftImages, 4);
  assert.equal(s.mockRequests(), 0);
});

test('a character with no references can move on after 64 unsuccessful looks', async (t) => {
  const s = await bootCastStudio({ falKey: false, name: 'cast-full' });
  t.after(() => s.close());
  ok(await s.api.post('/api/cast/profiles', { name: 'Bea', description: 'A boat builder.' }), 201);
  const d = await extend(s);
  await s.seedImages(d.id, Array.from({ length: 64 }, () => ({ status: 'failed' })));
  const fresh = ok(await s.api.post(draftUrl, {
    kind: 'extend', target: 'bea', replace: d.id, expectUpdatedAt: (await s.view(d.id)).updatedAt,
  }), 201).draft;
  assert.notEqual(fresh.id, d.id);
  assert.equal(fresh.brief.description, 'A boat builder.');
  assert.equal(fresh.images.length, 0);
  assert.equal((await extend(s)).id, fresh.id);
  assert.equal((await history(s)).drafts.length, 2);
  assert.equal(s.mockRequests(), 0);
});

test('a malformed history entry cannot hide the current session or break the roster', async (t) => {
  const { s } = await scene(t);
  const d = await extend(s);
  const file = path.join(s.dirs.studio, 'characters/bea.json');
  const meta = JSON.parse(fs.readFileSync(file));
  meta.draftIds.push([d.id], null, '../other');
  fs.writeFileSync(file, JSON.stringify(meta));
  assert.equal((await extend(s)).id, d.id);
  assert.equal((await roster(s)).slug, 'bea');
  assert.equal((await history(s)).drafts.length, 2);
  assert.equal(s.mockRequests(), 0);
});

for (const stage of ['request', 'manifest', 'preferences']) {
  test('a failed ' + stage + ' write leaves previously remembered preferences and history intact', async (t) => {
    const s = await bootCastStudio({ name: 'cast-preferences' });
    t.after(() => s.close());
    ok(await s.api.post('/api/cast/profiles', { name: 'Bea' }), 201);
    const { solidPng } = await import('../../../../test/helpers/png.js');
    fs.writeFileSync(ref(s), solidPng(512, 512));
    const d = await extend(s);
    const url = draftUrl + '/' + d.id;
    ok(await s.api.patch(url, { style: 'anime', expect: { style: null } }));
    const body = { kind: 'views', heroId: 'i001', views: [{ view: 'profile' }] };
    const { quote } = ok(await s.api.post(url + '/estimate', body));
    const meta = path.join(s.dirs.studio, 'characters/bea.json');
    const original = fs.readFileSync(meta);
    const version = (await history(s)).version;
    const op = stage === 'request' ? 'link' : 'rename';
    const save = fs.promises[op];
    const destination = stage === 'preferences' ? meta : path.join(s.draftDir(d.id), 'draft.json');
    let stopped = false;
    fs.promises[op] = async (from, to) => {
      if (stage === 'request' ? to.includes(path.join(s.draftDir(d.id), 'batches') + path.sep) : to === destination) {
        stopped = true;
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      }
      return save(from, to);
    };
    let reply;
    try { reply = await s.order(d.id, { ...body, quote, clientToken: token() }); } finally { fs.promises[op] = save; }
    assert.ok(stopped);
    assert.ok(reply.statusCode >= 400, reply.body);
    assert.deepEqual(fs.readFileSync(meta), original);
    if (stage === 'preferences') {
      // Durable reservation, but the order never reached the queue.
      const batches = s.draftJson(d.id).batches;
      assert.equal(batches.length, 1);
      assert.equal(batches[0].state, 'failed');
      assert.match(batches[0].error, /no charge/i);
      assert.equal((await s.view(d.id)).batches[0].state, 'failed');
      assert.equal((await extend(s)).target.remembered, false);
    } else {
      assert.equal(s.draftJson(d.id).batches.length, 0);
      assert.equal((await history(s)).version, version);
    }
    assert.equal(s.mockRequests(), 0);
  });
}

test('a character can resume work after exhausting its batch identifiers', async (t) => {
  const { s } = await scene(t);
  const draft = await extend(s);
  const json = s.draftJson(draft.id);
  json.seq.batch = 999;
  fs.writeFileSync(path.join(s.draftDir(draft.id), 'draft.json'), JSON.stringify(json));
  const full = await extend(s);
  assert.equal(full.target.restartReason, 'orders');
  const next = ok(await s.api.post(draftUrl, {
    kind: 'extend', target: 'bea', replace: full.id, expectUpdatedAt: full.updatedAt,
  }), 201).draft;
  assert.notEqual(next.id, full.id);
  assert.equal(next.seq.batch, 0);
  assert.equal((await history(s)).drafts.length, 3);
  assert.equal(s.mockRequests(), 0);
});

test('reusing the same reference name for different bytes restores the waiting view', async (t) => {
  const { s, id } = await scene(t);
  const extra = await extend(s);
  const [imageId] = await s.seedImages(extra.id, [{ role: 'view', view: 'profile', w: 24 }]);
  const shown = await history(s);
  ok(await promote(s, { draftId: extra.id, imageId }, shown.version), 201);
  assert.equal((await roster(s)).waitingViews ?? 0, 0);
  const saved = ref(s, 'bea-02.png');
  ok(await s.api.del('/api/cast/references/bea-02'));
  fs.copyFileSync(file(s, id), saved);
  assert.deepEqual((await history(s)).used[extra.id], []);
  assert.equal((await roster(s)).waitingViews, 1);
  fs.copyFileSync(file(s, extra.id, imageId), ref(s, 'bea-03.png'));
  assert.deepEqual((await history(s)).used[extra.id], [imageId]);
  assert.equal((await roster(s)).waitingViews ?? 0, 0);
  assert.equal(s.mockRequests(), 0);
});
