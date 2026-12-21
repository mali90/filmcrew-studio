// The browser's preview is advisory. These checks send multipart bodies directly to
// the server, including false signatures and edits made after a file was chosen.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { solidPng } from '../../../../test/helpers/png.js';
import { bootCastStudio, token, tree } from '../helpers/cast-studio.js';

const route = '/api/cast/drafts';
const png = solidPng(512, 512, [22, 45, 90]);
const max = 20 * 1024 * 1024;
const studio = await bootCastStudio({ name: 'cast-upload', falKey: false });
test.after(() => studio.close());

function upload(s, d, { fields = {}, name = 'hero.png', type = 'image/png', bytes = png, twice = false } = {}) {
  const boundary = '----FilmcrewOwnPicture';
  const parts = [];
  const header = (k) => `--${boundary}\r\nContent-Disposition: form-data; name="${k}"`;
  for (const [k, v] of Object.entries({ consent: 'true', expectUpdatedAt: d.updatedAt, ...fields })) {
    if (v !== undefined) parts.push(Buffer.from(`${header(k)}\r\n\r\n${v}\r\n`));
  }
  for (let i = 0; i < (twice ? 2 : 1); i++) {
    parts.push(Buffer.from(`${header('file')}; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`), bytes, Buffer.from('\r\n'));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return s.api.raw('POST', `${route}/${d.id}/uploads`, Buffer.concat(parts), { 'content-type': `multipart/form-data; boundary=${boundary}` });
}

const ok = (response, status = 201) => {
  assert.equal(response.statusCode, status, response.statusCode === status ? undefined : response.body.slice(0, 500));
  return response.json();
};
const local = async (s = studio) => ok(await s.api.post(route, { kind: 'upload' })).draft;
const bytesOf = (s, id, image) => fs.readFileSync(path.join(s.draftDir(id), s.draftJson(id).images.find((i) => i.id === image.id).file));
const encoded = (codec, color = 'blue', size = '620x512') => execFileSync('ffmpeg', [
  '-v', 'error', '-f', 'lavfi', '-i', `color=c=${color}:s=${size},format=rgba`,
  '-frames:v', '1', '-threads', '1', '-vcodec', codec, '-f', 'image2pipe', '-',
]);

test('no key: a blank upload draft, its original as face, and a free per-view replacement use no provider', async () => {
  const d = await local();
  assert.equal(d.brief.description, '');
  assert.equal(d.brief.style, null);
  const { image, draft } = ok(await upload(studio, d));
  assert.equal(image.role, 'upload');
  assert.equal(image.status, 'done');
  assert.equal(image.provenance.source, 'upload');
  assert.equal(image.provenance.width, 512);
  assert.equal(draft.selection.hero, image.id);
  assert.notEqual(draft.updatedAt, d.updatedAt);
  assert.deepEqual(bytesOf(studio, d.id, image), png);
  assert.deepEqual((await studio.api.get(image.url)).rawPayload, png);
  const fields = { heroId: image.id, view: 'profile' };
  const second = ok(await upload(studio, draft, { fields }));
  const third = ok(await upload(studio, second.draft, { fields: { ...fields, expectImageId: second.image.id }, bytes: solidPng(512, 780) }));
  assert.equal(third.image.parentId, image.id);
  assert.equal(third.image.view, fields.view);
  assert.equal(third.image.role, 'view');
  assert.equal(third.image.provenance.height, 780);
  assert.deepEqual(third.draft.selection.views, [third.image.id]);
  assert.equal(third.draft.images.length, 3, 'both takes kept');
  assert.deepEqual(third.draft.batches, []);
  assert.equal(studio.mockRequests(), 0);
});

test('bad consent, filenames, signatures, sizes and truncated images leave every byte and selection alone', async () => {
  const d = await studio.newDraft();
  const dir = studio.draftDir(d.id);
  const before = [studio.draftBytes(d.id), tree(dir)];
  for (const [options, code, reason] of [
    [{ fields: { consent: 'false' } }, 400, /consent/i],
    [{ fields: { consent: undefined } }, 400, /consent/i],
    [{ fields: { expectUpdatedAt: undefined } }, 400, /expectUpdatedAt/],
    [{ fields: { unknown: true } }, 400, /unknown/i],
    [{ fields: { view: 'profile', heroId: 'i001' } }, 409, /look/i],
    [{ name: '../escape.png' }, 400, /file/i],
    [{ name: 'photo.heic', type: 'image/heic' }, 400, /PNG/i],
    [{ type: 'image/webp', name: 'face.webp' }, 400, /PNG|match/i],
    [{ bytes: Buffer.from('<svg>') }, 400, /PNG/i],
    [{ bytes: png.subarray(0, 96) }, 400, /incomplete|read|image/i],
    [{ bytes: solidPng(400, 1024) }, 400, /512/],
    [{ bytes: Buffer.alloc(max + 1) }, 413, /20/],
    [{ twice: true }, 400, /one/i],
  ]) {
    const response = await upload(studio, d, options);
    assert.equal(response.statusCode, code, response.body.slice(0, 300));
    assert.match(response.json().error, reason);
    assert.deepEqual([studio.draftBytes(d.id), tree(dir)], before);
  }
  assert.equal(studio.mockRequests(), 0);
});

test('exactly 20 MiB is allowed; PNG/JPEG/WebP use the detected type', async () => {
  const padded = Buffer.concat([png.subarray(0, -12), Buffer.alloc(max - png.length), png.subarray(-12)]);
  // Use a valid PNG text chunk rather than relying on acceptance of trailing garbage.
  const { crc32 } = await import('../../../../test/helpers/png.js');
  padded.writeUInt32BE(max - png.length - 12, png.length - 12);
  padded.write('tEXt', png.length - 8);
  padded.writeUInt32BE(crc32(padded.subarray(png.length - 8, -16)), max - 16);
  // cwebp -lossless over a 620 × 512 solid PNG. FFmpeg may only have a WebP decoder.
  const webp = Buffer.from('UklGRjAAAABXRUJQVlA4TCMAAAAva8J/AAfQql60v/8BAEX6/58i+p/63//+97///e9///v/AAA=', 'base64');
  for (const [name, type, bytes] of [['pic.png', 'image/png', padded], ['pic.jpeg', 'image/jpeg', encoded('mjpeg')], ['pic.webp', 'image/webp', webp]]) {
    const d = await local();
    const { image } = ok(await upload(studio, d, { name, type, bytes }));
    assert.deepEqual(bytesOf(studio, d.id, image), bytes);
    assert.equal(image.provenance.height, 512);
  }
});

test('transparent and wide heroes get a local prepared copy but keep the original byte for byte', async () => {
  for (const bytes of [encoded('png', 'red@0.0', '512x512'), solidPng(1100, 512)]) {
    const d = await local();
    const { image, draft } = ok(await upload(studio, d, { bytes }));
    assert.equal(image.provenance.width, 512);
    assert.equal(image.provenance.height, 512);
    assert.equal(draft.images.length, 2);
    assert.equal(image.provenance.originalId, draft.images[0].id);
    assert.deepEqual(bytesOf(studio, d.id, draft.images[0]), bytes);
    assert.equal(draft.selection.hero, image.id);
    if (bytes.readUInt32BE(16) === 512) {
      const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', 'pipe:0', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { input: bytesOf(studio, d.id, image) });
      assert.deepEqual([...raw.subarray(0, 3)], [128, 128, 128]);
    }
  }
  assert.equal(studio.mockRequests(), 0);
});

test('a lost upload reply, a busy writer or a stale hero cannot replace the latest selection', async () => {
  const d = await studio.newDraft();
  const hold = studio.holdLock(d.id);
  try { ok(await upload(studio, d), 409); } finally { hold.release(); }
  const { draft } = ok(await upload(studio, d, { fields: { style: '' } }));
  assert.equal(draft.kind, 'upload');
  assert.equal(draft.brief.style, null);
  const before = [studio.draftBytes(d.id), tree(studio.draftDir(d.id))];
  ok(await upload(studio, d), 409);
  ok(await upload(studio, draft, { fields: { view: 'back', heroId: 'i099' } }), 409);
  assert.deepEqual([studio.draftBytes(d.id), tree(studio.draftDir(d.id))], before);
});

test('clean-front and Restyle use the original bytes, charge only on an explicit order, and can be retried safely', async (t) => {
  const s = await bootCastStudio({ name: 'cast-upload-edit', falKey: true });
  t.after(() => s.close());
  const d = await local(s);
  const wide = solidPng(1100, 512);
  const { image, draft } = ok(await upload(s, d, { fields: { select: 'false' }, bytes: wide }));
  assert.equal(draft.selection.hero, null);
  assert.deepEqual(bytesOf(s, d.id, image), wide);
  assert.equal(s.imagePosts(), 0);
  for (const [k, change] of [{ kind: 'edit', preset: 'clean-front' }, { kind: 'restyle' }].entries()) {
    if (k) ok(await s.api.patch(`${route}/${d.id}`, { style: 'comic' }), 200);
    const body = { ...change, imageId: image.id };
    const quote = ok(await s.api.post(`${route}/${d.id}/estimate`, body), 200);
    assert.equal(s.imagePosts(), k);
    const order = { ...body, clientToken: token(), quote: quote.quote, expectUpdatedAt: quote.updatedAt };
    const { batch } = ok(await s.order(d.id, order), 202);
    await s.waitBatch(d.id, batch.id);
    await s.waitIdle(d.id);
    assert.equal(ok(await s.order(d.id, order), 200).duplicate, true);
    assert.equal(s.imagePosts(), k + 1);
    assert.equal((await s.view(d.id)).images.at(-1).status, 'done');
  }
  assert.deepEqual(bytesOf(s, d.id, image), wide);
});

for (const kind of ['edit', 'views']) {
  test('changing a local input after the quote blocks ' + kind + ' before any provider request', async (t) => {
    const s = await bootCastStudio({ name: 'cast-upload-replaced', falKey: true });
    t.after(() => s.close());
    const d = await local(s);
    const { image } = ok(await upload(s, d, { fields: { select: String(kind === 'views') } }));
    const request = kind === 'edit' ? { kind, imageId: image.id, preset: 'clean-front' }
      : { kind, heroId: image.id, views: [{ view: 'profile' }] };
    const url = route + '/' + d.id;
    const estimate = ok(await s.api.post(url + '/estimate', request), 200);
    fs.writeFileSync(path.join(s.draftDir(d.id), 'images/i001.png'), solidPng(512, 512, [77, 44, 81]));
    const before = s.draftBytes(d.id);
    const post = await s.api.post(url + '/batches', { ...request, clientToken: token(), quote: estimate.quote, expectUpdatedAt: estimate.updatedAt });
    assert.equal(post.statusCode, 409, post.body);
    assert.equal((await s.api.post(url + '/estimate', request)).statusCode, 409);
    assert.deepEqual(s.draftBytes(d.id), before);
    assert.equal(s.queueIds().length, 0);
    assert.equal(s.mockRequests(), 0);
  });
}
test('a changed local image cannot become a reference under an old confirmation', async () => {
  const d = await studio.newDraft({ name: 'Alia' });
  ok(await upload(studio, d));
  const body = await studio.expectFor(d.id);
  fs.writeFileSync(path.join(studio.draftDir(d.id), 'images/i001.png'), solidPng(512, 512, [77, 44, 81]));
  const answer = await studio.api.post(route + '/' + d.id + '/commit', body);
  assert.equal(answer.statusCode, 409, answer.body);
  assert.equal(fs.existsSync(path.join(studio.dirs.refs, 'alia-01.png')), false);
  assert.equal(studio.mockRequests(), 0);
});

for (const issue of ['prepared copy', 'manifest']) {
  test('a failed ' + issue + ' rolls back only the new image bytes', async () => {
    const { draft } = ok(await upload(studio, await local()));
    const dir = studio.draftDir(draft.id);
    const before = tree(dir);
    const op = issue === 'manifest' ? 'rename' : 'link';
    const original = fs.promises[op];
    let failed = false;
    fs.promises[op] = async (from, to) => {
      if (to === path.join(dir, issue === 'manifest' ? 'draft.json' : 'images/i003.png')) {
        failed = true;
        throw Object.assign(new Error('Disk full'), { code: 'ENOSPC' });
      }
      return original(from, to);
    };
    let answer;
    try { answer = await upload(studio, draft, { bytes: solidPng(1200, 512) }); }
    finally { fs.promises[op] = original; }
    assert.ok(failed, answer.body);
    assert.ok(answer.statusCode >= 400);
    assert.deepEqual(tree(dir), before);
    assert.deepEqual((await studio.view(draft.id)).selection, draft.selection);
  });
}

test('a take that lands before the batch ends cannot be silently replaced on the same revision', async () => {
  const { image, draft } = ok(await upload(studio, await local()));
  const fields = { view: 'custom', text: 'Waving', heroId: image.id, expectImageId: '' };
  const added = ok(await upload(studio, draft, { fields }));
  // A journal fold can select a new arrival before the final revision bump.
  const old = { ...draft, updatedAt: added.draft.updatedAt };
  const before = tree(studio.draftDir(draft.id));
  const stale = await upload(studio, old, { fields });
  assert.equal(stale.statusCode, 409, stale.body);
  assert.deepEqual(tree(studio.draftDir(draft.id)), before);
  const other = ok(await upload(studio, old, { fields: { ...fields, text: 'Walking' } }));
  const replacement = ok(await upload(studio, other.draft, { fields: { ...fields, expectImageId: added.image.id } }));
  assert.deepEqual(replacement.draft.selection.views, [replacement.image.id, other.image.id]);
});

test('a replacement look starts its own view set and leaves the original look and views in history', async () => {
  const first = ok(await upload(studio, await local()));
  const side = ok(await upload(studio, first.draft, {
    fields: { heroId: first.image.id, view: 'profile' }, bytes: solidPng(512, 700),
  }));
  const edit = ok(await upload(studio, side.draft, { fields: { select: 'false' } }));
  assert.deepEqual(edit.draft.selection, side.draft.selection, 'storing an input for clean front does not change the set');
  const face = ok(await upload(studio, edit.draft, { bytes: solidPng(800, 512) }));
  assert.equal(face.draft.selection.hero, face.image.id);
  assert.deepEqual(face.draft.selection.views, [], 'a new front cannot silently carry the old profile into Save');
  assert.equal(face.draft.images.find((i) => i.id === side.image.id).parentId, first.image.id);
  const added = ok(await upload(studio, face.draft, {
    fields: { heroId: face.image.id, view: 'profile' }, bytes: solidPng(512, 960),
  }));
  assert.deepEqual(added.draft.selection.views, [added.image.id]);
  assert.equal(added.image.parentId, face.image.id);
  assert.deepEqual(bytesOf(studio, first.draft.id, side.image), solidPng(512, 700));
  assert.equal(studio.mockRequests(), 0);
});

test('a single step below fully opaque needs a grey copy and alpha 255 does not', async () => {
  for (const alpha of ['0xfe', '0xff']) {
    const bytes = encoded('png', 'red@' + alpha, '512x512');
    const d = await local();
    const { draft, image } = ok(await upload(studio, d, { bytes }));
    assert.equal(draft.images.length, alpha === '0xfe' ? 2 : 1);
    assert.equal(image.provenance.originalId, alpha === '0xfe' ? 'i001' : undefined);
    assert.deepEqual(bytesOf(studio, d.id, draft.images[0]), bytes);
  }
});

test('a keyless character can start over when a two-file upload does not fit the last place', async (t) => {
  const s = await bootCastStudio({ name: 'cast-prepared-space', falKey: false });
  t.after(() => s.close());
  ok(await s.api.post('/api/cast/profiles', { name: 'Bea' }));
  const open = (options = {}) => s.api.post(route, { kind: 'extend', target: 'bea', ...options });
  const d = ok(await open()).draft;
  await s.seedImages(d.id, Array.from({ length: 63 }, () => ({ status: 'failed' })));
  const current = ok(await open()).draft;
  const before = s.draftBytes(d.id);
  const bytes = solidPng(1100, 512);
  ok(await upload(s, current, { bytes }), 409);
  assert.equal(current.target.restartReason, 'one-left');
  const next = ok(await open({ replace: d.id, expectUpdatedAt: current.updatedAt })).draft;
  const { draft } = ok(await upload(s, next, { bytes }));
  assert.notEqual(next.id, d.id);
  assert.equal(draft.images.length, 2);
  assert.deepEqual(bytesOf(s, next.id, draft.images[0]), bytes);
  assert.deepEqual(s.draftBytes(d.id), before);
  assert.equal(s.mockRequests(), 0);
});

test('paid views skip stopped uploads found before and after the quote and never replace their bytes', async (t) => {
  const s = await bootCastStudio({ name: 'cast-upload-collision', falKey: true });
  t.after(() => s.close());
  const { draft } = ok(await upload(s, await local(s)));
  const { id } = draft;
  const images = path.join(s.draftDir(id), 'images');
  const original = path.join(images, 'i002.png');
  const later = path.join(images, 'i004.webp');
  const earlier = solidPng(520, 520);
  fs.writeFileSync(original, earlier);
  const request = { kind: 'views', heroId: draft.selection.hero, views: [{ view: 'profile' }, { view: 'full-body' }] };
  const estimate = ok(await s.api.post(route + '/' + id + '/estimate', request), 200);
  fs.writeFileSync(later, 'another picture');
  assert.equal(s.imagePosts(), 0);
  const body = { ...request, clientToken: token(), quote: estimate.quote, expectUpdatedAt: estimate.updatedAt };
  const { batch } = ok(await s.order(id, body), 202);
  await s.waitBatch(id, batch.id);
  await s.waitIdle(id);
  assert.deepEqual(batch.imageIds, ['i003', 'i005']);
  assert.equal(s.draftJson(id).seq.image, 5);
  assert.deepEqual((await s.view(id)).selection.views, batch.imageIds);
  assert.deepEqual(fs.readFileSync(original), earlier);
  assert.equal(fs.readFileSync(later, 'utf8'), 'another picture');
  assert.ok(ok(await s.order(id, body), 200).duplicate);
  assert.equal(s.imagePosts(), 2);
});

test('a stopped upload taking the last image id refuses the entire batch without payment', async (t) => {
  const s = await bootCastStudio({ name: 'cast-upload-last', falKey: true });
  t.after(() => s.close());
  const { id } = await s.newDraft();
  const draft = s.draftJson(id);
  draft.seq.image = 998;
  fs.writeFileSync(path.join(s.draftDir(id), 'draft.json'), JSON.stringify(draft));
  const url = route + '/' + id + '/estimate';
  const request = { kind: 'looks', count: 1 };
  const { quote } = ok(await s.api.post(url, request), 200);
  fs.symlinkSync('missing', path.join(s.draftDir(id), 'images/i999.jpg'));
  const before = s.draftBytes(id);
  assert.equal((await s.api.post(url, request)).statusCode, 409);
  assert.equal((await s.order(id, { ...request, quote, clientToken: token() })).statusCode, 409);
  assert.equal(s.mockRequests(), 0);
  assert.deepEqual(s.draftBytes(id), before);
});

test('a missing image folder makes the reservation a conflict before taking payment', async (t) => {
  const s = await bootCastStudio({ name: 'cast-upload-missing-folder', falKey: true });
  t.after(() => s.close());
  const { id } = await s.newDraft();
  const url = route + '/' + id + '/estimate';
  const request = { kind: 'looks', count: 1 };
  const { quote } = ok(await s.api.post(url, request), 200);
  const before = s.draftBytes(id);
  fs.rmdirSync(path.join(s.draftDir(id), 'images'));
  assert.equal((await s.api.post(url, request)).statusCode, 409);
  assert.equal((await s.order(id, { ...request, quote, clientToken: token() })).statusCode, 409);
  assert.equal(s.mockRequests(), 0);
  assert.deepEqual(s.draftBytes(id), before);
});
