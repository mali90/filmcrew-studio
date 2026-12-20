// One look, in each of its seven states. (What its buttons send is in LookStep.test.tsx; which state an
// image is in, and its figures, are in lib/cast-tiles.test.ts.)
//
// SPEC (A3-5, ux-spec §3.7, §5.4, §7):
//   · an image that arrived is a radio named "Look 3, 3D animated, batch 2", with its cost as description;
//     nothing else is a radio
//   · refused: who refused, why, and that it may still bill · failed: the error, and a priced 'Try again'
//     beside the well, never inside another control · unknown: that it may have been billed, and a free
//     'Check again' only where there is something to ask about · cancelled: nothing billed
//   · nothing on a tile asks for anything by itself but a price
//   · the tile that has the keyboard's place keeps it when its button goes away
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CastBatch, CastImage } from '../../../../../shared/api-types';
import { lookBatches } from '../../../lib/cast-tiles';
import { changesIn, estimatesIn, recordRequests } from '../../../test/cast';
import { CAST_DRAFT_ID as D, makeCastBatch, makeCastDraft, makeCastImage } from '../../../test/fixtures';
import { installStorage, PAID_CONFIRMED } from '../../../test/storage';
import { CandidateTile, type CandidateTileProps } from './CandidateTile';
import type { DraftTerms } from './PaidOrder';

const TERMS: DraftTerms = { draftId: D, saved: true, updatedAt: '2026-12-12T10:00:00.000Z', batches: [], blocked: null, modelLabel: 'GPT Image 2.6 Sunburst', providerLabel: 'fal.ai' };
const unsent = { ...makeCastImage().provenance, submits: 0, requestId: null };
const first = [makeCastImage({ id: 'i001' }), makeCastImage({ id: 'i002' })];

/** The tile of look 3, which came with the second batch. */
const tileOf = (image: Partial<CastImage>, batch: Partial<CastBatch> = {}, more: CastBatch[] = []) => lookBatches(makeCastDraft({
  images: [...first, makeCastImage({ id: 'i003', batchId: 'b002', ...image })],
  batches: [makeCastBatch(), makeCastBatch({ id: 'b002', imageIds: ['i003'], ...batch }), ...more],
}))[1]!.tiles[0]!;

function mount(tile: CandidateTileProps['tile'], over: Partial<CandidateTileProps> = {}) {
  const onCheck = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const radio = { role: 'radio' as const, 'aria-checked': false, tabIndex: 0, ref: () => {}, onClick: vi.fn(), onKeyDown: () => {} };
  const ui = (t: typeof tile, props: Partial<CandidateTileProps> = {}) => (
    <QueryClientProvider client={client}><CandidateTile tile={t} radio={radio} terms={TERMS} onCheck={onCheck} checking={false} {...over} {...props} /></QueryClientProvider>
  );
  const view = render(ui(tile));
  return { onCheck, radio, container: view.container, change: (t: typeof tile, props?: Partial<CandidateTileProps>) => view.rerender(ui(t, props)) };
}
const says = (text: string | RegExp) => expect(screen.getByRole('group', { name: 'Look 3' })).toHaveTextContent(text);

let restoreStorage: () => void;
beforeEach(() => { restoreStorage = installStorage(PAID_CONFIRMED); });
afterEach(() => restoreStorage());

describe('CandidateTile — an image that arrived', () => {
  it('is a radio with its whole name, its cost and the API\'s own picture', async () => {
    const { radio } = mount(tileOf({}));
    const option = screen.getByRole('radio', { name: 'Look 3, 3D animated, batch 2' });
    expect(option).toHaveAccessibleDescription('≈ $0.053');
    expect(option.querySelector('img')).toHaveAttribute('src', makeCastImage({ id: 'i003' }).url!);
    expect(within(option).queryByRole('button')).not.toBeInTheDocument();
    await userEvent.click(option);
    expect(radio.onClick).toHaveBeenCalledTimes(1);
  });

  it('one whose file is gone is no choice', () => {
    mount(tileOf({ url: null }));
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
    says('its file is not in the draft folder any more');
  });
});

describe('CandidateTile — every other state', () => {
  const states: [string, Partial<CastImage>, Partial<CastBatch>, string][] = [
    ['queued', { status: 'pending', provenance: unsent }, { state: 'queued' }, 'Queued'],
    ['drawing', { status: 'submitted' }, { state: 'running' }, 'Drawing look 3…'],
    ['refused', { status: 'refused', error: { kind: 'refused', message: 'content_policy_violation: violence' } }, { state: 'failed' },
      "GPT Image 2.6 Sunburst on fal.ai refused this image — reason: violence. It may still bill — the provider doesn't say."],
    ['failed', { status: 'failed', provenance: unsent, error: { kind: 'validation', message: 'image_size is invalid' } }, { state: 'failed' },
      'fal.ai rejected this request — image_size is invalid. We never retry on our own.'],
    ['unknown', { status: 'abandoned', error: { kind: 'ambiguous', message: 'no answer' } }, { state: 'failed' },
      'Outcome unknown — fal.ai may have accepted this request, so it may have been billed. Check again fetches the result; it never sends a new request.'],
    ['cancelled', { status: 'not-sent', provenance: unsent }, { state: 'cancelled' }, 'Cancelled before sending — nothing billed.'],
    ['stopped', { status: 'not-sent', provenance: unsent }, { state: 'failed' }, 'Stopped before sending — nothing billed.'],
  ];
  it.each(states)('%s: says so, and is no radio', async (_state, image, batch, copy) => {
    const seen = recordRequests();
    mount(tileOf(image, batch));
    says(copy);
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
    await act(() => new Promise((r) => { setTimeout(r, 50); }));
    expect(changesIn(seen), 'nothing is sent for it').toEqual([]);
  });

  it('a refusal without a readable reason gives none', () => {
    mount(tileOf({ status: 'refused', error: { kind: 'refused', message: 'content_policy_violation' } }, { state: 'failed' }));
    says("refused this image. It may still bill — the provider doesn't say.");
    expect(screen.queryByRole('button'), 'nor a way to buy the same refusal again').not.toBeInTheDocument();
  });

  it('what was never sent, or was turned down, carries no figure', () => {
    const { change } = mount(tileOf({ status: 'not-sent', provenance: unsent }, { state: 'cancelled' }));
    says(/^((?!\$).)*$/);
    change(tileOf({ status: 'refused', error: { kind: 'refused', message: 'x' } }, { state: 'failed' }));
    says('≈ $0.053');
  });
});

describe('CandidateTile — Try again', () => {
  const failed = (batch: Partial<CastBatch> = {}, image: Partial<CastImage> = {}) => tileOf({ status: 'failed', provenance: unsent, error: { kind: 'validation', message: 'bad size' }, ...image }, { state: 'failed', ...batch });

  it('is a purchase: priced by the server, with the sum under it, beside the tile and in nothing else', async () => {
    const seen = recordRequests();
    mount(failed({ kind: 'more', parentId: 'i001' }, { parentId: 'i001' }));
    const button = screen.getByRole('button', { name: /^try again\b/i });
    expect(button, 'not before it has a price').toBeDisabled();
    await waitFor(() => expect(button).toBeEnabled());
    expect(button).toHaveTextContent('≈ $0.05');
    expect(button).toHaveAccessibleName(/with current settings/i);
    says('Uses the current brief, style and model.');
    expect(button.parentElement!.closest('button, [role="radio"]')).toBeNull();
    says('1 look × ≈ $0.053 · GPT Image 2.6 Sunburst on fal.ai');
    expect(estimatesIn(seen).map((r) => r.json)).toEqual([{ kind: 'more', imageId: 'i001', count: 1 }]);
  });

  it('is not there where nothing can be ordered', () => {
    const { change } = mount(failed(), { terms: null });
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    change(failed({ kind: 'restyle' }), { terms: TERMS });
    expect(screen.queryByRole('button'), 'nor for an order this page cannot make').not.toBeInTheDocument();
  });
});

describe('CandidateTile — Check again', () => {
  const lost = (over: Partial<CastImage> = {}, checks: CastBatch[] = []) => tileOf({ status: 'abandoned', error: { kind: 'transient', message: 'timed out' }, ...over }, { state: 'failed' }, checks);
  const check = (state: CastBatch['state']) => [makeCastBatch({ id: 'b003', kind: 'retrieve', state, imageIds: ['i003'], estUsd: 0 })];
  const STILL = 'Still no answer from fal.ai. Check again later — or redraw, which is a new paid request.';

  it('is free, and asks about the batch the image was ordered in', async () => {
    const { onCheck, container } = mount(lost());
    const button = screen.getByRole('button', { name: 'Check again' });
    expect(button).not.toHaveTextContent('$');
    expect(container).not.toHaveTextContent('Still no answer');
    await userEvent.click(button);
    expect(onCheck.mock.calls).toEqual([['b002']]);
  });

  it('is busy while it is being checked, and says when that came to nothing', () => {
    const { change } = mount(lost({}, check('running')), { checking: true });
    expect(screen.getByRole('button', { name: 'Checking…' })).toBeDisabled();
    change(lost({}, check('failed')), { checking: false });
    says(STILL);
    expect(screen.getByRole('button', { name: 'Check again' }), 'it can be asked again').toBeEnabled();
  });

  it.each([
    ['an ambiguous submit', { status: 'failed', provenance: { ...makeCastImage().provenance, requestId: null }, error: { kind: 'ambiguous', message: 'reset' } }],
    ['an accepted one without an id', { provenance: { ...makeCastImage().provenance, requestId: null } }],
  ] as [string, Partial<CastImage>][])('is not offered for %s: there is nothing to ask about — nor is buying it again', (_what, image) => {
    mount(lost(image));
    says('Outcome unknown');
    says('it may have been billed');
    says(STILL);
    says('look for it in your fal.ai dashboard');
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('the keyboard\'s place goes from the button to the picture it fetched — or stays on the tile', () => {
    const { change } = mount(lost());
    screen.getByRole('button', { name: 'Check again' }).focus();
    change(lost({}, check('running')), { checking: true });
    change(tileOf({}));
    expect(screen.getByRole('radio', { name: /^Look 3/ })).toHaveFocus();

    change(lost());
    screen.getByRole('button', { name: 'Check again' }).focus();
    change(tileOf({ status: 'failed', error: { kind: 'validation', message: 'gone' } }, { state: 'failed' }));
    expect(screen.getByRole('button', { name: /^try again/i }), 'never on a button that spends').not.toHaveFocus();
    expect(screen.getByRole('group', { name: 'Look 3' })).toHaveFocus();
  });

  it('someone who is elsewhere is left there', () => {
    const { change } = mount(lost());
    screen.getByRole('button', { name: 'Check again' }).focus();
    (document.activeElement as HTMLElement).blur();
    change(tileOf({}));
    expect(document.body).toHaveFocus();
  });
});
