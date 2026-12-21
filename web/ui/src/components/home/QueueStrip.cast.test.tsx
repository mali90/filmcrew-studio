// Cast creator jobs in the global queue strip. They share the queue with renders but are not runs:
// each row names what is really happening and opens the DRAFT it belongs to, and Cancel goes through
// the queue's own route with the job's run id — the queue number restarts at j1 with the server, so a
// stale tab cancelling by number could hit someone else's job.
//
// SPEC (A3-8, HANDOVER §3 "Queue"):
//   · cast-looks 'Generating looks', cast-views 'Generating views', cast-profile 'Drafting a profile' …
//     each linking to /cast/drafts/<id>; a malformed cast id gets no link; a voice mint gets none; a
//     run still links to /runs/<id>
//   · Cancel on a queued cast job is POST /api/queue/<encoded run id>/cancel, never by queue number and
//     never through /api/runs
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import type { GlobalLive } from '../../hooks/useGlobalEvents';
import { http, HttpResponse, server } from '../../test/msw';
import { recordRequests } from '../../test/cast';
import { QueueStrip } from './QueueStrip';

const globalLive = vi.hoisted(() => ({ state: { active: [], queued: [], lastRunStatus: null } as GlobalLive }));
vi.mock('../../hooks/useGlobalEvents', () => ({ useGlobalEvents: () => globalLive.state }));

const D = '20261212-100000-abcd';
const at = '2026-12-12T10:00:00.000Z';

function strip(state: Partial<GlobalLive>) {
  globalLive.state = { active: [], queued: [], lastRunStatus: null, ...state };
  const qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  render(<QueryClientProvider client={qc}><MemoryRouter><QueueStrip /></MemoryRouter></QueryClientProvider>);
  const row = (label: string) => screen.getByText(label).closest('li') as HTMLElement;
  return { row };
}

describe('QueueStrip — cast creator jobs', () => {
  it('says what each job is doing and opens its draft, never a run page', () => {
    const { row } = strip({
      active: [
        { id: 'j1', runId: `cast:${D}/b001`, lane: 'cast', kind: 'cast-looks', startedAt: at },
        { id: 'j2', runId: `cast:${D}/p1`, lane: 'plan', kind: 'cast-profile', startedAt: at },
        { id: 'j3', runId: 'voice-keeper', lane: 'spend', kind: 'mint-voice', startedAt: at },
        { id: 'j4', runId: 'web-20260704100000-ab12', lane: 'spend', kind: 'render', startedAt: at },
      ],
      queued: [
        { id: 'j5', runId: `cast:${D}/b002`, lane: 'cast', kind: 'cast-views', startedAt: null },
        { id: 'j6', runId: 'cast:../../evil/b001', lane: 'cast', kind: 'cast-edit', startedAt: null },
      ],
    });
    for (const label of ['Generating looks', 'Drafting a profile', 'Generating views']) {
      expect(within(row(label)).getByRole('link'), label).toHaveAttribute('href', `/cast/drafts/${D}`);
    }
    expect(within(row('Editing an image')).queryByRole('link'), 'an id that is not a draft id is never a path').not.toBeInTheDocument();
    expect(within(row('Minting a voice')).queryByRole('link')).not.toBeInTheDocument();
    expect(within(row('Rendering')).getByRole('link')).toHaveAttribute('href', '/runs/web-20260704100000-ab12');
    expect(document.body.innerHTML).not.toContain('/runs/cast');
  });

  it('cancels a queued cast job through the queue, by its run id — never by number', async () => {
    const seen = recordRequests();
    const runId = `cast:${D}/b002`;
    server.use(http.post('/api/queue/:id/cancel', ({ params }) => HttpResponse.json({ cancelled: 'queued', jobId: 'j5', runId: decodeURIComponent(String(params.id)) })));
    strip({ queued: [{ id: 'j5', runId, lane: 'cast', kind: 'cast-views', startedAt: null }] });
    await userEvent.click(screen.getByRole('button', { name: /^cancel/i }));
    await waitFor(() => expect(seen.filter((r) => r.method === 'POST')).toHaveLength(1));
    const [cancel] = seen.filter((r) => r.method === 'POST');
    expect(decodeURIComponent(cancel!.path)).toBe(`/api/queue/${runId}/cancel`);
    expect(cancel!.path).not.toContain('/j5/');
  });
});
