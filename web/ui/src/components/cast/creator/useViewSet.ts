// What the person does about the set of views a save will copy (ux-spec §3.3): another take, one out, one back
// in. The set is the draft's, and a view they paid for joins it on the server when it arrives, so nothing is
// written here but what they ask for — each time one free PUT, worked out from the draft when its turn comes
// (useSelectionWriter). What they ask for is about the take they saw: when another one has come in its place by the
// time of the write, nothing is done to that one unseen.
//
// One thing is this browser's own: the extra slots they have added, until a view fills them. The draft has no
// place for a wish.
import { useEffect, useState } from 'react';
import type { CastDraft, CastViewId, CastViewRequest } from '../../../../../shared/api-types';
import { buildSlots, setWith, type Slot } from '../../../lib/cast-slots';
import { useToast } from '../../ui/Toast';
import { wordsOf } from './common';
import { readAddedSlots, writeAddedSlots } from './creator-storage';
import type { WriteSelection } from './useSelectionWriter';

export interface ViewSet {
  /** The extra slots that were added and have not been filled. */
  added: CastViewRequest[];
  /** One more slot — or, when the chosen look has a take of that view already, that take in the set. */
  add: (view: CastViewId, text?: string) => void;
  /** Out of the set. Its images stay in the draft. */
  remove: (view: CastViewId) => void;
  /** To the take before (-1) or after (+1) the chosen one. */
  step: (view: CastViewId, by: -1 | 1) => void;
  /** A take that waits beside the set goes into it. */
  keep: (view: CastViewId) => void;
}

const slotOf = (draft: CastDraft, view: CastViewId, added: CastViewRequest[]) => buildSlots(draft, added).find((s) => s.view === view);

export function useViewSet(draft: CastDraft, write: WriteSelection): ViewSet {
  const { id } = draft;
  const { toast } = useToast();
  const [added, setAdded] = useState(() => readAddedSlots(id) ?? []);
  const latest = () => readAddedSlots(id) ?? added; // another tab may have added some; a browser that keeps nothing has these
  const note = (next: CastViewRequest[]) => { writeAddedSlots(id, next); setAdded(next); };

  // Once a view of it is in the set, that is why it has a slot: taken out again, in whatever browser, it is out.
  useEffect(() => {
    const all = latest();
    const waiting = all.filter((a) => !slotOf(draft, a.view, all)?.chosen);
    if (waiting.length < all.length) note(waiting);
  }, [draft]);

  /** `wish` is the take the slot is to hold instead of the one it has (null: none); undefined leaves it. */
  const change = async (view: CastViewId, wish: (slot: Slot) => string | null | undefined, among = latest()) => {
    let asked: { was: string | null; now: string | null } | undefined;
    try {
      await write((d) => {
        const slot = slotOf(d, view, among);
        const held = slot?.chosen?.id ?? null;
        const now = slot && wish(slot);
        if (now !== undefined) asked ??= { was: held, now }; // as it was seen: the draft may be another one when this runs again
        if (!asked || held === asked.now) return null; // nothing to do, or somebody has done it
        if (held !== asked.was) throw new Error('that view changed meanwhile. What it holds now is on screen.');
        return { views: setWith(d, asked.was, asked.now) };
      });
    } catch (e) {
      toast({ kind: 'error', text: `Couldn't change the set — ${wordsOf(e)}` });
    }
  };
  const putIn = ({ chosen, current, takes }: Slot) => (chosen ? undefined : (current ?? takes.at(-1))?.id);

  return {
    added,
    add: (view, text) => {
      const asked = text ? { view, text } : { view };
      // Drawn from this look before, and taken out: it goes back in, and is not offered for money again.
      if (slotOf(draft, view, [asked])?.current) void change(view, putIn, [asked]);
      else note([...latest().filter((a) => a.view !== view), asked]);
    },
    remove: (view) => {
      note(latest().filter((a) => a.view !== view));
      void change(view, ({ chosen }) => (chosen ? null : undefined));
    },
    step: (view, by) => void change(view, ({ takes, chosen }) => {
      const at = takes.findIndex((i) => i.id === chosen?.id);
      return at < 0 ? undefined : takes[at + by]?.id;
    }),
    keep: (view) => void change(view, putIn),
  };
}
