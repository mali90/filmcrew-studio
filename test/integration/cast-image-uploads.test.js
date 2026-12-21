// Draft inputs are uploaded WITHOUT the upload cache (tech-design A.1).
//
// falRef caches a fal CDN url by BASENAME (src/lib/cloud-refs.js) and only re-uploads when the local
// file is NEWER or a different SIZE. Every draft has an `images/i001.png`, and solid-colour test
// images of one size are byte-length-identical — so with the cache, draft B's views would be drawn
// from draft A's hero: a paid batch of the wrong character, with nothing on screen to say so.
//
// This file runs with FAL_UPLOAD_MODE=storage (the cache's only mode) and makes draft B's hero OLDER
// than draft A's, the exact case the fingerprint misses. Two drafts → two uploads.
//
// TDD (red first, leg A1-7): src/lib/image-gen.js does not exist yet.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { neutralizeDotenv } from '../helpers/env.js';
import { mkTmp } from '../helpers/tmp.js';
import { armed, pending } from '../helpers/tdd.js';
import { startFalServer } from '../helpers/fal-server.js';
import { PRICES, makeBatch } from '../helpers/cast-fixtures.js';

const fal = await startFalServer();
const { dir: TMP, cleanup } = mkTmp('cast-uploads');
const STUDIO = path.join(TMP, 'studio');

neutralizeDotenv();
Object.assign(process.env, {
  FAL_BASE_URL: fal.baseUrl, FAL_KEY: 'fal-test', FAL_API_KEY: '', FAL_UPLOAD_MODE: 'storage',
  FAL_MAX_RETRIES: '2', FAL_RETRY_BACKOFF_MS: '1', FAL_STORAGE_INITIATE_URL: `${fal.baseUrl}/storage/upload/initiate`,
  SEGMIND_API_KEY: '', CAST_IMAGE_TIMEOUT_MS: '20000', CAST_STUDIO_DIR: STUDIO,
  CACHE_DIR: path.join(TMP, 'cache'), IMAGE_MODEL: '', LOG_LEVEL: 'error',
});
await import('../../config.js');
const gen = await armed(() => import('../../src/lib/image-gen.js'), ['runBatch']);
const png = await armed(() => import('../helpers/png.js'), ['solidPng']);
const P = pending(gen && png, 'A1-7: image-gen uploads draft inputs without the cache');
const { runBatch } = gen ?? {};

test.after(async () => { await fal.close(); cleanup(); });

const initiates = () => fal.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/storage/upload/initiate')).length;
const puts = () => fal.requests.filter((r) => r.method === 'PUT').length;

test('two drafts with the same input basename (and an OLDER, same-size second file) → two uploads, never a cached url', P, async () => {
  const body = { kind: 'views', heroId: 'i001', views: [{ view: 'profile' }] };
  // Green and blue: deflate packs these two to the same byte count (pure red packs to two bytes more).
  const a = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@fal', hero: true, heroRgb: [0, 255, 0], body, prices: PRICES });
  const b = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@fal', hero: true, heroRgb: [0, 0, 255], body, prices: PRICES });
  assert.equal(a.heroBytes.length, b.heroBytes.length, 'same size — the cache fingerprint cannot tell them apart');
  const old = new Date(Date.now() - 3600_000);
  fs.utimesSync(path.join(b.draftDir, 'images', 'i001.png'), old, old); // B's hero is OLDER than A's

  const i0 = initiates();
  const p0 = puts();
  const ra = await runBatch(a.draftDir, a.request.batchId, {});
  const rb = await runBatch(b.draftDir, b.request.batchId, {});
  assert.equal(ra.state, 'done');
  assert.equal(rb.state, 'done');
  assert.equal(initiates() - i0, 2, 'one upload per draft input — B did not reuse A\'s cached url');
  assert.equal(puts() - p0, 2);
  assert.ok(!fs.existsSync(path.join(TMP, 'cache', 'cloud-refs.json'))
    || !Object.keys(JSON.parse(fs.readFileSync(path.join(TMP, 'cache', 'cloud-refs.json'), 'utf8'))).some((k) => k.includes('i001')),
  'draft images are never written into the shared upload cache');
});

test('standalone paid batches skip image ids left by a stopped upload, even across formats', P, async () => {
  const { runCli, jsonTail } = await import('../helpers/cli.js');
  const { createDraft, readDraft } = await import('../../src/lib/cast-draft.js');
  const { draftDir } = await createDraft(STUDIO, {
    kind: 'scratch', name: 'Orchid', description: 'A painter in a green coat.', model: 'gpt-image-2.6-sunburst@fal',
  });
  const original = png.solidPng(520, 540);
  const left = path.join(draftDir, 'images/i001.png');
  const more = path.join(draftDir, 'images/i003.webp');
  fs.writeFileSync(left, original);
  fs.writeFileSync(more, 'another picture');
  const { code, stdout, stderr } = await runCli('src/cli/cast-images.js', ['--draft', draftDir, '--looks', '--count', '2'], {
    env: {
      FAL_BASE_URL: fal.baseUrl, FAL_KEY: 'fal-test', FAL_UPLOAD_MODE: 'data-uri', CAST_STUDIO_DIR: STUDIO,
      ELEMENTS_REFERENCES_DIR: path.join(TMP, 'refs'), PROFILES_DIR: path.join(TMP, 'profiles'),
    },
  });
  assert.equal(code, 0, stderr);
  const result = jsonTail(stdout);
  assert.deepEqual(result.images.map((i) => i.imageId), ['i002', 'i004']);
  assert.equal(result.submits, 2);
  assert.equal((await readDraft(draftDir)).seq.image, 4);
  assert.deepEqual(fs.readFileSync(left), original);
  assert.equal(fs.readFileSync(more, 'utf8'), 'another picture');
});

test('a queued job is refused before any POST when an output id is now occupied', P, async () => {
  const { draftDir, request } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@fal', body: { kind: 'looks', count: 2 } });
  const before = fal.requests.length;
  const original = path.join(draftDir, 'images/i002.webp');
  fs.writeFileSync(original, 'interrupted');
  await assert.rejects(runBatch(draftDir, request.batchId), (e) => e.statusCode === 409 && /i002/.test(e.message));
  assert.equal(fal.requests.length, before);
  assert.equal(fs.readFileSync(original, 'utf8'), 'interrupted');
});

test('a file arriving during a paid request stays intact and the accepted result is retrievable', P, async () => {
  const { draftDir, request } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@fal', body: { kind: 'looks', count: 1 } });
  const original = path.join(draftDir, 'images/i001.png');
  const bytes = png.solidPng(512, 512, [33, 99, 75]);
  const result = await runBatch(draftDir, request.batchId, { beforeSubmit() { fs.writeFileSync(original, bytes, { flag: 'wx' }); } });
  assert.equal(result.images[0].status, 'abandoned');
  assert.ok(result.images[0].requestId);
  assert.equal(result.submits, 1);
  assert.deepEqual(fs.readFileSync(original), bytes);
});
