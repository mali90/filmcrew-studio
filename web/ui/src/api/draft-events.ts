// The pure half of a cast draft's live stream (GET /api/cast/drafts/:id/events), unit-tested without
// any DOM; useDraftEvents.ts does the effects. Unlike a run, a draft has no live texture that disk
// cannot show: an event says only THAT the draft moved, never what it now is, so the whole job here is
// naming the cached views it made stale. The refetch is the truth.
import type { QueryKey } from '@tanstack/react-query';
import type { CastDraftEvent } from '../../../shared/api-types';

const TYPES: ReadonlySet<string> = new Set<CastDraftEvent['type']>(['snapshot', 'draft', 'batch', 'image', 'profile']);

/** One SSE message → the event, or null for anything malformed or of a type this build does not know
 *  (a newer server's event must never throw inside the stream handler). */
export function parseDraftEvent(data: string): CastDraftEvent | null {
  let event: CastDraftEvent | null;
  try { event = JSON.parse(data); } catch { return null; }
  if (!event || !TYPES.has(event.type)) return null;
  // a snapshot SEEDS the page's draft: one without a draft would blank it, not refresh it
  if (event.type === 'snapshot' && !event.draft) return null;
  return event;
}

/** The query keys an event makes stale. A snapshot is fresh data for the draft itself — it seeds the cache —
 *  but the profile's text is a read of its own, and may have been replaced while the stream was down: shown
 *  on, the old one could be edited and saved over the new. For the same reason any change of the draft makes
 *  it stale: a text the person saves in another tab is announced as one, and only an LLM's is a `profile`. */
export function invalidationsFor(event: CastDraftEvent, draftId: string): QueryKey[] {
  const text: QueryKey = ['cast-draft-profile', draftId];
  switch (event.type) {
    case 'snapshot': return [text];
    // the Cast page's "In progress" row shows the same status, counts and spend
    case 'draft': return [['cast-draft', draftId], text, ['cast-drafts']];
    case 'profile': return [['cast-draft', draftId], text];
    default: return [['cast-draft', draftId]];
  }
}
