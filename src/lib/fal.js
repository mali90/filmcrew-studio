// fal.ai client for the OFFICIAL queue HTTP API — the render backend. Auth is
// `Authorization: Key <FAL_KEY>`. A job is:
//   POST {baseUrl}/{endpoint}                      -> { request_id, status_url, response_url }
//   GET  status_url   (poll until status COMPLETED)
//   GET  response_url (the model output, e.g. { video: { url } })
// Endpoint ids live in config.fal and MUST be copied verbatim from each model's fal.ai "API" tab.
// The reproducibility primitive here is a persistent voice_id minted by mintVoice().
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import config from '../../config.js';
import log from './logger.js';
import { fetchJson, fetchRetry, pollUntil, writeBuffer, ensureDir, sleep } from './util.js';
import { getCloudRef, setCloudRef } from './cloud-refs.js';
// The submit→poll→download plumbing and its error classifiers are provider-neutral and live in
// queue-transport.js. They are RE-EXPORTED here (same function objects, `isTransientError` under its
// historic name `isTransientFalError`) so every existing `from './fal.js'` import is unchanged.
import {
  mimeFor, fileToDataUri,
  resultFileUrls, downloadResultFiles, paidClipOf,
  isValidationError, isTransientError as isTransientFalError, isContentPolicyError, contentPolicyError,
} from './queue-transport.js';
// The submit-once/await pair (cast images) needs a few more helpers; imported on their own lines so
// the render path's imports above stay exactly as they were.
import { isPreSendError } from './queue-transport.js';
import { debugBody, fetchTextRetry, sleepUnlessAborted } from './util.js';

export {
  fileToDataUri,
  resultFileUrls, downloadResultFiles, paidClipOf,
  isValidationError, isTransientFalError, isContentPolicyError, contentPolicyError,
};

const FAL = config.fal;

function falHeaders(extra = {}) {
  if (!FAL.apiKey) throw new Error('FAL_KEY not set (get one at https://fal.ai/dashboard/keys and put it in .env).');
  return { Authorization: `Key ${FAL.apiKey}`, ...extra };
}

/** Upload a local file to fal's CDN and return its public URL (used when FAL_UPLOAD_MODE=storage).
 *  Two-step initiate+PUT flow; verify the endpoint against fal docs if it ever 4xxs.
 *  A caller that already verified the file may supply those exact bytes, avoiding a second read. */
export async function uploadToStorage(filePath, verifiedBytes = null) {
  const buf = verifiedBytes ?? await fs.readFile(filePath);
  const init = await fetchJson(
    FAL.storageInitiateUrl,
    { method: 'POST', headers: falHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ content_type: mimeFor(filePath), file_name: path.basename(filePath) }) },
  );
  if (!init?.upload_url || !init?.file_url) throw new Error(`fal storage initiate returned no upload/file url: ${JSON.stringify(init).slice(0, 200)}`);
  const put = await fetchRetry(init.upload_url, { method: 'PUT', headers: { 'Content-Type': mimeFor(filePath) }, body: buf }, { retries: 2 });
  if (!put.ok) throw new Error(`fal storage PUT failed for ${path.basename(filePath)}: HTTP ${put.status}`);
  return init.file_url;
}

/**
 * Resolve a local file to a fal input value with an EXPLICIT mode ('storage' | 'data-uri') —
 * Seedance carries its own upload-mode setting (config.seedance.uploadMode), independent of
 * FAL_UPLOAD_MODE, so the mode can't always come from the config snapshot.
 */
export async function toFalInputAs(filePath, mode) {
  if (!fsSync.existsSync(filePath)) throw new Error(`fal input file missing: ${filePath}`);
  return mode === 'storage' ? uploadToStorage(filePath) : fileToDataUri(filePath);
}

/** Resolve a local file to a fal input value (data URI or CDN URL per config.fal.uploadMode). */
export async function toFalInput(filePath) {
  return toFalInputAs(filePath, FAL.uploadMode);
}

/**
 * A local file as a fal input, cached across runs in storage mode: the CDN URL is remembered under
 * a `fal:`-prefixed cloud-refs key (invalidated when the local file changes). Data-URI mode is
 * recomputed each call — inlining is cheap and needs no round-trip.
 */
export async function falRef(absPath, mode = FAL.uploadMode) {
  if (mode !== 'storage') return toFalInputAs(absPath, mode);
  if (!fsSync.existsSync(absPath)) throw new Error(`fal input file missing: ${absPath}`);
  const key = `fal:${path.basename(absPath)}`;
  return getCloudRef(key, absPath) ?? setCloudRef(key, await uploadToStorage(absPath), absPath);
}

/** Submit one queued job and resolve its result object (polls status_url → response_url). */
async function submitAndWait(endpoint, args, { timeoutMs, onSubmit } = {}) {
  const submit = await fetchJson(
    `${FAL.baseUrl}/${endpoint}`,
    { method: 'POST', headers: falHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(args) },
    { retries: 2 },
  );
  const requestId = submit?.request_id;
  const statusUrl = submit?.status_url || `${FAL.baseUrl}/${endpoint}/requests/${requestId}/status`;
  const responseUrl = submit?.response_url || `${FAL.baseUrl}/${endpoint}/requests/${requestId}`;
  if (!requestId) throw new Error(`fal ${endpoint}: submit returned no request_id: ${JSON.stringify(submit).slice(0, 200)}`);
  log.info(`Queued fal job ${requestId} on ${endpoint}; polling status…`);
  // ACCEPTED — the provider owns a job now. This is the moment a caller may record as "sent"; every
  // line above it is still a request that might never have left. Best-effort by construction: a
  // bookkeeping failure must never sink a job the provider has already taken (and may bill for).
  try { onSubmit?.({ requestId, endpoint }); } catch { /* the receipt is a record, not a dependency */ }

  const status = await pollUntil(
    () => fetchJson(statusUrl, { headers: falHeaders() }, { retries: 2 }),
    (s) => ['COMPLETED', 'ERROR', 'FAILED'].includes(String(s?.status).toUpperCase()),
    { intervalMs: 2500, timeoutMs: timeoutMs ?? 1200000, label: `fal job ${requestId}` },
  );
  if (String(status.status).toUpperCase() !== 'COMPLETED') {
    throw new Error(`fal job ${requestId} ${status.status}: ${JSON.stringify(status).slice(0, 300)}`);
  }
  return fetchJson(responseUrl, { headers: falHeaders() }, { retries: 2 });
}

/** Submit with a small resubmit loop for transient (non-validation) failures. */
async function runFal(endpoint, args, { timeoutMs, onSubmit } = {}) {
  const maxTries = Math.max(1, FAL.maxRetries ?? 3);
  let lastErr;
  for (let attempt = 1; attempt <= maxTries; attempt++) {
    try {
      return await submitAndWait(endpoint, args, { timeoutMs, onSubmit });
    } catch (e) {
      lastErr = e;
      // A content-policy flag never auto-retries (a resubmit is a fresh paid generation) — surface a
      // clear, actionable message and stop.
      if (isContentPolicyError(e)) throw contentPolicyError(e, endpoint);
      // Give up on genuine validation errors (but NOT a transient fetch race, which is retryable
      // despite its 422) and once we're out of tries; otherwise resubmit after a growing backoff.
      if ((isValidationError(e) && !isTransientFalError(e)) || attempt >= maxTries) throw e;
      const backoffMs = (FAL.retryBackoffMs ?? 8000) * attempt;
      log.warn(`fal ${endpoint} attempt ${attempt}/${maxTries} failed (${e.message.slice(0, 160)}) — retrying in ${Math.round(backoffMs / 1000)}s…`);
      await sleep(backoffMs);
    }
  }
  throw lastErr ?? new Error(`fal ${endpoint} failed after retries`);
}

// ── Submit ONCE, then await (cast images) ────────────────────────────────────────────────────────
// runFal above is wrong for anything sold as "one click, one charge per image", for two reasons: it
// re-POSTs the WHOLE job when anything after the submit fails, and its submit rides fetchRetry, which
// itself retries a 5xx or a timeout. Either can turn one paid image into two. That is an acceptable
// trade for renders (a lost render is worse than a rare double charge) and is left untouched; image
// jobs use this pair instead, which mirrors segmind.js:
//   * submitFalOnce owns the ONLY POST, retried only when the failure proves fal never took it;
//   * awaitFalJob only ever GETs, so nothing after acceptance can buy anything again.

/** Where a human looks for a request that may or may not have been queued. */
const FAL_DASHBOARD = 'https://fal.ai/dashboard';

/** The human-readable part of a fal error body (FastAPI puts it under `detail`). */
function falDetailOf(body) {
  if (body == null) return '';
  if (typeof body === 'string') return body.slice(0, 400);
  const d = body.detail ?? body.error ?? body.message ?? body;
  return typeof d === 'string' ? d.slice(0, 400) : debugBody(d, 400);
}

/** One request, returned as data: a non-2xx is NOT thrown, because only the caller knows whether a
 *  status means "rejected, nothing queued" (a 4xx on a submit) or "possibly queued" (a 5xx). Its
 *  timeout covers the body too (fetchTextRetry): an answer that stalls after its headers is cut off —
 *  on a submit that is "possibly queued", like any other abort. */
async function falFetch(url, opts, retryOpts) {
  const { status, ok, text } = await fetchTextRetry(url, opts, retryOpts);
  let body;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status, ok, body };
}

/** Tag a submit error with what the caller needs to decide (and say) what happened. */
const submitErr = (message, { noRetry, ambiguous, status, endpoint }) =>
  Object.assign(new Error(message), { noRetry, ambiguous, status, endpoint });

/** The wording for every "possibly accepted" submit — the money sentence, said the same way each time. */
const MAY_BE_BILLED = 'the image MAY already have been queued and billed. It is NOT retried: a second POST would buy a second image. '
  + `Check the fal dashboard (${FAL_DASHBOARD}) for a request made just now before generating again.`;

/** Classify a non-2xx answer to a SUBMIT. Only a 429 is retryable; everything else stops here. */
function falSubmitError(endpoint, { status, body }) {
  const detail = falDetailOf(body);
  if (status === 429) {
    // Rate limited IS a rejection: nothing was queued, so asking again costs nothing.
    return submitErr(`fal ${endpoint}: HTTP 429 — rate limited. [${detail}]`, { noRetry: false, ambiguous: false, status, endpoint });
  }
  if (status === 401 || status === 403) {
    return submitErr(`fal ${endpoint}: HTTP ${status} — FAL_KEY was rejected; check it at ${FAL_DASHBOARD}/keys. Nothing was queued. [${detail}]`, { noRetry: true, ambiguous: false, status, endpoint });
  }
  if (status === 404) {
    return submitErr(`fal ${endpoint}: HTTP 404 — no such endpoint; copy the id verbatim from the model's fal.ai API tab. Nothing was queued. [${detail}]`, { noRetry: true, ambiguous: false, status, endpoint });
  }
  if (status >= 400 && status < 500) {
    // A deterministic answer (400/422 validation, a content-policy flag on the prompt, …): asking again
    // gets the same answer. The body detail is kept whole enough that a content_policy_violation token
    // survives for isContentPolicyError and the web banner.
    return submitErr(`fal ${endpoint}: the request was rejected (HTTP ${status}): ${detail}`, { noRetry: true, ambiguous: false, status, endpoint });
  }
  // A 5xx (or anything stranger) ANSWERED mid-submit is ambiguous: fal may have queued the job before
  // something in front of it fell over. Stop, say what we do not know, never re-buy.
  return submitErr(`fal ${endpoint}: the submit failed with HTTP ${status}${detail ? ` (${detail})` : ''} — ${MAY_BE_BILLED}`, { noRetry: true, ambiguous: true, status, endpoint });
}

/**
 * A submit that threw before any HTTP status came back. `fetch` fails the same way whether the
 * connection died before the body left or after fal accepted it, so only a provably pre-send failure
 * (isPreSendError: DNS, refused, unroutable, TLS) is retryable. An abort from our own timeout, a reset
 * socket or anything unknown is "possibly accepted" and stops here.
 */
function falTransportSubmitError(endpoint, e, requestTimeoutMs) {
  if (isPreSendError(e)) {
    const code = e?.cause?.code ?? e?.code ?? e?.message;
    return submitErr(`fal ${endpoint}: the request never reached fal (${code}) — nothing was queued.`, { noRetry: false, ambiguous: false, status: undefined, endpoint });
  }
  const why = e?.name === 'AbortError' ? `no answer within ${Math.round(requestTimeoutMs / 1000)}s` : (e?.cause?.code ?? e?.message ?? String(e));
  return submitErr(`fal ${endpoint}: the submit did not complete (${why}) and we cannot tell whether fal queued it — ${MAY_BE_BILLED}`, { noRetry: true, ambiguous: true, status: undefined, endpoint });
}

/**
 * Queue ONE fal job and return its handle. This is the only place an image POST is ever repeated,
 * and only for what provably was not accepted: an HTTP 429, or a transport failure from before the
 * request could land. The POST itself runs with retries:0, so this loop is the ONE retry budget and the
 * number of jobs this call could have started is exactly the number of attempts that got past
 * "provably not sent". A missing key throws before any request.
 * Every error carries `{noRetry, ambiguous, status}`; `ambiguous:true` means "MAY be queued and billed".
 * `signal` (a cancel) is checked before every send and cuts the backoff short; a POST already in
 * flight is never aborted, so its answer still decides. Cancelled before a send, the error carries
 * `aborted:true`: every earlier attempt was provably not queued, so nothing was bought.
 * @returns {Promise<{endpoint:string, requestId:string, statusUrl:string, responseUrl:string}>}
 */
export async function submitFalOnce(endpoint, args, { requestTimeoutMs = 120000, signal } = {}) {
  const headers = falHeaders({ 'Content-Type': 'application/json' }); // keyless fails here, pre-flight
  const url = `${FAL.baseUrl}/${endpoint}`;
  const body = JSON.stringify(args);
  const maxTries = Math.max(1, FAL.maxRetries ?? 3);
  let lastErr;

  for (let attempt = 1; attempt <= maxTries; attempt++) {
    // A cancel stops the NEXT send, never one in flight: an abort mid-POST could not tell "never
    // sent" from "accepted, reply lost".
    if (signal?.aborted) {
      throw Object.assign(submitErr(`fal ${endpoint}: cancelled before the request was sent — nothing was queued.`, { noRetry: true, ambiguous: false, status: undefined, endpoint }), { aborted: true });
    }
    let err;
    try {
      const r = await falFetch(url, { method: 'POST', headers, body }, { retries: 0, timeoutMs: requestTimeoutMs });
      if (r.ok) {
        const requestId = r.body?.request_id;
        // fal said yes but gave no handle: a job may exist that we can never poll. That is "possibly
        // billed", and a resubmit would be a second image — so stop, and say so.
        if (!requestId) {
          throw submitErr(`fal ${endpoint}: the submit answered HTTP ${r.status} without a request_id (${debugBody(r.body, 200)}) — ${MAY_BE_BILLED}`, { noRetry: true, ambiguous: true, status: r.status, endpoint });
        }
        const statusUrl = r.body?.status_url || `${FAL.baseUrl}/${endpoint}/requests/${requestId}/status`;
        const responseUrl = r.body?.response_url || `${FAL.baseUrl}/${endpoint}/requests/${requestId}`;
        log.info(`Queued fal job ${requestId} on ${endpoint}; polling status…`);
        return { endpoint, requestId, statusUrl, responseUrl };
      }
      err = falSubmitError(endpoint, r);
    } catch (e) {
      err = e?.noRetry ? e : falTransportSubmitError(endpoint, e, requestTimeoutMs);
    }
    lastErr = err;
    if (err.noRetry || attempt >= maxTries) throw err;
    const backoffMs = (FAL.retryBackoffMs ?? 8000) * attempt;
    log.warn(`fal ${endpoint} submit attempt ${attempt}/${maxTries} was not accepted (${err.message.slice(0, 160)}) — retrying in ${Math.round(backoffMs / 1000)}s…`);
    await sleepUnlessAborted(backoffMs, signal);
  }
  throw lastErr ?? new Error(`fal ${endpoint}: submit failed after ${maxTries} attempts`);
}

/** fal's in-flight queue states; anything else ends the polling. */
const FAL_PENDING = new Set(['IN_QUEUE', 'IN_PROGRESS']);
/** The end states that ARE the job's own failure. A missing or unknown status (a proxy's HTML page,
 *  an empty body, a state name fal adds later) is only a status we could not read. */
const FAL_FAILED = new Set(['FAILED', 'ERROR', 'CANCELLED', 'CANCELED']);

/**
 * Wait for an ACCEPTED fal job and fetch its result. GETs only — a status poll or a result read
 * starts no work, so these may retry; nothing here can loop back into a POST. Also the whole of a
 * later "check again" (retrieve): the same job handle, polled again.
 * Every error it throws carries `{accepted:true, requestId, statusUrl, responseUrl}`: the job was
 * taken (and may be billed), so the caller records it as abandoned with something a retrieve can use.
 * `jobState` is set only when fal itself reported a failed end (FAL_FAILED) — the one case asking
 * again cannot change. An aborted `signal` stops the polling (between polls) and the result GET.
 * @returns {Promise<{endpoint:string, requestId:string, result:object, statusUrl:string, responseUrl:string}>}
 */
export async function awaitFalJob(job, { timeoutMs, intervalMs, signal } = {}) {
  const { endpoint = 'job', requestId } = job ?? {};
  const statusUrl = job?.statusUrl || `${FAL.baseUrl}/${endpoint}/requests/${requestId}/status`;
  const responseUrl = job?.responseUrl || `${FAL.baseUrl}/${endpoint}/requests/${requestId}`;
  const label = `fal job ${requestId} on ${endpoint}`;
  const httpErr = (what, r) => Object.assign(new Error(`${label}: HTTP ${r.status} on the ${what}: ${falDetailOf(r.body)}`), { status: r.status });
  // pollUntil checks the deadline only BETWEEN polls, so each GET (body included) is bounded by what
  // is left of it, and is not retried past it; a cancel cuts the GET in flight and its backoff.
  const deadline = Date.now() + (timeoutMs ?? 1200000);
  const net = () => ({ retries: 2, deadline, signal });

  try {
    const headers = falHeaders();
    const status = await pollUntil(
      async () => {
        const r = await falFetch(statusUrl, { headers }, net());
        if (!r.ok) throw httpErr('status poll', r);
        return r.body;
      },
      (s) => !FAL_PENDING.has(String(s?.status ?? '').toUpperCase()),
      { intervalMs: intervalMs ?? 2500, timeoutMs: timeoutMs ?? 1200000, label, signal },
    );
    const state = String(status?.status ?? '').toUpperCase();
    if (state !== 'COMPLETED') {
      const err = new Error(`${label} ended ${status?.status ?? '(no status)'}: ${debugBody(status, 300)}`);
      // `jobState`: the job itself ended badly — distinct from a status we merely could not read,
      // which leaves the image retrievable.
      if (FAL_FAILED.has(state)) err.jobState = state;
      throw err;
    }
    if (signal?.aborted) throw Object.assign(new Error(`${label}: stopped before reading the result: cancelled`), { name: 'AbortError', aborted: true });

    const r = await falFetch(responseUrl, { headers }, net());
    // A 4xx here is the job's own failure (e.g. a moderation 422 on the generated image); the detail
    // keeps its content_policy_violation token for the caller's refusal classifier.
    if (!r.ok) throw httpErr('result request', r);
    return { endpoint, requestId, result: r.body, statusUrl, responseUrl };
  } catch (e) {
    throw Object.assign(e instanceof Error ? e : new Error(String(e)), { accepted: true, endpoint, requestId, statusUrl, responseUrl });
  }
}

/**
 * Mint a persistent Kling voice_id from a clean reference clip (5–30s, single speaker). One-time per
 * character; the id is then replayed on every generation for identical timbre (fal create-voice).
 * Returns the voice_id string.
 */
export async function mintVoice(clipPath) {
  const voiceUrl = await toFalInput(clipPath);
  const result = await runFal(FAL.createVoiceEndpoint, { voice_url: voiceUrl }, { timeoutMs: 300000 });
  const voiceId = result?.voice_id ?? result?.data?.voice_id;
  if (!voiceId) throw new Error(`create-voice returned no voice_id: ${JSON.stringify(result).slice(0, 300)}`);
  return String(voiceId);
}

/**
 * Money-safe live check of a FAL_KEY. Sends a DELIBERATELY INVALID create-voice request (empty body
 * → missing required voice_url) and reads only the HTTP status — no job is ever queued, nothing is
 * billed. 401/403 → bad key; other statuses (400/422 validation, or 200) → the key authenticated.
 * Takes the key EXPLICITLY (config.fal.apiKey is a frozen snapshot; the wizard's fresh key isn't in it).
 * @returns {Promise<{ok:boolean, reason?:string, status?:number, detail?:string}>}
 */
export async function validateFal(apiKey) {
  if (!apiKey) return { ok: false, reason: 'missing' };
  let res;
  try {
    res = await fetchRetry(
      `${FAL.baseUrl}/${FAL.createVoiceEndpoint}`,
      { method: 'POST', headers: { Authorization: `Key ${apiKey}`, 'Content-Type': 'application/json' }, body: '{}' },
      { retries: 0, timeoutMs: 20000 },
    );
  } catch (e) {
    return { ok: false, reason: 'network', detail: e.message };
  }
  if (res.status === 401 || res.status === 403) return { ok: false, reason: 'auth', status: res.status };
  return { ok: true, status: res.status };
}

/**
 * Run one Kling generation on fal and download its output(s) to destDir. `args` is the endpoint's
 * arguments object (prompt|multi_prompt, elements[{frontal_image_url, reference_image_urls, voice_id}],
 * aspect_ratio, generate_audio, duration, …) — built by fal-kling.js and verified against the
 * endpoint's fal "API" tab. fal result URLs EXPIRE, so we download immediately. Returns local paths.
 * `onSubmit({requestId, endpoint})` fires the instant fal ACCEPTS the job — the caller's only
 * evidence that this render really left the machine (fal issues no completion receipt).
 */
export async function generateKling(args, { endpoint = FAL.klingEndpoint, destDir, timeoutMs, onSubmit } = {}) {
  const result = await runFal(endpoint, args, { timeoutMs: timeoutMs ?? 1200000, onSubmit });
  return downloadResultFiles(result, destDir, 'fal Kling');
}

/**
 * Run one Seedance 2.0 generation on fal and download its output(s) to destDir. `args` is the
 * endpoint's arguments object ({ prompt, image_urls, audio_urls?, aspect_ratio, resolution,
 * duration, generate_audio }) — built by seedance-args.js and verified against the endpoint's fal
 * "API" tab. It must NEVER carry `seed` or `negative_prompt`: both are HTTP 422 on this endpoint
 * (and 422s are deterministic, so runFal surfaces them without retrying). `endpoint` switches
 * between the standard and mini (probe) tiers. fal result URLs EXPIRE → downloaded immediately.
 */
export async function generateSeedance(args, { endpoint = FAL.seedanceEndpoint, destDir, timeoutMs, onSubmit } = {}) {
  const result = await runFal(endpoint, args, { timeoutMs: timeoutMs ?? 1200000, onSubmit });
  return downloadResultFiles(result, destDir, 'fal Seedance');
}

/** Build the fal Topaz video-upscale args object. Pure (unit-tested). */
export function topazArgs(videoUrl, { upscaleFactor = 2, model } = {}) {
  const args = { video_url: videoUrl, upscale_factor: upscaleFactor };
  if (model) args.model = model;
  return args;
}

/**
 * Upscale a local video via fal Topaz (fal-ai/topaz/upscale/video) and download the result to destDir.
 * Uploads the source to fal storage, submits { video_url, upscale_factor, model }, polls, and downloads
 * the { video:{url} } output (handled by resultFileUrls). Mirrors generateKling. Returns the local path.
 */
export async function topazUpscale(videoPath, { destDir, upscaleFactor = 2, model = FAL.topazModel, endpoint = FAL.topazEndpoint, timeoutMs } = {}) {
  const videoUrl = await uploadToStorage(videoPath);
  const result = await runFal(endpoint, topazArgs(videoUrl, { upscaleFactor, model }), { timeoutMs: timeoutMs ?? 1800000 });
  const urls = resultFileUrls(result);
  if (!urls.length) throw new Error(`fal Topaz job produced no video url: ${JSON.stringify(result).slice(0, 400)}`);
  ensureDir(destDir);
  const url = urls[0];
  const res = await fetchRetry(url, {}, { retries: 3 });
  if (!res.ok) throw new Error(`fal Topaz output download failed (${url.slice(0, 80)}): HTTP ${res.status}`);
  const base = (() => { try { return path.basename(new URL(url).pathname) || 'upscaled.mp4'; } catch { return 'upscaled.mp4'; } })();
  return writeBuffer(path.join(destDir, base.replace(/[/\\]/g, '_')), Buffer.from(await res.arrayBuffer()));
}

export default { fileToDataUri, uploadToStorage, toFalInput, toFalInputAs, falRef, mintVoice, generateKling, generateSeedance, topazUpscale, topazArgs, paidClipOf, validateFal, isValidationError, isTransientFalError, isContentPolicyError, submitFalOnce, awaitFalJob };
