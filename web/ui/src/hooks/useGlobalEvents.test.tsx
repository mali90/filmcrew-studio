// The global stream is a shared, refcounted singleton: N subscribers must cost ONE connection
// (browsers cap ~6 per origin — the shell, queue strip, and notifications would eat three).
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import type { GlobalEvent } from '../../../shared/api-types';
import { useDraftEvents } from '../api/useDraftEvents';
import { MockEventSource } from '../test/mock-event-source';
import { useGlobalEvent, useGlobalEvents } from './useGlobalEvents';

function ActiveCount({ label }: { label: string }) {
  const { active } = useGlobalEvents();
  return <div data-testid={label}>{active.length}</div>;
}

function renderSubscribers() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ActiveCount label="a" />
      <ActiveCount label="b" />
      <ActiveCount label="c" />
    </QueryClientProvider>,
  );
}

describe('useGlobalEvents', () => {
  it('three subscribers share ONE /api/events connection and all fold the same events', () => {
    const { unmount } = renderSubscribers();
    expect(MockEventSource.openCount('/api/events')).toBe(1);

    act(() => {
      MockEventSource.emit('/api/events', {
        type: 'queue',
        active: [{ id: 1, runId: 'r1', lane: 'spend', kind: 'render', startedAt: 'now' }],
        queued: [],
      });
    });
    expect(screen.getByTestId('a')).toHaveTextContent('1');
    expect(screen.getByTestId('b')).toHaveTextContent('1');
    expect(screen.getByTestId('c')).toHaveTextContent('1');

    // last unsubscriber closes the stream (no leaked connections between pages)
    unmount();
    expect(MockEventSource.openCount('/api/events')).toBe(0);
  });

  // `GET /api/cast/drafts` reads every draft on disk, so a key too many — or the same key once per
  // subscriber — is work the server does for nothing.
  it('each event makes exactly its own views stale, once, however many are listening', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(qc, 'invalidateQueries');
    render(<QueryClientProvider client={qc}><ActiveCount label="a" /><ActiveCount label="b" /><ActiveCount label="c" /></QueryClientProvider>);
    const staleAfter = (event: GlobalEvent) => {
      invalidate.mockClear();
      act(() => { MockEventSource.emit('/api/events', event); });
      return invalidate.mock.calls.map(([filters]) => filters?.queryKey);
    };
    const moved = (status: 'open' | 'committing' | 'committed' | 'deleted') => staleAfter({ type: 'cast-status', draftId: 'd1', status, active: 1, updatedAt: 'now' });
    for (const keys of [
      staleAfter({ type: 'cast-status', draftId: 'd1', status: 'open', slug: 'bea', active: 0, updatedAt: 'now' }),
      staleAfter({ type: 'cast-changed', slug: 'bea', deleted: true }),
    ]) {
      expect(keys).toContainEqual(['cast-characters']);
      expect(keys).toContainEqual(['cast-history', 'bea']);
    }
    for (const event of [
      { type: 'cast-changed' } as const,
      { type: 'snapshot' as const, queue: { active: [], queued: [] } },
    ]) {
      expect(staleAfter(event)).toContainEqual(['cast-history']);
      expect(staleAfter(event)).toContainEqual(['cast-references']);
    }
    expect(moved('open')).toEqual([['cast-drafts'], ['cast-draft', 'd1'], ['cast-draft-profile', 'd1']]);
    for (const status of ['committing', 'committed'] as const) expect(moved(status), 'it is in the cast by now').toContainEqual(['cast-characters']);
    expect(moved('deleted'), 'the cast is as it was').not.toContainEqual(['cast-characters']);
    expect(staleAfter({ type: 'job-status', jobId: 'cast:d1/b001', draftId: 'd1', batchId: 'b001', kind: 'cast-looks', state: 'done' })).toEqual([['cast-draft', 'd1']]);
    expect(staleAfter({ type: 'run-status', runId: 'r1', status: 'review' })).toEqual([['runs']]);
    expect(staleAfter({ type: 'queue', active: [], queued: [] })).toEqual([]);
    expect(staleAfter({ type: 'run-activity', runId: 'r1', eventType: 'log' })).toEqual([]);
  });

  // The server says the same of a cast draft on both streams. The draft's own waits for a burst to end.
  it('leaves an open draft to its own stream while that is up, and stands in for it while it is down', async () => {
    MockEventSource.autoOpen = false;
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(qc, 'invalidateQueries');
    const Open = () => { useDraftEvents('d1'); return null; };
    render(<QueryClientProvider client={qc}><ActiveCount label="a" /><Open /></QueryClientProvider>);
    const [own] = MockEventSource.instances.get('/api/cast/drafts/d1/events')!;
    const staleAfter = (event: GlobalEvent) => {
      invalidate.mockClear();
      act(() => { MockEventSource.emit('/api/events', event); });
      return invalidate.mock.calls.map(([filters]) => filters?.queryKey);
    };
    const moved = (draftId: string): GlobalEvent => ({ type: 'cast-status', draftId, status: 'open', active: 0, updatedAt: 'now' });
    const ended = (kind: 'cast-looks' | 'cast-profile'): GlobalEvent => ({ type: 'job-status', jobId: 'cast:d1/x', draftId: 'd1', batchId: null, kind, state: 'done' });

    act(() => own!.onopen?.());
    expect(staleAfter(moved('d1')), 'its card is still this stream\'s').toEqual([['cast-drafts']]);
    expect(staleAfter(ended('cast-looks'))).toEqual([]);
    expect(staleAfter(ended('cast-profile'))).toEqual([]);
    expect(staleAfter(moved('d2')), 'a draft nobody has open').toEqual([['cast-drafts'], ['cast-draft', 'd2'], ['cast-draft-profile', 'd2']]);

    act(() => own!.onerror?.());
    expect(staleAfter(moved('d1')), 'the text of its profile too: one saved by hand is announced as this').toEqual([['cast-drafts'], ['cast-draft', 'd1'], ['cast-draft-profile', 'd1']]);
    expect(staleAfter(ended('cast-profile'))).toEqual([['cast-draft', 'd1'], ['cast-draft-profile', 'd1']]);
  });

  it('a subscriber that left is not served any more, and the others still are', () => {
    const [here, gone] = [new QueryClient(), new QueryClient()];
    const spies = [here, gone].map((qc) => vi.spyOn(qc, 'invalidateQueries'));
    render(<QueryClientProvider client={here}><ActiveCount label="a" /></QueryClientProvider>);
    render(<QueryClientProvider client={gone}><ActiveCount label="b" /></QueryClientProvider>).unmount();
    act(() => { MockEventSource.emit('/api/events', { type: 'run-status', runId: 'r1', status: 'review' }); });
    expect(spies.map((s) => s.mock.calls.length)).toEqual([1, 0]);
  });
});

describe('useGlobalEvent', () => {
  it('hears every event of the one stream — two in the same moment too — with the latest listener, until it goes', () => {
    const heard: string[] = [];
    const Ear = ({ name }: { name: string }) => { useGlobalEvent((e) => heard.push(`${name} ${e.type}`)); return null; };
    const tree = (name: string | null) => (
      <QueryClientProvider client={qc}><ActiveCount label="a" />{name && <Ear name={name} />}</QueryClientProvider>
    );
    const qc = new QueryClient();
    const { rerender } = render(tree('first'));
    expect(MockEventSource.openCount('/api/events')).toBe(1);
    rerender(tree('second'));
    act(() => {
      MockEventSource.emit('/api/events', { type: 'run-activity', runId: 'r1', eventType: 'log' });
      MockEventSource.emit('/api/events', { type: 'run-status', runId: 'r1', status: 'review' });
    });
    rerender(tree(null));
    act(() => { MockEventSource.emit('/api/events', { type: 'run-status', runId: 'r1', status: 'complete' }); });
    expect(heard).toEqual(['second run-activity', 'second run-status']);
    expect(MockEventSource.openCount('/api/events'), 'the count beside it is still listening').toBe(1);
  });
});
