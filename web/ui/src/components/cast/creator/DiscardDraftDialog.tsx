// Discarding a draft deletes paid images from disk, so the dialog says exactly what goes — the pictures that are
// there — and what it cost (ux-spec §5.6). The request confirms the count of finished pictures and everything the draft lists, refused
// requests and all: the server deletes nothing when its own is another one. It is the hard delete (DELETE
// …/drafts/:id with counts and revisions) — the server's other route, POST …/discard, keeps every file, and "deletes from disk"
// would be untrue of it. Shared by the creator and the Cast page's draft cards.
import { useRef } from 'react';
import { onlineManager, useMutation, useQueryClient } from '@tanstack/react-query';
import type { CastTotals } from '../../../../../shared/api-types';
import { api, ApiClientError } from '../../../api/client';
import { refreshCastQuery } from '../../../api/draft-query';
import { castSpendLabel } from '../../../lib/format';
import { Button } from '../../ui/Button';
import { Dialog } from '../../ui/Dialog';
import { wordsOf } from './common';
import { forgetDraft } from './creator-storage';

export interface DiscardTarget {
  id: string;
  updatedAt: string;
  profileVersion?: string;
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

interface DialogProps {
  onClose: () => void;
  draft: DiscardTarget;
  onDiscarded?: () => void;
}

export function DiscardDraftDialog({ open, ...props }: DialogProps & { open: boolean }) {
  return open ? <Confirmation {...props} /> : null;
}

function Confirmation({ onClose, draft, onDiscarded }: DialogProps) {
  // A stream update behind the question is not consent to delete a different draft.
  const reviewed = useRef(draft);
  const changed = reviewed.current.id !== draft.id || reviewed.current.updatedAt !== draft.updatedAt
    || reviewed.current.profileVersion !== draft.profileVersion;
  const sending = useRef(false);
  const qc = useQueryClient();
  const discard = useMutation({
    // An offline mutation would otherwise run after reconnect, even after Keep it.
    networkMode: 'always',
    mutationFn: (target: DiscardTarget) => {
      if (!onlineManager.isOnline()) throw new Error('You are offline. Reconnect before discarding this draft.');
      return api.deleteCastDraft(target.id, target.images, target.done, target.updatedAt, target.profileVersion);
    },
    retry: false, // a refused count needs a person to read the new one
    onSuccess: (_result, target) => {
      forgetDraft(target.id);
      void qc.invalidateQueries({ queryKey: ['cast-drafts'] });
      onDiscarded?.();
    },
    // A refusal means this page showed an older draft. The button stays busy until the new count is in.
    onError: (_error, target) => Promise.all([
      qc.invalidateQueries({ queryKey: ['cast-draft', target.id] }),
      refreshCastQuery(qc, ['cast-draft-profile', target.id]),
      qc.invalidateQueries({ queryKey: ['cast-drafts'] }),
    ]),
    onSettled: () => { sending.current = false; },
  });
  const close = () => { if (!sending.current) onClose(); };
  const confirm = () => {
    if (changed || draft.pending || sending.current) return;
    sending.current = true;
    discard.mutate(draft);
  };

  const who = draft.name.trim() || 'this character';
  const staleRefusal = changed && discard.error instanceof ApiClientError && discard.error.status === 409;
  const images = draft.done ? ` and its ${draft.done} generated image${draft.done === 1 ? '' : 's'}` : '';
  const spent = draft.totals.submits ? `, and the ${castSpendLabel(draft.totals)} already spent isn't refunded` : '';
  return (
    <Dialog
      open
      onClose={close}
      title="Discard this draft?"
      actions={
        <>
          <Button variant="ghost" disabled={discard.isPending} onClick={close}>Keep it</Button>
          <Button variant="destructive" loading={discard.isPending} disabled={!!draft.pending || changed} onClick={confirm}>Discard draft</Button>
        </>
      }
    >
      <p>This deletes {who}{images} from disk. It can't be undone{spent}.</p>
      {draft.profileVersion && <p className="mt-2">All profile drafts for this character will also be deleted.</p>}
      {draft.pending && <p className="mt-2 text-status-warn">{PENDING_COPY[draft.pending]}</p>}
      {changed && (
        <p role="alert" className="mt-2 text-status-warn">
          This draft changed. {staleRefusal && 'Nothing was deleted. '}Close this dialog and review the draft before discarding it.
        </p>
      )}
      {discard.error && !staleRefusal && <p role="alert" className="mt-2 text-status-failed">{wordsOf(discard.error)}</p>}
    </Dialog>
  );
}
