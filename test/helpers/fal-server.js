// Mock of the fal.ai queue API on 127.0.0.1:0. Tests point config.fal.baseUrl here via FAL_BASE_URL
// and set FAL_KLING_ENDPOINT=submit / FAL_CREATE_VOICE_ENDPOINT=create-voice. `opts` is a mutable
// object a test can flip between assertions (authFail, validationFail, failStatusOnce). `requests`
// records every hit for assertions. Never serves anything unless a client connects.
//
// IMAGE MODE (cast creation). A POST whose path, minus the leading '/', is a fal text-to-image or edit
// endpoint of an IMAGE_MODELS entry (src/lib/image-models.js — zero imports, so this mock stays safe
// for web/server/dev/demo.js to load) or is listed in `opts.imagePaths` (custom endpoints) is an IMAGE
// SUBMIT. Every other POST keeps the video behaviour BYTE-IDENTICAL: the fixed req_1 with /st/ and
// /rs/video, which the demo server and many tests depend on. Image jobs instead get:
//   * a UNIQUE id `req_<n>` (never req_1) and their own routes /img/st/<id>, /img/rs/<id>, /img/dl/<id>.png;
//   * a record in `imageJobs` as {id, path, args} (`requests` still logs every hit, image or not);
//   * a status that answers COMPLETED and a result `{ images:[{url,width,height,content_type,file_name}] }`
//     (+ `usage:{cost}` with opts.imageCost) whose url serves real PNG bytes (solidPng), with no auth.
// `imagePosts()` counts every image-submit POST that reached the mock — 429'd ones included, since a
// POST is what a provider would bill — while `imageJobs` holds only the ones it recorded as a job.
//
// Image knobs (all optional, read at request time unless noted):
//   imagePaths          ['my/endpoint', …] — extra paths to treat as image submits (custom models)
//   imageRateLimitTimes N → the next N image submits answer HTTP 429 and record NO job (counts down)
//   imageSubmit5xx      N (counts down) or true (all) → the job IS recorded, then HTTP 500 is returned:
//                       the "possibly accepted" case a client must never re-POST
//   imageSubmitReject   {status, detail} → image submits answer that 4xx with {detail} and record NO
//                       job: a deterministic rejection (a 422 validation, a prompt flagged as
//                       content_policy_violation) — nothing queued, nothing billed, never resent
//   imageSubmitHang     the job is recorded and the POST is NEVER answered (the client must abort)
//   imageSubmitBodyStall the job is recorded and the POST answers 200 with HALF a body, never finished
//   imageStatusStall    every image status GET answers 200 with half a body and never finishes
//   imageForeignReceipt 'http://host:port' → the submit's status_url/response_url name THAT host
//   imageStatusFailOnce the first image status GET answers HTTP 500, later ones are normal (consumed:
//                       the mock sets it back to false; set it again to re-arm)
//   imageStatusFail     every image status GET answers HTTP 500 while truthy — the post-accept outage;
//                       flip it off and the same job answers again (a retrieve works). A string is
//                       the 500's `detail`.
//   imageStatusPending  every image status GET answers IN_PROGRESS while truthy (a job still working:
//                       the client keeps polling until it gives up or is cancelled)
//   imageRefusal       'http422' → the result GET answers 422 with a content_policy_violation detail
//                       'empty'   → the result is { images: [] }
//                       'nsfw'    → an image, plus has_nsfw_concepts:[true]
//                       Decided when the job is SUBMITTED (later flips do not touch existing jobs).
//   imageRefusalJobs    [n, …] 1-based ordinals in `imageJobs` the refusal applies to (default: all)
//   imageRefusalTimes   N → only the next N image jobs submitted are refused (counts down)
//   imageShape          where the url sits in the result: 'images' (default) | 'image' |
//                       'output-string' | 'output-array' | 'url' | 'data-uri' (images[0].url is a data: url)
//   imageCost           a number → the result carries usage:{cost}
//   imageNotPng         the image download serves an HTML page instead of a PNG
//   imageDownloadStall  the image download sends its headers and the first bytes, then never finishes
//                       (a CDN that stalls mid-body); close() drops the socket
//   imageSize           [w, h] → the image's size (default: what the args asked for, else 1024×1024)
//   imageDelayMs        the result GET waits this long before answering (overlap for concurrency tests)
//
// close() drops every open socket first (server.closeAllConnections), because a hung image submit is
// held open on purpose and would otherwise keep close() waiting forever.
import http from 'node:http';
import { IMAGE_MODELS } from '../../src/lib/image-models.js';
import { solidPng } from './png.js';

const readBody = (req) => new Promise((r) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => r(b)); });

/** Every fal image endpoint in the registry (text-to-image and edit), without a leading '/'. */
const REGISTRY_IMAGE_PATHS = new Set(Object.values(IMAGE_MODELS).flatMap((m) => {
  const f = m.providers?.fal;
  return f ? [f.t2i, f.edit].filter(Boolean) : [];
}));

/** The pixel size a request asked for — GPT Image's image_size, or Nano Banana's aspect_ratio. */
function sizeFromArgs(args) {
  const s = args?.image_size;
  if (Number.isInteger(s?.width) && Number.isInteger(s?.height)) return [s.width, s.height];
  if (args?.aspect_ratio === '2:3') return [1024, 1536];
  if (args?.aspect_ratio === '3:2') return [1536, 1024];
  return [1024, 1024];
}

/** A distinct colour per job (unique over any 256 in a row), so two generated images never share
 *  bytes or a sha256 — a commit test can tell i001 from i002 by content. */
const colourFor = (n) => [(n * 67) % 256, (n * 131 + 40) % 256, (n * 197 + 90) % 256];

export async function startFalServer({ videoBytes = Buffer.from('FAKE-MP4'), opts = {} } = {}) {
  let statusHits = 0;
  let videoHits = 0;
  const requests = [];
  const imageJobs = [];
  let imagePostCount = 0;
  const jobState = new Map(); // id → { n, size, rgb, refusal } — internal, never exposed
  const pngCache = new Map();
  const pngFor = ({ size: [w, h], rgb }) => {
    const key = `${w}x${h}:${rgb.join(',')}`;
    if (!pngCache.has(key)) pngCache.set(key, solidPng(w, h, rgb));
    return pngCache.get(key);
  };
  const isImagePath = (p) => {
    const id = p.replace(/^\/+/, '');
    return REGISTRY_IMAGE_PATHS.has(id) || (opts.imagePaths ?? []).some((x) => String(x).replace(/^\/+/, '') === id);
  };
  /** Count down a numeric knob; `true` means "always". Returns whether it fired. */
  const fire = (key) => {
    const v = opts[key];
    if (v === true) return true;
    if (typeof v === 'number' && v > 0) { opts[key] = v - 1; return true; }
    return false;
  };

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const body = ['POST', 'PUT'].includes(req.method) ? await readBody(req) : '';
    requests.push({ method: req.method, path: u.pathname, body, auth: req.headers.authorization });
    const base = `http://127.0.0.1:${server.address().port}`;
    const json = (c, o) => { res.writeHead(c, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };

    // ── image mode ──────────────────────────────────────────────────────────────
    if (req.method === 'POST' && isImagePath(u.pathname)) {
      imagePostCount++;
      // 429 is a rejection: nothing is queued, so nothing is recorded as a job.
      if (fire('imageRateLimitTimes')) return json(429, { detail: 'Rate limit exceeded' });
      // A 4xx answer to the submit is a rejection too: no job, so nothing is recorded in imageJobs.
      const reject = opts.imageSubmitReject;
      if (reject) return json(reject.status ?? 422, { detail: reject.detail ?? 'invalid request' });
      let args;
      try { args = body ? JSON.parse(body) : {}; } catch { args = body; }
      const id = `req_${101 + imageJobs.length}`; // never the video mock's fixed req_1
      imageJobs.push({ id, path: u.pathname.replace(/^\/+/, ''), args });
      const n = imageJobs.length;
      let refuse = Boolean(opts.imageRefusal);
      if (refuse && Array.isArray(opts.imageRefusalJobs)) refuse = opts.imageRefusalJobs.includes(n);
      else if (refuse && typeof opts.imageRefusalTimes === 'number') refuse = fire('imageRefusalTimes');
      jobState.set(id, {
        n,
        size: Array.isArray(opts.imageSize) ? opts.imageSize : sizeFromArgs(args),
        rgb: colourFor(n),
        refusal: refuse ? opts.imageRefusal : null,
      });
      // Recorded FIRST, then the failure: fal may have queued (and billed) a job it never confirmed.
      if (opts.imageSubmitHang) return undefined; // never answered; close() drops the socket
      if (opts.imageSubmitBodyStall) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write(`{"request_id":"${id}",`);
        return undefined; // the rest never comes
      }
      if (fire('imageSubmit5xx')) return json(500, { detail: 'Internal Server Error' });
      const at = opts.imageForeignReceipt ?? base;
      return json(200, { request_id: id, status_url: `${at}/img/st/${id}`, response_url: `${at}/img/rs/${id}` });
    }
    if (u.pathname.startsWith('/img/st/')) {
      const id = u.pathname.slice('/img/st/'.length);
      if (!jobState.has(id)) return json(404, { detail: 'Request not found' });
      if (opts.imageStatusFailOnce) { opts.imageStatusFailOnce = false; return json(500, { detail: 'transient' }); }
      if (opts.imageStatusFail) return json(500, { detail: typeof opts.imageStatusFail === 'string' ? opts.imageStatusFail : 'status service unavailable' });
      if (opts.imageStatusStall) { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"status":'); return undefined; }
      if (opts.imageStatusPending) return json(200, { status: 'IN_PROGRESS', request_id: id });
      return json(200, { status: 'COMPLETED', request_id: id });
    }
    if (u.pathname.startsWith('/img/rs/')) {
      const id = u.pathname.slice('/img/rs/'.length);
      const job = jobState.get(id);
      if (!job) return json(404, { detail: 'Request not found' });
      if (opts.imageDelayMs) await new Promise((r) => setTimeout(r, opts.imageDelayMs));
      if (job.refusal === 'http422') {
        return json(422, { detail: [{ loc: ['body', 'generated_image'], msg: 'Output image has sensitive content.', type: 'content_policy_violation' }] });
      }
      const usage = typeof opts.imageCost === 'number' ? { usage: { cost: opts.imageCost } } : {};
      if (job.refusal === 'empty') return json(200, { images: [], ...usage });
      const [width, height] = job.size;
      const shape = opts.imageShape ?? 'images';
      const url = shape === 'data-uri'
        ? `data:image/png;base64,${pngFor(job).toString('base64')}`
        : `${base}/img/dl/${id}.png`;
      const entry = { url, width, height, content_type: 'image/png', file_name: `${id}.png` };
      const out = {
        image: { image: entry },
        'output-string': { output: url },
        'output-array': { output: [url] },
        url: { url },
      }[shape] ?? { images: [entry] };
      if (job.refusal === 'nsfw') out.has_nsfw_concepts = [true];
      return json(200, { ...out, ...usage });
    }
    if (u.pathname.startsWith('/img/dl/')) {
      const job = jobState.get(u.pathname.slice('/img/dl/'.length).replace(/\.png$/, ''));
      if (!job) { res.writeHead(404); return res.end(); }
      // An expired or proxied link's page: the downloader must check the signature, not the url.
      if (opts.imageNotPng) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<!doctype html><html><body>Not Found</body></html>'); }
      if (opts.imageDownloadStall) {
        const buf = pngFor(job);
        res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(buf.length) });
        res.write(buf.subarray(0, 8));
        return undefined; // never ended
      }
      res.writeHead(200, { 'content-type': 'image/png' });
      return res.end(pngFor(job));
    }

    // create-voice: validateFal sends body '{}' (read status only); mintVoice sends {voice_url}.
    if (req.method === 'POST' && u.pathname.endsWith('/create-voice')) {
      if (opts.authFail) return json(401, { error: 'unauthorized' });
      if (body.trim() === '{}') return json(422, { detail: 'voice_url required' });
      return json(200, { request_id: 'req_v', status_url: `${base}/st/req_v`, response_url: `${base}/rs/voice` });
    }
    // CDN storage handshake (FAL_STORAGE_INITIATE_URL points here): initiate → PUT → stable url.
    if (req.method === 'POST' && u.pathname.endsWith('/storage/upload/initiate')) {
      return json(200, { upload_url: `${base}/storage/put/f1`, file_url: `${base}/dl/stored.bin` });
    }
    if (req.method === 'PUT' && u.pathname.startsWith('/storage/put/')) return json(200, {});
    // generic queue submit (any model endpoint)
    if (req.method === 'POST') {
      if (opts.validationFail) return json(400, { detail: 'invalid: prompt required' });
      // A DETERMINISTIC validation rejection that NAMES one input field — how fal reports an
      // argument a given model does not take (e.g. Kling's unverified `end_image_url`). `times`
      // counts down, so a test can prove the client retries EXACTLY once and then succeeds.
      const vn = opts.validationFailNaming;
      if (vn && (vn.times ?? 1) > 0) {
        vn.times = (vn.times ?? 1) - 1;
        return json(422, {
          detail: [{
            loc: ['body', vn.field],
            msg: vn.msg ?? `The parameter \`${vn.field}\` specified in the request is not valid: this model does not accept it.`,
            type: 'value_error',
          }],
        });
      }
      return json(200, { request_id: 'req_1', status_url: `${base}/st/req_1`, response_url: `${base}/rs/video` });
    }
    if (u.pathname.startsWith('/st/')) {
      if (opts.failStatusOnce && statusHits++ === 0) { res.writeHead(500); return res.end('transient'); }
      return json(200, { status: 'COMPLETED' });
    }
    if (u.pathname === '/rs/voice') return json(200, { voice_id: 'voice_abc' });
    if (u.pathname === '/rs/video') {
      // The model's moderation flags the GENERATED video as sensitive (content_policy_violation) —
      // deterministic here; exercises the fail-fast + clear-message path (never auto-retried).
      if (opts.contentPolicy) {
        return json(422, { detail: [{ loc: ['body', 'generated_video'], msg: 'Output video has sensitive content.', type: 'content_policy_violation', ctx: { extra_info: { reason: 'partner_validation_failed' } } }] });
      }
      // Transient fal-side fetch race on the FIRST poll (422 "timeout while fetching resource"),
      // then success — exercises runFal's retry of a transient (non-validation) 4xx.
      if (opts.fetchTimeoutOnce && videoHits++ === 0) {
        return json(422, { detail: [{ loc: ['body'], msg: 'The parameter `content[1].image_url` specified in the request is not valid: timeout while fetching resource. Request id: test', type: 'invalid_request' }] });
      }
      // `return_last_frame` models that hand back the generator's OWN closing still — the exact
      // pixels the next segment should open on, rather than an ffmpeg re-encode of them.
      // `opts.omitLastFrame` reproduces the provider quietly not sending it (→ ffmpeg fallback).
      // The URL is CONTENT-HASHED, exactly as fal's real CDN serves it: a renderer that found the
      // frame by the url's basename would pass against a friendly name and fail in production, so
      // the transport has to be the thing that lands it at <job>/last_frame.png.
      const body200 = { video: { url: `${base}/dl/out.mp4` } };
      if (opts.returnLastFrame && !opts.omitLastFrame) body200.last_frame = { url: `${base}/dl/9f2c1ab7e4.png` };
      return json(200, body200);
    }
    if (u.pathname === '/dl/9f2c1ab7e4.png') {
      res.writeHead(200, { 'content-type': 'image/png' });
      return res.end(opts.lastFrameBytes ?? Buffer.from('PROVIDER-PNG'));
    }
    if (u.pathname.startsWith('/dl/')) { res.writeHead(200, { 'content-type': 'video/mp4' }); return res.end(videoBytes); }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`, requests, imageJobs, imagePosts: () => imagePostCount, opts,
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
  };
}
