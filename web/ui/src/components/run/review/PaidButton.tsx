// Every money-bearing button in the review flow and the cast creator goes through this wrapper: the
// price is stated on the button (CostTag), the very first paid click per browser asks once, and the
// click is the natural moment to request OS-notification permission ("I'll be waiting").
import { useCallback, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle } from 'lucide-react';
import { Button, useFirstPaidConfirm, type ButtonProps } from '../../ui/Button';
import { Dialog } from '../../ui/Dialog';
import { requestNotifyPermission } from '../../../hooks/useNotifications';

/** The one-time sentence, shared by everything that asks (both confirm shapes here, and the plan review's own
 *  dialog) so the promise cannot drift between them. It is asked once for images AND video, so it names
 *  both: whichever comes first, the other never asks. */
export const CONFIRM_TEXT = 'Generating images and rendering video call your provider (fal.ai or Segmind) with your key and '
  + 'bill that account. Every paid button states its estimated price when a rate is on file — and says so when one '
  + 'isn\'t. This is the only time we ask.';

export function PaidButton({
  onPaidClick, children, confirmMode = 'modal', confirmSlot = null, identity, onMoved, ...rest
}: Omit<ButtonProps, 'onClick'> & {
  onPaidClick: () => void;
  /**
   * What exactly a click buys, as an opaque value: another one is another purchase, whatever it costs.
   * With it, the answer to the question counts only for the purchase it was asked about. Left out, only
   * a price that moved behind the modal is noticed.
   */
  identity?: string;
  /** Continue bought nothing: by then the button was for another purchase, or had no price. */
  onMoved?: () => void;
  /**
   * How the first-paid confirmation asks. `modal` opens this component's own Dialog; `inline`
   * renders the same sentence into a slot the PARENT owns, because a PaidButton that already lives
   * inside an open Dialog would otherwise stack a second scrim over the first (spec D13b) — and two
   * scrims read as two decisions when there is only one.
   */
  confirmMode?: 'modal' | 'inline';
  /** Where the inline confirmation renders. Null falls back to rendering it beside the button. */
  confirmSlot?: HTMLElement | null;
}) {
  const { needsConfirm, confirm } = useFirstPaidConfirm();
  const [asking, setAsking] = useState(false);
  const price = rest.costUnknown ? 'unknown' : rest.costUsd;
  const asked = useRef<{ price: typeof price; identity: typeof identity }>({ price: undefined, identity: undefined });
  // Stable identity on purpose: an inline arrow ref would detach/re-attach on EVERY re-render
  // (React 18 callback-ref semantics), and this page re-renders per SSE log line — the note would
  // yank the scroll position back down while the user re-reads a seam warning above it.
  const reveal = useCallback((el: HTMLDivElement | null) => { el?.scrollIntoView?.({ block: 'nearest' }); }, []);

  const go = () => {
    requestNotifyPermission();
    onPaidClick();
  };
  const accept = () => {
    setAsking(false);
    // Another tab may have changed the order while the question was up, and its price is null while it is
    // read again. Either way buy nothing, leave the question unanswered, and let the button show what it
    // is for now. (Without an identity only the modal checks: it covers the button, so a price that moved
    // under it was never seen; inline, the price stays in view beside the question.)
    const named = asked.current.identity !== undefined;
    const moved = price !== asked.current.price || (named && identity !== asked.current.identity);
    if (moved && (named || confirmMode === 'modal')) {
      if (named) onMoved?.();
      return;
    }
    confirm();
    go();
  };

  // price gating lives in Button itself: costUsd === null renders "≈ $…" and disables the click
  const click = () => {
    if (!needsConfirm) { go(); return; }
    asked.current = { price, identity };
    setAsking(true);
  };
  const button = <Button {...rest} onClick={click}>{children}</Button>;

  if (confirmMode === 'inline') {
    const note = asking && needsConfirm ? (
      <div
        role="group"
        aria-label="This one spends real money"
        data-testid="paid-inline-confirm"
        // The slot lives in the parent dialog's scrollable content (Dialog caps itself at the
        // viewport); if the user has scrolled elsewhere the note would mount off-screen and the
        // paid click would look like a no-op. Reveal it the moment it exists — `nearest` is a
        // no-op when it is already in view. Optional call: jsdom has no scrollIntoView.
        ref={reveal}
        className="flex flex-col gap-2 rounded-r2 border border-line bg-[var(--status-warn-soft)] p-2.5 text-dense text-ink-secondary"
      >
        <p className="flex gap-2">
          <AlertTriangle size={14} className="mt-0.5 shrink-0 text-status-warn" aria-hidden />
          <span><strong className="text-ink">This one spends real money.</strong> {CONFIRM_TEXT}</span>
        </p>
        <div className="flex justify-end gap-2">
          <Button variant="ghost" size="sm" onClick={() => setAsking(false)}>Not yet</Button>
          <Button variant="primary" size="sm" onClick={accept}>Continue</Button>
        </div>
      </div>
    ) : null;
    return (
      <>
        {note && confirmSlot ? createPortal(note, confirmSlot) : note}
        {button}
      </>
    );
  }

  return (
    <>
      {button}
      <Dialog
        open={asking}
        onClose={() => setAsking(false)}
        title="This one spends real money"
        actions={
          <>
            <Button variant="ghost" onClick={() => setAsking(false)}>Cancel</Button>
            <Button variant="primary" onClick={accept}>Continue</Button>
          </>
        }
      >
        {CONFIRM_TEXT}
      </Dialog>
    </>
  );
}
