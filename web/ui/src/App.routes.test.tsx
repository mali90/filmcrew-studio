// The creator's addresses (ux-spec §2). React Router ranks by specificity, so `/cast/new` and
// `/cast/drafts/:id` already win over `/cast/:slug` — this pins it, because a character page opened on
// a draft id (or a draft opened on a character) would show the wrong thing without any error.
//
// SPEC (A3-3), with the real App (setup complete, the shell around it):
//   · /cast/new           → the creator (its step navigation; h1 'New character')
//   · /cast/new/blank     → today's bare create form ('Create character')
//   · /cast/drafts/<id>   → the creator on that draft (h1 = the draft's name)
//   · /cast/<slug>        → the character's own page
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import App from './App';
import { recordRequests, requestsTo } from './test/cast';
import { http, HttpResponse, server } from './test/msw';
import { CAST_DRAFT_ID, makeCastDraft } from './test/fixtures';

function openApp(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}><App /></MemoryRouter>
    </QueryClientProvider>,
  );
}
const h1 = (name: string) => screen.findByRole('heading', { level: 1, name });

describe('App — the cast creator routes', () => {
  it('/cast/new is the creator', async () => {
    openApp('/cast/new');
    await h1('New character');
    expect(await screen.findByRole('navigation', { name: 'Character steps' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /create character/i })).not.toBeInTheDocument();
  });

  it('/cast/new/blank is the bare create form', async () => {
    openApp('/cast/new/blank');
    expect(await screen.findByRole('button', { name: /create character/i })).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Character steps' })).not.toBeInTheDocument();
  });

  it('/cast/drafts/:id is the creator on that draft', async () => {
    const seen = recordRequests();
    server.use(http.get('/api/cast/drafts/:id', ({ params }) => HttpResponse.json({ draft: makeCastDraft({ id: String(params.id) }) })));
    openApp(`/cast/drafts/${CAST_DRAFT_ID}`);
    await h1('Bea');
    expect(requestsTo(seen, 'GET', `/api/cast/drafts/${CAST_DRAFT_ID}`)).not.toHaveLength(0);
    expect(requestsTo(seen, 'POST', '/api/cast/drafts')).toHaveLength(0);
    expect(screen.getByRole('navigation', { name: 'Character steps' })).toBeInTheDocument();
  });

  it('a character named Drafts opens /cast/drafts/generate as its own generator', async () => {
    const seen = recordRequests();
    const draft = makeCastDraft({
      kind: 'extend', images: [], batches: [],
      target: { slug: 'drafts', name: 'Drafts', existingRefs: [], heroRef: null },
      brief: { name: 'Drafts', description: 'An artist.', look: '', style: '3d-animated' },
    });
    server.use(
      http.get('/api/cast/characters', () => HttpResponse.json({
        characters: [{ slug: 'drafts', name: 'Drafts', description: '# Drafts\n\nAn artist.', refs: [], voice: null }],
        unassigned: { references: [], voices: [] },
      })),
      http.post('/api/cast/drafts', () => HttpResponse.json({ draft }, { status: 201 })),
      http.get('/api/cast/drafts/' + draft.id, () => HttpResponse.json({ draft })),
    );
    openApp('/cast/drafts');
    await h1('Drafts');
    await userEvent.click(screen.getByRole('link', { name: 'Generate a look' }));
    await h1('A look for Drafts');
    expect(requestsTo(seen, 'POST', '/api/cast/drafts').map((r) => r.json)).toEqual([{ kind: 'extend', target: 'drafts' }]);
    expect(requestsTo(seen, 'GET', '/api/cast/drafts/generate')).toHaveLength(0);
  });

  it('/cast/:slug is still the character\'s own page', async () => {
    server.use(http.get('/api/cast/characters', () => HttpResponse.json({
      characters: [{ slug: 'keeper', name: 'Keeper', description: '# Keeper\n\nWeathered.', refs: [], voice: null }],
      unassigned: { references: [], voices: [] },
    })));
    openApp('/cast/keeper');
    await h1('Keeper');
    await waitFor(() => expect(screen.queryByRole('navigation', { name: 'Character steps' })).not.toBeInTheDocument());
  });
});
