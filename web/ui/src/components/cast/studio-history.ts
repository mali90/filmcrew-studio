import { useSyncExternalStore } from 'react';
import { onlineManager, useQuery, type QueryClient } from '@tanstack/react-query';
import { api } from '../../api/client';
import { refreshCastQuery } from '../../api/draft-query';

export function useStudioHistory(slug: string | undefined) {
  return useQuery({
    queryKey: ['cast-history', slug],
    enabled: !!slug,
    queryFn: () => api.castHistory(slug!),
    refetchOnMount: 'always',
    retry: false,
  });
}

/** A reference can have landed even if its response didn't. Refresh both views of that file. */
export const refreshReferences = (qc: QueryClient, slug: string) => Promise.all([
  refreshCastQuery(qc, ['cast-characters']),
  refreshCastQuery(qc, ['cast-history', slug]),
  qc.invalidateQueries({ queryKey: ['cast-references'] }),
]);

const subscribe = (notify: () => void) => onlineManager.subscribe(notify);
const snapshot = () => onlineManager.isOnline();
export const useOnline = () => useSyncExternalStore(subscribe, snapshot);
