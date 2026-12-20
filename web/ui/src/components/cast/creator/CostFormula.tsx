// The line under every paid cast button: how the total in its tag is made. It words figures the server
// sent (GET image-models, POST …/estimate) and never shows one it was not given — a single unpriced
// shape makes the whole order unpriced, so the note replaces the figures instead of sitting beside a
// sum that leaves an image out.
import clsx from 'clsx';
import type { CastBatchBody, ImageShape } from '../../../../../shared/api-types';
import { usdFine } from '../../../lib/format';
import { UnknownPriceNote } from '../../ui/UnknownPriceNote';

export interface CostFormulaItem {
  shape: ImageShape;
  count: number;
  /** The price of ONE image of this shape, from the API (GET image-models / POST estimate); null = unpriced. */
  perUsd: number | null;
}

export interface CostFormulaProps {
  items: CostFormulaItem[];
  /** Text-only on the first order. Variations, edits and views also send a reference. */
  kind?: CastBatchBody['kind'];
  noun: 'look' | 'view' | 'image';
  modelLabel: string;
  providerLabel: string;
  /** Measured seconds per image; left out (no "typ.") when nothing has been measured. */
  typS?: number | null;
  /** No rate on file: the image UnknownPriceNote replaces every figure. */
  unknown?: boolean;
  /** The provider reports what each image cost (image-models' billedCost): add the billed line. */
  reportsBilled?: boolean;
  className?: string;
}

// Some rates use a sample input allowance. None measures the tokens in the actual request.
export function inputCostNote(kind: CastBatchBody['kind'] = 'looks') {
  return kind === 'looks'
    ? 'The estimate excludes your prompt’s token costs. The provider may charge more.'
    : 'The estimate does not measure token costs for your prompt and reference image. The provider may charge more.';
}

export function CostFormula({ items, kind, noun, modelLabel, providerLabel, typS, unknown = false, reportsBilled = false, className }: CostFormulaProps) {
  const ordered = items.filter((i) => i.count > 0);
  if (!ordered.length) return null;
  if (unknown || ordered.some((i) => i.perUsd == null)) {
    return <UnknownPriceNote variant="image" model={modelLabel} provider={providerLabel} className={className} />;
  }
  const total = ordered.reduce((n, i) => n + i.count, 0);
  const amount = `${total} ${noun}${total === 1 ? '' : 's'}`;
  const [only] = ordered;
  const sum = ordered.length === 1
    ? `${amount} × ≈ ${usdFine(only!.perUsd)}`
    : `${amount} — ${ordered.map((i) => `${i.count} ${i.shape} × ≈ ${usdFine(i.perUsd)}`).join(' + ')}`;
  return (
    <div className={clsx('tnum space-y-0.5 text-caption text-ink-muted', className)} aria-live="polite">
      <p>{sum} · {modelLabel} on {providerLabel}{typS ? ` · typ. ${typS} s` : ''}</p>
      <p>{inputCostNote(kind)}</p>
      {reportsBilled && <p>{providerLabel} reports what each image actually cost — billed amounts replace estimates as they land.</p>}
    </div>
  );
}
