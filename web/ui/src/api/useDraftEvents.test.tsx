// The creator's live stream, as useRunEvents.test.tsx pins the run page's: what the hook does to the
// React Query caches and when it opens and closes its one EventSource. A batch of eight images
// prints some twenty-four protocol lines — without the debounce each one would refetch the draft.
//
// SPEC (A3-1), with MockEventSource:
//   · GET /api/cast/drafts/:id/events opens while a draft id is given, and only then
//   · the snapshot seeds ['cast-draft', id] with {draft} and schedules no refetch of it; the profile text,
//     which is not in it, is read again
//   · isStreamed(id) while the stream is up, and only then: the global stream leaves the draft to it
//   · any other event invalidates its keys (draft-events.ts) once, 150 ms after the last of a burst:
//     5 events → exactly one invalidation of ['cast-draft', id], and none before
//   · profile → ['cast-draft-profile', id]; draft → that and ['cast-drafts'] — each once for the whole burst
//   · the stream closes on unmount (a pending invalidation goes with it) and reopens on an id change
import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { CastDraftEvent } from '../../../shared/api-types';
import { CAST_DRAFT_ID, makeCastDraft } from '../test/fixtures';
import { MockEventSource } from '../test/mock-event-source';
import { isStreamed, useDraftEvents } from './useDraftEvents';

const A = CAST_DRAFT_ID;
const B = '20261212-110000-0f0f';
const urlOf = (id: string) => `/api/cast/drafts/${id}/events`;
const image = (n: number): CastDraftEvent => ({ type: 'image', draftId: A, batchId: 'b001', imageId: `i00${n}`, state: 'done' });

function Probe({ id }: { id: string | undefined }) {
  useDraftEvents(id);
  return null;
}

async function mount(id: string | undefined) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidate = vi.spyOn(client, 'invalidateQueries');
  const tree = (next: string | undefined) => <QueryClientProvider client={client}><Probe id={next} /></QueryClientProvider>;
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(tree(id)); });
  const emit = (target: string, event: CastDraftEvent) => act(() => { MockEventSource.emit(urlOf(target), event); });
  const keys = () => invalidate.mock.calls.map((c) => JSON.stringify(c[0]?.queryKey));
  const countOf = (key: unknown[]) => keys().filter((k) => k === JSON.stringify(key)).length;
  return { client, invalidate, emit, countOf, keys, rerender: (next: string | undefined) => act(() => { view.rerender(tree(next)); }), unmount: () => act(() => { view.unmount(); }) };
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] }); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

function visibility() {
  const state = vi.spyOn(document, 'visibilityState', 'get');
  return (next: DocumentVisibilityState) => act(async () => {
    state.mockReturnValue(next);
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

describe('useDraftEvents', () => {
  it('the snapshot seeds the draft query and does not refetch it', async () => {
    const { client, emit, countOf } = await mount(A);
    expect(MockEventSource.openCount(urlOf(A))).toBe(1);
    const draft = makeCastDraft({ brief: { name: 'Bea', description: 'From the stream', look: '', style: 'anime' } });
    emit(A, { type: 'snapshot', draft });
    expect(client.getQueryData(['cast-draft', A])).toEqual({ draft });
    act(() => { vi.advanceTimersByTime(1000); });
    expect(countOf(['cast-draft', A]), 'a snapshot is fresh: no refetch is scheduled for it').toBe(0);
    expect(countOf(['cast-draft-profile', A]), 'a reconnect may have missed the profile draft that landed').toBe(1);
  });

  it('answers for its draft while it is up: not before, not while it is down, not once it is closed', async () => {
    MockEventSource.autoOpen = false;
    const { unmount } = await mount(A);
    const [stream] = MockEventSource.instances.get(urlOf(A))!;
    expect(isStreamed(A), 'still connecting').toBe(false);
    act(() => stream!.onopen?.());
    expect([isStreamed(A), isStreamed(B)]).toEqual([true, false]);
    act(() => stream!.onerror?.());
    expect(isStreamed(A)).toBe(false);
    act(() => stream!.onopen?.());
    expect(isStreamed(A)).toBe(true);
    unmount();
    expect(isStreamed(A)).toBe(false);
  });

  it('a burst of 5 events is ONE invalidation, 150 ms after the last', async () => {
    const { emit, countOf } = await mount(A);
    for (let n = 1; n <= 5; n += 1) {
      emit(A, image(n));
      act(() => { vi.advanceTimersByTime(20); });
    }
    act(() => { vi.advanceTimersByTime(129); });
    expect(countOf(['cast-draft', A]), '149 ms after the last event: still waiting').toBe(0);
    act(() => { vi.advanceTimersByTime(1); });
    expect(countOf(['cast-draft', A]), '150 ms after the last event: one refetch for the whole burst').toBe(1);
    act(() => { vi.advanceTimersByTime(1000); });
    expect(countOf(['cast-draft', A])).toBe(1);
  });

  it('a profile event refetches the profile text; a draft event the Cast page list', async () => {
    const { emit, countOf } = await mount(A);
    emit(A, { type: 'profile', draftId: A, state: 'ready' });
    act(() => { vi.advanceTimersByTime(150); });
    expect(countOf(['cast-draft-profile', A])).toBe(1);
    expect(countOf(['cast-draft', A])).toBe(1);
    emit(A, { type: 'draft', draftId: A, status: 'open', active: 0, updatedAt: '2026-12-12T10:05:00.000Z' });
    act(() => { vi.advanceTimersByTime(150); });
    expect(countOf(['cast-drafts'])).toBe(1);
    expect(countOf(['cast-draft', A])).toBe(2);
    expect(countOf(['cast-draft-profile', A]), 'it may have been the text that was changed, in another tab').toBe(2);
  });

  it('a profile draft that ends says so three times: the text is read again once', async () => {
    const { emit, countOf } = await mount(A);
    const moved: CastDraftEvent = { type: 'draft', draftId: A, status: 'open', active: 0, updatedAt: '2026-12-12T10:05:00.000Z' };
    for (const event of [moved, { type: 'profile', draftId: A, state: 'ready' } as const, moved]) {
      emit(A, event);
      act(() => { vi.advanceTimersByTime(100); });
    }
    expect(countOf(['cast-draft-profile', A])).toBe(0);
    act(() => { vi.advanceTimersByTime(1000); });
    expect(['cast-draft-profile', 'cast-draft'].map((key) => countOf([key, A]))).toEqual([1, 1]);
  });

  it('an event it cannot read is ignored, not thrown', async () => {
    const { invalidate } = await mount(A);
    expect(MockEventSource.openCount(urlOf(A))).toBe(1);
    act(() => { for (const es of MockEventSource.instances.get(urlOf(A)) ?? []) es.onmessage?.(new MessageEvent('message', { data: 'not json' })); });
    act(() => { vi.advanceTimersByTime(1000); });
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('closes on unmount, taking a pending refetch with it', async () => {
    const { emit, countOf, unmount } = await mount(A);
    expect(MockEventSource.openCount(urlOf(A))).toBe(1);
    emit(A, image(1));
    unmount();
    expect(MockEventSource.openCount(urlOf(A))).toBe(0);
    act(() => { vi.advanceTimersByTime(1000); });
    expect(countOf(['cast-draft', A])).toBe(0);
  });

  it('reopens on the new draft when the id changes, and opens nothing without one', async () => {
    const { rerender, emit, countOf } = await mount(A);
    rerender(B);
    expect(MockEventSource.openCount(urlOf(A))).toBe(0);
    expect(MockEventSource.openCount(urlOf(B))).toBe(1);
    emit(B, { type: 'batch', draftId: B, batchId: 'b001', state: 'running' });
    act(() => { vi.advanceTimersByTime(150); });
    expect(countOf(['cast-draft', B])).toBe(1);
    rerender(undefined);
    expect(MockEventSource.openCount(urlOf(B))).toBe(0);
  });

  it('a deletion cannot disappear in the debounce window when the tab hides', async () => {
    const show = visibility();
    const { emit, countOf } = await mount(A);
    emit(A, { type: 'draft', draftId: A, status: 'deleted', active: 0, updatedAt: '2026-12-18T00:00:00.000Z' });
    await show('hidden');
    act(() => { vi.advanceTimersByTime(200); });
    expect(countOf(['cast-draft', A])).toBe(1);
    expect(countOf(['cast-drafts'])).toBe(1);
  });

  it('if the draft vanished while away and no snapshot comes, one read checks for a 404', async () => {
    const show = visibility();
    const { countOf } = await mount(A);
    await show('hidden');
    await show('visible');
    const stream = MockEventSource.instances.get(urlOf(A))!.at(-1)!;
    act(() => { stream.onerror?.(); stream.onerror?.(); });
    expect(countOf(['cast-draft', A])).toBe(1);
    expect(isStreamed(A)).toBe(false);
  });

  it('hidden tabs release their HTTP connection and pending refetch, then catch up from one new snapshot', async () => {
    const show = visibility();
    const { emit, client, countOf, unmount } = await mount(A);
    expect(isStreamed(A)).toBe(true);
    emit(A, image(1));
    await show('hidden');
    expect(MockEventSource.openCount(urlOf(A))).toBe(0);
    expect(isStreamed(A), 'the global stream can stand in for this draft').toBe(false);
    // A late event on the closed stream must not seed the cache or start a new timer.
    emit(A, { type: 'snapshot', draft: makeCastDraft() });
    emit(A, image(2));
    act(() => { vi.advanceTimersByTime(500); });
    expect(client.getQueryData(['cast-draft', A])).toBeUndefined();
    expect(countOf(['cast-draft', A])).toBe(0);
    await show('visible');
    await show('visible');
    expect(MockEventSource.openCount(urlOf(A))).toBe(1);
    expect(isStreamed(A)).toBe(true);
    const draft = makeCastDraft({ updatedAt: '2026-12-18T00:00:00.000Z' });
    emit(A, { type: 'snapshot', draft });
    expect(client.getQueryData(['cast-draft', A])).toEqual({ draft });
    expect(countOf(['cast-draft-profile', A]), 'the text may have changed while away').toBe(1);
    unmount();
    await show('hidden');
    await show('visible');
    expect(MockEventSource.openCount(urlOf(A))).toBe(0);
    expect(isStreamed(A)).toBe(false);
  });

  it('mounted or navigated in the background, streams only the draft that becomes visible', async () => {
    const show = visibility();
    await show('hidden');
    const { rerender } = await mount(A);
    expect(MockEventSource.openCount(urlOf(A))).toBe(0);
    rerender(B);
    expect(MockEventSource.openCount(urlOf(B))).toBe(0);
    await show('visible');
    expect(MockEventSource.openCount(urlOf(A))).toBe(0);
    expect(MockEventSource.openCount(urlOf(B))).toBe(1);
    expect([isStreamed(A), isStreamed(B)]).toEqual([false, true]);
    await show('hidden');
    rerender(undefined);
    await show('visible');
    expect(MockEventSource.openCount(urlOf(B))).toBe(0);
  });
});
