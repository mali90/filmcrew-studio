// The per-image estimator for cast creation. Pure, zero imports: the price TABLE is injected (the
// web server passes web/server/lib/prices.json; the standalone CLIs pass {} and so quote "unknown"),
// which keeps this file importable from anywhere without pulling config or the server's files in.
//
// The one rule that matters for money: an unknown price is NEVER 0. A missing table, a missing or
// unpriced row, a missing shape, and every custom@* model all answer `null` with `unknownPrice:
// true`, so no button can show "≈ $0.00" for something that bills. Totals round UP at the 4th
// decimal: an estimate may over-quote by a fraction of a cent, never under-quote.

// Totals are summed in integer units of 1e-8 USD. Floating-point sums carry noise (0.0527 × 4 is
// 0.21080000000000002), and rounding THAT up would over-quote a whole 1e-4 on every clean total;
// summing integers keeps the round-up for real fractions (0.05271 × 3 → 0.1582) and only for those.
const UNIT = 1e8;
const STEP = 1e4; // units per 1e-4 USD — the rounding step of every total

/** A table rate is usable only as a finite, positive number; anything else (0 included) is unknown. */
const rate = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);

/** A recorded dollar figure (an estimate or a bill): a finite number ≥ 0. Anything else is unknown. */
export const isUsd = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/** Sum dollar figures exactly (in 1e-8 USD units): 0.04 + 0.041 is 0.081, not 0.08100000000000002.
 *  The caller filters with isUsd first and decides what an empty list means. */
export const sumUsd = (values) => values.reduce((s, v) => s + Math.round(v * UNIT), 0) / UNIT;

/**
 * Estimate a batch of images, one figure per image.
 * @param {Record<string, {perImageUsd?:Record<string,number>|null, perInputImageUsd?:number|null}>|null|undefined} priceTable
 * @param {string} modelId  a compound image model id, e.g. 'gpt-image-2.6-sunburst@fal'
 * @param {{shape:string, inputs?:string[]}[]} items
 * @returns {{perImage:(number|null)[], totalUsd:number|null, unknownPrice?:true}}
 */
export function estimateImageItems(priceTable, modelId, items) {
  const list = Array.isArray(items) ? items : [];
  // A custom endpoint is unknown by definition, even if someone put a row under its id: the row
  // cannot know which model IMAGE_CUSTOM_T2I points at today.
  const custom = typeof modelId === 'string' && modelId.startsWith('custom@');
  // Own-property lookups only, so an id like '__proto__' can never read a prototype as a price row.
  const row = !custom && priceTable && typeof priceTable === 'object' && typeof modelId === 'string'
    && Object.hasOwn(priceTable, modelId) ? priceTable[modelId] : null;
  const perShape = row && typeof row.perImageUsd === 'object' && row.perImageUsd ? row.perImageUsd : null;

  // An optional allowance based on sampled requests, not a meter for actual input tokens.
  const allowance = row && Object.hasOwn(row, 'perInputImageUsd') ? row.perInputImageUsd : null;
  const perImage = list.map((item) => {
    const shape = item?.shape;
    const output = perShape && typeof shape === 'string' && Object.hasOwn(perShape, shape) ? rate(perShape[shape]) : null;
    if (output === null || allowance == null || !Array.isArray(item.inputs) || !item.inputs.length) return output;
    return rate(allowance) === null ? null : sumUsd([output, allowance * item.inputs.length]);
  });

  if (!perShape || perImage.some((v) => v === null)) return { perImage, totalUsd: null, unknownPrice: true };

  const units = perImage.reduce((sum, v) => sum + Math.round(v * UNIT), 0);
  const totalUsd = Math.ceil(units / STEP) / (UNIT / STEP);
  return { perImage, totalUsd };
}
