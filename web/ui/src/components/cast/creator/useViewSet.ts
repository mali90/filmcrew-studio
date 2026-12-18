// What the person does about the set of views a save will copy (ux-spec §3.3): another take, one out, one back
// in. The set is the draft's, and a view they paid for joins it on the server when it arrives, so nothing is
// written here but what they ask for — each time one free PUT, worked out from the draft when its turn comes
// (useSelectionWriter). What they ask for is about the take they saw: when another one has come in its place by the
// time of the write, nothing is done to that one unseen.
//
// One thing is this browser's own: the extra slots they have added, until a view fills them. The draft has no
// place for a wish.
import { useEffect, useRef, useState } from 'react';
import type { CastDraft, CastViewId, CastViewRequest } from '../../../../../shared/api-types';
import { buildSlots, setWith, type Slot } from '../../../lib/cast-slots';
import { useToast } from '../../ui/Toast';
import { wordsOf } from './common';
import { readAddedSlots, watchAddedSlots, writeAddedSlots } from './creator-storage';
import type { WriteSelection } from './useSelectionWriter';

export interface ViewSet {
  /** The extra slots that were added and have not been filled. */
  added: CastViewRequest[];
  /** One more slot — or, when the chosen look has a take of that view already, that take in the set. */
  add: (view: CastViewId, text?: string) => void;
  /** Out of the set. Its images stay in the draft. */
  remove: (view: CastViewId) => void;
  /** A separate reference sharing a view with another slot. */
  removeImage: (imageId: string) => void;
  /** To the take before (-1) or after (+1) the chosen one. */
  step: (view: CastViewId, by: -1 | 1) => void;
  /** A take that waits beside the set goes into it. */
  keep: (view: CastViewId) => void;
}

const slotOf = (draft: CastDraft, view: CastViewId, added: CastViewRequest[]) => buildSlots(draft, added).find((s) => !s.separate && s.view === view);

const includes = (list: CastViewRequest[], item: CastViewRequest) =>
  list.some((s) => s.view === item.view && s.text === item.text);

export function useViewSet(draft: CastDraft, write: WriteSelection): ViewSet {
  const { id } = draft;
  const { toast } = useToast();
  const [added, setAdded] = useState(() => readAddedSlots(id) ?? []);
  const steps = useRef(new Map<CastViewId, { from: Set<string>; to: string; alerts: Set<string> }>());
  const localOnly = useRef(false);
  const latest = () => localOnly.current ? added : readAddedSlots(id) ?? [];
  const note = (all: CastViewRequest[], mine = added) => {
    localOnly.current = !writeAddedSlots(id, all);
    setAdded(mine.filter((a) => includes(all, a)));
  };

  // Keep a removal from another tab, never an extra purchase or new wording. Once selected,
  // a view belongs to the draft and no longer needs the browser's note.
  useEffect(() => {
    const sync = () => {
      const all = latest();
      const waiting = all.filter((a) => !includes(added, a) || !slotOf(draft, a.view, all)?.chosen);
      if (waiting.length < all.length) note(waiting);
      else if (added.some((a) => !includes(waiting, a))) setAdded(added.filter((a) => includes(waiting, a)));
    };
    sync();
    return watchAddedSlots(id, sync);
  }, [draft, added]);

  // Bind both ends of the change to what was on screen at the click. Even the FIRST call to this
  // writer can be after another PUT has brought a redraw into the set.
  const change = async (view: CastViewId, was: string | null, now: string | null, alerts?: Set<string>) => {
    try {
      await write((d) => {
        const held = slotOf(d, view, added)?.chosen?.id ?? null;
        if (held === now) return null; // somebody has done it already
        if (held !== was || (now && d.selection.views.includes(now))) throw new Error('that view changed meanwhile. What it holds now is on screen.');
        return { views: setWith(d, was, now) };
      });
    } catch (e) {
      // One new take can invalidate several queued presses. Say so once per sequence.
      const text = `Couldn't change the set — ${wordsOf(e)}`;
      if (!alerts?.has(text)) toast({ kind: 'error', text });
      alerts?.add(text);
    }
  };
  const putIn = (slot: Slot | undefined) => {
    if (!slot || slot.chosen) return;
    const take = slot.current ?? slot.takes.at(-1);
    if (take) void change(slot.view, null, take.id);
  };

  return {
    added,
    add: (view, text) => {
      const asked = text ? { view, text } : { view };
      // Drawn from this look before, and taken out: it goes back in, and is not offered for money again.
      const slot = slotOf(draft, view, [asked]);
      if (slot?.current) putIn(slot);
      else note([...latest().filter((a) => a.view !== view), asked], [...added, asked]);
    },
    remove: (view) => {
      const take = slotOf(draft, view, added)?.chosen;
      note(latest().filter((a) => a.view !== view || !includes(added, a)));
      if (take) void change(view, take.id, null);
    },
    removeImage: (imageId) => {
      void write((d) => d.selection.views.includes(imageId) ? { views: d.selection.views.filter((id) => id !== imageId) } : null)
        .catch((e) => toast({ kind: 'error', text: `Couldn't change the set — ${wordsOf(e)}` }));
    },
    step: (view, by) => {
      const slot = slotOf(draft, view, added);
      if (!slot?.chosen) return;
      // Presses can outrun the PUTs. A render anywhere along our queued path still
      // continues from its last destination. An unrelated take starts a new path.
      const seen = slot.chosen.id;
      const pending = steps.current.get(view);
      const path = pending?.from.has(seen) ? pending : undefined;
      const was = path?.to ?? seen;
      const at = slot.takes.findIndex((i) => i.id === was);
      const to = at < 0 ? undefined : slot.takes[at + by]?.id;
      if (!to) return;
      const move = { from: path?.from ?? new Set<string>(), to, alerts: path?.alerts ?? new Set<string>() };
      move.from.add(was);
      steps.current.set(view, move);
      void change(view, was, to, move.alerts).finally(() => {
        if (steps.current.get(view) === move) steps.current.delete(view);
      });
    },
    keep: (view) => putIn(slotOf(draft, view, added)),
  };
}
