// Per-provider argument builders for the cast creator's image requests. Each argStyle produces the
// provider's OWN argument object, using the names verified on the vendors' pages (2026-12-11): a
// renamed key is a 422 at best and, at worst, a setting the provider silently ignores (wrong size,
// a JPEG instead of a PNG) on an image that is still billed.
//
// Pure and config-free: the builders take caps from src/lib/image-models.js and touch nothing else,
// so the server can build (and price) the exact request file a child will later execute.
//
// Two rules hold for every style:
//   * ONE image per request (num_images: 1 where the endpoint takes a count; Segmind's slugs make
//     one per call). A provider-side retry can then never re-buy a whole batch.
//   * `image_urls` is added only in edit mode and only when urls are given. At plan time they are
//     omitted, so the immutable request file never holds image data; image-gen fills them in at run
//     time from the request's `inputs`.

/** The reference-image argument on all four endpoints. */
export const INPUT_ARG = 'image_urls';

const MODES = ['t2i', 'edit'];

// Each builder returns the provider's arguments EXCEPT the references and the seed, which are added
// by buildImageArgs under the same rules for every style. `shape` is caps.shapes[<shape>], already in
// the provider's own names, and is deep-copied so the args never alias the registry's objects.
const BUILDERS = {
  'fal-gpt-image': (caps, prompt, shape) => ({
    prompt,
    ...shape, // image_size: {width, height}
    quality: caps.quality,
    reasoning_effort: caps.reasoning,
    num_images: 1,
    output_format: 'png',
  }),
  'segmind-gpt-image': (caps, prompt, shape) => ({
    prompt,
    ...shape, // size: '1024x1024' | '1024x1536'
    quality: caps.quality,
    complexity: caps.complexity,
    output_format: 'png',
  }),
  'fal-nano-banana': (caps, prompt, shape) => ({
    prompt,
    num_images: 1,
    ...shape, // aspect_ratio, resolution, output_format
  }),
  'segmind-nano-banana': (caps, prompt, shape) => ({
    prompt,
    ...shape, // aspect_ratio, output_resolution, output_format (png — this slug defaults to jpg), response_modalities
  }),
};

const who = (caps) => `${caps?.label ?? caps?.id ?? 'this image model'}${caps?.providerLabel ? ` on ${caps.providerLabel}` : ''}`;

/**
 * Build the provider's arguments for ONE image.
 * @param {object} caps  imageCapsFor(id)
 * @param {{mode:'t2i'|'edit', prompt:string, imageUrls?:string[], shape:'square'|'portrait', seed?:number}} req
 * @returns {Record<string, unknown>}
 */
export function buildImageArgs(caps, { mode, prompt, imageUrls, shape, seed } = {}) {
  const build = Object.hasOwn(BUILDERS, caps?.argStyle ?? '') ? BUILDERS[caps.argStyle] : null;
  if (!build) throw new Error(`Unknown image argument style "${String(caps?.argStyle)}".`);
  if (!MODES.includes(mode)) throw new Error(`Unknown image mode "${String(mode)}" — use t2i or edit.`);
  if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('An image request needs a prompt.');
  // Never a silent default size: a wrong shape is a paid image with the wrong framing.
  const shapes = caps.shapes ?? {};
  if (typeof shape !== 'string' || !Object.hasOwn(shapes, shape)) {
    throw new Error(`Unknown image shape "${String(shape)}" for ${who(caps)} — use one of: ${Object.keys(shapes).join(', ')}.`);
  }

  const args = build(caps, prompt, structuredClone(shapes[shape]));

  if (mode === 'edit' && imageUrls != null) {
    if (!Array.isArray(imageUrls) || !imageUrls.length || !imageUrls.every((u) => typeof u === 'string' && u)) {
      throw new Error('An edit needs at least one reference image url.');
    }
    if (Number.isInteger(caps.maxRefs) && imageUrls.length > caps.maxRefs) {
      throw new Error(`${who(caps)} takes at most ${caps.maxRefs} reference images (got ${imageUrls.length}).`);
    }
    args[INPUT_ARG] = [...imageUrls];
  }

  // Only where the endpoint documents one, and only a real integer: a string or a float would be a
  // validation error on a request that may still be queued and billed.
  if (caps.seed === true && Number.isInteger(seed)) args.seed = seed;

  return args;
}

/**
 * The fal endpoint id or Segmind slug for a mode. A custom model without IMAGE_CUSTOM_EDIT has no
 * edit target, and views/edits/restyles all need one — so this refuses before anything is planned.
 * @param {object} caps
 * @param {'t2i'|'edit'} mode
 */
export function targetFor(caps, mode) {
  if (!MODES.includes(mode)) throw new Error(`Unknown image mode "${String(mode)}" — use t2i or edit.`);
  const target = caps?.[mode];
  if (typeof target === 'string' && target) return target;
  if (mode === 'edit') {
    throw new Error(`${who(caps)} has no edit endpoint, which views and edits need${caps?.custom ? ' — set IMAGE_CUSTOM_EDIT' : ''}.`);
  }
  throw new Error(`${who(caps)} has no text-to-image endpoint${caps?.custom ? ' — set IMAGE_CUSTOM_T2I' : ''}.`);
}
