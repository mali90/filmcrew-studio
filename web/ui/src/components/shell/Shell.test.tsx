// The header's now-rendering pill opens the RUN that is working. A cast creator job
// (`cast:<draft>/<job>`, leg A2) shares the global queue but is not a run: the pill must never send
// the person to /runs/cast:… — and must still find a real run working beside it.
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useParams } from 'react-router-dom';
import type { GlobalLive } from '../../hooks/useGlobalEvents';
import { Shell } from './Shell';

const globalLive = vi.hoisted(() => ({
  state: { active: [], queued: [], lastRunStatus: null } as GlobalLive,
}));
vi.mock('../../hooks/useGlobalEvents', () => ({
  useGlobalEvents: () => globalLive.state,
}));

function RunProbe() {
  const { id } = useParams();
  return <div>run page {id}</div>;
}

function renderShell() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route element={<Shell />}>
            <Route path="/" element={<div>home</div>} />
            <Route path="/runs/:id" element={<RunProbe />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('Shell — the now-rendering pill and cast creator jobs', () => {
  it('shows no pill when only cast creator jobs are working (they have no run page)', async () => {
    globalLive.state = {
      active: [
        { id: 'j1', runId: 'cast:20261212-100000-abcd/b001', lane: 'cast', kind: 'cast-looks', startedAt: '2026-12-12T10:00:00.000Z' },
        { id: 'j2', runId: 'cast:20261212-100000-abcd/p1', lane: 'plan', kind: 'cast-profile', startedAt: '2026-12-12T10:00:00.000Z' },
      ],
      queued: [],
      lastRunStatus: null,
    };
    renderShell();
    await screen.findByText('home');
    expect(screen.queryByRole('button', { name: /Rendering…|Planning…/ })).not.toBeInTheDocument();
  });

  it('with a run working beside a cast job, the pill opens the RUN', async () => {
    globalLive.state = {
      active: [
        { id: 'j1', runId: 'cast:20261212-100000-abcd/p1', lane: 'plan', kind: 'cast-profile', startedAt: '2026-12-12T10:00:00.000Z' },
        { id: 'j2', runId: 'web-run-1', lane: 'free', kind: 'assemble', startedAt: '2026-12-12T10:00:00.000Z' },
      ],
      queued: [],
      lastRunStatus: null,
    };
    renderShell();
    await userEvent.click(await screen.findByRole('button', { name: /Rendering…/ }));
    expect(await screen.findByText('run page web-run-1')).toBeInTheDocument();
  });
});
