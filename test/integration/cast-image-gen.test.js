// src/lib/image-gen.js end to end against the fal and Segmind mocks: runBatch executes EXACTLY the
// immutable request file — one provider request per image, up to 4 in parallel — and records each
// image's outcome in the child's own journal. It never writes draft.json (the server is that file's
// only writer; it folds the journal in).
//
//   runBatch(draftDir, batchId, {concurrency, beforeSubmit, log}) →
//     {ok, draftId, batchId, state, images:[{imageId,status,file,requestId,estUsd,billedUsd,error}],
//      submits, estUsd, billedUsd, journal}            — also the cast-images CLI's stdout tail
//   `log(line)` receives each protocol line (the same lines the CLI prints on stderr):
//     ▶ Cast batch b001 — 2 × <model> (looks)
//     ◇ cast b001/i001 submitted <requestId>
//     ◆ cast b001/i001 done images/i001.png
//     ✕ cast b001/i001 refused|failed: <message>
//   `beforeSubmit(item, ctx)` is an optional guard (A5's spend cap builds on it): `false` means the
//     image is NOT sent (`not-sent`, zero requests for it). No guard → everything runs.
//
// The money-safety scenarios (A.4 #1–8) live in cast-images-money.test.js; this file is the happy
// paths, the wire format and the plumbing.
//
// TDD (red first, leg A1-7): src/lib/image-gen.js does not exist yet.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { neutralizeDotenv } from '../helpers/env.js';
import { mkTmp } from '../helpers/tmp.js';
import { armed, pending } from '../helpers/tdd.js';
import { startFalServer } from '../helpers/fal-server.js';
import { startSegmindServer } from '../helpers/segmind-server.js';
import { PRICES, makeBatch, planMore, readJournal, protocolLines, maxInFlight, LINE, isPng, falPosts, sgPosts, allPosts } from '../helpers/cast-fixtures.js';

const fal = await startFalServer();
const sg = await startSegmindServer();
const { dir: TMP, cleanup } = mkTmp('cast-image-gen');
const STUDIO = path.join(TMP, 'studio');

neutralizeDotenv();
Object.assign(process.env, {
  FAL_BASE_URL: fal.baseUrl, FAL_KEY: 'fal-test', FAL_API_KEY: '', FAL_UPLOAD_MODE: 'data-uri',
  FAL_MAX_RETRIES: '2', FAL_RETRY_BACKOFF_MS: '1', FAL_STORAGE_INITIATE_URL: `${fal.baseUrl}/storage/upload/initiate`,
  SEGMIND_BASE_URL: sg.baseUrl, SEGMIND_API_KEY: 'sk-test', SEGMIND_UPLOAD_MODE: 'data-uri',
  SEGMIND_MAX_RETRIES: '2', SEGMIND_RETRY_BACKOFF_MS: '1',
  CAST_IMAGE_TIMEOUT_MS: '20000', CAST_IMAGE_CONCURRENCY: '4', CAST_STUDIO_DIR: STUDIO,
  CACHE_DIR: path.join(TMP, 'cache'), IMAGE_MODEL: '', LOG_LEVEL: 'error',
});
const config = (await import('../../config.js')).default;
const gen = await armed(() => import('../../src/lib/image-gen.js'), ['runBatch', 'runImageItem']);
const deps = await armed(() => import('../../src/lib/cast-draft.js'), ['planBatch', 'foldJournals']);
const png = await armed(() => import('../helpers/png.js'), ['solidPng']);
const P = pending(gen && deps && png, 'A1-7: src/lib/image-gen.js');
const { runBatch, runImageItem } = gen ?? {};

test.after(async () => { await fal.close(); await sg.close(); cleanup(); });
test.afterEach(() => {
  for (const k of ['imageRefusal', 'imageRefusalTimes', 'imageStatusFailOnce', 'imageStatusFail', 'imageStatusPending', 'imageSubmit5xx', 'imageSubmitHang', 'imageCost', 'imageNotPng', 'imageDelayMs', 'imageShape', 'imageRateLimitTimes', 'imageDownloadStall', 'imageSubmitBodyStall', 'imageStatusStall', 'imageForeignReceipt']) delete fal.opts[k];
  for (const k of ['imageShape', 'imageNotPng', 'imageNoCost', 'cost', 'resultDelayMs', 'submitFailDetail', 'failedCost']) delete sg.opts[k];
  Object.assign(sg.opts, { rateLimitTimes: 0, statusFailOnce: false, failed: false, submitBodyStall: false, statusStall: false, resultExpired: false, resultFailed: false, submitFailTimes: 0, contentPolicy: false });
});

const GPT_T2I = 'openai/gpt-image-2.6/sunburst/text-to-image';
const NB_EDIT = 'google/nano-banana-3/edit';
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const near = (a, b, label) => assert.ok(Math.abs(a - b) < 1e-9, `${label}: ${a} ≈ ${b}`);
const dataUriBytes = (u) => Buffer.from(String(u).slice(String(u).indexOf(',') + 1), 'base64');

test('runImageItem is exported for single-image callers', P, () => {
  assert.equal(typeof runImageItem, 'function');
});

// ── fal GPT Image: t2i ──────────────────────────────────────────────────────
test('fal GPT looks: one POST per image carrying exactly the request\'s args; files, journal and summary agree', P, async () => {
  const { draftDir, draft, request } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@fal', body: { kind: 'looks', count: 2 }, prices: PRICES });
  const draftBytes = fs.readFileSync(path.join(draftDir, 'draft.json'));
  const before = falPosts(fal, GPT_T2I).length;

  const r = await runBatch(draftDir, 'b001', {});
  const posts = falPosts(fal, GPT_T2I).slice(before);
  assert.equal(posts.length, 2, 'ONE request per image');
  for (const p of posts) {
    assert.deepEqual(JSON.parse(p.body), request.items[0].args, 'the child sends exactly what the request file says');
    assert.equal(p.auth, 'Key fal-test');
  }

  assert.equal(r.ok, true);
  assert.equal(r.draftId, draft.id);
  assert.equal(r.batchId, 'b001');
  assert.equal(r.state, 'done');
  assert.equal(r.submits, 2);
  near(r.estUsd, 0.1054, 'summary estimate (from the request file)');
  assert.equal(r.billedUsd, null, 'fal returns no cost for GPT Image');
  assert.ok(fs.existsSync(path.resolve(draftDir, r.journal)), 'the journal path resolves');
  assert.deepEqual(r.images.map((x) => x.imageId).sort(), ['i001', 'i002']);
  const ids = new Set();
  for (const x of r.images) {
    assert.equal(x.status, 'done');
    assert.equal(x.file, `images/${x.imageId}.png`);
    assert.equal(x.estUsd, 0.0527);
    assert.equal(x.billedUsd, null);
    assert.equal(x.error, null);
    assert.ok(x.requestId);
    ids.add(x.requestId);
    assert.ok(isPng(fs.readFileSync(path.join(draftDir, x.file))), `${x.file} is a real PNG`);
  }
  assert.equal(ids.size, 2, 'each image has its own request id');

  const j = readJournal(draftDir, 'b001');
  assert.equal(j.v, 1);
  assert.equal(j.batchId, 'b001');
  assert.equal(j.pid, process.pid);
  assert.equal(j.state, 'done');
  assert.ok(j.startedAt && j.endedAt);
  for (const id of ['i001', 'i002']) {
    const e = j.images[id];
    assert.equal(e.status, 'done');
    assert.equal(e.submits, 1);
    assert.ok(e.requestId && e.statusUrl && e.responseUrl, 'everything a later retrieve would need');
    assert.ok(e.submittedAt && e.completedAt);
    assert.equal(e.file, `images/${id}.png`);
    assert.equal(e.sha256, sha(fs.readFileSync(path.join(draftDir, e.file))));
    assert.ok(Number.isInteger(e.width) && Number.isInteger(e.height));
  }

  assert.deepEqual(fs.readFileSync(path.join(draftDir, 'draft.json')), draftBytes, 'runBatch never writes draft.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(draftDir, 'batches', 'b001.request.json'), 'utf8')), request, '…nor the immutable request file');
  assert.deepEqual(fs.readdirSync(path.join(draftDir, 'batches')).sort(), ['b001.journal.json', 'b001.request.json'], 'no temp files');
});

// ── fal Nano Banana 3: edit ─────────────────────────────────────────────────
test('fal Nano Banana views: the hero rides as a data URI in image_urls, per-view shapes, usage.cost adopted', P, async () => {
  fal.opts.imageCost = 0.039;
  const { draftDir, request, heroBytes } = await makeBatch(STUDIO, {
    model: 'nano-banana-3@fal', hero: true, prices: PRICES,
    body: { kind: 'views', heroId: 'i001', views: [{ view: 'profile' }, { view: 'back' }] },
  });
  const before = falPosts(fal, NB_EDIT).length;
  const r = await runBatch(draftDir, request.batchId, {});
  const posts = falPosts(fal, NB_EDIT).slice(before).map((p) => JSON.parse(p.body));
  assert.equal(posts.length, 2);
  for (const body of posts) {
    assert.equal(body.image_urls.length, 1);
    assert.match(body.image_urls[0], /^data:image\/png;base64,/);
    assert.deepEqual(dataUriBytes(body.image_urls[0]), heroBytes, 'the hero, byte for byte — each view is drawn from it');
    const { image_urls: _drop, ...rest } = body;
    assert.ok(request.items.some((it) => JSON.stringify(it.args) === JSON.stringify(rest)), 'otherwise exactly the request\'s args');
  }
  assert.deepEqual(posts.map((b) => b.aspect_ratio).sort(), ['1:1', '2:3'], 'profile is square, back is portrait');
  const requestText = fs.readFileSync(path.join(draftDir, 'batches', `${request.batchId}.request.json`), 'utf8');
  assert.ok(!requestText.includes('data:image'), 'the request file holds paths, never image data');
  for (const it of request.items) {
    assert.deepEqual(it.inputs, ['images/i001.png']);
    assert.ok(!('image_urls' in it.args), 'the urls are added at run time, from `inputs`');
  }
  assert.deepEqual(JSON.parse(requestText), request, 'and runBatch left it exactly as written');
  assert.equal(r.state, 'done');
  for (const x of r.images) assert.equal(x.billedUsd, 0.039, 'fal reports what Nano Banana actually cost');
  near(r.billedUsd, 0.078, 'summary billed');
});

// ── Segmind ─────────────────────────────────────────────────────────────────
test('Segmind GPT looks: POST /v2/<slug> with the key; output downloaded WITHOUT it; metrics.cost adopted', P, async () => {
  sg.opts.cost = 0.0555;
  const { draftDir, request } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@segmind', body: { kind: 'looks', count: 2 }, prices: {} });
  const before = sg.requests.length;
  const r = await runBatch(draftDir, 'b001', {});
  const mine = sg.requests.slice(before);
  const posts = mine.filter((q) => q.method === 'POST');
  assert.equal(posts.length, 2);
  for (const p of posts) {
    assert.equal(p.path, '/v2/gpt-image-2.6-sunburst');
    assert.equal(p.apiKey, 'sk-test');
    assert.deepEqual(JSON.parse(p.body), request.items[0].args);
  }
  const downloads = mine.filter((q) => q.method === 'GET' && !q.path.startsWith('/v2/'));
  assert.equal(downloads.length, 2, 'one CDN download per image');
  for (const d of downloads) assert.equal(d.apiKey, undefined, 'Segmind\'s CDN rejects the key — it is never sent');
  assert.equal(r.state, 'done');
  assert.equal(r.estUsd, null, 'an empty price table → unknown, never 0');
  for (const x of r.images) {
    assert.equal(x.estUsd, null);
    assert.equal(x.billedUsd, 0.0555);
    assert.ok(isPng(fs.readFileSync(path.join(draftDir, x.file))));
  }
  near(r.billedUsd, 0.111, 'the billed total is what Segmind reported');
});

test('Segmind Nano Banana edit: image_urls carries the hero; PNG output and IMAGE modality are explicit', P, async () => {
  const { draftDir, request, heroBytes } = await makeBatch(STUDIO, {
    model: 'nano-banana-3@segmind', hero: true, prices: PRICES,
    body: { kind: 'edit', imageId: 'i001', instruction: 'make the apron blue' },
  });
  const before = sgPosts(sg, 'nano-banana-3').length;
  const r = await runBatch(draftDir, request.batchId, {});
  const posts = sgPosts(sg, 'nano-banana-3').slice(before).map((p) => JSON.parse(p.body));
  assert.equal(posts.length, 1);
  assert.equal(posts[0].output_format, 'png', 'Segmind defaults to jpg — png is always sent');
  assert.equal(posts[0].response_modalities, 'IMAGE');
  assert.deepEqual(dataUriBytes(posts[0].image_urls[0]), heroBytes);
  assert.ok(!('seed' in posts[0]), 'Segmind Nano Banana takes no seed');
  assert.equal(r.state, 'done');
  assert.equal(r.images[0].imageId, 'i002');
});

// ── protocol lines ──────────────────────────────────────────────────────────
test('the log callback receives the protocol lines the job manager parses', P, async () => {
  const { draftDir } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@fal', body: { kind: 'looks', count: 2 }, prices: PRICES });
  const raw = [];
  await runBatch(draftDir, 'b001', { log: (l) => raw.push(l) });
  const lines = protocolLines(raw);
  const header = lines.filter((l) => LINE.header.test(l));
  assert.equal(header.length, 1, 'one batch header');
  const [, bid, n, , kind] = header[0].match(LINE.header);
  assert.deepEqual([bid, n, kind], ['b001', '2', 'looks']);
  for (const id of ['i001', 'i002']) {
    assert.ok(lines.some((l) => LINE.submitted.test(l) && l.includes(`b001/${id} submitted`)), `${id} submitted`);
    assert.ok(lines.some((l) => l === `◆ cast b001/${id} done images/${id}.png`), `${id} done`);
  }
  assert.ok(lines.indexOf(header[0]) < lines.findIndex((l) => LINE.submitted.test(l)), 'the header comes first');
});

// ── concurrency ─────────────────────────────────────────────────────────────
test('up to 4 images in flight at once — truly parallel, never more, whatever is asked', P, async () => {
  fal.opts.imageDelayMs = 250; // results take a while, so parallel jobs overlap
  for (const [concurrency, lo, hi] of [[4, 2, 4], [99, 2, 4], [undefined, 2, 4], [1, 1, 1]]) {
    const { draftDir } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@fal', body: { kind: 'looks', count: 8 }, prices: PRICES });
    const raw = [];
    const r = await runBatch(draftDir, 'b001', { concurrency, log: (l) => raw.push(l) });
    assert.equal(r.state, 'done');
    const max = maxInFlight(raw);
    assert.ok(max >= lo && max <= hi, `concurrency ${concurrency}: ${max} in flight (want ${lo}–${hi})`);
  }
});

// ── the beforeSubmit guard ──────────────────────────────────────────────────
test('beforeSubmit: false means NOT sent — zero requests for that image, the rest run', P, async () => {
  const { draftDir } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@fal', body: { kind: 'looks', count: 3 }, prices: PRICES });
  const seen = [];
  const before = falPosts(fal, GPT_T2I).length;
  const r = await runBatch(draftDir, 'b001', {
    beforeSubmit: async (item, ctx) => {
      assert.ok(ctx && typeof ctx === 'object', 'a context object');
      seen.push(item.imageId);
      return item.imageId !== 'i002';
    },
  });
  assert.deepEqual(seen.sort(), ['i001', 'i002', 'i003'], 'asked once per image, before its submit');
  assert.equal(falPosts(fal, GPT_T2I).length - before, 2, 'the refused image never reached the provider');
  const j = readJournal(draftDir, 'b001');
  assert.equal(j.images.i002.status, 'not-sent');
  assert.equal(j.images.i002.submits ?? 0, 0);
  assert.equal(j.images.i001.status, 'done');
  assert.equal(r.submits, 2);
  assert.equal(r.state, 'partial');
});

// ── a payload that is not an image ──────────────────────────────────────────
test('a non-image download fails that image (kind download), is not re-POSTed, and leaves no file', P, async () => {
  fal.opts.imageNotPng = true;
  const { draftDir } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@fal', body: { kind: 'looks', count: 1 }, prices: PRICES });
  const before = falPosts(fal, GPT_T2I).length;
  const r = await runBatch(draftDir, 'b001', {});
  assert.equal(falPosts(fal, GPT_T2I).length - before, 1, 'one POST — the job was accepted and paid; downloading again is a GET');
  assert.equal(r.state, 'failed');
  assert.equal(r.images[0].status, 'failed');
  assert.equal(r.images[0].error.kind, 'download');
  assert.ok(r.images[0].requestId, 'the request id is kept');
  const imgs = path.join(draftDir, 'images');
  assert.deepEqual(fs.existsSync(imgs) ? fs.readdirSync(imgs) : [], [], 'no image and no temp file');
});

// ── refusing to start ───────────────────────────────────────────────────────
test('a missing or unsafe batch id is refused before ANY request', P, async () => {
  const { draftDir } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@fal', body: { kind: 'looks', count: 1 }, prices: PRICES });
  const f0 = fal.requests.length;
  const s0 = sg.requests.length;
  await assert.rejects(runBatch(draftDir, 'b009', {}));
  await assert.rejects(runBatch(draftDir, '../b001', {}));
  await assert.rejects(runBatch(path.join(draftDir, 'nope'), 'b001', {}));
  assert.equal(fal.requests.length, f0, 'zero requests at fal');
  assert.equal(sg.requests.length, s0, 'zero requests at Segmind');
});

// ── the guard runs inside the worker pool ───────────────────────────────────
test('beforeSubmit is never called by more callers than the concurrency; CAST_IMAGE_CONCURRENCY=9 is clamped to 4', P, async () => {
  for (const [concurrency, envValue, want] of [[4, undefined, 4], [1, undefined, 1], [undefined, 9, 4]]) {
    const { draftDir } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@fal', body: { kind: 'looks', count: 8 }, prices: PRICES });
    const saved = config.images.concurrency;
    if (envValue !== undefined) config.images.concurrency = envValue; // what CAST_IMAGE_CONCURRENCY=9 snapshots to
    let now = 0;
    let max = 0;
    try {
      const r = await runBatch(draftDir, 'b001', {
        concurrency,
        beforeSubmit: async () => {
          max = Math.max(max, ++now);
          await new Promise((res) => setTimeout(res, 50));
          now -= 1;
          return true;
        },
      });
      assert.equal(r.state, 'done');
      assert.equal(r.submits, 8);
    } finally { config.images.concurrency = saved; }
    assert.equal(max, want, `concurrency ${concurrency ?? `env ${envValue}`}: ${max} guards at once`);
  }
});

// ── cancelling ──────────────────────────────────────────────────────────────
test('an already-aborted signal sends NOTHING: every image not-sent, state cancelled', P, async () => {
  const { draftDir } = await makeBatch(STUDIO, { model: 'nano-banana-3@fal', hero: true, prices: PRICES, body: { kind: 'views', heroId: 'i001', views: [{ view: 'profile' }, { view: 'back' }] } });
  const ctrl = new AbortController();
  ctrl.abort();
  const f0 = fal.requests.length;
  const r = await runBatch(draftDir, 'b001', { signal: ctrl.signal });
  assert.equal(fal.requests.length, f0, 'zero requests of any kind');
  assert.equal(r.state, 'cancelled');
  assert.equal(r.submits, 0);
  for (const x of Object.values(readJournal(draftDir, 'b001').images)) {
    assert.equal(x.status, 'not-sent');
    assert.equal(x.submits, 0);
  }
});

test('cancel mid-batch: accepted images are abandoned WITH their request ids, the rest never sent; a retrieve fetches them with zero POSTs', P, async () => {
  fal.opts.imageDelayMs = 300; // accepted jobs are still working when the cancel lands
  const { draftDir } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@fal', body: { kind: 'looks', count: 4 }, prices: PRICES });
  const ctrl = new AbortController();
  const before = falPosts(fal, GPT_T2I).length;
  const r = await runBatch(draftDir, 'b001', { concurrency: 2, signal: ctrl.signal, log: (l) => { if (LINE.submitted.test(l)) ctrl.abort(); } });
  const posts = falPosts(fal, GPT_T2I).length - before;
  assert.equal(r.state, 'cancelled');
  const entries = Object.values(readJournal(draftDir, 'b001').images);
  const sent = entries.filter((x) => x.submits === 1);
  assert.ok(sent.length >= 1 && sent.length <= 2, 'only what was already in flight');
  assert.equal(posts, sent.length, 'one POST per image that reached the provider, none after the cancel');
  for (const x of sent) {
    assert.equal(x.status, 'abandoned');
    assert.ok(x.requestId && x.statusUrl && x.responseUrl, 'what "Check again" needs');
  }
  for (const x of entries.filter((e) => e.submits !== 1)) assert.equal(x.status, 'not-sent');

  delete fal.opts.imageDelayMs;
  const { request } = await planMore(draftDir, { kind: 'retrieve' }, { prices: PRICES });
  assert.equal(request.items.length, sent.length);
  const p0 = allPosts(fal).length;
  const rr = await runBatch(draftDir, request.batchId, {});
  assert.equal(allPosts(fal).length - p0, 0, 'a retrieve never POSTs');
  assert.equal(rr.state, 'done');
  assert.equal(rr.submits, 0);
});

// ── the journal is always whole ─────────────────────────────────────────────
test('onSubmit fires after the journal on disk says "submitted"; the journal parses at every moment', P, async () => {
  fal.opts.imageDelayMs = 30;
  const { draftDir } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@fal', body: { kind: 'looks', count: 4 }, prices: PRICES });
  const file = path.join(draftDir, 'batches', 'b001.journal.json');
  const seen = [];
  let reads = 0;
  let torn = null;
  const poll = setInterval(() => {
    if (!fs.existsSync(file)) return;
    try { JSON.parse(fs.readFileSync(file, 'utf8')); reads += 1; } catch (e) { torn ??= e; }
  }, 1);
  try {
    await runBatch(draftDir, 'b001', {
      onSubmit: (item, entry) => {
        const j = readJournal(draftDir, 'b001'); // throws on a half-written file
        seen.push({ id: item.imageId, onDisk: j.images[item.imageId].status, requestId: j.images[item.imageId].requestId, entry });
      },
    });
  } finally { clearInterval(poll); }
  assert.equal(torn, null, 'never a torn journal');
  assert.ok(reads > 0, 'the poller did read it');
  assert.deepEqual(seen.map((x) => x.id).sort(), ['i001', 'i002', 'i003', 'i004']);
  for (const x of seen) {
    assert.equal(x.onDisk, 'submitted');
    assert.equal(x.requestId, x.entry.requestId);
    assert.equal(x.entry.submits, 1);
  }
});

// ── result shapes (tech-design A.7: unverified until the live pass) ─────────
test('every result shape the downloader reads lands a real PNG — fal and Segmind', P, async () => {
  for (const shape of ['images', 'image', 'output-string', 'output-array', 'url', 'data-uri']) {
    fal.opts.imageShape = shape;
    const { draftDir } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@fal', body: { kind: 'looks', count: 1 }, prices: PRICES });
    const r = await runBatch(draftDir, 'b001', {});
    assert.equal(r.state, 'done', `fal ${shape}`);
    const x = readJournal(draftDir, 'b001').images.i001;
    assert.ok(isPng(fs.readFileSync(path.join(draftDir, x.file))), `fal ${shape}: a PNG`);
    assert.deepEqual([x.width, x.height], [1024, 1024], `fal ${shape}: its size`);
  }
  for (const shape of [undefined, 'output-array', 'images', 'data-uri']) {
    sg.opts.imageShape = shape;
    const { draftDir } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@segmind', body: { kind: 'views', heroId: 'i001', views: [{ view: 'full-body' }] }, hero: true, prices: PRICES });
    const r = await runBatch(draftDir, 'b001', {});
    assert.equal(r.state, 'done', `Segmind ${shape ?? 'output'}`);
    const x = readJournal(draftDir, 'b001').images.i002;
    assert.ok(isPng(fs.readFileSync(path.join(draftDir, x.file))), `Segmind ${shape ?? 'output'}: a PNG`);
    assert.deepEqual([x.width, x.height], [1024, 1536], `Segmind ${shape ?? 'output'}: a full-body view is portrait`);
  }
});

test('Segmind: a non-image download fails the image with no file; no metrics.cost → billedUsd null (never 0)', P, async () => {
  sg.opts.imageNotPng = true;
  const a = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@segmind', body: { kind: 'looks', count: 1 }, prices: PRICES });
  const s0 = sgPosts(sg, 'gpt-image-2.6-sunburst').length;
  const ra = await runBatch(a.draftDir, 'b001', {});
  assert.equal(sgPosts(sg, 'gpt-image-2.6-sunburst').length - s0, 1);
  assert.equal(ra.images[0].status, 'failed');
  assert.equal(ra.images[0].error.kind, 'download');
  assert.ok(ra.images[0].requestId);
  assert.deepEqual(fs.readdirSync(path.join(a.draftDir, 'images')), []);

  delete sg.opts.imageNotPng;
  sg.opts.imageNoCost = true;
  const b = await makeBatch(STUDIO, { model: 'nano-banana-3@segmind', body: { kind: 'looks', count: 1 }, prices: PRICES });
  const rb = await runBatch(b.draftDir, 'b001', {});
  assert.equal(rb.state, 'done');
  assert.equal(rb.images[0].billedUsd, null);
  assert.equal(rb.billedUsd, null);
});

test('Segmind: a FAILED job is final (validation, one submit, request id kept); a status blip is absorbed by GET retries', P, async () => {
  sg.opts.failed = true;
  const a = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@segmind', body: { kind: 'looks', count: 1 }, prices: PRICES });
  const ra = await runBatch(a.draftDir, 'b001', {});
  const x = readJournal(a.draftDir, 'b001').images.i001;
  assert.equal(x.status, 'failed');
  assert.equal(x.error.kind, 'validation');
  assert.equal(x.submits, 1, 'it was accepted, so it may bill');
  assert.ok(x.requestId);
  assert.equal(ra.state, 'failed');

  sg.opts.failed = false;
  sg.opts.statusFailOnce = true;
  const b = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@segmind', body: { kind: 'looks', count: 1 }, prices: PRICES });
  const s0 = sgPosts(sg, 'gpt-image-2.6-sunburst').length;
  const rb = await runBatch(b.draftDir, 'b001', {});
  assert.equal(rb.state, 'done');
  assert.equal(sgPosts(sg, 'gpt-image-2.6-sunburst').length - s0, 1);
});

// segmind.js is used unchanged, so image-gen reads "rejected", "expired" and the refusal detail from
// its sentences. Each branch runs the real segmind.js here, so a reworded message fails this test.
test('Segmind: a provable rejection is not billed; an expired record is final; a refusal is worded for an image', P, async () => {
  for (const knob of ['validationFail', 'insufficientCredits', 'unknownSlug', 'authFail']) {
    sg.opts[knob] = true;
    try {
      const { draftDir } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@segmind', body: { kind: 'looks', count: 1 }, prices: PRICES });
      const p0 = sgPosts(sg, 'gpt-image-2.6-sunburst').length;
      const q0 = sg.queued.length;
      await runBatch(draftDir, 'b001', {});
      assert.equal(sgPosts(sg, 'gpt-image-2.6-sunburst').length - p0, 1, `${knob}: one POST, never re-sent`);
      assert.equal(sg.queued.length - q0, 0, `${knob}: nothing was queued`);
      const x = readJournal(draftDir, 'b001').images.i001;
      assert.equal(x.status, 'failed', knob);
      assert.equal(x.error.kind, 'validation', `${knob}: an answer, not "may be billed"`);
      assert.equal(x.submits, 0, `${knob}: a rejected submit is not counted as possibly billed`);
    } finally { sg.opts[knob] = false; }
  }

  sg.opts.expired = true;
  try {
    const { draftDir } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@segmind', body: { kind: 'looks', count: 1 }, prices: PRICES });
    await runBatch(draftDir, 'b001', {});
    const x = readJournal(draftDir, 'b001').images.i001;
    assert.equal(x.status, 'failed', 'asking again would get the same 404, so it is not left for "Check again"');
    assert.equal(x.submits, 1);
    assert.ok(x.requestId);
  } finally { sg.opts.expired = false; }

  sg.opts.contentPolicy = true;
  try {
    const { draftDir } = await makeBatch(STUDIO, { model: 'nano-banana-3@segmind', body: { kind: 'looks', count: 1 }, prices: PRICES });
    await runBatch(draftDir, 'b001', {});
    const x = readJournal(draftDir, 'b001').images.i001;
    assert.equal(x.status, 'refused');
    assert.match(x.error.message, /generated image/);
    assert.match(x.error.message, /content_policy_violation/);
    assert.doesNotMatch(x.error.message, /video/i, 'the render wording does not leak into an image refusal');

    const said = 'This image was withheld by our safety system, because it may show a real person or a protected character.';
    sg.opts.contentPolicy = said;
    const b = await makeBatch(STUDIO, { model: 'nano-banana-3@segmind', body: { kind: 'looks', count: 1 }, prices: PRICES });
    await runBatch(b.draftDir, 'b001', {});
    const { error } = readJournal(b.draftDir, 'b001').images.i001;
    assert.ok(error.message.includes(`"msg":"${said}"`), `its reason, whole — the render wording keeps 160 characters: ${error.message}`);
  } finally { sg.opts.contentPolicy = false; }
});

test('a 429 is a rejection: the submit is resent, the image counts ONE submit, and only one job exists', P, async () => {
  fal.opts.imageRateLimitTimes = 1;
  const { draftDir } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@fal', body: { kind: 'looks', count: 1 }, prices: PRICES });
  const p0 = falPosts(fal, GPT_T2I).length;
  const j0 = fal.imageJobs.length;
  const r = await runBatch(draftDir, 'b001', {});
  assert.equal(falPosts(fal, GPT_T2I).length - p0, 2, 'the 429 and the accepted retry');
  assert.equal(fal.imageJobs.length - j0, 1, 'one job — the 429 queued nothing');
  assert.equal(r.state, 'done');
  assert.equal(r.submits, 1);
});

test('a batch that already ran is refused before ANY request — running it again would buy its images twice', P, async () => {
  const { draftDir } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@fal', body: { kind: 'looks', count: 1 }, prices: PRICES });
  await runBatch(draftDir, 'b001', {});
  const journal = fs.readFileSync(path.join(draftDir, 'batches', 'b001.journal.json'));
  const f0 = fal.requests.length;
  await assert.rejects(runBatch(draftDir, 'b001', {}), (e) => e.statusCode === 409 && /already run/.test(e.message));
  assert.equal(fal.requests.length, f0);
  assert.deepEqual(fs.readFileSync(path.join(draftDir, 'batches', 'b001.journal.json')), journal, 'the first run\'s journal is untouched');
});

test('two runs of ONE batch started together: exactly one runs, the other is refused — one POST per image, not two', P, async () => {
  const { draftDir } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@fal', body: { kind: 'looks', count: 2 }, prices: PRICES });
  const p0 = falPosts(fal, GPT_T2I).length;
  const results = await Promise.allSettled([runBatch(draftDir, 'b001', {}), runBatch(draftDir, 'b001', {})]);
  assert.deepEqual(results.map((x) => x.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(results.find((x) => x.status === 'rejected').reason.statusCode, 409);
  assert.equal(results.find((x) => x.status === 'fulfilled').value.state, 'done');
  assert.equal(falPosts(fal, GPT_T2I).length - p0, 2);
  assert.deepEqual(fs.readdirSync(path.join(draftDir, 'batches')).sort(), ['b001.journal.json', 'b001.request.json'], 'no claim temp files left behind');
});

// A filesystem without hard links (FAT/exFAT, some network mounts) cannot make the claim both
// exclusive and whole. Rather than a weaker claim that two runs could both pass (each buying the
// whole batch) or a crash could leave half-written, the batch is refused before any request.
test('two runs of ONE batch on a filesystem WITHOUT hard links: neither runs — ZERO requests, no journal', P, async () => {
  const { draftDir } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@fal', body: { kind: 'looks', count: 2 }, prices: PRICES });
  const f0 = fal.requests.length;
  const realLink = fs.promises.link;
  let links = 0;
  fs.promises.link = async () => { links += 1; throw Object.assign(new Error('operation not supported'), { code: 'ENOTSUP' }); };
  let results;
  try {
    results = await Promise.allSettled([runBatch(draftDir, 'b001', {}), runBatch(draftDir, 'b001', {})]);
  } finally { fs.promises.link = realLink; }
  assert.equal(links, 2, 'both runs reached the claim');
  for (const r of results) {
    assert.equal(r.status, 'rejected');
    assert.equal(r.reason.code, 'ENOLINKS');
    assert.match(r.reason.message, /hard links/);
  }
  assert.equal(fal.requests.length - f0, 0, 'zero requests — not even an upload');
  assert.deepEqual(fs.readdirSync(path.join(draftDir, 'batches')), ['b001.request.json'], 'no journal and no temp file');
});

test('a journal that exists but is empty (a claim still being written) reads as CLAIMED: runBatch refuses with ZERO requests, a fold leaves the batch alone', P, async () => {
  const { draftDir } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@fal', body: { kind: 'looks', count: 1 }, prices: PRICES });
  const journal = path.join(draftDir, 'batches', 'b001.journal.json');
  for (const partial of ['', '{\n  "v": 1,\n  "batchId": "b0']) {
    fs.writeFileSync(journal, partial);
    const f0 = fal.requests.length;
    await assert.rejects(runBatch(draftDir, 'b001', {}), (e) => e.statusCode === 409, JSON.stringify(partial));
    assert.equal(fal.requests.length, f0, 'zero requests');
    assert.equal(fs.readFileSync(journal, 'utf8'), partial, 'the claim is left as it is');
    const folded = await deps.foldJournals(await deps.readDraft(draftDir), draftDir, { isAlive: () => false });
    const b = folded.batches.find((x) => x.id === 'b001');
    assert.equal(b.state, 'queued', 'not settled from a journal nobody can read yet');
    assert.equal(folded.images.find((x) => x.id === 'i001').status, 'pending', 'never read as "not sent"');
    assert.equal(folded.ledger.filter((x) => x.batchId === 'b001').length, 0, 'no ledger row for a batch that has not ended');
  }
});

// ── the journal leads the POST ──────────────────────────────────────────────
test('the journal says "submitted" (submits 1, no request id yet) BEFORE the POST reaches the provider', P, async () => {
  fal.opts.imageSubmitHang = true; // the POST arrives and is never answered: a kill now must not read as "not sent"
  const { draftDir } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@fal', body: { kind: 'looks', count: 1 }, prices: PRICES });
  const j0 = fal.imageJobs.length;
  let seen = null;
  const watch = setInterval(() => {
    if (seen || fal.imageJobs.length === j0) return;
    seen = readJournal(draftDir, 'b001').images.i001; // the provider has the POST: what does the disk say?
  }, 2);
  let r;
  try {
    r = await runBatch(draftDir, 'b001', { requestTimeoutMs: 400 });
  } finally { clearInterval(watch); }
  assert.ok(seen, 'the mock received the POST while the batch ran');
  assert.equal(seen.status, 'submitted');
  assert.equal(seen.submits, 1, 'counted as possibly billed before it left');
  assert.equal(seen.requestId, null, 'no request id yet');
  assert.ok(seen.submittedAt);
  assert.equal(r.images[0].status, 'failed');
  assert.equal(r.images[0].error.kind, 'ambiguous');
});

test('a journal that cannot record the submit first holds the image back — ZERO POSTs — and the run still returns its outcomes (ok:false)', P, async (t) => {
  if (process.getuid?.() === 0) return t.skip('root ignores directory permissions');
  const { draftDir } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@fal', body: { kind: 'looks', count: 2 }, prices: PRICES });
  const batches = path.join(draftDir, 'batches');
  const before = falPosts(fal, GPT_T2I).length;
  let r;
  try {
    r = await runBatch(draftDir, 'b001', { beforeSubmit: () => { fs.chmodSync(batches, 0o555); return true; } });
  } finally { fs.chmodSync(batches, 0o755); }
  assert.equal(falPosts(fal, GPT_T2I).length - before, 0, 'nothing is sent that the journal could not record');
  assert.equal(r.ok, false, 'the final journal write failed too — reported, not thrown');
  assert.match(r.journalError, /journal could not be written/);
  assert.equal(r.submits, 0);
  for (const x of r.images) {
    assert.equal(x.status, 'not-sent');
    assert.match(x.error.message, /no charge/);
  }
});

test('the LAST journal write failing after paid submits returns ok:false with journalError — never a throw', P, async (t) => {
  if (process.getuid?.() === 0) return t.skip('root ignores directory permissions');
  const { draftDir } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@fal', body: { kind: 'looks', count: 1 }, prices: PRICES });
  const batches = path.join(draftDir, 'batches');
  const before = falPosts(fal, GPT_T2I).length;
  let r;
  try {
    // ◆ is emitted after the image's own outcome is on disk; only the batch's final write is left.
    r = await runBatch(draftDir, 'b001', { log: (l) => { if (l.startsWith('◆ ')) fs.chmodSync(batches, 0o555); } });
  } finally { fs.chmodSync(batches, 0o755); }
  assert.equal(falPosts(fal, GPT_T2I).length - before, 1);
  assert.equal(r.ok, false);
  assert.match(r.journalError, /do not run this batch again/i);
  assert.equal(r.state, 'done');
  assert.equal(r.submits, 1, 'the paid submit is in the result');
  assert.equal(r.images[0].status, 'done');
  assert.equal(readJournal(draftDir, 'b001').images.i001.status, 'done', 'the image\'s own outcome did land');
});

// ── cancel stops the polling, not just the waiting ──────────────────────────
test('a cancel while accepted jobs are still working: abandoned with request ids, and the provider is not polled again', P, async () => {
  fal.opts.imageStatusPending = true;
  const { draftDir } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@fal', body: { kind: 'looks', count: 2 }, prices: PRICES });
  const ctrl = new AbortController();
  let submitted = 0;
  const t0 = Date.now();
  const r = await runBatch(draftDir, 'b001', {
    signal: ctrl.signal, intervalMs: 50,
    log: (l) => { if (LINE.submitted.test(l) && ++submitted === 2) setTimeout(() => ctrl.abort(), 120); },
  });
  assert.ok(Date.now() - t0 < 5000, 'returned at the cancel, not at the 20 s image timeout');
  assert.equal(r.state, 'cancelled');
  for (const x of r.images) {
    assert.equal(x.status, 'abandoned');
    assert.ok(x.requestId);
  }
  const statusGets = () => fal.requests.filter((q) => q.method === 'GET' && q.path.startsWith('/img/st/')).length;
  const n = statusGets();
  await new Promise((res) => setTimeout(res, 400)); // eight poll intervals
  assert.equal(statusGets(), n, 'no status GET after runBatch returned');
});

// ── retrieve never sends a key off the provider's own host ──────────────────
test('a retrieve whose stored statusUrl points elsewhere is refused before ANY request — the key never leaves', P, async () => {
  const foreign = [];
  const evil = http.createServer((req, res) => { foreign.push({ path: req.url, auth: req.headers.authorization }); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"status":"COMPLETED"}'); });
  await new Promise((res) => evil.listen(0, '127.0.0.1', res));
  try {
    fal.opts.imageStatusFail = true;
    const { draftDir } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@fal', body: { kind: 'looks', count: 1 }, prices: PRICES });
    await runBatch(draftDir, 'b001', {});
    delete fal.opts.imageStatusFail;
    const folded = await deps.foldJournals(await deps.readDraft(draftDir), draftDir, { isAlive: () => false });
    // A tampered (or corrupted) draft: the image's status url now names another host.
    const evilUrl = `http://127.0.0.1:${evil.address().port}/steal`;
    folded.images[0].provenance.statusUrl = evilUrl;
    await deps.writeDraft(draftDir, folded);
    const { request } = await planMore(draftDir, { kind: 'retrieve', imageId: 'i001' }, { prices: PRICES, fold: false });
    assert.equal(request.items[0].statusUrl, evilUrl);

    const f0 = fal.requests.length;
    await assert.rejects(runBatch(draftDir, request.batchId, {}), (e) => e.statusCode === 400 && /own host/.test(e.message));
    assert.equal(foreign.length, 0, 'the foreign host received nothing — no key');
    assert.equal(fal.requests.length, f0, 'and nothing was sent to fal either');
  } finally { await new Promise((res) => evil.close(res)); }
});

// ── result shapes Segmind may use (A.7) ─────────────────────────────────────
test('Segmind: a bare base64 output lands as a PNG; a string no reader understands is abandoned (retrievable), never final', P, async () => {
  sg.opts.imageShape = 'base64';
  const a = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@segmind', body: { kind: 'looks', count: 1 }, prices: PRICES });
  const ra = await runBatch(a.draftDir, 'b001', {});
  assert.equal(ra.state, 'done');
  assert.ok(isPng(fs.readFileSync(path.join(a.draftDir, ra.images[0].file))));

  sg.opts.imageShape = 'not-a-url';
  const b = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@segmind', body: { kind: 'looks', count: 1 }, prices: PRICES });
  const s0 = sgPosts(sg, 'gpt-image-2.6-sunburst').length;
  const rb = await runBatch(b.draftDir, 'b001', {});
  assert.equal(sgPosts(sg, 'gpt-image-2.6-sunburst').length - s0, 1);
  assert.equal(rb.images[0].status, 'abandoned', 'paid, and not provably unreadable: kept for "Check again"');
  assert.equal(rb.images[0].error.kind, 'download');
  assert.ok(rb.images[0].requestId);

  delete sg.opts.imageShape; // the reader (here: the mock) now serves a shape we read
  const { request } = await planMore(b.draftDir, { kind: 'retrieve', imageId: 'i001' }, { prices: PRICES });
  const p0 = allPosts(sg).length;
  const rr = await runBatch(b.draftDir, request.batchId, {});
  assert.equal(allPosts(sg).length - p0, 0, 'a retrieve never POSTs');
  assert.equal(rr.state, 'done');
});

// ── the request file is executed as written — so a bad one is not executed at all ──
// It is exclusive-create, but still a plain file on disk. An input outside the draft would upload a
// local file to a provider; an endpoint with a scheme or '..' would send the key somewhere else; a
// repeated id would buy one image twice. Each is refused before ANY request (uploads included), and
// no journal is claimed, so the batch reads as never started.
test('a tampered request file is refused before ANY request — inputs outside the draft, foreign endpoints, repeats, mixed providers', P, async () => {
  const tamper = {
    'an input outside the draft': (r) => { r.items[0].inputs = ['../../../../etc/passwd']; },
    'an absolute input path': (r) => { r.items[0].inputs = [path.join(TMP, 'secret.png')]; },
    'an input climbing out through images/': (r) => { r.items[0].inputs = ['images/../draft.json']; },
    'a draft file that is not an image': (r) => { r.items[0].inputs = ['draft.json']; },
    'an endpoint with a scheme': (r) => { r.items[0].target = 'https://evil.example/steal'; },
    'an endpoint that climbs': (r) => { r.items[0].target = 'google/../../storage/upload/initiate'; },
    'an edit without its reference image': (r) => { r.items[0].inputs = []; },
    'a repeated image id (one image bought twice)': (r) => { r.items.push(structuredClone(r.items[0])); },
    'an item on another provider': (r) => { r.items[0].provider = 'segmind'; },
    'an unknown provider': (r) => { r.provider = 'openai'; },
    'an unknown mode': (r) => { r.items[0].mode = 'video'; },
    'args that are not an object': (r) => { r.items[0].args = ['prompt']; },
    'a paid item relabelled as a retrieve': (r) => { r.kind = 'retrieve'; },
    'a retrieve with no request id': (r) => { r.kind = 'retrieve'; r.items[0] = { imageId: r.items[0].imageId, mode: 'retrieve', target: r.items[0].target }; },
    'another batch\'s request': (r) => { r.batchId = 'b002'; },
    'a newer request version': (r) => { r.v = 2; },
    'no images at all': (r) => { r.items = []; },
    'more than one image per request (billed for all, recorded as one)': (r) => { r.items[0].args.num_images = 4; },
    'another model\'s endpoint': (r) => { r.items[0].target = 'openai/gpt-image-2.6/sunburst/edit'; },
  };
  for (const [what, edit] of Object.entries(tamper)) {
    const { draftDir, request } = await makeBatch(STUDIO, { model: 'nano-banana-3@fal', hero: true, body: { kind: 'views', heroId: 'i001', views: [{ view: 'profile' }] }, prices: PRICES });
    const bad = structuredClone(request);
    edit(bad);
    fs.writeFileSync(path.join(draftDir, 'batches', 'b001.request.json'), JSON.stringify(bad));
    const f0 = fal.requests.length;
    const s0 = sg.requests.length;
    await assert.rejects(runBatch(draftDir, 'b001', {}), (e) => e.statusCode === 400 && /refusing to run it/.test(e.message), what);
    assert.equal(fal.requests.length - f0, 0, `${what}: zero requests at fal — not even an upload`);
    assert.equal(sg.requests.length - s0, 0, `${what}: zero requests at Segmind`);
    assert.equal(fs.existsSync(path.join(draftDir, 'batches', 'b001.journal.json')), false, `${what}: no journal claimed`);
  }
});

// ── the A.3 data contracts the server folds (leg A2) ────────────────────────
test('the request file and the journal carry exactly the A.3 keys — top level, per item, per image', P, async () => {
  const { draftDir, request } = await makeBatch(STUDIO, { model: 'nano-banana-3@fal', hero: true, body: { kind: 'views', heroId: 'i001', views: [{ view: 'profile' }, { view: 'full-body' }] }, prices: PRICES });
  const keys = (o) => Object.keys(o).sort();
  assert.deepEqual(keys(request), ['batchId', 'createdAt', 'draftId', 'estUsd', 'family', 'items', 'kind', 'model', 'provider', 'v']);
  for (const it of request.items) {
    assert.deepEqual(keys(it), ['args', 'estUsd', 'imageId', 'inputArg', 'inputs', 'mode', 'parentId', 'role', 'shape', 'target', 'view'], it.imageId);
    assert.ok(!('image_urls' in it.args), `${it.imageId}: no image data in the work order`);
  }
  const r = await runBatch(draftDir, 'b001', { log: () => {} });
  assert.equal(r.state, 'done');
  const j = readJournal(draftDir, 'b001');
  assert.deepEqual(keys(j),['batchId', 'endedAt', 'images', 'pid', 'startedAt', 'state', 'v']);
  assert.deepEqual(keys(j.images), request.items.map((it) => it.imageId).sort(), 'one entry per requested image, nothing else');
  for (const [id, e] of Object.entries(j.images)) {
    assert.deepEqual(keys(e), ['billedUsd', 'completedAt', 'error', 'file', 'height', 'requestId', 'responseUrl', 'seed', 'sha256', 'status', 'statusUrl', 'submits', 'submittedAt', 'width'], id);
  }
  assert.deepEqual([j.images.i002.width, j.images.i002.height], [1024, 1024], 'profile is square');
  assert.deepEqual([j.images.i003.width, j.images.i003.height], [1024, 1536], 'full-body is portrait');
});

test('a batch whose draft was saved or discarded after it was quoted is refused before ANY request', P, async () => {
  for (const status of ['discarded', 'committed', 'committing']) {
    const { draftDir, draft } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@fal', body: { kind: 'looks', count: 1 }, prices: PRICES });
    await deps.writeDraft(draftDir, { ...draft, status });
    const f0 = fal.requests.length;
    await assert.rejects(runBatch(draftDir, 'b001', {}), (e) => e.statusCode === 409 && new RegExp(`draft is ${status}`).test(e.message), status);
    assert.equal(fal.requests.length, f0, `${status}: zero requests`);
    assert.equal(fs.existsSync(path.join(draftDir, 'batches', 'b001.journal.json')), false, `${status}: no journal claimed`);
  }
});

// ── the manifest decides whether a request may still run ────────────────────
// The request file is only the work order. A batch cancelled (or folded as interrupted) before its
// process ever started, a batch the manifest never recorded, and a draft whose manifest is gone or
// belongs to another draft must all buy nothing — whatever a late `--batch` invocation is told.
test('a batch draft.json does not list as queued is refused before ANY request, with nothing written', P, async () => {
  const at = new Date().toISOString();
  const cases = {
    'no draft.json at all': ({ draftDir }) => fs.rmSync(path.join(draftDir, 'draft.json')),
    'an unreadable draft.json': ({ draftDir }) => fs.writeFileSync(path.join(draftDir, 'draft.json'), '{"v":1,'),
    'a batch draft.json never listed': async ({ draftDir, draft }) => deps.writeDraft(draftDir, { ...draft, batches: [], images: [] }),
    'a request for another draft': ({ draftDir, request }) => fs.writeFileSync(path.join(draftDir, 'batches', 'b001.request.json'), JSON.stringify({ ...request, draftId: '20990101-000000-abcd' })),
    ...Object.fromEntries(['cancelled', 'interrupted', 'failed', 'done', 'partial', 'running'].map((state) => [
      `a batch that is ${state}`,
      async ({ draftDir, draft }) => deps.writeDraft(draftDir, { ...draft, batches: draft.batches.map((b) => ({ ...b, state, endedAt: state === 'running' ? null : at })) }),
    ])),
  };
  for (const [what, arrange] of Object.entries(cases)) {
    const made = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@fal', body: { kind: 'looks', count: 1 }, prices: PRICES });
    await arrange(made);
    const { draftDir } = made;
    const snap = () => Object.fromEntries(['draft.json', 'batches/b001.request.json'].map((f) => [f, fs.existsSync(path.join(draftDir, f)) ? fs.readFileSync(path.join(draftDir, f), 'utf8') : null]));
    const before = snap();
    const f0 = fal.requests.length;
    await assert.rejects(runBatch(draftDir, 'b001', {}), (e) => e.statusCode === 409 && /nothing was sent/.test(e.message), what);
    assert.equal(fal.requests.length - f0, 0, `${what}: zero requests`);
    assert.equal(fs.existsSync(path.join(draftDir, 'batches', 'b001.journal.json')), false, `${what}: no journal claimed`);
    assert.deepEqual(snap(), before, `${what}: nothing written`);
    assert.deepEqual(fs.readdirSync(path.join(draftDir, 'images')), [], `${what}: no image`);
  }
});

// ── a retrieve reads each image's receipt by the model that made it ─────────
test('a retrieve over two models on one provider: the Nano Banana image adopts its reported cost, the GPT Image one does not', P, async () => {
  fal.opts.imageStatusPending = true; // both jobs are accepted, then outlast their (short) deadline
  const slow = { timeoutMs: 150, intervalMs: 20 };
  const { draftDir } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@fal', body: { kind: 'looks', count: 1 }, prices: PRICES });
  await runBatch(draftDir, 'b001', slow);
  const d = await deps.foldJournals(await deps.readDraft(draftDir), draftDir, { isAlive: () => false });
  await deps.writeDraft(draftDir, { ...d, model: 'nano-banana-3@fal' }); // the draft switched models
  const { request: second } = await planMore(draftDir, { kind: 'looks', count: 1 }, { prices: PRICES });
  await runBatch(draftDir, second.batchId, slow);
  delete fal.opts.imageStatusPending;

  fal.opts.imageCost = 0.0414;
  const { request } = await planMore(draftDir, { kind: 'retrieve', imageIds: ['i001', 'i002'] }, { prices: PRICES });
  assert.equal(request.model, 'gpt-image-2.6-sunburst@fal', 'the batch is labelled with the first image\'s model');
  assert.deepEqual(request.items.map((it) => it.model), ['gpt-image-2.6-sunburst@fal', 'nano-banana-3@fal']);
  const p0 = allPosts(fal).length;
  const r = await runBatch(draftDir, request.batchId, {});
  assert.equal(allPosts(fal).length - p0, 0, 'GETs only');
  assert.equal(r.state, 'done');
  const by = Object.fromEntries(r.images.map((x) => [x.imageId, x]));
  assert.equal(by.i001.billedUsd, null, 'GPT Image on fal is not known to report its bill: ignored');
  assert.equal(by.i002.billedUsd, 0.0414, 'Nano Banana reports its bill: adopted, though the batch is labelled GPT');
});

// ── a download is bounded through its last byte ─────────────────────────────
test('a CDN that sends headers and then stalls: the image ends abandoned (retrievable) at the deadline, and a retrieve fetches it with zero POSTs', P, async () => {
  fal.opts.imageDownloadStall = true;
  const { draftDir } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@fal', body: { kind: 'looks', count: 1 }, prices: PRICES });
  const p0 = falPosts(fal, GPT_T2I).length;
  const t0 = Date.now();
  const r = await runBatch(draftDir, 'b001', { timeoutMs: 600 });
  assert.ok(Date.now() - t0 < 5000, `bounded by the image deadline (${Date.now() - t0} ms)`);
  assert.equal(falPosts(fal, GPT_T2I).length - p0, 1);
  const x = r.images[0];
  assert.equal(x.status, 'abandoned', 'paid and unread — kept for "Check again", never final');
  assert.equal(x.error.kind, 'download');
  assert.ok(x.requestId);
  assert.deepEqual(fs.readdirSync(path.join(draftDir, 'images')), [], 'no half image on disk');

  delete fal.opts.imageDownloadStall;
  const { request } = await planMore(draftDir, { kind: 'retrieve', imageId: 'i001' }, { prices: PRICES });
  const q0 = allPosts(fal).length;
  const rr = await runBatch(draftDir, request.batchId, {});
  assert.equal(allPosts(fal).length - q0, 0, 'a retrieve never POSTs');
  assert.equal(rr.state, 'done');
  assert.ok(isPng(fs.readFileSync(path.join(draftDir, rr.images[0].file))));
});

test('a cancel during a stalled download stops it at once: abandoned with its request id, no file', P, async () => {
  fal.opts.imageDownloadStall = true;
  const { draftDir } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@fal', body: { kind: 'looks', count: 1 }, prices: PRICES });
  const ctrl = new AbortController();
  const dl = () => fal.requests.filter((q) => q.method === 'GET' && q.path.startsWith('/img/dl/')).length;
  const d0 = dl();
  const watch = setInterval(() => { if (dl() > d0) setTimeout(() => ctrl.abort(), 100); }, 5);
  const t0 = Date.now();
  let r;
  try {
    r = await runBatch(draftDir, 'b001', { signal: ctrl.signal }); // the image deadline here is 20 s
  } finally { clearInterval(watch); }
  assert.ok(Date.now() - t0 < 5000, `returned at the cancel, not at the 20 s deadline (${Date.now() - t0} ms)`);
  assert.equal(r.images[0].status, 'abandoned');
  assert.ok(r.images[0].requestId);
  assert.deepEqual(fs.readdirSync(path.join(draftDir, 'images')), []);
});

// ── queue answers that stall after their headers ────────────────────────────
// fetchRetry's timer ends with the headers; these calls hold it through the body. A submit cut off
// that way MAY have been queued (one POST, ambiguous, never resent); a status read cut off leaves
// the accepted image abandoned at its deadline — and the run returns either way.
test('a submit whose answer stalls after its headers: ONE POST, ambiguous, bounded — fal and Segmind', P, async () => {
  for (const [model, arm, posts] of [
    ['gpt-image-2.6-sunburst@fal', () => { fal.opts.imageSubmitBodyStall = true; }, () => falPosts(fal, GPT_T2I).length],
    ['gpt-image-2.6-sunburst@segmind', () => { sg.opts.submitBodyStall = true; }, () => sgPosts(sg, 'gpt-image-2.6-sunburst').length],
  ]) {
    const { draftDir } = await makeBatch(STUDIO, { model, body: { kind: 'looks', count: 1 }, prices: PRICES });
    arm();
    const p0 = posts();
    const t0 = Date.now();
    const r = await runBatch(draftDir, 'b001', { requestTimeoutMs: 300 });
    assert.ok(Date.now() - t0 < 5000, `${model}: bounded by the request timeout (${Date.now() - t0} ms)`);
    assert.equal(posts() - p0, 1, `${model}: never resent`);
    const x = r.images[0];
    assert.equal(x.status, 'failed', model);
    assert.equal(x.error.kind, 'ambiguous', `${model}: it may have been queued`);
    assert.equal(readJournal(draftDir, 'b001').images.i001.submits, 1, `${model}: counted as possibly billed`);
  }
});

test('a status poll whose answer stalls after its headers: the accepted image is abandoned at its deadline — fal and Segmind', P, async () => {
  for (const [model, arm] of [
    ['gpt-image-2.6-sunburst@fal', () => { fal.opts.imageStatusStall = true; }],
    ['gpt-image-2.6-sunburst@segmind', () => { sg.opts.statusStall = true; }],
  ]) {
    const { draftDir } = await makeBatch(STUDIO, { model, body: { kind: 'looks', count: 1 }, prices: PRICES });
    arm();
    const t0 = Date.now();
    const r = await runBatch(draftDir, 'b001', { timeoutMs: 300, intervalMs: 20 });
    assert.ok(Date.now() - t0 < 10000, `${model}: bounded by the image deadline (${Date.now() - t0} ms)`);
    assert.equal(r.images[0].status, 'abandoned', `${model}: paid and unread — retrievable`);
    assert.ok(r.images[0].requestId, model);
  }
});

// ── Segmind: what a result we cannot read is, and what it already cost ──────
test('Segmind: a finished result in a shape nobody reads is abandoned (retrievable), never "refused" — and a retrieve fetches it', P, async () => {
  sg.opts.imageShape = 'unrecognised';
  const { draftDir } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@segmind', body: { kind: 'looks', count: 1 }, prices: PRICES });
  const r = await runBatch(draftDir, 'b001', {});
  assert.equal(r.images[0].status, 'abandoned', 'not the provider\'s refusal: a shape we cannot read yet');
  assert.equal(r.images[0].error.kind, 'download');
  assert.ok(r.images[0].requestId);

  delete sg.opts.imageShape;
  const { request } = await planMore(draftDir, { kind: 'retrieve', imageId: 'i001' }, { prices: PRICES });
  const p0 = allPosts(sg).length;
  const rr = await runBatch(draftDir, request.batchId, {});
  assert.equal(allPosts(sg).length - p0, 0, 'GETs only');
  assert.equal(rr.state, 'done');
});

test('Segmind: the cost reported with COMPLETED is kept even when the result can no longer be fetched', P, async () => {
  sg.opts.cost = 0.0392;
  sg.opts.resultExpired = true;
  const { draftDir } = await makeBatch(STUDIO, { model: 'nano-banana-3@segmind', body: { kind: 'looks', count: 1 }, prices: PRICES });
  const r = await runBatch(draftDir, 'b001', {});
  assert.notEqual(r.images[0].status, 'done');
  assert.equal(r.images[0].billedUsd, 0.0392, 'the receipt Segmind already sent');
  assert.equal(readJournal(draftDir, 'b001').images.i001.billedUsd, 0.0392);
  const d = await deps.foldJournals(await deps.readDraft(draftDir), draftDir, { isAlive: () => false });
  near(deps.ledgerTotals(d).billedUsd, 0.0392, 'the charge is in the totals');
});

// ── the request must be the batch the manifest records ──────────────────────
test('a request that disagrees with its queued batch (an extra image, another kind or model, a check turned paid) is refused before ANY request', P, async () => {
  const cases = {
    'an image the manifest does not list': async ({ draftDir, request }) => {
      fs.writeFileSync(path.join(draftDir, 'batches', 'b001.request.json'), JSON.stringify({ ...request, items: [...request.items, { ...request.items[0], imageId: 'i099' }] }));
    },
    'another kind': async ({ draftDir, request }) => {
      fs.writeFileSync(path.join(draftDir, 'batches', 'b001.request.json'), JSON.stringify({ ...request, kind: 'more' }));
    },
    'another model': async ({ draftDir, request }) => {
      fs.writeFileSync(path.join(draftDir, 'batches', 'b001.request.json'), JSON.stringify({ ...request, model: 'gpt-image-2.6-flare@fal' }));
    },
    'a free check in the manifest, paid work in the request': async ({ draftDir, draft }) => {
      await deps.writeDraft(draftDir, { ...draft, batches: draft.batches.map((b) => ({ ...b, kind: 'retrieve' })) });
    },
  };
  for (const [what, arrange] of Object.entries(cases)) {
    const made = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@fal', body: { kind: 'looks', count: 1 }, prices: PRICES });
    await arrange(made);
    const f0 = fal.requests.length;
    // (another model is refused one step earlier: its endpoint is not that model's — a 400)
    await assert.rejects(runBatch(made.draftDir, 'b001', {}), (e) => (e.statusCode === 409 && /does not match/.test(e.message)) || (e.statusCode === 400 && /refusing to run it/.test(e.message)), what);
    assert.equal(fal.requests.length - f0, 0, `${what}: zero requests`);
    assert.equal(fs.existsSync(path.join(made.draftDir, 'batches', 'b001.journal.json')), false, `${what}: no journal claimed`);
  }
});

// ── Segmind: a result GET answering 422 is the job's own end ────────────────
test('Segmind: COMPLETED, then the result GET answers 422 → failed (final, not "Check again"), its known cost kept; a moderation 422 → refused', P, async () => {
  sg.opts.cost = 0.0392;
  sg.opts.resultFailed = true;
  const a = await makeBatch(STUDIO, { model: 'nano-banana-3@segmind', body: { kind: 'looks', count: 1 }, prices: PRICES });
  const ra = await runBatch(a.draftDir, 'b001', {});
  const x = ra.images[0];
  assert.equal(x.status, 'failed', 'asking again gets the same 422');
  assert.equal(x.error.kind, 'validation');
  assert.match(x.error.message, /could not produce an image/, 'the provider\'s own words');
  assert.equal(x.billedUsd, 0.0392, 'the cost it reported with COMPLETED');
  await assert.rejects(planMore(a.draftDir, { kind: 'retrieve', imageId: 'i001' }, { prices: PRICES }), (e) => e.statusCode === 400, 'nothing to check again');

  sg.opts.resultFailed = [{ loc: ['body', 'generated_image'], msg: 'Output image has sensitive content.', type: 'content_policy_violation' }];
  const b = await makeBatch(STUDIO, { model: 'nano-banana-3@segmind', body: { kind: 'looks', count: 1 }, prices: PRICES });
  const rb = await runBatch(b.draftDir, 'b001', {});
  assert.equal(rb.images[0].status, 'refused');
  assert.match(rb.images[0].error.message, /generated image/);
  assert.match(rb.images[0].error.message, /content_policy_violation/);
});

// ── a 5xx is "may have been queued", whatever words it carries ──────────────
test('Segmind: a 503 on submit whose text mentions "content policy" is still ambiguous (may bill, one submit), never a refusal', P, async () => {
  sg.opts.submitFailTimes = 1;
  sg.opts.submitFailDetail = 'content_policy_violation service unavailable';
  const { draftDir } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@segmind', body: { kind: 'looks', count: 1 }, prices: PRICES });
  const p0 = sgPosts(sg, 'gpt-image-2.6-sunburst').length;
  const r = await runBatch(draftDir, 'b001', {});
  assert.equal(sgPosts(sg, 'gpt-image-2.6-sunburst').length - p0, 1, 'never resent');
  const x = readJournal(draftDir, 'b001').images.i001;
  assert.equal(x.status, 'failed');
  assert.equal(x.error.kind, 'ambiguous', 'the transport said it MAY be queued');
  assert.equal(x.submits, 1, 'counted as possibly billed');
  assert.equal(r.submits, 1);
});

// ── a cancel during the result GET keeps the receipt already sent ───────────
test('Segmind: a cancel while the result is being fetched keeps the cost COMPLETED already reported', P, async () => {
  sg.opts.cost = 0.37;
  sg.opts.resultDelayMs = 3000;
  const { draftDir } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@segmind', body: { kind: 'looks', count: 1 }, prices: PRICES });
  const ctrl = new AbortController();
  const resultGets = () => sg.requests.filter((q) => q.method === 'GET' && /^\/v2\/requests\/[^/]+$/.test(q.path)).length;
  const g0 = resultGets();
  const watch = setInterval(() => { if (resultGets() > g0) ctrl.abort(); }, 5);
  const t0 = Date.now();
  let r;
  try {
    r = await runBatch(draftDir, 'b001', { signal: ctrl.signal });
  } finally { clearInterval(watch); }
  assert.ok(Date.now() - t0 < 2500, `ended at the cancel, not after the 3 s result (${Date.now() - t0} ms)`);
  assert.equal(r.images[0].status, 'abandoned');
  assert.equal(r.images[0].billedUsd, 0.37, 'the receipt Segmind sent with COMPLETED');
  assert.equal(readJournal(draftDir, 'b001').images.i001.billedUsd, 0.37);
});

// ── the key goes only to the provider's own host, from the first poll ───────
test('a fresh receipt naming another host is not polled — the key never leaves — and the accepted image is kept (abandoned, request id), never "not sent"', P, async () => {
  const foreign = [];
  const evil = http.createServer((req, res) => { foreign.push({ path: req.url, auth: req.headers.authorization }); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"status":"COMPLETED"}'); });
  await new Promise((res) => evil.listen(0, '127.0.0.1', res));
  try {
    fal.opts.imageForeignReceipt = `http://127.0.0.1:${evil.address().port}`;
    const { draftDir } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@fal', body: { kind: 'looks', count: 1 }, prices: PRICES });
    const p0 = falPosts(fal, GPT_T2I).length;
    const r = await runBatch(draftDir, 'b001', {});
    assert.equal(foreign.length, 0, 'the foreign host received nothing — no key');
    assert.equal(falPosts(fal, GPT_T2I).length - p0, 1);
    const x = r.images[0];
    assert.equal(x.status, 'abandoned');
    assert.ok(x.requestId, 'accepted: the request id is kept');
    assert.match(x.error.message, /another host/);
    assert.equal(r.submits, 1, 'it may bill');
  } finally { await new Promise((res) => { evil.closeAllConnections?.(); evil.close(res); }); }
});

// ── a reference upload buys nothing, so it never holds a cancel up ──────────
test('a reference upload that stalls: a cancel ends the wait at once and the image is not sent; without one it times out — ZERO paid POSTs either way', P, async () => {
  const stall = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"upload_url":'); });
  await new Promise((res) => stall.listen(0, '127.0.0.1', res));
  const saved = { mode: config.fal.uploadMode, url: config.fal.storageInitiateUrl };
  config.fal.uploadMode = 'storage';
  config.fal.storageInitiateUrl = `http://127.0.0.1:${stall.address().port}/storage/upload/initiate`;
  try {
    const a = await makeBatch(STUDIO, { model: 'nano-banana-3@fal', hero: true, heroRgb: [9, 19, 29], body: { kind: 'views', heroId: 'i001', views: [{ view: 'profile' }] }, prices: PRICES });
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 150);
    const p0 = falPosts(fal, NB_EDIT).length;
    const t0 = Date.now();
    const ra = await runBatch(a.draftDir, 'b001', { signal: ctrl.signal });
    assert.ok(Date.now() - t0 < 3000, `ended at the cancel (${Date.now() - t0} ms)`);
    assert.equal(ra.images[0].status, 'not-sent');
    assert.equal(ra.submits, 0);

    const b = await makeBatch(STUDIO, { model: 'nano-banana-3@fal', hero: true, heroRgb: [9, 19, 30], body: { kind: 'views', heroId: 'i001', views: [{ view: 'profile' }] }, prices: PRICES });
    const t1 = Date.now();
    const rb = await runBatch(b.draftDir, 'b001', { requestTimeoutMs: 300 });
    assert.ok(Date.now() - t1 < 3000, `bounded (${Date.now() - t1} ms)`);
    assert.equal(rb.images[0].status, 'failed');
    assert.match(rb.images[0].error.message, /Not sent/);
    assert.equal(rb.submits, 0);
    assert.equal(falPosts(fal, NB_EDIT).length - p0, 0, 'no paid POST at all');
  } finally {
    config.fal.uploadMode = saved.mode;
    config.fal.storageInitiateUrl = saved.url;
    await new Promise((res) => { stall.closeAllConnections?.(); stall.close(res); });
  }
});

// ── only this draft's own image files are ever uploaded ─────────────────────
test('a draft image that links outside the draft is never uploaded: refused before ANY request, its bytes never leave', P, async () => {
  const secret = path.join(TMP, 'not-an-image.png');
  fs.writeFileSync(secret, 'SECRET-LOCAL-FILE');
  const { draftDir } = await makeBatch(STUDIO, { model: 'nano-banana-3@fal', hero: true, body: { kind: 'views', heroId: 'i001', views: [{ view: 'profile' }] }, prices: PRICES });
  fs.rmSync(path.join(draftDir, 'images', 'i001.png'));
  fs.symlinkSync(secret, path.join(draftDir, 'images', 'i001.png'));
  const f0 = fal.requests.length;
  const r = await runBatch(draftDir, 'b001', {});
  assert.equal(fal.requests.length - f0, 0, 'zero requests — no upload, no POST');
  assert.equal(r.images[0].status, 'failed');
  assert.equal(r.images[0].error.kind, 'validation');
  assert.match(r.images[0].error.message, /links elsewhere/);
  assert.equal(r.submits, 0);
});

// ── a receipt rides on a terminal failure too ───────────────────────────────
test('Segmind: a FAILED status that reports a cost keeps it (failed and refused alike)', P, async () => {
  sg.opts.failedCost = 0.04;
  sg.opts.failed = true;
  const a = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@segmind', body: { kind: 'looks', count: 1 }, prices: PRICES });
  const ra = await runBatch(a.draftDir, 'b001', {});
  assert.equal(ra.images[0].status, 'failed');
  assert.equal(ra.images[0].billedUsd, 0.04);
  sg.opts.failed = false;
  sg.opts.contentPolicy = true;
  const b = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@segmind', body: { kind: 'looks', count: 1 }, prices: PRICES });
  const rb = await runBatch(b.draftDir, 'b001', {});
  assert.equal(rb.images[0].status, 'refused');
  assert.equal(rb.images[0].billedUsd, 0.04);
});

// ── moderation words in a failed READ are not a refusal ─────────────────────
test('a status poll failing with "content policy" words in a 500 leaves the accepted image retrievable (abandoned), never refused', P, async () => {
  fal.opts.imageStatusFail = 'content_policy_violation service unavailable';
  const { draftDir } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@fal', body: { kind: 'looks', count: 1 }, prices: PRICES });
  const r = await runBatch(draftDir, 'b001', { timeoutMs: 300, intervalMs: 20 });
  assert.equal(r.images[0].status, 'abandoned', 'a read that failed — "Check again" can still fetch it');
  assert.ok(r.images[0].requestId);
});

test('a draft whose images folder links to ANOTHER draft is refused before ANY request — the other draft\'s paid image is never replaced', P, async () => {
  const other = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@fal', hero: true, heroRgb: [7, 77, 177], body: { kind: 'looks', count: 1 }, prices: PRICES });
  const theirs = fs.readFileSync(path.join(other.draftDir, 'images', 'i001.png'));
  const { draftDir } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@fal', body: { kind: 'looks', count: 1 }, prices: PRICES });
  fs.rmSync(path.join(draftDir, 'images'), { recursive: true, force: true });
  fs.symlinkSync(path.join(other.draftDir, 'images'), path.join(draftDir, 'images'));
  const f0 = fal.requests.length;
  await assert.rejects(runBatch(draftDir, 'b001', {}), (e) => e.statusCode === 409 && /images folder is missing or links elsewhere/.test(e.message));
  assert.equal(fal.requests.length - f0, 0, 'zero requests');
  assert.deepEqual(fs.readFileSync(path.join(other.draftDir, 'images', 'i001.png')), theirs, 'the other draft\'s image is untouched');
  assert.equal(fs.existsSync(path.join(draftDir, 'batches', 'b001.journal.json')), false, 'no journal claimed');
});

// ── the endpoint is the one the image was quoted for ────────────────────────
// The registry holds a registry model to its own endpoints; a custom model's live only in the draft.
test('a request retargeted since it was planned (a custom model, whose endpoints only the draft knows) is refused before ANY request; as planned, it runs', P, async () => {
  const custom = { family: 'nano-banana', t2i: 'acme/img', edit: 'acme/img/edit' };
  const made = await makeBatch(STUDIO, { model: 'custom@fal', custom, body: { kind: 'looks', count: 1 }, prices: PRICES });
  const file = path.join(made.draftDir, 'batches', 'b001.request.json');
  fs.writeFileSync(file, JSON.stringify({ ...made.request, items: made.request.items.map((it) => ({ ...it, target: 'acme/other-model' })) }));
  fal.opts.imagePaths = ['acme/img', 'acme/other-model'];
  try {
    const f0 = fal.requests.length;
    await assert.rejects(runBatch(made.draftDir, 'b001', {}), (e) => e.statusCode === 409 && /does not plan i001 on acme\/other-model/.test(e.message));
    assert.equal(fal.requests.length - f0, 0, 'zero requests');
    assert.equal(fs.existsSync(path.join(made.draftDir, 'batches', 'b001.journal.json')), false, 'no journal claimed');

    fs.writeFileSync(file, JSON.stringify(made.request));
    const r = await runBatch(made.draftDir, 'b001', {});
    assert.equal(falPosts(fal, 'acme/img').length, 1, 'one POST, on the planned endpoint');
    assert.equal(falPosts(fal, 'acme/other-model').length, 0);
    assert.equal(r.images[0].status, 'done');
  } finally { delete fal.opts.imagePaths; }
});

// ── a check fetches the job whose receipt THIS image holds ──────────────────
test('a retrieve whose request names another receipt than draft.json records for the image is refused before ANY request (no GET either)', P, async () => {
  fal.opts.imageStatusFail = true; // accepted, then unreadable: abandoned WITH its request id
  let draftDir;
  try {
    ({ draftDir } = await makeBatch(STUDIO, { model: 'gpt-image-2.6-sunburst@fal', body: { kind: 'looks', count: 1 }, prices: PRICES }));
    await runBatch(draftDir, 'b001', {});
  } finally { delete fal.opts.imageStatusFail; }
  const { request } = await planMore(draftDir, { kind: 'retrieve', imageId: 'i001' }, { prices: PRICES });
  const file = path.join(draftDir, 'batches', `${request.batchId}.request.json`);
  const own = fs.readFileSync(file, 'utf8');
  const swap = (patch) => fs.writeFileSync(file, JSON.stringify({ ...request, items: request.items.map((it) => ({ ...it, ...patch(it) })) }));
  for (const [what, patch] of Object.entries({
    'another request id': () => ({ requestId: 'req_someone_else' }),
    'another result url': (it) => ({ responseUrl: `${new URL(it.responseUrl ?? `${config.fal.baseUrl}/x`).origin}/other/requests/req_someone_else` }),
  })) {
    swap(patch);
    const n0 = fal.requests.length;
    await assert.rejects(runBatch(draftDir, request.batchId, {}), (e) => e.statusCode === 409 && /not the one draft\.json records for i001/.test(e.message), what);
    assert.equal(fal.requests.length - n0, 0, `${what}: no request at all`);
    assert.equal(fs.existsSync(path.join(draftDir, 'batches', `${request.batchId}.journal.json`)), false, `${what}: no journal claimed`);
  }
  // …and its own receipt still fetches the image, with GETs only.
  fs.writeFileSync(file, own);
  const p0 = allPosts(fal).length;
  const r = await runBatch(draftDir, request.batchId, {});
  assert.equal(allPosts(fal).length - p0, 0);
  assert.equal(r.images[0].status, 'done');
});
