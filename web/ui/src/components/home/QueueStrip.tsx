// A slim "what the studio is doing right now" card — visible only while work is active or waiting.
// Voice mints and cast creator jobs show as plain text (they have no run page to link to).
import { Link } from 'react-router-dom';
import { useMutation } from '@tanstack/react-query';
import type { ActionKind, QueueItem } from '../../../../shared/api-types';
import { api } from '../../api/client';
import { useGlobalEvents } from '../../hooks/useGlobalEvents';
import { Button } from '../ui/Button';

const KIND_LABEL: Record<ActionKind, string> = {
  plan: 'Planning',
  revise: 'Revising the plan',
  render: 'Rendering',
  probe: 'Probe render',
  'render-job': 'Re-rendering a job',
  assemble: 'Assembling the cut',
  upscale: 'Upscaling',
  'mint-voice': 'Minting a voice',
  'cast-looks': 'Generating looks',
  'cast-views': 'Generating views',
  'cast-edit': 'Editing an image',
  'cast-retrieve': 'Checking for finished images',
  'cast-profile': 'Drafting a profile',
};

/** A kind this build has no label for (a newer server) still renders — never a crash. */
const labelOf = (kind: string) => (KIND_LABEL as Partial<Record<string, string>>)[kind] ?? 'Working';

/** A cast creator job (`cast:<draftId>/<job>`): not a run — no run page, and cancelled through the
 *  queue's own route. */
const isCastJob = (runId: string) => runId.startsWith('cast:');

function RunRef({ runId }: { runId: string }) {
  if (runId.startsWith('voice-') || isCastJob(runId)) return <span className="truncate font-mono text-caption text-ink-muted">{runId}</span>;
  return (
    <Link to={`/runs/${runId}`} className="truncate font-mono text-caption text-accent hover:text-accent-hover">
      {runId}
    </Link>
  );
}

export function QueueStrip() {
  const { active, queued } = useGlobalEvents();
  // A cast job's runId is no run id: it goes through the queue's own cancel — by that runId, which
  // names one job for good (cast:<draft>/<job>), never by the queue number, which restarts at j1 with
  // every server start: a stale tab must not cancel whatever job holds that number now.
  const cancel = useMutation<unknown, Error, QueueItem>({ mutationFn: (item) => (isCastJob(item.runId) ? api.cancelQueued(item.runId) : api.cancel(item.runId)) });

  if (active.length === 0 && queued.length === 0) return null;

  return (
    <section aria-label="Queue" className="mx-auto w-full max-w-[720px] rounded-r3 border border-line bg-surface-1 px-4 py-3">
      <ul className="flex flex-col gap-2">
        {active.map((item) => (
          <li key={item.id} className="flex items-center gap-2.5">
            <span className="pulse-dot h-1.5 w-1.5 shrink-0 rounded-full bg-status-active" aria-hidden />
            <span className="text-label text-ink">{labelOf(item.kind)}</span>
            <RunRef runId={item.runId} />
          </li>
        ))}
        {queued.map((item, i) => (
          <li key={item.id} className="flex items-center gap-2.5">
            <span className="tnum w-1.5 shrink-0 text-center text-caption text-ink-faint" aria-hidden>{i + 1}</span>
            <span className="text-label text-ink-secondary">{labelOf(item.kind)}</span>
            <RunRef runId={item.runId} />
            <span className="flex-1" />
            <Button
              variant="destructive"
              size="sm"
              aria-label={`Cancel queued ${labelOf(item.kind).toLowerCase()} for ${item.runId}`}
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
