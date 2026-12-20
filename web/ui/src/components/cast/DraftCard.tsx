// One unfinished character on the Cast page (ux-spec §2): the CharacterCard's shape with a dashed edge.
// The whole card opens the creator where it was left; discarding asks first, because a draft holds images
// that were paid for.
import { useCallback, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import { Trash2 } from 'lucide-react';
import type { CastDraftRow } from '../../../../shared/api-types';
import { castSpendLabel } from '../../lib/format';
import { PILL_CLASS } from '../run/JobCards';
import { initials } from './CharacterCard';
import { isProfilePending } from './creator/creator-steps';
import { DiscardDraftDialog } from './creator/DiscardDraftDialog';

export function DraftCard({ draft: d }: { draft: CastDraftRow }) {
  const qc = useQueryClient();
  const [discarding, setDiscarding] = useState(false);
  const closeDiscard = useCallback(() => setDiscarding(false), []);
  const name = d.name || 'Untitled character';
  // `active` counts the image batches under way, and a profile being drafted as one more
  const pending = d.active === 0 ? null : d.active === 1 && isProfilePending({ state: d.profile }) ? 'profile' : 'batch';
  // Gone at once: until the list is read again, its link would open a draft that is not there.
  const leave = () => qc.setQueryData<{ drafts: CastDraftRow[] }>(['cast-drafts'], (was) => was && { drafts: was.drafts.filter((r) => r.id !== d.id) });

  return (
    <article className="group relative rounded-r3 border border-dashed border-line-strong bg-surface-1 p-4 transition-colors duration-[120ms] hover:border-accent">
      {/* stretched link — the whole card opens the creator */}
      <Link to={`/cast/drafts/${d.id}`} aria-label={`Continue ${name} (draft)`} className="absolute inset-0 rounded-r3" />

      <div className="flex items-center gap-3">
        {d.cover ? (
          <img src={d.cover} alt="" className="h-14 w-14 shrink-0 rounded-r2 border border-line object-cover" />
        ) : (
          <span aria-hidden className="flex h-14 w-14 shrink-0 items-center justify-center rounded-r2 border border-line bg-surface-2 text-label font-medium text-ink-secondary">
            {initials(name)}
          </span>
        )}
        <div className="min-w-0">
          <h3 className="truncate text-body font-medium text-ink">{name}</h3>
          <p className="tnum mt-0.5 text-caption text-ink-muted">
            {!d.images && d.profileVersion
              ? (d.hasProfileDraft ? 'Profile draft' : 'Written profile')
              : <>Draft · {d.done} image{d.done === 1 ? '' : 's'} · {castSpendLabel(d.totals)}</>}
          </p>
          {pending && <span className={clsx(PILL_CLASS, 'mt-1.5 bg-[var(--accent-soft)] text-status-active')}>Generating</span>}
        </div>
      </div>

      {/* a save that stopped half way can only be finished: the server refuses to delete its draft */}
      {d.status === 'open' && (
        <>
          <button
            type="button"
            aria-label={`Discard ${name}`}
            onClick={() => setDiscarding(true)}
            className="absolute right-1.5 top-1.5 z-10 flex h-7 w-7 items-center justify-center rounded-r2 bg-surface-0/80 text-ink-muted opacity-0 backdrop-blur-sm transition-colors duration-[120ms] hover:text-status-failed focus-visible:opacity-100 group-hover:opacity-100"
          >
            <Trash2 size={14} aria-hidden />
          </button>
          <DiscardDraftDialog
            open={discarding}
            onClose={closeDiscard}
            draft={{ id: d.id, updatedAt: d.updatedAt, profileVersion: d.profileVersion, name: d.name, images: d.images, done: d.done, totals: d.totals, pending }}
            onDiscarded={leave}
          />
        </>
      )}
    </article>
  );
}
