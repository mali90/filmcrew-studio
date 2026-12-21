// No FAL_KEY → the image path refuses BEFORE any request: zero hits at the fal mock, counted there.
// A file of its own because config.js snapshots FAL_KEY at import — the key has to be empty before
// the first import, not cleared afterwards.
import test from 'node:test';
import assert from 'node:assert/strict';
import { neutralizeDotenv } from '../helpers/env.js';
import { startFalServer } from '../helpers/fal-server.js';

const fal = await startFalServer();

neutralizeDotenv();
Object.assign(process.env, {
  FAL_BASE_URL: fal.baseUrl, FAL_KEY: '', FAL_API_KEY: '',
  FAL_MAX_RETRIES: '3', FAL_RETRY_BACKOFF_MS: '1', LOG_LEVEL: 'error',
});
const config = (await import('../../config.js')).default;
const { submitFalOnce, awaitFalJob } = await import('../../src/lib/fal.js');

test.after(() => fal.close());

const T2I = 'openai/gpt-image-2.6/sunburst/text-to-image';

test('submitFalOnce with no FAL_KEY throws before any request — the mock sees nothing', async () => {
  assert.equal(config.fal.apiKey, '', 'the snapshot really is keyless');
  await assert.rejects(submitFalOnce(T2I, { prompt: 'x', num_images: 1 }), /FAL_KEY not set/);
  assert.equal(fal.requests.length, 0);
  assert.equal(fal.imagePosts(), 0);
  assert.equal(fal.imageJobs.length, 0);
});

test('awaitFalJob with no FAL_KEY throws before any GET, keeping the job handle for a later retrieve', async () => {
  const job = { endpoint: T2I, requestId: 'req_9', statusUrl: `${fal.baseUrl}/img/st/req_9`, responseUrl: `${fal.baseUrl}/img/rs/req_9` };
  await assert.rejects(awaitFalJob(job, { intervalMs: 5, timeoutMs: 1000 }), (e) => {
    assert.match(e.message, /FAL_KEY not set/);
    assert.equal(e.accepted, true);
    assert.equal(e.requestId, 'req_9');
    assert.equal(e.statusUrl, job.statusUrl);
    assert.equal(e.responseUrl, job.responseUrl);
    return true;
  });
  assert.equal(fal.requests.length, 0);
});
