// "Price not set" for an image: no per-image rate on file (a custom image model). Two things must hold
// at once — it still costs money, and it never reads as free or as $0.
//
// SPEC (A3-2, ux-spec §5.5): variant="image" names the model and the provider in one sentence; the
// default render copy does not change (PlanReview.unknown-price.test.tsx reads it).
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { pageText, wholeText } from '../../test/text';
import { UnknownPriceNote } from './UnknownPriceNote';

describe('UnknownPriceNote', () => {
  it('image: names the model and the provider, says it still costs money, and shows no figure', () => {
    render(<UnknownPriceNote variant="image" model="Custom model (studio/portrait-xl)" provider="fal.ai" />);
    expect(screen.getByText(wholeText(
      'Price not set — this still costs money; there\'s no per-image rate on file for Custom model (studio/portrait-xl) on fal.ai, so there\'s no estimate to show.',
    ))).toBeInTheDocument();
    expect(pageText()).not.toMatch(/\$\s*0/);
    expect(pageText()).not.toMatch(/\bfree\b|per-second|render/i);
  });

  it('a render keeps its own words and its hint', () => {
    render(<UnknownPriceNote hint="Look it up at segmind.com/pricing." />);
    expect(pageText()).toMatch(/Price not set — this render still costs money; the provider does not publish a per-second rate/);
    expect(pageText()).toMatch(/segmind\.com\/pricing/);
  });
});
