// The rail's one-row stand-in on a narrow screen: the same image rule and the same money words as the
// rail, because a smaller window must not hide what something cost.
//
// SPEC (A3-3): avatar (the API's url, else 'No look yet') · name · style · spent, plus what may have
// been billed when an image was refused or is unconfirmed.
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { CastDraft } from '../../../../../shared/api-types';
import { makeCastDraft, makeCastImage } from '../../../test/fixtures';
import { pageText } from '../../../test/text';
import { RailSummary } from './RailSummary';

const mount = (draft: CastDraft | null) => render(<RailSummary draft={draft} brief={draft?.brief ?? { name: '', style: 'anime' }} />);
const chosen = (over: Partial<CastDraft> = {}) => makeCastDraft({ selection: { hero: 'i002', views: [], descriptions: {} }, ...over });

describe('RailSummary', () => {
  it('a revision for a manual edit alone does not imply an LLM purchase', () => {
    mount(makeCastDraft({ profileVersion: 'f'.repeat(64), hasProfileDraft: false }));
    expect(pageText()).toContain('≈ $0.11');
    expect(pageText()).not.toContain('LLM cost separate');
  });

  it('separates the LLM cost from image spend when a numbered profile exists', () => {
    const profileVersion = 'a'.repeat(64);
    const draft = makeCastDraft({ profileVersion, hasProfileDraft: true });
    const first = mount({ ...draft, images: [], totals: { ...draft.totals, submits: 0, estUsd: 0 } });
    expect(pageText()).toContain('No image spend');
    expect(pageText()).toContain('LLM cost separate');
    expect(pageText()).not.toContain('nothing yet');
    first.unmount();
    mount(draft);
    expect(pageText()).toContain('≈ $0.11');
    expect(pageText()).toContain('LLM cost separate');
  });

  it('shows the look, the name, the style and the spend', () => {
    const { container } = mount(chosen());
    expect(container.querySelector('img')).toHaveAttribute('src', makeCastImage({ id: 'i002' }).url!);
    expect(screen.getByText('Bea')).toBeInTheDocument();
    expect(screen.getByText('3D animated')).toBeInTheDocument();
    expect(screen.getByText('spent so far: ≈ $0.11')).toBeInTheDocument();
    expect(pageText()).not.toMatch(/may have billed/);
  });

  it('a look without a url, and a character without a draft, are No look yet', () => {
    const first = mount(chosen({ images: [makeCastImage({ id: 'i002', url: null })] }));
    expect(first.container.querySelector('img')).toBeNull();
    expect(screen.getByText('No look yet')).toBeInTheDocument();
    first.unmount();

    mount(null);
    expect(screen.getByText('No look yet')).toBeInTheDocument();
    expect(screen.getByText('New character')).toBeInTheDocument();
    expect(screen.getByText('spent so far: nothing yet')).toBeInTheDocument();
  });

  it('an unknown price is said, and so is what may have been billed', () => {
    mount(makeCastDraft({ totals: { ...makeCastDraft().totals, estUsd: 0, unpriced: true, counts: { refused: 2, unconfirmed: 0 } } }));
    expect(screen.getByText('spent so far: unpriced images')).toBeInTheDocument();
    expect(screen.getByText('may have billed: part of that, rate not on file — 2 refused')).toBeInTheDocument();
    expect(pageText()).not.toMatch(/\$0/);
  });
});
