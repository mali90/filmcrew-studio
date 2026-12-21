// One global EventSource — SHARED by every subscriber (header pill, Home queue strip,
// notifications, toasts). Browsers cap concurrent HTTP/1.1 connections per origin (~6); one stream per
// hook call would spend three of them per tab before a run page even opens its own stream.
// The stream is refcounted: first subscriber opens it, last one closes it. Falls back gracefully —
// if the stream drops, React Query's normal fetching still works.
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { useQueryClient, type QueryClient, type QueryKey } from '@tanstack/react-query';
import type { GlobalEvent, QueueItem } from '../../../shared/api-types';
import { isStreamed } from '../api/useDraftEvents';
import { refreshCastQuery } from '../api/draft-query';

export interface GlobalLive {
  active: QueueItem[];
  queued: QueueItem[];
  lastRunStatus: { runId: string; status: string } | null;
}

const EMPTY: GlobalLive = { active: [], queued: [], lastRunStatus: null };

let stream: EventSource | null = null;
let refs = 0;
let state: GlobalLive = EMPTY;
const storeListeners = new Set<() => void>();
const eventListeners = new Set<(e: GlobalEvent) => void>();
const clients: QueryClient[] = []; // one entry per useGlobalEvents subscriber

/** The cached views an event made stale: the server's answer is the truth, an event only says it moved. An
 *  open draft hears of the same change on its own stream, which waits for a burst to end before it reads the
 *  draft again: read here too, one change would be two or three reads. */
function staleAfter(event: GlobalEvent): QueryKey[] {
  const id = 'draftId' in event && !isStreamed(event.draftId) ? event.draftId : null;
  const page = id ? [['cast-draft', id]] : [];
  const text = id ? [['cast-draft-profile', id]] : []; // its profile's, a read of its own (api/draft-events.ts)
  switch (event.type) {
    // A reconnect supplies only the queue. Saves and deletions while disconnected
    // are never replayed, so an open Cast page must read both halves again.
    case 'snapshot': return [['cast-characters'], ['cast-drafts'], ['cast-history'], ['cast-references']];
    case 'cast-changed':
      return [['cast-characters'], ['cast-references'], event.slug ? ['cast-history', event.slug] : ['cast-history']];
    case 'run-status': return [['runs']];
    case 'cast-status': {
      // saved, it goes from "In progress" into the cast: with the old roster it would be in neither
      const saved = event.status === 'committing' || event.status === 'committed';
      const roster = saved || event.slug ? [['cast-characters']] : [];
      if (event.slug) roster.push(['cast-history', event.slug]);
      if (saved) roster.push(['cast-references']);
      return [['cast-drafts'], ...roster, ...page, ...text]; // its card on the Cast page, its own page
    }
    case 'job-status': // (the draft's own change is announced as cast-status)
      return event.kind === 'cast-profile' ? [...page, ...text] : page;
    default: return [];
  }
}

function fold(event: GlobalEvent) {
  if (event.type === 'snapshot') state = { ...state, ...event.queue };
  else if (event.type === 'queue') state = { ...state, active: event.active, queued: event.queued };
  else if (event.type === 'run-status') state = { ...state, lastRunStatus: { runId: event.runId, status: event.status } };
  else return;
  for (const l of storeListeners) l();
}

function retain() {
  refs += 1;
  if (stream) return;
  stream = new EventSource('/api/events');
  stream.onmessage = (msg) => {
    let event: GlobalEvent;
    try { event = JSON.parse(msg.data); } catch { return; }
    fold(event);
    // Once per cache, not once per subscriber: each time is another read, and a list of drafts reads them all.
    for (const qc of new Set(clients)) for (const queryKey of staleAfter(event)) void refreshCastQuery(qc, queryKey);
    for (const l of eventListeners) l(event);
  };
}

function release() {
  refs -= 1;
  if (refs > 0) return;
  stream?.close();
  stream = null;
  state = EMPTY;
}

const subscribe = (l: () => void) => { storeListeners.add(l); return () => storeListeners.delete(l); };
const getSnapshot = () => state;

export function useGlobalEvents(): GlobalLive {
  const qc = useQueryClient();
  useEffect(() => {
    retain();
    clients.push(qc);
    return () => { clients.splice(clients.indexOf(qc), 1); release(); };
  }, [qc]);
  return useSyncExternalStore(subscribe, getSnapshot);
}

/** Hear every event of the same stream, one by one, while mounted — for what is worth saying once and is
 *  no state of the studio (a job that has just ended). */
export function useGlobalEvent(listener: (event: GlobalEvent) => void) {
  const latest = useRef(listener);
  latest.current = listener;
  useEffect(() => {
    const hear = (event: GlobalEvent) => latest.current(event);
    retain();
    eventListeners.add(hear);
    return () => { eventListeners.delete(hear); release(); };
  }, []);
}
