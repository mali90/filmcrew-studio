// fetchTextRetry (src/lib/util.js): the cast-image queue GETs and submits. Unlike fetchRetry, its
// timeout covers the BODY, an optional deadline caps every attempt and every backoff (a Retry-After
// included) and starts no attempt past it, and an optional signal cuts an attempt or a backoff short.
// Each claim is counted at a local server, never read from a log.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { fetchTextRetry } from '../../src/lib/util.js';

let hits = 0;
let mode = 'ok';
const server = http.createServer((req, res) => {
  hits += 1;
  if (mode === '429') { res.writeHead(429, { 'retry-after': '5' }); res.end('slow down'); return; }
  if (mode === 'big') { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"output":"'); res.end(`${'A'.repeat(4096)}"}`); return; }
  if (mode === 'stall') { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"status":'); return; }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end('{"status":"COMPLETED"}');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/st`;
test.after(() => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }));
test.beforeEach(() => { hits = 0; mode = 'ok'; });

test('the body is read under the timeout: an answer that stalls after its headers is cut off', async () => {
  mode = 'stall';
  const t0 = Date.now();
  await assert.rejects(fetchTextRetry(url, {}, { retries: 0, timeoutMs: 200 }));
  assert.ok(Date.now() - t0 < 2000, `${Date.now() - t0} ms`);
  assert.equal(hits, 1);
});

test('a Retry-After longer than the deadline is cut to it, and no attempt starts past the deadline', async () => {
  mode = '429';
  const t0 = Date.now();
  const r = await fetchTextRetry(url, {}, { retries: 2, deadline: Date.now() + 150 });
  assert.ok(Date.now() - t0 < 1500, `bounded by the deadline, not the 5 s Retry-After (${Date.now() - t0} ms)`);
  assert.equal(hits, 1, 'no second GET once the deadline has passed');
  assert.equal(r.status, 429, 'the last answer is returned for the caller to judge');
});

test('a cancel during the backoff ends it at once and sends nothing more', async () => {
  mode = '429';
  const ctrl = new AbortController();
  setTimeout(() => ctrl.abort(), 100);
  const t0 = Date.now();
  await assert.rejects(fetchTextRetry(url, {}, { retries: 2, signal: ctrl.signal }), (e) => e.aborted === true);
  assert.ok(Date.now() - t0 < 1500, `${Date.now() - t0} ms of a 5 s backoff`);
  assert.equal(hits, 1);
});

test('a cancel cuts an attempt in flight (a stalled body) too', async () => {
  mode = 'stall';
  const ctrl = new AbortController();
  setTimeout(() => ctrl.abort(), 100);
  const t0 = Date.now();
  await assert.rejects(fetchTextRetry(url, {}, { retries: 2, timeoutMs: 60000, signal: ctrl.signal }), (e) => e.aborted === true);
  assert.ok(Date.now() - t0 < 1500, `${Date.now() - t0} ms`);
  assert.equal(hits, 1);
});

test('a normal answer comes back as {status, ok, text}', async () => {
  assert.deepEqual(await fetchTextRetry(url, {}, { retries: 0 }), { status: 200, ok: true, text: '{"status":"COMPLETED"}' });
});

test('a deadline that has already passed sends nothing at all', async () => {
  await assert.rejects(fetchTextRetry(url, {}, { retries: 2, deadline: Date.now() - 1 }), /deadline has passed/);
  assert.equal(hits, 0);
});

test('a redirect is refused: the provider key is never carried to the host it points at', async () => {
  let foreignHits = 0;
  const foreign = http.createServer((req, res) => { foreignHits += 1; res.end('{}'); });
  await new Promise((r) => foreign.listen(0, '127.0.0.1', r));
  const redirector = http.createServer((req, res) => { res.writeHead(302, { location: `http://127.0.0.1:${foreign.address().port}/steal` }); res.end(); });
  await new Promise((r) => redirector.listen(0, '127.0.0.1', r));
  try {
    await assert.rejects(fetchTextRetry(`http://127.0.0.1:${redirector.address().port}/st`, { headers: { 'x-api-key': 'sk-test' } }, { retries: 1, baseDelay: 1 }));
    assert.equal(foreignHits, 0, 'the other host received nothing');
  } finally {
    await new Promise((r) => foreign.close(r));
    await new Promise((r) => redirector.close(r));
  }
});

test('an answer larger than the limit is refused as it is read — declared length or not — and is not asked for again', async () => {
  mode = 'big'; // chunked: no Content-Length, so only counting the bytes can bound it
  await assert.rejects(fetchTextRetry(url, {}, { retries: 3, maxBytes: 1024 }), (e) => e.tooLarge === true);
  assert.equal(hits, 1, 'the same body would come back: one GET');
  hits = 0;
  mode = 'ok'; // 22 bytes, sent with a Content-Length
  await assert.rejects(fetchTextRetry(url, {}, { retries: 3, maxBytes: 10 }), (e) => e.tooLarge === true);
  assert.equal(hits, 1);
  assert.equal((await fetchTextRetry(url, {}, { maxBytes: 22 })).text, '{"status":"COMPLETED"}', 'at the limit it is read');
});

test('the queue deadline cancels the body reader even if fetch stops forwarding abort after headers', async (t) => {
  // Simulate Node 20 dropping the abort listener during collection. A complete
  // JSON prefix is still not an answer until the response body actually ends.
  let cancelled = false;
  let finish;
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.from('{"status":"COMPLETED"}'));
      finish = setTimeout(() => controller.close(), 300);
    },
    cancel() { cancelled = true; clearTimeout(finish); },
  })));
  await assert.rejects(fetchTextRetry(url, { method: 'POST' }, { retries: 0, timeoutMs: 30 }), { name: 'AbortError' });
  assert.equal(cancelled, true);
  assert.equal(fetch.mock.callCount(), 1);
});
