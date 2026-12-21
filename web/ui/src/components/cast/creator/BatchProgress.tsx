// A batch under way, on whichever step it was ordered: its clock, and the way to call it off with what that
// can still save (ux-spec §3.7, §5.7).
import { useEffect, useState } from 'react';
import type { CastBatch } from '../../../../../shared/api-types';
import { elapsed } from '../../../lib/format';
import { Button } from '../../ui/Button';
import type { BatchActions } from './useBatchActions';

export const PILL = {
  muted: 'bg-surface-2 text-ink-muted',
  active: 'bg-[var(--accent-soft)] text-status-active',
  done: 'bg-[var(--status-done-soft)] text-status-done',
  warn: 'bg-[var(--status-warn-soft)] text-status-warn',
  failed: 'bg-[var(--status-failed-soft)] text-status-failed',
};

/** Seconds since `since`, ticking. Not in a live region: a clock must not be read out. */
export function Elapsed({ since }: { since: string }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return <>{elapsed(Math.max(0, now - new Date(since).getTime()))}</>;
}

export function CancelBatch({ batch, name, actions }: { batch: Pick<CastBatch, 'id' | 'state'>; name: string; actions: Pick<BatchActions, 'cancel' | 'isCancelling'> }) {
  const cancelling = actions.isCancelling(batch.id);
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <Button variant="quiet" size="sm" className="-ml-2.5" aria-label={cancelling ? undefined : `Cancel ${name}`} loading={cancelling} onClick={() => actions.cancel(batch.id)}>
        {cancelling ? 'Cancelling…' : 'Cancel'}
      </Button>
      <p className="text-caption text-ink-muted">
        {batch.state === 'queued'
          ? 'No charge if cancelled before sending. Images already sent may still bill.'
          : 'Images that already arrived stay in the draft. The ones in flight may still bill — Check again can fetch them later.'}
      </p>
    </div>
  );
}
