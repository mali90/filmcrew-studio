// The one way a draft's selection (the chosen look and the set of views) is written. A PUT replaces the whole of
// it, and this page is not the only one to change it: views join the set on the server as they arrive, and the
// same draft may be open in another tab. So a write says which set it was worked out from (`expect`), the server
// refuses it when the draft holds another by now, and the change is then worked out anew from the draft as it
// is — never an old look put back, nor a view that has just arrived dropped. `change` may therefore run more than
// once, and does nothing but answer: what to write, null to leave it, or (thrown) why it is not to be done any more.
//
// Writes take turns, so that the next one starts from what the last one left. It is all free, and says "this is
// the set now": writing the same thing twice does no harm.
import { useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { CastDraft, CastSelection } from '../../../../../shared/api-types';
import { api, ApiClientError } from '../../../api/client';

/** Given the draft when its turn comes: what changes, or null to leave it. Throws what the server said. */
export type WriteSelection = (change: (draft: CastDraft) => { hero?: string; views: string[] } | null) => Promise<void>;

/** How often a change is tried in all. Somebody who changes the set as fast as this page reads it wins. */
const TRIES = 3;
const isSameSet = (a: CastSelection, b: CastSelection) => a.hero === b.hero && a.views.join() === b.views.join();

export function useSelectionWriter(draftId: string): WriteSelection {
  const qc = useQueryClient();
  const turn = useRef<Promise<unknown>>(Promise.resolve());

  const take: WriteSelection = async (change) => {
    const queryKey = ['cast-draft', draftId];
    let draft = qc.getQueryData<{ draft: CastDraft }>(queryKey)?.draft;
    let next = draft && change(draft);
    if (!draft || !next) return;
    try {
      for (let tries = 1; next; tries += 1) {
        const { hero, views }: CastSelection = draft.selection;
        try {
          qc.setQueryData(queryKey, await api.setCastSelection(draftId, { hero, ...next, expect: { hero, views } }));
          void qc.invalidateQueries({ queryKey: ['cast-drafts'] }); // its picture on the Cast page
          return;
        } catch (e) {
          // A 409 is also how a busy draft answers, and a closed one: only a set that has moved is worth another try.
          // (Not read through the cache: an event on the draft's stream calls off a read that is waited for there.)
          const isConflict = e instanceof ApiClientError && e.status === 409;
          const answer = isConflict && tries < TRIES ? await api.castDraft(draftId).catch(() => null) : null;
          // Even a no-op needs the fresh selection in the cache before the next step opens.
          // draftQuery keeps a newer snapshot that arrived while the GET was in flight.
          const now = answer && qc.setQueryData<{ draft: CastDraft }>(queryKey, answer)?.draft;
          if (!now || isSameSet(now.selection, draft.selection)) throw e;
          draft = now;
          next = change(now);
        }
      }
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
