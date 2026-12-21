// The zero-spend demo harness, booted for real. demo-harness.test.js reads dev/demo.js as SOURCE
// (it starts servers on import, so it cannot be imported into a test process); this one runs it as
// the child process Playwright runs, on a port of its own, and asserts the two facts an e2e spec
// depends on before it can drive a Segmind run:
//   * /__demo/health names BOTH mock base urls — proof the Segmind mock actually came up, not just
//     that demo.js mentions it;
//   * /__demo/segmind-opts writes through to the mock's live `opts`, which is how a failure-mode
//     spec ("insufficient credits", "content policy") arms the Segmind side at runtime.
// …and the two the cast creator's spec depends on: /__demo/image-requests reports the bytes the mocks
// really received, and /__demo/llm-calls the calls a real child really made.
// The child is killed with SIGTERM at the end — which also exercises the handler that closes both
// mocks, the thing that otherwise wedges the next `npm run demo` on EADDRINUSE.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const HOST_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const { IMAGE_MODELS } = await import(path.join(HOST_ROOT, 'src/lib/image-models.js'));
const { solidPng } = await import(path.join(HOST_ROOT, 'test/helpers/png.js'));

/** An OS-assigned free port, released before the child claims it (demo.js takes a fixed port). */
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});

/** Boot dev/demo.js and resolve once it answers, or reject with whatever it printed. */
async function startDemo(port) {
  const child = spawn(process.execPath, [path.join(HOST_ROOT, 'web/server/dev/demo.js')], {
    cwd: HOST_ROOT,
    env: { ...process.env, WEB_PORT: String(port), WEB_NO_OPEN: '1', LOG_LEVEL: 'error' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  const url = `http://127.0.0.1:${port}/__demo/health`;
  for (let i = 0; i < 100; i += 1) {
    if (child.exitCode !== null) throw new Error(`demo.js exited early (${child.exitCode}): ${stderr.slice(-500)}`);
    try {
      const res = await fetch(url);
      if (res.ok) return { child, health: await res.json(), stderr: () => stderr };
    } catch { /* not listening yet */ }
    await sleep(200);
  }
  child.kill('SIGKILL');
  throw new Error(`demo.js never answered ${url}: ${stderr.slice(-500)}`);
}

test('the demo seeds a cut with one whole join and one broken one', async () => {
  const port = await freePort();
  const { child, health } = await startDemo(port);
  const get = async (p) => {
    const res = await fetch(`http://127.0.0.1:${port}${p}`);
    assert.equal(res.status, 200, `GET ${p}`);
    return res.json();
  };
  try {
    assert.equal(health.seededRun, 'web-demo-seam', 'health names the seeded run so a walkthrough can find it');
    const { run } = await get(`/api/runs/${health.seededRun}`);

    // It is a REVIEWABLE run: three clips on disk and a master to play them from. Without this the
    // review stage never mounts and none of the WS2 surfaces exist to be walked.
    assert.equal(run.status, 'review');
    assert.deepEqual(run.latestRender.jobs.map((j) => j.jobId), ['K1', 'K2', 'K3']);
    assert.ok(run.latestRender.jobs.every((j) => j.clipUrl), 'every segment has a playable clip');
    assert.ok(run.latestRender.masterUrl, 'the cut has a master');

    // The point of the fixture, read back through the same rule the review page draws from: K2 was
    // re-rendered under K3, so K2's own join holds and the one after it is broken. A seed that
    // drifted into an all-intact chain would still look fine on screen and quietly stop
    // demonstrating anything.
    assert.deepEqual(
      run.continuity.map((c) => [c.jobId, c.continuesFromPrev, c.reason]),
      [['K1', false, 'no-prev'], ['K2', true, 'source-matches'], ['K3', false, 'source-replaced']],
    );
    assert.ok(run.continuity.every((c) => c.confidence === 'recorded'), 'recorded lineage, not a reconstruction');
    // Ids only — the same contract every serialized run keeps.
    assert.ok(!JSON.stringify(run.continuity).includes('/'), 'no filesystem path reaches the client');

    // The prompt sheet has something to show for every segment, and K2 — the re-rendered one — can
    // be read back as it was sent in BOTH takes, which is what makes the version picker demoable.
    const prompts = await get(`/api/runs/${health.seededRun}/prompts`);
    assert.deepEqual(prompts.jobs, ['K1', 'K2', 'K3']);
    // `maxBytes: null` is legitimate, not unmetered: Seedance ships with NO whole-prompt cap, so
    // every Seedance view sends null and the meter shows the count alone. The demo seeds a Kling run
    // today (500 B × segments), but re-seeding it on a Seedance backend must not fail here.
    assert.ok(prompts.prompts.every((p) => p.bytes > 0 && (p.maxBytes == null || p.maxBytes > 0)), 'each prompt is metered');
    assert.deepEqual(prompts.prompts.find((p) => p.jobId === 'K2').availableTakes, ['t2', 't1']);
    const sent = await get(`/api/runs/${health.seededRun}/prompt?job=K2&take=t1`);
    assert.equal(sent.source, 'take');
    assert.ok(sent.prompt.length > 0);
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => child.on('exit', r));
  }
});

test('the demo serves both provider mocks and lets e2e arm the Segmind one', async () => {
  const port = await freePort();
  const { child, health } = await startDemo(port);
  try {
    assert.equal(health.demo, true);
    for (const [provider, base] of [['fal', health.fal], ['segmind', health.segmind]]) {
      assert.match(String(base), /^http:\/\/127\.0\.0\.1:\d+$/, `${provider} mock is a local base url`);
    }
    assert.notEqual(health.fal, health.segmind, 'two servers, not one url reported twice');

    // Arm a Segmind failure mode the way a spec does, and read the mock's own opts back.
    const res = await fetch(`http://127.0.0.1:${port}/__demo/segmind-opts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ insufficientCredits: true, processingHits: 2 }),
    });
    assert.equal(res.status, 200);
    const { opts } = await res.json();
    assert.equal(opts.insufficientCredits, true);
    assert.equal(opts.processingHits, 2);

    // …and disarm it, so the harness is left the way it was found.
    const back = await fetch(`http://127.0.0.1:${port}/__demo/segmind-opts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ insufficientCredits: false, processingHits: 0 }),
    });
    assert.equal((await back.json()).opts.insufficientCredits, false);

    // The cast creator's side (leg A2): its own counter, read without moving it, and its own switch,
    // which takes image knobs only and refuses anything else as a whole — through the app's {error,
    // hint} handler, with neither mock touched.
    const imageSubmits = async () => (await fetch(`http://127.0.0.1:${port}/__demo/image-submits`)).json();
    assert.deepEqual(await imageSubmits(), { fal: 0, segmind: 0 });
    assert.deepEqual(await imageSubmits(), { fal: 0, segmind: 0 }, 'reading the count never moves it');
    const imageOpts = (body) => fetch(`http://127.0.0.1:${port}/__demo/image-opts`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const armed = await imageOpts({ fal: { imageRefusal: 'nsfw' }, segmind: { imageShape: 'images' } });
    assert.equal(armed.status, 200);
    const armedOpts = await armed.json();
    assert.equal(armedOpts.fal.imageRefusal, 'nsfw');
    assert.equal(armedOpts.segmind.imageShape, 'images');
    const refused = await imageOpts({ fal: { imageRefusal: false, validationFail: true } });
    assert.equal(refused.status, 400, 'a render knob is not armed through the image switch');
    assert.match((await refused.json()).error, /validationFail/);
    const after = await (await imageOpts({})).json();
    assert.equal(after.fal.imageRefusal, 'nsfw', 'the refused body changed nothing — not even its image key');
    assert.ok(!after.fal.validationFail, 'and armed no render failure mode');
    const reset = await imageOpts({ fal: { imageRefusal: null }, segmind: { imageShape: null } });
    assert.equal(reset.status, 200);
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => child.on('exit', r));
  }
});

test('the demo reports what each image was drawn from, as the mocks received it', async () => {
  const port = await freePort();
  const { child, health } = await startDemo(port);
  const read = async (p) => (await fetch(`http://127.0.0.1:${port}${p}`)).json();
  // straight to the mocks, the way a child submits
  const submit = async (url, args) => {
    const headers = { 'content-type': 'application/json', authorization: 'Key demo-key', 'x-api-key': 'demo-key' };
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ prompt: 'p', ...args }) });
    assert.ok(res.ok, `POST ${url}: ${res.status}`);
  };
  try {
    assert.deepEqual(await read('/__demo/image-requests'), { fal: [], segmind: [] });
    const { fal, segmind } = IMAGE_MODELS['gpt-image-2.6-sunburst'].providers;
    const look = solidPng(16, 16, [180, 40, 90]);
    const image_urls = [`data:image/png;base64,${look.toString('base64')}`];
    const drawnFrom = [createHash('sha256').update(look).digest('hex')];
    await submit(`${health.fal}/${fal.t2i}`, {});
    await submit(`${health.fal}/${fal.edit}`, { image_urls });
    await submit(`${health.segmind}/v2/${segmind.edit}`, { image_urls });
    await submit(`${health.fal}/submit`, { image_urls }); // a render with a picture: not an image submit

    const expected = {
      fal: [{ path: `/${fal.t2i}`, inputs: [] }, { path: `/${fal.edit}`, inputs: drawnFrom }],
      segmind: [{ path: `/v2/${segmind.edit}`, inputs: drawnFrom }],
    };
    assert.deepEqual(await read('/__demo/image-requests'), expected);
    assert.deepEqual(await read('/__demo/image-requests'), expected, 'reading the log adds nothing to it');
    assert.deepEqual(await read('/__demo/image-submits'), { fal: 2, segmind: 1 }, 'one row per submit counted');
    assert.deepEqual(await read('/__demo/submits'), { fal: 1, segmind: 0 });
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => child.on('exit', r));
  }
});

test('the demo counts the LLM calls its own children make, from zero at every boot', async () => {
  // what the last demo left behind
  const dump = path.join(HOST_ROOT, 'runs-demo', '.llm-calls');
  fs.mkdirSync(dump, { recursive: true });
  fs.writeFileSync(path.join(dump, 'prompt-000-1.txt'), '# CAST PROFILE DRAFT');

  const port = await freePort();
  const { child } = await startDemo(port);
  const call = async (method, p, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${p}`, {
      method, ...(body && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
    assert.ok(res.ok, `${method} ${p}: ${res.status}`);
    return res.json();
  };
  let draft;
  try {
    assert.deepEqual(await call('GET', '/__demo/llm-calls'), { total: 0, profile: 0 }, 'an earlier demo\'s calls are not this one\'s');

    ({ draft } = await call('POST', '/api/cast/drafts', { name: `Smoke ${port}`, description: 'A lamplighter who counts every lamp', style: '3d-animated' }));
    await call('POST', `/api/cast/drafts/${draft.id}/profile`, { clientToken: `smoke-${port}` });
    const state = async () => (await call('GET', `/api/cast/drafts/${draft.id}`)).draft.profile.state;
    for (let i = 0; i < 100 && ['queued', 'running'].includes(await state()); i += 1) await sleep(100);
    assert.equal(await state(), 'ready', 'a real cast-profile child asked the fake LLM and recorded its answer');
    assert.deepEqual(await call('GET', '/__demo/llm-calls'), { total: 1, profile: 1 });

    fs.writeFileSync(path.join(dump, 'notes.txt'), '# CAST PROFILE DRAFT');
    assert.deepEqual(await call('GET', '/__demo/llm-calls'), { total: 1, profile: 1 }, 'only the prompts themselves are calls');
    assert.deepEqual(await call('GET', '/__demo/image-submits'), { fal: 0, segmind: 0 }, 'a profile is not an image');
    const runs = await call('GET', '/api/runs');
    assert.ok(!JSON.stringify(runs).includes('llm-calls'), 'the folder of prompts is not listed as a run');
  } finally {
    // the demo's workspace outlives this test; a draft left in it must not hide why the test failed
    if (draft) {
      const url = `/api/cast/drafts/${draft.id}`;
      await call('GET', url).then(({ draft: latest }) =>
        call('DELETE', `${url}?images=0&done=0&updatedAt=${encodeURIComponent(latest.updatedAt)}`)).catch(() => {});
    }
    child.kill('SIGTERM');
    await new Promise((r) => child.on('exit', r));
  }
});
