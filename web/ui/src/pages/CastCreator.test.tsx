// The creator page around its steps: the stream behind a draft, what this browser remembers, and the
// ways a draft can be missing. (Opening on the right step, moving between steps and the rail's contents
// are in CastCreator.frame.test.tsx.)
//
// SPEC (A3-3):
//   · one live stream per open draft — none on /cast/new, and it closes with the page
//   · going straight from one draft to another carries nothing over: its step, its stream, its dialog
//   · a remembered step that is locked by now, or is no step at all, gives way to the derived one
//   · the unsaved brief comes back from 'kva-cast-brief'; a damaged one is a blank one
//   · 'Pick up your last draft' is offered only for a draft that still answers and is unfinished, and
//     opens it on its own step; opening a draft makes it the last one; a saved one is forgotten
//   · a draft deleted elsewhere is gone here too; a read that merely failed is not, and can be repeated
//   · Views and Profile lead on to the next step, from the rail and from the end of the main column — which
//     both end in how far the words are saved and the way to discard them: at any width, one of the two shows
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CastDraft } from '../../../shared/api-types';
import { changesIn, recordRequests, requestsTo } from '../test/cast';
import { arrivedAt, focusedOnStep, rail, railButton, renderCreator, stepButton, stepHeading } from '../test/creator';
import { CAST_DRAFT_ID as D, makeCastDraft } from '../test/fixtures';
import { MockEventSource } from '../test/mock-event-source';
import { http, HttpResponse, server } from '../test/msw';
import { installStorage, PAID_CONFIRMED } from '../test/storage';
import CastCreatorPage from './CastCreator';

const DRAFT_PATH = `/cast/drafts/${D}`;
const STREAM = `/api/cast/drafts/${D}/events`;
const LAST = 'kva-cast-last-draft';
const STEP = `kva-cast-step:${D}`;
const serve = (draft: CastDraft) => server.use(http.get('/api/cast/drafts/:id', () => HttpResponse.json({ draft })));
const answer = (status: number, error: string) => server.use(http.get('/api/cast/drafts/:id', () => HttpResponse.json({ error, hint: 'h' }, { status })));
const chosen = () => makeCastDraft({ selection: { hero: 'i002', views: [], descriptions: {} } });

let restoreStorage: () => void;
beforeEach(() => { restoreStorage = installStorage(PAID_CONFIRMED); });
afterEach(() => restoreStorage());

describe('CastCreator — the live stream', () => {
  it('a draft page holds exactly one, through every step, and closes it when it goes', async () => {
    serve(chosen());
    const page = renderCreator(DRAFT_PATH);
    await focusedOnStep('views');
    await userEvent.click(stepButton('Profile'));
    await userEvent.click(stepButton('Look'));
    await focusedOnStep('look');
    expect([...MockEventSource.instances.entries()].map(([url, opened]) => [url, opened.length])).toEqual([[STREAM, 1]]);
    expect(MockEventSource.openCount(STREAM)).toBe(1);
    page.unmount();
    expect(MockEventSource.openCount(STREAM)).toBe(0);
  });

  it('a new character has none, even with a last draft to pick up', async () => {
    localStorage.setItem(LAST, D);
    renderCreator('/cast/new');
    await screen.findByRole('link', { name: 'Pick up your last draft' });
    expect(MockEventSource.instances.size).toBe(0);
  });
});

describe('CastCreator — from one draft to another', () => {
  it('opens the other one fresh (the router keeps one page for both)', async () => {
    const OTHER = '20261212-120000-0001';
    localStorage.setItem(`kva-cast-step:${OTHER}`, 'save');
    const named = (id: string) => ({ draft: makeCastDraft({ id, brief: { ...makeCastDraft().brief, name: id === OTHER ? 'Gull' : 'Bea' } }) });
    server.use(http.get('/api/cast/drafts/:id', ({ params }) => HttpResponse.json(named(String(params.id)))));
    const client = new QueryClient();
    client.setQueryData(['cast-draft', OTHER], named(OTHER)); // seen before: no loading state comes between the two
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[DRAFT_PATH]}>
          <Link to={`/cast/drafts/${OTHER}`}>the other draft</Link>
          <Routes><Route path="/cast/drafts/:id" element={<CastCreatorPage />} /></Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await focusedOnStep('look');
    await userEvent.click(railButton(/discard draft/i));
    expect(within(screen.getByRole('dialog')).getByText(/This deletes Bea/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('link', { name: 'the other draft' }));
    await focusedOnStep('save');
    expect(screen.getByRole('heading', { level: 1, name: 'Gull' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog'), 'a dialog about Bea must not turn into one about Gull').not.toBeInTheDocument();
    expect([MockEventSource.openCount(STREAM), MockEventSource.openCount(`/api/cast/drafts/${OTHER}/events`)]).toEqual([0, 1]);
    expect(localStorage.getItem(STEP), 'nothing was written for the first').toBeNull();
  });
});

describe('CastCreator — what this browser remembers', () => {
  it.each([['views', 'locked by now: no look is chosen'], ['constructor', 'no step at all']])('a remembered "%s" (%s) gives way to the derived step', async (remembered) => {
    localStorage.setItem(STEP, remembered);
    renderCreator(DRAFT_PATH);
    await focusedOnStep('look');
  });

  it('the unsaved brief is back after a reload, and opens the steps it allows', async () => {
    localStorage.setItem('kva-cast-brief', JSON.stringify({ name: 'Gull', description: 'A nervous dragon', look: '', style: 'anime', model: 'nano-banana-3@fal' }));
    const seen = recordRequests();
    renderCreator('/cast/new');
    expect(await screen.findByRole('heading', { level: 1, name: 'Gull' })).toBeInTheDocument();
    expect(rail()).toHaveTextContent('Anime');
    expect(rail()).toHaveTextContent('Nano Banana 3 on fal.ai');
    await userEvent.click(stepButton('Look'));
    await focusedOnStep('look');
    expect(stepButton('Views')).toHaveAttribute('aria-disabled', 'true');
    expect(changesIn(seen)).toEqual([]);
  });

  it.each(['{not json', 'null', '{"description":7,"style":"no-such-style"}'])('a damaged brief (%s) is a blank one', async (stored) => {
    localStorage.setItem('kva-cast-brief', stored);
    renderCreator('/cast/new');
    await stepHeading('describe');
    expect(screen.getByRole('heading', { level: 1, name: 'New character' })).toBeInTheDocument();
    expect(rail(), 'the recommended style').toHaveTextContent('3D animated');
    expect(stepButton('Look')).toHaveAttribute('aria-disabled', 'true');
  });

  it('the last draft is picked up on its own step', async () => {
    localStorage.setItem(LAST, D);
    serve(chosen());
    renderCreator('/cast/new');
    await userEvent.click(await screen.findByRole('link', { name: 'Pick up your last draft' }));
    await arrivedAt(DRAFT_PATH);
    await focusedOnStep('views');
  });

  it('a draft that was saved is not one to pick up — and opening it forgets it', async () => {
    localStorage.setItem(LAST, D);
    serve(makeCastDraft({ status: 'committed', commit: { slug: 'bea', mode: 'create' } }));
    const seen = recordRequests();
    const first = renderCreator('/cast/new');
    await stepHeading('describe');
    await waitFor(() => expect(requestsTo(seen, 'GET', `/api/cast/drafts/${D}`)).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole('link', { name: 'Pick up your last draft' })).not.toBeInTheDocument();
    first.unmount();

    renderCreator(DRAFT_PATH);
    await focusedOnStep('look');
    expect(localStorage.getItem(LAST)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Discard draft' }), 'it goes with its character').not.toBeInTheDocument();
  });

  it('a last draft that is no draft id is never asked for', async () => {
    localStorage.setItem(LAST, '../profiles');
    const seen = recordRequests();
    renderCreator('/cast/new');
    await stepHeading('describe');
    await new Promise((r) => setTimeout(r, 50));
    expect(seen.map((r) => r.path)).toEqual(['/api/cast/image-models']);
    expect(screen.queryByRole('link', { name: 'Pick up your last draft' })).not.toBeInTheDocument();
  });

  it('opening a draft makes it the last one', async () => {
    renderCreator(DRAFT_PATH);
    await focusedOnStep('look');
    expect(localStorage.getItem(LAST)).toBe(D);
  });
});

describe('CastCreator — a draft that does not answer', () => {
  it('deleted in another tab, it is gone here too', async () => {
    renderCreator(DRAFT_PATH);
    await focusedOnStep('look');
    answer(404, 'no such draft');
    act(() => { MockEventSource.emit(STREAM, { type: 'draft', draftId: D, status: 'deleted', active: 0, updatedAt: '2026-12-12T11:00:00.000Z' }); });
    expect(await screen.findByText('No such draft')).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Character steps' })).not.toBeInTheDocument();
  });

  it('an address that is no draft\'s is told the same, not offered a retry', async () => {
    answer(400, 'not a draft id');
    renderCreator('/cast/drafts/bogus');
    expect(await screen.findByText('No such draft')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to Cast' })).toHaveAttribute('href', '/cast');
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
  });

  it('a re-read that fails leaves the page as it was', async () => {
    renderCreator(DRAFT_PATH);
    await focusedOnStep('look');
    const seen = recordRequests();
    answer(500, 'disk trouble');
    act(() => { MockEventSource.emit(STREAM, { type: 'batch', draftId: D, batchId: 'b001', state: 'done' }); });
    await waitFor(() => expect(requestsTo(seen, 'GET', `/api/cast/drafts/${D}`).length).toBeGreaterThan(1), { timeout: 3000 });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getByRole('heading', { level: 1, name: 'Bea' })).toBeInTheDocument();
  });

  it('a first read that fails is not "no such draft", and can be repeated', async () => {
    answer(500, 'disk trouble');
    renderCreator(DRAFT_PATH);
    expect(await screen.findByText('disk trouble', {}, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.queryByText('No such draft')).not.toBeInTheDocument();
    serve(makeCastDraft());
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await focusedOnStep('look');
  });
});

describe('CastCreator — the way forward', () => {
  it('leads from Views to Profile to Save, from either copy of the button', async () => {
    serve(chosen());
    renderCreator(DRAFT_PATH);
    await focusedOnStep('views');
    const copies = screen.getAllByRole('button', { name: 'Next: profile' });
    expect(copies, 'the rail, and the end of the main column below lg').toHaveLength(2);
    await userEvent.click(copies.find((b) => !rail().contains(b))!);
    await focusedOnStep('profile');
    await userEvent.click(railButton(/next: save/i));
    await focusedOnStep('save');
    expect(localStorage.getItem(STEP)).toBe('save');
  });

  it('what ends the rail ends the main column too, where there is no rail: a draft can be discarded at any width', async () => {
    renderCreator(DRAFT_PATH);
    await focusedOnStep('look');
    const discard = screen.getAllByRole('button', { name: 'Discard draft' });
    const saved = screen.getAllByRole('status').filter((el) => el.textContent!.startsWith('Draft saved'));
    for (const copies of [screen.getAllByRole('button', { name: 'Use this look' }), discard, saved]) {
      // No stylesheet here, so the classes say at which widths a copy is `display: none`. A live region that is not
      // would be read out twice.
      expect(copies.map((el) => [!!el.closest('.lg\\:hidden'), !!el.closest('.hidden.lg\\:block')])).toEqual([[true, false], [false, true]]);
    }
    await userEvent.click(discard[0]!);
    expect(within(screen.getByRole('dialog', { name: 'Discard this draft?' })).getByText(/This deletes Bea/)).toBeInTheDocument();
  });
});
