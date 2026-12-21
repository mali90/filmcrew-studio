// THE money-safety file for cast images — tech-design A.4 scenarios 1–8, each named after its number.
//
// Every claim here is proven by COUNTING REQUESTS AT THE MOCK, never by reading a log line: "exactly
// one POST per image on an ambiguous submit", "zero requests with a missing key", "a retrieve sends
// zero POSTs". A log can say anything; the mock's request list is what the provider would have billed.
//
//   #1 Segmind 500 on submit   → one POST for that image; it is "ambiguous, may be billed"; the rest run
//   #2 Segmind hang on submit  → no re-POST; the ledger counts one possibly-billed submit
//   #3 fal 5xx / timeout       → one POST; ambiguous
//   #4 fal poll failure AFTER accept → no new POST; the image is `abandoned` with its request id,
//                                      and a `retrieve` batch fetches it with GETs only
//   #5 partial batch           → 3 done + 1 refused; the refused one is never retried; state `partial`
//   #6 refusal shapes          → fal 422 / empty / nsfw flag, Segmind FAILED → `refused`, "generated
//                                image" wording, the content_policy_violation token kept
//   #7 missing key             → ZERO requests reach either mock
//   #8 unknown price           → estUsd null (never 0); a cost the provider returns is adopted
//
// The image timeout is short here (CAST_IMAGE_TIMEOUT_MS) so the hang scenarios end quickly; it also
// bounds the submit, so a hung POST is aborted rather than waited on for two minutes.
//
// TDD (red first, leg A1-7): src/lib/image-gen.js and the mocks' image modes do not exist yet.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { neutralizeDotenv } from '../helpers/env.js';
import { mkTmp } from '../helpers/tmp.js';
import { armed, pending } from '../helpers/tdd.js';
import { startFalServer } from '../helpers/fal-server.js';
import { startSegmindServer } from '../helpers/segmind-server.js';
import { PRICES, makeBatch, planMore, foldAndWrite, readJournal, protocolLines, LINE, isPng, falPosts, sgPosts, allPosts } from '../helpers/cast-fixtures.js';

const fal = await startFalServer();
const sg = await startSegmindServer();
const { dir: TMP, cleanup } = mkTmp('cast-money');
const STUDIO = path.join(TMP, 'studio');

neutralizeDotenv();
Object.assign(process.env, {
  FAL_BASE_URL: fal.baseUrl, FAL_KEY: 'fal-test', FAL_API_KEY: '', FAL_UPLOAD_MODE: 'data-uri',
  FAL_MAX_RETRIES: '3', FAL_RETRY_BACKOFF_MS: '1', FAL_STORAGE_INITIATE_URL: `${fal.baseUrl}/storage/upload/initiate`,
  SEGMIND_BASE_URL: sg.baseUrl, SEGMIND_API_KEY: 'sk-test', SEGMIND_UPLOAD_MODE: 'data-uri',
  SEGMIND_MAX_RETRIES: '3', SEGMIND_RETRY_BACKOFF_MS: '1',
  CAST_IMAGE_TIMEOUT_MS: '4000', CAST_IMAGE_CONCURRENCY: '4', CAST_STUDIO_DIR: STUDIO,
  CACHE_DIR: path.join(TMP, 'cache'), IMAGE_MODEL: '', LOG_LEVEL: 'error',
});
const config = (await import('../../config.js')).default;
const gen = await armed(() => import('../../src/lib/image-gen.js'), ['runBatch']);
const cd = await armed(() => import('../../src/lib/cast-draft.js'), ['planBatch', 'foldJournals', 'ledgerTotals']);
const png = await armed(() => import('../helpers/png.js'), ['solidPng']);
const P = pending(gen && cd && png, 'A1-7: src/lib/image-gen.js — money safety');
const { runBatch } = gen ?? {};

test.after(async () => { await fal.close(); await sg.close(); cleanup(); });
test.afterEach(() => {
  for (const k of ['imageRefusal', 'imageRefusalTimes', 'imageStatusFailOnce', 'imageStatusFail', 'imageSubmit5xx', 'imageSubmitHang', 'imageSubmitReject', 'imageRateLimitTimes', 'imageCost', 'imageNotPng', 'imageDelayMs']) delete fal.opts[k];
  Object.assign(sg.opts, { submitFailTimes: 0, submitHang: false, contentPolicy: false, failed: false, rateLimitTimes: 0 });
});

const GPT_FAL = 'gpt-image-2.6-sunburst@fal';
const GPT_SG = 'gpt-image-2.6-sunburst@segmind';
const T2I = 'openai/gpt-image-2.6/sunburst/text-to-image';
const near = (a, b, label) => assert.ok(Math.abs(a - b) < 1e-9, `${label}: ${a} ≈ ${b}`);
const sum = (rows, k) => rows.reduce((s, r) => s + (Number(r[k]) || 0), 0);
const byStatus = (j) => Object.values(j.images).reduce((m, x) => ({ ...m, [x.status]: (m[x.status] ?? 0) + 1 }), {});
const ambiguousOnes = (j) => Object.entries(j.images).filter(([, x]) => x.error?.kind === 'ambiguous');

function assertAmbiguous(x, label) {
  assert.equal(x.status, 'failed', `${label}: status`);
  assert.equal(x.error.kind, 'ambiguous', `${label}: kind`);
  assert.equal(x.submits, 1, `${label}: exactly one submit recorded`);
  assert.match(x.error.message, /may/i, `${label}: says it may have been queued`);
  assert.match(x.error.message, /bill/i, `${label}: says it may bill`);
}

// ── #1 ──────────────────────────────────────────────────────────────────────
test('#1 Segmind 500 on submit → exactly one POST per image; that image is ambiguous; the rest of the batch runs', P, async () => {
  const { draftDir } = await makeBatch(STUDIO, { model: GPT_SG, body: { kind: 'looks', count: 3 }, prices: PRICES });
  sg.opts.submitFailTimes = 1;
  const before = sgPosts(sg, 'gpt-image-2.6-sunburst').length;
  const raw = [];
  const r = await runBatch(draftDir, 'b001', { log: (l) => raw.push(l) });

  assert.equal(sgPosts(sg, 'gpt-image-2.6-sunburst').length - before, 3, 'EXACTLY one POST per image — the 500\'d one was never re-sent');
  const j = readJournal(draftDir, 'b001');
  const amb = ambiguousOnes(j);
  assert.equal(amb.length, 1);
  assertAmbiguous(amb[0][1], amb[0][0]);
  assert.equal(byStatus(j).done, 2, 'the rest of the batch continued');
  assert.equal(r.state, 'partial');
  assert.ok(protocolLines(raw).some((l) => LINE.ended.test(l) && l.includes(`${amb[0][0]} failed:`)), 'a ✕ line for the ambiguous image');

  const d = await foldAndWrite(draftDir);
  const rows = d.ledger.filter((x) => x.batchId === 'b001');
  assert.equal(sum(rows, 'submits'), 3, 'the ambiguous submit is counted as possibly billed');
});

// ── #2 ──────────────────────────────────────────────────────────────────────
test('#2 Segmind hangs on submit → no re-POST; the ledger counts one possibly-billed submit', P, async () => {
  const { draftDir } = await makeBatch(STUDIO, { model: GPT_SG, body: { kind: 'looks', count: 1 }, prices: PRICES });
  sg.opts.submitHang = true;
  const before = sgPosts(sg, 'gpt-image-2.6-sunburst').length;
  const queuedBefore = sg.queued.length;
  const t0 = Date.now();
  await runBatch(draftDir, 'b001', { requestTimeoutMs: 200 });
  assert.ok(Date.now() - t0 < 30000, 'the hung submit was aborted, not waited on forever');

  assert.equal(sgPosts(sg, 'gpt-image-2.6-sunburst').length - before, 1, 'ONE POST — a retry would be a second paid image');
  assert.equal(sg.queued.length - queuedBefore, 1, 'provider-side exactly one job exists');
  const j = readJournal(draftDir, 'b001');
  assertAmbiguous(j.images.i001, 'i001');

  const d = await foldAndWrite(draftDir);
  const rows = d.ledger.filter((x) => x.batchId === 'b001');
  assert.equal(sum(rows, 'submits'), 1);
  assert.equal(sum(rows, 'images'), 1);
  const totals = cd.ledgerTotals(d);
  assert.equal(totals.submits, 1, 'one possibly-billed submit');
  assert.equal(totals.counts.unconfirmed, 1, '…counted as unconfirmed, not as done and not as free');
});

// ── #3 ──────────────────────────────────────────────────────────────────────
test('#3 fal 5xx on submit → exactly one POST; ambiguous; the other image still runs', P, async () => {
  const { draftDir } = await makeBatch(STUDIO, { model: GPT_FAL, body: { kind: 'looks', count: 2 }, prices: PRICES });
  fal.opts.imageSubmit5xx = 1;
  const before = falPosts(fal, T2I).length;
  const r = await runBatch(draftDir, 'b001', {});
  assert.equal(falPosts(fal, T2I).length - before, 2, 'one POST per image, none repeated');
  const j = readJournal(draftDir, 'b001');
  const amb = ambiguousOnes(j);
  assert.equal(amb.length, 1);
  assertAmbiguous(amb[0][1], amb[0][0]);
  assert.equal(byStatus(j).done, 1);
  assert.equal(r.state, 'partial');

  // "retrieve can fetch it later" needs a request id, and an ambiguous submit never got one — so a
  // check is refused (it could only be a resubmit) and nothing at all is sent.
  assert.equal(amb[0][1].requestId, null);
  const f0 = fal.requests.length;
  await assert.rejects(planMore(draftDir, { kind: 'retrieve', imageId: amb[0][0] }, { prices: PRICES }), (e) => e.statusCode === 400);
  assert.equal(fal.requests.length, f0, 'the mock saw no new request');
});

test('#3 fal times out on submit → exactly one POST; ambiguous', P, async () => {
  const { draftDir } = await makeBatch(STUDIO, { model: GPT_FAL, body: { kind: 'looks', count: 1 }, prices: PRICES });
  fal.opts.imageSubmitHang = true;
  const before = falPosts(fal, T2I).length;
  const t0 = Date.now();
  await runBatch(draftDir, 'b001', {});
  assert.ok(Date.now() - t0 < 30000, 'bounded');
  assert.equal(falPosts(fal, T2I).length - before, 1);
  assertAmbiguous(readJournal(draftDir, 'b001').images.i001, 'i001');
});

// ── #1/#3, the other side: a PROVABLE rejection is not "may be billed" ───────
// The ambiguity rule must not swallow the answers that prove nothing was queued: overstating a charge
// is safe, but a ledger that counts rejected requests as possibly billed would never reconcile with
// the provider's own bill.
test('#3 counterpart: a fal 4xx on submit (validation) → ONE POST, no job, failed "validation", NOT counted as a submit', P, async () => {
  const { draftDir } = await makeBatch(STUDIO, { model: GPT_FAL, body: { kind: 'looks', count: 1 }, prices: PRICES });
  fal.opts.imageSubmitReject = { status: 422, detail: [{ loc: ['body', 'image_size'], msg: 'image_size must be one of the listed sizes', type: 'value_error' }] };
  const before = falPosts(fal, T2I).length;
  const jobs = fal.imageJobs.length;
  const r = await runBatch(draftDir, 'b001', {});
  assert.equal(falPosts(fal, T2I).length - before, 1, 'a deterministic answer is never asked again');
  assert.equal(fal.imageJobs.length - jobs, 0, 'nothing was queued');
  const x = readJournal(draftDir, 'b001').images.i001;
  assert.equal(x.status, 'failed');
  assert.equal(x.error.kind, 'validation', 'an answer, not "may be billed"');
  assert.equal(x.submits, 0);
  assert.equal(x.requestId, null);
  assert.equal(r.submits, 0);
  assert.equal(r.state, 'failed');
  const d = await foldAndWrite(draftDir);
  const t = cd.ledgerTotals(d);
  assert.equal(t.submits, 0, 'no possibly-billed submit');
  assert.equal(t.estUsd, 0, 'and no estimate charged against it');
  assert.equal(t.counts.unconfirmed, 0);
});

test('#3 counterpart: fal answers 429 to the end → FAL_MAX_RETRIES POSTs, no job, "not queued", no charge', P, async () => {
  const { draftDir } = await makeBatch(STUDIO, { model: GPT_FAL, body: { kind: 'looks', count: 1 }, prices: PRICES });
  fal.opts.imageRateLimitTimes = 99;
  const before = falPosts(fal, T2I).length;
  const jobs = fal.imageJobs.length;
  await runBatch(draftDir, 'b001', {});
  assert.equal(falPosts(fal, T2I).length - before, config.fal.maxRetries, 'only a 429 is resent, and only up to the retry budget');
  assert.equal(fal.imageJobs.length - jobs, 0, 'every attempt was rejected — no job exists');
  const x = readJournal(draftDir, 'b001').images.i001;
  assert.equal(x.status, 'failed');
  assert.equal(x.error.kind, 'transient');
  assert.match(x.error.message, /not queued/i);
  assert.equal(x.submits, 0, 'a rate-limited request bought nothing');
  const d = await foldAndWrite(draftDir);
  assert.equal(cd.ledgerTotals(d).submits, 0);
  assert.equal(cd.ledgerTotals(d).estUsd, 0);
});

// ── #14 cancel vs. the 429 retry ────────────────────────────────────────────
// A 429 is the one answer the submit helpers resend. A cancel that lands during that backoff must
// stop the resend (it would buy the image the user just cancelled), while the 429'd POST itself
// proves nothing was queued — so the image is `not-sent`, with no charge.
/** Run one image whose first submit is rate limited; cancel as soon as the mock has that POST. */
async function cancelDuring429Backoff({ model, posts, arm, cfg }) {
  const { draftDir } = await makeBatch(STUDIO, { model, body: { kind: 'looks', count: 1 }, prices: PRICES });
  const savedBackoff = cfg.retryBackoffMs;
  cfg.retryBackoffMs = 5000; // long enough that only an abortable backoff returns early
  arm();
  const before = posts();
  const ctrl = new AbortController();
  const watch = setInterval(() => { if (posts() - before >= 1) ctrl.abort(); }, 2);
  const t0 = Date.now();
  let r;
  try {
    r = await runBatch(draftDir, 'b001', { signal: ctrl.signal });
  } finally {
    clearInterval(watch);
    cfg.retryBackoffMs = savedBackoff;
  }
  return { r, draftDir, sent: posts() - before, ms: Date.now() - t0 };
}

test('#14 fal: one 429, then a cancel during the backoff → EXACTLY one POST; the image is not-sent, no charge', P, async () => {
  const jobs = fal.imageJobs.length;
  const { r, draftDir, sent, ms } = await cancelDuring429Backoff({
    model: GPT_FAL, posts: () => falPosts(fal, T2I).length, arm: () => { fal.opts.imageRateLimitTimes = 1; }, cfg: config.fal,
  });
  assert.equal(sent, 1, 'the resend never left — it would have bought a cancelled image');
  assert.equal(fal.imageJobs.length - jobs, 0, 'no job exists at the provider');
  assert.ok(ms < 2500, `the backoff was cut short by the cancel (${ms} ms of a 5 s backoff)`);
  assert.equal(r.state, 'cancelled');
  assert.equal(r.submits, 0);
  const x = readJournal(draftDir, 'b001').images.i001;
  assert.equal(x.status, 'not-sent');
  assert.equal(x.submits, 0);
  assert.equal(x.requestId, null);
  assert.match(x.error.message, /no charge/);
  const d = await foldAndWrite(draftDir);
  assert.equal(cd.ledgerTotals(d).submits, 0);
  assert.equal(cd.ledgerTotals(d).estUsd, 0);
});

test('#14 Segmind: one 429, then a cancel during the backoff → EXACTLY one POST; the image is not-sent, no charge', P, async () => {
  const queued = sg.queued.length;
  const { r, draftDir, sent, ms } = await cancelDuring429Backoff({
    model: GPT_SG, posts: () => sgPosts(sg, 'gpt-image-2.6-sunburst').length, arm: () => { sg.opts.rateLimitTimes = 1; }, cfg: config.segmind,
  });
  assert.equal(sent, 1, 'the resend never left');
  assert.equal(sg.queued.length - queued, 0, 'no job exists at the provider');
  assert.ok(ms < 2500, `the backoff was cut short by the cancel (${ms} ms of a 5 s backoff)`);
  assert.equal(r.state, 'cancelled');
  assert.equal(r.submits, 0);
  const x = readJournal(draftDir, 'b001').images.i001;
  assert.equal(x.status, 'not-sent');
  assert.equal(x.submits, 0);
  assert.match(x.error.message, /no charge/);
});

// ── #4 ──────────────────────────────────────────────────────────────────────
test('#4 a transient status-poll failure after accept is absorbed by GET retries — still ONE POST', P, async () => {
  const { draftDir } = await makeBatch(STUDIO, { model: GPT_FAL, body: { kind: 'looks', count: 1 }, prices: PRICES });
  fal.opts.imageStatusFailOnce = true;
  const before = falPosts(fal, T2I).length;
  const r = await runBatch(draftDir, 'b001', {});
  assert.equal(falPosts(fal, T2I).length - before, 1);
  assert.equal(r.state, 'done');
});

test('#4 the poll keeps failing after accept → no new POST; abandoned WITH its request id; retrieve fetches it with zero POSTs', P, async () => {
  const { draftDir } = await makeBatch(STUDIO, { model: GPT_FAL, body: { kind: 'looks', count: 1 }, prices: PRICES });
  fal.opts.imageStatusFail = true;
  const before = falPosts(fal, T2I).length;
  await runBatch(draftDir, 'b001', {});
  assert.equal(falPosts(fal, T2I).length - before, 1, 'accepted once; never re-POSTed');
  const j = readJournal(draftDir, 'b001');
  assert.equal(j.images.i001.status, 'abandoned');
  assert.ok(j.images.i001.requestId && j.images.i001.statusUrl && j.images.i001.responseUrl, 'what a retrieve needs');
  assert.equal(j.images.i001.submits, 1);

  // "Check again": a retrieve batch — GETs only.
  delete fal.opts.imageStatusFail;
  const { request } = await planMore(draftDir, { kind: 'retrieve', imageId: 'i001' }, { prices: PRICES });
  assert.equal(request.kind, 'retrieve');
  const postsBefore = allPosts(fal).length;
  const r = await runBatch(draftDir, request.batchId, {});
  assert.equal(allPosts(fal).length - postsBefore, 0, 'ZERO POSTs of any kind — a retrieve never buys anything');
  assert.equal(r.state, 'done');
  const d = await foldAndWrite(draftDir);
  const img = d.images.find((x) => x.id === 'i001');
  assert.equal(img.status, 'done');
  assert.ok(isPng(fs.readFileSync(path.join(draftDir, img.file))));
  const rows = d.ledger.filter((x) => x.batchId === request.batchId);
  assert.equal(sum(rows, 'submits'), 0, 'the retrieve itself charged nothing');
});

// ── #5 ──────────────────────────────────────────────────────────────────────
test('#5 partial batch: 3 done + 1 refused; the refused image is NOT retried; state partial', P, async () => {
  const { draftDir } = await makeBatch(STUDIO, { model: GPT_FAL, body: { kind: 'looks', count: 4 }, prices: PRICES });
  fal.opts.imageRefusal = 'nsfw';
  fal.opts.imageRefusalTimes = 1;
  const before = falPosts(fal, T2I).length;
  const r = await runBatch(draftDir, 'b001', {});
  assert.equal(falPosts(fal, T2I).length - before, 4, 'four images, four POSTs — no second try for the refused one');
  const j = readJournal(draftDir, 'b001');
  assert.deepEqual(byStatus(j), { done: 3, refused: 1 });
  assert.equal(r.state, 'partial');
  const d = await foldAndWrite(draftDir);
  assert.equal(sum(d.ledger.filter((x) => x.batchId === 'b001'), 'submits'), 4, 'a refused image may still bill');
});

// ── #6 ──────────────────────────────────────────────────────────────────────
for (const shape of ['http422', 'empty', 'nsfw']) {
  test(`#6 fal refusal (${shape}) → refused, "generated image" wording, token kept, ONE POST`, P, async () => {
    const { draftDir } = await makeBatch(STUDIO, { model: GPT_FAL, body: { kind: 'looks', count: 1 }, prices: PRICES });
    fal.opts.imageRefusal = shape;
    const before = falPosts(fal, T2I).length;
    const raw = [];
    const r = await runBatch(draftDir, 'b001', { log: (l) => raw.push(l) });
    assert.equal(falPosts(fal, T2I).length - before, 1);
    const x = readJournal(draftDir, 'b001').images.i001;
    assert.equal(x.status, 'refused');
    assert.equal(x.error.kind, 'refused');
    assert.match(x.error.message, /generated image/);
    assert.match(x.error.message, /content_policy_violation/);
    assert.equal(r.state, 'failed');
    assert.ok(protocolLines(raw).some((l) => l.startsWith('✕ cast b001/i001 refused: ')), 'the ✕ … refused line');
    assert.deepEqual(fs.existsSync(path.join(draftDir, 'images')) ? fs.readdirSync(path.join(draftDir, 'images')) : [], [], 'no file for a refused image');
  });
}

test('#6 Segmind FAILED (moderation) → refused, "generated image" wording, token kept, ONE POST', P, async () => {
  const { draftDir } = await makeBatch(STUDIO, { model: 'nano-banana-3@segmind', body: { kind: 'looks', count: 1 }, prices: PRICES });
  sg.opts.contentPolicy = true;
  const before = sgPosts(sg, 'nano-banana-3').length;
  await runBatch(draftDir, 'b001', {});
  assert.equal(sgPosts(sg, 'nano-banana-3').length - before, 1);
  const x = readJournal(draftDir, 'b001').images.i001;
  assert.equal(x.status, 'refused');
  assert.equal(x.error.kind, 'refused');
  assert.match(x.error.message, /generated image/);
  assert.match(x.error.message, /content_policy_violation/);
});

test('#6 fal flags the PROMPT on submit (422 content_policy_violation) → refused, "generated image" wording, token kept, ONE POST, nothing queued', P, async () => {
  const { draftDir } = await makeBatch(STUDIO, { model: GPT_FAL, body: { kind: 'looks', count: 2 }, prices: PRICES });
  fal.opts.imageSubmitReject = { status: 422, detail: [{ loc: ['body', 'prompt'], msg: 'The prompt was flagged as sensitive.', type: 'content_policy_violation' }] };
  const before = falPosts(fal, T2I).length;
  const jobs = fal.imageJobs.length;
  const raw = [];
  const r = await runBatch(draftDir, 'b001', { log: (l) => raw.push(l) });
  assert.equal(falPosts(fal, T2I).length - before, 2, 'one POST per image — a refusal is never re-rolled');
  assert.equal(fal.imageJobs.length - jobs, 0);
  for (const [id, x] of Object.entries(readJournal(draftDir, 'b001').images)) {
    assert.equal(x.status, 'refused', id);
    assert.equal(x.error.kind, 'refused', id);
    assert.match(x.error.message, /generated image/, id);
    assert.match(x.error.message, /content_policy_violation/, id);
    assert.equal(x.submits, 0, `${id}: rejected at the door — not queued`);
  }
  assert.equal(r.state, 'failed');
  assert.equal(protocolLines(raw).filter((l) => /^✕ cast b001\/i00[12] refused: /.test(l)).length, 2);
  assert.deepEqual(fs.readdirSync(path.join(draftDir, 'images')), [], 'no file for a refused image');
});

// ── #7 ──────────────────────────────────────────────────────────────────────
/** A journal, if one was written at all, must not claim a submit. */
function assertNothingSent(draftDir) {
  const f = path.join(draftDir, 'batches', 'b001.journal.json');
  if (!fs.existsSync(f)) return;
  for (const [id, x] of Object.entries(JSON.parse(fs.readFileSync(f, 'utf8')).images ?? {})) {
    assert.equal(x.submits ?? 0, 0, `${id}: no submit recorded`);
    assert.ok(!['done', 'submitted', 'abandoned'].includes(x.status), `${id}: ${x.status}`);
  }
}

test('#7 no FAL_KEY → runBatch refuses and ZERO requests reach the fal mock (uploads included)', P, async () => {
  const { draftDir } = await makeBatch(STUDIO, { model: 'nano-banana-3@fal', hero: true, body: { kind: 'views', heroId: 'i001', views: [{ view: 'profile' }] }, prices: PRICES });
  const saved = config.fal.apiKey;
  config.fal.apiKey = '';
  const before = fal.requests.length;
  try {
    await assert.rejects(runBatch(draftDir, 'b001', {}), /FAL_KEY/);
  } finally { config.fal.apiKey = saved; }
  assert.equal(fal.requests.length - before, 0, 'not a single request of any kind');
  assertNothingSent(draftDir);
});

test('#7 no SEGMIND_API_KEY → runBatch refuses and ZERO requests reach the Segmind mock', P, async () => {
  const { draftDir } = await makeBatch(STUDIO, { model: GPT_SG, body: { kind: 'looks', count: 2 }, prices: PRICES });
  const savedEnv = process.env.SEGMIND_API_KEY;
  const savedCfg = config.segmind.apiKey;
  process.env.SEGMIND_API_KEY = '';
  config.segmind.apiKey = '';
  const before = sg.requests.length;
  try {
    await assert.rejects(runBatch(draftDir, 'b001', {}), /SEGMIND_API_KEY/);
  } finally {
    process.env.SEGMIND_API_KEY = savedEnv;
    config.segmind.apiKey = savedCfg;
  }
  assert.equal(sg.requests.length - before, 0);
  assertNothingSent(draftDir);
});

// ── #8 ──────────────────────────────────────────────────────────────────────
test('#8 a custom model is priced unknown (null, never 0) — and the cost the provider returns is adopted', P, async () => {
  const custom = { family: 'nano-banana', t2i: 'google/nano-banana-3', edit: 'google/nano-banana-3/edit' };
  const priced = { ...PRICES, 'custom@fal': { perImageUsd: { square: 0.01, portrait: 0.01 }, perInputImageUsd: null } };
  const { draft, draftDir, request } = await makeBatch(STUDIO, { model: 'custom@fal', custom, body: { kind: 'looks', count: 1 }, prices: priced });
  assert.equal(request.estUsd, null, 'unknown — even with a row under its id');
  assert.equal(request.items[0].estUsd, null);
  assert.equal(request.items[0].target, 'google/nano-banana-3');
  const { imageCapsFor } = await import('../../src/lib/image-models.js');
  const quote = cd.planBatch(draft, { kind: 'looks', count: 1 }, { caps: imageCapsFor('custom@fal', { custom }), prices: priced });
  assert.equal(quote.estUsd, null);
  assert.equal(quote.unknownPrice, true, 'the quote says it is unknown');

  fal.opts.imageCost = 0.041;
  const before = falPosts(fal, 'google/nano-banana-3').length;
  const r = await runBatch(draftDir, 'b001', {});
  assert.equal(falPosts(fal, 'google/nano-banana-3').length - before, 1, 'the custom endpoint was called once');
  assert.equal(r.estUsd, null);
  assert.equal(r.billedUsd, 0.041, 'the provider\'s own figure');
  assert.equal(r.images[0].billedUsd, 0.041);
  const d = await foldAndWrite(draftDir);
  const rows = d.ledger.filter((x) => x.batchId === 'b001');
  near(sum(rows, 'billedUsd'), 0.041, 'ledger billed');
  for (const row of rows) assert.equal(row.billedSource, 'provider');
  assert.equal(cd.ledgerTotals(d).unpriced, false, 'a billed amount settles it');
});

test('#8 counterpart: a cost from a model whose response is NOT known to carry the bill (GPT Image on fal) is ignored — the estimate stands', P, async () => {
  const { draftDir } = await makeBatch(STUDIO, { model: GPT_FAL, body: { kind: 'looks', count: 1 }, prices: PRICES });
  fal.opts.imageCost = 0.0009; // a number this endpoint was never verified to report as the bill
  const r = await runBatch(draftDir, 'b001', {});
  assert.equal(r.state, 'done');
  assert.equal(r.billedUsd, null, 'not adopted: a wrong "billed" figure is worse than an honest estimate');
  assert.equal(r.images[0].billedUsd, null);
  assert.equal(readJournal(draftDir, 'b001').images.i001.billedUsd, null);
  const d = await foldAndWrite(draftDir);
  const row = d.ledger.find((x) => x.batchId === 'b001');
  assert.equal(row.billedSource, 'none');
  assert.equal(row.billedUsd, null);
  assert.equal(row.estUsd, 0.0527, 'the quoted estimate is what the ledger keeps');
  const t = cd.ledgerTotals(d);
  assert.equal(t.billedUsd, 0);
  assert.equal(t.estUsd, 0.0527);
});

test('#8 a custom model whose provider returns no cost stays UNPRICED in the ledger — never $0', P, async () => {
  const custom = { family: 'gpt-image', t2i: 'openai/gpt-image-2.6/flare/text-to-image', edit: 'openai/gpt-image-2.6/flare/edit' };
  const { draftDir } = await makeBatch(STUDIO, { model: 'custom@fal', custom, body: { kind: 'looks', count: 1 }, prices: PRICES });
  const r = await runBatch(draftDir, 'b001', {});
  assert.equal(r.state, 'done');
  assert.equal(r.estUsd, null);
  assert.equal(r.billedUsd, null);
  const d = await foldAndWrite(draftDir);
  const rows = d.ledger.filter((x) => x.batchId === 'b001');
  assert.ok(rows.some((x) => x.unpriced === true), 'the row says it is unpriced');
  for (const row of rows) assert.notEqual(row.estUsd, 0, 'never a fake $0 estimate');
  assert.equal(cd.ledgerTotals(d).unpriced, true);
});
