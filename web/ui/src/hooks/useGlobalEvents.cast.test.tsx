// The global stream's cast events. `cast-status` says a draft moved (its card on the Cast page and its
// own page must refetch); `job-status` says a job ended — which is worth a toast only when the person
// is somewhere else in the app, because the draft page already narrates its own images.
//
// SPEC (A3-8, ux-spec §6 "Toasts", tech-design A.2 "UI plumbing"):
//   · cast-status invalidates ['cast-drafts'] and ['cast-draft', <id>], job-status the draft alone (its
//     own change is announced as cast-status); the exact keys are in useGlobalEvents.test.tsx
//   · a finished batch or profile draft away from its page: "Bea's looks are ready." / "Bea's views are
//     ready." / "Bea's profile draft is ready." with an 'Open' action to /cast/drafts/<id>
//   · on the draft's own page: no toast · a queued or running job: no toast
// Judged through the whole app (App at a route, the stream from MockEventSource), so it holds wherever
// the toast is raised from.
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { MemoryRouter, useLocation } from 'react-router-dom';
import type { CastDraftEvent, GlobalEvent } from '../../../shared/api-types';
import App from '../App';
import { recordRequests, requestsTo } from '../test/cast';
import { MockEventSource } from '../test/mock-event-source';
import { CAST_DRAFT_ID as D } from '../test/fixtures';
import { textWith } from '../test/text';

function Where() {
  const { pathname } = useLocation();
  return <output data-testid="location">{pathname}</output>;
}

async function openApp(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidate = vi.spyOn(client, 'invalidateQueries');
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}><Where /><App /></MemoryRouter>
    </QueryClientProvider>,
  );
  await waitFor(() => expect(MockEventSource.openCount('/api/events')).toBe(1));
  const emit = (event: GlobalEvent) => act(() => { MockEventSource.emit('/api/events', event); });
  const invalidated = () => invalidate.mock.calls.map((c) => JSON.stringify(c[0]?.queryKey));
  return { emit, invalidated };
}
const ended = (kind: 'cast-looks' | 'cast-views' | 'cast-profile', state: string): GlobalEvent => ({
  type: 'job-status', jobId: `cast:${D}/${kind === 'cast-profile' ? 'p1' : 'b001'}`, draftId: D, batchId: kind === 'cast-profile' ? null : 'b001', kind, state,
});

describe('useGlobalEvents — cast creator drafts and jobs', () => {
  it('a draft that moved refetches its card and its page', async () => {
    const { emit, invalidated } = await openApp('/library');
    emit({ type: 'cast-status', draftId: D, status: 'open', active: 0, updatedAt: '2026-12-12T10:05:00.000Z' });
    await waitFor(() => {
      expect(invalidated()).toContain(JSON.stringify(['cast-drafts']));
      expect(invalidated()).toContain(JSON.stringify(['cast-draft', D]));
    });
  });

  for (const [kind, said] of [
    ['cast-looks', "Bea's looks are ready."],
    ['cast-views', "Bea's views are ready."],
    ['cast-profile', "Bea's profile draft is ready."],
  ] as const) {
    it(`${kind} finishing elsewhere in the app says so, with a way to open it`, async () => {
      const { emit } = await openApp('/library');
      emit(ended(kind, 'running'));
      await new Promise((r) => setTimeout(r, 50));
      expect(screen.queryByText(textWith(/are ready|is ready/)), 'a job that only started is no news').not.toBeInTheDocument();
      emit(ended(kind, 'done'));
      expect(await screen.findByText(textWith(said))).toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'Open' }));
      await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(`/cast/drafts/${D}`));
    });
  }

  it('a batch that ends under an open draft is one read of it, though both streams say so', async () => {
    const { emit } = await openApp(`/cast/drafts/${D}`);
    await screen.findByRole('heading', { level: 1, name: 'Bea' });
    await waitFor(() => expect(MockEventSource.openCount(`/api/cast/drafts/${D}/events`)).toBe(1));
    const seen = recordRequests();
    const moved = { draftId: D, status: 'open' as const, active: 0, updatedAt: '2026-12-12T10:05:00.000Z' };
    const own = (event: CastDraftEvent) => act(() => { MockEventSource.emit(`/api/cast/drafts/${D}/events`, event); });
    own({ type: 'draft', ...moved }); // as web/server/lib/cast-service.js announces it, then the job's end
    emit({ type: 'cast-status', ...moved });
    emit(ended('cast-looks', 'done'));
    own({ type: 'batch', draftId: D, batchId: 'b001', state: 'done' });
    await new Promise((r) => setTimeout(r, 500));
    expect(requestsTo(seen, 'GET', `/api/cast/drafts/${D}`)).toHaveLength(1);
  });

  it('on the draft\'s own page the page narrates it, not a toast', async () => {
    const { emit } = await openApp(`/cast/drafts/${D}`);
    await screen.findByRole('heading', { level: 1, name: 'Bea' });
    emit(ended('cast-looks', 'done'));
    await new Promise((r) => setTimeout(r, 200));
    expect(screen.queryByText(textWith("Bea's looks are ready."))).not.toBeInTheDocument();
  });
});
