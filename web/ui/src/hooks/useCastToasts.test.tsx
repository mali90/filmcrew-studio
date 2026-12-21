// The toast that says a draft's work is there, for someone who went elsewhere in the app. (The same through
// the whole App is in useGlobalEvents.cast.test.tsx.) Silence is never judged by waiting: the events that
// must say nothing are followed by one that must speak, and that one has to be the only toast.
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import type { ActionKind } from '../../../shared/api-types';
import { ToastProvider } from '../components/ui/Toast';
import { useFirstBatch } from '../components/cast/creator/first-batch';
import { accepted, armBatches, gate, ordersIn, recordRequests } from '../test/cast';
import { CAST_DRAFT_ID as D, makeCastDraft, makeCastDraftRow } from '../test/fixtures';
import { MockEventSource } from '../test/mock-event-source';
import { http, HttpResponse, server } from '../test/msw';
import { useCastToasts } from './useCastToasts';

const OTHER = '20261212-120000-0001';

function Page() {
  useCastToasts();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const first = useFirstBatch(pathname.startsWith('/cast/drafts/') ? D : undefined);
  const brief = { name: '', description: 'A night-shift baker', look: '', style: '3d-animated', model: null };
  return (
    <>
      <output data-testid="location">{pathname}</output>
      <button onClick={() => navigate(`/cast/drafts/${D}`)}>to the draft</button>
      <button onClick={() => void first.order({ brief, model: 'gpt-image-2.6-sunburst@fal', count: 4, shown: { usd: 0.2108, unknown: false } })}>first batch</button>
    </>
  );
}

/** Someone at `path`, in a browser that has seen the Cast page's list: Bea, and Old Gull. */
function at(path: string, rows = [makeCastDraftRow(), makeCastDraftRow({ id: OTHER, name: 'Old Gull' })]) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(['cast-drafts'], { drafts: rows });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[path]}><ToastProvider><Page /></ToastProvider></MemoryRouter>
    </QueryClientProvider>,
  );
  return qc;
}
const ends = (kind: ActionKind, state = 'done', draftId = D) => act(() => {
  const profile = kind === 'cast-profile';
  MockEventSource.emit('/api/events', { type: 'job-status', jobId: `cast:${draftId}/${profile ? 'p1' : 'b001'}`, draftId, batchId: profile ? null : 'b001', kind, state });
});
/** Every toast on screen, in words. */
const toasts = () => screen.queryAllByText(/(is|are) ready\.$/).map((el) => el.textContent);

describe('useCastToasts — what is worth saying', () => {
  it('looks, views and a profile that are there — all of them, or some — with the way to them', async () => {
    at('/cast');
    ends('cast-looks');
    ends('cast-views', 'partial');
    ends('cast-profile');
    await waitFor(() => expect(toasts()).toEqual(["Bea's looks are ready.", "Bea's views are ready.", "Bea's profile draft is ready."]));
    await userEvent.click(screen.getAllByRole('button', { name: 'Open' })[0]!);
    expect(screen.getByTestId('location')).toHaveTextContent(`/cast/drafts/${D}`);
  });

  it('nothing is "ready" about a job that failed, was stopped, or has only begun', async () => {
    at('/cast');
    for (const state of ['queued', 'running', 'failed', 'cancelled', 'interrupted']) {
      for (const kind of ['cast-looks', 'cast-views', 'cast-profile'] as const) ends(kind, state);
    }
    ends('cast-retrieve'); // a check the person asked for brings no new work
    ends('cast-looks', 'done', OTHER);
    await waitFor(() => expect(toasts()).not.toEqual([]));
    expect(toasts()).toEqual(["Old Gull's looks are ready."]);
  });
});

describe('useCastToasts — only to someone who is elsewhere', () => {
  it('on the draft itself its own work is seen arriving; another draft\'s is not', async () => {
    at(`/cast/drafts/${D}`);
    ends('cast-looks');
    ends('cast-looks', 'done', OTHER);
    await waitFor(() => expect(toasts()).not.toEqual([]));
    expect(toasts()).toEqual(["Old Gull's looks are ready."]);
  });

  it('on /cast/new the draft its click is creating is on its way to its page: no toast for that one', async () => {
    const answer = gate();
    server.use(http.post('/api/cast/drafts', () => HttpResponse.json({ draft: makeCastDraft({ images: [], batches: [] }) }, { status: 201 })));
    armBatches({ order: async (_n, body) => { await answer.opened; return accepted(body); } });
    const seen = recordRequests();
    at('/cast/new', []);
    await userEvent.click(screen.getByRole('button', { name: 'first batch' }));
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
    const before = seen.length;
    ends('cast-looks'); // done before its order was even answered
    ends('cast-looks', 'done', OTHER);
    await waitFor(() => expect(toasts()).toHaveLength(1));
    expect(seen.slice(before).map((r) => r.path), 'and its name was not even asked for').toEqual([`/api/cast/drafts/${OTHER}`]);
    answer.open();
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(`/cast/drafts/${D}`));
  });

  it('on /cast/new another draft\'s work is news: that page does not show it', async () => {
    at('/cast/new');
    ends('cast-looks', 'done', OTHER);
    ends('cast-profile');
    await waitFor(() => expect(toasts()).toEqual(["Old Gull's looks are ready.", "Bea's profile draft is ready."]));
  });

  it('the blank form is elsewhere', async () => {
    at('/cast/new/blank');
    ends('cast-views');
    await waitFor(() => expect(toasts()).toEqual(["Bea's views are ready."]));
  });

  it('whoever opens the draft while its name is being read is not told', async () => {
    const answer = gate();
    server.use(http.get('/api/cast/drafts/:id', async ({ params }) => {
      if (params.id === D) await answer.opened;
      return HttpResponse.json({ draft: makeCastDraft({ id: String(params.id) }) });
    }));
    const seen = recordRequests();
    const qc = at('/cast', []);
    ends('cast-looks');
    await waitFor(() => expect(seen).toHaveLength(1));
    await userEvent.click(screen.getByRole('button', { name: 'to the draft' }));
    answer.open();
    await waitFor(() => expect(qc.getQueryData(['cast-draft', D])).toBeDefined());
    ends('cast-views', 'done', OTHER);
    await waitFor(() => expect(toasts()).not.toEqual([]));
    expect(toasts()).toEqual(["Bea's views are ready."]);
  });
});

describe('useCastToasts — whose they are', () => {
  it('a name this browser has is not asked for again', async () => {
    const seen = recordRequests();
    at('/library');
    ends('cast-looks');
    await waitFor(() => expect(toasts()).toEqual(["Bea's looks are ready."]));
    expect(seen).toEqual([]);
  });

  it('one it has not is read once', async () => {
    const seen = recordRequests();
    at('/library', []);
    ends('cast-looks');
    await waitFor(() => expect(toasts()).toEqual(["Bea's looks are ready."]));
    expect(seen.map((r) => `${r.method} ${r.path}`)).toEqual([`GET /api/cast/drafts/${D}`]);
  });

  it('without a name, or when it cannot be read, the news still comes', async () => {
    server.use(http.get('/api/cast/drafts/:id', () => HttpResponse.json({ error: 'busy', hint: 'try again' }, { status: 409 })));
    at('/library', [makeCastDraftRow({ name: '' })]);
    ends('cast-looks');
    ends('cast-views', 'done', OTHER);
    await waitFor(() => expect(toasts()).toEqual(["Your character's looks are ready.", "Your character's views are ready."]));
  });
});
