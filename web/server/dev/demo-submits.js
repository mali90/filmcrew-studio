// What the zero-spend demo counts as a SUBMIT — the requests a real provider would bill for — over
// the mocks' request logs ({method, path, body}), and what those carried. Pure, and it imports only the
// zero-import image registry, so dev/demo.js can load it statically without anything snapshotting env
// before the demo points the transports at its mocks.
//
// Two predicates, because two kinds of paid request share one wire shape: a cast image on Segmind is a
// POST /v2/<slug>, exactly like a render there. Counted together, a look generated in the demo would
// read as a render and break every "no render was sent" e2e assertion. So the image predicate is built
// from IMAGE_MODELS (never a hand-kept list that drifts behind the next model), and the render
// predicate is today's rule MINUS anything the image predicate claims.
import { IMAGE_MODELS } from '../../../src/lib/image-models.js';

/** Every path an image submit arrives on: '/<fal endpoint>' and '/v2/<Segmind slug>', t2i and edit. */
const IMAGE_SUBMIT_PATHS = new Set(Object.values(IMAGE_MODELS).flatMap(({ providers }) => [
  ...[providers.fal?.t2i, providers.fal?.edit].filter(Boolean).map((endpoint) => `/${endpoint}`),
  ...[providers.segmind?.t2i, providers.segmind?.edit].filter(Boolean).map((slug) => `/v2/${slug}`),
]));

/** A POST of a cast image to either mock. Status polls and downloads are GETs, and are not submits. */
export const isImageSubmit = (r) => r?.method === 'POST' && IMAGE_SUBMIT_PATHS.has(r.path);

/** A POST of a render (a probe bills like a short render). Voice minting and the storage handshake
 *  are not renders, and neither is a cast image. */
export const isRenderSubmit = (r) => r?.method === 'POST' && !isImageSubmit(r)
  && (/(submit|probe)$/.test(r.path) || r.path.startsWith('/v2/'));

/**
 * The pictures an image submit carried, as the mock received them: the base64 payload of every `data:`
 * image in its `image_urls` (the one reference argument on all four endpoints, INPUT_ARG in
 * src/lib/image-args.js), in order. The demo uploads as data URIs, so this is what the new image was
 * drawn from, where an id or a url would only be the server's account of it. [] for text-to-image and
 * for anything that is not an image submit.
 */
export function imageSubmitInputs(r) {
  if (!isImageSubmit(r)) return [];
  let urls;
  try { urls = JSON.parse(r.body)?.image_urls; } catch { return []; }
  return (Array.isArray(urls) ? urls : []).flatMap((url) => /^data:image\/[^;,]+;base64,(.+)$/s.exec(String(url))?.[1] ?? []);
}

/**
 * The prompts the fake LLM was sent: how many there were, and how many asked for a cast profile. A blank
 * one is not a call: the setup check runs the command with `--version` and nothing on stdin, every time
 * a page opens, to see whether it is installed.
 */
export function llmCallCounts(prompts) {
  const calls = prompts.filter((p) => p.trim());
  return { total: calls.length, profile: calls.filter((p) => p.includes('# CAST PROFILE DRAFT')).length };
}

const MOCKS = ['fal', 'segmind'];
/**
 * The image knobs each mock READS (test/helpers/fal-server.js, segmind-server.js — `opts.image…`).
 * Only these are accepted: a misspelt knob ("imageRefusl") or one the other mock reads (Segmind has
 * no "imageSubmit5xx") would be assigned and never read, and a failure-mode spec would pass against a
 * mock that was never armed. Kept by hand on purpose (this file must not import the mocks), and held
 * to the mocks' own sources by web/server/test/unit/demo-harness.test.js.
 */
export const IMAGE_KNOBS = Object.freeze({
  fal: Object.freeze([
    'imageCost', 'imageDelayMs', 'imageDownloadStall', 'imageForeignReceipt', 'imageNotPng', 'imageRateLimitTimes',
    'imageRefusal', 'imageRefusalJobs', 'imageRefusalTimes', 'imageShape', 'imageSize', 'imageStatusFail',
    'imageStatusFailOnce', 'imageStatusPending', 'imageStatusStall', 'imageSubmit5xx', 'imageSubmitBodyStall',
    'imageSubmitHang', 'imageSubmitReject',
  ]),
  segmind: Object.freeze(['imageNoCost', 'imageNotPng', 'imageShape']),
});
// The two knobs that widen what a MOCK treats as an image job. The counters above are registry-only,
// so arming either would have the mock answer a request as an image while /__demo/submits still
// counted it as a render — the two ends of the zero-spend claim disagreeing. The demo configures no
// custom image model, so nothing needs them here.
const WIDENING = new Set(['imagePaths', 'imageSlugs']);

const badRequest = (message) => Object.assign(new Error(message), {
  statusCode: 400,
  hint: 'nothing was changed — send {fal?:{image…}, segmind?:{image…}}',
});

/**
 * The checked body of POST /__demo/image-opts: `{fal?:{…}, segmind?:{…}}`, each holding only the image
 * knobs THAT mock reads (IMAGE_KNOBS). Anything else is refused as a whole, before any opts are
 * touched — a misspelt knob that was silently assigned would leave a failure-mode spec passing against
 * a mock that was never armed.
 * @param {unknown} body
 * @returns {{fal:object, segmind:object}}  what to assign onto each mock's opts (possibly empty)
 * @throws {Error & {statusCode:400}}
 */
export function imageOptsPatch(body) {
  const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const input = body ?? {};
  if (!isPlain(input)) throw badRequest('the image opts must be an object');
  const patch = { fal: {}, segmind: {} };
  for (const [mock, knobs] of Object.entries(input)) {
    if (!MOCKS.includes(mock)) throw badRequest(`unknown mock "${mock}" — use fal or segmind`);
    if (!isPlain(knobs)) throw badRequest(`${mock} must be an object of image knobs`);
    for (const [key, value] of Object.entries(knobs)) {
      // Prefix first: it is also what keeps '__proto__' and 'constructor' off the mock's opts.
      if (!key.startsWith('image')) throw badRequest(`"${key}" is not an image knob — arm it with /__demo/${mock}-opts`);
      if (WIDENING.has(key)) throw badRequest(`"${key}" would make the ${mock} mock treat a path as an image that the demo's counters do not`);
      if (!IMAGE_KNOBS[mock].includes(key)) {
        throw badRequest(`the ${mock} mock reads no image knob "${key}" — it would never be armed (${mock} reads: ${IMAGE_KNOBS[mock].join(', ')})`);
      }
      patch[mock][key] = value;
    }
  }
  return patch;
}
