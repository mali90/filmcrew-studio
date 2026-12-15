// The reference set as slots (ux-spec §3.3): what each place holds, what is on its way to it, and what the
// next order should ask for, worked out from the draft and the extra slots the person added. The screen
// renders this, and what the person changes is worked out from it, so the button, the pictures and the saved
// set are the same story.
//
// The set itself is the draft's. A view that was paid for joins it on the server, when it arrives and once
// (joinArrivals in src/lib/cast-draft.js), so nothing here guesses what should be in it: a take that is not was
// taken out, overtaken, or came while another look was chosen. It goes back when the person says so, or goes
// back to its look (setForLook).
//
// Two rules carry the money:
//   · a slot is `open` (counted by the one button that fills the set) only while the draft has no picture of that
//     view from the chosen look — in the set, kept beside it or on its way: what is there is not for sale again.
//     And never once an attempt at it was refused or has an outcome nobody knows, whatever was tried after that.
//     Another take, and another try at those, is a decision of its own, made on that slot;
//   · a view is drawn from the chosen look, so one drawn from an earlier look is `stale`. It stays where it is
//     until the person redraws it, or puts one of the chosen look in its place.
import type { CastBatch, CastDraft, CastImage, CastViewId, CastViewRequest, ImageShape } from '../../../shared/api-types';
import { DEFAULT_VIEWS, VIEWS, viewTextOfPrompt } from '../../../shared/cast-styles';
import { shapeFor } from '../../../shared/image-models';
import { MAX_REFS } from './cast-limits';
import { canCheck, checksOn, failureCopy, isUsableLook, makerOf, plural, refusalCopy, tileCost, tileStateOf, unknownCopy, unsentCopy, type TileState } from './cast-tiles';

// ── The slots ─────────────────────────────────────────────────────────────────────────────────

export interface SlotTrouble {
  image: CastImage;
  state: 'refused' | 'failed' | 'unknown';
  words: string[];
  canCheck: boolean;
  checking: boolean;
}

export interface Slot {
  view: CastViewId;
  label: string;
  /** What the view shows, in a few words (for a custom one, the person's own) — or why it was never drawn, or that
   *  there is something to put here. */
  hint: string;
  shape: ImageShape;
  /** The chosen look: the face. It is changed on the Look step and nowhere else. */
  locked: boolean;
  /** Beyond the four every video model can use. */
  extra: boolean;
  /** What an order for this view asks for; null for the face, and for a custom view whose words are lost. */
  request: CastViewRequest | null;
  /** Its takes that can be looked at and chosen, oldest first. */
  takes: CastImage[];
  /** The newest of them that was drawn from the chosen look. With one there, nothing has to be bought here. */
  current: CastImage | null;
  /** The take that is in the set: the picture on the tile. */
  chosen: CastImage | null;
  state: 'empty' | TileState;
  /** What it shows was drawn from an earlier look. */
  stale: boolean;
  /** A view from the chosen look is queued or being drawn. */
  coming: boolean;
  /** Asked for by the button that fills the set. */
  open: boolean;
  /** Taking it out changes something: it is in the set, or here for no other reason than that it was added. */
  removable: boolean;
  /** Requests that brought no picture and still matter. */
  troubles: SlotTrouble[];
  cost: string | null;
}

type Draft = Pick<CastDraft, 'images' | 'batches' | 'selection'>;

const textOf = (image: CastImage | null | undefined): string | null => (image?.prompt ? viewTextOfPrompt(image.prompt) : null);

/** Front, the three default views, then the extra ones — in send order, each view once, so there are never more
 *  than MAX_REFS. An extra view has its slot while it is in the set, while something of it is on its way or can
 *  still be fetched, and while the person has only `added` it: a picture of one that was taken out is no reason. */
export function buildSlots(draft: Draft, added: CastViewRequest[] = []): Slot[] {
  const { hero, views } = draft.selection;
  return VIEWS.flatMap(({ id: view, label, hint }): Slot[] => {
    const shape = shapeFor(view);
    const extra = !DEFAULT_VIEWS.includes(view);
    if (view === 'front') {
      const face = draft.images.find((i) => i.id === hero) ?? null;
      return [{
        view, label, hint, shape, extra, locked: true, request: null, takes: face ? [face] : [], current: face, chosen: face,
        state: face ? 'done' : 'empty', stale: false, coming: false, open: false, removable: false, troubles: [], cost: null,
      }];
    }
    const batchOf = (image: CastImage): CastBatch | undefined => draft.batches.find((b) => b.id === image.batchId);
    const stateOf = (image: CastImage) => tileStateOf(image, batchOf(image));
    const isPending = (image: CastImage) => stateOf(image) === 'queued' || stateOf(image) === 'drawing';
    const isLost = (image: CastImage) => stateOf(image) === 'unknown' && canCheck(image);
    const isFromLook = (image: CastImage) => image.parentId === hero;

    const drawn = draft.images.filter((i) => i.role === 'view' && i.view === view);
    const chosen = drawn.find((i) => views.includes(i.id)) ?? null;
    const busy = drawn.filter(isPending).at(-1);
    const asked = added.find((a) => a.view === view);
    const lost = drawn.filter(isLost); // of any look, in any words: each was paid for, perhaps, and can still be fetched
    if (extra && !chosen && !busy && !asked && !lost.length) return [];
    // Custom views of other words are other views: they are not takes of this one.
    const about = chosen ?? busy;
    const text = view !== 'custom' ? null : about ? textOf(about) : asked?.text ?? textOf(lost.at(-1));
    const all = text ? drawn.filter((i) => (textOf(i) ?? text) === text) : drawn;

    const takes = all.filter(isUsableLook);
    const current = takes.filter(isFromLook).at(-1) ?? null;
    const fromLook = all.filter(isFromLook);
    const pending = fromLook.filter(isPending).at(-1);
    const onItsWay = pending ?? all.filter(isPending).at(-1);
    const last = fromLook.at(-1);
    const lastState = last && stateOf(last);
    const stale = !!(chosen ?? onItsWay) && !isFromLook((chosen ?? onItsWay)!);
    const holds = !!chosen && !stale;
    const kept = !chosen && !onItsWay && takes.length > 0; // nothing of it is in the set, but there is something to put there
    const state = pending ? stateOf(pending)
      : holds ? 'done'
        : kept ? 'empty'
          : lastState && lastState !== 'done' ? lastState
            : onItsWay ? stateOf(onItsWay)
              : chosen ? 'done' : 'empty';
    const request: CastViewRequest | null = view !== 'custom' ? { view } : text ? { view, text } : null;

    const risky = fromLook.filter((i) => stateOf(i) === 'refused' || stateOf(i) === 'unknown'); // made or billed, perhaps
    const missed = last && (lastState === 'refused' || lastState === 'failed' || lastState === 'unknown') ? last : undefined;
    // One of each batch that can be asked about (a check asks for all of it), why the button that fills the set
    // leaves this slot out, and how the last attempt ended.
    const told = [...new Map(lost.map((i) => [i.batchId, i])).values(), current ? undefined : risky.at(-1), missed];
    const troubles = [...new Set(told)].flatMap((image): SlotTrouble[] => {
      if (!image) return [];
      const { model, provider } = makerOf(image, batchOf(image));
      const who = provider ?? 'the provider';
      const { checking, answered } = checksOn(draft, image.id);
      const outcome = stateOf(image) as SlotTrouble['state'];
      const words = outcome === 'refused' ? [refusalCopy(image, model, who)]
        : outcome === 'failed' ? [failureCopy(image, who)]
          : unknownCopy(who, { canCheck: canCheck(image), answered: answered && !checking });
      const other = view === 'custom' && textOf(image) !== text ? textOf(image) : null;
      return [{ image, state: outcome, words: other ? [`“${other}”`, ...words] : words, canCheck: canCheck(image), checking }];
    });
    const priced = pending ?? chosen ?? onItsWay ?? (state === 'empty' ? undefined : last);
    return [{
      view, label, shape,
      hint: kept ? `${plural(takes.length, 'take')} kept, not in the set` : state === 'cancelled' && last ? unsentCopy(last, batchOf(last)) : text ?? hint,
      extra, locked: false, request, takes, current, chosen, state, stale, coming: !!pending,
      open: !!request && !pending && !holds && !current && !risky.length,
      removable: !!chosen || (!!asked && !busy && !lost.length),
      troubles,
      cost: priced ? tileCost(priced, batchOf(priced)) : null,
    }];
  });
}

/** The slots the one button fills: empty, failed and stale ones the chosen look has no picture for. */
export const openForBatch = (slots: Slot[]): Slot[] => slots.filter((s) => s.open);

/** "take 2 of 2"; null while none of them is in the set. */
export function takeWord({ locked, takes, chosen }: Slot): string | null {
  const at = takes.findIndex((i) => i.id === chosen?.id);
  return locked || at < 0 ? null : `take ${at + 1} of ${takes.length}`;
}

/** The whole of a slot, for someone who cannot see it: "Three-quarter view, done, take 2 of 2". */
export function slotLabel(slot: Slot): string {
  return [
    `${slot.label} view`, slot.state === 'unknown' ? 'outcome unknown' : slot.state, takeWord(slot),
    slot.stale && 'from an earlier look', slot.state === 'empty' && slot.takes.length > 0 && slot.hint,
  ].filter(Boolean).join(', ');
}

// ── The set ───────────────────────────────────────────────────────────────────────────────────

/** The set with one take in the place of another (or added, or taken out), in send order. What the set holds
 *  beside the slots is kept: nothing leaves it but what the person took out. */
export function setWith(draft: Pick<CastDraft, 'images' | 'selection'>, was: string | null, now: string | null): string[] {
  const rank = (id: string) => {
    const at = VIEWS.findIndex((v) => v.id === draft.images.find((i) => i.id === id)?.view);
    return at < 0 ? VIEWS.length : at;
  };
  const kept = draft.selection.views.filter((id) => id !== was && id !== now);
  return [...kept, ...(now ? [now] : [])].sort((a, b) => rank(a) - rank(b));
}

/** The set for another look, named by `hero`: what was drawn from it comes back with it, so that nothing has to be
 *  bought again. A view that was not drawn from it gives way to the newest take that was, where there is one; the
 *  others stay, to be redrawn from it. And each view every character starts with that the set has nothing for is
 *  filled like that, while there is room: views that come while another look is chosen join nothing. An extra view
 *  stays out, and is back for nothing once it is added again. (An image is in the set only once, so the look itself
 *  is not also one of its views — and it is the front.) */
export function setForLook({ images, selection }: Pick<CastDraft, 'images' | 'selection'>, hero: string): string[] {
  const imageOf = (id: string) => images.find((i) => i.id === id);
  const newest = (view: CastImage['view'], text: string | null = null) => images.filter((i) => (
    i.role === 'view' && i.view === view && i.parentId === hero && isUsableLook(i) && (view !== 'custom' || textOf(i) === text))).at(-1);

  const views = selection.views.filter((id) => id !== hero);
  views.forEach((id, k) => {
    const image = imageOf(id);
    const take = image && image.parentId !== hero ? newest(image.view, textOf(image)) : undefined;
    if (take && !views.includes(take.id)) views[k] = take.id;
  });
  return DEFAULT_VIEWS.filter((view) => view !== 'front').reduce((set, view) => {
    const take = set.some((id) => imageOf(id)?.view === view) ? undefined : newest(view);
    return take && 1 + set.length < MAX_REFS ? setWith({ images, selection: { ...selection, views: set } }, null, take.id) : set;
  }, views);
}
