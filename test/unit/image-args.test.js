// src/lib/image-args.js — the per-provider argument builders. Each argStyle produces the provider's
// OWN argument object, with the names verified on the vendors' pages (tech-design A.8). The literal
// objects below ARE the contract: a renamed key is a 422 at the provider (paid time lost) or, worse,
// a silently ignored setting (wrong size, JPEG instead of PNG).
//
// Two money/safety rules are pinned here:
//   * `seed` is sent ONLY where the endpoint takes one (fal Nano Banana 3). GPT Image on either
//     provider and Segmind Nano Banana 3 reject or ignore it — never send what the vendor never
//     documented.
//   * `image_urls` is present ONLY in edit mode and only when urls are given. At plan time it is
//     omitted, so the immutable request file never holds image data; image-gen fills it at run time.
//
// TDD (red first, leg A1-1): src/lib/image-args.js does not exist yet.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { neutralizeDotenv } from '../helpers/env.js';
import { armed, pending } from '../helpers/tdd.js';

neutralizeDotenv();

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SRC = path.join(ROOT, 'src/lib/image-args.js');

const models = await armed(() => import('../../src/lib/image-models.js'), ['imageCapsFor']);
const mod = await armed(() => import('../../src/lib/image-args.js'), ['buildImageArgs', 'targetFor', 'INPUT_ARG']);
const P = pending(models && mod, 'A1-1: src/lib/image-args.js');
const { imageCapsFor } = models ?? {};
const { buildImageArgs, targetFor, INPUT_ARG } = mod ?? {};

const PROMPT = 'A night-shift baker. Plain neutral background.';
const URLS = ['data:image/png;base64,AAAA', 'https://cdn.example/ref-2.png'];

// ── golden literal objects: 4 argStyles × t2i/edit × square/portrait ────────
const GOLDEN = {
  'gpt-image-2.6-sunburst@fal': {
    square: { prompt: PROMPT, image_size: { width: 1024, height: 1024 }, quality: 'high', reasoning_effort: 'medium', num_images: 1, output_format: 'png' },
    portrait: { prompt: PROMPT, image_size: { width: 1024, height: 1536 }, quality: 'high', reasoning_effort: 'medium', num_images: 1, output_format: 'png' },
  },
  'gpt-image-2.6-sunburst@segmind': {
    square: { prompt: PROMPT, size: '1024x1024', quality: 'high', complexity: 'medium', output_format: 'png' },
    portrait: { prompt: PROMPT, size: '1024x1536', quality: 'high', complexity: 'medium', output_format: 'png' },
  },
  'nano-banana-3@fal': {
    square: { prompt: PROMPT, num_images: 1, aspect_ratio: '1:1', resolution: '1K', output_format: 'png' },
    portrait: { prompt: PROMPT, num_images: 1, aspect_ratio: '2:3', resolution: '1K', output_format: 'png' },
  },
  // Segmind's Nano Banana 3 defaults to JPEG — output_format:'png' is always sent explicitly.
  'nano-banana-3@segmind': {
    square: { prompt: PROMPT, aspect_ratio: '1:1', output_resolution: '1K', output_format: 'png', response_modalities: 'IMAGE' },
    portrait: { prompt: PROMPT, aspect_ratio: '2:3', output_resolution: '1K', output_format: 'png', response_modalities: 'IMAGE' },
  },
};

test('image-args.js statically imports ONLY ./image-models.js (pure, config-free)', P, () => {
  const src = fs.readFileSync(SRC, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const specifiers = [
    ...src.matchAll(/^\s*import\b[^;]*?from\s+['"]([^'"]+)['"]/gm),
    ...src.matchAll(/^\s*export\b[^;]*?from\s+['"]([^'"]+)['"]/gm),
  ].map((m) => m[1]);
  for (const s of specifiers) assert.equal(s, './image-models.js', `unexpected import: ${s}`);
  assert.ok(!/\bimport\s*\(/.test(src), 'no dynamic import()');
  assert.ok(!/\brequire\s*\(/.test(src), 'no require()');
  assert.ok(!/process\s*\.\s*env/.test(src), 'reads no env');
});

test('INPUT_ARG is image_urls (the reference-image argument on all four endpoints)', P, () => {
  assert.equal(INPUT_ARG, 'image_urls');
});

for (const [id, shapes] of Object.entries(GOLDEN)) {
  for (const [shape, expected] of Object.entries(shapes)) {
    test(`golden t2i args: ${id} ${shape}`, P, () => {
      assert.deepStrictEqual(buildImageArgs(imageCapsFor(id), { mode: 't2i', prompt: PROMPT, shape }), expected);
    });
    test(`golden edit args: ${id} ${shape} (image_urls added in edit mode only)`, P, () => {
      assert.deepStrictEqual(
        buildImageArgs(imageCapsFor(id), { mode: 'edit', prompt: PROMPT, imageUrls: URLS, shape }),
        { ...expected, image_urls: URLS },
      );
    });
  }
}

test('Flare builds exactly like Sunburst (same family, same arguments)', P, () => {
  for (const p of ['fal', 'segmind']) {
    for (const shape of ['square', 'portrait']) {
      assert.deepStrictEqual(
        buildImageArgs(imageCapsFor(`gpt-image-2.6-flare@${p}`), { mode: 't2i', prompt: PROMPT, shape }),
        GOLDEN[`gpt-image-2.6-sunburst@${p}`][shape],
      );
    }
  }
});

test('no `image_urls` key at plan time (edit mode with no urls) and never in t2i mode', P, () => {
  for (const id of Object.keys(GOLDEN)) {
    const caps = imageCapsFor(id);
    const plan = buildImageArgs(caps, { mode: 'edit', prompt: PROMPT, shape: 'square' });
    assert.ok(!('image_urls' in plan), `${id}: the request file never holds image data`);
    const t2i = buildImageArgs(caps, { mode: 't2i', prompt: PROMPT, imageUrls: URLS, shape: 'square' });
    assert.ok(!('image_urls' in t2i), `${id}: t2i never carries references`);
  }
});

test('`seed` only where the endpoint takes one: fal Nano Banana 3', P, () => {
  for (const id of ['gpt-image-2.6-sunburst@fal', 'gpt-image-2.6-flare@segmind', 'nano-banana-3@segmind']) {
    for (const mode of ['t2i', 'edit']) {
      const a = buildImageArgs(imageCapsFor(id), { mode, prompt: PROMPT, imageUrls: mode === 'edit' ? URLS : undefined, shape: 'square', seed: 42 });
      assert.ok(!('seed' in a), `${id} ${mode}: no seed key even when one is passed`);
    }
  }
  const nb = buildImageArgs(imageCapsFor('nano-banana-3@fal'), { mode: 't2i', prompt: PROMPT, shape: 'square', seed: 42 });
  assert.equal(nb.seed, 42);
  // only a finite integer counts as a seed
  for (const seed of [undefined, null, 1.5, NaN, '42', Infinity]) {
    const a = buildImageArgs(imageCapsFor('nano-banana-3@fal'), { mode: 't2i', prompt: PROMPT, shape: 'square', seed });
    assert.ok(!('seed' in a), `seed ${String(seed)} is not sent`);
  }
});

test('num_images is 1 on fal — ONE image per provider request', P, () => {
  for (const id of ['gpt-image-2.6-sunburst@fal', 'gpt-image-2.6-flare@fal', 'nano-banana-3@fal']) {
    for (const mode of ['t2i', 'edit']) {
      const a = buildImageArgs(imageCapsFor(id), { mode, prompt: PROMPT, imageUrls: mode === 'edit' ? URLS : undefined, shape: 'portrait' });
      assert.equal(a.num_images, 1, `${id} ${mode}`);
    }
  }
});

test('more references than caps.maxRefs throws; exactly maxRefs is fine', P, () => {
  const fal = imageCapsFor('gpt-image-2.6-sunburst@fal'); // maxRefs 16
  const urls = (n) => Array.from({ length: n }, (_, i) => `https://cdn.example/${i}.png`);
  assert.doesNotThrow(() => buildImageArgs(fal, { mode: 'edit', prompt: PROMPT, imageUrls: urls(16), shape: 'square' }));
  assert.throws(() => buildImageArgs(fal, { mode: 'edit', prompt: PROMPT, imageUrls: urls(17), shape: 'square' }), /16/);
  const sg = imageCapsFor('nano-banana-3@segmind'); // maxRefs 14
  assert.throws(() => buildImageArgs(sg, { mode: 'edit', prompt: PROMPT, imageUrls: urls(15), shape: 'square' }), /14/);
});

test('an unknown shape throws (never a silent default size)', P, () => {
  for (const id of Object.keys(GOLDEN)) {
    assert.throws(() => buildImageArgs(imageCapsFor(id), { mode: 't2i', prompt: PROMPT, shape: 'landscape' }), `${id}`);
    assert.throws(() => buildImageArgs(imageCapsFor(id), { mode: 't2i', prompt: PROMPT }), `${id}: shape is required`);
  }
});

test('targetFor returns the t2i/edit endpoint or slug, and throws when there is no edit target', P, () => {
  const fal = imageCapsFor('nano-banana-3@fal');
  assert.equal(targetFor(fal, 't2i'), 'google/nano-banana-3');
  assert.equal(targetFor(fal, 'edit'), 'google/nano-banana-3/edit');
  const sg = imageCapsFor('gpt-image-2.6-sunburst@segmind');
  assert.equal(targetFor(sg, 't2i'), 'gpt-image-2.6-sunburst');
  assert.equal(targetFor(sg, 'edit'), 'gpt-image-2.6-sunburst');
  const custom = imageCapsFor('custom@fal', { custom: { family: 'gpt-image', t2i: 'acme/img', edit: '' } });
  assert.equal(targetFor(custom, 't2i'), 'acme/img');
  assert.throws(() => targetFor(custom, 'edit'), /edit/i, 'views/edits need an edit endpoint — IMAGE_CUSTOM_EDIT');
  assert.throws(() => targetFor(fal, 'upscale'), 'unknown mode');
});

test('builders are pure: caps are not mutated and the urls array is copied', P, () => {
  const caps = imageCapsFor('gpt-image-2.6-sunburst@fal');
  const before = JSON.stringify(caps);
  const urls = [...URLS];
  const a = buildImageArgs(caps, { mode: 'edit', prompt: PROMPT, imageUrls: urls, shape: 'square' });
  assert.equal(JSON.stringify(caps), before);
  a.image_urls.push('tampered');
  a.image_size.width = 1;
  assert.deepEqual(urls, URLS, 'the caller\'s array is not aliased');
  assert.equal(caps.shapes.square.image_size.width, 1024, 'the args do not alias the caps\' shape object');
});
