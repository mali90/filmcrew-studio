// Shared helpers: fs, sleep, retrying HTTP, run-id generation, slugging.
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import log from './logger.js';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function ensureDir(dir) {
  fsSync.mkdirSync(dir, { recursive: true });
  return dir;
}

export async function writeJson(file, data) {
  ensureDir(path.dirname(file));
  await fs.writeFile(file, JSON.stringify(data, null, 2), 'utf8');
  return file;
}

export async function readJson(file) {
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

export async function writeBuffer(file, buf) {
  ensureDir(path.dirname(file));
  await fs.writeFile(file, buf);
  return file;
}

/** Run id with a readable timestamp prefix. */
export function newRunId(prefix = 'run') {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  return `${prefix}-${stamp}-${randomUUID().slice(0, 6)}`;
}

// slug + sanitizeSpeech live in the config-free text.js (the prompt composers import them there).
export { slug, sanitizeSpeech } from './text.js';

/**
 * fetch with timeout + retry on network errors / 5xx / 429.
 * Returns the Response (caller decides how to read it).
 */
export async function fetchRetry(url, opts = {}, { retries = 4, baseDelay = 800, timeoutMs = 60000 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { ...opts, signal: ctrl.signal });
      clearTimeout(t);
      if (res.status === 429 || res.status >= 500) {
        const retryAfter = Number(res.headers.get('retry-after')) || 0;
        if (attempt < retries) {
          const delay = retryAfter * 1000 || baseDelay * 2 ** attempt;
          log.warn(`HTTP ${res.status} on ${shortUrl(url)} — retry ${attempt + 1}/${retries} in ${delay}ms`);
          await sleep(delay);
          continue;
        }
      }
      return res;
    } catch (err) {
      clearTimeout(t);
      lastErr = err;
      if (attempt < retries) {
        const delay = baseDelay * 2 ** attempt;
        log.warn(`fetch error on ${shortUrl(url)} (${err.message}) — retry ${attempt + 1}/${retries} in ${delay}ms`);
        await sleep(delay);
        continue;
      }
    }
  }
  throw lastErr ?? new Error(`fetch failed: ${url}`);
}

/** The most a queue API's answer may weigh: its JSON may carry ONE image inline (the base64 of a
 *  64 MiB image is about 86 MiB) and nothing larger. */
export const MAX_QUEUE_BODY_BYTES = 96 * 1024 * 1024;

/**
 * A response body as a Buffer, refused (`tooLarge`) once it passes `maxBytes` — by its declared
 * length when there is one, and counted chunk by chunk either way — so nothing larger is ever held
 * in memory: several cast requests run at once, beside other paid jobs.
 */
export async function readBodyCapped(res, maxBytes, signal) {
  const tooLarge = () => Object.assign(new Error(`the answer is larger than ${maxBytes} bytes`), { tooLarge: true });
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw tooLarge();
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  // After the headers arrive Node 20 can lose fetch's abort listener to GC.
  // Cancel the active reader too. A cancelled read can resolve as done, so
  // check the signal before treating the bytes as a complete response.
  const cancel = () => { void reader.cancel().catch(() => {}); };
  if (signal?.aborted) cancel();
  else signal?.addEventListener('abort', cancel, { once: true });
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        cancel();
        throw tooLarge();
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
  return Buffer.concat(chunks);
}

/**
 * fetchRetry for a small text body (a queue API's JSON), with each attempt's timeout held until the
 * LAST byte: fetchRetry clears its timer when the headers arrive, so a server that answers and then
 * stalls would hold the caller — and a cancel waiting on it — forever. Same retry rule (network
 * errors, 429 and 5xx, up to `retries` more times). An optional `deadline` (epoch ms) caps each
 * attempt and every backoff to what is left of it, and no attempt starts once it has passed (the
 * first included); an optional `signal` aborts the attempt in flight and the backoff, and starts
 * nothing new. A redirect is refused: these calls carry the provider key. The body is read under
 * `maxBytes` (readBodyCapped); a larger one throws `tooLarge` at once and is not asked for again —
 * it is the provider's own answer. Used by the cast-image
 * queue calls only; a POST passes neither deadline nor signal (it must never be cut off by a cancel).
 * @returns {Promise<{status:number, ok:boolean, text:string}>}
 */
export async function fetchTextRetry(url, opts = {}, { retries = 4, baseDelay = 800, timeoutMs = 60000, deadline, signal, maxBytes = MAX_QUEUE_BODY_BYTES } = {}) {
  const left = () => (deadline == null ? Infinity : deadline - Date.now());
  let lastErr;
  let lastGot;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (signal?.aborted) throw pollAborted(shortUrl(url));
    if (left() <= 0) break;
    const ctrl = new AbortController();
    const stop = () => ctrl.abort();
    const t = setTimeout(stop, Math.min(timeoutMs, left()));
    signal?.addEventListener('abort', stop, { once: true });
    let got;
    try {
      // redirect:'error' — these calls carry the provider key, and fetch keeps a custom header such as
      // Segmind's x-api-key across a redirect to ANOTHER host. A queue API answers in place.
      const res = await fetch(url, { ...opts, redirect: 'error', signal: ctrl.signal });
      got = { status: res.status, ok: res.ok, text: (await readBodyCapped(res, maxBytes, ctrl.signal)).toString('utf8'), retryAfter: Number(res.headers.get('retry-after')) || 0 };
    } catch (err) {
      if (err?.tooLarge) throw err; // asking again gets the same body
      lastErr = signal?.aborted ? pollAborted(shortUrl(url)) : err;
    } finally {
      clearTimeout(t);
      signal?.removeEventListener('abort', stop);
    }
    lastGot = got;
    const more = attempt < retries && left() > 0 && !signal?.aborted;
    if (got && !((got.status === 429 || got.status >= 500) && more)) return { status: got.status, ok: got.ok, text: got.text };
    if (!more) break;
    const delay = Math.min((got?.retryAfter ?? 0) * 1000 || baseDelay * 2 ** attempt, left());
    log.warn(`${got ? `HTTP ${got.status}` : `fetch error (${lastErr?.message})`} on ${shortUrl(url)} — retry ${attempt + 1}/${retries} in ${delay}ms`);
    await sleepUnlessAborted(delay, signal);
    if (left() <= 0) break; // the deadline passed while waiting: no new attempt
  }
  if (signal?.aborted) throw pollAborted(shortUrl(url));
  if (lastGot) return { status: lastGot.status, ok: lastGot.ok, text: lastGot.text }; // the last answer, a 429/5xx
  throw lastErr ?? new Error(`no time left to ask ${shortUrl(url)}: its deadline has passed`);
}

/** An error body fit for humans and manifests: validation echoes (fal returns the ENTIRE request
 *  body, base64 frames included — megabytes) are dropped, and the result is capped. */
export function debugBody(body, maxChars = 2000) {
  if (body == null) return '';
  if (typeof body === 'string') return body.slice(0, maxChars);
  try {
    return JSON.stringify(body, (k, v) => (k === 'input' ? '[input omitted]' : v)).slice(0, maxChars);
  } catch {
    return String(body).slice(0, maxChars);
  }
}

/** fetchRetry + JSON parse + non-2xx -> throw with body for debugging. */
export async function fetchJson(url, opts = {}, retryOpts) {
  const res = await fetchRetry(url, opts, retryOpts);
  const text = await res.text();
  let body;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${res.statusText} on ${shortUrl(url)}: ${debugBody(body)}`);
  }
  return body;
}

function shortUrl(u) {
  try {
    const x = new URL(u);
    return `${x.origin}${x.pathname}`;
  } catch {
    return String(u).slice(0, 80);
  }
}

/** The error pollUntil throws once its `signal` has aborted. */
const pollAborted = (label) => Object.assign(new Error(`Stopped waiting for ${label}: cancelled`), { name: 'AbortError', aborted: true });

/** sleep(ms) that ends early when `signal` aborts, and leaves no timer behind when it does. Without
 *  a signal it is plain sleep(ms). */
export function sleepUnlessAborted(ms, signal) {
  if (!signal) return sleep(ms);
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const onAbort = () => { clearTimeout(t); resolve(); };
    const t = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Poll `fn` until `done(result)` is truthy or timeout. An optional `signal` stops it between polls
 * (the wait included) with an AbortError, so a caller that gave up holds no timer and sends no
 * further request; a poll already in flight runs to its own end.
 */
export async function pollUntil(fn, done, { intervalMs = 4000, timeoutMs = 1200000, label = 'job', signal } = {}) {
  const start = performance.now();
  // eslint-disable-next-line no-constant-condition
  while (true) {
    if (signal?.aborted) throw pollAborted(label);
    const result = await fn();
    if (done(result)) return result;
    if (performance.now() - start > timeoutMs) {
      throw new Error(`Timed out waiting for ${label} after ${Math.round(timeoutMs / 1000)}s`);
    }
    await sleepUnlessAborted(intervalMs, signal);
  }
}
