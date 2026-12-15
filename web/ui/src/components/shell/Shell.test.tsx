// The header's now-rendering pill opens what is working: the RUN, or while none is, the character draft a
// cast creator job (`cast:<draft>/<job>`) belongs to. Such a job shares the global queue but is not a run:
// the pill must never send the person to /runs/cast:… or call it a render — and must still find a real run
// working beside it. A voice mint has no page, so it has no pill. On a phone the pill is a dot: its words are
// always its name.
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useParams } from 'react-router-dom';
import type { QueueItem } from '../../../../shared/api-types';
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
function DraftProbe() {
  const { id } = useParams();
  return <div>draft page {id}</div>;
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
            <Route path="/cast/drafts/:id" element={<DraftProbe />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const D = '20261212-100000-abcd';
const at = '2026-12-12T10:00:00.000Z';
const working = (...active: QueueItem[]) => { globalLive.state = { active, queued: [], lastRunStatus: null }; };
const LOOKS: QueueItem = { id: 'j1', runId: `cast:${D}/b001`, lane: 'cast', kind: 'cast-looks', startedAt: at };
const PROFILE: QueueItem = { id: 'j2', runId: `cast:${D}/p1`, lane: 'plan', kind: 'cast-profile', startedAt: at };
const VOICE: QueueItem = { id: 'j3', runId: 'voice-keeper', lane: 'spend', kind: 'mint-voice', startedAt: at };
const pill = () => screen.queryByRole('button', { name: /…$/ });

describe('Shell — the now-rendering pill and cast creator jobs', () => {
  it('with only cast jobs working it says what they do, and opens their draft', async () => {
    working(PROFILE, LOOKS);
    renderShell();
    await screen.findByText('home');
    expect(pill(), 'the images first: they are what is being paid for').toHaveTextContent(/^Generating looks…$/);
    await userEvent.click(pill()!);
    expect(await screen.findByText(`draft page ${D}`)).toBeInTheDocument();
  });

  it('a profile being drafted is no film being planned, though it is on the same lane', async () => {
    working(PROFILE);
    renderShell();
    await screen.findByText('home');
    expect(pill()).toHaveTextContent(/^Drafting a profile…$/);
    await userEvent.click(pill()!);
    expect(await screen.findByText(`draft page ${D}`)).toBeInTheDocument();
  });

  it.each([
    ['cast-looks', 'Generating looks…'], ['cast-views', 'Generating views…'], ['cast-edit', 'Editing an image…'],
    ['cast-retrieve', 'Checking for finished images…'], ['cast-profile', 'Drafting a profile…'],
  ] as const)('is called by all of its words: %s is "%s"', async (kind, words) => {
    working({ ...LOOKS, kind });
    renderShell();
    await screen.findByText('home');
    expect(pill()).toHaveAccessibleName(words);
  });

  it('a voice mint shows no pill, and hides nobody else\'s', async () => {
    working(VOICE);
    const { unmount } = renderShell();
    await screen.findByText('home');
    expect(pill()).not.toBeInTheDocument();
    unmount();
    working(VOICE, LOOKS);
    renderShell();
    await screen.findByText('home');
    expect(pill()).toHaveTextContent(/^Generating looks…$/);
  });

  it('a cast job that names no draft has nowhere to send anyone', async () => {
    working({ ...LOOKS, runId: 'cast:../../evil/b001' });
    renderShell();
    await screen.findByText('home');
    expect(pill()).not.toBeInTheDocument();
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
