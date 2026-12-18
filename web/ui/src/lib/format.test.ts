// The money formatters of the cast creator (ux-spec §5.2 rounding, §5.3 running total).
//
// SPEC (A3-1):
//   · usdFine: three decimals below $0.10 (a per-image price and the $0.007 voice mint read honestly,
//     and per-image figures visibly add up to the tag), usd() from $0.10 up; unknown is '—', never $0
//   · castSpendLabel: '$0.15 billed + ≈ $0.21 est.' · '≈ $0.36' · '$0.36' · '≈ $0.21 + unpriced images';
//     no draft yet is 'nothing yet'; an unpriced image never reads as a confident '$0.00'
//   · mayHaveBilledLabel: '≈ $0.11 of that — 1 refused, 1 unconfirmed' — a part of the sum above it, never
//     more on top — or null when nothing is in doubt (nothing refused or unconfirmed, or every one of them
//     has its receipt)
import { describe, expect, it } from 'vitest';
import type { CastTotals } from '../../../shared/api-types';
import { makeCastDraft, makeCastImage } from '../test/fixtures';
import { castSpendLabel, mayHaveBilledLabel, usdFine } from './format';

const totals = (over: Partial<CastTotals> = {}): CastTotals => ({
  billedUsd: 0, estUsd: 0, mayHaveBilledUsd: 0, unpriced: false, submits: 0, counts: { refused: 0, unconfirmed: 0 }, ...over,
});

describe('usdFine', () => {
  it('shows three decimals below ten cents', () => {
    expect(usdFine(0.0527)).toBe('$0.053');
    expect(usdFine(0.0412)).toBe('$0.041');
    expect(usdFine(0.007)).toBe('$0.007');
    expect(usdFine(0.099)).toBe('$0.099');
  });

  it('is the two-decimal price from ten cents up', () => {
    expect(usdFine(0.1)).toBe('$0.10');
    expect(usdFine(0.2108)).toBe('$0.21');
    expect(usdFine(1.5)).toBe('$1.50');
    expect(usdFine(0.0996), 'rounds up to ten cents: never "$0.100"').toBe('$0.10');
  });

  it('never turns an unknown price into a number', () => {
    expect(usdFine(null)).toBe('—');
    expect(usdFine(undefined)).toBe('—');
  });
});

describe('castSpendLabel', () => {
  it('billed and estimated are said apart', () => {
    expect(castSpendLabel(totals({ billedUsd: 0.15, estUsd: 0.2108, submits: 4 }))).toBe('$0.15 billed + ≈ $0.21 est.');
  });

  it('an estimate alone, and a bill alone', () => {
    expect(castSpendLabel(totals({ estUsd: 0.3637, submits: 7 }))).toBe('≈ $0.36');
    expect(castSpendLabel(totals({ billedUsd: 0.36, submits: 7 }))).toBe('$0.36');
  });

  it('preserves positive charges that would round to zero cents, including each part of a mixed total', () => {
    expect(castSpendLabel(totals({ billedUsd: 0.003, submits: 1 }))).toBe('$0.003');
    expect(castSpendLabel(totals({ billedUsd: 0.003, estUsd: 0.004, submits: 2 }))).toBe('$0.003 billed + ≈ $0.004 est.');
    expect(castSpendLabel(totals({ estUsd: 0.0001, submits: 1 }))).toBe('≈ $0.0001');
    expect(castSpendLabel(totals({ billedUsd: 0.005, submits: 1 }))).toBe('$0.01');
  });

  it('an image with no known price is said, never counted as nothing', () => {
    expect(castSpendLabel(totals({ estUsd: 0.2108, unpriced: true, submits: 5 }))).toBe('≈ $0.21 + unpriced images');
    const only = castSpendLabel(totals({ unpriced: true, submits: 2 }));
    expect(only).toMatch(/unpriced/);
    expect(only).not.toMatch(/\$0\.00/);
  });

  it('images that were sent and are known to have cost nothing are $0.00, not "nothing yet"', () => {
    expect(castSpendLabel(totals({ submits: 1 }))).toBe('$0.00');
  });

  it('before anything exists', () => {
    expect(castSpendLabel(null)).toBe('nothing yet');
    expect(castSpendLabel(undefined)).toBe('nothing yet');
    expect(castSpendLabel(totals()), 'a draft whose images were never sent').toBe('nothing yet');
  });
});

describe('mayHaveBilledLabel', () => {
  it('names how much, and why', () => {
    expect(mayHaveBilledLabel(totals({ estUsd: 0.1054, mayHaveBilledUsd: 0.1054, submits: 2, counts: { refused: 1, unconfirmed: 1 } })))
      .toBe('≈ $0.11 of that — 1 refused, 1 unconfirmed');
    expect(mayHaveBilledLabel(totals({ estUsd: 0.0527, mayHaveBilledUsd: 0.0527, submits: 1, counts: { refused: 1, unconfirmed: 0 } })))
      .toBe('≈ $0.05 of that — 1 refused');
  });

  it('shows a sub-cent amount that may have been billed with the same precision as the total', () => {
    const sum = totals({ estUsd: 0.003, mayHaveBilledUsd: 0.003, submits: 1, counts: { refused: 0, unconfirmed: 1 } });
    expect([castSpendLabel(sum), mayHaveBilledLabel(sum)]).toEqual(['≈ $0.003', '≈ $0.003 of that — 1 unconfirmed']);
  });

  it('is a part of what was spent, as the engine adds it up', () => {
    const images = [1, 2, 3].map((n) => makeCastImage({ id: `i00${n}`, status: n === 1 ? 'done' : 'refused' }));
    const sum = makeCastDraft({ images }).totals; // the engine's own ledgerTotals
    expect([castSpendLabel(sum), mayHaveBilledLabel(sum)]).toEqual(['≈ $0.16', '≈ $0.11 of that — 2 refused']);
    const unpriced = makeCastDraft({ images: images.map((i) => ({ ...i, provenance: { ...i.provenance, estUsd: null } })) }).totals;
    expect([castSpendLabel(unpriced), mayHaveBilledLabel(unpriced)]).toEqual(['unpriced images', 'part of that, rate not on file — 2 refused']);
  });

  it('is absent when nothing is refused or unconfirmed', () => {
    expect(mayHaveBilledLabel(totals({ estUsd: 0.2108, submits: 4 }))).toBeNull();
    expect(mayHaveBilledLabel(null)).toBeNull();
  });

  it('refused images with no known price are never "≈ $0.00"', () => {
    expect(mayHaveBilledLabel(totals({ unpriced: true, submits: 2, counts: { refused: 2, unconfirmed: 0 } }))).toBe('part of that, rate not on file — 2 refused');
  });

  it('a figure that leaves unpriced images out says so', () => {
    expect(mayHaveBilledLabel(totals({ estUsd: 0.0527, mayHaveBilledUsd: 0.0527, unpriced: true, submits: 2, counts: { refused: 1, unconfirmed: 1 } })))
      .toBe('≈ $0.05 of that, unpriced images not counted — 1 refused, 1 unconfirmed');
  });

  it('a refused image whose receipt arrived is in the billed figure, not in doubt', () => {
    expect(mayHaveBilledLabel(totals({ billedUsd: 0.0555, submits: 1, counts: { refused: 1, unconfirmed: 0 } }))).toBeNull();
  });
});
