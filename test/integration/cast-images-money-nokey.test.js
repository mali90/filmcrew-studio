// A.4 scenario #7, the engine half, with the keys missing FROM THE START. config.js snapshots FAL_KEY
// at its first import, so this cannot share a process with the files that set fake keys (the #7 tests
// in cast-images-money.test.js blank a key AFTER import; this is the cold-start version of the same
// claim). The upload modes are the ones that would POST first — fal storage and Segmind's
// fal-storage — so "zero requests" includes "no upload either".
//
// Proven by counting at the mocks: both start empty and must still be empty at the end.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { neutralizeDotenv } from '../helpers/env.js';
import { mkTmp } from '../helpers/tmp.js';
import { armed, pending } from '../helpers/tdd.js';
import { startFalServer } from '../helpers/fal-server.js';
import { startSegmindServer } from '../helpers/segmind-server.js';
import { PRICES, makeBatch } from '../helpers/cast-fixtures.js';

const fal = await startFalServer();
const sg = await startSegmindServer();
const { dir: TMP, cleanup } = mkTmp('cast-money-nokey');
const STUDIO = path.join(TMP, 'studio');

neutralizeDotenv();
Object.assign(process.env, {
  FAL_BASE_URL: fal.baseUrl, FAL_KEY: '', FAL_API_KEY: '', FAL_UPLOAD_MODE: 'storage',
  FAL_STORAGE_INITIATE_URL: `${fal.baseUrl}/storage/upload/initiate`, FAL_RETRY_BACKOFF_MS: '1',
  SEGMIND_BASE_URL: sg.baseUrl, SEGMIND_API_KEY: '', SEGMIND_UPLOAD_MODE: 'fal-storage', SEGMIND_RETRY_BACKOFF_MS: '1',
  CAST_IMAGE_TIMEOUT_MS: '4000', CAST_STUDIO_DIR: STUDIO, CACHE_DIR: path.join(TMP, 'cache'), IMAGE_MODEL: '', LOG_LEVEL: 'error',
});
await import('../../config.js');
const gen = await armed(() => import('../../src/lib/image-gen.js'), ['runBatch']);
const P = pending(gen, 'A1-7: src/lib/image-gen.js — no key, no request');
const { runBatch } = gen ?? {};

test.after(async () => { await fal.close(); await sg.close(); cleanup(); });

const VIEWS = { kind: 'views', heroId: 'i001', views: [{ view: 'profile' }, { view: 'full-body' }] };
const noKey = (name) => (e) => e.code === 'NO_KEY' && e.key === name && e.message.includes(name) && /Nothing was sent/.test(e.message);

/** Nothing on disk claims a run: no journal, and draft.json exactly as planned. */
function assertUntouched(draftDir, draftBytes) {
  assert.ok(!fs.existsSync(path.join(draftDir, 'batches', 'b001.journal.json')), 'no journal — the batch never started');
  assert.deepEqual(fs.readFileSync(path.join(draftDir, 'draft.json')), draftBytes);
  assert.deepEqual(fs.readdirSync(path.join(draftDir, 'images')), ['i001.png'], 'no new image');
}

test('#7 no FAL_KEY: a fal views batch (each view uploads the hero first) throws NO_KEY, and the fal mock sees ZERO requests', P, async () => {
  for (const model of ['gpt-image-2.6-sunburst@fal', 'nano-banana-3@fal']) {
    const { draftDir } = await makeBatch(STUDIO, { model, hero: true, body: VIEWS, prices: PRICES });
    const draftBytes = fs.readFileSync(path.join(draftDir, 'draft.json'));
    await assert.rejects(runBatch(draftDir, 'b001', {}), noKey('FAL_KEY'));
    assertUntouched(draftDir, draftBytes);
  }
  assert.equal(fal.requests.length, 0, 'not one request reached fal — not a submit, not a storage upload');
});

test('#7 no SEGMIND_API_KEY: Segmind looks and views batches throw NO_KEY, and the Segmind mock sees ZERO requests', P, async () => {
  for (const [model, body] of [['gpt-image-2.6-sunburst@segmind', { kind: 'looks', count: 2 }], ['nano-banana-3@segmind', VIEWS]]) {
    const { draftDir } = await makeBatch(STUDIO, { model, hero: true, body, prices: PRICES });
    const draftBytes = fs.readFileSync(path.join(draftDir, 'draft.json'));
    await assert.rejects(runBatch(draftDir, 'b001', {}), noKey('SEGMIND_API_KEY'));
    assertUntouched(draftDir, draftBytes);
  }
  assert.equal(sg.requests.length, 0);
  assert.equal(fal.requests.length, 0, 'nor at fal, whose storage Segmind would have uploaded through');
});

test('#7 a Segmind key but no FAL_KEY with SEGMIND_UPLOAD_MODE=fal-storage: a views batch is refused before the upload', P, async () => {
  const { draftDir } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@segmind', hero: true, body: VIEWS, prices: PRICES });
  const draftBytes = fs.readFileSync(path.join(draftDir, 'draft.json'));
  process.env.SEGMIND_API_KEY = 'sk-test'; // read live, as a key the setup wizard just wrote would be
  try {
    await assert.rejects(runBatch(draftDir, 'b001', {}), noKey('FAL_KEY'));
  } finally { process.env.SEGMIND_API_KEY = ''; }
  assertUntouched(draftDir, draftBytes);
  assert.equal(fal.requests.length, 0);
  assert.equal(sg.requests.length, 0);
});
