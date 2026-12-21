// One draft's card, alone: what it says, where it leads, and what its discard is told. (The section it
// stands in, and the request the discard sends, are in pages/Cast.drafts.test.tsx; the dialog's own words
// are in creator/DiscardDraftDialog.test.tsx.)
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import type { CastDraftRow } from '../../../../shared/api-types';
import { changesIn, recordRequests } from '../../test/cast';
import { CAST_DRAFT_ID as D, makeCastDraftRow } from '../../test/fixtures';
import { http, HttpResponse, server } from '../../test/msw';
import { textWith, wholeText } from '../../test/text';
import { DraftCard } from './DraftCard';

const OTHER = '20261212-120000-0001';

function mount(over: Partial<CastDraftRow> = {}) {
  const row = makeCastDraftRow(over);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  qc.setQueryData(['cast-drafts'], { drafts: [row, makeCastDraftRow({ id: OTHER, name: 'Old Gull' })] });
  render(<QueryClientProvider client={qc}><MemoryRouter><DraftCard draft={row} /></MemoryRouter></QueryClientProvider>);
  return { qc, card: screen.getByRole('article') };
}

describe('DraftCard', () => {
  it('names the character, counts what has arrived, and says what it has cost', () => {
    const { card } = mount({ images: 4, done: 3 });
    expect(within(card).getByRole('heading', { name: 'Bea' })).toBeInTheDocument();
    expect(within(card).getByText(wholeText('Draft · 3 images · ≈ $0.11'))).toBeInTheDocument();
    expect(within(card).getByRole('link', { name: 'Continue Bea (draft)' })).toHaveAttribute('href', `/cast/drafts/${D}`);
    expect(within(card).queryByText('Generating'), 'nothing is under way').not.toBeInTheDocument();
  });

  it('one image is one image, and a receipt is told from an estimate', () => {
    const { card } = mount({ done: 1, totals: { ...makeCastDraftRow().totals, billedUsd: 0.15, estUsd: 0.21, submits: 7 } });
    expect(within(card).getByText(wholeText('Draft · 1 image · $0.15 billed + ≈ $0.21 est.'))).toBeInTheDocument();
  });

  it('shows the cover exactly as the API addressed it', () => {
    const cover = '/api/media/references/somewhere%20else/i007.png?v=3'; // nothing the page could have put together
    const { card } = mount({ cover });
    expect(card.querySelector('img')).toHaveAttribute('src', cover);
  });

  it('a draft without a name or an image is still a card with a name, a way in and a way out', () => {
    const { card } = mount({ name: '', cover: null, images: 0, done: 0, active: 1 });
    expect(within(card).getByRole('heading', { name: 'Untitled character' })).toBeInTheDocument();
    expect(within(card).getByText('UC')).toBeInTheDocument();
    expect(card.querySelector('img')).toBeNull();
    expect(within(card).getByText('Generating')).toBeInTheDocument();
    expect(within(card).getByRole('link', { name: 'Continue Untitled character (draft)' })).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Discard Untitled character' })).toBeInTheDocument();
  });

  // The server refuses to delete under work in flight; the dialog says which work, so it has to be told right.
  for (const [what, over, said] of [
    ['a batch', { active: 1 }, /a batch is still generating/i],
    ['a profile', { active: 1, profile: 'running' }, /the profile is still being drafted/i],
    ['both', { active: 2, profile: 'queued' }, /a batch is still generating/i],
  ] as const) {
    it(`cannot be discarded under ${what}, and says so`, async () => {
      const seen = recordRequests();
      mount(over);
      await userEvent.click(screen.getByRole('button', { name: 'Discard Bea' }));
      const dialog = screen.getByRole('dialog', { name: 'Discard this draft?' });
      expect(within(dialog).getByText(textWith(said))).toBeInTheDocument();
      expect(within(dialog).getByRole('button', { name: 'Discard draft' })).toBeDisabled();
      expect(changesIn(seen)).toEqual([]);
    });
  }

  it('once discarded it is off the list at once: its link would open a draft that is gone', async () => {
    server.use(http.delete('/api/cast/drafts/:id', () => HttpResponse.json({ deleted: D, images: 2 })));
    const { qc } = mount();
    await userEvent.click(screen.getByRole('button', { name: 'Discard Bea' }));
    await userEvent.click(screen.getByRole('button', { name: 'Discard draft' }));
    const listed = () => qc.getQueryData<{ drafts: CastDraftRow[] }>(['cast-drafts'])!.drafts.map((d) => d.id);
    await waitFor(() => expect(listed(), 'this one, and no other').toEqual([OTHER]));
  });
});
