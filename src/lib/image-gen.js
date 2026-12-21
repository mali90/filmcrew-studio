// Cast images: execute ONE immutable work order (drafts/<id>/batches/<bid>.request.json, written by
// the server or the standalone CLI) against fal or Segmind, and record every image's outcome in the
// batch's own journal (tech-design A.1, A.3, A.4). This is the one cast module that imports config:
// it talks to providers. cast-draft.js and cast-commit.js must never reach it.
//
// The money rules, each of which test/integration/cast-images-money.test.js proves by counting the
// requests the mocks received:
//   * ONE provider request per image, each with its own request id, outcome and ledger row — so a
//     provider-side failure can only ever cost the image it hit, never a re-bought batch.
//   * The submit POST is sent ONCE. submitFalOnce/submitSegmind own it and repeat it only when the
//     provider provably never took it (HTTP 429, a pre-send transport failure). A 5xx, a timeout or a
//     reset is "may have been queued and billed": the image is `failed` with error.kind 'ambiguous'
//     and is never resent. There is no request id to ask about, so not even a retrieve can follow.
//   * After acceptance nothing re-POSTs: polls, result reads and downloads are GETs. When those fail
//     the image is `abandoned` WITH its request id, and a later `retrieve` batch (GETs only) fetches it.
//   * The journal says `submitted` (submits 1, no request id yet) BEFORE the POST leaves. A process
//     killed mid-POST therefore folds as "may have been queued and billed", never as "not sent".
//   * A missing key refuses the whole batch before ANY request — uploads included.
//   * A retrieve sends the provider key only to the provider's own origin, whatever a file on disk says.
//   * One writer per file: this process writes only its journal and new images/*. draft.json and the
//     request file are only ever read here; the server (or the standalone CLI) folds the journal in.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import config from '../../config.js';
import logger from './logger.js';
import { submitFalOnce, awaitFalJob, uploadToStorage } from './fal.js';
import { submitSegmind, awaitSegmind, segmindHeaders } from './segmind.js';
import {
  mimeFor, downloadImageResult, isRefusedImageResult, imageContentPolicyError, isContentPolicyError, resultImageFiles,
} from './queue-transport.js';
import { IMAGE_ID_RE, draftImagePath, occupiedImageIds, readDraft, readRequest, readJournal, requestSha256, writeJournal, writeExclusive } from './cast-draft.js';
import { IMAGE_PROVIDER_LABELS, imageCapsFor } from './image-models.js';
import { isUsd as money, sumUsd } from './image-pricing.js';

/** Images in flight at once. More buys nothing (the providers queue them anyway) and widens the
 *  window in which a cancel finds work already paid for. */
export const MAX_IMAGE_CONCURRENCY = 4;

const PROVIDERS = ['fal', 'segmind'];
const PROVIDER_NAMES = { fal: 'fal', segmind: 'Segmind' };
/** Where a human looks for a request that may or may not have been queued. */
const DASHBOARDS = { fal: 'the fal dashboard (https://fal.ai/dashboard)', segmind: 'the Segmind console (https://www.segmind.com → Console → Requests)' };

/** The only files a request may name as inputs: this draft's own images (never a path out of it). */
const INPUT_FILE_RE = /^images\/i\d{3}\.(png|jpe?g|webp)$/;
/** A fal endpoint id or Segmind slug. It is interpolated into a URL path, so it is plain segments:
 *  no scheme, no '..', no query. */
const TARGET_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;
const HTTP_URL_RE = /^https?:\/\/\S+$/i;

const iso = () => new Date().toISOString();
const oneLine = (s, max = 400) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const positive = (v, dflt) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : dflt);
/** The billed total of some images: exact, and null (unknown) when none reported a cost — never 0. */
const billedTotal = (values) => {
  const v = values.filter(money);
  return v.length ? sumUsd(v) : null;
};

/** An HTTP-shaped refusal, like cast-draft's: routes send the message, CLIs print it and exit 1. */
const refuse = (code, message, extra = {}) => Object.assign(new Error(message), { status: code, statusCode: code, ...extra });

/** Sentinel for "the caller cancelled while we were waiting" (never a provider error). */
const ABORTED = Object.freeze({ aborted: true });

/** Stop WAITING on `promise` when `signal` aborts. The work itself (GETs only) runs to its own end. */
function untilAborted(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      promise.catch(() => {}); // settles later, unobserved
      reject(ABORTED);
      return;
    }
    const onAbort = () => reject(ABORTED);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}

/** Stop waiting on `promise` after `ms`. Only for work that buys nothing (a reference upload). */
function within(promise, ms, what) {
  let t;
  const late = new Promise((_, reject) => { t = setTimeout(() => reject(new Error(`${what} did not finish within ${Math.round(ms / 1000)}s`)), ms); });
  t.unref?.(); // a waiter given up on (a cancel) must not hold the process open
  return Promise.race([promise, late]).finally(() => clearTimeout(t));
}

/**
 * Whether a cost the provider returns is recorded as billed: for models whose response is known to
 * carry the bill (billedCost), and for custom models, which have no price at all otherwise. Anything
 * else is ignored rather than trusted — an estimate is better than a wrong "billed" figure.
 */
function adoptsBilledCost(modelId) {
  if (String(modelId ?? '').split('@')[0] === 'custom') return true;
  try {
    return imageCapsFor(modelId).billedCost === true;
  } catch {
    return false;
  }
}

/** A journal entry before anything happened (A.3). A retrieve starts from the request id it checks. */
function blankEntry(item) {
  const retrieve = item?.mode === 'retrieve';
  return {
    status: 'pending',
    requestId: retrieve ? item.requestId ?? null : null,
    statusUrl: retrieve ? item.statusUrl ?? null : null,
    responseUrl: retrieve ? item.responseUrl ?? null : null,
    submits: 0, submittedAt: null, completedAt: null,
    file: null, sha256: null, width: null, height: null, seed: null, billedUsd: null, error: null,
  };
}

// Read once. Hashing a path and asking an uploader to open it again could
// disclose another picture if the file changed between those operations.
async function verifiedInput(draftDir, rel, provider, expected) {
  const real = await draftImagePath(draftDir, rel);
  const bytes = await fs.promises.readFile(real);
  if (expected != null && crypto.createHash('sha256').update(bytes).digest('hex') !== expected) {
    throw Object.assign(new Error(`${rel} changed after it was chosen. Check the source image before ordering again.`), { sourceChanged: true });
  }
  const mode = config[provider].uploadMode;
  if (mode === (provider === 'fal' ? 'storage' : 'fal-storage')) return uploadToStorage(real, bytes);
  if (mode !== 'data-uri') throw new Error(`Unknown ${provider} upload mode '${mode}'.`);
  return `data:${mimeFor(real)};base64,${bytes.toString('base64')}`;
}

// No cross-draft cache: images/i001.png exists in every draft. One verified
// result is reusable only in this batch, with the same identity and provider.
function resolveInput(rel, expected, { draftDir, provider, cache }) {
  const key = `${provider}:${path.join(draftDir, rel)}:${expected ?? ''}`;
  if (!cache.has(key)) cache.set(key, verifiedInput(draftDir, rel, provider, expected));
  return cache.get(key);
}

/** The "may be billed" sentence, said the same way for both providers. */
function ambiguousMessage(provider, err, submittedAt) {
  return `The submit's outcome is unknown, so this image MAY have been queued and billed by ${PROVIDER_NAMES[provider]}. `
    + 'It is not resent — a second request would buy a second image, and with no request id there is nothing to check. '
    + `Look in ${DASHBOARDS[provider]} for a request made at ${submittedAt}. [${oneLine(err?.message, 200)}]`;
}

/**
 * A submit that did not come back with a job. `submits` counts the POSTs that MAY have created one:
 * 1 for an ambiguous failure, 0 for a provable rejection (a 4xx, a 429 to the end, a send that never
 * left). A rejected request was not queued, so it is not charged.
 */
function submitOutcome(err, { provider, who, submittedAt }) {
  if (err?.ambiguous) {
    return { status: 'failed', submits: 1, error: { kind: 'ambiguous', message: ambiguousMessage(provider, err, submittedAt) } };
  }
  if (isContentPolicyError(err)) {
    return { status: 'refused', submits: 0, error: { kind: 'refused', message: imageContentPolicyError(err.cause ?? err, who.target, who.name).message } };
  }
  // noRetry without `ambiguous` = a deterministic answer (bad args, bad key, no credits, no such model).
  if (err?.noRetry) return { status: 'failed', submits: 0, error: { kind: 'validation', message: oneLine(err.message, 600) } };
  // Rate limited to the end, or the request never reached the provider: nothing was queued.
  return { status: 'failed', submits: 0, error: { kind: 'transient', message: `Not queued — ${oneLine(err?.message, 600)}` } };
}

/**
 * An ACCEPTED job whose wait or result failed. Its request id is kept either way: it may be billed.
 * The job's own end (a FAILED state, a 4xx on its result) is final; anything we merely could not
 * READ (a 5xx, a dead connection, our own timeout, a rejected key) leaves it `abandoned`, which a
 * retrieve batch can fetch later with GETs only.
 */
function acceptedFailure(err, { provider, who, requestId }) {
  const st = Number(err?.status);
  // Only the job's own end can refuse it: moderation words in a 5xx or a dead poll ("content policy
  // service unavailable") are a read that failed, and the image stays retrievable.
  const ended = err?.jobState != null || (st >= 400 && st < 500 && ![401, 403, 408, 429].includes(st));
  if (ended && isContentPolicyError(err)) {
    return { status: 'refused', error: { kind: 'refused', message: imageContentPolicyError(err.cause ?? err, who.target, who.name).message } };
  }
  if (ended) {
    const validation = st === 400 || st === 422 || err?.jobState === 'FAILED';
    return { status: 'failed', error: { kind: validation ? 'validation' : 'unknown', message: oneLine(err?.message, 600) } };
  }
  return {
    status: 'abandoned',
    error: {
      kind: 'transient',
      message: `${PROVIDER_NAMES[provider]} accepted this image (request ${requestId}) but its result could not be read: ${oneLine(err?.message, 300)}. `
        + 'It may still finish and be billed; "Check again" fetches it without a new charge.',
    },
  };
}

// segmind.js is shared with the video renders and is used here exactly as it is. Its submit errors
// carry only `noRetry` and its wait errors carry nothing (a moderation flag, the answer behind it as
// its `cause`), so the facts the journal needs ("this submit MAY have queued a job", "the job itself
// ended FAILED", "the record expired") are read from its own sentences. The real segmind.js runs
// against the mock in cast-images-money #1/#2/#6 and cast-image-gen "a FAILED job is final", so a
// reworded message fails a test instead of quietly changing what the ledger says may have been billed.
/** The only submit answers that PROVE nothing was queued: 401/403/404/406 and a 400/422 (a 400/422
 *  that flagged the prompt comes back already reworded by contentPolicyError). */
const SG_REJECTED_RE = /^Segmind \S+: (insufficient credits|HTTP 40[134] |the request was rejected as invalid |the generated video was flagged by content moderation )/;
/** `Segmind job <id> on <slug> <STATE>: …` — the job's own terminal state, not a poll we could not read. */
const SG_JOB_END_RE = /^Segmind job \S+ on \S+ ([A-Z_]+): /;
const SG_EXPIRED_RE = /request record has expired \(HTTP 404\)/;
/** contentPolicyError's sentence — only ever built from Segmind's own FAILED or 400/422 answer. */
const SG_FLAGGED_RE = /^Segmind \S+: the generated video was flagged by content moderation /;

/** Annotate a Segmind error with the flags submitOutcome/acceptedFailure read (fal's carry them already). */
function segmindFacts(err, phase) {
  if (!err || typeof err !== 'object') return err;
  // Whether a submit MAY have queued a job is decided FIRST, from the transport's own sentence:
  // every `noRetry` that is not a provable rejection (a 5xx, a lost connection, a 2xx without a
  // request id) may have. Unrecognised wording falls on that side too — and free text inside a 5xx
  // (a "content policy service unavailable") is no refusal: overstating "may be billed" costs
  // nothing, understating it hides a charge.
  if (phase === 'submit' && err.noRetry && !SG_REJECTED_RE.test(String(err.message))) {
    err.ambiguous = true;
    return err;
  }
  if (SG_FLAGGED_RE.test(String(err.message))) {
    // segmind.js's contentPolicyError: Segmind's own verdict (a FAILED job, or a 400/422 on the
    // submit), worded for a generated VIDEO; the image wording is rebuilt from its `cause`.
    if (phase === 'wait') err.jobState = 'FAILED';
    return err;
  }
  if (phase === 'submit') return err;
  const end = SG_JOB_END_RE.exec(String(err.message));
  if (end) err.jobState = end[1];
  else if (SG_EXPIRED_RE.test(String(err.message))) err.status = 404; // asking again gets the same 404
  return err;
}

/** Why a finished result holds no usable image (the input of the refusal wording). */
function refusalReason(result) {
  if (!resultImageFiles(result).length) return 'the result holds no image';
  return 'the result is flagged as NSFW (has_nsfw_concepts)';
}

/**
 * Run ONE image of a request: upload its inputs, submit it once, wait, download. Never throws for a
 * provider failure — every outcome is a journal entry (A.3):
 *   {status, requestId, statusUrl, responseUrl, submits, submittedAt, completedAt, file, sha256,
 *    width, height, seed, billedUsd, error}
 * item.mode 'retrieve' skips straight to the wait, on the stored request id: GETs only, zero POSTs.
 * A signal aborted before the submit means `not-sent` (no request at all); aborted while waiting on
 * an accepted job means `abandoned` with its request id, and the provider is not polled again.
 * `beforePost({submittedAt})` is awaited right before the POST: it is where a caller records that a
 * request MAY be about to bill (runBatch journals it). If it throws, nothing is sent (`not-sent`).
 * @param {object} item  one entry of request.items
 * @param {{draftDir:string, provider?:string, model?:string, beforePost?:Function, onSubmit?:Function,
 *          signal?:AbortSignal, requestTimeoutMs?:number, intervalMs?:number, timeoutMs?:number,
 *          inputCache?:Map}} opts
 */
export async function runImageItem(item, opts = {}) {
  const { draftDir, signal, beforePost, onSubmit, intervalMs } = opts;
  if (!item || typeof item !== 'object') throw refuse(400, 'runImageItem needs an item of a request file');
  const provider = opts.provider ?? item.provider;
  if (!PROVIDERS.includes(provider)) throw refuse(400, `unknown image provider ${JSON.stringify(provider ?? null)} — one of: ${PROVIDERS.join(', ')}`);
  if (typeof draftDir !== 'string' || !draftDir) throw refuse(400, 'runImageItem needs the draft folder');
  // The item's own model first: a retrieve batch may check images of several models on one provider,
  // and whether a reported cost is the bill depends on the model that made the image.
  const model = item.model ?? opts.model ?? null;
  const timeoutMs = positive(opts.timeoutMs ?? config.images.timeoutMs, 600000);
  // The submit is bounded too, so a hung POST is aborted (and reported as ambiguous) rather than
  // waited on for two minutes — never longer than the image itself may take.
  const requestTimeoutMs = positive(opts.requestTimeoutMs, Math.min(120000, timeoutMs));
  const who = { name: PROVIDER_NAMES[provider], target: item.target ?? '(unknown endpoint)' };
  const entry = blankEntry(item);
  const finish = (status, patch = {}) => Object.assign(entry, { status, completedAt: iso() }, patch);
  const notSent = (message) => Object.assign(entry, { status: 'not-sent', submits: 0, submittedAt: null, error: { kind: 'unknown', message } });

  if (signal?.aborted) return notSent('Not sent: the batch was cancelled first (no charge).');

  let job;
  if (item.mode === 'retrieve') {
    job = provider === 'fal'
      ? { endpoint: item.target ?? undefined, requestId: item.requestId, statusUrl: item.statusUrl ?? undefined, responseUrl: item.responseUrl ?? undefined }
      : {
        slug: item.target ?? 'job',
        requestId: item.requestId,
        statusUrl: item.statusUrl || `${config.segmind.baseUrl}/v2/requests/${item.requestId}/status`,
        responseUrl: item.responseUrl || `${config.segmind.baseUrl}/v2/requests/${item.requestId}`,
      };
  } else {
    const args = structuredClone(item.args ?? {});
    const inputs = item.inputs ?? [];
    if (inputs.length) {
      try {
        const cache = opts.inputCache ?? new Map();
        // Nothing paid is in flight yet, so a cancel (or an upload that stalls) stops the WAIT at
        // once: the image is not sent. Only the submit below is shielded from a cancel.
        args[item.inputArg || 'image_urls'] = await untilAborted(
          within(Promise.all(inputs.map((rel, i) => resolveInput(rel, item.inputSha256?.[i], { draftDir, provider, cache }))), requestTimeoutMs, 'the reference upload'),
          signal,
        );
      } catch (e) {
        if (e === ABORTED) return notSent('Not sent: the batch was cancelled first (no charge).');
        const missing = inputs.some((rel) => !fs.existsSync(path.join(draftDir, ...rel.split('/'))));
        return finish('failed', {
          completedAt: null,
          error: { kind: missing || e?.notInDraft || e?.sourceChanged ? 'validation' : 'transient', message: `Not sent: the reference image could not be prepared — ${oneLine(e?.message, 300)}` },
        });
      }
    }
    // An upload can take a while; a cancel that landed meanwhile still buys nothing.
    if (signal?.aborted) return notSent('Not sent: the batch was cancelled first (no charge).');

    // The record that this POST MAY bill goes down before the POST does: a process killed while the
    // request is in flight must never read back as "not sent".
    entry.submittedAt = iso();
    if (typeof beforePost === 'function') {
      try {
        await beforePost({ submittedAt: entry.submittedAt });
      } catch (e) {
        return notSent(`Not sent: ${oneLine(e?.message, 300)} (no charge).`);
      }
      if (signal?.aborted) return notSent('Not sent: the batch was cancelled first (no charge).');
    }
    try {
      // The signal stops a RE-send (after a 429 or a pre-send failure), never the POST in flight.
      job = provider === 'fal'
        ? await submitFalOnce(item.target, args, { requestTimeoutMs, signal })
        : await submitSegmind(item.target, args, { requestTimeoutMs, signal, bodyDeadline: true });
    } catch (e) {
      // Cancelled before a (re)send: every POST so far was provably not queued, so nothing was bought.
      if (e?.aborted && !e?.ambiguous) return notSent('Not queued: the batch was cancelled before the provider accepted this image (no charge).');
      return finish(null, submitOutcome(provider === 'segmind' ? segmindFacts(e, 'submit') : e, { provider, who, submittedAt: entry.submittedAt }));
    }
    Object.assign(entry, { status: 'submitted', requestId: job.requestId, statusUrl: job.statusUrl, responseUrl: job.responseUrl, submits: 1 });
    // ACCEPTED: the provider owns a job now. The receipt is best-effort by construction — a
    // bookkeeping failure must never sink an image that is already being paid for.
    try {
      await onSubmit?.({ requestId: job.requestId, statusUrl: job.statusUrl, responseUrl: job.responseUrl, submittedAt: entry.submittedAt });
    } catch { /* a record, not a dependency */ }
    // The key goes only to the provider's own host — a retrieve's rule, applied from the first poll:
    // a receipt naming another host is not polled. The image is accepted (it may bill) and is kept
    // with its request id, never called unsent.
    const foreign = [job.statusUrl, job.responseUrl].find((u) => u != null && originOf(u) !== providerOrigin(provider));
    if (foreign) {
      return finish('abandoned', {
        error: { kind: 'unknown', message: `${who.name} accepted this image (request ${job.requestId}), but its receipt points at another host (${originOf(foreign) ?? oneLine(foreign, 80)}). The API key is never sent there, so it was not fetched — find it in ${DASHBOARDS[provider]}.` },
      });
    }
  }

  // ONE deadline for an accepted image: the wait and the download share it (CAST_IMAGE_TIMEOUT_MS).
  const waitStarted = Date.now();
  let done;
  try {
    if (signal?.aborted) throw ABORTED;
    // Both waits are signal-aware all the way down (the polls, their backoff, the GET in flight), so
    // a cancel ends the wait at once — and is awaited, never raced, so a receipt the provider already
    // sent (Segmind's cost comes with COMPLETED, before the result GET) still comes back with it.
    done = await (provider === 'fal'
      ? awaitFalJob(job, { timeoutMs, intervalMs, signal })
      : awaitSegmind(job, { timeoutMs, intervalMs, signal, bodyDeadline: true }));
  } catch (e) {
    // A result that cannot be read (or was cancelled) keeps the charge already reported.
    const known = provider === 'segmind' ? e?.metrics?.cost : undefined;
    if (adoptsBilledCost(model) && money(known)) entry.billedUsd = known;
    if (e === ABORTED || signal?.aborted) {
      return finish('abandoned', {
        error: { kind: 'transient', message: `Cancelled while ${who.name} was working on it (request ${job.requestId}) — it may still finish and be billed; "Check again" fetches it without a new charge.` },
      });
    }
    return finish(null, acceptedFailure(provider === 'segmind' ? segmindFacts(e, 'wait') : e, { provider, who, requestId: job.requestId }));
  }
  Object.assign(entry, {
    requestId: done.requestId ?? entry.requestId,
    statusUrl: done.statusUrl ?? entry.statusUrl,
    responseUrl: done.responseUrl ?? entry.responseUrl,
  });

  const { result } = done;
  const reported = provider === 'segmind' ? done.metrics?.cost : result?.usage?.cost;
  entry.billedUsd = adoptsBilledCost(model) && money(reported) ? reported : null;
  // segmind.js hands a result GET's HTTP 422 back as `{status:'FAILED', detail}` (its poll's terminal
  // shape): the job's own end, final — asking again gets the same 422 — and never a download.
  if (provider === 'segmind' && String(result?.status ?? '').toUpperCase() === 'FAILED') {
    const detail = typeof result.detail === 'string' ? result.detail : JSON.stringify(result.detail ?? result).slice(0, 400);
    const err = segmindFacts(new Error(`Segmind job ${entry.requestId} on ${who.target} FAILED: ${detail}`), 'wait');
    return finish(null, acceptedFailure(err, { provider, who, requestId: entry.requestId }));
  }
  // A refusal is final: it is never retried here (a resubmit is a new paid image), and it may bill.
  if (isRefusedImageResult(result)) {
    return finish('refused', { error: { kind: 'refused', message: imageContentPolicyError({ message: refusalReason(result) }, who.target, who.name).message } });
  }

  let saved;
  try {
    // The deadline and the cancel hold until the last byte: a CDN that answers and then stalls must
    // not keep a paid batch open past its timeout, or past a cancel.
    saved = await downloadImageResult(result, path.join(draftDir, 'images', item.imageId), `${who.name} ${who.target}`, {
      signal, timeoutMs: Math.max(0, timeoutMs - (Date.now() - waitStarted)),
    });
  } catch (e) {
    // The job is accepted and paid. A payload that is not an image (an HTML page, a video) is what
    // the provider handed back, so asking again gets the same bytes: `failed`. A download that could
    // not be completed (network, HTTP error, disk, the deadline, a cancel), or a result shape we
    // cannot read yet (`retrievable`), leaves the image `abandoned`, so "Check again" reads the
    // result and downloads it again — GETs only.
    return finish(e?.cause || e?.retrievable ? 'abandoned' : 'failed', { error: { kind: 'download', message: oneLine(e?.message, 600) } });
  }
  return finish('done', {
    file: `images/${path.basename(saved.file)}`,
    sha256: saved.sha256,
    width: saved.width,
    height: saved.height,
    seed: Number.isInteger(result?.seed) ? result.seed : null,
    error: null,
  });
}

// ── the batch ───────────────────────────────────────────────────────────────
const originOf = (url) => {
  try { return new URL(url).origin; } catch { return null; }
};
/** Where a provider's status and result urls live: the origin of its configured base url. */
const providerOrigin = (provider) => originOf(provider === 'fal' ? config.fal.baseUrl : config.segmind.baseUrl);

/** Refuse a request file that is not safe to execute — before any request, with nothing written. */
function validateRequest(request, batchId) {
  const bad = (m) => refuse(400, `batch ${batchId}: ${m} — refusing to run it`);
  if (!request || typeof request !== 'object' || request.v !== 1) throw bad('not a v1 request file');
  if (request.batchId !== batchId) throw bad(`the request file is for ${JSON.stringify(request.batchId ?? null)}`);
  if (!PROVIDERS.includes(request.provider)) throw bad(`unknown provider ${JSON.stringify(request.provider ?? null)}`);
  if (!Array.isArray(request.items) || !request.items.length) throw bad('it lists no images');
  const retrieve = request.kind === 'retrieve';
  // A paid item runs on the endpoint its model's registry entry names (a custom model's endpoints
  // live in the draft, not here), and asks for ONE image: a work order asking for more would be
  // billed for all of them and recorded as one.
  let caps = null;
  if (!retrieve && String(request.model ?? '').split('@')[0] !== 'custom') {
    try { caps = imageCapsFor(request.model); } catch { throw bad(`unknown model ${JSON.stringify(request.model ?? null)}`); }
    if (caps.provider !== request.provider) throw bad(`${request.model} does not run on ${request.provider}`);
  }
  const seen = new Set();
  for (const it of request.items) {
    const id = it?.imageId;
    if (typeof id !== 'string' || !IMAGE_ID_RE.test(id) || seen.has(id)) throw bad(`bad or repeated image id ${JSON.stringify(id ?? null)}`);
    seen.add(id);
    if ((it.provider ?? request.provider) !== request.provider) throw bad(`${id} names another provider — one provider per batch`);
    if (it.target != null && (typeof it.target !== 'string' || !TARGET_RE.test(it.target))) throw bad(`${id}: not an endpoint id or slug: ${JSON.stringify(it.target)}`);
    if (retrieve) {
      if (it.mode !== 'retrieve') throw bad(`${id}: a retrieve batch only checks on accepted images`);
      if (typeof it.requestId !== 'string' || !it.requestId.trim()) throw bad(`${id} has no request id to check`);
      for (const k of ['statusUrl', 'responseUrl']) {
        if (it[k] == null) continue;
        if (typeof it[k] !== 'string' || !HTTP_URL_RE.test(it[k])) throw bad(`${id}: ${k} is not an http(s) url`);
        // These GETs carry the provider key, and the urls reach this file through plain files on disk
        // (journal → draft.json → request). Only the provider's own origin is trusted with the key.
        const own = providerOrigin(request.provider);
        if (originOf(it[k]) !== own) throw bad(`${id}: ${k} is not on ${PROVIDER_NAMES[request.provider]}'s own host (${own ?? 'unknown'}) — the API key is never sent anywhere else`);
      }
      if (request.provider === 'fal' && !(it.statusUrl && it.responseUrl) && !it.target) throw bad(`${id}: nothing says where to check it`);
    } else {
      if (it.mode !== 't2i' && it.mode !== 'edit') throw bad(`${id}: unknown mode ${JSON.stringify(it.mode ?? null)}`);
      if (typeof it.target !== 'string') throw bad(`${id} has no endpoint`);
      if (!it.args || typeof it.args !== 'object' || Array.isArray(it.args)) throw bad(`${id} has no arguments`);
      const inputs = it.inputs ?? [];
      // A request names this draft's own images and nothing else: any other path would upload a
      // local file to a provider.
      if (!Array.isArray(inputs) || !inputs.every((p) => typeof p === 'string' && INPUT_FILE_RE.test(p))) throw bad(`${id}: inputs must be this draft's images (images/iNNN.png)`);
      if (it.inputSha256 !== undefined && (!Array.isArray(it.inputSha256) || it.inputSha256.length !== inputs.length
        || !it.inputSha256.every((hash) => typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash)))) {
        throw bad(`${id}: expected one SHA-256 digest per input`);
      }
      if (it.mode === 'edit' && !inputs.length) throw bad(`${id}: an edit needs its reference image`);
      if (caps && it.target !== caps[it.mode]) throw bad(`${id}: ${it.target} is not ${request.model}'s ${it.mode} endpoint`);
      if (it.args.num_images !== undefined && it.args.num_images !== 1) throw bad(`${id} asks for ${JSON.stringify(it.args.num_images)} images — one image per request`);
      if (it.inputArg != null && (typeof it.inputArg !== 'string' || !it.inputArg)) throw bad(`${id}: bad inputArg`);
    }
  }
}

/**
 * Write the batch's FIRST journal as an exclusive claim (writeExclusive: whole, and only if no
 * journal exists). Two processes started on one batch (a double enqueue, a retried spawn) can
 * therefore never both run it — the second would buy every image again. Where that cannot be
 * guaranteed (no hard links) it throws, and nothing is sent.
 */
async function claimJournal(draftDir, batchId, journal) {
  const file = path.join(draftDir, 'batches', `${batchId}.journal.json`);
  if (!(await writeExclusive(file, `${JSON.stringify(journal, null, 2)}\n`))) {
    throw refuse(409, `batch ${batchId} is already running or has run (its journal exists) — running it again could buy its images twice`);
  }
}

// ── keys ────────────────────────────────────────────────────────────────────
/** Whether a fal key is configured. */
export const hasFalKey = () => !!String(config.fal.apiKey ?? '').trim();

/** Whether a Segmind key is in force right now, read exactly as the Segmind transport reads it (the
 *  setup wizard may have just written it). */
export function hasSegmindKey() {
  try {
    segmindHeaders();
    return true;
  } catch {
    return false;
  }
}

const noKey = (key, message) => Object.assign(new Error(message), { code: 'NO_KEY', key, status: 400, statusCode: 400 });

/**
 * Every key a batch needs, checked BEFORE any request — a keyless run must not even upload. The one
 * place this refusal is worded: runBatch calls it, and the CLIs call it before they write a draft.
 * @param {{provider:string, model?:string, uploads?:boolean, suggestModel?:boolean}} o
 *   model — the compound id, named in the message; suggestModel — name the `--model <m>@<other>`
 *   fix when the other provider's key is there (the CLIs; every registry model runs on both).
 * @throws {Error} code 'NO_KEY', key, statusCode 400
 */
export function assertImageKeys({ provider, model, uploads = false, suggestModel = false }) {
  const base = String(model ?? '').split('@')[0];
  const what = model ? `${model} runs on` : 'this batch runs on';
  const elsewhere = (other, has) => (suggestModel && has && base && base !== 'custom'
    ? ` You have a ${IMAGE_PROVIDER_LABELS[other]} key: pass --model ${base}@${other} to run it there.` : '');
  if (provider === 'fal') {
    if (hasFalKey()) return;
    throw noKey('FAL_KEY', `FAL_KEY not set — ${what} fal.ai (get a key at https://fal.ai/dashboard/keys and put it in .env).${elsewhere('segmind', suggestModel && hasSegmindKey())} Nothing was sent.`);
  }
  if (!hasSegmindKey()) {
    throw noKey('SEGMIND_API_KEY', `SEGMIND_API_KEY not set — ${what} Segmind (get a key at https://www.segmind.com → Console → API Keys and put it in .env).${elsewhere('fal', suggestModel && hasFalKey())} Nothing was sent.`);
  }
  if (uploads && config.segmind.uploadMode === 'fal-storage' && !hasFalKey()) {
    throw noKey('FAL_KEY', 'FAL_KEY not set — SEGMIND_UPLOAD_MODE=fal-storage uploads the reference image through fal. Set FAL_KEY or use SEGMIND_UPLOAD_MODE=data-uri. Nothing was sent.');
  }
}

/** The keys a request file needs (see assertImageKeys). */
const assertKeys = (request) => assertImageKeys({
  provider: request.provider,
  model: request.model,
  uploads: request.items.some((it) => (it.inputs ?? []).length > 0),
});

/** The protocol lines go to stderr at ANY log level: they are the job manager's progress feed. */
function lineWriter(log) {
  if (typeof log === 'function') {
    return (line) => {
      try { log(line); } catch { /* a progress line is never worth an image */ }
    };
  }
  return (line) => (line.startsWith('▶ ') ? logger.step(line.slice(2)) : process.stderr.write(`${line}\n`));
}

/**
 * Execute batches/<batchId>.request.json — exactly that document — and journal every image.
 * @param {string} draftDir
 * @param {string} batchId
 * @param {{concurrency?:number, beforeSubmit?:(item:object, ctx:object)=>unknown, log?:(line:string)=>void,
 *          onSubmit?:(item:object, entry:object)=>unknown, signal?:AbortSignal,
 *          requestTimeoutMs?:number, intervalMs?:number, timeoutMs?:number}} [opts]
 *   beforeSubmit — awaited before each image's first request; `false` (or a throw) leaves that image
 *     `not-sent` with no request at all, and the rest continue. A no-op unless supplied (leg A5's
 *     spend-capped live check is built on it). ctx = {batchId, draftId, kind, provider, model, outcomes}.
 *   onSubmit — called once an image is accepted, AFTER the journal on disk says so.
 *   signal — cancel: nothing new is sent, accepted images stop being polled and are left `abandoned`
 *     (retrievable), and a submit already in flight is waited for, so its outcome is journalled.
 * @returns {Promise<{ok:boolean, draftId, batchId, state, images:object[], submits:number,
 *                    estUsd:number|null, billedUsd:number|null, journal:string, journalError?:string}>}
 *   state: done (all done) | partial (some) | failed (none) | cancelled (aborted first).
 *   ok:false (with journalError) when the batch ran but its final journal write failed: the outcomes
 *   in this result are the only full record, so it is returned, never thrown away.
 *   Throws BEFORE any request for an unsafe or missing request file, a batch that already ran, an
 *   unreadable or foreign draft.json, a batch draft.json does not list as queued, a draft no longer
 *   open (saved or discarded since the quote), or a missing key ({code:'NO_KEY'}).
 */
export async function runBatch(draftDir, batchId, opts = {}) {
  const { beforeSubmit, signal } = opts;
  const emit = lineWriter(opts.log);
  const request = await readRequest(draftDir, batchId); // a bad id is a 400, a missing file ENOENT
  validateRequest(request, batchId);
  // A request runs once. Running it again would POST every image a second time; what an earlier run
  // left unfinished is fetched by a retrieve batch, which costs nothing. A journal that exists but
  // does not parse is still a claim: claimed, never absent.
  const prior = await readJournal(draftDir, batchId).catch(() => true);
  if (prior) {
    throw refuse(409, `batch ${batchId} has already run (its journal exists) — running it again could buy its images twice`, { hint: 'use "Check again" (a retrieve batch) for images that were accepted but never fetched' });
  }
  const { provider, model, kind } = request;
  const items = request.items.map((item) => ({ ...item }));
  // The request file is only the work order; the MANIFEST says whether it may still run. Before any
  // request, and before the claim, draft.json must be readable, be this request's draft, and list
  // this batch as still queued: a batch cancelled (or folded as interrupted) before it ever started,
  // or one the manifest never recorded, buys nothing. A draft saved or discarded since the quote
  // takes no new paid work either — planBatch's rule, checked again at run time (a retrieve buys
  // nothing and still runs, except mid-commit).
  let draft;
  try {
    draft = await readDraft(draftDir);
  } catch (e) {
    throw refuse(409, `batch ${batchId}: the draft's draft.json cannot be read (${oneLine(e?.message, 200)}) — nothing was sent`);
  }
  if (request.draftId !== draft.id) {
    throw refuse(409, `batch ${batchId}: the request is for draft ${JSON.stringify(request.draftId ?? null)}, but this folder holds ${draft.id} — nothing was sent`);
  }
  const listed = (draft.batches ?? []).find((b) => b?.id === batchId);
  if (!listed) throw refuse(409, `batch ${batchId}: draft.json does not list this batch — nothing was sent`);
  if (listed.state !== 'queued') {
    throw refuse(409, `batch ${batchId} is ${listed.state} in draft.json, not queued — nothing was sent`);
  }
  // And it must be THAT batch: an image the manifest does not list would be bought and never folded
  // in (no image, no ledger row), and a free check must never become paid work.
  const ids = items.map((it) => it.imageId);
  const listedIds = Array.isArray(listed.imageIds) ? listed.imageIds : [];
  if (listed.kind !== kind || listed.provider !== provider || listed.model !== model
    || listedIds.length !== ids.length || listedIds.some((id, k) => id !== ids[k])) {
    throw refuse(409, `batch ${batchId}: the request file does not match the batch draft.json records (kind, provider, model or images) — nothing was sent`);
  }
  // …on the endpoint each image was quoted for. validateRequest holds a registry model to its own
  // endpoints, but a custom model's live in the draft, so the plan's record (the image's provenance)
  // is the authority for every model: a request file edited since would buy from somewhere else.
  if (kind !== 'retrieve') {
    for (const it of items) {
      const planned = (draft.images ?? []).find((x) => x?.id === it.imageId);
      if (!planned || planned.batchId !== batchId || planned.provenance?.target !== it.target) {
        throw refuse(409, `batch ${batchId}: draft.json does not plan ${it.imageId} on ${it.target} — nothing was sent`);
      }
      // Cast edits have one source. A changed path, parent or digest must not
      // silently substitute a different approved image from the same draft.
      if (planned.parentId || it.inputs?.length) {
        const parent = draft.images.find((img) => img.id === planned.parentId);
        const hash = parent?.provenance?.sha256;
        if (!parent || it.parentId !== planned.parentId || it.inputs?.length !== 1 || it.inputs[0] !== parent.file
          || (hash != null && it.inputSha256 && hash !== it.inputSha256[0])) {
          throw refuse(409, `batch ${batchId}: the reference for ${it.imageId} changed — nothing was sent`);
        }
        // Legacy requests may omit hashes even when the draft knows them.
        if (!it.inputSha256 && hash != null) it.inputSha256 = [hash];
      }
    }
    // Check the original order, unaffected by any legacy digests added to the
    // execution copies. Even one changed slot must stop the whole batch before claim.
    if (listed.requestSha256 !== requestSha256(request)) {
      throw refuse(409, `We couldn't verify the saved order for ${batchId}, so nothing was sent (no charge). Review your batch history and the current price before ordering again.`);
    }
  } else {
    // A check fetches the job whose receipt THIS image holds. Another image's receipt — valid, on the
    // same provider — would save that job's bytes, and its bill, under this image's id.
    const same = (a, b) => (a ?? null) === (b ?? null);
    for (const it of items) {
      const prov = (draft.images ?? []).find((x) => x?.id === it.imageId)?.provenance;
      if (!prov || !prov.requestId || prov.requestId !== it.requestId
        || !same(prov.statusUrl, it.statusUrl) || !same(prov.responseUrl, it.responseUrl) || !same(prov.target, it.target)) {
        throw refuse(409, `batch ${batchId}: the receipt in the request is not the one draft.json records for ${it.imageId} — nothing was fetched`);
      }
    }
  }
  if (kind === 'retrieve' ? draft.status === 'committing' : draft.status !== 'open') {
    throw refuse(409, `batch ${batchId}: the draft is ${draft.status} — it takes no new paid work, so nothing was sent`);
  }
  // The draft's OWN folders, not links out of it: the images land in images/ and the journal in
  // batches/, and through a link (a shared or copied draft) either could replace another draft's
  // paid files.
  for (const sub of ['images', 'batches']) {
    const st = await fs.promises.lstat(path.join(draftDir, sub)).catch(() => null);
    if (!st?.isDirectory()) throw refuse(409, `batch ${batchId}: the draft's ${sub} folder is missing or links elsewhere — nothing was sent`);
  }
  // Another file can appear between reservation and the child starting.
  // Refuse the whole order before paying. A retrieve only recovers a receipt.
  if (kind !== 'retrieve') {
    const occupied = await occupiedImageIds(draftDir);
    const conflict = ids.find((id) => occupied.has(id));
    if (conflict) throw refuse(409, `batch ${batchId}: an image for ${conflict} already exists — nothing was sent`);
  }
  assertKeys(request);

  const wanted = Math.trunc(Number(opts.concurrency ?? config.images.concurrency));
  const concurrency = Number.isFinite(wanted) ? Math.min(MAX_IMAGE_CONCURRENCY, Math.max(1, wanted)) : MAX_IMAGE_CONCURRENCY;
  const timeoutMs = positive(opts.timeoutMs ?? config.images.timeoutMs, 600000);
  const inputCache = new Map();

  const journal = {
    v: 1, batchId, pid: process.pid, startedAt: iso(), endedAt: null, state: 'running',
    images: Object.fromEntries(items.map((it) => [it.imageId, blankEntry(it)])),
  };
  // Every per-image change is written atomically, through ONE chain: writes never overlap, and each
  // one is the whole journal as it stands when it runs. persist() resolves to THAT write's error (or
  // null) and never rejects: a failed write is reported, not fatal — the images it describes may
  // already be paid for — except the pre-POST one, which holds its image back (see beforePost).
  let chain = Promise.resolve();
  const persist = () => {
    const write = chain.then(() => writeJournal(draftDir, batchId, journal)).then(
      () => null,
      (e) => { logger.warn(`cast ${batchId}: could not write the journal — ${e.message}`); return e; },
    );
    chain = write;
    return write;
  };

  try {
    await claimJournal(draftDir, batchId, journal);
  } catch (e) {
    if (e.statusCode) throw e;
    throw refuse(500, `batch ${batchId}: cannot write its journal (${e.message}) — nothing was sent`);
  }
  emit(`▶ Cast batch ${batchId} — ${items.length} × ${model} (${kind})`);

  const settle = (item, entry) => {
    const ref = `${batchId}/${item.imageId}`;
    if (entry.status === 'done') emit(`◆ cast ${ref} done ${entry.file}`);
    else if (entry.status === 'refused') emit(`✕ cast ${ref} refused: ${oneLine(entry.error?.message)}`);
    else if (entry.status !== 'not-sent') emit(`✕ cast ${ref} failed: ${oneLine(entry.error?.message)}`);
  };

  const runOne = async (item) => {
    const entry = journal.images[item.imageId];
    if (signal?.aborted) {
      Object.assign(entry, { status: 'not-sent', error: { kind: 'unknown', message: 'Not sent: the batch was cancelled first (no charge).' } });
      await persist();
      return;
    }
    if (typeof beforeSubmit === 'function') {
      let go;
      let why = 'held back by the pre-submit check';
      try {
        go = await beforeSubmit(item, { batchId, draftId: request.draftId, kind, provider, model, outcomes: structuredClone(journal.images) });
      } catch (e) {
        go = false;
        why = `the pre-submit check failed: ${oneLine(e?.message, 200)}`;
      }
      if (go === false) {
        Object.assign(entry, { status: 'not-sent', error: { kind: 'unknown', message: `Not sent: ${why} (no charge).` } });
        await persist();
        return;
      }
    }
    let out;
    try {
      out = await runImageItem(item, {
        draftDir, provider, model, signal, timeoutMs, inputCache,
        requestTimeoutMs: opts.requestTimeoutMs, intervalMs: opts.intervalMs,
        // On disk BEFORE the POST: "this request may bill, and has no request id yet". A process
        // killed mid-POST folds from here as an ambiguous, possibly-billed submit — never "not sent".
        // A journal that cannot say so holds the image back: nothing is sent that is not recorded.
        beforePost: async ({ submittedAt }) => {
          Object.assign(entry, { status: 'submitted', submits: 1, submittedAt, requestId: null, statusUrl: null, responseUrl: null, error: null });
          const err = await persist();
          if (err) throw new Error(`the journal could not record the submit first (${oneLine(err.message, 200)})`);
        },
        onSubmit: async (job) => {
          Object.assign(entry, { status: 'submitted', submits: 1, ...job });
          await persist(); // the journal says "submitted" with its request id before anyone is told
          emit(`◇ cast ${batchId}/${item.imageId} submitted ${job.requestId}`);
          try { await opts.onSubmit?.(item, structuredClone(entry)); } catch { /* a record, not a dependency */ }
        },
      });
    } catch (e) {
      // Not a provider outcome (those are entries): a bug or a bad item. Keep what is known — an
      // accepted image stays retrievable, and one that was mid-POST stays possibly billed.
      const why = oneLine(e?.message, 400);
      if (entry.status !== 'submitted') out = { status: 'failed', submits: 0, completedAt: iso(), error: { kind: 'unknown', message: `Not sent: ${why}` } };
      else if (entry.requestId) out = { status: 'abandoned', completedAt: iso(), error: { kind: 'unknown', message: why } };
      else out = { status: 'failed', completedAt: iso(), error: { kind: 'ambiguous', message: `This image MAY have been queued and billed — it stopped while being submitted, and is not resent. [${why}]` } };
    }
    Object.assign(entry, out);
    await persist();
    settle(item, entry);
  };

  // A small worker pool: each worker takes the next image, so one slow or failing image never holds
  // up the others, and never more than `concurrency` are between their first request and their end.
  let next = 0;
  const worker = async () => {
    while (next < items.length) await runOne(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));

  const entries = items.map((it) => journal.images[it.imageId]);
  const done = entries.filter((x) => x.status === 'done').length;
  journal.state = done === items.length ? 'done' : signal?.aborted ? 'cancelled' : done ? 'partial' : 'failed';
  journal.endedAt = iso();
  // The batch has reached its end and may have spent: a failed last write is reported in the result
  // (ok:false), never thrown — a throw would exit 1 after paid submits and lose these outcomes.
  const finalErr = await persist();
  let journalError;
  if (finalErr) {
    journalError = `batch ${batchId} ran, but its journal could not be written (${oneLine(finalErr.message, 200)}). The outcomes below are the only full record; finished images are in ${path.join(draftDir, 'images')}. Do not run this batch again.`;
    logger.error(journalError);
  }

  return {
    ok: !finalErr,
    ...(journalError ? { journalError } : {}),
    draftId: request.draftId ?? path.basename(path.resolve(draftDir)),
    batchId,
    state: journal.state,
    images: items.map((it) => {
      const x = journal.images[it.imageId];
      // submits: what this image may have cost (0 = never sent) — when the journal could not be
      // written to the end, this result is the only record of it.
      // …and the receipt a later "Check again" asks the provider with (an accepted image's job).
      return {
        imageId: it.imageId, status: x.status, file: x.file, requestId: x.requestId, statusUrl: x.statusUrl ?? null, responseUrl: x.responseUrl ?? null,
        submits: Number(x.submits) || 0, estUsd: it.estUsd ?? null, billedUsd: x.billedUsd, error: x.error,
      };
    }),
    submits: entries.reduce((s, x) => s + (Number(x.submits) || 0), 0),
    estUsd: request.estUsd ?? null,
    billedUsd: billedTotal(entries.map((x) => x.billedUsd)),
    journal: `batches/${batchId}.journal.json`,
  };
}

export default { runImageItem, runBatch, assertImageKeys, hasFalKey, hasSegmindKey, MAX_IMAGE_CONCURRENCY };
