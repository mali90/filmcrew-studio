// The Cast page's way back to unfinished characters (ux-spec §2 "Drafts on the Cast page"). A draft
// holds paid images, so it must be findable until it is saved: an open one, and one whose save stopped half
// way. A saved one is its character's history, not work in progress.
//
// SPEC (A3-8):
//   · an 'In progress' section, only while there is an unfinished draft to show: a card per draft, linking
//     to 'Continue {name} (draft)' ('Untitled character' without a name), with its spend, the API's
//     own cover image, and 'Generating' while work is pending
//   · with no characters but a draft, the 'No characters yet' empty state gives way to the
//     'New character' tile
//   · the card's discard asks in the same dialog as the creator's, speaks of the pictures the card counts, and
//     sends DELETE …/drafts/:id?images=<every image the LIST says the draft has>; the card then goes
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { CastDraftRow } from '../../../shared/api-types';
import { http, HttpResponse, server } from '../test/msw';
import { CAST_AT, CAST_DRAFT_ID as D, makeCastDraftRow } from '../test/fixtures';
import { recordRequests, requestsTo } from '../test/cast';
import { textWith } from '../test/text';
import { ToastProvider } from '../components/ui/Toast';
import CastPage from './Cast';

/** The list route as the server answers it: `?status=` filters, and without one every draft comes back. */
function serveDrafts(rows: CastDraftRow[]) {
  const state = { rows };
  server.use(http.get('/api/cast/drafts', ({ request }) => {
    const status = new URL(request.url).searchParams.get('status');
    return HttpResponse.json({ drafts: state.rows.filter((r) => !status || r.status === status) });
  }));
  return state;
}
function renderCast() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter initialEntries={['/cast']}>
          <Routes><Route path="/cast" element={<CastPage />} /></Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}
const keeper = { slug: 'keeper', name: 'Keeper', description: '# Keeper', refs: [], voice: null };
const withCharacters = () => server.use(http.get('/api/cast/characters', () => HttpResponse.json({ characters: [keeper], unassigned: { references: [], voices: [] } })));

describe('Cast — drafts in progress', () => {
  it('labels a profile written by hand independently of the discard revision', async () => {
    withCharacters();
    serveDrafts([makeCastDraftRow({ profileVersion: 'e'.repeat(64), hasProfileDraft: false, images: 0, done: 0, cover: null })]);
    renderCast();
    const card = (await screen.findByRole('link', { name: 'Continue Bea (draft)' })).closest('article');
    expect(card).toHaveTextContent(/written profile/i);
    expect(card).not.toHaveTextContent(/profile draft|nothing yet|\$/i);
  });

  it('explains a standalone profile-only draft without claiming nothing has been purchased', async () => {
    withCharacters();
    serveDrafts([makeCastDraftRow({ profileVersion: 'b'.repeat(64), hasProfileDraft: true, images: 0, done: 0, cover: null,
      totals: { ...makeCastDraftRow().totals, submits: 0, estUsd: 0, billedUsd: 0 } })]);
    renderCast();
    const card = (await screen.findByRole('link', { name: 'Continue Bea (draft)' })).closest('article');
    expect(card).toHaveTextContent(/profile draft/i);
    expect(card).not.toHaveTextContent(/nothing yet|\$/);
  });

  it('an open draft is a card back to the creator, with its spend and the API\'s own cover', async () => {
    withCharacters();
    serveDrafts([
      makeCastDraftRow(),
      makeCastDraftRow({ id: '20261212-120000-0001', name: 'Old Gull', status: 'committed' }),
      makeCastDraftRow({ id: '20261212-120000-0002', name: '', active: 1, cover: null }),
    ]);
    renderCast();
    expect(await screen.findByRole('heading', { name: 'In progress' })).toBeInTheDocument();
    const link = screen.getByRole('link', { name: 'Continue Bea (draft)' });
    expect(link).toHaveAttribute('href', `/cast/drafts/${D}`);
    const card = link.closest('article, li') as HTMLElement;
    expect(card).toHaveTextContent(/≈ \$0\.11/);
    expect(card.querySelector('img')).toHaveAttribute('src', makeCastDraftRow().cover!);

    const untitled = screen.getByRole('link', { name: 'Continue Untitled character (draft)' });
    expect(untitled.closest('article, li')).toHaveTextContent(/generating/i);
    expect(screen.queryByRole('link', { name: /old gull/i }), 'a saved draft is history, not work in progress').not.toBeInTheDocument();
  });

  it('a draft whose save stopped half way is still there to be finished — and cannot be discarded', async () => {
    withCharacters();
    serveDrafts([
      makeCastDraftRow({ status: 'committing' }),
      makeCastDraftRow({ id: '20261212-120000-0001', name: 'Old Gull', status: 'committed' }),
      makeCastDraftRow({ id: '20261212-120000-0002', name: 'Put Away', status: 'discarded' }),
    ]);
    renderCast();
    expect(await screen.findByRole('link', { name: 'Continue Bea (draft)' })).toHaveAttribute('href', `/cast/drafts/${D}`);
    expect(screen.getAllByRole('link', { name: /^continue/i }), 'it is the only one').toHaveLength(1);
    expect(screen.queryByRole('button', { name: /discard/i }), 'the server would refuse it').not.toBeInTheDocument();
  });

  it('no draft, no section', async () => {
    withCharacters();
    renderCast();
    await screen.findByRole('link', { name: 'Edit Keeper' });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText('In progress')).not.toBeInTheDocument();
  });

  it('a first draft replaces the empty state with the New character tile', async () => {
    serveDrafts([makeCastDraftRow()]);
    renderCast();
    await screen.findByRole('link', { name: 'Continue Bea (draft)' });
    expect(screen.queryByText('No characters yet')).not.toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: /new character/i })[0]).toHaveAttribute('href', '/cast/new');
  });

  it('discarding from the card names the pictures it counts, confirms all the list showed, and the card goes', async () => {
    withCharacters();
    const profileVersion = '7'.repeat(64);
    const list = serveDrafts([makeCastDraftRow({ profileVersion, images: 11, done: 9, totals: { ...makeCastDraftRow().totals, estUsd: 0.5797, submits: 11 } })]);
    server.use(http.delete('/api/cast/drafts/:id', ({ params, request }) => {
      list.rows = [];
      return HttpResponse.json({ deleted: String(params.id), images: Number(new URL(request.url).searchParams.get('images')) });
    }));
    const seen = recordRequests();
    renderCast();
    await screen.findByRole('link', { name: 'Continue Bea (draft)' });
    await userEvent.click(screen.getByRole('button', { name: /discard.*bea/i }));
    const dialog = await screen.findByRole('dialog', { name: 'Discard this draft?' });
    expect(dialog, 'two of the eleven never became a picture').toHaveTextContent(/\b9 generated images\b/);
    expect(dialog).toHaveTextContent('≈ $0.58');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Discard draft' }));
    await waitFor(() => expect(requestsTo(seen, 'DELETE', `/api/cast/drafts/${D}`).map((r) => r.search)).toEqual([`?images=11&done=9&updatedAt=${encodeURIComponent(CAST_AT)}&profileVersion=${profileVersion}`]));
    await waitFor(() => expect(screen.queryByRole('link', { name: 'Continue Bea (draft)' })).not.toBeInTheDocument());
    expect(screen.queryByText(textWith('In progress'))).not.toBeInTheDocument();
  });
});
