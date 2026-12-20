// src/lib/image-pricing.js — the pure per-image estimator. The price table itself lands in leg A2
// (web/server/lib/prices.json); here it is always INJECTED, and these fixtures stand in for it.
//
// The one rule that matters for money: an unknown price is NEVER 0. A missing table, a missing row,
// an unpriced row, a missing shape, and every custom@* model all answer `null` + `unknownPrice:true`,
// so no button can ever show "≈ $0.00" for something that bills. Totals round UP at the 4th decimal.
//
// TDD (red first, leg A1-1): src/lib/image-pricing.js does not exist yet.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { armed, pending } from '../helpers/tdd.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SRC = path.join(ROOT, 'src/lib/image-pricing.js');

const mod = await armed(() => import('../../src/lib/image-pricing.js'), ['estimateImageItems']);
const P = pending(mod, 'A1-1: src/lib/image-pricing.js');
const { estimateImageItems } = mod ?? {};

// Shaped like the A.3 price rows; values from tech-design A.3 (not the real table — that is A2's).
const TABLE = Object.freeze({
  'gpt-image-2.6-sunburst@fal': { perImageUsd: { square: 0.0527, portrait: 0.0412 }, perInputImageUsd: null, billedCostReturned: false },
  'nano-banana-3@segmind': { perImageUsd: { square: 0.0392, portrait: 0.0392 }, perInputImageUsd: null, billedCostReturned: true },
  'odd@fal': { perImageUsd: { square: 0.05271, portrait: 0.0412 }, perInputImageUsd: null },
  'half@fal': { perImageUsd: { square: 0.0527 }, perInputImageUsd: null },
  'image@examplevendor': { perImageUsd: null, perInputImageUsd: null, _source: 'unpriced fixture' },
  // A custom model is ALWAYS unknown — even if someone puts a row under its id.
  'custom@fal': { perImageUsd: { square: 0.01, portrait: 0.01 }, perInputImageUsd: null },
});
const sq = { shape: 'square' };
const pt = { shape: 'portrait' };

/** Unknown is null + the flag — and never a number, in particular never 0. */
function assertUnknown(r, n, label) {
  assert.equal(r.totalUsd, null, `${label}: totalUsd is null`);
  assert.notEqual(r.totalUsd, 0, `${label}: never 0`);
  assert.equal(r.unknownPrice, true, `${label}: unknownPrice flag`);
  assert.equal(r.perImage.length, n, `${label}: one entry per item`);
}

test('image-pricing.js has zero imports', P, () => {
  const src = fs.readFileSync(SRC, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.ok(!/\bfrom\s+['"]|\bimport\s*[({]|\brequire\s*\(/.test(src), 'no import/require of any kind');
  assert.ok(!/process\s*\.\s*env/.test(src), 'reads no env');
});

test('a priced model: per-image figures and their total', P, () => {
  const r = estimateImageItems(TABLE, 'gpt-image-2.6-sunburst@fal', [sq, sq, sq, sq]);
  assert.deepEqual(r.perImage, [0.0527, 0.0527, 0.0527, 0.0527]);
  assert.equal(r.totalUsd, 0.2108);
  assert.equal(r.unknownPrice, undefined, 'the flag is present only when true');
});

test('a mixed square/portrait batch prices each image by its own shape', P, () => {
  // "3 views — 2 square × ≈ $0.053 + 1 portrait × ≈ $0.041" (ux-spec 5.2)
  const r = estimateImageItems(TABLE, 'gpt-image-2.6-sunburst@fal', [sq, sq, pt]);
  assert.deepEqual(r.perImage, [0.0527, 0.0527, 0.0412]);
  assert.equal(r.totalUsd, 0.1466);
  const nb = estimateImageItems(TABLE, 'nano-banana-3@segmind', [sq, pt, pt]);
  assert.deepEqual(nb.perImage, [0.0392, 0.0392, 0.0392]);
  assert.equal(nb.totalUsd, 0.1176);
});

test('the total rounds UP at the 4th decimal — an estimate may over-quote, never under-quote', P, () => {
  assert.equal(estimateImageItems(TABLE, 'odd@fal', [sq]).totalUsd, 0.0528, '0.05271 → 0.0528, not 0.0527');
  assert.equal(estimateImageItems(TABLE, 'odd@fal', [sq, sq, sq]).totalUsd, 0.1582, '0.15813 → 0.1582');
  assert.equal(estimateImageItems(TABLE, 'odd@fal', [sq, pt]).totalUsd, 0.0940, '0.09391 → 0.094');
});

test('an empty, missing or null table is unknown — never 0', P, () => {
  for (const t of [{}, null, undefined]) {
    const r = estimateImageItems(t, 'gpt-image-2.6-sunburst@fal', [sq, pt]);
    assertUnknown(r, 2, `table ${JSON.stringify(t)}`);
    assert.deepEqual(r.perImage, [null, null]);
  }
});

test('an unpriced row (the image@examplevendor fixture) and an absent row are unknown', P, () => {
  assertUnknown(estimateImageItems(TABLE, 'image@examplevendor', [sq]), 1, 'unpriced row');
  assertUnknown(estimateImageItems(TABLE, 'gpt-image-2.6-flare@segmind', [sq, sq]), 2, 'no row for this id');
});

test('a missing shape makes THAT image unknown, and therefore the whole total', P, () => {
  const r = estimateImageItems(TABLE, 'half@fal', [sq, pt]);
  assert.deepEqual(r.perImage, [0.0527, null], 'the priced image keeps its figure');
  assertUnknown(r, 2, 'missing portrait');
});

test('custom@* is always unknown, even when a row exists under its id', P, () => {
  assertUnknown(estimateImageItems(TABLE, 'custom@fal', [sq]), 1, 'custom@fal');
  assert.deepEqual(estimateImageItems(TABLE, 'custom@fal', [sq]).perImage, [null]);
  assertUnknown(estimateImageItems(TABLE, 'custom@segmind', [sq, pt]), 2, 'custom@segmind');
});

test('a rate of 0, a negative, NaN, Infinity or a string is unknown — a bad row can never quote "≈ $0.00"', P, () => {
  for (const v of [0, -0.05, Number.NaN, Number.POSITIVE_INFINITY, '0.0527', null, true, {}]) {
    const t = { 'gpt-image-2.6-sunburst@fal': { perImageUsd: { square: v, portrait: 0.0412 }, perInputImageUsd: null } };
    const r = estimateImageItems(t, 'gpt-image-2.6-sunburst@fal', [sq, pt]);
    assert.deepEqual(r.perImage, [null, 0.0412], `square ${String(v)} → unknown; portrait keeps its rate`);
    assertUnknown(r, 2, `rate ${String(v)}`);
  }
  // A row whose perImageUsd is not an object (a hand-edited table) is unknown, never a crash.
  for (const perImageUsd of [0.05, 'cheap', []]) {
    assertUnknown(estimateImageItems({ 'x@fal': { perImageUsd } }, 'x@fal', [sq]), 1, `perImageUsd ${JSON.stringify(perImageUsd)}`);
  }
});

test('ids and shapes that name inherited properties never read the prototype as a price', P, () => {
  for (const id of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
    assertUnknown(estimateImageItems(TABLE, id, [sq]), 1, `model id ${id}`);
  }
  for (const shape of ['__proto__', 'constructor', 'toString', undefined, null, 42]) {
    const r = estimateImageItems(TABLE, 'gpt-image-2.6-sunburst@fal', [{ shape }]);
    assertUnknown(r, 1, `shape ${String(shape)}`);
  }
  assertUnknown(estimateImageItems(TABLE, 'gpt-image-2.6-sunburst@fal', [null]), 1, 'an item that is not an object');
  // A model id that is not a string is unknown too (a draft.json edited by hand).
  for (const id of [null, undefined, 7, {}]) assertUnknown(estimateImageItems(TABLE, id, [sq]), 1, `model id ${String(id)}`);
});

test('isUsd / sumUsd: only finite, non-negative numbers are dollars, and sums are exact', P, () => {
  const { isUsd, sumUsd } = mod;
  for (const v of [0, 0.0527, 12]) assert.equal(isUsd(v), true, String(v));
  for (const v of [-0.01, Number.NaN, Number.POSITIVE_INFINITY, '0.05', null, undefined]) assert.equal(isUsd(v), false, String(v));
  assert.equal(sumUsd([0.04, 0.041]), 0.081, 'not 0.08100000000000002');
  assert.equal(sumUsd([0.0527, 0.0527, 0.0527, 0.0527]), 0.2108);
  assert.equal(sumUsd([]), 0);
});

test('perInputImageUsd: null means "not modelled" and changes nothing', P, () => {
  const withNull = estimateImageItems(TABLE, 'gpt-image-2.6-sunburst@fal', [sq, pt]);
  const t2 = { 'gpt-image-2.6-sunburst@fal': { perImageUsd: { square: 0.0527, portrait: 0.0412 } } };
  assert.deepEqual(estimateImageItems(t2, 'gpt-image-2.6-sunburst@fal', [sq, pt]), withNull);
  assert.equal(withNull.totalUsd, 0.0939);
});

test('the estimator is pure: the table and items are not mutated', P, () => {
  const table = structuredClone(TABLE);
  const items = [sq, pt];
  estimateImageItems(table, 'gpt-image-2.6-sunburst@fal', items);
  assert.deepEqual(table, structuredClone(TABLE));
  assert.deepEqual(items, [{ shape: 'square' }, { shape: 'portrait' }]);
});

test('measured reference allowance applies to the input list of each image, never to a text look', P, () => {
  const row = { perImageUsd: { square: 0.0414, portrait: 0.0414 }, perInputImageUsd: 0.0098 };
  const edits = [{ ...sq, inputs: ['a'] }, { ...pt, inputs: ['b'] }, { ...sq, inputs: ['a', 'b'] }];
  assert.deepEqual(estimateImageItems({ nano: row }, 'nano', [sq, { ...pt, inputs: [] }, ...edits]), {
    perImage: [0.0414, 0.0414, 0.0512, 0.0512, 0.061], totalUsd: 0.2462,
  });
  assert.equal(estimateImageItems(TABLE, 'gpt-image-2.6-sunburst@fal', edits).totalUsd, 0.1466);
  assertUnknown(estimateImageItems({ nano: { ...row, perImageUsd: null } }, 'nano', edits), 3, 'no output rate');
  for (const invalid of [-1, '0.0098', NaN, Infinity]) {
    const rates = { nano: { ...row, perInputImageUsd: invalid } };
    assertUnknown(estimateImageItems(rates, 'nano', edits), 3, 'invalid allowance');
    assert.equal(estimateImageItems(rates, 'nano', [sq]).totalUsd, 0.0414);
  }
});
