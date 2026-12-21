// The model rows: what each one costs, in the server's figures, and which can be picked.
//
// SPEC (A3-4, ux-spec §5.2): prices through usdFine ('≈ $0.053 square · ≈ $0.041 portrait'); one nobody
// priced is 'rate not on file', never $0 · Recommended is the response's flag · Lowest price is computed,
// and names nobody when it would not be plainly true · a row that cannot run is disabled and says why
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { CastImageModelsResponse } from '../../../../../shared/api-types';
import { CAST_IMAGE_MODELS } from '../../../test/fixtures';
import { pageText } from '../../../test/text';
import { lowestPriceId, modelOptions, replacementFor, type ModelOption } from './model-options';
import { ModelRadioList } from './ModelRadioList';

const onFal = (models = CAST_IMAGE_MODELS) => modelOptions(models).filter((o) => o.provider === 'fal');
const mount = (options: ModelOption[], value = 'gpt-image-2.6-sunburst@fal') => {
  const onChange = vi.fn();
  render(<ModelRadioList options={options} value={value} onChange={onChange} />);
  return onChange;
};
const row = (name: RegExp) => screen.getByRole('radio', { name });
const withPill = (pill: string) => screen.getAllByRole('radio').filter((r) => within(r).queryByText(pill)).map((r) => r.textContent);
const priced = (id: string, square: number | null, portrait: number | null, over: Partial<ModelOption> = {}): ModelOption => ({
  ...onFal()[0]!, id, model: id, label: id, recommended: false, prices: { square, portrait }, ...over,
});

describe('ModelRadioList', () => {
  it('a row per model, with what each shape costs, to the tenth of a cent', async () => {
    const onChange = mount(onFal());
    expect(within(screen.getByRole('radiogroup', { name: 'Image model' })).getAllByRole('radio')).toHaveLength(3);
    expect(row(/sunburst/i)).toHaveTextContent('≈ $0.053 square · ≈ $0.041 portrait');
    expect(row(/sunburst/i)).toHaveAttribute('aria-checked', 'true');
    expect(row(/nano banana 3/i)).toHaveTextContent('≈ $0.041 square · ≈ $0.041 portrait');
    await userEvent.click(row(/nano banana 3/i));
    expect(onChange).toHaveBeenCalledWith('nano-banana-3@fal');
    row(/sunburst/i).focus();
    await userEvent.keyboard('{ArrowDown}');
    expect(onChange).toHaveBeenLastCalledWith('gpt-image-2.6-flare@fal');
  });

  it('a price nobody knows is said, whole or by the shape — never $0', () => {
    mount([priced('a', null, null, { prices: null }), priced('b', null, null), priced('c', 0.05, null)], 'a');
    expect(row(/^a/)).toHaveTextContent('rate not on file');
    expect(row(/^b/)).toHaveTextContent('rate not on file');
    expect(row(/^c/)).toHaveTextContent('≈ $0.050 square · portrait: rate not on file');
    expect(pageText()).not.toContain('$0 ');
    expect(pageText()).not.toMatch(/\$0(\.0+)?(?![\d.])/);
    expect(withPill('Lowest price'), 'nothing to compare').toEqual([]);
  });

  it('Recommended is whichever the server flags', () => {
    mount(onFal({ ...CAST_IMAGE_MODELS, models: CAST_IMAGE_MODELS.models.map((m) => ({ ...m, recommended: m.model === 'nano-banana-3' })) }));
    expect(withPill('Recommended')).toEqual([expect.stringContaining('Nano Banana 3')]);
  });

  it('Lowest price is worked out from the figures on the rows', () => {
    mount(onFal());
    expect(withPill('Lowest price')).toEqual([expect.stringContaining('Nano Banana 3')]);
    expect(withPill('Recommended')).toEqual([expect.stringContaining('Sunburst')]);
  });

  it('…and is nobody\'s when it would not be plainly true', () => {
    expect(lowestPriceId([priced('a', 0.04, 0.04), priced('b', 0.05, 0.05)])).toBe('a');
    expect(lowestPriceId([priced('a', 0.0501, 0.04), priced('b', 0.0502, 0.05)]), 'both print $0.050').toBeNull();
    expect(lowestPriceId([priced('a', 0.04, 0.06), priced('b', 0.05, 0.05)]), 'dearer per portrait').toBeNull();
    expect(lowestPriceId([priced('a', null, null), priced('b', 0.05, 0.05)]), 'unknown is not low').toBeNull();
    expect(lowestPriceId([priced('a', 0.01, 0.01, { available: false }), priced('b', 0.04, 0.04), priced('c', 0.05, 0.05)]), 'of those that can be picked').toBe('b');
  });

  it('a row with no key cannot be picked, and says which key', async () => {
    const onChange = mount(modelOptions(CAST_IMAGE_MODELS).filter((o) => o.model === 'gpt-image-2.6-sunburst'));
    const [fal, segmind] = screen.getAllByRole('radio');
    expect(fal).toBeEnabled();
    expect(segmind).toBeDisabled();
    expect(segmind).toHaveTextContent('No Segmind key — add one in Settings.');
    await userEvent.click(segmind!);
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('the person\'s own endpoint', () => {
  const own = (over: Partial<NonNullable<CastImageModelsResponse['custom']>> = {}): CastImageModelsResponse => ({
    ...CAST_IMAGE_MODELS,
    custom: {
      family: 'gpt-image', t2i: 'my/endpoint', edit: null, ready: true, error: null,
      models: (['fal', 'segmind'] as const).map((p) => ({ id: `custom@${p}`, provider: p, providerLabel: p === 'fal' ? 'fal.ai' : 'Segmind', prices: null, available: p === 'fal' })),
      ...over,
    },
  });

  it('is a row of its own, named after the endpoint and without a price', () => {
    mount(onFal(own()));
    expect(row(/custom model \(my\/endpoint\)/i)).toBeEnabled();
    expect(row(/custom model/i)).toHaveTextContent('rate not on file');
  });

  it('with settings that do not add up, says what is wrong with them', () => {
    mount(onFal(own({ ready: false, error: 'A custom image model needs IMAGE_CUSTOM_T2I' })));
    expect(row(/custom model/i)).toBeDisabled();
    expect(row(/custom model/i)).toHaveTextContent('A custom image model needs IMAGE_CUSTOM_T2I');
  });

  it('is never tried at the other provider: the endpoint is the first one\'s', () => {
    const swap = replacementFor(own(), 'custom@segmind');
    expect(swap?.to.id).toBe('gpt-image-2.6-sunburst@fal');
    expect(swap?.said).toBe("Custom model (my/endpoint) isn't available right now — switched to GPT Image 2.6 Sunburst on fal.ai. Earlier looks are unaffected.");
  });
});
