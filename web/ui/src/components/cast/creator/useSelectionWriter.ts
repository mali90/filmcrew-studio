// The one way a draft's selection (the chosen look and the set of views) is written. A PUT replaces the whole
// of it, and two things on this page write it: the person, and the page itself when a paid view arrives. So
// the writes take turns, and each works out what to write from the draft as the one before it left it —
// otherwise a view that lands while another look is being chosen would put the old look back.
//
// It is free and says "this is the set now", so writing the same thing twice does no harm.
import { useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { CastDraft } from '../../../../../shared/api-types';
import { api } from '../../../api/client';

/** Given the draft when its turn comes: what changes, or null to leave it. Throws what the server said. */
export type WriteSelection = (change: (draft: CastDraft) => { hero?: string; views: string[] } | null) => Promise<void>;

export function useSelectionWriter(draftId: string): WriteSelection {
  const qc = useQueryClient();
  const turn = useRef<Promise<unknown>>(Promise.resolve());
  const answer = useRef<CastDraft | null>(null);

  const take: WriteSelection = async (change) => {
    const queryKey = ['cast-draft', draftId];
    const read = qc.getQueryData<{ draft: CastDraft }>(queryKey)?.draft;
    // an answer to something else may have come in late, with the draft as it was before the last write
    const draft = read && answer.current && answer.current.updatedAt > read.updatedAt ? answer.current : read;
    const next = draft && change(draft);
    if (!next) return;
    try {
      const saved = await api.setCastSelection(draftId, { hero: draft.selection.hero, descriptions: draft.selection.descriptions, ...next });
      answer.current = saved.draft;
      qc.setQueryData(queryKey, saved);
      void qc.invalidateQueries({ queryKey: ['cast-drafts'] }); // its picture on the Cast page
    } finally {
      // Read again either way: a read that was under way is dropped here, so that it cannot bring the old
      // set back, and a write that failed may mean that this page is showing an older draft.
      void qc.invalidateQueries({ queryKey });
    }
  };
  return (change) => {
    const mine = turn.current.then(() => take(change));
    turn.current = mine.catch(() => {}); // whoever asked hears of it; the next one takes its turn
    return mine;
  };
}
