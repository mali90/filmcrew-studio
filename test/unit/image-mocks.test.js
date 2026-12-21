// The contract of the image-mode MOCKS every cast test runs on (no keys, no network, no spend).
// The money-safety specs count requests AT these mocks, so the mocks themselves are pinned here.
//
// test/helpers/fal-server.js — image mode. A POST whose path (minus the leading '/') is a fal t2i or
// edit endpoint of an IMAGE_MODELS entry is an IMAGE SUBMIT; every other POST keeps today's video
// behaviour BYTE-IDENTICAL (fixed req_1, /st/, /rs/video — web/server/dev/demo.js and many tests rely
// on it). Image submits get UNIQUE `req_<n>` ids; their status answers COMPLETED and their result is
// `{ images:[{url,width,height,content_type}], usage?:{cost} }`, the url serving real PNG bytes with no
// auth. Mutable `opts` knobs (all optional, read at request time):
//   imageRefusal        'http422' → the result GET answers 422 with a content_policy_violation detail
//                       'empty'   → the result is { images: [] }
//                       'nsfw'    → the result carries has_nsfw_concepts:[true]
//   imageRefusalTimes   N → only the first N image jobs SUBMITTED are refused (default: all)
//   imageStatusFailOnce the first image status GET answers HTTP 500, later ones are normal
//   imageStatusFail     every image status GET answers HTTP 500 while set
//   imageSubmit5xx      N (or true = all) → the next N image submits answer HTTP 500
//   imageSubmitHang     image submits are recorded but NEVER answered (the client must abort)
//   imageCost           a number → the result carries usage:{cost}
//   imageNotPng         the image download serves HTML instead of a PNG
//   imageDelayMs        the result GET waits this long before answering (overlap for concurrency tests)
//
// test/helpers/segmind-server.js — image mode. A POST to /v2/<slug> where slug is a Segmind slug of an
// IMAGE_MODELS entry queues as today; its result is `{ output: '<url>' }` (a STRING), the url serving
// PNG bytes with no auth. Every existing knob (submitFailTimes, submitHang, contentPolicy, failed,
// cost, …) applies unchanged; other slugs keep `{ video:{url} }`.
//
// test/helpers/fake-llm.mjs — a prompt containing `# CAST PROFILE DRAFT` is answered with a canned
// Markdown profile that has Wren's four `##` headings and the literal text `fake-llm cast profile`.
//
// TDD (red first, leg A1-4/A1-8): the image modes and the canned profile do not exist yet.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { startFalServer } from '../helpers/fal-server.js';
import { startSegmindServer } from '../helpers/segmind-server.js';
import { ROOT } from '../helpers/fixtures.js';
import { armed, pending } from '../helpers/tdd.js';

const models = await armed(() => import('../../src/lib/image-models.js'), ['IMAGE_MODELS']);
const P = pending(models, 'A1-4: image-mode mocks (fal-server.js, segmind-server.js) need src/lib/image-models.js');

const fal = await startFalServer();
const sg = await startSegmindServer();
test.after(async () => { await fal.close(); await sg.close(); });

const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const FAL_PATHS = ['openai/gpt-image-2.6/sunburst/text-to-image', 'openai/gpt-image-2.6/sunburst/edit', 'openai/gpt-image-2.6/flare/text-to-image', 'openai/gpt-image-2.6/flare/edit', 'google/nano-banana-3', 'google/nano-banana-3/edit'];
const SG_SLUGS = ['gpt-image-2.6-sunburst', 'gpt-image-2.6-flare', 'nano-banana-3'];

const postJson = (url, body, headers = {}) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const reset = () => {
  for (const k of ['imageRefusal', 'imageRefusalTimes', 'imageStatusFailOnce', 'imageStatusFail', 'imageSubmit5xx', 'imageSubmitHang', 'imageCost', 'imageNotPng', 'imageDelayMs']) delete fal.opts[k];
  Object.assign(sg.opts, { submitFailTimes: 0, contentPolicy: false, failed: false });
};
test.afterEach(reset);

/** Submit one fal image job and follow it to the result body. */
async function falImage(p = FAL_PATHS[0]) {
  const sub = await postJson(`${fal.baseUrl}/${p}`, { prompt: 'x', num_images: 1 }, { authorization: 'Key k' });
  assert.equal(sub.status, 200);
  const job = await sub.json();
  const st = await fetch(job.status_url, { headers: { authorization: 'Key k' } });
  const res = await fetch(job.response_url, { headers: { authorization: 'Key k' } });
  return { job, st, res };
}

// ── fal: video behaviour is untouched ───────────────────────────────────────
test('fal mock: a generic POST still answers the fixed req_1 with /st/ and /rs/video', async () => {
  for (let i = 0; i < 2; i++) {
    const r = await (await postJson(`${fal.baseUrl}/submit`, { prompt: 'p' })).json();
    assert.deepEqual(r, { request_id: 'req_1', status_url: `${fal.baseUrl}/st/req_1`, response_url: `${fal.baseUrl}/rs/video` });
  }
  assert.deepEqual(await (await fetch(`${fal.baseUrl}/rs/video`)).json(), { video: { url: `${fal.baseUrl}/dl/out.mp4` } });
});

// ── fal: image mode ─────────────────────────────────────────────────────────
test('fal mock: every registry image endpoint is an image submit with a UNIQUE req_<n>', P, async () => {
  const ids = [];
  for (const p of FAL_PATHS) {
    const { job, st, res } = await falImage(p);
    assert.match(job.request_id, /^req_\d+$/);
    ids.push(job.request_id);
    assert.equal((await st.json()).status, 'COMPLETED');
    const body = await res.json();
    assert.ok(Array.isArray(body.images) && body.images.length === 1, `${p}: images[]`);
    assert.ok(body.images[0].url && Number.isInteger(body.images[0].width) && Number.isInteger(body.images[0].height));
    const img = Buffer.from(await (await fetch(body.images[0].url)).arrayBuffer());
    assert.deepEqual(img.subarray(0, 8), SIG, `${p}: the image url serves a real PNG`);
  }
  assert.equal(new Set(ids).size, ids.length, 'ids are unique');
  assert.ok(!ids.includes('req_1'), 'never the video mock\'s fixed id');
  const recorded = fal.requests.filter((r) => r.method === 'POST' && FAL_PATHS.includes(r.path.slice(1)));
  assert.ok(recorded.length >= FAL_PATHS.length, 'image submits are recorded with their path');
  assert.deepEqual(JSON.parse(recorded.at(-1).body), { prompt: 'x', num_images: 1 }, '…and their body');
});

test('fal mock: imageCost → usage.cost', P, async () => {
  fal.opts.imageCost = 0.039;
  const { res } = await falImage('google/nano-banana-3');
  assert.equal((await res.json()).usage.cost, 0.039);
});

test('fal mock: the three refusal shapes, and imageRefusalTimes', P, async () => {
  fal.opts.imageRefusal = 'http422';
  const a = await falImage();
  assert.equal(a.res.status, 422);
  assert.match(await a.res.text(), /content_policy_violation/);

  fal.opts.imageRefusal = 'empty';
  assert.deepEqual((await (await falImage()).res.json()).images, []);

  fal.opts.imageRefusal = 'nsfw';
  const n = await (await falImage()).res.json();
  assert.deepEqual(n.has_nsfw_concepts, [true]);

  fal.opts.imageRefusal = 'nsfw';
  fal.opts.imageRefusalTimes = 1;
  const first = await (await falImage()).res.json();
  const second = await (await falImage()).res.json();
  assert.deepEqual(first.has_nsfw_concepts, [true], 'the first job submitted is refused');
  assert.ok(!second.has_nsfw_concepts?.includes(true), 'the next one is not');
});

test('fal mock: imageStatusFailOnce / imageStatusFail', P, async () => {
  fal.opts.imageStatusFailOnce = true;
  const sub = await (await postJson(`${fal.baseUrl}/${FAL_PATHS[0]}`, { prompt: 'x' })).json();
  assert.equal((await fetch(sub.status_url)).status, 500);
  assert.equal((await fetch(sub.status_url)).status, 200, 'once');
  delete fal.opts.imageStatusFailOnce;

  fal.opts.imageStatusFail = true;
  const sub2 = await (await postJson(`${fal.baseUrl}/${FAL_PATHS[0]}`, { prompt: 'x' })).json();
  assert.equal((await fetch(sub2.status_url)).status, 500);
  assert.equal((await fetch(sub2.status_url)).status, 500, 'persistent while set');
  delete fal.opts.imageStatusFail;
  assert.equal((await fetch(sub2.status_url)).status, 200, 'the same job answers once cleared (retrieve works)');
});

test('fal mock: imageSubmit5xx counts down; imageNotPng serves HTML', P, async () => {
  fal.opts.imageSubmit5xx = 1;
  assert.equal((await postJson(`${fal.baseUrl}/${FAL_PATHS[0]}`, { prompt: 'x' })).status, 500);
  assert.equal((await postJson(`${fal.baseUrl}/${FAL_PATHS[0]}`, { prompt: 'x' })).status, 200);

  fal.opts.imageNotPng = true;
  const body = await (await falImage()).res.json();
  const bytes = Buffer.from(await (await fetch(body.images[0].url)).arrayBuffer());
  assert.notDeepEqual(bytes.subarray(0, 8), SIG);
  assert.match(bytes.toString('utf8'), /<html/i);
});

test('fal mock: imageSubmitReject answers the 4xx and records NO job (a rejection queues nothing)', P, async () => {
  fal.opts.imageSubmitReject = { status: 422, detail: [{ loc: ['body', 'prompt'], msg: 'flagged', type: 'content_policy_violation' }] };
  try {
    const jobs = fal.imageJobs.length;
    const posts = fal.imagePosts();
    const r = await postJson(`${fal.baseUrl}/${FAL_PATHS[0]}`, { prompt: 'x' });
    assert.equal(r.status, 422);
    assert.match(await r.text(), /content_policy_violation/);
    assert.equal(fal.imageJobs.length, jobs, 'no job recorded');
    assert.equal(fal.imagePosts() - posts, 1, 'the POST itself is still counted');
  } finally { delete fal.opts.imageSubmitReject; }
  assert.equal((await postJson(`${fal.baseUrl}/${FAL_PATHS[0]}`, { prompt: 'x' })).status, 200, 'cleared → accepted again');
});

test('fal mock: imageSubmitHang records the POST and never answers', P, async () => {
  fal.opts.imageSubmitHang = true;
  const before = fal.requests.length;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 150);
  await assert.rejects(fetch(`${fal.baseUrl}/${FAL_PATHS[0]}`, { method: 'POST', body: '{"prompt":"x"}', signal: ctrl.signal }));
  clearTimeout(t);
  assert.equal(fal.requests.length - before, 1, 'the POST reached the mock (it may be billed)');
});

// ── Segmind: image mode ─────────────────────────────────────────────────────
test('segmind mock: image slugs return { output: <url string> } serving a PNG with no auth; metrics.cost', P, async () => {
  sg.opts.cost = 0.0555;
  for (const slug of SG_SLUGS) {
    const sub = await (await postJson(`${sg.baseUrl}/v2/${slug}`, { prompt: 'x', output_format: 'png' }, { 'x-api-key': 'sk' })).json();
    const st = await (await fetch(sub.status_url, { headers: { 'x-api-key': 'sk' } })).json();
    assert.equal(st.status, 'COMPLETED');
    assert.equal(st.metrics.cost, 0.0555);
    const out = await (await fetch(sub.response_url, { headers: { 'x-api-key': 'sk' } })).json();
    assert.equal(typeof out.output, 'string', `${slug}: output is a url string`);
    const before = sg.requests.length;
    const img = Buffer.from(await (await fetch(out.output)).arrayBuffer());
    assert.deepEqual(img.subarray(0, 8), SIG, `${slug}: a real PNG`);
    assert.equal(sg.requests[before].apiKey, undefined, 'downloaded without the key');
  }
});

test('segmind mock: a non-image slug keeps the video result', P, async () => {
  const sub = await (await postJson(`${sg.baseUrl}/v2/seedance-2.5`, { prompt: 'x' }, { 'x-api-key': 'sk' })).json();
  const out = await (await fetch(sub.response_url, { headers: { 'x-api-key': 'sk' } })).json();
  assert.ok(out.video?.url, 'video shape unchanged');
});

// ── fake LLM ────────────────────────────────────────────────────────────────
const FAKE = path.join(ROOT, 'test/helpers/fake-llm.mjs');
test('fake-llm: a # CAST PROFILE DRAFT prompt gets the canned Markdown profile', () => {
  const r = spawnSync(process.execPath, [FAKE], { input: '# CAST PROFILE DRAFT\nName: Bea\nDescription: a baker', encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  for (const h of ['## Personality & voice', '## Behaviour & running gags', '## World & style', "## Do / Don't"]) assert.ok(r.stdout.includes(h), h);
  assert.ok(r.stdout.includes('fake-llm cast profile'));
  assert.ok(!r.stdout.trim().startsWith('{'), 'not the planner spec JSON');
});

test('fake-llm: every other prompt still gets the planner spec JSON', () => {
  const r = spawnSync(process.execPath, [FAKE], { input: 'plan a film', encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(JSON.parse(r.stdout).kling, 'the golden spec');
});
