// A draft event or another editor's write can beat the upload response to the cache.
// Keep the newest snapshot and use it for any navigation after a local choice.
import type { QueryClient } from '@tanstack/react-query';
import type { CastDraft } from '../../../../../shared/api-types';
import { refreshCastQuery } from '../../../api/draft-query';

export function rememberUpload(qc: QueryClient, draft: CastDraft): CastDraft {
  const key = ['cast-draft', draft.id];
  const latest = qc.getQueryData<{ draft: CastDraft }>(key)?.draft;
  const current = latest && latest.updatedAt >= draft.updatedAt ? latest : draft;
  if (current === draft) qc.setQueryData(key, { draft });
  void refreshCastQuery(qc, key);
  void refreshCastQuery(qc, ['cast-drafts']);
  if (draft.target) void refreshCastQuery(qc, ['cast-history', draft.target.slug]);
  return current;
}
