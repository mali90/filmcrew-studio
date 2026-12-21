// The image-model registry (src/lib/image-models.js) — the cast creator's single source of truth for
// "which image model, on which provider, with which arguments". Three properties are load-bearing:
//
//   1. ZERO IMPORTS (not even node:*). web/server will import it statically (A2), so it must never
//      drag config.js — and a developer's real .env — into the server's graph. Same canary as
//      render-models.js and web/server/test/integration/runs-caps.test.js.
//   2. Ids are COMPOUND (`<model>@<provider>`), like render backends, so the id stays ONE string in
//      draft.json, the request file, the price table and the UI.
//   3. Image models are NEVER render backends. Every RENDER_MODELS entry becomes a render backend
//      (schema, estimator, pickers), so an image model leaking in there would be offered as a video.
//
// Endpoint ids and slugs are the strings verified on the vendors' own pages (tech-design A.8) — they
// are written out literally below, never derived, so a typo in the registry cannot pass.
//
// TDD (red first, leg A1-1): src/lib/image-models.js does not exist yet.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { neutralizeDotenv } from '../helpers/env.js';
import { armed, pending } from '../helpers/tdd.js';

neutralizeDotenv();

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SRC = path.join(ROOT, 'src/lib/image-models.js');

const mod = await armed(() => import('../../src/lib/image-models.js'), [
  'IMAGE_PROVIDERS', 'IMAGE_MODELS', 'IMAGE_MODEL_IDS', 'DEFAULT_IMAGE_MODEL',
  'normalizeImageModel', 'imageCapsFor', 'defaultImageModel', 'shapeFor',
]);
const P = pending(mod, 'A1-1: src/lib/image-models.js');
const {
  IMAGE_PROVIDERS, IMAGE_MODELS, IMAGE_MODEL_IDS, DEFAULT_IMAGE_MODEL,
  normalizeImageModel, imageCapsFor, defaultImageModel, shapeFor,
} = mod ?? {};

const SIX = [
  'gpt-image-2.6-sunburst@fal', 'gpt-image-2.6-sunburst@segmind',
  'gpt-image-2.6-flare@fal', 'gpt-image-2.6-flare@segmind',
  'nano-banana-3@fal', 'nano-banana-3@segmind',
];

// ── 1. The zero-import canary ───────────────────────────────────────────────
test('image-models.js has ZERO imports (not even node:*) and reads no env', P, () => {
  // Comments talk ABOUT imports, so strip them first — the same normalisation as the runs-caps canary.
  const src = fs.readFileSync(SRC, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.ok(!/\bfrom\s+['"]|\bimport\s*[({]|\brequire\s*\(/.test(src), 'no import/require of any kind');
  assert.ok(!/^\s*import\s/m.test(src), 'no static import statement');
  assert.ok(!/process\s*\.\s*env/.test(src), 'config-free: the registry never reads env');
});

// ── 2. Ids ──────────────────────────────────────────────────────────────────
test('providers, models and the six compound ids', P, () => {
  assert.deepEqual([...IMAGE_PROVIDERS], ['fal', 'segmind']);
  assert.deepEqual(Object.keys(IMAGE_MODELS).sort(), ['gpt-image-2.6-flare', 'gpt-image-2.6-sunburst', 'nano-banana-3']);
  assert.deepEqual([...IMAGE_MODEL_IDS].sort(), [...SIX].sort());
  assert.equal(IMAGE_MODEL_IDS.length, 6, 'no duplicates');
  assert.equal(DEFAULT_IMAGE_MODEL, 'gpt-image-2.6-sunburst@fal');
  assert.ok(IMAGE_MODEL_IDS.includes(DEFAULT_IMAGE_MODEL), 'the default is a real id');
});

test('labels, families and the data-driven "Recommended" flag', P, () => {
  // The UI copy names these exactly ("GPT Image 2.6 Sunburst on fal.ai", ux-spec 5.2).
  assert.equal(IMAGE_MODELS['gpt-image-2.6-sunburst'].label, 'GPT Image 2.6 Sunburst');
  assert.equal(IMAGE_MODELS['gpt-image-2.6-flare'].label, 'GPT Image 2.6 Flare');
  assert.equal(IMAGE_MODELS['nano-banana-3'].label, 'Nano Banana 3');
  assert.equal(IMAGE_MODELS['gpt-image-2.6-sunburst'].family, 'gpt-image');
  assert.equal(IMAGE_MODELS['gpt-image-2.6-flare'].family, 'gpt-image');
  assert.equal(IMAGE_MODELS['nano-banana-3'].family, 'nano-banana');
  // The pill moves by data (the A5 side-by-side may move it), so exactly one entry carries it.
  const recommended = Object.entries(IMAGE_MODELS).filter(([, m]) => m.recommended).map(([id]) => id);
  assert.deepEqual(recommended, ['gpt-image-2.6-sunburst']);
  for (const [id, m] of Object.entries(IMAGE_MODELS)) {
    assert.deepEqual(Object.keys(m.providers).sort(), ['fal', 'segmind'], `${id} runs on both providers`);
  }
});

// ── 3. Verified endpoints and slugs, written out literally (A.8) ────────────
test('every fal endpoint and Segmind slug equals the vendor-verified string', P, () => {
  const expect = {
    'gpt-image-2.6-sunburst@fal': ['openai/gpt-image-2.6/sunburst/text-to-image', 'openai/gpt-image-2.6/sunburst/edit'],
    'gpt-image-2.6-flare@fal': ['openai/gpt-image-2.6/flare/text-to-image', 'openai/gpt-image-2.6/flare/edit'],
    'nano-banana-3@fal': ['google/nano-banana-3', 'google/nano-banana-3/edit'],
    'gpt-image-2.6-sunburst@segmind': ['gpt-image-2.6-sunburst', 'gpt-image-2.6-sunburst'],
    'gpt-image-2.6-flare@segmind': ['gpt-image-2.6-flare', 'gpt-image-2.6-flare'],
    'nano-banana-3@segmind': ['nano-banana-3', 'nano-banana-3'],
  };
  for (const [id, [t2i, edit]] of Object.entries(expect)) {
    const caps = imageCapsFor(id);
    assert.equal(caps.t2i, t2i, `${id} t2i`);
    assert.equal(caps.edit, edit, `${id} edit`);
  }
});

test('imageCapsFor: flat caps for GPT Image on fal (A.3 registry entry, literally)', P, () => {
  const caps = imageCapsFor('gpt-image-2.6-sunburst@fal');
  assert.equal(caps.id, 'gpt-image-2.6-sunburst@fal');
  assert.equal(caps.model, 'gpt-image-2.6-sunburst');
  assert.equal(caps.provider, 'fal');
  assert.equal(caps.family, 'gpt-image');
  assert.equal(caps.label, 'GPT Image 2.6 Sunburst');
  assert.equal(caps.argStyle, 'fal-gpt-image');
  assert.equal(caps.maxRefs, 16);
  assert.deepEqual(caps.shapes, {
    square: { image_size: { width: 1024, height: 1024 } },
    portrait: { image_size: { width: 1024, height: 1536 } },
  });
  assert.equal(caps.quality, 'high');
  assert.equal(caps.reasoning, 'medium');
  assert.equal(caps.seed, false, 'GPT Image takes no seed');
  assert.equal(caps.billedCost, false, 'fal returns no cost for GPT Image');
  assert.equal(caps.custom, false);
});

test('imageCapsFor: GPT Image on Segmind, Nano Banana 3 on both providers', P, () => {
  const sg = imageCapsFor('gpt-image-2.6-flare@segmind');
  assert.equal(sg.argStyle, 'segmind-gpt-image');
  assert.deepEqual(sg.shapes, { square: { size: '1024x1024' }, portrait: { size: '1024x1536' } });
  assert.equal(sg.quality, 'high');
  assert.equal(sg.complexity, 'medium');
  assert.equal(sg.seed, false);
  assert.equal(sg.billedCost, true, 'Segmind reports metrics.cost');

  const nbFal = imageCapsFor('nano-banana-3@fal');
  assert.equal(nbFal.family, 'nano-banana');
  assert.equal(nbFal.argStyle, 'fal-nano-banana');
  assert.equal(nbFal.seed, true, 'fal Nano Banana 3 takes a seed');
  assert.equal(nbFal.billedCost, true, 'fal returns usage.cost for Nano Banana 3');
  assert.deepEqual(Object.keys(nbFal.shapes).sort(), ['portrait', 'square']);

  const nbSg = imageCapsFor('nano-banana-3@segmind');
  assert.equal(nbSg.argStyle, 'segmind-nano-banana');
  assert.equal(nbSg.maxRefs, 14);
  assert.equal(nbSg.seed, false, 'Segmind Nano Banana 3 takes no seed');
  assert.equal(nbSg.billedCost, true);
  assert.deepEqual(Object.keys(nbSg.shapes).sort(), ['portrait', 'square']);
});

test('imageCapsFor returns a fresh copy — a caller mutating caps cannot reach the registry', P, () => {
  const a = imageCapsFor('gpt-image-2.6-sunburst@fal');
  a.shapes.square.image_size.width = 1;
  a.t2i = 'tampered';
  const b = imageCapsFor('gpt-image-2.6-sunburst@fal');
  assert.equal(b.shapes.square.image_size.width, 1024);
  assert.equal(b.t2i, 'openai/gpt-image-2.6/sunburst/text-to-image');
});

// ── 4. normalizeImageModel ──────────────────────────────────────────────────
test('normalizeImageModel accepts the six ids and the two custom escapes', P, () => {
  for (const id of SIX) {
    const [model, provider] = id.split('@');
    assert.deepEqual(normalizeImageModel(id), { id, model, provider });
  }
  assert.deepEqual(normalizeImageModel('custom@fal'), { id: 'custom@fal', model: 'custom', provider: 'fal' });
  assert.deepEqual(normalizeImageModel('custom@segmind'), { id: 'custom@segmind', model: 'custom', provider: 'segmind' });
});

test('normalizeImageModel rejects everything else, listing the accepted ids', P, () => {
  const bad = [
    '', 'nope', 'gpt-image-2.6-sunburst', 'gpt-image-2.6-sunburst@openai', 'custom@openai', 'kling-o3@fal',
    // own-property lookups only: an inherited property must never validate as a model
    '__proto__@fal', 'constructor@fal', 'gpt-image-2.6-sunburst@__proto__', 'toString@segmind',
    null, undefined, 42,
  ];
  for (const v of bad) {
    assert.throws(() => normalizeImageModel(v), (e) => {
      for (const id of SIX) assert.ok(e.message.includes(id), `the message for ${String(v)} lists ${id}`);
      return true;
    }, `rejects ${String(v)}`);
  }
});

// ── 5. The custom escape ────────────────────────────────────────────────────
test('custom caps take argStyle/shapes from the named family and endpoints from the env values', P, () => {
  const c = imageCapsFor('custom@fal', { custom: { family: 'nano-banana', t2i: 'acme/img-9', edit: 'acme/img-9/edit' } });
  assert.equal(c.id, 'custom@fal');
  assert.equal(c.provider, 'fal');
  assert.equal(c.family, 'nano-banana');
  assert.equal(c.custom, true);
  assert.equal(c.argStyle, 'fal-nano-banana');
  assert.equal(c.t2i, 'acme/img-9');
  assert.equal(c.edit, 'acme/img-9/edit');
  assert.deepEqual(c.shapes, imageCapsFor('nano-banana-3@fal').shapes, 'shapes follow the family entry for that provider');

  const s = imageCapsFor('custom@segmind', { custom: { family: 'gpt-image', t2i: 'acme-image-7', edit: '' } });
  assert.equal(s.argStyle, 'segmind-gpt-image');
  assert.deepEqual(s.shapes, imageCapsFor('gpt-image-2.6-sunburst@segmind').shapes);
  assert.equal(s.t2i, 'acme-image-7');
  assert.ok(!s.edit, 'a custom model without IMAGE_CUSTOM_EDIT has no edit target');
});

test('custom caps with a missing or unknown family, or no t2i, throw naming the env variable', P, () => {
  assert.throws(() => imageCapsFor('custom@fal', { custom: { family: '', t2i: 'acme/x' } }), /IMAGE_CUSTOM_FAMILY/);
  assert.throws(() => imageCapsFor('custom@fal', { custom: { family: 'dalle', t2i: 'acme/x' } }), /IMAGE_CUSTOM_FAMILY/);
  assert.throws(() => imageCapsFor('custom@fal', { custom: { family: 'gpt-image', t2i: '' } }), /IMAGE_CUSTOM_T2I/);
  assert.throws(() => imageCapsFor('custom@segmind'), /IMAGE_CUSTOM_FAMILY|IMAGE_CUSTOM_T2I/, 'no custom block at all');
});

// ── 6. Defaults and shapes ──────────────────────────────────────────────────
test('defaultImageModel: fal unless ONLY Segmind has a key', P, () => {
  assert.equal(defaultImageModel({ hasFal: true, hasSegmind: true }), 'gpt-image-2.6-sunburst@fal');
  assert.equal(defaultImageModel({ hasFal: true, hasSegmind: false }), 'gpt-image-2.6-sunburst@fal');
  assert.equal(defaultImageModel({ hasFal: false, hasSegmind: true }), 'gpt-image-2.6-sunburst@segmind');
  // No key at all: still the fal default, so the "add a key" message names the provider we recommend.
  assert.equal(defaultImageModel({ hasFal: false, hasSegmind: false }), 'gpt-image-2.6-sunburst@fal');
});

test('shapeFor: square heads, portrait bodies; unknown views throw', P, () => {
  for (const v of ['hero', 'front', 'three-quarter', 'profile', 'expression', 'custom']) assert.equal(shapeFor(v), 'square', v);
  for (const v of ['full-body', 'back']) assert.equal(shapeFor(v), 'portrait', v);
  for (const v of ['', 'side', 'Full-Body', undefined, '__proto__']) assert.throws(() => shapeFor(v), `rejects ${String(v)}`);
});

// ── 7. Image models are never render backends ───────────────────────────────
test('no image model id is a render backend, and render-models.js has no image entry', P, async () => {
  const { BACKEND_IDS, ALL_BACKENDS, RENDER_MODELS } = await import('../../src/lib/render-models.js');
  for (const id of IMAGE_MODEL_IDS) {
    assert.ok(!BACKEND_IDS.includes(id), `${id} is not a BACKEND_ID`);
    assert.ok(!ALL_BACKENDS.includes(id), `${id} is not an accepted backend alias`);
  }
  for (const m of Object.keys(IMAGE_MODELS)) assert.ok(!Object.hasOwn(RENDER_MODELS, m), `${m} is not a RENDER_MODELS entry`);
});
