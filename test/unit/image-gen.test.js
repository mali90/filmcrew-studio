// Worker input integrity. The real upload code talks only to the local fal and
// Segmind mocks, including the separate CDN initiate and storage PUT.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { baseEnv } from '../helpers/env.js';
import { mkTmp } from '../helpers/tmp.js';
import { startFalServer } from '../helpers/fal-server.js';
import { startSegmindServer } from '../helpers/segmind-server.js';
import { makeBatch } from '../helpers/cast-fixtures.js';
import { solidPng } from '../helpers/png.js';

const { dir, cleanup } = mkTmp('cast-bound-inputs');
const fal = await startFalServer();
const sg = await startSegmindServer();
test.after(async () => { await fal.close(); await sg.close(); cleanup(); });
baseEnv({
  FAL_KEY: 'fal-test', FAL_BASE_URL: fal.baseUrl, FAL_UPLOAD_MODE: 'data-uri',
  FAL_STORAGE_INITIATE_URL: fal.baseUrl + '/storage/upload/initiate',
  SEGMIND_API_KEY: 'sg-test', SEGMIND_BASE_URL: sg.baseUrl, SEGMIND_UPLOAD_MODE: 'data-uri',
  CACHE_DIR: path.join(dir, 'cache'), CAST_STUDIO_DIR: dir,
});
const config = (await import('../../config.js')).default;
const { runBatch } = await import('../../src/lib/image-gen.js');
const { writeDraft } = await import('../../src/lib/cast-draft.js');
const sha = (data) => crypto.createHash('sha256').update(data).digest('hex');
const replacement = solidPng(8, 8, [100, 20, 40]);
const count = () => fal.requests.length + sg.requests.length;

async function planned(provider, { legacy = false } = {}) {
  const { draftDir, draft, request, heroBytes } = await makeBatch(dir, {
    model: 'nano-banana-3@' + provider, hero: true, hashHero: !legacy, body: { kind: 'views', heroId: 'i001', views: [{ view: 'back' }] },
  });
  if (legacy) {
    // This older request predates the manifest's input digest.
    draft.images[0].provenance.sha256 = sha(heroBytes);
    await writeDraft(draftDir, draft);
  }
  const file = path.join(draftDir, 'images/i001.png');
  const order = path.join(draftDir, 'batches/b001.request.json');
  return { draftDir, file, order, request, heroBytes };
}

for (const [model, field, change] of [
  ['gpt-image-2.6-sunburst@fal', 'prompt', (it) => { it.args.prompt = 'A different order'; }],
  ['gpt-image-2.6-sunburst@segmind', 'quality', (it) => { it.args.quality = 'low'; }],
  ['gpt-image-2.6-sunburst@fal', 'nested size', (it) => { it.args.image_size.width += 128; }],
  ['nano-banana-3@fal', 'resolution', (it) => { it.args.resolution = '4K'; }],
  ['nano-banana-3@segmind', 'extra argument', (it) => { it.args.extra = { value: 1 }; }],
  ['nano-banana-3@fal', 'input field', (it) => { it.inputArg = 'different_field'; }],
  ['nano-banana-3@fal', 'input digest field', (it) => { delete it.inputSha256; }],
  ['nano-banana-3@fal', 'price', (it) => { it.estUsd = 1; }],
]) {
  test(`a changed ${field} on the last ${model} item refuses the entire paid order before claim or upload`, async () => {
    const { draftDir, request } = await makeBatch(dir, {
      model, hero: true, hashHero: true, body: { kind: 'views', heroId: 'i001', views: [{ view: 'profile' }, { view: 'back' }] },
    });
    const manifest = path.join(draftDir, 'draft.json');
    const bytes = fs.readFileSync(manifest);
    const order = path.join(draftDir, 'batches/b001.request.json');
    const altered = structuredClone(request);
    change(altered.items.at(-1));
    assert.notDeepEqual(altered, request);
    fs.writeFileSync(order, JSON.stringify(altered));
    const before = count();
    let reservations = 0;
    await assert.rejects(runBatch(draftDir, 'b001', {
      intervalMs: 5, beforeSubmit() { reservations++; },
    }), (e) => e.statusCode === 409 && /nothing was sent/.test(e.message));
    assert.equal(reservations, 0);
    assert.equal(count(), before);
    assert.equal(fs.existsSync(path.join(draftDir, 'batches/b001.journal.json')), false);
    assert.deepEqual(fs.readFileSync(manifest), bytes);
  });
}

test('a paid order needs its manifest fingerprint, regardless of JSON key order or the writer pid', async () => {
  const { draftDir, request, order } = await planned('fal');
  const manifest = path.join(draftDir, 'draft.json');
  const draft = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  const batch = draft.batches[0];
  const original = batch.requestSha256;
  assert.match(original, /^[a-f0-9]{64}$/);
  const before = count();
  for (const bad of [undefined, '0'.repeat(64)]) {
    batch.requestSha256 = bad;
    await writeDraft(draftDir, draft);
    await assert.rejects(runBatch(draftDir, 'b001'), (e) => e.statusCode === 409);
    assert.equal(count(), before);
    assert.equal(fs.existsSync(path.join(draftDir, 'batches/b001.journal.json')), false);
  }
  batch.requestSha256 = original;
  await writeDraft(draftDir, draft);
  request.items[0].args = Object.fromEntries(Object.entries(request.items[0].args).reverse());
  fs.writeFileSync(order, JSON.stringify({ ...request, pid: process.pid }));
  assert.equal((await runBatch(draftDir, 'b001', { intervalMs: 5 })).submits, 1);
  await assert.rejects(runBatch(draftDir, 'b001'), /already run/);
});

for (const [provider, mode] of [['fal', 'data-uri'], ['segmind', 'data-uri'], ['fal', 'storage'], ['segmind', 'fal-storage']]) {
  test(provider + ' ' + mode + ' refuses changed input bytes after queueing before any upload or charge', async (t) => {
    const restore = config[provider].uploadMode;
    t.after(() => { config[provider].uploadMode = restore; });
    config[provider].uploadMode = mode;
    const { draftDir, file, order } = await planned(provider);
    const initial = fs.readFileSync(order);
    const before = count();
    const result = await runBatch(draftDir, 'b001', {
      beforeSubmit() { fs.writeFileSync(file, replacement); },
    });
    assert.equal(count(), before);
    assert.equal(result.submits, 0);
    assert.equal(result.images[0].error.kind, 'validation');
    assert.match(result.images[0].error.message, /changed/i);
    assert.deepEqual(fs.readFileSync(order), initial);
    assert.deepEqual(fs.readFileSync(file), replacement);
  });
}

test('a v1 request without an input hash still honors a recorded manifest hash', async () => {
  const { draftDir, file } = await planned('fal', { legacy: true });
  fs.writeFileSync(file, replacement);
  const before = count();
  const result = await runBatch(draftDir, 'b001');
  assert.equal(result.submits, 0);
  assert.equal(count(), before);
});

test('a forged digest or moved input in a queued request cannot authorize a different source', async () => {
  for (const problem of ['digest', 'path', 'short']) {
    const { draftDir, file, order, request, heroBytes } = await planned('fal');
    const item = request.items[0];
    if (problem === 'path') {
      fs.writeFileSync(path.join(draftDir, 'images/i007.png'), heroBytes);
      item.inputs = ['images/i007.png'];
    } else {
      fs.writeFileSync(file, replacement);
      item.inputSha256 = problem === 'short' ? [] : [sha(replacement)];
    }
    fs.writeFileSync(order, JSON.stringify(request));
    const before = count();
    await assert.rejects(runBatch(draftDir, 'b001'), (e) => [400, 409].includes(e.statusCode));
    assert.equal(count(), before);
    assert.equal(fs.existsSync(path.join(draftDir, 'batches/b001.journal.json')), false);
  }
});

test('the exact input checked is sent, even if the original path changes after the first read', async (t) => {
  const { draftDir, file, heroBytes } = await planned('fal');
  const abs = fs.realpathSync(file);
  const read = fs.promises.readFile;
  let reads = 0;
  t.mock.method(fs.promises, 'readFile', async (...args) => {
    const bytes = await read(...args);
    if (args[0] === abs) {
      reads++;
      fs.writeFileSync(file, replacement);
    }
    return bytes;
  });
  const result = await runBatch(draftDir, 'b001');
  assert.equal(result.submits, 1);
  assert.equal(reads, 1);
  assert.deepEqual(Buffer.from(fal.imageJobs.at(-1).args.image_urls[0].split(',')[1], 'base64'), heroBytes);
});
