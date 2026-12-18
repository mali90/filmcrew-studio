import type { QueryClient } from '@tanstack/react-query';

// A key change can race a read started before the save. Refresh even an inactive
// creator so returning to a saved draft cannot switch models on stale key data.
export async function refreshImageModels(client: QueryClient) {
  const queryKey = ['cast-image-models'];
  await client.cancelQueries({ queryKey });
  await client.invalidateQueries({ queryKey, refetchType: 'all' });
}
