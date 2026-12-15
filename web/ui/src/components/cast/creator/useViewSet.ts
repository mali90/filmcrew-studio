// The set of views a save will copy, kept for the person (ux-spec §3.3). A view they paid for joins it by
// itself when it arrives — whichever step is open, and after coming back — because nothing else would put it
// there: the server records the image and leaves the set alone. What they decide stands: a take they chose
// stays chosen until a newer one arrives, and a view they took out stays out.
//
// Everything here is free. The decisions live in this browser and are written down BEFORE the draft is
// changed, so another tab that sees the changed draft already knows why.
import { useEffect, useMemo, useRef, useState } from 'react';
import type { CastDraft, CastViewId } from '../../../../../shared/api-types';
import { buildSlots, joinedSet, NO_NOTES, settle, setWith, type Slot, type SlotNotes } from '../../../lib/cast-slots';
import { useToast } from '../../ui/Toast';
import { retryDelay, wordsOf } from './common';
import { onSlotNotes, readSlotNotes, writeSlotNotes } from './creator-storage';
import { isRefusal } from './orders';
import type { WriteSelection } from './useSelectionWriter';

export interface ViewSet {
  notes: SlotNotes;
  /** One more slot. A view that was taken out comes back with the takes it had. */
  add: (view: CastViewId, text?: string) => void;
  /** Out of the set. Its images stay in the draft. */
  remove: (view: CastViewId) => void;
  /** To the take before (-1) or after (+1) the chosen one. */
  step: (view: CastViewId, by: -1 | 1) => void;
  /** A take that waits beside the set goes into it. */
  keep: (view: CastViewId) => void;
  /** Why finished views are not in the set yet. */
  problem: string | null;
  tryAgain: () => void;
}

export function useViewSet(draft: CastDraft, write: WriteSelection): ViewSet {
  const { id } = draft;
  const { toast } = useToast();
  const own = useRef(NO_NOTES); // stands in where the browser keeps nothing (private mode)
  const latest = () => { own.current = readSlotNotes(id) ?? own.current; return own.current; }; // another tab may have written since
  const [written, setWritten] = useState(0);
  const again = () => setWritten((n) => n + 1);
  const note = (next: SlotNotes) => { own.current = next; writeSlotNotes(id, next); again(); };
  // Read again with every new draft, too: another tab notes why before it changes the draft, and a draft
  // judged by older notes would look like one that still has a view to take in.
  const notes = useMemo(latest, [id, draft, written]);
  useEffect(() => onSlotNotes(id, again), [id]);

  // ── finished views join by themselves ──
  const [problem, setProblem] = useState<string | null>(null);
  const failures = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const here = useRef(true);
  useEffect(() => { here.current = true; return () => { here.current = false; clearTimeout(timer.current); }; }, []);

  const allIn = () => { clearTimeout(timer.current); failures.current = 0; setProblem(null); };
  const join = async () => {
    clearTimeout(timer.current);
    try {
      await write((d) => { const views = joinedSet(d, latest()); return views && { views }; });
      allIn();
    } catch (e) {
      setProblem(wordsOf(e));
      // Refused is an answer: it is tried again when the draft changes, or when the person asks.
      if (isRefusal(e) || !here.current) return;
      failures.current += 1;
      timer.current = setTimeout(() => void join(), retryDelay(failures.current));
    }
  };
  useEffect(() => {
    if (draft.status === 'open' && joinedSet(draft, latest())) void join(); else allIn();
  }, [draft, notes]);

  // ── what the person does ──
  const change = async (view: CastViewId, decide: (draft: CastDraft, slot: Slot) => string[] | null) => {
    try {
      await write((d) => {
        const slot = buildSlots(d, latest()).find((s) => s.view === view);
        const views = slot ? decide(d, slot) : null;
        return views && { views };
      });
    } catch (e) {
      toast({ kind: 'error', text: `Couldn't change the set — ${wordsOf(e)}` });
    }
  };

  return {
    notes,
    add: (view, text) => {
      const { added, settled: { [view]: _before, ...others } } = latest();
      note({ added: [...added.filter((a) => a.view !== view), text ? { view, text } : { view }], settled: others });
    },
    remove: (view) => void change(view, (d, slot) => {
      const said = settle(d, latest(), view, true);
      note({ ...said, added: said.added.filter((a) => a.view !== view) });
      return slot.chosen ? setWith(d, slot.chosen, null) : null;
    }),
    step: (view, by) => void change(view, (d, slot) => {
      const at = slot.takes.findIndex((i) => i.id === slot.chosen);
      const next = at < 0 ? undefined : slot.takes[at + by];
      if (!next) return null;
      note(settle(d, latest(), view, false));
      return setWith(d, slot.chosen, next.id);
    }),
    keep: (view) => void change(view, (d, slot) => {
      const best = slot.takes.filter((i) => i.parentId === d.selection.hero).at(-1) ?? slot.takes.at(-1);
      if (!best || slot.chosen) return null;
      note(settle(d, latest(), view, false));
      return setWith(d, null, best.id);
    }),
    problem,
    tryAgain: () => void join(),
  };
}
