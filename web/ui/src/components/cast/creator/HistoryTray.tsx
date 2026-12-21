// Every look before the current batch (ux-spec §3.2): folded away, kept for good, and each one still a
// choice. A batch whose images never all arrived says so here too — a paid image that can still be fetched
// must not be out of reach because newer ones came.
import { useId, useState, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import clsx from 'clsx';
import { countOf, shortfall, type LookBatch } from '../../../lib/cast-tiles';
import { timeAgo } from '../../../lib/format';
import { PILL_CLASS } from '../../run/JobCards';
import { CheckAgain } from './CandidateTile';
import type { BatchActions } from './useBatchActions';
import { useGridRadio } from './useGridRadio';
import { rootItself, useKeptFocus } from './useKeptFocus';

export const NewPill = () => <span className={clsx(PILL_CLASS, 'bg-[var(--accent-soft)] text-accent')}>New</span>;

export interface HistoryTrayProps {
  /** Newest first. */
  batches: LookBatch[];
  /** The chosen image's id; it may be in none of these. */
  value: string | null;
  onChange: (imageId: string) => void;
  /** Which of them ended while the person was away. */
  isNew: (batch: LookBatch) => boolean;
  actions: Pick<BatchActions, 'check' | 'isChecking' | 'problemWith'>;
}

export function HistoryTray({ batches, isNew, ...rest }: HistoryTrayProps) {
  const panelId = useId();
  const [open, setOpen] = useState(false);
  if (!batches.length) return null;
  const looks = batches.reduce((n, b) => n + countOf(b.tiles, 'done'), 0);
  return (
    <section className="border-t border-line pt-5">
      <button type="button" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen((o) => !o)} className="flex items-center gap-2">
        <ChevronRight size={14} aria-hidden className={clsx('text-ink-muted transition-transform duration-[120ms]', open && 'rotate-90')} />
        <span className="tnum text-label text-ink-secondary">Earlier looks · {looks}</span>
        {!open && batches.some(isNew) && <NewPill />}
      </button>
      <div id={panelId} hidden={!open} className="mt-4">
        {open && <Rows batches={batches} isNew={isNew} {...rest} />}
      </div>
    </section>
  );
}

function Rows({ batches, value, onChange, isNew, actions }: HistoryTrayProps) {
  const choices = batches.flatMap((b) => b.tiles.filter((t) => t.usable));
  const { groupProps, itemProps } = useGridRadio(4, {
    count: choices.length,
    selected: choices.findIndex((t) => t.id === value),
    onSelect: (i) => onChange(choices[i]!.id),
  });
  return (
    <div {...groupProps} aria-label="Earlier looks" className="space-y-5">
      {batches.map((batch) => (
        <Row key={batch.id} batch={batch} isNew={isNew(batch)} actions={actions}>
          {batch.tiles.filter((t) => t.usable).map((tile) => (
            <button
              key={tile.id}
              type="button"
              {...itemProps(choices.indexOf(tile))}
              aria-label={tile.label}
              title={tile.name}
              className={clsx(
                'h-[72px] w-[72px] overflow-hidden rounded-r1 border transition-colors duration-[120ms]',
                tile.id === value ? 'border-accent ring-2 ring-accent' : 'border-line hover:border-line-strong',
              )}
            >
              <img src={tile.image.url!} alt="" className="h-full w-full bg-stage object-cover" />
            </button>
          ))}
        </Row>
      ))}
    </div>
  );
}

function Row({ batch: b, isNew, actions, children }: { batch: LookBatch; isNew: boolean; actions: HistoryTrayProps['actions']; children: ReactNode }) {
  const headingId = useId();
  const kept = useKeptFocus<HTMLDivElement>(rootItself);
  const missing = shortfall(b.tiles);
  const when = b.batch?.endedAt ?? b.batch?.createdAt;
  const problem = actions.problemWith(b.id);
  return (
    <div {...kept} role="group" aria-labelledby={headingId} tabIndex={-1} className="space-y-2">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <p id={headingId} className="tnum text-caption text-ink-secondary">
          {[b.number && `Batch ${b.number}`, b.title, b.cost, when && timeAgo(when)].filter(Boolean).join(' · ')}
        </p>
        {isNew && <NewPill />}
      </div>
      {b.batch?.instruction && <p className="truncate text-caption text-ink-muted" title={b.batch.instruction}>“{b.batch.instruction}”</p>}
      <div className="flex flex-wrap gap-2">{children}</div>
      {missing && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <p className="tnum text-caption text-ink-muted">{missing}</p>
          {b.tiles.some((t) => t.canCheck) && (
            <CheckAgain className="-ml-2.5" checking={actions.isChecking(b.id) || b.tiles.some((t) => t.checking)} onClick={() => actions.check(b.id)} />
          )}
        </div>
      )}
      {problem && <p role="alert" className="text-caption text-status-failed">{problem}</p>}
    </div>
  );
}
