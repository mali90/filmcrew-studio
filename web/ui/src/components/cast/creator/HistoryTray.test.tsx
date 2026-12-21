// Every look before the current batch, folded away.
//
// SPEC (A3-5, ux-spec §3.2, §7):
//   · 'Earlier looks · n' counts the images that arrived; closed at first, with aria-expanded/-controls
//   · each batch is a group named "Batch 2 · More like look 2 · 4 images · ≈ $0.21 · 12m ago"; every image
//     in it can be chosen
//   · what did not arrive is said, and a paid image that can still be fetched can be fetched from here
//   · a batch that ended while the person was away is 'New'
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { lookBatches } from '../../../lib/cast-tiles';
import { makeCastBatch, makeCastDraft, makeCastImage } from '../../../test/fixtures';
import { HistoryTray, type HistoryTrayProps } from './HistoryTray';

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const looks = (batchId: string, ...ids: string[]) => ids.map((id) => makeCastImage({ id, batchId }));
const DRAFT = makeCastDraft({
  images: [
    ...looks('b001', 'i001', 'i002'), makeCastImage({ id: 'i003', batchId: 'b001', status: 'abandoned', error: { kind: 'transient', message: 'timed out' } }),
    makeCastImage({ id: 'i004', batchId: 'b001', status: 'refused', error: { kind: 'refused', message: 'x' } }),
    ...looks('b002', 'i005', 'i006', 'i007', 'i008'),
  ],
  batches: [makeCastBatch({ id: 'b001', state: 'partial', endedAt: ago(185) }), makeCastBatch({ id: 'b002', kind: 'more', parentId: 'i002', endedAt: ago(12) })],
});

function mount(over: Partial<HistoryTrayProps> = {}) {
  const onChange = vi.fn();
  const check = vi.fn();
  const props: HistoryTrayProps = {
    batches: lookBatches(DRAFT).reverse(), value: null, onChange, isNew: () => false,
    actions: { check, isChecking: () => false, problemWith: () => null }, ...over,
  };
  const view = render(<HistoryTray {...props} />);
  return { onChange, check, container: view.container };
}
const toggle = () => screen.getByRole('button', { name: /^Earlier looks/ });

describe('HistoryTray', () => {
  it('is closed at first, and says how much is in it', async () => {
    mount();
    expect(toggle()).toHaveTextContent('Earlier looks · 6');
    expect(toggle()).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('radio')).not.toBeInTheDocument();
    await userEvent.click(toggle());
    expect(toggle()).toHaveAttribute('aria-expanded', 'true');
    const panel = document.getElementById(toggle().getAttribute('aria-controls')!)!;
    expect(within(panel).getAllByRole('radio')).toHaveLength(6);
    await userEvent.click(toggle());
    expect(panel).not.toBeVisible();
  });

  it('names each batch by what was asked, what it cost and when', async () => {
    mount();
    await userEvent.click(toggle());
    expect(screen.getAllByRole('group').map((g) => g.getAttribute('aria-labelledby')).map((id) => document.getElementById(id!)!.textContent)).toEqual([
      'Batch 2 · More like look 2 · 4 images · ≈ $0.21 · 12m ago',
      'Batch 1 · 4 looks · ≈ $0.21 · 3h ago',
    ]);
  });

  it('every image in it can be chosen, by hand and by keyboard', async () => {
    const { onChange } = mount({ value: 'i006' });
    await userEvent.click(toggle());
    expect(screen.getByRole('radio', { checked: true })).toHaveAccessibleName('Look 6, 3D animated, batch 2');
    for (const radio of screen.getAllByRole('radio')) await userEvent.click(radio);
    expect(onChange.mock.calls.flat()).toEqual(['i005', 'i006', 'i007', 'i008', 'i001', 'i002']);
    screen.getByRole('radio', { name: /^Look 8/ }).focus();
    await userEvent.keyboard('{ArrowRight}');
    expect(onChange, 'on into the batch before').toHaveBeenLastCalledWith('i001');
  });

  it('says what did not arrive, and can still fetch what was paid for — free', async () => {
    const { check } = mount();
    await userEvent.click(toggle());
    const old = screen.getByRole('group', { name: /^Batch 1/ });
    expect(old).toHaveTextContent('1 refused · 1 outcome unknown');
    const button = within(old).getByRole('button', { name: 'Check again' });
    expect(button).not.toHaveTextContent('$');
    await userEvent.click(button);
    expect(check.mock.calls).toEqual([['b001']]);
    expect(within(screen.getByRole('group', { name: /^Batch 2/ })).queryByRole('button')).not.toBeInTheDocument();
  });

  it('shows what ended while the person was away, also while it is closed', async () => {
    mount({ isNew: (b) => b.id === 'b002' });
    expect(screen.getAllByText('New')).toHaveLength(1);
    await userEvent.click(toggle());
    expect(within(screen.getByRole('group', { name: /^Batch 2/ })).getByText('New')).toBeInTheDocument();
    expect(screen.getAllByText('New')).toHaveLength(1);
  });

  it('is not there with nothing in it', () => {
    expect(mount({ batches: [] }).container).toBeEmptyDOMElement();
  });
});
