// The queue strip row by row: what each is called, where it leads, and which route its Cancel takes.
// (Every cast kind's label and link, and the cancel of a cast job, are in QueueStrip.cast.test.tsx.)
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import type { QueueItem } from '../../../../shared/api-types';
import type { GlobalLive } from '../../hooks/useGlobalEvents';
import { recordRequests } from '../../test/cast';
import { CAST_DRAFT_ID as D, makeCastDraft, makeCastDraftRow } from '../../test/fixtures';
import { http, HttpResponse, server } from '../../test/msw';
import { QueueStrip } from './QueueStrip';

const globalLive = vi.hoisted(() => ({ state: { active: [], queued: [], lastRunStatus: null } as GlobalLive }));
vi.mock('../../hooks/useGlobalEvents', () => ({ useGlobalEvents: () => globalLive.state }));

const job = (runId: string, lane: QueueItem['lane'], kind: QueueItem['kind']): QueueItem => ({ id: 'j1', runId, lane, kind, startedAt: null });
const LOOKS = job(`cast:${D}/b001`, 'cast', 'cast-looks');

function strip(state: Partial<GlobalLive>, cached: [string[], unknown][] = []) {
  globalLive.state = { active: [], queued: [], lastRunStatus: null, ...state };
  const qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  for (const [key, data] of cached) qc.setQueryData(key, data);
  render(<QueryClientProvider client={qc}><MemoryRouter><QueueStrip /></MemoryRouter></QueryClientProvider>);
}

describe('QueueStrip — what a job is called', () => {
  it('a cast job goes by its character, as the Cast page listed it', () => {
    strip({ active: [LOOKS] }, [[['cast-drafts'], { drafts: [makeCastDraftRow({ id: '20261212-120000-0001', name: 'Old Gull' }), makeCastDraftRow()] }]]);
    const row = screen.getByText('Generating looks').closest('li')!;
    expect(within(row).getByRole('link', { name: 'Bea' })).toHaveAttribute('href', `/cast/drafts/${D}`);
  });

  it('…or as its own page last had it, which is newer', () => {
    strip({ active: [LOOKS] }, [
      [['cast-drafts'], { drafts: [makeCastDraftRow({ name: 'Bee' })] }],
      [['cast-draft', D], { draft: makeCastDraft() }],
    ]);
    expect(screen.getByRole('link')).toHaveTextContent(/^Bea$/);
  });

  it('…and is a "draft" when this browser knows no name for it: a label is not worth a request', async () => {
    const seen = recordRequests();
    strip({ active: [LOOKS], queued: [{ ...job(`cast:20261212-120000-0001/b001`, 'cast', 'cast-views'), id: 'j2' }] },
      [[['cast-drafts'], { drafts: [makeCastDraftRow({ id: '20261212-120000-0001', name: '' })] }]]);
    expect(screen.getAllByRole('link').map((a) => a.textContent), 'one never read, one never named').toEqual(['draft', 'draft']);
    await new Promise((r) => setTimeout(r, 50));
    expect(seen).toEqual([]);
  });

  it('a run goes by its id, to its run page', () => {
    strip({ active: [job('web-20260704100000-ab12', 'spend', 'render')] });
    expect(screen.getByRole('link', { name: 'web-20260704100000-ab12' })).toHaveAttribute('href', '/runs/web-20260704100000-ab12');
  });
});

describe('QueueStrip — cancel', () => {
  // Only a run id belongs in the run route: it answers anything else with a 404, and the job goes on.
  // Two mints of one character have one run id, and queue numbers start over with the server: a mint takes both.
  for (const [what, how, item, path, body] of [
    ['a run', 'its run', job('web-queued-1', 'spend', 'render'), '/api/runs/web-queued-1/cancel', undefined],
    ['a cast job', 'the queue, by its run id', LOOKS, `/api/queue/cast:${D}/b001/cancel`, undefined],
    ['a voice mint', 'the queue, by its number and its run id', { ...job('voice-keeper', 'spend', 'mint-voice'), id: 'j7' }, '/api/queue/j7/cancel', { runId: 'voice-keeper' }],
  ] as const) {
    it(`${what} is cancelled through ${how}`, async () => {
      const seen = recordRequests(/^\/api\//);
      server.use(
        http.post('/api/runs/:id/cancel', () => HttpResponse.json({ cancelled: 'queued' })),
        http.post('/api/queue/:id/cancel', () => HttpResponse.json({ cancelled: 'queued' })),
      );
      strip({ queued: [item] });
      await userEvent.click(screen.getByRole('button', { name: /^cancel queued/i }));
      await waitFor(() => expect(seen).toHaveLength(1));
      expect(`${seen[0]!.method} ${decodeURIComponent(seen[0]!.path)}`).toBe(`POST ${path}`);
      expect(seen[0]!.json).toEqual(body);
    });
  }
});
