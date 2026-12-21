// The line under every paid cast button: how the total in the button is made. The figures are the
// server's (GET image-models, POST …/estimate) — this component only words them, and it must never
// show a number it was not given.
//
// SPEC (A3-2, ux-spec §5.2):
//   · one shape: '4 looks × ≈ $0.053 · GPT Image 2.6 Sunburst on fal.ai' ('1 look' for one)
//   · mixed: '3 views — 2 square × ≈ $0.053 + 1 portrait × ≈ $0.041 · GPT Image 2.6 Sunburst on fal.ai'
//   · disclose which input charges the estimate does not account for
//   · reportsBilled adds '{Provider} reports what each image actually cost — billed amounts replace
//     estimates as they land.'
//   · ' · typ. 35 s' only when a time was measured (typS)
//   · unknown: the image UnknownPriceNote instead of any figure
//   · tnum text-caption text-ink-muted, in a polite live region (it changes as the count changes)
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { pageText, wholeText } from '../../../test/text';
import { CostFormula, type CostFormulaProps } from './CostFormula';

const ESTIMATES = 'The estimate excludes your prompt’s token costs. The provider may charge more.';
const base: CostFormulaProps = {
  items: [{ shape: 'square', count: 4, perUsd: 0.0527 }], noun: 'look',
  modelLabel: 'GPT Image 2.6 Sunburst', providerLabel: 'fal.ai',
};

describe('CostFormula', () => {
  it('one shape: count × price · model on provider', () => {
    render(<CostFormula {...base} />);
    const line = screen.getByText(wholeText('4 looks × ≈ $0.053 · GPT Image 2.6 Sunburst on fal.ai'));
    const region = line.closest('[aria-live="polite"]');
    expect(region, 'in a polite live region').not.toBeNull();
    for (const cls of ['tnum', 'text-caption', 'text-ink-muted']) {
      expect(line.classList.contains(cls) || region!.classList.contains(cls), cls).toBe(true);
    }
  });

  it('one image reads in the singular', () => {
    render(<CostFormula {...base} items={[{ shape: 'square', count: 1, perUsd: 0.0527 }]} />);
    expect(screen.getByText(wholeText('1 look × ≈ $0.053 · GPT Image 2.6 Sunburst on fal.ai'))).toBeInTheDocument();
  });

  it('mixed shapes: each shape with its own price, adding up to the tag', () => {
    render(<CostFormula {...base} noun="view" items={[{ shape: 'square', count: 2, perUsd: 0.0527 }, { shape: 'portrait', count: 1, perUsd: 0.0412 }]} />);
    expect(screen.getByText(wholeText('3 views — 2 square × ≈ $0.053 + 1 portrait × ≈ $0.041 · GPT Image 2.6 Sunburst on fal.ai'))).toBeInTheDocument();
  });

  it('always says the figures are estimates', () => {
    const { rerender } = render(<CostFormula {...base} />);
    expect(screen.getByText(wholeText(ESTIMATES))).toBeInTheDocument();
    rerender(<CostFormula {...base} noun="image" items={[{ shape: 'square', count: 1, perUsd: 0.0414 }]} reportsBilled providerLabel="Segmind" />);
    expect(screen.getByText(wholeText(ESTIMATES))).toBeInTheDocument();
  });

  it.each(['more', 'edit', 'restyle', 'views'] as const)('names both excluded inputs before a %s purchase', (kind) => {
    render(<CostFormula {...base} kind={kind} />);
    expect(screen.getByText(wholeText('The estimate does not measure token costs for your prompt and reference image. The provider may charge more.'))).toBeInTheDocument();
    expect(pageText()).not.toMatch(/slightly/);
  });

  it('says billed amounts will replace estimates only where the provider reports them', () => {
    const { rerender } = render(<CostFormula {...base} />);
    expect(pageText()).not.toMatch(/actually cost/);
    rerender(<CostFormula {...base} providerLabel="Segmind" reportsBilled />);
    expect(screen.getByText(wholeText('Segmind reports what each image actually cost — billed amounts replace estimates as they land.'))).toBeInTheDocument();
  });

  it('gives no time nobody measured', () => {
    const { rerender } = render(<CostFormula {...base} />);
    expect(pageText()).not.toMatch(/typ\./);
    rerender(<CostFormula {...base} typS={35} />);
    expect(screen.getByText(wholeText('4 looks × ≈ $0.053 · GPT Image 2.6 Sunburst on fal.ai · typ. 35 s'))).toBeInTheDocument();
  });

  it('an unknown price is said in words, with no figure at all', () => {
    render(<CostFormula {...base} modelLabel="Custom model (studio/portrait-xl)" items={[{ shape: 'square', count: 4, perUsd: null }]} unknown />);
    expect(screen.getByText(wholeText(
      'Price not set — this still costs money; there\'s no per-image rate on file for Custom model (studio/portrait-xl) on fal.ai, so there\'s no estimate to show.',
    ))).toBeInTheDocument();
    expect(pageText()).not.toMatch(/\$/);
  });

  it('one unpriced shape leaves the whole order without a figure: a partial sum would read as the price', () => {
    render(<CostFormula {...base} noun="view" items={[{ shape: 'square', count: 2, perUsd: 0.0527 }, { shape: 'portrait', count: 1, perUsd: null }]} />);
    expect(pageText()).toMatch(/Price not set/);
    expect(pageText()).not.toMatch(/\$/);
  });
});
