// What the last paid order has to say, under the button that sent it: the copy for each kind of notice
// useCastOrder can end in, and the one safe way on after an order nobody answered.
import type { CastBatchBody } from '../../../../../shared/api-types';
import { plural } from '../../../lib/cast-tiles';
import { PaidButton } from '../../run/review/PaidButton';
import { inputCostNote } from './CostFormula';
import type { CastOrderNotice } from './useCastOrder';

/** What a repeat of an order buys, in words: the button beside it may be for another one by now. */
function retryWords(body: CastBatchBody): string {
  switch (body.kind) {
    case 'looks': return `Retry ${plural(body.count, 'look')}`;
    case 'more': return `Retry ${body.count} more like this`;
    case 'views': return `Retry ${plural(body.views.length, 'view')}`;
    default: return 'Retry the change';
  }
}

export function OrderNotice({ notice, onRetry, retrying = false }: {
  notice: CastOrderNotice | null;
  /** PAID, unless the first one arrived: sends the very same order again (useCastOrder's retry), which cannot buy it twice. */
  onRetry?: () => void;
  retrying?: boolean;
}) {
  if (!notice) return null;
  const { kind, message, hint, click } = notice;
  return (
    <div role="alert" className={kind === 'rejected' ? 'text-status-failed' : 'text-status-warn'}>
      <p className="max-w-[640px] text-caption">
        {kind === 'rejected' && "Couldn't start generating — "}{message}{hint && (kind === 'unconfirmed' ? ` ${hint}` : ` — ${hint}`)}
      </p>
      {click && onRetry && (
        <>
          <PaidButton size="sm" className="mt-2" identity={click.token} costUsd={click.shown.usd} costUnknown={click.shown.unknown} loading={retrying} onPaidClick={onRetry}>
            {retryWords(click.body)}
          </PaidButton>
          {!click.shown.unknown && <p className="mt-1.5 text-caption text-ink-muted">{inputCostNote(click.body.kind)}</p>}
        </>
      )}
    </div>
  );
}
