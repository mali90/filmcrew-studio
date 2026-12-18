// The folded-away controls of a batch: model, provider, looks per batch.
//
// SPEC (A3-4, ux-spec §3.7, §5.2, §6): Options is a disclosure, closed at first · a provider with no key is
// a disabled segment that says so · a chosen model that cannot run here is replaced at once — the same
// model at the other provider, or else the default — and a status line says it, open or not · it is asked
// for once, however the change is received · changing the provider keeps the model · 1 | 2 | 4 looks, kept
// in this browser ('kva-cast-looks-count', default 4)
import { useState } from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CastImageModelsResponse } from '../../../../../shared/api-types';
import { CAST_IMAGE_MODELS } from '../../../test/fixtures';
import { installStorage } from '../../../test/storage';
import { readLooksCount, writeLooksCount } from './creator-storage';
import { CreatorOptions } from './CreatorOptions';

const SUNBURST = 'gpt-image-2.6-sunburst';
const keyed = (keys: { fal: boolean; segmind: boolean }, over: Partial<CastImageModelsResponse> = {}): CastImageModelsResponse => ({
  ...CAST_IMAGE_MODELS, keys, models: CAST_IMAGE_MODELS.models.map((m) => ({ ...m, available: keys[m.provider] })), ...over,
});
const BOTH = keyed({ fal: true, segmind: true });

function mount(models: CastImageModelsResponse, start: string, { stubborn = false } = {}) {
  const onModel = vi.fn<(id: string) => void>();
  function Harness() {
    const [model, setModel] = useState(start);
    const [count, setCount] = useState(readLooksCount);
    const [, again] = useState(0);
    return (
      <>
        <p data-testid="model">{model}</p>
        <CreatorOptions models={models} model={model} onModel={(id) => { onModel(id); if (!stubborn) setModel(id); }} count={count} onCount={(n) => { writeLooksCount(n); setCount(n); }} />
        <button type="button" onClick={() => again((n) => n + 1)}>render again</button>
      </>
    );
  }
  render(<Harness />);
  return onModel;
}
const model = () => screen.getByTestId('model').textContent;
const open = () => userEvent.click(screen.getByRole('button', { name: 'Options' }));
const provider = (name: string) => within(screen.getByRole('radiogroup', { name: 'Provider' })).getByRole('radio', { name });
const looks = (n: string) => within(screen.getByRole('radiogroup', { name: 'Looks per batch' })).getByRole('radio', { name: n });

let restoreStorage: () => void;
beforeEach(() => { restoreStorage = installStorage(); });
afterEach(() => restoreStorage());

describe('CreatorOptions', () => {
  it('is closed until asked for', async () => {
    mount(BOTH, `${SUNBURST}@fal`);
    const button = screen.getByRole('button', { name: 'Options' });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument();
    await open();
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(document.getElementById(button.getAttribute('aria-controls')!)).toContainElement(screen.getByRole('radiogroup', { name: 'Image model' }));
  });

  it('changing the provider keeps the model, and the rows show that provider\'s prices', async () => {
    mount(BOTH, `${SUNBURST}@fal`);
    await open();
    expect(screen.getByRole('radio', { name: /sunburst/i })).toHaveTextContent('≈ $0.053 square');
    await userEvent.click(provider('Segmind'));
    expect(model()).toBe(`${SUNBURST}@segmind`);
    expect(screen.getByRole('radio', { name: /sunburst/i })).toHaveTextContent('≈ $0.056 square · ≈ $0.043 portrait');
    await userEvent.click(screen.getByRole('radio', { name: /nano banana 3/i }));
    expect(model()).toBe('nano-banana-3@segmind');
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });

  it('a provider with no key is off, and says which key is missing', async () => {
    const onModel = mount(keyed({ fal: true, segmind: false }), `${SUNBURST}@fal`);
    await open();
    expect(provider('Segmind')).toBeDisabled();
    expect(screen.getByText('No Segmind key — add one in Settings.')).toBeInTheDocument();
    await userEvent.click(provider('Segmind'));
    expect(onModel).not.toHaveBeenCalled();
  });

  it('a model whose provider has no key moves to the other one, said without opening anything', async () => {
    const onModel = mount(keyed({ fal: false, segmind: true }), `${SUNBURST}@fal`);
    expect(model()).toBe(`${SUNBURST}@segmind`);
    expect(onModel).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status')).toHaveTextContent('GPT Image 2.6 Sunburst needs a fal.ai key — switched to GPT Image 2.6 Sunburst on Segmind.');
    await open();
    await userEvent.click(screen.getByRole('radio', { name: /flare/i }));
    expect(screen.getByRole('status'), 'the person has chosen since').toBeEmptyDOMElement();
  });

  it('a model this install does not know gives way to the default', () => {
    mount(keyed({ fal: true, segmind: true }, { default: 'nano-banana-3@segmind' }), 'gone-model@fal');
    expect(model()).toBe('nano-banana-3@segmind');
    expect(screen.getByRole('status')).toHaveTextContent("gone-model@fal isn't available right now — switched to Nano Banana 3 on Segmind. Earlier looks are unaffected.");
  });

  it('a change that is not taken is not asked for again and again', async () => {
    const onModel = mount(keyed({ fal: false, segmind: true }), `${SUNBURST}@fal`, { stubborn: true });
    await userEvent.click(screen.getByRole('button', { name: 'render again' }));
    await open();
    expect(onModel).toHaveBeenCalledTimes(1);
  });

  it('with no key at all there is nothing to switch to', () => {
    const onModel = mount(keyed({ fal: false, segmind: false }), `${SUNBURST}@fal`);
    expect(onModel).not.toHaveBeenCalled();
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  });

  it('looks per batch: 4 unless this browser remembers 1 or 2', async () => {
    mount(BOTH, `${SUNBURST}@fal`);
    await open();
    expect(screen.getByRole('radiogroup', { name: 'Looks per batch' })).toHaveTextContent(/^124$/);
    expect(looks('4')).toHaveAttribute('aria-checked', 'true');
    await userEvent.click(looks('2'));
    expect(looks('2')).toHaveAttribute('aria-checked', 'true');
    expect(localStorage.getItem('kva-cast-looks-count')).toBe('2');
    expect(readLooksCount()).toBe(2);
    for (const damaged of ['3', '8', '-1', 'two', '']) {
      localStorage.setItem('kva-cast-looks-count', damaged);
      expect(readLooksCount(), `"${damaged}" was never offered`).toBe(4);
    }
  });
});

it('offers just model and provider for a single edit or a batch of views', async () => {
  const onModel = vi.fn();
  render(<CreatorOptions models={BOTH} model={BOTH.default} onModel={onModel} />);
  await userEvent.click(screen.getByRole('button', { name: 'Options' }));
  expect(screen.queryByText(/looks per batch/i)).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole('radio', { name: 'Segmind' }));
  expect(onModel).toHaveBeenCalledWith('gpt-image-2.6-sunburst@segmind');
});
