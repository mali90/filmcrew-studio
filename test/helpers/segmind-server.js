// Mock of the Segmind async v2 queue API on 127.0.0.1:0 — the Segmind sibling of fal-server.js, with
// the SAME ergonomics: a mutable `opts` object a test flips between assertions, a `requests[]` log of
// every hit, and a download route. Tests point config.segmind.baseUrl here via SEGMIND_BASE_URL.
//
// The real shape this mirrors (verified 2026-08-08, plan "Research facts"):
//   POST {base}/v2/<slug>              → { request_id, status_url, response_url }   (x-api-key auth)
//   GET  {base}/v2/requests/{id}/status→ { status: QUEUED|PROCESSING|COMPLETED|FAILED,
//                                          metrics: { cost, remaining_credits } }   (terminal only)
//   GET  {base}/v2/requests/{id}       → { video: { url } }  — a PUBLIC CDN url, no auth to download
//   422 = deterministic FAILED (carries `detail`)   406 = insufficient credits   404 = record expired
//
// TWO properties of this mock are load-bearing and deliberate:
//   1. `queued[]` records only jobs that were ACTUALLY accepted — an empty/`{}` POST answers 422
//      WITHOUT queuing anything, which is what makes the validateSegmind money-safety assertion
//      ("zero billable jobs") real rather than a tautology.
//   2. `/dl/*` requires NO auth and records the `x-api-key` header it received (normally undefined),
//      so a test can prove the result download never carries the key — Segmind's CDN rejects it.
//
// IMAGE MODE (cast creation). A POST to /v2/<slug> where <slug> is a Segmind slug of an IMAGE_MODELS
// entry (src/lib/image-models.js — zero imports, so web/server/dev/demo.js can still load this mock),
// or is listed in `opts.imageSlugs`, is an IMAGE job. It is queued, polled and failed exactly like a
// video job — every knob above (submitFailTimes, submitHang, rateLimitTimes, statusFailOnce, failed,
// contentPolicy, cost, …) applies unchanged — and only its RESULT differs: `{ output: '<url>' }` (a
// STRING), the url serving a real PNG (solidPng, one colour per job) under /dl/img/ with no auth.
// Video jobs keep `{ video:{url} }` byte for byte. Image knobs (optional, read at request time):
//   imageSlugs   ['my-slug', …] — extra slugs to treat as image jobs (custom models)
//   imageShape   where the url sits in the result, because Segmind's v2 image shape is unverified
//                (tech-design A.7): 'output' (default, a string) | 'output-array' ({output:[url]}) |
//                'images' ({images:[url]}) | 'data-uri' ({output:'data:image/png;base64,…'}) |
//                'base64' ({output:'<bare base64 PNG>'}, no data: prefix) |
//                'not-a-url' ({output:'ftp://…'} — a string no reader understands yet) |
//                'unrecognised' ({artifacts:[url]} — no key any reader knows)
//   imageNotPng  the /dl/img/ download serves an HTML page instead of a PNG
//   imageNoCost  the terminal status of an image job carries metrics WITHOUT `cost` (also unverified)
import http from 'node:http';
import { IMAGE_MODELS } from '../../src/lib/image-models.js';
import { solidPng } from './png.js';

const readBody = (req) => new Promise((r) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => r(b)); });

/** Every Segmind image slug in the registry (text-to-image and edit share one slug per model). */
const REGISTRY_IMAGE_SLUGS = new Set(Object.values(IMAGE_MODELS).flatMap((m) => {
  const s = m.providers?.segmind;
  return s ? [s.t2i, s.edit].filter(Boolean) : [];
}));

/** The pixel size an image job asked for — GPT Image's `size: 'WxH'`, or Nano Banana's aspect_ratio. */
function imageSizeFromArgs(args) {
  const m = /^(\d+)x(\d+)$/.exec(String(args?.size ?? ''));
  if (m) return [Number(m[1]), Number(m[2])];
  if (args?.aspect_ratio === '2:3') return [1024, 1536];
  if (args?.aspect_ratio === '3:2') return [1536, 1024];
  return [1024, 1024];
}

/** A distinct colour per image job, so two generated images never share bytes or a sha256. */
const imageColour = (n) => [(n * 89 + 20) % 256, (n * 151 + 60) % 256, (n * 211 + 110) % 256];

/**
 * @param {{videoBytes?:Buffer, opts?:object}} p
 *   opts (all optional, all mutable at runtime):
 *     authFail          — every authenticated route answers 401
 *     validationFail    — POST /v2/:slug answers 422 (deterministic bad args; never retried)
 *     insufficientCredits — POST answers 406 (never retried; actionable message)
 *     rateLimitTimes    — the next N POSTs answer 429 (a REJECTION — nothing queued; resubmit is safe)
 *     submitFailTimes   — the next N POSTs answer 500 (AMBIGUOUS: the job may have been queued and
 *                         billed before the server fell over — the client must stop, never re-POST)
 *     submitHang        — POSTs are accepted and queued but NEVER answered (the client aborts; it
 *                         cannot know the job exists, so it must not re-POST)
 *     submitBodyStall   — POSTs are accepted and queued, answer 200 with HALF a body, and never finish
 *     statusStall       — status polls answer 200 with half a body and never finish (a stalled API)
 *     resultExpired     — the status says COMPLETED (metrics included) but the result GET answers 404
 *     resultFailed      — the status says COMPLETED but the result GET answers 422 {detail} (FAILED)
 *     resultDelayMs     — the result GET waits this long before answering (a cancel can land during it)
 *     submitFailDetail  — with submitFailTimes, the failure is a 503 whose JSON `detail` is this text
 *     failedCost        — a FAILED status (failed / contentPolicy) carries metrics {cost: failedCost}
 *     unknownSlug       — POST /v2/:slug answers 404 (bad slug or wrong base url)
 *     acceptsEmptyBody  — an empty `{}` POST is ACCEPTED and queued instead of 422'd
 *     statusFailOnce    — the FIRST status poll answers 500 (transient; only GETs may retry)
 *     processingHits    — the first N status polls answer PROCESSING before COMPLETED
 *     failed            — the status poll answers HTTP 422 { status:'FAILED', detail }
 *     contentPolicy     — the status poll answers a FAILED blob carrying content_policy_violation (a
 *                         string is the sentence it gives as the reason)
 *     expired           — status/result answer 404 (the ~1h record expiry)
 *     cost / remainingCredits — the terminal body's metrics
 *     upscaledBytes     — the bytes the Topaz download serves (default: videoBytes), so a test can
 *                         hand back an audio-less clip and prove the source audio is re-muxed on
 *     omitLastFrame     — a job that ASKED for return_last_frame gets no `last_frame` back at all
 *     lastFrameBytes    — the bytes the closing-still download serves (default: 'PROVIDER-PNG')
 *     lastFrameFail     — the `last_frame` url is advertised but answers 404 (expired CDN record):
 *                         the paid clip must still land, with the frame grabbed locally instead
 * @returns {Promise<{baseUrl:string, requests:object[], queued:object[], opts:object, close:()=>Promise<void>}>}
 */
/** Where the mock serves the generator's closing still — content-hashed, like the real CDN. */
const LAST_FRAME_PATH = '/dl/2f9c1ab7e40d.png';

export async function startSegmindServer({ videoBytes = Buffer.from('FAKE-MP4'), opts = {} } = {}) {
  let statusHits = 0;
  let nextId = 1;
  let imageCount = 0;
  const requests = [];
  const queued = [];
  const imageJobs = new Map(); // id → { size, rgb } — internal, never exposed
  const isImageSlug = (slug) => REGISTRY_IMAGE_SLUGS.has(slug) || (opts.imageSlugs ?? []).includes(slug);
  /** Queue a job; an image job also gets its own pixel size and colour. */
  const enqueue = (id, slug, args) => {
    queued.push({ id, slug, args });
    if (isImageSlug(slug)) imageJobs.set(id, { size: imageSizeFromArgs(args), rgb: imageColour(++imageCount) });
  };
  const pngCache = new Map();
  const pngFor = ({ size: [w, h], rgb }) => {
    const key = `${w}x${h}:${rgb.join(',')}`;
    if (!pngCache.has(key)) pngCache.set(key, solidPng(w, h, rgb));
    return pngCache.get(key);
  };

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const body = ['POST', 'PUT'].includes(req.method) ? await readBody(req) : '';
    const apiKey = req.headers['x-api-key'];
    requests.push({ method: req.method, path: u.pathname, body, apiKey, auth: req.headers.authorization });
    const base = `http://127.0.0.1:${server.address().port}`;
    const json = (c, o) => { res.writeHead(c, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };

    // An image job's file on the same public CDN: no auth, and checked before the video files below.
    if (u.pathname.startsWith('/dl/img/')) {
      const img = imageJobs.get(u.pathname.slice('/dl/img/'.length).replace(/\.png$/, ''));
      if (!img) { res.writeHead(404); return res.end('gone'); }
      // An expired or proxied link's page: the downloader must check the signature, not the url.
      if (opts.imageNotPng) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<!doctype html><html><body>Not Found</body></html>'); }
      res.writeHead(200, { 'content-type': 'image/png' });
      return res.end(pngFor(img));
    }

    // The public CDN: no auth, ever. Checked FIRST so an authFail run can still download.
    // `opts.upscaledBytes` answers the Topaz download with a DIFFERENT file — that is how a test
    // reproduces Topaz handing back a clip whose audio track it dropped.
    if (u.pathname.startsWith('/dl/')) {
      // Content-HASHED, exactly as Segmind's real CDN serves a result file. A renderer that found
      // the closing still by the url's basename would pass here under a friendly name and then
      // never find it in production, so the name is deliberately opaque: the transport has to be
      // the thing that lands it at <job>/last_frame.png.
      if (u.pathname === LAST_FRAME_PATH) {
        // `lastFrameFail` is the provider that ADVERTISED its closing still and then cannot serve it
        // (an expired CDN record is the common one). The clip is already generated and billed, so
        // this must degrade to an ffmpeg grab — never fail the render.
        if (opts.lastFrameFail) { res.writeHead(404); return res.end('gone'); }
        res.writeHead(200, { 'content-type': 'image/png' });
        return res.end(opts.lastFrameBytes ?? Buffer.from('PROVIDER-PNG'));
      }
      const bytes = (u.pathname.endsWith('upscaled.mp4') && opts.upscaledBytes) || videoBytes;
      res.writeHead(200, { 'content-type': 'video/mp4' });
      return res.end(bytes);
    }

    if (opts.authFail || !apiKey) return json(401, { detail: 'unauthorized' });

    // ── submit ────────────────────────────────────────────────────────────
    if (req.method === 'POST' && u.pathname.startsWith('/v2/')) {
      const slug = u.pathname.slice('/v2/'.length);
      // A wrong slug, or a SEGMIND_BASE_URL pointing at the wrong host: everything 404s.
      if (opts.unknownSlug) return json(404, { detail: 'Not Found' });
      // A deliberately empty probe (validateSegmind) is rejected on shape alone — and QUEUES NOTHING.
      // `acceptsEmptyBody` models the model that does NOT reject it (all-optional params, or a change
      // in validation order): `{}` is a valid request, so the probe queues a real, billable job. That
      // is the case validateSegmind must surface rather than report as a clean bill of health.
      if ((!body.trim() || body.trim() === '{}') && !opts.acceptsEmptyBody) {
        return json(422, { detail: [{ loc: ['body', 'prompt'], msg: 'field required', type: 'missing' }] });
      }
      if (opts.rateLimitTimes > 0) { opts.rateLimitTimes -= 1; return json(429, { detail: 'rate limited' }); }
      if (opts.submitFailTimes > 0) {
        opts.submitFailTimes -= 1;
        if (opts.submitFailDetail) return json(503, { detail: opts.submitFailDetail });
        res.writeHead(500); return res.end('transient');
      }
      // The POST is received and RECORDED (and Segmind-side, queued and billed) but never answered,
      // so the client's own timeout aborts a request the vendor already accepted — the ambiguous
      // failure that must never be re-POSTed.
      if (opts.submitHang) {
        let args; try { args = JSON.parse(body); } catch { args = null; }
        enqueue(`sg_${nextId++}`, slug, args);
        return; // no response, ever
      }
      if (opts.submitBodyStall) {
        const id = `sg_${nextId++}`;
        let args; try { args = JSON.parse(body); } catch { args = null; }
        enqueue(id, slug, args);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write(`{"request_id":"${id}",`);
        return; // the rest never comes
      }
      if (opts.insufficientCredits) return json(406, { detail: 'Insufficient credits to run this model.' });
      if (opts.validationFail) return json(422, { detail: [{ loc: ['body', 'duration'], msg: 'duration must be between 4 and 30', type: 'value_error' }] });
      const id = `sg_${nextId++}`;
      let args;
      try { args = JSON.parse(body); } catch { args = null; }
      enqueue(id, slug, args);
      return json(200, { request_id: id, status_url: `${base}/v2/requests/${id}/status`, response_url: `${base}/v2/requests/${id}` });
    }

    // ── poll ──────────────────────────────────────────────────────────────
    if (req.method === 'GET' && /^\/v2\/requests\/[^/]+\/status$/.test(u.pathname)) {
      if (opts.expired) return json(404, { detail: 'Request not found' });
      if (opts.statusFailOnce && statusHits++ === 0) { res.writeHead(500); return res.end('transient'); }
      if (opts.statusStall) { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"status":'); return undefined; }
      if (opts.processingHits > 0) { opts.processingHits -= 1; return json(200, { status: 'PROCESSING' }); }
      // Image jobs name the generated IMAGE in their failure blobs; video jobs keep theirs verbatim.
      const image = imageJobs.has(u.pathname.split('/')[3]);
      const failedMetrics = opts.failedCost != null ? { metrics: { cost: opts.failedCost } } : {};
      if (opts.contentPolicy) {
        return json(200, {
          ...failedMetrics,
          status: 'FAILED',
          detail: [image
            ? { loc: ['body', 'generated_image'], msg: typeof opts.contentPolicy === 'string' ? opts.contentPolicy : 'Output image has sensitive content.', type: 'content_policy_violation' }
            : { loc: ['body', 'generated_video'], msg: 'Output video has sensitive content.', type: 'content_policy_violation' }],
        });
      }
      if (opts.failed) {
        return json(422, { ...failedMetrics, status: 'FAILED', detail: image ? 'the model rejected the job: the reference image could not be read' : 'the model rejected the job: reference audio shorter than 2s' });
      }
      const metrics = { cost: opts.cost ?? 0.42, remaining_credits: opts.remainingCredits ?? 1234 };
      if (image && opts.imageNoCost) delete metrics.cost;
      return json(200, { status: 'COMPLETED', metrics });
    }

    // ── result ────────────────────────────────────────────────────────────
    // Topaz (`topaz-video-upscale`) rides the SAME queue shape as a render — the only difference is
    // the file it hands back, which is named apart from the render's so an upscale landing in the
    // job's own directory can never overwrite the take it was made from.
    if (req.method === 'GET' && /^\/v2\/requests\/[^/]+$/.test(u.pathname)) {
      if (opts.expired || opts.resultExpired) return json(404, { detail: 'Request not found' });
      if (opts.resultDelayMs) await new Promise((r) => setTimeout(r, opts.resultDelayMs));
      if (opts.resultFailed) return json(422, { detail: opts.resultFailed === true ? 'the model could not produce an image for this input' : opts.resultFailed });
      const job = queued.find((q) => q.id === u.pathname.split('/').pop());
      const img = imageJobs.get(job?.id);
      if (img) {
        // One image per call. Where the url sits is unverified until the live pass (A.7), so every
        // shape the downloader claims to read can be served.
        const url = {
          'data-uri': () => `data:image/png;base64,${pngFor(img).toString('base64')}`,
          base64: () => pngFor(img).toString('base64'),
          'not-a-url': () => 'ftp://cdn.invalid/out.bin',
        }[opts.imageShape]?.() ?? `${base}/dl/img/${job.id}.png`;
        const out = { 'output-array': { output: [url] }, images: { images: [url] }, unrecognised: { artifacts: [url] } }[opts.imageShape] ?? { output: url };
        return json(200, out);
      }
      const name = /topaz/i.test(job?.slug ?? '') ? 'upscaled.mp4' : 'out.mp4';
      const out = { video: { url: `${base}/dl/${name}` }, seed: 70000 };
      // A job that ASKED for `return_last_frame` gets the generator's own closing still back — the
      // exact pixels the next segment should open on. `opts.omitLastFrame` reproduces a provider
      // that accepted the flag and sent nothing, which must fall back to an ffmpeg frame grab.
      if (job?.args?.return_last_frame && !opts.omitLastFrame) out.last_frame = { url: `${base}${LAST_FRAME_PATH}` };
      return json(200, out);
    }

    res.writeHead(404); res.end();
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    requests,
    queued,
    opts,
    // closeAllConnections first: a `submitHang` socket is still open by design, and close() alone
    // only stops NEW connections — it would wait on that one forever.
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
  };
}
