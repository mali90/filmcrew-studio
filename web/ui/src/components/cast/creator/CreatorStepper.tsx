// The creator's spine: Describe · Look · Views · Profile · Save. It wears the run page's PhaseStrip
// but is navigation, so every step can be gone to — and a locked one says why in words under its
// label (ux-spec §3.0, §7). It stays focusable for that reason: disabled, the reason would be out of
// reach of a keyboard.
import { useId } from 'react';
import { Check } from 'lucide-react';
import clsx from 'clsx';
import type { CreatorStep } from './creator-steps';

export interface CreatorStepperStep {
  key: CreatorStep;
  label: string;
  /** One line under the label: the style, "8 looks · 1 chosen", "3 of 4", "generating", "optional". */
  sub?: string;
  state: 'done' | 'current' | 'available' | 'locked';
  /** Why a locked step is locked ("Choose a look first."). */
  lockedReason?: string;
}

export function CreatorStepper({ steps, current, onSelect }: { steps: CreatorStepperStep[]; current: CreatorStep; onSelect: (step: CreatorStep) => void }) {
  const id = useId();
  const currentIdx = steps.findIndex((s) => s.key === current);
  return (
    <nav aria-label="Character steps" className="sticky top-14 z-30 -mx-6 h-12 border-b border-line bg-surface-0/90 px-6 backdrop-blur">
      <ol className="mx-auto flex h-full max-w-[1280px] items-center">
        {steps.map((s, i) => {
          const locked = s.state === 'locked';
          const here = s.key === current;
          const labelId = `${id}-${s.key}`;
          const lineId = `${labelId}-line`;
          const line = locked ? s.lockedReason : s.sub;
          return (
            // On a phone, the words of the step the person is on are cut short where they do not fit: a stepper
            // wider than the window has the whole page scroll sideways.
            <li key={s.key} className={clsx('flex items-center', i > 0 && 'flex-1', here && 'max-sm:min-w-0 max-sm:flex-initial')}>
              {i > 0 && (
                <span
                  aria-hidden
                  className={clsx('mx-1 h-0.5 min-w-2 flex-1 rounded-full sm:mx-1.5 sm:min-w-3 md:mx-3 md:min-w-6', i <= currentIdx ? 'bg-accent-strong' : 'bg-line')}
                />
              )}
              <button
                type="button"
                // The sub-label belongs to the name; a lock's reason is its description, read once.
                aria-labelledby={line && !locked ? `${labelId} ${lineId}` : labelId}
                aria-describedby={line && locked ? lineId : undefined}
                aria-current={here ? 'step' : undefined}
                aria-disabled={locked || undefined}
                title={locked ? s.lockedReason : undefined}
                onClick={() => { if (!locked) onSelect(s.key); }}
                className={clsx('flex min-w-0 items-center rounded-r2 px-1 py-1 text-left', locked ? 'cursor-not-allowed' : 'hover:bg-surface-2')}
              >
                <span
                  aria-hidden
                  className={clsx(
                    'flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-full',
                    here ? 'ring-2 ring-accent'
                      : s.state === 'done' ? 'bg-[var(--status-done-soft)] text-status-done'
                        : 'border-2 border-line-strong',
                    locked && 'opacity-45',
                  )}
                >
                  {here ? <span className="h-2 w-2 rounded-full bg-accent" /> : s.state === 'done' && <Check size={12} strokeWidth={3} />}
                </span>
                {/* Where five steps' words do not fit, only the step the person is on keeps its own in view.
                    The reason is never dimmed with the step it locks: it is there to be read. */}
                <span className={clsx('ml-2 min-w-0 flex-col items-start leading-none', here ? 'flex' : 'hidden md:flex')}>
                  <span id={labelId} className={clsx('text-label', here ? 'text-ink' : 'text-ink-muted', locked && 'opacity-45')}>{s.label}</span>
                  {line && <span id={lineId} className={clsx('tnum mt-0.5 max-w-full truncate text-caption text-ink-muted', !here && 'hidden lg:block')}>{line}</span>}
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
