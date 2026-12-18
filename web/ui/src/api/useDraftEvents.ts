// One EventSource per visible cast draft. The snapshot seeds the draft's query; every other event marks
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
import { refreshCastQuery } from './draft-query';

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
      for (const queryKey of stale.values()) void refreshCastQuery(qc, queryKey);
      stale.clear();
    };

    let es: EventSource | undefined;
    let checkedAfterDrop = false;
    const up = (open: boolean) => { if (open) streamed.add(draftId); else streamed.delete(draftId); setConnected(open); };
    const receive = (msg: MessageEvent) => {
      const event = parseDraftEvent(msg.data);
      if (!event) return;
      if (event.type === 'snapshot') {
        checkedAfterDrop = false;
        qc.setQueryData(['cast-draft', draftId], { draft: event.draft });
        for (const queryKey of invalidationsFor(event, draftId)) void refreshCastQuery(qc, queryKey);
        return;
      }
      for (const key of invalidationsFor(event, draftId)) stale.set(JSON.stringify(key), key);
      clearTimeout(timer);
      // There will be no later snapshot if this draft was deleted.
      if (event.type === 'draft' && event.status === 'deleted') refetchStale();
      else timer = setTimeout(refetchStale, SETTLE_MS);
    };
    const close = () => {
      if (!es) return;
      clearTimeout(timer);
      stale.clear();
      es.onopen = es.onerror = es.onmessage = null;
      es.close();
      es = undefined;
      up(false);
    };
    // The shell keeps one stream per tab. Another per background draft would use all six HTTP/1.1
    // connections in three tabs, leaving none for saves. A fresh snapshot catches up on return.
    const sync = () => {
      if (document.visibilityState === 'hidden') { close(); return; }
      if (es) return;
      es = new EventSource(`/api/cast/drafts/${encodeURIComponent(draftId)}/events`);
      es.onopen = () => up(true);
      checkedAfterDrop = false;
      es.onerror = () => {
        up(false);
        // An EventSource doesn't expose a 404. Read once per outage to find out
        // if this draft disappeared while we were away.
        if (checkedAfterDrop) return;
        checkedAfterDrop = true;
        void qc.invalidateQueries({ queryKey: ['cast-draft', draftId] });
      };
      es.onmessage = receive;
    };
    document.addEventListener('visibilitychange', sync);
    sync();
    return () => { document.removeEventListener('visibilitychange', sync); close(); };
  }, [draftId, qc]);

  return { connected };
}
