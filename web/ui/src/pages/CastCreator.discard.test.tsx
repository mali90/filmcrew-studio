// Discarding a draft deletes paid images from disk, so the dialog says exactly what goes and how much
// it cost, and the request confirms the count the draft lists: the server refuses one that is not its own.
//
// SPEC (A3-3, ux-spec §5.6 — with the HARD delete, DELETE …/drafts/:id?images=n, because the copy says
// the images are deleted from disk and can't be undone; the server's POST …/discard keeps them):
//   · the dialog 'Discard this draft?' states how many pictures there are, the spend and "can't be undone"
//   · 'Keep it' sends nothing; 'Discard draft' sends one DELETE with the count of every image the draft lists,
//     then /cast, and forgets this draft as the last one
//   · while a batch is in flight the server would refuse: the dialog says to cancel or wait, and the
//     button is off
//   · a 409 (the count changed) deletes nothing: the dialog shows the server's words and the new count,
//     and only a new click sends again — with the new count
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CastDraft } from '../../../shared/api-types';
import { http, HttpResponse, server } from '../test/msw';
import { CAST_AT, CAST_DRAFT_ID as D, makeCastBatch, makeCastDraft, makeCastImage } from '../test/fixtures';
import { changesIn, recordRequests, refusal, requestsTo } from '../test/cast';
import { PAID_CONFIRMED, installStorage } from '../test/storage';
import { arrivedAt, focusedOnStep, railButton, renderCreator } from '../test/creator';

const DRAFT = `/api/cast/drafts/${D}`;
const LAST = 'kva-cast-last-draft';

function open(draft: CastDraft = makeCastDraft(), deletes: (n: number, images: string | null) => Response = (_n, images) => HttpResponse.json({ deleted: D, images: Number(images) })) {
  const state = { draft };
  let count = 0;
  server.use(
    http.get('/api/cast/drafts/:id', () => HttpResponse.json({ draft: state.draft })),
    http.delete('/api/cast/drafts/:id', ({ request }) => {
      count += 1;
      return deletes(count, new URL(request.url).searchParams.get('images'));
    }),
  );
  localStorage.setItem(LAST, D);
  renderCreator(`/cast/drafts/${D}`);
  return focusedOnStep('look').then(() => state);
}
async function dialog() {
  await userEvent.click(railButton(/^discard draft\b/i));
  return screen.findByRole('dialog', { name: 'Discard this draft?' });
}
const sent = (seen: ReturnType<typeof recordRequests>) => requestsTo(seen, 'DELETE', DRAFT).map((r) => r.search);

let restoreStorage: () => void;
beforeEach(() => { restoreStorage = installStorage(PAID_CONFIRMED); });
afterEach(() => restoreStorage());

describe('CastCreator — discarding the draft', () => {
  it('also confirms the numbered profile answers in the draft on screen', async () => {
    const profileVersion = '2'.repeat(64);
    const seen = recordRequests();
    await open(makeCastDraft({ profileVersion }));
    const box = await dialog();
    await userEvent.click(within(box).getByRole('button', { name: 'Discard draft' }));
    await arrivedAt('/cast');
    expect(new URLSearchParams(sent(seen)[0]).get('profileVersion')).toBe(profileVersion);
  });

  it('says how many images go and what they cost, and Keep it sends nothing', async () => {
    const seen = recordRequests();
    await open();
    const box = await dialog();
    expect(box).toHaveTextContent(/2 generated images/);
    expect(box).toHaveTextContent('≈ $0.11');
    expect(box).toHaveTextContent(/can't be undone/i);
    await userEvent.click(within(box).getByRole('button', { name: 'Keep it' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(changesIn(seen)).toEqual([]);
  });

  it('Discard draft deletes with the count shown, goes to the Cast page and forgets the draft', async () => {
    const seen = recordRequests();
    await open();
    const box = await dialog();
    await userEvent.click(within(box).getByRole('button', { name: 'Discard draft' }));
    await arrivedAt('/cast');
    expect(sent(seen)).toEqual([`?images=2&done=2&updatedAt=${encodeURIComponent(CAST_AT)}`]);
    expect(requestsTo(seen, 'DELETE', DRAFT)[0]!.body).toBe('');
    expect(localStorage.getItem(LAST)).toBeNull();
  });

  it('one image is one image', async () => {
    await open(makeCastDraft({ images: [makeCastImage({ id: 'i001' })], batches: [makeCastBatch({ imageIds: ['i001'] })] }));
    expect(await dialog()).toHaveTextContent(/\b1 generated image\b/);
  });

  it('a refused image is no picture to delete — and is counted all the same: the server counts every one the draft lists', async () => {
    const seen = recordRequests();
    await open(makeCastDraft({ images: [makeCastImage({ id: 'i001' }), makeCastImage({ id: 'i002' }), makeCastImage({ id: 'i003', status: 'refused' })] }));
    const box = await dialog();
    expect(box).toHaveTextContent(/\b2 generated images\b/);
    await userEvent.click(within(box).getByRole('button', { name: 'Discard draft' }));
    await waitFor(() => expect(sent(seen)).toEqual([`?images=3&done=2&updatedAt=${encodeURIComponent(CAST_AT)}`]));
  });

  it('while a batch is in flight it cannot be discarded — said, with what to do', async () => {
    const seen = recordRequests();
    await open(makeCastDraft({
      images: [makeCastImage({ id: 'i001' }), makeCastImage({ id: 'i002', status: 'submitted', url: null })],
      batches: [makeCastBatch({ state: 'running' })],
    }));
    const box = await dialog();
    expect(box).toHaveTextContent('A batch is still generating — cancel it or wait for it to finish first; images in flight may still bill.');
    expect(within(box).getByRole('button', { name: 'Discard draft' })).toBeDisabled();
    expect(sent(seen)).toEqual([]);
  });

  it('a count that changed deletes nothing: the new count is shown, and only a new click sends it', async () => {
    const seen = recordRequests();
    const state = await open(undefined, (n, images) => (n === 1
      ? refusal(409, 'this draft has 3 images, not 2 — nothing was deleted', 'reload it, check what will go, and confirm again')
      : HttpResponse.json({ deleted: D, images: Number(images) })));
    const box = await dialog();
    state.draft = makeCastDraft({ images: [1, 2, 3].map((n) => makeCastImage({ id: `i00${n}` })) });
    await userEvent.click(within(box).getByRole('button', { name: 'Discard draft' }));
    await waitFor(() => expect(box).toHaveTextContent('this draft has 3 images, not 2 — nothing was deleted'));
    await waitFor(() => expect(box).toHaveTextContent(/3 generated images/));
    await new Promise((r) => setTimeout(r, 200));
    expect(sent(seen), 'never re-sent on its own').toEqual([`?images=2&done=2&updatedAt=${encodeURIComponent(CAST_AT)}`]);

    await userEvent.click(within(box).getByRole('button', { name: 'Discard draft' }));
    await arrivedAt('/cast');
    expect(sent(seen)).toEqual([`?images=2&done=2&updatedAt=${encodeURIComponent(CAST_AT)}`, `?images=3&done=3&updatedAt=${encodeURIComponent(CAST_AT)}`]);
  });
});
