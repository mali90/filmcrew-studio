// One look in the grid, in whichever of its seven states (ux-spec §3.7, §5.4). An image that arrived is a
// radio button; any other is a well that says what became of it, with at most one way on beside the words:
//   · certainly not made → "Try again", a new purchase with its price on it
//   · perhaps made, perhaps billed → "Check again", which only fetches. It is never sent again — not by
//     this page, and not by a button that looks like it might.
import { useId, type ReactNode } from 'react';
import { AlertTriangle, Check, XCircle } from 'lucide-react';
import clsx from 'clsx';
import { failureCopy, refusalCopy, unknownCopy, unsentCopy, type LookTile } from '../../../lib/cast-tiles';
import { PILL_CLASS } from '../../run/JobCards';
import { Button } from '../../ui/Button';
import { DraftOrder, type DraftTerms } from './PaidOrder';
import type { useGridRadio } from './useGridRadio';
import { useKeptFocus } from './useKeptFocus';

/** What useGridRadio gives one option. */
export type RadioProps = ReturnType<ReturnType<typeof useGridRadio<HTMLButtonElement>>['itemProps']>;

export interface CandidateTileProps {
  tile: LookTile;
  /** Its part in the radio group; used only while it is a choice. */
  radio: RadioProps;
  /** What a "Try again" is priced against; null where nothing can be ordered. */
  terms: DraftTerms | null;
  onCheck: (batchId: string) => void;
  checking: boolean;
}

const TONE = { quiet: 'bg-surface-2', warn: 'bg-[var(--status-warn-soft)]', failed: 'bg-[var(--status-failed-soft)]' };
const PILL_TONE = { quiet: 'bg-surface-3 text-ink-muted', warn: 'bg-surface-1 text-status-warn', failed: 'bg-surface-1 text-status-failed' };

/** The square a picture would stand in — and taller where the words need it: they are never cut off. */
function Well({ tone = 'quiet', pill, children, foot }: { tone?: keyof typeof TONE; pill?: string; children?: ReactNode; foot?: ReactNode }) {
  const Icon = tone === 'failed' ? XCircle : AlertTriangle;
  return (
    <div className={clsx('relative flex aspect-square w-full flex-col items-center justify-center gap-2 rounded-r2 border border-line p-3 text-center text-caption text-ink-secondary', TONE[tone])}>
      {pill && (
        <span className={clsx(PILL_CLASS, 'shrink-0 gap-1 whitespace-nowrap', PILL_TONE[tone])}>
          {tone !== 'quiet' && <Icon size={12} aria-hidden />}{pill}
        </span>
      )}
      {children}
      {foot}
    </div>
  );
}

/** Where the keyboard's place goes when a tile's button is gone: the picture that came of it, or the tile. */
const pictureOrTile = (root: HTMLElement) => root.querySelector<HTMLElement>('[role="radio"]') ?? root;

/** Free: it fetches what the provider may already have made. (Under a text: `-ml-2.5`, so that its words line up.) */
export const CheckAgain = ({ checking, onClick, className }: { checking: boolean; onClick: () => void; className?: string }) => (
  <Button variant="ghost" size="sm" className={className} loading={checking} onClick={onClick}>{checking ? 'Checking…' : 'Check again'}</Button>
);

function Outcome({ tile, onCheck, checking }: Pick<CandidateTileProps, 'tile' | 'onCheck' | 'checking'>) {
  const { image, batch, state, model, provider } = tile;
  switch (state) {
    case 'done': return <Well><p>This image arrived, but its file is not in the draft folder any more.</p></Well>;
    case 'queued': return <Well pill="Queued" />;
    case 'drawing':
      // the shimmer is on the words: on an empty box it would paint nothing (base.css clips it to text)
      return (
        <Well foot={<div className="absolute inset-x-1 bottom-0"><div className="sweep h-[3px]" role="presentation" /></div>}>
          <span className="shimmer">Drawing {tile.name.toLowerCase()}…</span>
        </Well>
      );
    case 'refused': return <Well tone="warn" pill="Refused"><p title={image.error?.message}>{refusalCopy(image, model, provider)}</p></Well>;
    case 'failed': return <Well tone="failed" pill="Failed"><p title={image.error?.message}>{failureCopy(image, provider)}</p></Well>;
    case 'cancelled': return <Well><p>{unsentCopy(image, batch)}</p></Well>;
    case 'unknown':
      return (
        <Well
          tone="warn"
          pill="Outcome unknown"
          foot={tile.canCheck && <CheckAgain checking={checking} onClick={() => onCheck(image.batchId!)} />}
        >
          {unknownCopy(provider, { canCheck: tile.canCheck, answered: tile.checked && !checking }).map((line, k) => (
            <p key={line} title={k === 0 ? image.error?.message : undefined}>{line}</p>
          ))}
        </Well>
      );
  }
}

export function PictureChoice({ radio, label, url, describedBy }: {
  radio: RadioProps; label: string; url: string; describedBy?: string;
}) {
  const selected = radio['aria-checked'];
  return (
    <button
      type="button"
      {...radio}
      aria-label={label}
      aria-describedby={describedBy}
      className={clsx(
        'relative rounded-r2 border p-1 transition-colors duration-[120ms]',
        selected ? 'border-accent bg-[var(--accent-soft)]' : 'border-line bg-surface-1 hover:border-line-strong',
      )}
    >
      <img src={url} alt="" className="aspect-square w-full rounded-r1 bg-stage object-contain" />
      {selected && (
        <span className="absolute right-2.5 top-2.5 flex h-5 w-5 items-center justify-center rounded-full bg-accent text-onaccent">
          <Check size={12} strokeWidth={3} aria-hidden />
        </span>
      )}
    </button>
  );
}

export function CandidateTile({ tile, radio, terms, onCheck, checking }: CandidateTileProps) {
  const costId = useId();
  const kept = useKeptFocus<HTMLDivElement>(pictureOrTile);
  return (
    <div {...kept} tabIndex={-1} {...(tile.usable ? {} : { role: 'group', 'aria-label': tile.name })} className="flex min-w-0 flex-col gap-1.5">
      {tile.usable ? (
        <PictureChoice radio={radio} label={tile.label} url={tile.image.url!} describedBy={tile.cost ? costId : undefined} />
      ) : (
        <Outcome tile={tile} onCheck={onCheck} checking={checking} />
      )}
      <p className="tnum flex items-baseline justify-between gap-2 px-1 text-caption text-ink-muted">
        <span className="min-w-0 truncate">{tile.name}{tile.style && ` · ${tile.style}`}</span>
        {tile.cost && <span id={costId} className="shrink-0">{tile.cost}</span>}
      </p>
      {tile.retry && terms && (
        <DraftOrder terms={terms} body={tile.retry} label={<>Try again<span className="sr-only"> with current settings</span></>} variant="secondary" size="sm">
          <p className="text-caption text-ink-muted">Uses the current brief, style and model.</p>
        </DraftOrder>
      )}
    </div>
  );
}
