// One EventSource per open cast draft. The snapshot seeds the draft's query; every other event marks
// its cached views stale (draft-events.ts) and the refetch brings the truth. A reconnect re-delivers a
// snapshot, so a dropped stream never leaves the page wrong for longer than the drop.
//
// The refetch waits for a burst to end: a batch of eight images reports some twenty-four steps, and one
// GET per step would fold the draft's journals on the server that many times to show the same picture.
// The server tells the global stream of most of them too, so while this stream is up that one leaves the
// draft to it (isStreamed, hooks/useGlobalEvents.ts) — and stands in for it while it is down.
import { useEffect, useState } from 'react';
import { useQueryClient, type QueryKey } from '@tanstack/react-query';
import { invalidationsFor, parseDraftEvent } from './draft-events';

const SETTLE_MS = 150;

/** Drafts whose own stream is up, in this page. */
const streamed = new Set<string>();
export const isStreamed = (draftId: string): boolean => streamed.has(draftId);

export function useDraftEvents(draftId: string | undefined): { connected: boolean } {
  const qc = useQueryClient();
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    if (!draftId) return;
    const stale = new Map<string, QueryKey>(); // keyed by value, so a burst names each view once
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refetchStale = () => {
      for (const queryKey of stale.values()) qc.invalidateQueries({ queryKey });
      stale.clear();
    };

    const es = new EventSource(`/api/cast/drafts/${encodeURIComponent(draftId)}/events`);
    const up = (open: boolean) => { if (open) streamed.add(draftId); else streamed.delete(draftId); setConnected(open); };
    es.onopen = () => up(true);
    es.onerror = () => up(false);
    es.onmessage = (msg) => {
      const event = parseDraftEvent(msg.data);
      if (!event) return;
      if (event.type === 'snapshot') {
        qc.setQueryData(['cast-draft', draftId], { draft: event.draft });
        for (const queryKey of invalidationsFor(event, draftId)) void qc.invalidateQueries({ queryKey });
        return;
      }
      for (const key of invalidationsFor(event, draftId)) stale.set(JSON.stringify(key), key);
      clearTimeout(timer);
      timer = setTimeout(refetchStale, SETTLE_MS);
    };
    // a refetch still pending goes with the stream: it would be for a draft nobody is looking at
    return () => { clearTimeout(timer); es.close(); up(false); };
  }, [draftId, qc]);

  return { connected };
}
