// Button with the CostTag pattern: money-bearing actions carry their price INSIDE the button,
// stated calmly before the click — never a surprise charge. The first paid click per browser asks
// once (see useFirstPaidConfirm in this file).
import { forwardRef, useSyncExternalStore, type ButtonHTMLAttributes, type ReactNode } from 'react';
import clsx from 'clsx';
import { Spinner } from './Spinner';
import { usd } from '../../lib/format';

type Variant = 'primary' | 'secondary' | 'ghost' | 'quiet' | 'destructive';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: 'lg' | 'md' | 'sm';
  loading?: boolean;
  icon?: ReactNode;
  /** Estimated cost in USD — renders the integrated CostTag segment. */
  costUsd?: number | null;
  /**
   * The action costs money but NO rate is on file for it — per second for a render, per image for
   * the cast creator. This is a different state from `costUsd === null`, which means "the estimate is
   * still loading" and rightly disables the button: an unknown rate never resolves, so blocking would
   * strand a perfectly usable model behind a spinner forever. The button stays clickable and the tag
   * stops pretending to know a number — warn, don't block.
   */
  costUnknown?: boolean;
}

const variantClass: Record<Variant, string> = {
  primary: 'bg-accent text-onaccent hover:bg-accent-hover active:scale-[0.98] disabled:bg-surface-2 disabled:text-ink-faint',
  secondary: 'bg-surface-2 border border-line-strong text-ink hover:bg-surface-3 disabled:text-ink-faint',
  ghost: 'text-ink-secondary hover:bg-surface-2 disabled:text-ink-faint',
  quiet: 'text-accent hover:text-accent-hover disabled:text-ink-faint',
  destructive: 'text-status-failed hover:bg-[var(--status-failed-soft)] disabled:text-ink-faint',
};
const sizeClass = { lg: 'h-9 px-4 text-label', md: 'h-8 px-3 text-label', sm: 'h-7 px-2.5 text-caption' };

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'secondary', size = 'md', loading = false, icon, costUsd, costUnknown = false, className, children, disabled, title, type = 'button', ...rest }, ref,
) {
  // costUsd === null means "this button spends money and its estimate hasn't loaded" — a money
  // button must state its price BEFORE it can fire, so it waits. (undefined = not a priced button.)
  // An unknown RATE is not that: the number is never coming, so the button goes ahead unpriced.
  const awaitingPrice = costUsd === null && !costUnknown;
  const priced = costUsd !== undefined || costUnknown;
  return (
    <button
      ref={ref}
      type={type} // default "button": a Button inside a <form> must never submit it implicitly
      disabled={disabled || loading || awaitingPrice}
      title={awaitingPrice ? 'Waiting for the price estimate…'
        : costUnknown ? 'This spends real money — there is no rate on file, so there is no estimate to show.'
        : title}
      className={clsx(
        'inline-flex items-center gap-2 rounded-r2 font-medium transition-colors duration-[120ms] select-none whitespace-nowrap',
        variantClass[variant], sizeClass[size], className,
      )}
      {...rest}
    >
      {loading ? <Spinner size={14} /> : icon}
      <span>{children}</span>
      {priced && (
        <span
          className={clsx('tnum -mr-1 border-l border-current/20 pl-2 text-caption', costUnknown ? 'opacity-90' : 'opacity-80')}
          // The visible tag deliberately avoids the words the surrounding amber note uses, so the
          // page states "price not set" ONCE, in prose, with the reason — the tag just refuses to
          // show a figure it does not have.
          aria-label={costUnknown ? 'price not set' : awaitingPrice ? 'estimating cost' : `estimated cost ${usd(costUsd as number)}`}
        >
          {costUnknown ? 'rate not on file' : <>≈ {awaitingPrice ? '$…' : usd(costUsd as number)}</>}
        </span>
      )}
    </button>
  );
});

const PAID_KEY = 'kva-paid-confirmed';

// The answer is the browser's, not a button's: every paid button on the page reads the same one, so that
// answering at one of them is answering at all ("This is the only time we ask").
let confirmedUnsaved = false; // answered, in a browser that would not keep it (private mode)
const paidWatchers = new Set<() => void>();
const watchPaid = (tell: () => void) => {
  paidWatchers.add(tell);
  window.addEventListener('storage', tell); // answered in another tab
  return () => { paidWatchers.delete(tell); window.removeEventListener('storage', tell); };
};
const isPaidConfirmed = () => {
  try { return confirmedUnsaved || localStorage.getItem(PAID_KEY) === '1'; } catch { return true; }
};
const confirmPaid = () => {
  try { localStorage.setItem(PAID_KEY, '1'); } catch { confirmedUnsaved = true; }
  for (const tell of paidWatchers) tell();
};

/** One-time "this calls your provider and costs money" confirmation per browser, for the FIRST paid action. */
export function useFirstPaidConfirm() {
  return { needsConfirm: !useSyncExternalStore(watchPaid, isPaidConfirmed), confirm: confirmPaid };
}
