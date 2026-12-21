// One place in the reference set (ux-spec §3.3, §7): a toggle button with the view's picture, or with what
// became of it. Picking it reveals what can be done about it (ViewsStep). The words for a request that brought
// nothing stand under it, with the one thing that is free to do there: "Check again". Nothing here spends.
import { useId } from 'react';
import { AlertTriangle, XCircle } from 'lucide-react';
import clsx from 'clsx';
import { slotId, slotLabel, type Slot } from '../../../lib/cast-slots';
import { PILL_CLASS } from '../../run/JobCards';
import { CheckAgain } from './CandidateTile';
import type { BatchActions } from './useBatchActions';
import { useKeptFocus } from './useKeptFocus';

/** Where the keyboard's place goes when "Check again" is gone. */
const slotButton = (root: HTMLElement) => root.querySelector<HTMLElement>('[aria-pressed]');

const OVER_PICTURE = 'bg-surface-1 text-status-active';
const OUTCOME = {
  refused: { pill: 'Refused', well: 'bg-[var(--status-warn-soft)]', tone: 'text-status-warn', Icon: AlertTriangle },
  unknown: { pill: 'Outcome unknown', well: 'bg-[var(--status-warn-soft)]', tone: 'text-status-warn', Icon: AlertTriangle },
  failed: { pill: 'Failed', well: 'bg-[var(--status-failed-soft)]', tone: 'text-status-failed', Icon: XCircle },
};

/** What stands where there is no picture. (Spans: a button holds no blocks.) */
function Nothing({ slot }: { slot: Slot }) {
  const { state, label, hint } = slot;
  const outcome = state === 'refused' || state === 'unknown' || state === 'failed' ? OUTCOME[state] : null;
  return (
    <span className={clsx('flex aspect-square w-full flex-col items-center justify-center gap-2 rounded-r1 p-3 text-center text-caption text-ink-secondary', outcome?.well ?? 'bg-surface-2')}>
      {outcome && <span className={clsx(PILL_CLASS, 'shrink-0 gap-1 whitespace-nowrap bg-surface-1', outcome.tone)}><outcome.Icon size={12} aria-hidden />{outcome.pill}</span>}
      {state === 'queued' && <span className={clsx(PILL_CLASS, 'bg-surface-3 text-ink-muted')}>Queued</span>}
      {/* the shimmer is on the words: on an empty box it would paint nothing (base.css clips it to text) */}
      {state === 'drawing' && <span className="shimmer">Drawing the {label.toLowerCase()} view…</span>}
      {(state === 'empty' || state === 'cancelled' || state === 'stopped') && <span className="line-clamp-4 break-words">{hint}</span>}
      {state === 'done' && <span>This image arrived, but its file is not in the draft folder any more.</span>}
    </span>
  );
}

export interface ViewSlotProps {
  slot: Slot;
  selected: boolean;
  onSelect: () => void;
  actions: Pick<BatchActions, 'check' | 'isChecking' | 'problemWith'>;
}

export function ViewSlot({ slot, selected, onSelect, actions }: ViewSlotProps) {
  const id = useId();
  const kept = useKeptFocus<HTMLLIElement>(slotButton);
  const { label, state, locked, extra, stale, chosen, troubles, cost } = slot;
  const picture = chosen?.url;
  const busy = state === 'queued' || state === 'drawing';
  return (
    <li {...kept} className="flex min-w-0 flex-col gap-1.5">
      <button
        type="button"
        data-view={slotId(slot)}
        aria-pressed={slot.existing ? undefined : selected}
        aria-haspopup={slot.existing ? 'dialog' : undefined}
        aria-label={slotLabel(slot)}
        aria-describedby={`${id}-more`}
        onClick={onSelect}
        className={clsx(
          'relative block w-full rounded-r2 border p-1 transition-colors duration-[120ms]',
          selected ? 'border-accent bg-[var(--accent-soft)]' : 'bg-surface-1 hover:border-line-strong',
          !selected && (picture || state !== 'empty' ? 'border-line' : 'border-dashed border-line-strong'),
        )}
      >
        {/* fitted, not cropped: a full-body view keeps its head and its feet */}
        {picture ? <img src={picture} alt="" className="aspect-square w-full rounded-r1 bg-stage object-contain" /> : <Nothing slot={slot} />}
        {picture && busy && <span className={clsx(PILL_CLASS, 'absolute left-2.5 top-2.5', OVER_PICTURE)}>{state === 'queued' ? 'Queued' : 'Drawing'}</span>}
        {state === 'drawing' && <span className="absolute inset-x-2 bottom-1.5 block"><span className="sweep block h-[3px]" role="presentation" /></span>}
      </button>
      <div id={`${id}-more`} className="space-y-1 px-1">
        <p className="tnum flex items-baseline justify-between gap-2 text-caption text-ink-muted">
          <span className="min-w-0 truncate">{label}</span>
          {cost && <span className="shrink-0">{cost}</span>}
        </p>
        <p className="flex flex-wrap gap-1 empty:hidden">
          {slot.existing && <span className={clsx(PILL_CLASS, 'bg-surface-2 text-ink-muted')}>Locked</span>}
          {locked && (!slot.existing || slot.face) && <span className={clsx(PILL_CLASS, 'bg-[var(--accent-soft)] text-accent')}>Sent as the face</span>}
          {stale && <span className={clsx(PILL_CLASS, 'bg-[var(--status-warn-soft)] text-status-warn')}>From an earlier look</span>}
          {extra && <span className={clsx(PILL_CLASS, 'bg-surface-2 text-ink-muted')}>Beyond Kling's four</span>}
        </p>
      </div>
      {troubles.map(({ image, words, canCheck, checking }) => {
        const batchId = image.batchId ?? '';
        const problem = canCheck ? actions.problemWith(batchId) : null;
        return (
          <div key={image.id} className="space-y-1.5 px-1 text-caption text-ink-secondary">
            {words.map((line, k) => <p key={line} title={k === 0 ? image.error?.message : undefined}>{line}</p>)}
            {canCheck && <CheckAgain className="-ml-2.5" checking={checking || actions.isChecking(batchId)} onClick={() => actions.check(batchId)} />}
            {problem && <p role="alert" className="text-status-failed">{problem}</p>}
          </div>
        );
      })}
    </li>
  );
}
