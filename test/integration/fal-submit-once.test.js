// submitFalOnce + awaitFalJob against the fal MOCK over real HTTP — the money claims of the image path,
// each proven by COUNTING WHAT THE MOCK RECEIVED (its `requests` and `imageJobs`), never by reading a
// log. test/unit/fal-submit-once.test.js pins the classification on a stubbed fetch; this file proves
// the same promises survive a real socket: a real 500, a real hang and our real abort, a real closed
// port, real 429s.
//
//   happy path          → ONE POST; awaiting the job adds zero POSTs
//   5xx on submit       → ONE POST (the mock recorded the job: it may be billed); ambiguous, not retried
//   hang on submit      → ONE POST, bounded by requestTimeoutMs; ambiguous
//   429 × 2             → three POSTs, one job — only a rejection is ever re-sent
//   closed port         → the request never reached fal: not ambiguous, zero requests at the mock
//   422 validation      → ONE POST, never retried
//   status 500 once     → absorbed by the GET retries; still ONE POST
//   status 500 always   → awaitFalJob throws with everything a retrieve needs; the retrieve (the same
//                         job, awaited again) completes — and the POST count is still ONE
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { neutralizeDotenv } from '../helpers/env.js';
import { startFalServer } from '../helpers/fal-server.js';

const fal = await startFalServer();

neutralizeDotenv();
Object.assign(process.env, {
  FAL_BASE_URL: fal.baseUrl, FAL_KEY: 'fal-test', FAL_API_KEY: '',
  FAL_MAX_RETRIES: '3', FAL_RETRY_BACKOFF_MS: '1', LOG_LEVEL: 'error',
});
const config = (await import('../../config.js')).default;
const { submitFalOnce, awaitFalJob } = await import('../../src/lib/fal.js');

test.after(() => fal.close());
test.afterEach(() => { for (const k of Object.keys(fal.opts)) delete fal.opts[k]; });

const T2I = 'openai/gpt-image-2.6/sunburst/text-to-image';
const ARGS = { prompt: 'a night-shift baker', image_size: { width: 1024, height: 1024 }, quality: 'high', reasoning_effort: 'medium', num_images: 1, output_format: 'png' };
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** What the mock has received so far, so each test reads its own deltas. */
const snapshot = () => ({
  requests: fal.requests.length,
  posts: fal.requests.filter((r) => r.method === 'POST').length,
  jobs: fal.imageJobs.length,
  imagePosts: fal.imagePosts(),
});
const since = (s) => {
  const now = snapshot();
  return { requests: now.requests - s.requests, posts: now.posts - s.posts, jobs: now.jobs - s.jobs, imagePosts: now.imagePosts - s.imagePosts };
};

test('happy path: ONE POST and a req id; awaitFalJob returns the result with zero additional POSTs', async () => {
  const s = snapshot();
  const job = await submitFalOnce(T2I, ARGS);
  assert.match(job.requestId, /^req_\d+$/);
  assert.notEqual(job.requestId, 'req_1', 'an image job, not the video mock\'s fixed id');
  assert.equal(job.endpoint, T2I);
  assert.deepEqual(since(s), { requests: 1, posts: 1, jobs: 1, imagePosts: 1 });
  assert.deepEqual(fal.imageJobs.at(-1), { id: job.requestId, path: T2I, args: ARGS }, 'the args arrived verbatim');
  assert.equal(fal.requests.at(-1).auth, 'Key fal-test');

  const r = await awaitFalJob(job, { intervalMs: 5, timeoutMs: 10000 });
  assert.equal(r.requestId, job.requestId);
  assert.equal(r.statusUrl, job.statusUrl);
  assert.equal(r.responseUrl, job.responseUrl);
  assert.equal(r.result.images.length, 1);
  const img = Buffer.from(await (await fetch(r.result.images[0].url)).arrayBuffer());
  assert.deepEqual(img.subarray(0, 8), PNG_SIG, 'the result url serves a real PNG');
  const d = since(s);
  assert.equal(d.posts, 1, 'awaiting added ZERO POSTs');
  assert.equal(d.jobs, 1);
});

test('imageSubmit5xx: exactly ONE POST; ambiguous — MAY be queued and billed, not retried', async () => {
  fal.opts.imageSubmit5xx = 1; // one 500 only: a retry WOULD succeed, so a second POST would show
  const s = snapshot();
  await assert.rejects(submitFalOnce(T2I, ARGS), (e) => {
    assert.equal(e.ambiguous, true);
    assert.equal(e.noRetry, true);
    assert.equal(e.status, 500);
    assert.match(e.message, /MAY already have been queued and billed/);
    assert.match(e.message, /NOT retried/);
    assert.match(e.message, /second POST would buy a second image/);
    return true;
  });
  const d = since(s);
  assert.equal(d.posts, 1, 'never re-sent');
  assert.equal(d.jobs, 1, 'the mock DID record the job — exactly why a retry would be a second paid image');
});

test('imageSubmitHang: ONE POST, aborted at requestTimeoutMs; ambiguous', async () => {
  fal.opts.imageSubmitHang = true;
  const s = snapshot();
  const t0 = Date.now();
  await assert.rejects(submitFalOnce(T2I, ARGS, { requestTimeoutMs: 200 }), (e) => {
    assert.equal(e.ambiguous, true);
    assert.equal(e.noRetry, true);
    assert.match(e.message, /MAY already have been queued/);
    return true;
  });
  assert.ok(Date.now() - t0 < 5000, 'bounded by requestTimeoutMs, not waited on');
  const d = since(s);
  assert.equal(d.posts, 1);
  assert.equal(d.jobs, 1, 'the hung POST reached the mock — it may be billed');
});

test('imageRateLimitTimes=2: 429, 429, then accepted — three POSTs, one job (only 429s are retried)', async () => {
  fal.opts.imageRateLimitTimes = 2;
  const s = snapshot();
  const job = await submitFalOnce(T2I, ARGS);
  assert.match(job.requestId, /^req_\d+$/);
  const d = since(s);
  assert.equal(d.posts, 3);
  assert.equal(d.imagePosts, 3, 'imagePosts() counts the rejected POSTs too');
  assert.equal(d.jobs, 1, 'a 429 queues nothing');
});

test('a closed port (ECONNREFUSED): the request never reached fal — not ambiguous, zero requests', async () => {
  // A port that was just free: listen, note it, close. Nothing is listening there now.
  const tmp = http.createServer();
  await new Promise((r) => tmp.listen(0, '127.0.0.1', r));
  const deadUrl = `http://127.0.0.1:${tmp.address().port}`;
  await new Promise((r) => tmp.close(r));

  const saved = config.fal.baseUrl;
  config.fal.baseUrl = deadUrl;
  const s = snapshot();
  try {
    await assert.rejects(submitFalOnce(T2I, ARGS), (e) => {
      assert.notEqual(e.ambiguous, true, 'provably never sent');
      assert.match(e.message, /never reached fal/);
      assert.doesNotMatch(e.message, /MAY already/);
      return true;
    });
  } finally { config.fal.baseUrl = saved; }
  assert.equal(since(s).requests, 0, 'the mock saw nothing at all');
});

test('a 422 validation answer: ONE POST, never retried', async () => {
  // The mock's generic submit answers a 422 that names a field, ONCE (`times: 1`): a retry would be
  // accepted, so any second POST would show up below.
  fal.opts.validationFailNaming = { field: 'image_size', times: 1 };
  const s = snapshot();
  await assert.rejects(submitFalOnce('submit', ARGS), (e) => {
    assert.equal(e.status, 422);
    assert.equal(e.noRetry, true);
    assert.notEqual(e.ambiguous, true, 'a 4xx is an answer: nothing was queued');
    assert.match(e.message, /image_size/, 'the body detail is kept');
    return true;
  });
  assert.equal(since(s).posts, 1);
  assert.equal(fal.opts.validationFailNaming.times, 0, 'the one 422 was served — and nothing came back for the next');
});

test('imageStatusFailOnce: awaitFalJob still completes, and the POST count stays ONE', async () => {
  const s = snapshot();
  const job = await submitFalOnce(T2I, ARGS);
  fal.opts.imageStatusFailOnce = true;
  const r = await awaitFalJob(job, { intervalMs: 5, timeoutMs: 20000 });
  assert.equal(r.result.images.length, 1);
  assert.equal(fal.opts.imageStatusFailOnce, false, 'the 500 really was served (the mock consumed the knob)');
  assert.ok(fal.requests.filter((q) => q.method === 'GET' && q.path === `/img/st/${job.requestId}`).length >= 2, 'the status GET was retried');
  assert.equal(since(s).posts, 1);
});

test('imageStatusFail: awaitFalJob throws with what a retrieve needs; once the outage clears the same job completes — still ONE POST', async () => {
  const s = snapshot();
  const job = await submitFalOnce(T2I, ARGS);
  fal.opts.imageStatusFail = true;
  await assert.rejects(awaitFalJob(job, { intervalMs: 5, timeoutMs: 20000 }), (e) => {
    assert.equal(e.accepted, true);
    assert.equal(e.requestId, job.requestId);
    assert.equal(e.statusUrl, job.statusUrl);
    assert.equal(e.responseUrl, job.responseUrl);
    return true;
  });
  assert.equal(since(s).posts, 1, 'accepted once; nothing re-POSTed after the failure');

  // "Check again": the same job handle, awaited again — GETs only.
  fal.opts.imageStatusFail = false;
  const r = await awaitFalJob(job, { intervalMs: 5, timeoutMs: 20000 });
  assert.equal(r.requestId, job.requestId);
  assert.equal(r.result.images.length, 1);
  const d = since(s);
  assert.equal(d.posts, 1, 'the retrieve bought nothing');
  assert.equal(d.jobs, 1);
});

test('a content-policy 422 on the result: awaitFalJob throws accepted:true with the token kept — ONE POST', async () => {
  fal.opts.imageRefusal = 'http422';
  const s = snapshot();
  const job = await submitFalOnce(T2I, ARGS);
  await assert.rejects(awaitFalJob(job, { intervalMs: 5, timeoutMs: 10000 }), (e) => {
    assert.equal(e.accepted, true);
    assert.equal(e.requestId, job.requestId);
    assert.match(e.message, /content_policy_violation/);
    return true;
  });
  assert.equal(since(s).posts, 1, 'a refused image is never re-rolled automatically');
});
