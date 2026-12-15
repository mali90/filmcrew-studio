// A slim "what the studio is doing right now" card — visible only while work is active or waiting.
// Each row opens what is being worked on: a run, or a character draft. A voice mint is plain text (it
// has no page of its own).
import { Link } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import clsx from 'clsx';
import type { QueueItem } from '../../../../shared/api-types';
import { api } from '../../api/client';
import { useGlobalEvents } from '../../hooks/useGlobalEvents';
import { knownDraftName } from '../../lib/draft-name';
import { jobTarget, kindLabel } from '../../lib/job-target';
import { Button } from '../ui/Button';

/** A run or a voice goes by its id, a draft by its character's name. */
function JobRef({ runId }: { runId: string }) {
  const qc = useQueryClient();
  const { kind, href, label, draftId } = jobTarget(runId);
  const name = draftId ? knownDraftName(qc, draftId) || 'draft' : label;
  const look = clsx('truncate text-caption', kind !== 'draft' && 'font-mono');
  if (!href) return <span className={clsx(look, 'text-ink-muted')}>{name}</span>;
  return <Link to={href} className={clsx(look, 'text-accent hover:text-accent-hover')}>{name}</Link>;
}

export function QueueStrip() {
  const { active, queued } = useGlobalEvents();
  // Only a run's runId is a run id: a cast job and a voice mint go through the queue's own cancel, and never by the
  // queue number alone, which starts over at j1 with the server: a stale tab must not cancel whatever job has it now.
  const cancel = useMutation<unknown, Error, QueueItem>({
    mutationFn: ({ id, runId }) => {
      const { kind } = jobTarget(runId);
      return kind === 'run' ? api.cancel(runId) : kind === 'voice' ? api.cancelQueued(id, runId) : api.cancelQueued(runId);
    },
  });

  if (active.length === 0 && queued.length === 0) return null;

  return (
    <section aria-label="Queue" className="mx-auto w-full max-w-[720px] rounded-r3 border border-line bg-surface-1 px-4 py-3">
      <ul className="flex flex-col gap-2">
        {active.map((item) => (
          <li key={item.id} className="flex items-center gap-2.5">
            <span className="pulse-dot h-1.5 w-1.5 shrink-0 rounded-full bg-status-active" aria-hidden />
            <span className="text-label text-ink">{kindLabel(item.kind)}</span>
            <JobRef runId={item.runId} />
          </li>
        ))}
        {queued.map((item, i) => (
          <li key={item.id} className="flex items-center gap-2.5">
            <span className="tnum w-1.5 shrink-0 text-center text-caption text-ink-faint" aria-hidden>{i + 1}</span>
            <span className="text-label text-ink-secondary">{kindLabel(item.kind)}</span>
            <JobRef runId={item.runId} />
            <span className="flex-1" />
            <Button
              variant="destructive"
              size="sm"
              aria-label={`Cancel queued ${kindLabel(item.kind).toLowerCase()} for ${item.runId}`}
              loading={cancel.isPending && cancel.variables?.id === item.id}
              onClick={() => cancel.mutate(item)}
            >
              Cancel
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}
