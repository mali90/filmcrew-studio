// What a draft is called, as far as this browser knows already: from its own page if that was open, else
// from the Cast page's list. A label in the queue is not worth a request — the list reads every draft.
import type { QueryClient } from '@tanstack/react-query';
import type { CastDraft, CastDraftRow } from '../../../shared/api-types';

/** '' for a draft nobody has named; undefined for one this browser has not read. */
export const knownDraftName = (qc: QueryClient, draftId: string): string | undefined =>
  qc.getQueryData<{ draft: CastDraft }>(['cast-draft', draftId])?.draft.brief.name
  ?? qc.getQueryData<{ drafts: CastDraftRow[] }>(['cast-drafts'])?.drafts.find((d) => d.id === draftId)?.name;
