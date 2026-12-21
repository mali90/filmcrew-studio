// First-run gate for video setup. App also exposes Cast and Settings before
// setup is complete. Re-check after the wizard writes .env.
import { useQuery } from '@tanstack/react-query';
import { api } from '../api/client';

export function useSetupGate() {
  const q = useQuery({ queryKey: ['setup-status'], queryFn: api.setupStatus, staleTime: 5_000 });
  return {
    loading: q.isLoading,
    complete: q.data?.complete ?? false,
    status: q.data,
    refresh: q.refetch,
  };
}
