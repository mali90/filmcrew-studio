// THE money-safety file for fal image jobs: submitFalOnce + awaitFalJob (src/lib/fal.js).
//
// runFal (renders) re-POSTs the whole job on any post-accept failure, and its submit rides fetchRetry,
// which retries 5xx and timeouts. Acceptable for renders; NOT for cast images, whose promise is "one
// click, one charge per image". So images get their own pair, mirroring segmind.js:
//
//   submitFalOnce — the POST is sent with fetchRetry retries:0 inside its OWN loop, and retried ONLY
//                   when provably not accepted: HTTP 429, or a transport error isPreSendError() proves
//                   never left. Everything else stops on the first answer. A 5xx, a timeout, a reset —
//                   "possibly accepted" — is reported as ambiguous and NEVER re-POSTed.
//   awaitFalJob   — GETs only (they start no work, so they may retry). Every error it throws carries
//                   the request id and urls plus `accepted:true`, so the caller can record the image as
//                   `abandoned` with something a later `retrieve` can fetch.
//
// Everything runs against a STUBBED fetch (the shape of test/unit/segmind-retry.test.js), so each
// transport failure is exactly the one being classified. runFal itself is untouched and keeps its
// own tests (fal-retry, fal-client).
//
// TDD (red first, leg A1-4): submitFalOnce / awaitFalJob do not exist yet.
import test from 'node:test';
import assert from 'node:assert/strict';
import { neutralizeDotenv } from '../helpers/env.js';
import { armed, pending } from '../helpers/tdd.js';

neutralizeDotenv();
const BASE = 'http://fal.invalid';
Object.assign(process.env, {
  FAL_KEY: 'fal-test', FAL_API_KEY: '', FAL_BASE_URL: BASE,
  FAL_MAX_RETRIES: '3', FAL_RETRY_BACKOFF_MS: '1', LOG_LEVEL: 'error',
});
const config = (await import('../../config.js')).default;
const fal = await armed(() => import('../../src/lib/fal.js'), ['submitFalOnce', 'awaitFalJob', 'isContentPolicyError']);
const P = pending(fal, 'A1-4: src/lib/fal.js submitFalOnce/awaitFalJob');
const { submitFalOnce, awaitFalJob, isContentPolicyError } = fal ?? {};

// Belt and braces: nothing in this file may reach the network.
const realFetch = globalThis.fetch;
globalThis.fetch = async (url) => { throw new Error(`fal-submit-once.test.js: unexpected real fetch to ${url}`); };
test.after(() => { globalThis.fetch = realFetch; });

const ENDPOINT = 'openai/gpt-image-2.6/sunburst/text-to-image';
const ARGS = { prompt: 'a night-shift baker', image_size: { width: 1024, height: 1024 }, quality: 'high', reasoning_effort: 'medium', num_images: 1, output_format: 'png' };

/** Record every call and answer from `impl(call, opts)`; always restored. */
const withFetch = async (impl, fn) => {
  const prev = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    const call = { url: String(url), method: opts.method ?? 'GET', headers: { ...(opts.headers ?? {}) }, body: opts.body };
    calls.push(call);
    return impl(call, opts, calls.length);
  };
  try { await fn(calls); } finally { globalThis.fetch = prev; }
};
const json = (status, body) => new Response(body == null ? '' : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const accepted = () => json(200, { request_id: 'req_9', status_url: `${BASE}/st/req_9`, response_url: `${BASE}/rs/req_9` });
const causedBy = (code) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(`connect ${code}`), { code }) });
const posts = (calls) => calls.filter((c) => c.method === 'POST');

/** The ambiguous wording: may be queued AND billed, not retried, and why (a second POST buys a second image). */
function assertAmbiguous(e, status) {
  assert.equal(e.ambiguous, true, 'ambiguous');
  assert.equal(e.noRetry, true, 'noRetry');
  if (status !== undefined) assert.equal(e.status, status);
  assert.match(e.message, /may already have been queued/i);
  assert.match(e.message, /billed/i);
  assert.match(e.message, /not retried/i);
  assert.match(e.message, /second/i);
  return true;
}

// ── submitFalOnce: the happy path ───────────────────────────────────────────
test('an accepted submit returns the job handle — one POST, the key, the args verbatim', P, async () => {
  await withFetch(() => accepted(), async (calls) => {
    const job = await submitFalOnce(ENDPOINT, ARGS);
    assert.deepEqual(job, { endpoint: ENDPOINT, requestId: 'req_9', statusUrl: `${BASE}/st/req_9`, responseUrl: `${BASE}/rs/req_9` });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].url, `${BASE}/${ENDPOINT}`);
    assert.equal(calls[0].headers.Authorization, 'Key fal-test');
    assert.deepEqual(JSON.parse(calls[0].body), ARGS);
  });
});

test('missing status/response urls fall back to fal\'s documented request paths', P, async () => {
  await withFetch(() => json(200, { request_id: 'req_7' }), async () => {
    const job = await submitFalOnce(ENDPOINT, ARGS);
    assert.equal(job.statusUrl, `${BASE}/${ENDPOINT}/requests/req_7/status`);
    assert.equal(job.responseUrl, `${BASE}/${ENDPOINT}/requests/req_7`);
  });
});

test('no FAL_KEY → throws BEFORE any request', P, async () => {
  const saved = config.fal.apiKey;
  config.fal.apiKey = '';
  try {
    await withFetch(() => accepted(), async (calls) => {
      await assert.rejects(submitFalOnce(ENDPOINT, ARGS), /FAL_KEY/);
      assert.equal(calls.length, 0, 'zero requests');
    });
  } finally { config.fal.apiKey = saved; }
});

// ── provably NOT accepted → retried within FAL_MAX_RETRIES ──────────────────
test('HTTP 429 is a rejection — retried, and the third attempt is accepted', P, async () => {
  await withFetch((c, o, n) => (n <= 2 ? json(429, { detail: 'rate limited' }) : accepted()), async (calls) => {
    const job = await submitFalOnce(ENDPOINT, ARGS);
    assert.equal(job.requestId, 'req_9');
    assert.equal(posts(calls).length, 3);
  });
});

test('HTTP 429 forever stops at FAL_MAX_RETRIES attempts, and is not "ambiguous"', P, async () => {
  await withFetch(() => json(429, { detail: 'rate limited' }), async (calls) => {
    await assert.rejects(submitFalOnce(ENDPOINT, ARGS), (e) => {
      assert.notEqual(e.ambiguous, true);
      assert.equal(e.status, 429);
      return true;
    });
    assert.equal(posts(calls).length, 3, 'exactly FAL_MAX_RETRIES POSTs — never more');
  });
});

test('a connection REFUSED never left the machine — retried; one success ends it', P, async () => {
  await withFetch((c, o, n) => { if (n === 1) throw causedBy('ECONNREFUSED'); return accepted(); }, async (calls) => {
    const job = await submitFalOnce(ENDPOINT, ARGS);
    assert.equal(job.requestId, 'req_9');
    assert.equal(calls.length, 2);
  });
  await withFetch(() => { throw causedBy('ENOTFOUND'); }, async (calls) => {
    await assert.rejects(submitFalOnce(ENDPOINT, ARGS), (e) => { assert.notEqual(e.ambiguous, true); return true; });
    assert.equal(calls.length, 3, 'all FAL_MAX_RETRIES attempts — a pre-send failure is free to retry');
  });
});

// ── possibly accepted → ONE POST, reported as ambiguous ─────────────────────
for (const status of [500, 502, 503, 504]) {
  test(`HTTP ${status} on submit is ambiguous — exactly ONE POST, never re-sent`, P, async () => {
    await withFetch(() => json(status, { detail: 'upstream fell over' }), async (calls) => {
      await assert.rejects(submitFalOnce(ENDPOINT, ARGS), (e) => assertAmbiguous(e, status));
      assert.equal(posts(calls).length, 1, 'fetchRetry\'s own 5xx retry must not fire on a submit either');
    });
  });
}

test('a socket RESET (may have died after fal accepted) is ambiguous — ONE POST', P, async () => {
  await withFetch(() => { throw causedBy('ECONNRESET'); }, async (calls) => {
    await assert.rejects(submitFalOnce(ENDPOINT, ARGS), (e) => assertAmbiguous(e));
    assert.equal(calls.length, 1);
  });
});

test('our own request timeout (AbortError) is ambiguous — ONE POST', P, async () => {
  // fal accepts the body and never answers; the client's abort fires.
  const hang = (c, opts) => new Promise((_, reject) => {
    opts.signal?.addEventListener('abort', () => reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })));
  });
  await withFetch(hang, async (calls) => {
    const t0 = Date.now();
    await assert.rejects(submitFalOnce(ENDPOINT, ARGS, { requestTimeoutMs: 80 }), (e) => assertAmbiguous(e));
    assert.equal(calls.length, 1);
    assert.ok(Date.now() - t0 < 5000, 'requestTimeoutMs bounds the POST');
  });
});

test('an unknown transport error (not on the pre-send list) is ambiguous — ONE POST', P, async () => {
  await withFetch(() => { throw causedBy('UND_ERR_SOCKET'); }, async (calls) => {
    await assert.rejects(submitFalOnce(ENDPOINT, ARGS), (e) => assertAmbiguous(e));
    assert.equal(calls.length, 1);
  });
});

// ── deterministic answers → ONE POST, not ambiguous, detail kept ────────────
for (const status of [400, 401, 403, 404, 422]) {
  test(`HTTP ${status} is deterministic — ONE POST, noRetry, the body detail kept`, P, async () => {
    await withFetch(() => json(status, { detail: 'image_size must be one of the listed sizes' }), async (calls) => {
      await assert.rejects(submitFalOnce(ENDPOINT, ARGS), (e) => {
        assert.equal(e.noRetry, true);
        assert.notEqual(e.ambiguous, true, 'a 4xx is an answer: nothing was queued');
        assert.equal(e.status, status);
        assert.match(e.message, /image_size must be one of the listed sizes/);
        return true;
      });
      assert.equal(posts(calls).length, 1);
    });
  });
}

test('a content-policy 422 on submit keeps the content_policy_violation token', P, async () => {
  const body = { detail: [{ loc: ['body', 'prompt'], msg: 'Prompt was flagged.', type: 'content_policy_violation' }] };
  await withFetch(() => json(422, body), async (calls) => {
    await assert.rejects(submitFalOnce(ENDPOINT, ARGS), (e) => {
      assert.match(e.message, /content_policy_violation/);
      assert.equal(isContentPolicyError(e), true);
      return true;
    });
    assert.equal(calls.length, 1);
  });
});

test('a 2xx without request_id stops at ONE POST (noRetry)', P, async () => {
  await withFetch(() => json(200, { status: 'ok' }), async (calls) => {
    await assert.rejects(submitFalOnce(ENDPOINT, ARGS), (e) => { assert.equal(e.noRetry, true); return true; });
    assert.equal(calls.length, 1);
  });
});

// ── awaitFalJob: GETs only, never a POST ────────────────────────────────────
const JOB = { endpoint: ENDPOINT, requestId: 'req_9', statusUrl: `${BASE}/st/req_9`, responseUrl: `${BASE}/rs/req_9` };
const RESULT = { images: [{ url: 'https://cdn.example/i.png', width: 1024, height: 1024 }] };

test('awaitFalJob polls IN_QUEUE → IN_PROGRESS → COMPLETED, then GETs the result — zero POSTs', P, async () => {
  const states = ['IN_QUEUE', 'IN_PROGRESS', 'COMPLETED'];
  await withFetch((c) => (c.url === JOB.statusUrl ? json(200, { status: states.shift() ?? 'COMPLETED' }) : json(200, RESULT)), async (calls) => {
    const r = await awaitFalJob(JOB, { intervalMs: 5, timeoutMs: 10000 });
    assert.deepEqual(r, { endpoint: ENDPOINT, requestId: 'req_9', result: RESULT, statusUrl: JOB.statusUrl, responseUrl: JOB.responseUrl });
    assert.equal(posts(calls).length, 0, 'NEVER a POST after acceptance');
    assert.equal(calls.filter((c) => c.url === JOB.statusUrl).length, 3);
    assert.equal(calls.filter((c) => c.url === JOB.responseUrl).length, 1);
    for (const c of calls) assert.equal(c.headers.Authorization, 'Key fal-test', 'status/result GETs are authenticated');
  });
});

test('the first poll is immediate (no interval wait before it)', P, async () => {
  await withFetch((c) => (c.url === JOB.statusUrl ? json(200, { status: 'COMPLETED' }) : json(200, RESULT)), async () => {
    const t0 = Date.now();
    await awaitFalJob(JOB, { intervalMs: 20000, timeoutMs: 60000 });
    assert.ok(Date.now() - t0 < 2000, 'resolved without waiting an interval');
  });
});

/** Every awaitFalJob failure is "accepted, outcome unknown" — with what a retrieve needs. */
function assertAccepted(e) {
  assert.equal(e.accepted, true, 'accepted:true');
  assert.equal(e.requestId, 'req_9');
  assert.equal(e.statusUrl, JOB.statusUrl);
  assert.equal(e.responseUrl, JOB.responseUrl);
  return true;
}

test('a non-COMPLETED terminal status throws with the request id and accepted:true — zero POSTs', P, async () => {
  for (const status of ['ERROR', 'FAILED']) {
    await withFetch(() => json(200, { status, error: 'worker crashed' }), async (calls) => {
      await assert.rejects(awaitFalJob(JOB, { intervalMs: 5, timeoutMs: 5000 }), (e) => {
        assertAccepted(e);
        assert.equal(e.jobState, status, 'fal itself said the job failed: final');
        return true;
      });
      assert.equal(posts(calls).length, 0);
    });
  }
});

// A 200 that is not a fal status (a proxy's HTML page, an empty body, a state name fal adds later)
// says nothing about the job. It must NOT be tagged as the job's own end: image-gen reads `jobState`
// as "final failure", and the image would be unretrievable although it may be paid for.
test('an unreadable or unknown status ends the wait WITHOUT jobState — the image stays retrievable', P, async () => {
  const answers = [
    () => new Response('<!doctype html><html><body>Bad gateway</body></html>', { status: 200, headers: { 'content-type': 'text/html' } }),
    () => new Response('', { status: 200 }),
    () => json(200, { request_id: 'req_9' }),
    () => json(200, { status: 'SUSPENDED_FOR_REVIEW' }),
  ];
  for (const answer of answers) {
    await withFetch(() => answer(), async (calls) => {
      await assert.rejects(awaitFalJob(JOB, { intervalMs: 5, timeoutMs: 5000 }), (e) => {
        assertAccepted(e);
        assert.equal(e.jobState, undefined, `no jobState for: ${e.message}`);
        return true;
      });
      assert.equal(posts(calls).length, 0);
    });
  }
});

test('an aborted signal stops the polling: no GET after the abort, no timer left running', P, async () => {
  const ctrl = new AbortController();
  await withFetch(() => json(200, { status: 'IN_PROGRESS' }), async (calls) => {
    const t0 = Date.now();
    const waiting = awaitFalJob(JOB, { intervalMs: 10000, timeoutMs: 600000, signal: ctrl.signal });
    await new Promise((r) => setTimeout(r, 50)); // the first poll has run; the 10 s wait has begun
    ctrl.abort();
    await assert.rejects(waiting, (e) => {
      assertAccepted(e);
      assert.equal(e.aborted, true);
      assert.equal(e.jobState, undefined);
      return true;
    });
    assert.ok(Date.now() - t0 < 2000, 'the interval wait ended at the abort');
    const n = calls.length;
    assert.equal(n, 1, 'one status poll, then nothing');
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(calls.length, n, 'no GET after the abort');
  });
  // Already aborted: not even the first poll.
  await withFetch(() => json(200, { status: 'COMPLETED' }), async (calls) => {
    await assert.rejects(awaitFalJob(JOB, { intervalMs: 5, timeoutMs: 5000, signal: AbortSignal.abort() }), assertAccepted);
    assert.equal(calls.length, 0);
  });
});

test('a 4xx result (e.g. a moderation 422) throws with accepted:true — zero POSTs', P, async () => {
  const flagged = { detail: [{ loc: ['body', 'generated_image'], msg: 'Output image has sensitive content.', type: 'content_policy_violation' }] };
  await withFetch((c) => (c.url === JOB.statusUrl ? json(200, { status: 'COMPLETED' }) : json(422, flagged)), async (calls) => {
    await assert.rejects(awaitFalJob(JOB, { intervalMs: 5, timeoutMs: 5000 }), (e) => {
      assertAccepted(e);
      assert.match(e.message, /content_policy_violation/, 'the token survives for the refusal classifier');
      return true;
    });
    assert.equal(posts(calls).length, 0);
  });
});

test('a failing status poll (404) throws with accepted:true — zero POSTs', P, async () => {
  await withFetch(() => json(404, { detail: 'Request not found' }), async (calls) => {
    await assert.rejects(awaitFalJob(JOB, { intervalMs: 5, timeoutMs: 5000 }), assertAccepted);
    assert.equal(posts(calls).length, 0);
  });
});

test('a job that never finishes times out with accepted:true — zero POSTs', P, async () => {
  await withFetch(() => json(200, { status: 'IN_PROGRESS' }), async (calls) => {
    await assert.rejects(awaitFalJob(JOB, { intervalMs: 5, timeoutMs: 120 }), assertAccepted);
    assert.equal(posts(calls).length, 0);
  });
});
