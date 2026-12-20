// Image prices for the cast creator (leg A2-3): the per-image rows in prices.json, `IMAGE_PRICES`
// (the frozen subset of rows that carry `perImageUsd`) and `estimateImages(modelId, items)`, which
// delegates to the engine's pure src/lib/image-pricing.js — so the web quote and the request file a
// child executes are priced by ONE rule.
//
// The money rules, each pinned below:
//   * every registry image model × shape is priced, from a dated vendor page — an unpriced model
//     would ship quoting "price not set" on every paid button;
//   * an unknown price (custom@*, an unpriced row, an unknown shape, an id that is not a row of its
//     own) is `null` + `unknownPrice`, NEVER 0 — "≈ $0.00" on a button that bills is the worst lie;
//   * totals round UP, and are summed exactly (4 × 0.0527 is 0.2108, not 0.2109);
//   * the render guards are untouched: image rows carry no perSecondUsd, and the synthetic
//     `image@examplevendor` fixture keeps the unknown path covered without a real vendor staying unpriced.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOST_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const PRICES = JSON.parse(fs.readFileSync(path.join(HOST_ROOT, 'web/server/lib/prices.json'), 'utf8'));
const { armed, pending } = await import(path.join(HOST_ROOT, 'test/helpers/tdd.js'));
const est = await armed(() => import('../../lib/estimator.js'), ['estimateImages', 'IMAGE_PRICES']);
const P = pending(est, 'A2-3: web/server/lib/estimator.js#estimateImages + IMAGE_PRICES');
const { IMAGE_MODEL_IDS, imageCapsFor } = await import(path.join(HOST_ROOT, 'src/lib/image-models.js'));
const { estimateImageItems } = await import(path.join(HOST_ROOT, 'src/lib/image-pricing.js'));

const SHAPES = ['square', 'portrait'];
const FIXTURE = 'image@examplevendor';
const shapes = (...list) => list.map((shape) => ({ shape }));
const times = (n, shape) => Array.from({ length: n }, () => ({ shape }));

// tech-design A.8 (checked 2026-12-11): the figures a person can re-derive from the cited pages.
const EXPECTED = {
  'gpt-image-2.6-sunburst@fal': { square: 0.0527, portrait: 0.0412 },
  'gpt-image-2.6-flare@fal': { square: 0.0527, portrait: 0.0412 },
  'gpt-image-2.6-sunburst@segmind': { square: 0.0555, portrait: 0.0434 },
  'gpt-image-2.6-flare@segmind': { square: 0.0555, portrait: 0.0434 },
  'nano-banana-3@fal': { square: 0.0414, portrait: 0.0414 },
  'nano-banana-3@segmind': { square: 0.0393, portrait: 0.0393 },
};

// ── the figures ─────────────────────────────────────────────────────────────
// A.8: "Always round UP" — an estimate may over-quote by a fraction of a cent, never under-quote. Every
// figure that is arithmetic over a cited page (token counts × the page's rates) is that arithmetic
// rounded UP to $0.0001; nano-banana-3@fal is fal's own usage example, not arithmetic, so it is not here.
const DERIVED = {
  'gpt-image-2.6-sunburst@fal': { square: 1756 * 30 / 1e6, portrait: 1372 * 30 / 1e6 },
  'gpt-image-2.6-flare@fal': { square: 1756 * 30 / 1e6, portrait: 1372 * 30 / 1e6 },
  'gpt-image-2.6-sunburst@segmind': { square: 1756 * 31.5789 / 1e6, portrait: 1372 * 31.5789 / 1e6 },
  'gpt-image-2.6-flare@segmind': { square: 1756 * 31.5789 / 1e6, portrait: 1372 * 31.5789 / 1e6 },
  // the page's typical 1K request: 300 input + 1,120 image-output + 400 text-output tokens
  'nano-banana-3@segmind': Object.fromEntries(SHAPES.map((s) => [s, (300 * 1.5873 + 1120 * 31.746 + 400 * 7.9365) / 1e6])),
};
const roundUp = (usd) => Math.ceil(Math.round(usd * 1e8) / 1e4) / 1e4;

test('every figure derived from a cited page is its arithmetic rounded UP — never down', P, () => {
  for (const [id, byShape] of Object.entries(DERIVED)) {
    for (const [shape, raw] of Object.entries(byShape)) {
      const shipped = PRICES[id].perImageUsd[shape];
      assert.equal(shipped, roundUp(raw), `${id} ${shape}: $${raw.toFixed(6)} rounds UP to $${roundUp(raw)}, not $${shipped}`);
      assert.ok(shipped >= raw, `${id} ${shape}: never under the sourced figure`);
    }
  }
});

test('prices.json carries the six registry image ids at their sourced per-shape figures', P, () => {
  assert.deepEqual(Object.keys(EXPECTED).sort(), [...IMAGE_MODEL_IDS].sort(), 'the expectation covers exactly the registry');
  for (const [id, want] of Object.entries(EXPECTED)) {
    const row = PRICES[id];
    assert.ok(row && typeof row === 'object', `${id} has a row of its own (not an $alias)`);
    assert.deepEqual(row.perImageUsd, want, id);
    assert.equal(row.perInputImageUsd, id === 'nano-banana-3@fal' ? 0.0098 : null, `${id}: only a measured allowance`);
    assert.ok(!('perSecondUsd' in row), `${id} is not a render rate`);
  }
});

test('estimateImages: exact per-image figures, a USD estimate label, and the request-file rule', P, () => {
  const e = est.estimateImages('gpt-image-2.6-sunburst@fal', times(4, 'square'));
  assert.deepEqual(e.perImage, [0.0527, 0.0527, 0.0527, 0.0527]);
  assert.equal(e.totalUsd, 0.2108, 'summed exactly: 4 × 0.0527 is 0.2108 — a float sum would round up to 0.2109');
  assert.equal(e.currency, 'USD');
  assert.equal(e.label, 'estimate');
  assert.ok(!('unknownPrice' in e) || e.unknownPrice === undefined, 'a priced batch carries no unknownPrice');

  const mixed = est.estimateImages('gpt-image-2.6-sunburst@fal', shapes('square', 'portrait', 'portrait'));
  assert.deepEqual(mixed.perImage, [0.0527, 0.0412, 0.0412]);
  assert.equal(mixed.totalUsd, 0.1351);
  assert.equal(est.estimateImages('nano-banana-3@segmind', times(3, 'portrait')).totalUsd, 0.1179);
  assert.equal(est.estimateImages('nano-banana-3@fal', [{ shape: 'portrait', inputs: ['wren'] }]).totalUsd, 0.0512);
  assert.match(PRICES['nano-banana-3@fal']._source, /2026-12-20.*11.*0\.0512/);
  assert.equal(est.estimateImages('gpt-image-2.6-flare@segmind', shapes('portrait')).totalUsd, 0.0434);

  // The server quotes with the SAME table the request file is priced with (planBatch receives
  // IMAGE_PRICES), so the web figure and the engine's per-item figure are one number.
  for (const id of IMAGE_MODEL_IDS) {
    for (const items of [times(1, 'square'), times(3, 'portrait'), shapes('square', 'portrait')]) {
      const engine = estimateImageItems(est.IMAGE_PRICES, id, items);
      const web = est.estimateImages(id, items);
      assert.deepEqual(web.perImage, engine.perImage, id);
      assert.equal(web.totalUsd, engine.totalUsd, id);
    }
  }
});

test('an unknown price is null + unknownPrice — NEVER 0 — for custom models, the fixture, an unknown shape and a prototype key', P, () => {
  for (const [id, items] of [
    ['custom@fal', times(2, 'square')],
    ['custom@segmind', times(1, 'portrait')],
    [FIXTURE, times(1, 'square')],
    ['gpt-image-2.6-sunburst@fal', shapes('square', 'wide')], // one unknown shape poisons the total
    ['__proto__@fal', times(1, 'square')],
    ['constructor@segmind', times(1, 'square')],
    ['no-such-model@fal', times(1, 'square')],
  ]) {
    const e = est.estimateImages(id, items);
    assert.equal(e.totalUsd, null, `${id}: total is null, not ${e.totalUsd}`);
    assert.equal(e.unknownPrice, true, `${id}: says it does not know`);
    assert.notEqual(e.totalUsd, 0, `${id}: never $0`);
    assert.equal(e.currency, 'USD');
    assert.equal(e.label, 'estimate');
  }
  assert.deepEqual(est.estimateImages('gpt-image-2.6-sunburst@fal', shapes('square', 'wide')).perImage, [0.0527, null],
    'the known image keeps its figure; the unknown one is null');
});

test('estimateImages and IMAGE_PRICES are on the default export too', P, () => {
  assert.equal(est.default.estimateImages, est.estimateImages);
  assert.equal(est.default.IMAGE_PRICES, est.IMAGE_PRICES);
});

// ── the guards that keep this from rotting ──────────────────────────────────
test('GUARD: every registry image id × {square, portrait} is priced > 0 in IMAGE_PRICES', P, () => {
  assert.ok(IMAGE_MODEL_IDS.length >= 6);
  for (const id of IMAGE_MODEL_IDS) {
    for (const shape of SHAPES) {
      const v = est.IMAGE_PRICES[id]?.perImageUsd?.[shape];
      assert.ok(typeof v === 'number' && Number.isFinite(v) && v > 0, `${id} ${shape} is priced (got ${v})`);
      const e = est.estimateImages(id, [{ shape }]);
      assert.ok(e.totalUsd > 0 && !e.unknownPrice, `${id} ${shape} estimates to a real number`);
    }
  }
});

test('GUARD: every perImageUsd row except the fixture cites a vendor page, is dated 2026-12-11, says what it does not model, and has no _todo', P, () => {
  const rows = Object.entries(PRICES).filter(([, r]) => r && typeof r === 'object' && 'perImageUsd' in r);
  assert.ok(rows.length >= IMAGE_MODEL_IDS.length + 1, 'the six registry rows and the fixture');
  for (const [key, row] of rows) {
    if (row._fixture) continue;
    assert.equal(typeof row._source, 'string', `${key} has a _source`);
    assert.match(row._source, /fal\.ai|segmind\.com|openai\.com/, `${key} cites the page the figure came from`);
    assert.match(row._source, /2026-12-11/, `${key} says WHEN it was checked — a rate with no date rots silently`);
    assert.match(row._source, /not modelled/i, `${key} says input-image tokens on edits are not modelled (the UI repeats it)`);
    assert.ok(!row._todo, `${key} still carries a _todo — look the rate up, or mark the row _fixture`);
    assert.equal(typeof row.billedCostReturned, 'boolean', `${key} records whether the provider returns the bill`);
    if (IMAGE_MODEL_IDS.includes(key)) {
      assert.equal(row.billedCostReturned, imageCapsFor(key).billedCost, `${key}: billedCostReturned matches the registry's billedCost`);
    }
  }
});

test('GUARD: the examplevendor fixture stays unpriced and marked, and no registry image id points at it', P, () => {
  const row = PRICES[FIXTURE];
  assert.ok(row, `${FIXTURE} exists — it is what keeps the unknown-price path covered`);
  assert.ok('perImageUsd' in row && row.perImageUsd === null, 'unpriced on purpose');
  assert.equal(typeof row._fixture, 'string', 'marked deliberate, not an oversight');
  assert.ok(FIXTURE in est.IMAGE_PRICES, 'IMAGE_PRICES keeps it (it owns a perImageUsd key)');
  for (const id of IMAGE_MODEL_IDS) assert.ok(!id.includes('examplevendor'), `${id} is a REAL model on a fake vendor`);
  assert.match(PRICES._fixtures, /image@examplevendor/, 'the _fixtures note names the image fixture');
});

test('GUARD: IMAGE_PRICES is frozen, holds ONLY perImageUsd rows, and no render row', P, () => {
  assert.ok(Object.isFrozen(est.IMAGE_PRICES), 'a quote table nobody can mutate at run time');
  const keys = Object.keys(est.IMAGE_PRICES);
  assert.deepEqual(keys.sort(), Object.keys(PRICES).filter((k) => PRICES[k] && typeof PRICES[k] === 'object' && Object.hasOwn(PRICES[k], 'perImageUsd')).sort());
  for (const k of keys) {
    assert.ok(!('perSecondUsd' in est.IMAGE_PRICES[k]), `${k} is a render row`);
    assert.ok(!est.IMAGE_PRICES[k].$alias, `${k} is an alias hop`);
  }
  assert.ok(!('voiceMintUsd' in est.IMAGE_PRICES) && !('_note' in est.IMAGE_PRICES), 'no scalars or notes');
});

test('an image model id is never a render backend: estimateRender refuses it by name, not with a TypeError', P, () => {
  const spec = { kling: { jobs: [{ job_id: 'K1', shots: ['S1'] }] }, shots: [{ shot_id: 'S1', duration_s: 5 }] };
  for (const id of [...IMAGE_MODEL_IDS, FIXTURE]) {
    assert.throws(() => est.estimateRender(spec, { backend: id }), /no price table for backend/, id);
  }
});

test('estimator.js still reaches no config: its new static import is the zero-import image-pricing.js', P, () => {
  const src = fs.readFileSync(path.join(HOST_ROOT, 'web/server/lib/estimator.js'), 'utf8');
  assert.match(src, /^import\s*\{[^}]*estimateImageItems[^}]*\}\s*from\s*['"]\.\.\/\.\.\/\.\.\/src\/lib\/image-pricing\.js['"]/m,
    'the engine\'s own rule, imported rather than restated');
  const pricing = fs.readFileSync(path.join(HOST_ROOT, 'src/lib/image-pricing.js'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.ok(!/\bfrom\s+['"]|\bimport\s*[({]|\brequire\s*\(/.test(pricing), 'image-pricing.js keeps ZERO imports');
});
