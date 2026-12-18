import { replaceEqualDeep, type QueryClient, type QueryFilters, type QueryKey } from '@tanstack/react-query';
import type { CastDraft } from '../../../shared/api-types';
import { api } from './client';

type Snapshot = { draft: CastDraft };

// A GET, an event snapshot and a write response can arrive in any order. The server's
// revision orders edits. Equal revisions can still carry newer journal entries.
function shareLatest(previous: unknown, incoming: unknown) {
  const before = (previous as Snapshot | undefined)?.draft;
  const next = (incoming as Snapshot).draft;
  if (before && before.updatedAt > next.updatedAt) return previous;
  return replaceEqualDeep(previous, incoming);
}

export const draftQuery = (id: string) => ({
  queryKey: ['cast-draft', id],
  queryFn: () => api.castDraft(id),
  structuralSharing: shareLatest,
});

// React Query supersedes a background read on invalidation, but joins an initial GET
// while the cache is empty. A write or event may have overtaken that GET. Cancel only
// the affected cold reads, including any profile keyed by the draft's current name.
export async function refreshCastQuery(qc: QueryClient, queryKey: QueryKey) {
  if (['cast-drafts', 'cast-characters', 'cast-draft-profile', 'cast-history', 'cast-references'].includes(String(queryKey[0]))) {
    const cold: QueryFilters = { queryKey, fetchStatus: 'fetching', predicate: (query) => query.state.data === undefined };
    if (qc.isFetching(cold)) await qc.cancelQueries(cold);
  }
  await qc.invalidateQueries({ queryKey });
}
