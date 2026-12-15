// What the last paid order has to say, under the button that sent it: the copy for each kind of notice
// useCastOrder can end in, and the one safe way on after an order nobody answered.
import { Button } from '../../ui/Button';
import type { CastOrderNotice } from './useCastOrder';

export function OrderNotice({ notice, onRetry, retrying = false }: {
  notice: CastOrderNotice | null;
  /** Sends the very same order again (useCastOrder's retry) — offered only where that cannot buy twice. */
  onRetry?: () => void;
  retrying?: boolean;
}) {
  if (!notice) return null;
  const { kind, message, hint } = notice;
  return (
    <div role="alert" className={kind === 'rejected' ? 'text-status-failed' : 'text-status-warn'}>
      <p className="max-w-[640px] text-caption">
        {kind === 'rejected' && "Couldn't start generating — "}{message}{hint && ` — ${hint}`}
      </p>
      {kind === 'unconfirmed' && onRetry && <Button size="sm" className="mt-2" loading={retrying} onClick={onRetry}>Retry the same order</Button>}
    </div>
  );
}
