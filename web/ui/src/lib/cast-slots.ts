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
import { canCheck, checksOn, failureCopy, isPendingBatch, isUsableLook, makerOf, plural, refusalCopy, tileCost, tileStateOf, unknownCopy, unsentCopy, type TileState } from './cast-tiles';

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
  /** An additional picture selected via CLI or API, identified by the image, not the shared view. */
  separate?: string;
  /** An existing reference stays in its original place, whatever the drawing source. */
  existing?: string;
  face?: boolean;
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
  /** Taking it out changes the set, the next bulk order, or the list of extra slots. */
  removable: boolean;
  /** Requests that brought no picture and still matter. */
  troubles: SlotTrouble[];
  cost: string | null;
}

type Draft = Pick<CastDraft, 'images' | 'batches' | 'selection' | 'target'>;

export const referenceName = (file: string) => file.replace(/\.[^.]+$/, '');
export function existingSources({ target, images }: Pick<Draft, 'target' | 'images'>): CastImage[] {
  return target?.existingRefs.flatMap((file) => images.find((i) => i.role === 'existing' && i.provenance?.origin === file) ?? []) ?? [];
}
export const addedCount = (draft: Pick<Draft, 'target' | 'selection'>) =>
  draft.selection.views.length + (draft.selection.hero && !draft.target?.existingRefs.length ? 1 : 0);

function lockedSlots(draft: Draft, sources: CastImage[]): Slot[] {
  return sources.map((image, k) => {
    const view = image.view ?? 'front';
    const existing = image.provenance!.origin!;
    return {
      view, label: `On ${draft.target!.name} · ${referenceName(existing)}`, existing, face: k === 0,
      separate: image.id, hint: '', shape: shapeFor(view), extra: k >= DEFAULT_VIEWS.length,
      locked: true, request: null, takes: [image], current: image, chosen: image, state: 'done',
      stale: false, coming: false, open: false, removable: false, troubles: [], cost: null,
    };
  });
}

const textOf = (image: CastImage | null | undefined): string | null => (image?.prompt ? viewTextOfPrompt(image.prompt) : null);

export const slotId = (slot: Slot) => slot.separate ?? slot.view;

/** Like capViewOrder in cast-draft: reserve a place for each different view on its way,
 * including draws the browser did not initiate. A redraw uses its current place. */
export function placesLeft(draft: Draft): number {
  const { selection: { hero, views }, images, batches } = draft;
  const held = images.filter((i) => views.includes(i.id));
  const pending = new Set(batches.filter(isPendingBatch).flatMap((b) => b.imageIds));
  const coming = images.filter((i) => i.role === 'view' && i.parentId === hero && pending.has(i.id)
    && ['pending', 'submitted', 'abandoned'].includes(i.status));
  let free = MAX_REFS - (draft.target?.existingRefs.length ?? 0) - addedCount(draft);
  for (const image of coming) {
    if (held.some((i) => i.role !== 'existing' && i.view === image.view && (i.view !== 'custom' || textOf(i) === textOf(image)))) continue;
    held.push(image);
    free--;
  }
  return Math.max(0, free);
}

/** Front, the three default views, then extras. Each view has one ordinary slot for making
 * requests and switching takes. A selection made outside this page can also hold separate
 * pictures of the same view, each of which must still be visible and removable. */
export function buildSlots(draft: Draft, added: CastViewRequest[] = []): Slot[] {
  const { hero, views } = draft.selection;
  const batchOf = (image: CastImage): CastBatch | undefined => draft.batches.find((b) => b.id === image.batchId);
  const selected = views.map((id) => draft.images.find((i) => i.id === id));
  // The save sends the hero and then exactly selection.views. Empty places do not count,
  // and a separately selected picture can push a default view beyond Kling’s four.
  const sources = existingSources(draft);
  const beyondFour = (id: string) => views.indexOf(id) + (sources.length || 1) >= DEFAULT_VIEWS.length;
  const slots = VIEWS.flatMap(({ id: view, label, hint }): Slot[] => {
    const shape = shapeFor(view);
    const extra = !DEFAULT_VIEWS.includes(view);
    if (view === 'front') {
      if (sources.length) return lockedSlots(draft, sources);
      const face = draft.images.find((i) => i.id === hero) ?? null;
      return [{
        view, label, hint, shape, extra, locked: true, request: null, takes: face ? [face] : [], current: face, chosen: face,
        state: face ? 'done' : 'empty', stale: false, coming: false, open: false, removable: false, troubles: [], cost: null,
      }];
    }
    const stateOf = (image: CastImage) => tileStateOf(image, batchOf(image));
    const isPending = (image: CastImage) => stateOf(image) === 'queued' || stateOf(image) === 'drawing';
    const isLost = (image: CastImage) => stateOf(image) === 'unknown' && canCheck(image);
    const isFromLook = (image: CastImage) => image.parentId === hero;

    const drawn = draft.images.filter((i) => i.role === 'view' && i.view === view);
    const tagged = sources.some((i) => i.view === view);
    // A saved default is only a valid alternative for a missing view of an existing set.
    const asked = extra || (sources.length > 0 && !tagged) ? added.find((a) => a.view === view) : undefined;
    const chosen = selected.find((i) => i?.role === 'view' && i.view === view
      && (view !== 'custom' || !asked || textOf(i) === asked.text)) ?? null;
    const busy = drawn.filter(isPending).at(-1);
    const lost = drawn.filter(isLost); // of any look, in any words: each was paid for, perhaps, and can still be fetched
    if ((extra || tagged) && !chosen && !busy && !asked && !lost.length) return [];
    // Custom views of other words are other views: they are not takes of this one.
    // A draw from another look may keep this slot visible, but cannot change the words
    // of a new custom request. A draw already under way for this look still takes precedence.
    const about = chosen ?? drawn.filter((i) => isPending(i) && isFromLook(i)).at(-1);
    const text = view !== 'custom' ? null : about ? textOf(about) : asked?.text ?? textOf(busy ?? lost.at(-1));
    const all = view === 'custom' ? drawn.filter((i) => textOf(i) === text) : drawn;

    const takes = all.filter((i) => isUsableLook(i) && (!views.includes(i.id) || i === chosen));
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
    // A previous look can keep an extra slot on screen solely for progress or recovery.
    // Only the set and the person's own additions request extras in the next paid batch.
    const requested = !extra || !!chosen || !!asked;
    const open = requested && !!request && !pending && !holds && !current && !risky.length;
    const priced = pending ?? chosen ?? onItsWay ?? (state === 'empty' ? undefined : last);
    return [{
      view, label, shape,
      hint: kept ? `${plural(takes.length, 'take')} kept, not in the set` : (state === 'cancelled' || state === 'stopped') && last ? unsentCopy(last, batchOf(last)) : text ?? hint,
      extra: chosen ? beyondFour(chosen.id) : extra, locked: false, request, takes, current, chosen, state, stale, coming: !!pending,
      open,
      removable: !!chosen || (!!asked && (open || (!busy && !lost.length))),
      troubles,
      cost: priced ? tileCost(priced, batchOf(priced)) : null,
    }];
  });
  for (const image of selected) {
    if (!image || slots.some((s) => s.chosen === image)) continue;
    const { id } = image;
    const view = image.view ?? 'front';
    const label = VIEWS.find((v) => v.id === image.view)?.label ?? 'reference';
    const at = image.view ? slots.map((s) => s.view).lastIndexOf(image.view) : -1;
    slots.splice(at < 0 ? slots.length : at + 1, 0, {
      view, label: `Additional ${label}`, hint: view === 'custom' ? textOf(image) ?? '' : '', shape: shapeFor(view),
      separate: id, extra: beyondFour(id),
      locked: false, request: null, takes: [image], current: image, chosen: image, state: 'done',
      stale: !!image.parentId && image.parentId !== hero, coming: false, open: false, removable: true, troubles: [],
      cost: tileCost(image, batchOf(image)),
    });
  }
  if (sources.length) {
    // A failed attempt or an older take keeps a tile visible. Neither makes
    // that view an explicit request after its local addition was removed.
    const suggested = slots.filter((s) => !s.locked && !s.extra && !s.chosen && !s.coming
      && !added.some((a) => a.view === s.view));
    const requested = slots.filter((s) => s.open && !s.chosen && !suggested.includes(s)).length;
    const capacity = Math.max(0, placesLeft(draft) - requested);
    let free = capacity;
    for (const [index, slot] of suggested.entries()) {
      if (!slot.open) continue;
      // A skipped suggestion (e.g. Check again) can make room for a fresh
      // view, but must never pull an omitted retry into the paid batch.
      const fresh = slot.state === 'empty' && !slot.takes.length && !slot.troubles.length;
      if (index < capacity || (fresh && free > 0)) { free--; continue; }
      if (slot.takes.length || slot.troubles.length || slot.state === 'queued' || slot.state === 'drawing') slot.open = false;
      else slots.splice(slots.indexOf(slot), 1);
    }
  }
  // A full set can still redraw selected views. If not every new view fits, let the person
  // choose which to order individually rather than silently choosing a paid subset.
  if (slots.filter((s) => s.open && !s.chosen).length > placesLeft(draft)) {
    for (const slot of slots) if (!slot.chosen) slot.open = false;
  }
  return slots;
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
  if (slot.existing) return slot.label + ', locked reference. View larger';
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
  const next = draft.selection.views.filter((id) => id !== now);
  const at = was ? next.indexOf(was) : -1;
  next.splice(at < 0 ? next.length : at, at < 0 ? 0 : 1, ...(now ? [now] : []));
  return next.sort((a, b) => rank(a) - rank(b));
}

/** The set for another look, named by `hero`: what was drawn from it comes back with it, so that nothing has to be
 *  bought again. A view that was not drawn from it gives way to the newest take that was, where there is one; the
 *  others stay, to be redrawn from it. And each view every character starts with that the set has nothing for is
 *  filled like that, while there is room: views that come while another look is chosen join nothing. An extra view
 *  stays out, and is back for nothing once it is added again. (An image is in the set only once, so the look itself
 *  is not also one of its views — and it is the front.) */
export function setForLook({ images, selection, target }: Pick<Draft, 'images' | 'selection' | 'target'>, hero: string): string[] {
  const sources = existingSources({ images, target });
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
    const take = sources.some((i) => i.view === view) || set.some((id) => imageOf(id)?.view === view) ? undefined : newest(view);
    return take && (sources.length || 1) + set.length < MAX_REFS ? setWith({ images, selection: { ...selection, views: set } }, null, take.id) : set;
  }, views);
}
