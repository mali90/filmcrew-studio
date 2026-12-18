// The reference set as a grid of slots, in the order a save (and a render) sends them (ux-spec §3.3, §7).
// Selecting is the menu, as in ClipStrip: one slot at a time, its actions in an ordinary row underneath,
// Escape puts it down. The last tile adds a view, until the set is full.
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Plus } from 'lucide-react';
import clsx from 'clsx';
import type { CastViewId } from '../../../../../shared/api-types';
import { DEFAULT_VIEWS, EXTRA_VIEWS, VIEWS } from '../../../../../shared/cast-styles';
import { LIMITS, MAX_REFS } from '../../../lib/cast-limits';
import { slotId, type Slot } from '../../../lib/cast-slots';
import { Button } from '../../ui/Button';
import { FIELD, lengthNote } from './GrowingText';
import { useKeptFocus } from './useKeptFocus';
import { ViewSlot, type ViewSlotProps } from './ViewSlot';

/** The slot that is picked, else the face: neither button does anything but select. */
const pickedOrFirst = (root: HTMLElement) => root.querySelector<HTMLElement>('[aria-pressed="true"]') ?? root.querySelector<HTMLElement>('[aria-pressed]');

export function SlotGrid({ slots, full = false, selected, onSelect, onAdd, actions, children }: {
  slots: Slot[];
  full?: boolean;
  selected: string | null;
  onSelect: (view: string | null) => void;
  /** Left out where the set takes no more changes. */
  onAdd?: (view: CastViewId, text?: string) => void;
  actions: ViewSlotProps['actions'];
  /** The picked slot's actions. */
  children?: ReactNode;
}) {
  // An unfilled slot is removable only if explicitly added. A suggestion
  // can give way to another request, and a Check again receipt takes no place.
  const hasSources = slots.some((s) => !!s.existing);
  const occupied = hasSources ? slots.filter((s) => s.locked || s.chosen || s.coming || s.removable).length : slots.length;
  const alternatives = hasSources ? DEFAULT_VIEWS.filter((v) => v !== 'front' && !slots.some((s) => s.view === v)) : [];
  const extras = EXTRA_VIEWS.filter((view) => !slots.some((s) => !s.existing && s.view === view));
  const kept = useKeptFocus<HTMLDivElement>(pickedOrFirst);
  const root = kept.ref;
  const buttonOf = (view: string) => root.current?.querySelector<HTMLElement>(`[data-view="${view}"]`);

  const landing = useRef<CastViewId | null>(null); // a slot that was just added, and is not on the page yet
  useEffect(() => {
    const button = landing.current && buttonOf(landing.current);
    if (!button) return;
    landing.current = null;
    button.focus();
  });

  const putDown = (e: KeyboardEvent) => {
    // (the first-paid question stands inside the row, and Escape there only answers that)
    if (e.key !== 'Escape' || !selected || (e.target as HTMLElement).closest('[role="dialog"]')) return;
    buttonOf(selected)?.focus();
    onSelect(null);
  };
  return (
    <div {...kept} onKeyDown={putDown} className="space-y-3">
      <ul role="list" aria-label="Reference views" className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        {slots.map((slot) => (
          <ViewSlot key={slotId(slot)} slot={slot} selected={slotId(slot) === selected} onSelect={() => onSelect(slotId(slot) === selected ? null : slotId(slot))} actions={actions} />
        ))}
        {onAdd && (
          <AddView
            offered={[...alternatives, ...extras]}
            full={full || occupied >= MAX_REFS}
            onAdd={(view, text) => { landing.current = view; onAdd(view, text); }}
          />
        )}
      </ul>
      {children}
    </div>
  );
}

const CHIP = 'h-7 rounded-full border border-line px-3 text-caption text-ink-secondary transition-colors duration-[120ms] hover:border-line-strong hover:bg-surface-2 hover:text-ink';
const FULL = `A character holds at most ${MAX_REFS} reference images — a render can't use more. Remove one first.`;

function AddView({ offered, full, onAdd }: { offered: CastViewId[]; full: boolean; onAdd: (view: CastViewId, text?: string) => void }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState<string | null>(null); // the words of a custom view being written
  const button = useRef<HTMLButtonElement>(null);
  const close = () => { setOpen(false); setText(null); };
  const add = (view: CastViewId, words?: string) => { close(); onAdd(view, words); };
  return (
    <li
      className="min-w-0"
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || !open) return;
        e.stopPropagation(); // it closes this, and leaves the picked slot alone
        close();
        button.current?.focus();
      }}
    >
      <div className={clsx('flex min-h-0 w-full flex-col items-center justify-center gap-3 rounded-r2 border border-dashed border-line-strong p-3', !open && 'aspect-square p-0', full && 'opacity-60')}>
        <button
          ref={button}
          type="button"
          disabled={full}
          title={full ? FULL : undefined}
          aria-expanded={full ? undefined : open}
          aria-controls={open ? id : undefined}
          onClick={() => (open ? close() : setOpen(true))}
          className={clsx('flex flex-col items-center justify-center gap-1 rounded-r2 text-caption text-ink-muted transition-colors duration-[120ms] enabled:hover:text-ink-secondary', !open && 'h-full w-full')}
        >
          {!full && <Plus size={16} aria-hidden />}
          <span>{full ? 'Full' : 'Add a view'}</span>
        </button>
        {open && !full && (
          <div id={id} className="w-full">
            {text === null ? (
              <div className="flex flex-wrap justify-center gap-1.5">
                {offered.map((view, k) => {
                  const { label, hint } = VIEWS.find((v) => v.id === view)!;
                  return (
                    <button key={view} type="button" autoFocus={k === 0} title={hint} className={CHIP} onClick={() => (view === 'custom' ? setText('') : add(view))}>
                      {view === 'custom' ? `${label}…` : label}
                    </button>
                  );
                })}
              </div>
            ) : (
              <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); if (text.trim()) add('custom', text.trim()); }}>
                <label htmlFor={`${id}-text`} className="block text-caption text-ink-secondary">What should it show?</label>
                <input
                  id={`${id}-text`}
                  autoFocus
                  value={text}
                  maxLength={LIMITS.viewText}
                  onChange={(e) => setText(e.target.value)}
                  placeholder="e.g. laughing, one hand raised"
                  aria-describedby={`${id}-note`}
                  className={clsx(FIELD, 'h-8 px-2')}
                />
                <p id={`${id}-note`} className="text-caption text-ink-muted empty:hidden">{lengthNote(text, LIMITS.viewText)}</p>
                <Button type="submit" size="sm" disabled={!text.trim()}>Add it</Button>
              </form>
            )}
          </div>
        )}
      </div>
    </li>
  );
}
