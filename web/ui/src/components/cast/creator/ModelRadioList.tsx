// The image models to choose from, on one provider: a row each, with what an image costs there.
import clsx from 'clsx';
import type { ImageShape } from '../../../../../shared/api-types';
import { usdFine } from '../../../lib/format';
import { lowestPriceId, type ModelOption } from './model-options';
import { useGridRadio } from './useGridRadio';

const PILL = 'rounded-full bg-surface-3 px-1.5 py-px text-caption';
const SHAPES: ImageShape[] = ['square', 'portrait'];

/** "≈ $0.053 square · ≈ $0.041 portrait". A shape nobody priced says so, and never reads as $0. */
const priceLine = (prices: ModelOption['prices']) => (SHAPES.every((s) => prices?.[s] == null)
  ? 'rate not on file'
  : SHAPES.map((s) => (prices![s] == null ? `${s}: rate not on file` : `≈ ${usdFine(prices![s])} ${s}`)).join(' · '));

export function ModelRadioList({ options, value, onChange }: {
  /** One per model, all on the same provider. */
  options: ModelOption[];
  /** The chosen one's id. */
  value: string;
  onChange: (id: string) => void;
}) {
  const lowest = lowestPriceId(options);
  const { groupProps, itemProps } = useGridRadio(1, {
    count: options.length,
    selected: options.findIndex((o) => o.id === value),
    onSelect: (i) => onChange(options[i]!.id),
    isDisabled: (i) => !options[i]!.available,
  });
  return (
    <div {...groupProps} aria-label="Image model" className="flex flex-col gap-2">
      {options.map((o, i) => (
        <button
          key={o.id}
          type="button"
          {...itemProps(i)}
          disabled={!o.available}
          className={clsx(
            'flex flex-col items-start gap-1 rounded-r2 border px-3 py-2 text-left transition-colors duration-[120ms]',
            o.id === value ? 'border-accent bg-[var(--accent-soft)]' : 'border-line bg-surface-2 enabled:hover:border-line-strong',
            !o.available && 'cursor-not-allowed',
          )}
        >
          <span className={clsx('flex flex-wrap items-center gap-2', !o.available && 'opacity-45')}>
            <span className="text-label text-ink">{o.label}</span>
            {o.recommended && <span className={clsx(PILL, 'text-ink-muted')}>Recommended</span>}
            {o.id === lowest && <span className={clsx(PILL, 'font-medium text-ink')}>Lowest price</span>}
          </span>
          <span className={clsx('tnum text-caption text-ink-muted', !o.available && 'opacity-45')}>{priceLine(o.prices)}</span>
          {/* not dimmed with the row: it is there to be read */}
          {o.reason && <span className="text-caption text-ink-muted">{o.reason}</span>}
        </button>
      ))}
    </div>
  );
}
