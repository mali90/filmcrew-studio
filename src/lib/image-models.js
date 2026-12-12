// The image-model registry for cast creation — the single source of truth for "which image model,
// on which provider, with which arguments". Three properties make it load-bearing, and all three
// are pinned by test/unit/image-models.test.js:
//
//   1. ZERO IMPORTS (no static/dynamic import, no require, no env reads), exactly like
//      render-models.js. web/server imports it statically, and a path from here to config.js would
//      snapshot env before the demo server points the transports at its mocks. The custom-model
//      env values are therefore PASSED IN (imageCapsFor's `custom`), never read here.
//   2. Ids are COMPOUND — `<model>@<provider>` — like render backends, so the id stays ONE string in
//      draft.json, the request file, the price table and the UI.
//   3. Image models are NEVER render backends. Every RENDER_MODELS entry becomes a render backend
//      (schema, estimator, pickers), so an image model added there would be offered as a video.
//
// Endpoint ids and slugs are the strings verified on the vendors' own pages (2026-12-11) and are
// written out literally, never derived from the model id: a typo then fails a literal test instead
// of failing a paid request. `shapes` holds each provider's OWN argument names for that shape, so
// image-args.js spreads them as they are and never translates a size.

/** Image providers, in the order the UI offers them. fal is the default home of every model. */
export const IMAGE_PROVIDERS = ['fal', 'segmind'];

/** How each provider is named in copy ("GPT Image 2.6 Sunburst on fal.ai"). */
export const IMAGE_PROVIDER_LABELS = { fal: 'fal.ai', segmind: 'Segmind' };

// GPT Image's per-provider entries are identical for Sunburst and Flare apart from the endpoint, so
// they are built by one helper — but the endpoints themselves are still passed in as literals.
const gptImage = ({ falT2i, falEdit, slug }) => ({
  fal: {
    t2i: falT2i,
    edit: falEdit,
    argStyle: 'fal-gpt-image',
    maxRefs: 16, // fal's edit schema: image_urls ≤ 16
    shapes: {
      square: { image_size: { width: 1024, height: 1024 } },
      portrait: { image_size: { width: 1024, height: 1536 } },
    },
    quality: 'high',
    reasoning: 'medium', // sent as reasoning_effort
    seed: false, // no seed on this endpoint — never send what the vendor does not document
    billedCost: false, // fal's GPT Image response carries no cost: the estimate is all we have
  },
  // Segmind addresses the model by SLUG, and one slug serves both text-to-image and edit (an edit is
  // the same call with image_urls). Segmind documents no reference cap for this slug; 16 is the same
  // model's cap on fal, and we only ever send one or two references.
  segmind: {
    t2i: slug,
    edit: slug,
    argStyle: 'segmind-gpt-image',
    maxRefs: 16,
    shapes: {
      square: { size: '1024x1024' },
      portrait: { size: '1024x1536' },
    },
    quality: 'high',
    complexity: 'medium',
    seed: false,
    billedCost: true, // Segmind reports what the call cost (metrics.cost)
  },
});

// Model-level fields (label, family, recommended) describe the MODEL wherever it runs;
// `providers.<id>` carries everything that differs per endpoint. imageCapsFor() flattens the two.
export const IMAGE_MODELS = {
  'gpt-image-2.6-sunburst': {
    label: 'GPT Image 2.6 Sunburst',
    family: 'gpt-image',
    // The "Recommended" pill is DATA so the side-by-side comparison can move it without a UI change.
    recommended: true,
    providers: gptImage({
      falT2i: 'openai/gpt-image-2.6/sunburst/text-to-image',
      falEdit: 'openai/gpt-image-2.6/sunburst/edit',
      slug: 'gpt-image-2.6-sunburst',
    }),
  },
  'gpt-image-2.6-flare': {
    label: 'GPT Image 2.6 Flare',
    family: 'gpt-image',
    providers: gptImage({
      falT2i: 'openai/gpt-image-2.6/flare/text-to-image',
      falEdit: 'openai/gpt-image-2.6/flare/edit',
      slug: 'gpt-image-2.6-flare',
    }),
  },
  'nano-banana-3': {
    label: 'Nano Banana 3',
    family: 'nano-banana',
    providers: {
      fal: {
        t2i: 'google/nano-banana-3',
        edit: 'google/nano-banana-3/edit',
        argStyle: 'fal-nano-banana',
        // fal documents no cap on image_urls here; 14 is the same model's documented cap on Segmind.
        maxRefs: 14,
        shapes: {
          square: { aspect_ratio: '1:1', resolution: '1K', output_format: 'png' },
          portrait: { aspect_ratio: '2:3', resolution: '1K', output_format: 'png' },
        },
        seed: true, // the one image endpoint here that takes a seed
        billedCost: true, // the response carries usage.cost
      },
      segmind: {
        t2i: 'nano-banana-3',
        edit: 'nano-banana-3',
        argStyle: 'segmind-nano-banana',
        maxRefs: 14, // Segmind's schema: image_urls ≤ 14
        // output_format is ALWAYS sent: this slug defaults to JPEG, and every other image in a draft
        // (and every reference the renders read) is a PNG.
        shapes: {
          square: { aspect_ratio: '1:1', output_resolution: '1K', output_format: 'png', response_modalities: 'IMAGE' },
          portrait: { aspect_ratio: '2:3', output_resolution: '1K', output_format: 'png', response_modalities: 'IMAGE' },
        },
        seed: false,
        billedCost: true,
      },
    },
  },
};

/** Every runnable `<model>@<provider>` id (the custom escape is not one: it has no endpoint of its own). */
export const IMAGE_MODEL_IDS = Object.entries(IMAGE_MODELS).flatMap(([model, entry]) =>
  IMAGE_PROVIDERS.filter((p) => Object.hasOwn(entry.providers, p)).map((p) => `${model}@${p}`));

export const DEFAULT_IMAGE_MODEL = 'gpt-image-2.6-sunburst@fal';

// The escape hatch for a model family that outlives the vendors' endpoint ids: IMAGE_MODEL=custom@fal
// (or @segmind) plus IMAGE_CUSTOM_FAMILY/T2I/EDIT. The family supplies the argument style; the env
// supplies the endpoint. It is always priced as unknown (src/lib/image-pricing.js).
const CUSTOM_IDS = IMAGE_PROVIDERS.map((p) => `custom@${p}`);
const ACCEPTED = () => [...IMAGE_MODEL_IDS, ...CUSTOM_IDS].join(', ');

/**
 * Validate an image model id. Own-property lookups ONLY: '__proto__@fal' or 'constructor@fal' would
 * otherwise match inherited properties, validate, and queue paid work no endpoint can serve.
 * @param {unknown} value  e.g. 'gpt-image-2.6-sunburst@fal' or 'custom@segmind'
 * @returns {{id:string, model:string, provider:string}}
 */
export function normalizeImageModel(value) {
  if (typeof value === 'string') {
    const id = value.trim();
    const parts = id.split('@');
    if (parts.length === 2) {
      const [model, provider] = parts;
      if (IMAGE_PROVIDERS.includes(provider)) {
        if (model === 'custom') return { id, model, provider };
        if (Object.hasOwn(IMAGE_MODELS, model) && Object.hasOwn(IMAGE_MODELS[model].providers, provider)) {
          return { id, model, provider };
        }
      }
    }
  }
  throw new Error(`Unknown image model "${String(value)}" — use one of: ${ACCEPTED()}.`);
}

/** The provider entry a custom model borrows its argument style from: the first model of that family. */
function familyEntry(family, provider) {
  for (const entry of Object.values(IMAGE_MODELS)) {
    if (entry.family === family && Object.hasOwn(entry.providers, provider)) return entry.providers[provider];
  }
  return null;
}

const FAMILIES = () => [...new Set(Object.values(IMAGE_MODELS).map((m) => m.family))];

/** A custom endpoint value from the env: trimmed, and one token (it is interpolated into a URL path). */
function endpointValue(value, envName, { required }) {
  const v = typeof value === 'string' ? value.trim() : '';
  if (!v) {
    if (required) throw new Error(`A custom image model needs ${envName} — the provider's endpoint id or model slug.`);
    return null;
  }
  if (/\s/.test(v)) throw new Error(`${envName} must be a single endpoint id or slug (got "${v}").`);
  return v;
}

/**
 * The flat caps for an image model id: model fields ⊕ that provider's entry ⊕ identity fields.
 * Always a fresh deep copy — callers hand caps to pure builders, and a stray mutation must never
 * reach the registry.
 *
 * custom@* takes argStyle/shapes/limits from IMAGE_CUSTOM_FAMILY's entry for that provider and its
 * endpoints from IMAGE_CUSTOM_T2I/EDIT (edit optional: without it, views and edits are refused).
 * `billedCost` is false there: nobody has verified what that endpoint reports, so nothing may
 * promise a billed figure — a cost the provider does return is still adopted by image-gen.
 * @param {string} id
 * @param {{custom?:{family?:string, t2i?:string, edit?:string}|null}} [opts]
 */
export function imageCapsFor(id, { custom } = {}) {
  const { id: modelId, model, provider } = normalizeImageModel(id);
  const providerLabel = IMAGE_PROVIDER_LABELS[provider];

  if (model === 'custom') {
    const family = typeof custom?.family === 'string' ? custom.family.trim() : '';
    const base = family ? familyEntry(family, provider) : null;
    if (!base) {
      throw new Error(family
        ? `IMAGE_CUSTOM_FAMILY "${family}" is not a known image family — use one of: ${FAMILIES().join(', ')}.`
        : `A custom image model needs IMAGE_CUSTOM_FAMILY — one of: ${FAMILIES().join(', ')}.`);
    }
    const t2i = endpointValue(custom?.t2i, 'IMAGE_CUSTOM_T2I', { required: true });
    const edit = endpointValue(custom?.edit, 'IMAGE_CUSTOM_EDIT', { required: false });
    const caps = structuredClone(base);
    return {
      ...caps,
      id: modelId,
      model,
      provider,
      providerLabel,
      family,
      label: `Custom model (${t2i})`,
      t2i,
      edit,
      billedCost: false,
      custom: true,
    };
  }

  const entry = IMAGE_MODELS[model];
  return {
    ...structuredClone(entry.providers[provider]),
    id: modelId,
    model,
    provider,
    providerLabel,
    family: entry.family,
    label: entry.label,
    custom: false,
  };
}

/**
 * The model used when IMAGE_MODEL is blank: Sunburst on fal, unless ONLY a Segmind key exists. With
 * no key at all it is still the fal id, so the "add a key" message names the provider we recommend.
 * @param {{hasFal?:boolean, hasSegmind?:boolean}} [keys]
 */
export function defaultImageModel({ hasFal = false, hasSegmind = false } = {}) {
  return !hasFal && hasSegmind ? 'gpt-image-2.6-sunburst@segmind' : DEFAULT_IMAGE_MODEL;
}

// Heads and faces are square; anything that must show feet is portrait, or the model crops the shoes
// (which is the detail a render most often gets wrong when it was never shown).
const VIEW_SHAPES = {
  hero: 'square',
  front: 'square',
  'three-quarter': 'square',
  profile: 'square',
  expression: 'square',
  custom: 'square',
  'full-body': 'portrait',
  back: 'portrait',
};

/**
 * The output shape for a view. Unknown views throw rather than default: a wrong shape is a paid
 * image of the wrong framing.
 * @param {string} view
 * @returns {'square'|'portrait'}
 */
export function shapeFor(view) {
  if (typeof view === 'string' && Object.hasOwn(VIEW_SHAPES, view)) return VIEW_SHAPES[view];
  throw new Error(`Unknown view "${String(view)}" — use one of: ${Object.keys(VIEW_SHAPES).join(', ')}.`);
}
