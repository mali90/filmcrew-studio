// The one dialog that deletes paid images, alone: what it says and what it sends. (Where it stands in
// the creator, and the new count after a 409, are in CastCreator.discard.test.tsx.)
//
// SPEC (A3-3, ux-spec §5.6 with the hard delete):
//   · the pictures there are and the spend, and "can't be undone"; nothing about money when nothing was sent
//   · 'Keep it' sends nothing; 'Discard draft' sends exactly DELETE …/drafts/:id?images=<all the draft lists>
//   · pending work — a batch, or a profile being drafted — turns the button off and says which
//   · a refusal shows the server's words, reads the draft and the list again, and sends nothing more
//   · only the draft that went is forgotten by this browser
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gate, changesIn, recordRequests, refusal } from '../../../test/cast';
import { CAST_DRAFT_ID as D, makeCastDraft } from '../../../test/fixtures';
import { http, HttpResponse, server } from '../../../test/msw';
import { installStorage } from '../../../test/storage';
import { DiscardDraftDialog, type DiscardTarget } from './DiscardDraftDialog';

const OTHER = '20261212-120000-0001';
const target = (over: Partial<DiscardTarget> = {}): DiscardTarget => ({
  id: D, updatedAt: makeCastDraft().updatedAt, name: 'Bea', images: 11, done: 9, totals: { ...makeCastDraft().totals, estUsd: 0.5474, submits: 11 }, pending: null, ...over,
});

/** The dialog over a client that already holds the draft, the list and another draft. */
function mount(draft: DiscardTarget = target()) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: 2, retryDelay: 1 } } });
  for (const key of [['cast-draft', D], ['cast-drafts'], ['cast-draft', OTHER]]) qc.setQueryData(key, {});
  const onClose = vi.fn();
  const onDiscarded = vi.fn();
  const tree = (draft: DiscardTarget) => (
    <QueryClientProvider client={qc}>
      <DiscardDraftDialog open onClose={onClose} draft={draft} onDiscarded={onDiscarded} />
    </QueryClientProvider>
  );
  const { rerender } = render(tree(draft));
  const box = screen.getByRole('dialog', { name: 'Discard this draft?' });
  const stale = (key: string[]) => qc.getQueryState(key)!.isInvalidated;
  return { box, show: (row: DiscardTarget) => rerender(tree(row)), stale, onClose, onDiscarded, discard: within(box).getByRole('button', { name: 'Discard draft' }) };
}
const answerDelete = (response: () => Response) => server.use(http.delete('/api/cast/drafts/:id', response));

let restoreStorage: () => void;
beforeEach(() => { restoreStorage = installStorage({
  'kva-cast-last-draft': D, [`kva-cast-step:${D}`]: 'views', [`kva-cast-step:${OTHER}`]: 'save',
  [`kva-cast-candidate:${D}`]: 'i001', [`kva-cast-candidate:${OTHER}`]: 'i002', [`kva-cast-visit:${D}`]: '2026-12-12T10:00:00.000Z',
}); });
afterEach(() => restoreStorage());

describe('DiscardDraftDialog — what it says', () => {
  it('requires a new review when a terminal profile arrives without a manifest change', async () => {
    const seen = recordRequests();
    const { show, box, discard } = mount(target({ profileVersion: 'a'.repeat(64) }));
    expect(box).toHaveTextContent(/profile draft/i);
    show(target({ profileVersion: 'b'.repeat(64) }));
    expect(discard).toBeDisabled();
    expect(box).toHaveTextContent(/draft changed/i);
    await userEvent.click(discard);
    expect(changesIn(seen)).toEqual([]);
  });

  it('the pictures there are, the spend, and that it is final', () => {
    const { box } = mount();
    expect(box).toHaveTextContent("This deletes Bea and its 9 generated images from disk. It can't be undone, and the ≈ $0.55 already spent isn't refunded.");
  });

  it('requests that brought no picture: none is spoken of, what they may have cost is', () => {
    const { box } = mount(target({ images: 2, done: 0, totals: { ...makeCastDraft().totals, estUsd: 0.1054, submits: 2 } }));
    expect(box).toHaveTextContent("This deletes Bea from disk. It can't be undone, and the ≈ $0.11 already spent isn't refunded.");
  });

  it('an unnamed draft nothing was sent for: no images, no money', () => {
    const { box } = mount(target({ name: ' ', images: 0, done: 0, totals: { ...makeCastDraft().totals, estUsd: 0, submits: 0 } }));
    expect(box).toHaveTextContent("This deletes this character from disk. It can't be undone.");
    expect(box).not.toHaveTextContent(/spent|\$/);
  });

  it('images sent at an unknown price are never called $0', () => {
    const { box } = mount(target({ totals: { ...makeCastDraft().totals, estUsd: 0, unpriced: true, submits: 11 } }));
    expect(box).toHaveTextContent('the unpriced images already spent');
    expect(box).not.toHaveTextContent('$0');
  });

  it('pending work turns it off, and says which', async () => {
    const seen = recordRequests();
    const { box, discard } = mount(target({ pending: 'profile' }));
    expect(box).toHaveTextContent('The profile is still being drafted — wait for it to finish first.');
    expect(box, 'no image is in flight').not.toHaveTextContent(/batch/);
    expect(discard).toBeDisabled();
    await userEvent.click(discard);
    expect(changesIn(seen)).toEqual([]);
  });
});

describe('DiscardDraftDialog — what it sends', () => {
  it('announces a stale discard once when the newer profile is read back after a 409', async () => {
    answerDelete(() => refusal(409, 'this draft changed since you reviewed it — nothing was deleted'));
    const { discard, show, box } = mount(target({ profileVersion: 'a'.repeat(64) }));
    await userEvent.click(discard);
    await within(box).findByText(/nothing was deleted/);
    show(target({ profileVersion: 'b'.repeat(64) }));
    expect(within(box).getAllByRole('alert')).toHaveLength(1);
    expect(box).toHaveTextContent(/close this dialog/i);
    expect(box).toHaveTextContent(/nothing was deleted/i);
    expect(discard).toBeDisabled();
  });

  it('Keep it: nothing', async () => {
    const seen = recordRequests();
    const { box, onClose, onDiscarded } = mount();
    await userEvent.click(within(box).getByRole('button', { name: 'Keep it' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onDiscarded).not.toHaveBeenCalled();
    expect(changesIn(seen)).toEqual([]);
  });

  it('Discard draft: one DELETE confirming all the draft lists; this draft is forgotten, no other', async () => {
    const seen = recordRequests();
    answerDelete(() => HttpResponse.json({ deleted: D, images: 11 }));
    const { discard, stale, onDiscarded } = mount();
    await userEvent.click(discard);
    await waitFor(() => expect(onDiscarded).toHaveBeenCalledTimes(1));
    expect(changesIn(seen).map((r) => `${r.method} ${r.path}${r.search}`)).toEqual([`DELETE /api/cast/drafts/${D}?images=11&done=9&updatedAt=${encodeURIComponent(makeCastDraft().updatedAt)}`]);
    expect(stale(['cast-drafts']), 'the Cast page reads its list again').toBe(true);
    expect(localStorage.getItem('kva-cast-last-draft')).toBeNull();
    for (const kept of ['step', 'candidate', 'visit']) expect(localStorage.getItem(`kva-cast-${kept}:${D}`), kept).toBeNull();
    expect(localStorage.getItem(`kva-cast-step:${OTHER}`)).toBe('save');
    expect(localStorage.getItem(`kva-cast-candidate:${OTHER}`)).toBe('i002');
  });

  it('another draft stays the last one', async () => {
    localStorage.setItem('kva-cast-last-draft', OTHER);
    answerDelete(() => HttpResponse.json({ deleted: D, images: 11 }));
    const { discard, onDiscarded } = mount();
    await userEvent.click(discard);
    await waitFor(() => expect(onDiscarded).toHaveBeenCalled());
    expect(localStorage.getItem('kva-cast-last-draft')).toBe(OTHER);
  });

  it('a refusal is shown, what it showed is read again, and it is never sent again by itself', async () => {
    const seen = recordRequests();
    answerDelete(() => refusal(409, 'this draft has 12 images, not 11 — nothing was deleted', 'check what will go, and confirm again'));
    const { box, discard, stale, onDiscarded } = mount();
    await userEvent.click(discard);
    await waitFor(() => expect(box).toHaveTextContent('this draft has 12 images, not 11 — nothing was deleted'));
    expect([stale(['cast-draft', D]), stale(['cast-drafts']), stale(['cast-draft', OTHER])]).toEqual([true, true, false]);
    await new Promise((r) => setTimeout(r, 100));
    expect(changesIn(seen)).toHaveLength(1);
    expect(onDiscarded).not.toHaveBeenCalled();
    expect(localStorage.getItem('kva-cast-last-draft')).toBe(D);
    expect(discard, 'a person may confirm the new count').toBeEnabled();
  });
});

it('an offline discard cannot run on reconnect after Keep it', async () => {
  const seen = recordRequests();
  answerDelete(() => HttpResponse.json({ deleted: D, images: 11 }));
  const { discard, onClose, onDiscarded, box } = mount();
  act(() => onlineManager.setOnline(false));
  try {
    await userEvent.click(discard);
    await userEvent.click(within(box).getByRole('button', { name: 'Keep it' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  } finally {
    act(() => onlineManager.setOnline(true));
  }
  await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
  expect(changesIn(seen)).toHaveLength(0);
  expect(onDiscarded).not.toHaveBeenCalled();
});

it('cannot dismiss or submit twice after a real delete has left', async () => {
  const hold = gate();
  const seen = recordRequests();
  server.use(http.delete('/api/cast/drafts/:id', async () => {
    await hold.opened;
    return HttpResponse.json({ deleted: D, images: 11 });
  }));
  const { discard, box, onClose, onDiscarded } = mount();
  try {
    await userEvent.click(discard);
    await waitFor(() => expect(changesIn(seen)).toHaveLength(1));
    await userEvent.keyboard('{Escape}');
    await userEvent.click(within(box).getByRole('button', { name: 'Keep it' }));
    await userEvent.click(discard);
    expect(onClose).not.toHaveBeenCalled();
    expect(changesIn(seen)).toHaveLength(1);
  } finally { hold.open(); }
  await waitFor(() => expect(onDiscarded).toHaveBeenCalledTimes(1));
});

it('a stream update under the open confirmation is not consent to delete a newer revision', async () => {
  const seen = recordRequests();
  answerDelete(() => HttpResponse.json({ deleted: D, images: 11 }));
  const { discard, show, box } = mount();
  show(target({ updatedAt: '2026-12-18T12:00:00.000Z' }));
  await userEvent.click(discard);
  expect(changesIn(seen)).toHaveLength(0);
  expect(box).toHaveTextContent(/draft changed/i);
  expect(discard).toBeDisabled();
});
