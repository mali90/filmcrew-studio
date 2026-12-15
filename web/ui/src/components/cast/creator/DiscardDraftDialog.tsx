// Discarding a draft deletes paid images from disk, so the dialog says exactly what goes — the pictures that are
// there — and what it cost (ux-spec §5.6). The request confirms the count of everything the draft LISTS, refused
// requests and all: the server deletes nothing when its own is another one. It is the hard delete (DELETE
// …/drafts/:id?images=n) — the server's other route, POST …/discard, keeps every file, and "deletes from disk"
// would be untrue of it. Shared by the creator and the Cast page's draft cards.
import { useCallback } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { CastTotals } from '../../../../../shared/api-types';
import { api } from '../../../api/client';
import { castSpendLabel } from '../../../lib/format';
import { Button } from '../../ui/Button';
import { Dialog } from '../../ui/Dialog';
import { wordsOf } from './common';
import { forgetDraft } from './creator-storage';

export interface DiscardTarget {
  id: string;
  name: string;
  /** Every image the draft lists, arrived or not — the count the server checks. */
  images: number;
  /** The pictures among them: what there is to delete. */
  done: number;
  totals: CastTotals;
  /** Work in flight, which the server will not delete under: its result is (or will be) paid for. */
  pending: 'batch' | 'profile' | null;
}

const PENDING_COPY = {
  batch: 'A batch is still generating — cancel it or wait for it to finish first; images in flight may still bill.',
  profile: 'The profile is still being drafted — wait for it to finish first.',
} as const;

export function DiscardDraftDialog({ open, onClose, draft, onDiscarded }: {
  open: boolean;
  onClose: () => void;
  draft: DiscardTarget;
  onDiscarded?: () => void;
}) {
  const qc = useQueryClient();
  const discard = useMutation({
    mutationFn: () => api.deleteCastDraft(draft.id, draft.images),
    retry: false, // a refused count needs a person to read the new one
    onSuccess: () => {
      forgetDraft(draft.id);
      void qc.invalidateQueries({ queryKey: ['cast-drafts'] });
      onDiscarded?.();
    },
    // A refusal means this page showed an older draft. The button stays busy until the new count is in.
    onError: () => Promise.all([
      qc.invalidateQueries({ queryKey: ['cast-draft', draft.id] }),
      qc.invalidateQueries({ queryKey: ['cast-drafts'] }),
    ]),
  });
  const { reset } = discard;
  const close = useCallback(() => { reset(); onClose(); }, [reset, onClose]); // Dialog refocuses when it changes

  const who = draft.name.trim() || 'this character';
  const images = draft.done ? ` and its ${draft.done} generated image${draft.done === 1 ? '' : 's'}` : '';
  const spent = draft.totals.submits ? `, and the ${castSpendLabel(draft.totals)} already spent isn't refunded` : '';
  return (
    <Dialog
      open={open}
      onClose={close}
      title="Discard this draft?"
      actions={
        <>
          <Button variant="ghost" onClick={close}>Keep it</Button>
          <Button variant="destructive" loading={discard.isPending} disabled={!!draft.pending} onClick={() => discard.mutate()}>Discard draft</Button>
        </>
      }
    >
      <p>This deletes {who}{images} from disk. It can't be undone{spent}.</p>
      {draft.pending && <p className="mt-2 text-status-warn">{PENDING_COPY[draft.pending]}</p>}
      {discard.error && <p role="alert" className="mt-2 text-status-failed">{wordsOf(discard.error)}</p>}
    </Dialog>
  );
}
