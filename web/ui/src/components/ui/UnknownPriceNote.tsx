// The honest answer when there is no rate on file. Every render provider we ship is priced today;
// this is the path the NEXT one lands on until its rates are looked up — and the path a custom image
// model is always on, because nobody has verified what that endpoint costs.
//
// Two things have to be true at once, and it is easy to get either one wrong:
//   1. Unknown is NOT free. The work bills exactly like any other, so the copy says so in words —
//      no "$0.00", no borrowed sibling rate, no cheerful silence.
//   2. Unknown does NOT block. The estimate will never arrive, so the paid button stays enabled and
//      this note carries the caution instead — amber, not green, and never a spinner.
// The `hint` comes from the server's `unknownPrice.hint`: it names the provider and where the rate
// could be looked up, so the note is actionable rather than merely apologetic.
import clsx from 'clsx';

export interface UnknownPriceNoteProps {
  hint?: string | null;
  className?: string;
  /** What has no rate: a render (per second), or an image of the cast creator (per image). */
  variant?: 'render' | 'image';
  /** image variant: the model's display name ("Custom model (my/endpoint)"). */
  model?: string;
  /** image variant: the provider's display name ("fal.ai"). */
  provider?: string;
}

export function UnknownPriceNote({ hint, className, variant = 'render', model = 'this model', provider = 'this provider' }: UnknownPriceNoteProps) {
  return (
    <p className={clsx('mt-2 text-caption text-status-warn', className)} aria-live="polite">
      <span className="font-medium">Price not set</span>
      {variant === 'image'
        ? ` — this still costs money; there's no per-image rate on file for ${model} on ${provider}, so there's no estimate to show. `
        : ' — this render still costs money; the provider does not publish a per-second rate, so there is no estimate to show. '}
      {hint}
    </p>
  );
}
