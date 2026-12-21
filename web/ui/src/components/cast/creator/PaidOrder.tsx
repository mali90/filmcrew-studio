// One paid cast button with everything that has to stand with it: the total inside it, why it waits, what
// the last click came to, and how the total is made (ux-spec §5). PaidOrder is the look of it; DraftOrder
// is one for a batch on a draft, priced by the server's own quote (useCastOrder).
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { CastBatch, CastBatchBody, CastOrderResult, ImageShape } from '../../../../../shared/api-types';
import { PaidButton } from '../../run/review/PaidButton';
import type { ButtonProps } from '../../ui/Button';
import { CostFormula, type CostFormulaItem, type CostFormulaProps } from './CostFormula';
import { OrderNotice } from './OrderNotice';
import { useCastOrder, type CastOrderNotice } from './useCastOrder';
import { useKeptFocus } from './useKeptFocus';

/** Who a batch would run on, as the formula line names it. */
export interface OrderMaker { modelLabel: string; providerLabel: string; reportsBilled?: boolean }

interface Shown extends OrderMaker {
  label: ReactNode;
  variant?: ButtonProps['variant'];
  size?: ButtonProps['size'];
  /** Why nothing can be ordered yet, in words. */
  blocked?: string | null;
  /** What one image of it is called in the formula. */
  noun?: CostFormulaProps['noun'];
  /** What the last click, or the last save, has to say. */
  children?: ReactNode;
}

/** The paid button itself: the first-paid question is asked in front of it, and closing that comes back to it. */
const opener = (root: HTMLElement) => root.querySelector<HTMLElement>('button');

/** The first-paid question was answered, but no longer about what the button was for when it was asked. */
const MOVED: CastOrderNotice = {
  kind: 'price-changed', message: 'This order or its price was read again while you were being asked, so nothing was bought. Check the button, then click it again.',
};

export function PaidOrder({ label, variant = 'primary', size = 'lg', blocked = null, identity, costUsd, costUnknown, ordering, onPaidClick, items, kind, noun = 'look', modelLabel, providerLabel, reportsBilled, children }: Shown & {
  /** What exactly a click would buy (PaidButton), in one value that stays the same for as long as that does.
   *  Undefined while there is no price to buy it at. */
  identity: string | undefined;
  costUsd: number | null;
  costUnknown: boolean;
  ordering: boolean;
  onPaidClick: () => void;
  items: CostFormulaItem[];
  kind?: CastBatchBody['kind'];
}) {
  const reasonId = useId();
  const kept = useKeptFocus<HTMLDivElement>(opener);
  // The dialog may leave focus here while a new price is pending. Hand
  // it back only if the person has not moved to another control.
  useLayoutEffect(() => {
    const target = kept.ref.current;
    if (target && document.activeElement === target) opener(target)?.focus({ preventScroll: true });
  });
  const [moved, setMoved] = useState(false);
  return (
    <div className={size === 'lg' ? 'space-y-3' : 'space-y-1.5'}>
      {/* the focus comes back to the button after an order, so a key that is held down must not press it again */}
      <div {...kept} tabIndex={-1} data-dialog-fallback onKeyDown={(e) => { if (e.repeat && e.key === 'Enter') e.preventDefault(); }}>
        <PaidButton
          className={size === 'sm' ? 'max-w-full !h-auto min-h-7 !whitespace-normal py-1' : undefined}
          variant={variant}
          size={size}
          identity={blocked ? undefined : identity} // a button that went off behind the question sells nothing
          onMoved={() => setMoved(true)}
          costUsd={costUsd}
          costUnknown={costUnknown}
          loading={ordering}
          disabled={!!blocked}
          title={blocked ?? undefined}
          aria-describedby={blocked ? reasonId : undefined}
          onPaidClick={() => { setMoved(false); onPaidClick(); }}
        >
          {label}
        </PaidButton>
      </div>
      <CostFormula items={items} kind={kind} noun={noun} modelLabel={modelLabel} providerLabel={providerLabel} unknown={costUnknown} reportsBilled={reportsBilled} />
      {blocked && <p id={reasonId} className="text-caption text-ink-muted">{blocked}</p>}
      <OrderNotice notice={moved ? MOVED : null} />
      {children}
    </div>
  );
}

/** What every order on one draft has in common, whichever button places it. */
export interface DraftTerms extends OrderMaker {
  /** A custom model can have a separate endpoint for variations, edits and views. */
  editLabel?: string;
  draftId: string;
  /** The draft holds everything on screen. Until it does, the server would quote other words. */
  saved: boolean;
  /** The draft's revision: a new one is a new quote. */
  updatedAt: string;
  /** Its batches, which say what has been ordered already. */
  batches: readonly CastBatch[];
  /** Why this draft can order nothing at all right now. */
  blocked: string | null;
}

const SHAPES: readonly ImageShape[] = ['square', 'portrait'];

/** The quote's prices by shape, as the formula line adds them up. */
const itemsOf = (perImage: (number | null)[], shapes: ImageShape[] | undefined): CostFormulaItem[] => SHAPES.flatMap((shape) => {
  const prices = perImage.filter((_, k) => (shapes?.[k] ?? 'square') === shape);
  return prices.length ? [{ shape, count: prices.length, perUsd: prices[0] ?? null }] : [];
});

export function DraftOrder({ terms, body, shapes, blocked, landing = null, onPlaced, children, ...shown }: Omit<Shown, keyof OrderMaker> & {
  terms: DraftTerms;
  /** Null while there is nothing to order yet. */
  body: CastBatchBody | null;
  /** The shape of each image in the order; left out, they are all square (looks are). */
  shapes?: ImageShape[];
  /** What to say until this button has something of its own to say (read once, when it appears). */
  landing?: CastOrderNotice | null;
  /** The order is in. Not called once the button has left the page: the person is somewhere else. */
  onPlaced?: (result: CastOrderResult) => void;
}) {
  const { draftId, saved, updatedAt, batches, blocked: never, editLabel, ...maker } = terms;
  const why = blocked ?? never;
  const order = useCastOrder({ draftId, body, enabled: saved && !why, updatedAt, batches, landing });
  const here = useRef(true);
  useEffect(() => { here.current = true; return () => { here.current = false; }; }, []);
  const place = async (send: typeof order.order) => {
    const result = await send();
    if (result && here.current) onPlaced?.(result);
  };
  const skipped = order.estimate?.skipped ?? [];
  return (
    <PaidOrder
      {...shown}
      {...maker}
      modelLabel={editLabel && body && body.kind !== 'looks' ? editLabel : maker.modelLabel}
      blocked={why}
      identity={order.estimate && JSON.stringify([order.estimate.updatedAt, order.estimate.quote])}
      costUsd={order.costUsd}
      costUnknown={order.costUnknown}
      ordering={order.ordering}
      onPaidClick={() => void place(order.order)}
      items={itemsOf(order.perImage, shapes)}
      kind={body?.kind}
    >
      {children}
      {order.refusal && <p className="max-w-[640px] text-caption text-status-warn">{order.refusal}</p>}
      {skipped.length > 0 && <p className="tnum text-caption text-status-warn">Left out of this order: {skipped.join(', ')}.</p>}
      <OrderNotice notice={order.notice} onRetry={() => void place(order.retry)} retrying={order.ordering} />
    </PaidOrder>
  );
}
