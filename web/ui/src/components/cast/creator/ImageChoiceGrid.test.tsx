// The pictures to choose one from. (One tile's states are in CandidateTile.test.tsx, the keys themselves in
// useGridRadio.test.tsx; here is the group as a whole.)
//
// SPEC (A3-5, ux-spec §7, §8):
//   · one radiogroup over every batch; each batch is a group named by its heading
//   · one tab stop; the arrows walk from batch to batch and step over what did not arrive; selection
//     follows focus
//   · tiles are keyed by image: a focused one keeps the focus while images arrive, batches end and new
//     batches come in above it
import { useState } from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { CastBatchState, CastDraft, CastImageStatus } from '../../../../../shared/api-types';
import { lookBatches } from '../../../lib/cast-tiles';
import { makeCastBatch, makeCastDraft, makeCastImage } from '../../../test/fixtures';
import { ImageChoiceGrid } from './ImageChoiceGrid';

type Batch = [id: string, state: CastBatchState, images: [string, CastImageStatus][]];
const OLD: Batch = ['b001', 'done', [['i001', 'done'], ['i002', 'done'], ['i003', 'refused'], ['i004', 'done']]];
const draftOf = (...batches: Batch[]): CastDraft => makeCastDraft({
  images: batches.flatMap(([batchId, , images]) => images.map(([id, status]) => makeCastImage({ id, batchId, status }))),
  batches: batches.map(([id, state, images]) => makeCastBatch({ id, state, imageIds: images.map(([i]) => i) })),
});

function Grid({ draft, onPick }: { draft: CastDraft; onPick?: (id: string) => void }) {
  const [value, setValue] = useState<string | null>(null);
  return (
    <ImageChoiceGrid
      label="Looks"
      groups={lookBatches(draft).reverse().map((b) => ({ id: b.id, label: `Batch ${b.number} · ${b.title}`, tiles: b.tiles }))}
      value={value}
      onChange={(id) => { setValue(id); onPick?.(id); }}
      actions={{ check: vi.fn(), isChecking: () => false }}
    />
  );
}
const look = (n: number) => screen.getByRole('radio', { name: new RegExp(`^Look ${n},`) });

describe('ImageChoiceGrid', () => {
  it('is one group of choices, with each batch named in it', () => {
    render(<Grid draft={draftOf(OLD, ['b002', 'done', [['i005', 'done'], ['i006', 'done']]])} />);
    const all = screen.getByRole('radiogroup', { name: 'Looks' });
    expect(within(all).getAllByRole('radio').map((r) => r.getAttribute('aria-label'))).toEqual([
      'Look 5, 3D animated, batch 2', 'Look 6, 3D animated, batch 2',
      'Look 1, 3D animated, batch 1', 'Look 2, 3D animated, batch 1', 'Look 4, 3D animated, batch 1',
    ]);
    expect(within(within(all).getByRole('group', { name: 'Batch 1 · 4 looks' })).getAllByRole('radio')).toHaveLength(3);
    expect(within(within(all).getByRole('group', { name: 'Batch 2 · 2 looks' })).getAllByRole('radio')).toHaveLength(2);
  });

  it('is one tab stop, and the arrows choose: across batches, and past what did not arrive', async () => {
    const onPick = vi.fn();
    render(<Grid draft={draftOf(OLD, ['b002', 'done', [['i005', 'done'], ['i006', 'done']]])} onPick={onPick} />);
    await userEvent.tab();
    expect(look(5), 'the first, with nothing chosen').toHaveFocus();
    expect(onPick, 'being reached is not being chosen').not.toHaveBeenCalled();
    await userEvent.keyboard('{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}');
    expect(look(4), 'look 3 was refused').toHaveFocus();
    expect(look(4)).toHaveAttribute('aria-checked', 'true');
    expect(onPick.mock.calls.flat()).toEqual(['i006', 'i001', 'i002', 'i004']);
    await userEvent.keyboard('{Home}');
    expect(screen.getByRole('radio', { checked: true })).toBe(look(5));
    await userEvent.tab();
    expect(document.body).toHaveFocus();
  });

  it('starts a new row at each batch, including after a single look and a refused one', async () => {
    const onPick = vi.fn();
    const middle: Batch = ['b002', 'partial', [['i005', 'refused'], ['i006', 'done']]];
    render(<Grid draft={draftOf(OLD, middle, ['b003', 'done', [['i007', 'done']]])} onPick={onPick} />);
    look(7).focus();
    await userEvent.keyboard('{ArrowDown}');
    expect(look(1), 'the first column skips the refused image').toHaveFocus();
    await userEvent.keyboard('{ArrowUp}');
    expect(look(7)).toHaveFocus();
    await userEvent.keyboard('{ArrowRight}{ArrowDown}');
    expect(look(2), 'the second column starts again in the older batch').toHaveFocus();
    await userEvent.keyboard('{ArrowDown}');
    expect(look(6), 'the second column wraps past the short first batch').toHaveFocus();
    expect(onPick.mock.calls.flat()).toEqual(['i001', 'i007', 'i006', 'i002', 'i006']);
  });

  it('uses the visible columns when a narrow layout wraps within and between batches', async () => {
    render(<Grid draft={draftOf(OLD, ['b002', 'done', [['i005', 'done']]])} />);
    // jsdom has no layout. The first column holds 5, then 1 and the refused 3. The second holds 2 and 4.
    for (const n of [5, 1, 2, 4]) {
      vi.spyOn(look(n), 'getBoundingClientRect').mockReturnValue(new DOMRect([5, 1].includes(n) ? 10 : 160, 0, 130, 130));
    }
    look(5).focus();
    await userEvent.keyboard('{ArrowDown}');
    expect(look(1)).toHaveFocus();
    await userEvent.keyboard('{ArrowRight}{ArrowDown}');
    expect(look(4)).toHaveFocus();
    await userEvent.keyboard('{ArrowDown}');
    expect(look(2)).toHaveFocus();
  });

  it('a focused tile keeps the focus while everything around it changes', () => {
    const drawing: Batch = ['b002', 'running', [['i005', 'submitted'], ['i006', 'submitted']]];
    const view = render(<Grid draft={draftOf(OLD)} />);
    const focused = look(2);
    focused.focus();
    for (const next of [
      draftOf(OLD, drawing), // a new batch above it
      draftOf(OLD, ['b002', 'running', [['i005', 'submitted'], ['i006', 'done']]]), // an image arrives
      draftOf(OLD, ['b002', 'partial', [['i005', 'abandoned'], ['i006', 'done']]]), // the batch ends
    ]) {
      view.rerender(<Grid draft={next} />);
      expect(look(2)).toBe(focused);
      expect(focused).toHaveFocus();
    }
  });

  it('an image that arrives becomes a choice, and takes no focus', () => {
    const view = render(<Grid draft={draftOf(['b001', 'running', [['i001', 'submitted']]])} />);
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
    view.rerender(<Grid draft={draftOf(['b001', 'done', [['i001', 'done']]])} />);
    expect(look(1)).toBeInTheDocument();
    expect(document.body).toHaveFocus();
  });
});
