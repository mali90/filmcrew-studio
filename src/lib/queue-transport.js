// Provider-neutral plumbing for queue-style render APIs (submit → poll → download). fal.ai is the
// only provider today, but none of this is fal-specific: a second queue-based provider reuses the
// same result-shape reader, downloader and error classifiers. It takes NO configuration of its own —
// every caller passes what it needs, so nothing here reads config.js or a provider's env. (It is not
// in web/server's static graph, and must not be put there without checking the note on the logger
// import below.)
//
// The render helpers were extracted verbatim from fal.js, which still re-exports each of them so no
// downstream import ever changed. The cast-image helpers below (resultImageFiles, downloadImageResult,
// isRefusedImageResult, imageContentPolicyError, isPreSendError) are NOT re-exported by fal.js:
// import them from here.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
// logger.js reads LOG_LEVEL off process.env, so it is not itself config-free; queue-transport is in
// neither web/server's nor prompt-compose's static graph, which is why that is fine HERE and not a
// licence to import it from either. (util.js pulls it in too — that is exactly why the pure text
// helpers had to move to src/lib/text.js.)
import log from './logger.js';
import { fetchRetry, writeBuffer, ensureDir, sleepUnlessAborted, readBodyCapped } from './util.js';

const MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.aac': 'audio/aac',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm',
};
/** Content type for a local asset, by extension (both providers' url fields are content-typed). */
export const mimeFor = (p) => MIME[path.extname(p).toLowerCase()] || 'application/octet-stream';

/** Inline a local file as a base64 data URI — every queue provider's url fields accept these, so
 *  this is the upload mode that needs no storage service (and therefore no second API key). */
export async function fileToDataUri(filePath) {
  const buf = await fs.readFile(filePath);
  return `data:${mimeFor(filePath)};base64,${buf.toString('base64')}`;
}

// A deterministic rejection (bad args / validation) — surface immediately, never retry.
const VALIDATION = /validation|unprocessable|invalid|must be|required|not (a )?valid|bad request|exceeds|unsupported/i;
export function isValidationError(err) {
  const m = String(err?.message ?? '');
  return /HTTP 4(00|22)\b/.test(m) || VALIDATION.test(m);
}

// The provider ALSO returns a 4xx (seen as HTTP 422 "…is not valid: timeout while fetching resource")
// when its worker transiently fails to fetch a reference URL we just uploaded — a CDN/propagation
// race, NOT a bad argument. Those must stay retryable despite matching VALIDATION above; a resubmit
// after backoff normally clears it. Keep this narrow to fetch/download timeouts so real bad-arg 422s
// still fail fast.
const TRANSIENT_FETCH = /timeout while fetching|fetching (the )?resource|failed to (fetch|download)|could not (fetch|download|retrieve)|unable to (fetch|download|access)|timed out fetching/i;
export function isTransientError(err) {
  return TRANSIENT_FETCH.test(String(err?.message ?? ''));
}

// A content-policy rejection: the model's moderation flagged the GENERATED video (or, rarely, an
// input) as sensitive — a false positive on a benign prompt is common. It is NOT retried: a resubmit
// is a fresh PAID generation, and the user's constraint is "don't add cost" on this 422. We only
// swap the raw provider blob for a clear, actionable message. Detected across both surfaces the
// provider uses: an HTTP-4xx response body and a FAILED status blob.
const CONTENT_POLICY = /content_policy_violation|sensitive content|partner_validation_failed|content policy/i;
export function isContentPolicyError(err) {
  return CONTENT_POLICY.test(String(err?.message ?? ''));
}
// Keep the `content_policy_violation` token in the message so the web banner can key off it.
// `provider` only names who flagged it — the wording (and the token) is identical everywhere.
export function contentPolicyError(err, endpoint, provider = 'fal') {
  return new Error(`${provider} ${endpoint}: the generated video was flagged by content moderation as sensitive (content_policy_violation) — usually a false positive on a benign prompt. Revise the plan to rephrase it (LLM only, no render spend), or retry to re-roll. [${String(err?.message ?? '').slice(0, 160)}]`);
}
/**
 * The same refusal for a generated IMAGE (cast creation). Same token, so isContentPolicyError and the
 * web banner still recognise it; `kind: 'refused'` is what the draft records. It never suggests a
 * free retry: a refused image may still bill, and generating again is a new paid image.
 * It keeps more of the answer than its twin: the image's tile quotes the provider's own sentence, which
 * comes after the job id and the endpoint — with a real id, 160 characters end before it.
 */
export function imageContentPolicyError(err, target, provider = 'fal') {
  return Object.assign(new Error(`${provider} ${target}: the generated image was flagged by content moderation as sensitive (content_policy_violation) — often a false positive on a benign description. Reword the description and generate again; the provider may still charge for refused images. [${String(err?.message ?? '').slice(0, 400)}]`), { kind: 'refused' });
}

/**
 * Transport-level failures that PROVE a POST never reached the provider: the host never resolved,
 * the connection was refused or unroutable, TLS never came up, or the CONNECT (not the response)
 * timed out. Only these make a resubmit free. Deliberately a small allow-list — an AbortError from
 * our own timeout or an ECONNRESET can mean "accepted, reply lost", and a blind resubmit is how one
 * paid image becomes two. Mirrors PRE_SEND_CODES/errorCodes in segmind.js (keep the two in step);
 * fal's submit-once path uses this copy, and segmind.js keeps its own.
 */
const PRE_SEND_CODES = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ENETDOWN', 'EHOSTDOWN',
  'UND_ERR_CONNECT_TIMEOUT', 'ERR_INVALID_URL',
  'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID',
]);

/** Every `code`/`name` in an error's `cause` chain and any AggregateError members — undici buries the
 *  real reason two levels down under a bare `TypeError: fetch failed`. */
function errorCodes(err, seen = new Set()) {
  const out = [];
  let e = err;
  while (e && typeof e === 'object' && !seen.has(e)) {
    seen.add(e);
    if (e.code) out.push(String(e.code));
    if (e.name) out.push(String(e.name));
    if (Array.isArray(e.errors)) for (const sub of e.errors) out.push(...errorCodes(sub, seen));
    e = e.cause;
  }
  return out;
}

/** True only when the failure proves the request never left (see PRE_SEND_CODES). */
export function isPreSendError(err) {
  return errorCodes(err).some((c) => PRE_SEND_CODES.has(c));
}

/** The name the provider's own closing still is always saved under (see `saveAs` below) — the ROLE
 *  marker every consumer tells the courtesy artifact from the paid clip by. */
export const LAST_FRAME_FILE = 'last_frame.png';

/**
 * Every downloadable file in a queue result, tagged with whether the JOB depends on it and — where
 * the destination name MATTERS — what to save it as.
 * `optional: true` marks a courtesy artifact: something the provider threw in that we would like but
 * that is reproducible locally, so failing to fetch it must never discard the paid render.
 * REQUIRED first, courtesy last, always: what the job billed for has to be `[0]` for the callers
 * that take the first output, and a CDN is free to serve a video from an extensionless url, so no
 * consumer can find it back by filename.
 */
function resultFiles(result) {
  const files = [];
  const push = (v, optional = false, saveAs = null) => { if (v?.url) files.push({ url: v.url, optional, saveAs }); };
  push(result?.video);
  for (const v of result?.videos ?? []) push(v);
  if (typeof result?.url === 'string') files.push({ url: result.url, optional: false, saveAs: null });
  // A provider that was asked for its own closing still (`return_last_frame`) returns it alongside
  // the video. `saveAs` is what makes it usable: a result URL is content-hashed (…/<hash>.png) on
  // both real CDNs, so keying on the URL's basename would land the frame under an arbitrary name and
  // every downstream seam would silently fall back to an ffmpeg grab of pixels we already paid for.
  // It lands at <job>/last_frame.png — the exact file every downstream seam reads. OPTIONAL by
  // construction: the same frame can always be grabbed off the finished clip with ffmpeg (see
  // pipeline.closingFrameFor), and the video is what was paid for.
  push(result?.last_frame, true, LAST_FRAME_FILE);
  return files;
}

/** Pull every downloadable file URL out of a queue result ({ video:{url} } and common variants). */
export function resultFileUrls(result) {
  return resultFiles(result).map((f) => f.url);
}

/**
 * The paid render among a download's outputs, picked by ROLE: the closing still is the only courtesy
 * artifact this transport fetches and it always lands under LAST_FRAME_FILE, so everything else is
 * video the job was billed for. Never by extension — `…/videos/9f3ac` with no suffix is a perfectly
 * ordinary CDN url, and reading the still as the clip would stitch a PNG into the cut.
 */
export const paidClipOf = (outs) => (outs ?? []).find((p) => path.basename(p) !== LAST_FRAME_FILE) ?? outs?.[0] ?? null;

/**
 * Download every file url in a completed queue result to destDir (shared by the video backends).
 * A required file that will not download is a hard error; an OPTIONAL one is skipped with a warning
 * on stderr — the clip is already generated and billed, and throwing it away over a missing courtesy
 * still would cost the user a whole re-render to recover something ffmpeg can produce for free.
 * Ordered as resultFiles orders it: the paid video(s) first, the courtesy still last.
 */
export async function downloadResultFiles(result, destDir, label) {
  const files = resultFiles(result);
  if (!files.some((f) => !f.optional)) {
    throw new Error(`${label} job produced no video url: ${JSON.stringify(result).slice(0, 400)}`);
  }
  ensureDir(destDir);
  const paths = [];
  for (const [i, { url, optional, saveAs }] of files.entries()) {
    const base = saveAs ?? (() => { try { return path.basename(new URL(url).pathname) || `out_${i + 1}.mp4`; } catch { return `out_${i + 1}.mp4`; } })();
    try {
      const res = await fetchRetry(url, {}, { retries: 3 });
      if (!res.ok) throw new Error(`${label} output download failed (${url.slice(0, 80)}): HTTP ${res.status}`);
      paths.push(await writeBuffer(path.join(destDir, base.replace(/[/\\]/g, '_')), Buffer.from(await res.arrayBuffer())));
    } catch (e) {
      if (!optional) throw e;
      log.warn(`${label}: could not download the optional ${base} (${String(e?.message ?? e).slice(0, 120)}) — falling back to a local frame grab.`);
    }
  }
  return paths;
}

// ── Image results (cast creation) ────────────────────────────────────────────────────────────────
// One image per provider request, so only the FIRST image of a result is ever downloaded. The shapes
// are read tolerantly: fal returns images[{url,width,height}], Segmind's queue result carries
// `output` (string or array — unverified until the live pass), and a data: url is a valid answer.

/** Every image entry in a result as {url, width, height}, in a fixed order, de-duplicated by url. */
function imageEntries(result) {
  if (!result || typeof result !== 'object') return [];
  const out = [];
  const seen = new Set();
  const push = (v) => {
    const url = typeof v === 'string' ? v : v?.url;
    if (typeof url !== 'string' || !url || seen.has(url)) return;
    seen.add(url);
    out.push({ url, width: v?.width, height: v?.height });
  };
  for (const v of Array.isArray(result.images) ? result.images : []) push(v);
  push(result.image);
  for (const v of Array.isArray(result.output) ? result.output : [result.output]) push(v);
  push(result.url);
  return out;
}

/** Every image url in a queue result: images[], image, output, url — in that order, no duplicates. */
export function resultImageFiles(result) {
  return imageEntries(result).map((e) => e.url);
}

/**
 * True only on the provider's own evidence of a refusal: an NSFW flag, or an EMPTY answer where the
 * image belongs (`images: []`, `output: []`). A result we simply cannot read — not JSON, no known
 * key, entries without a url — is not a refusal: a refusal is final, and that job is paid for, so
 * the downloader keeps it retrievable instead.
 */
export function isRefusedImageResult(result) {
  if (!result || typeof result !== 'object') return false;
  const n = result.has_nsfw_concepts;
  if ((Array.isArray(n) ? n.includes(true) : n === true) || result.nsfw === true || result.is_nsfw === true) return true;
  if (resultImageFiles(result).length) return false;
  const empty = (v) => (Array.isArray(v) && v.length === 0) || v === '';
  return empty(result.images) || empty(result.output);
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** The image type of a payload, by its magic bytes alone — never by url, extension or content-type. */
function sniffImage(buf) {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIG)) return { ext: '.png', mime: 'image/png' };
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { ext: '.jpg', mime: 'image/jpeg' };
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return { ext: '.webp', mime: 'image/webp' };
  return null;
}

/**
 * Whether the payload is a WHOLE image, not just its first bytes: a PNG's IEND chunk, a JPEG's EOI
 * marker (each within the last KiB — some encoders pad after it), a WebP's RIFF size all present. A
 * cut-off download would otherwise be stored as `done`, and saved as a reference no renderer reads.
 */
function isWholeImage(buf, ext) {
  const tail = Math.max(0, buf.length - 1024);
  if (ext === '.png') return buf.indexOf(PNG_END, tail) >= 0;
  if (ext === '.jpg') return buf.indexOf(JPEG_END, Math.max(3, tail)) >= 0;
  return buf.length >= 12 && buf.readUInt32LE(4) + 8 <= buf.length;
}
const PNG_END = Buffer.from([0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]); // "IEND" + its CRC
const JPEG_END = Buffer.from([0xff, 0xd9]);

/** Width/height from a PNG's IHDR, or null. */
function pngSize(buf) {
  if (buf.length < 24 || buf.toString('latin1', 12, 16) !== 'IHDR') return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/** `retrievable`: the payload was not one we know how to read, so a fixed reader could still fetch
 *  it — the caller keeps the image retrievable rather than final. */
const downloadError = (message, cause, extra) => Object.assign(new Error(message, cause ? { cause } : undefined), { kind: 'download', ...extra });

/** Decode a data: url locally — the bytes are already here, so no request is made. */
function decodeDataUrl(url) {
  const m = /^data:([^,]*),(.*)$/s.exec(url);
  if (!m) return null;
  if (/;base64$/i.test(m[1])) return Buffer.from(m[2], 'base64');
  return Buffer.from(m[2].replace(/%([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1');
}

/** A bare base64 image (no data: prefix — one shape Segmind's unverified v2 result may take), or null. */
function decodeBareBase64(s) {
  const t = String(s).replace(/\s+/g, '');
  if (t.length < 16 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(t)) return null;
  const buf = Buffer.from(t, /[-_]/.test(t) ? 'base64url' : 'base64');
  return sniffImage(buf) ? buf : null;
}

/**
 * GET an image's bytes under ONE deadline and the caller's cancel, both held until the LAST byte.
 * fetchRetry's timeout ends when the headers arrive, so a CDN that answered and then stalled (or
 * trickled) could hold a paid batch open forever, deaf to a cancel. A GET starts no work, so a 5xx,
 * a 429 or a dropped connection is tried again — inside the same deadline.
 */
/** The most one generated image may weigh. A 4K PNG is a few tens of MB; anything past this is not
 *  an image we asked for (a video from a custom endpoint, a runaway body). */
export const MAX_IMAGE_BYTES = 64 * 1024 * 1024;

const tooLargeText = (maxBytes) => `the result is larger than an image can be (over ${maxBytes} bytes) — it was not stored`;

async function fetchImageBytes(url, { timeoutMs, signal, maxBytes = MAX_IMAGE_BYTES }) {
  const ctrl = new AbortController();
  const stop = () => ctrl.abort();
  const timer = setTimeout(stop, Math.min(2 ** 31 - 1, Math.max(0, timeoutMs))); // past 2^31-1 a timer fires at once
  if (signal?.aborted) stop();
  else signal?.addEventListener('abort', stop, { once: true });
  try {
    for (let attempt = 0; ; attempt += 1) {
      let status = null;
      try {
        const res = await fetch(url, { method: 'GET', signal: ctrl.signal });
        if (res.ok) return await readBodyCapped(res, maxBytes);
        status = res.status;
        await res.body?.cancel().catch(() => {});
      } catch (e) {
        if (e?.tooLarge) throw e; // the provider's own answer: asking again gets the same bytes
        if (ctrl.signal.aborted) throw new Error(signal?.aborted ? 'cancelled' : `not complete within ${Math.round(timeoutMs / 1000)}s`, { cause: e });
        if (attempt >= 3) throw e;
      }
      if (status != null && (attempt >= 3 || (status !== 429 && status < 500))) throw new Error(`HTTP ${status}`);
      await sleepUnlessAborted(800 * 2 ** attempt, ctrl.signal);
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}

/**
 * Download the FIRST image of a finished image job to `<destBase>.<ext>`, the extension taken from the
 * payload's SIGNATURE (CDN urls are often extensionless or lie).
 * - data: urls are decoded locally; http(s) urls are a plain GET with NO auth headers — Segmind's CDN
 *   rejects its own API key, and a result url needs none. A GET starts no work, so it may retry. The
 *   GET runs under `timeoutMs` (default 2 min) and `signal`, both held through the body.
 *   A bare base64 string is decoded locally too when its bytes are a PNG/JPEG/WebP; any other string
 *   throws with `retrievable: true` (a reader that learns the shape could still fetch it).
 * - The image may weigh at most `maxBytes` (default MAX_IMAGE_BYTES): a larger download is refused as
 *   it is read, never buffered, and a larger inline result is refused too — a final download error.
 * - A payload that is not PNG/JPEG/WebP (an expired link's HTML page, a video, nothing) is refused and
 *   leaves NOTHING behind: the bytes are checked in memory, then written to a temp name in the same
 *   directory and renamed into place. A stored "i003.png" that is really HTML would be copied into
 *   elements/references by the commit and uploaded by the next render.
 * Every failure throws with `kind: 'download'` — the image may be paid for, so the caller keeps the
 * request id and can fetch the result again; it must never resubmit.
 * @returns {Promise<{file:string, ext:string, mime:string, sha256:string, bytes:number, width:number|null, height:number|null}>}
 */
export async function downloadImageResult(result, destBase, label, { timeoutMs = 120000, signal, maxBytes = MAX_IMAGE_BYTES } = {}) {
  const [entry] = imageEntries(result);
  // No url we can read (and no refusal, which is decided before a download): retrievable.
  if (!entry) throw downloadError(`${label}: the job finished, but its result holds no image url we can read: ${JSON.stringify(result ?? null).slice(0, 300)}`, undefined, { retrievable: true });
  const { url } = entry;
  let buf;
  if (/^data:/i.test(url)) {
    buf = decodeDataUrl(url);
    if (!buf) throw downloadError(`${label}: malformed data: url in the result`);
  } else if (/^https?:\/\//i.test(url)) {
    try {
      buf = await fetchImageBytes(url, { timeoutMs, signal, maxBytes });
    } catch (e) {
      // Oversized is final, like a payload that is not an image: no `cause`, so it is not retrievable.
      if (e?.tooLarge) throw downloadError(`${label}: ${tooLargeText(maxBytes)} (${url.slice(0, 80)})`);
      throw downloadError(`${label}: image download failed (${url.slice(0, 80)}): ${String(e?.message ?? e).slice(0, 160)}`, e);
    }
  } else {
    buf = decodeBareBase64(url);
    if (!buf) throw downloadError(`${label}: unsupported image url in the result (${url.slice(0, 80)})`, undefined, { retrievable: true });
  }

  // The same limit for an INLINE result (a data: url, bare base64): it arrived inside the queue's
  // answer, so it is already in memory, but an oversized one is still never stored.
  if (buf.length > maxBytes) throw downloadError(`${label}: ${tooLargeText(maxBytes)}`);

  const kind = sniffImage(buf);
  if (!kind) {
    const head = buf.subarray(0, 16).toString('latin1').replace(/[^\x20-\x7e]/g, '.');
    throw downloadError(`${label}: the downloaded file is not a PNG, JPEG or WebP image (${buf.length} bytes, starts "${head}") — refusing to store it`);
  }
  // Cut off: the same request can be read again ("Check again"), so it stays retrievable.
  if (!isWholeImage(buf, kind.ext)) throw downloadError(`${label}: the ${kind.mime} arrived incomplete (${buf.length} bytes) — refusing to store it`, undefined, { retrievable: true });

  const file = path.resolve(`${String(destBase).replace(/\.(png|jpe?g|webp)$/i, '')}${kind.ext}`);
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`);
  try {
    ensureDir(path.dirname(file));
    await fs.writeFile(tmp, buf);
    await fs.rename(tmp, file);
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw downloadError(`${label}: could not save the image to ${file}: ${e?.message ?? e}`, e);
  }

  const dim = (v) => (Number.isInteger(v) && v > 0 ? v : null);
  const size = dim(entry.width) && dim(entry.height)
    ? { width: entry.width, height: entry.height }
    : (kind.mime === 'image/png' ? pngSize(buf) : null);
  return {
    file,
    ext: kind.ext,
    mime: kind.mime,
    sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    bytes: buf.length,
    width: size?.width ?? null,
    height: size?.height ?? null,
  };
}

export default {
  mimeFor, fileToDataUri, resultFileUrls, downloadResultFiles, paidClipOf, LAST_FRAME_FILE, isValidationError, isTransientError, isContentPolicyError, contentPolicyError,
  resultImageFiles, downloadImageResult, isRefusedImageResult, imageContentPolicyError, isPreSendError,
};
