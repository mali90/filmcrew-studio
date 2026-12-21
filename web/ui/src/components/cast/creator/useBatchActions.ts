// The two things a person can do about a batch that is not another order: call it off, and ask again about
// images that were accepted and never came back. Neither buys anything — a cancel sends nothing new, and
// "Check again" only reads at the provider — so a lost answer is not a risk here: the draft is read again
// and says what happened. Nothing is asked by itself, and one press is one request.
import { useRef, useState } from 'react';
import { notifyManager, useQueryClient } from '@tanstack/react-query';
import { api } from '../../../api/client';
import { wordsOf } from './common';

export interface BatchActions {
  cancel: (batchId: string) => void;
  /** Asks about every image of the batch that can be asked about. */
  check: (batchId: string) => void;
  /** The request is out, or (after a cancel) the batch has been told and is winding down. */
  isCancelling: (batchId: string) => boolean;
  isChecking: (batchId: string) => boolean;
  /** Why the last request about this batch came to nothing. */
  problemWith: (batchId: string) => string | null;
}

type Kind = 'cancel' | 'check';
interface Asked { kind: Kind; out: boolean; told: boolean; problem: string | null }

const FAILED: Record<Kind, string> = { cancel: "Couldn't cancel", check: "Couldn't check" };

export function useBatchActions(draftId: string | undefined): BatchActions {
  const qc = useQueryClient();
  const [asked, setAsked] = useState<Record<string, Asked>>({});
  const out = useRef(new Set<string>()); // the guard itself: state is only seen by the next render

  const run = async (kind: Kind, batchId: string, send: (draftId: string) => Promise<boolean>) => {
    if (!draftId || out.current.has(batchId)) return;
    out.current.add(batchId);
    const put = (change: Partial<Asked>) => setAsked((all) => ({ ...all, [batchId]: { kind, out: true, told: false, problem: null, ...change } }));
    put({});
    let told = false;
    let problem: string | null = null;
    try { told = await send(draftId); } catch (e) { problem = `${FAILED[kind]} — ${wordsOf(e)}`; }
    void qc.invalidateQueries({ queryKey: ['cast-drafts'] });
    // The button stays busy until the page shows what came of it. The new draft reaches the page through
    // React Query's own queue, so this goes in behind it: a moment earlier, the button would open again.
    await qc.invalidateQueries({ queryKey: ['cast-draft', draftId] });
    notifyManager.schedule(() => {
      out.current.delete(batchId);
      put({ out: false, told, problem });
    });
  };

  return {
    cancel: (bid) => void run('cancel', bid, async (id) => (await api.cancelCastBatch(id, bid)).cancelled),
    check: (bid) => void run('check', bid, async (id) => { await api.retrieveCastBatch(id, bid); return true; }),
    isCancelling: (bid) => asked[bid]?.kind === 'cancel' && (asked[bid].out || asked[bid].told),
    isChecking: (bid) => asked[bid]?.kind === 'check' && asked[bid].out,
    problemWith: (bid) => asked[bid]?.problem ?? null,
  };
}
