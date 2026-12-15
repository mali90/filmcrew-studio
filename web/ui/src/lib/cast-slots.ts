// The reference set as slots (ux-spec §3.3): what each place holds, what is on its way to it, and what the
// next order should ask for, worked out from the draft and the extra slots the person added. The screen
// renders this, and what the person changes is worked out from it, so the button, the pictures and the saved
// set are the same story.
//
// The set itself is the draft's. A view that was paid for joins it on the server, when it arrives and once
// (joinArrivals in src/lib/cast-draft.js), so nothing here guesses what should be in it: a take that is not was
// taken out, or overtaken, and goes back only when the person says so.
//
// Two rules carry the money:
//   · a slot is `open` (counted by the one button that fills the set) only while nothing from the chosen look
//     is in it or on its way — and never after a refusal or an outcome nobody knows: asking for those again is
//     a decision of its own, made on that slot;
//   · a view is drawn from the chosen look, so one drawn from an earlier look is `stale`. It stays where it is
//     until the person redraws it.
import type { CastBatch, CastDraft, CastImage, CastViewId, CastViewRequest, ImageShape } from '../../../shared/api-types';
import { DEFAULT_VIEWS, VIEWS, viewTextOfPrompt } from '../../../shared/cast-styles';
import { shapeFor, type CustomImageModel } from '../../../shared/image-models';
import { canCheck, checksOn, failureCopy, isUsableLook, modelNames, plural, refusalCopy, tileCost, tileStateOf, unknownCopy, unsentCopy, type TileState } from './cast-tiles';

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
export function buildSlots(draft: Draft, added: CastViewRequest[] = [], custom?: CustomImageModel | null): Slot[] {
  const { hero, views } = draft.selection;
  return VIEWS.flatMap(({ id: view, label, hint }): Slot[] => {
    const shape = shapeFor(view);
    const extra = !DEFAULT_VIEWS.includes(view);
    if (view === 'front') {
      const face = draft.images.find((i) => i.id === hero) ?? null;
      return [{
        view, label, hint, shape, extra, locked: true, request: null, takes: face ? [face] : [], chosen: face,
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
    const doubt = drawn.filter(isLost).at(-1);
    if (extra && !chosen && !busy && !asked && !doubt) return [];
    // Custom views of other words are other views: they are not takes of this one.
    const about = chosen ?? busy;
    const text = view !== 'custom' ? null : about ? textOf(about) : asked?.text ?? textOf(doubt);
    const all = text ? drawn.filter((i) => (textOf(i) ?? text) === text) : drawn;

    const takes = all.filter(isUsableLook);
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

    const lost = all.filter(isLost).at(-1);
    const missed = last && (lastState === 'refused' || lastState === 'failed' || lastState === 'unknown') ? last : undefined;
    const troubles = [...new Set([lost, missed])].flatMap((image): SlotTrouble[] => {
      if (!image) return [];
      const { model, provider } = modelNames(image.provenance?.model ?? batchOf(image)?.model ?? 'The image model', custom);
      const who = provider ?? 'the provider';
      const { checking, answered } = checksOn(draft, image.id);
      const outcome = stateOf(image) as SlotTrouble['state'];
      const words = outcome === 'refused' ? [refusalCopy(image, model, who)]
        : outcome === 'failed' ? [failureCopy(image, who)]
          : unknownCopy(who, { canCheck: canCheck(image), answered: answered && !checking });
      return [{ image, state: outcome, words, canCheck: canCheck(image), checking }];
    });
    const priced = pending ?? chosen ?? onItsWay ?? (state === 'empty' ? undefined : last);
    return [{
      view, label, shape,
      hint: kept ? `${plural(takes.length, 'take')} kept, not in the set` : state === 'cancelled' && last ? unsentCopy(last, batchOf(last)) : text ?? hint,
      extra, locked: false, request, takes, chosen, state, stale, coming: !!pending,
      open: !!request && !pending && !holds && lastState !== 'refused' && lastState !== 'unknown',
      removable: !!chosen || (!!asked && !busy && !lost),
      troubles,
      cost: priced ? tileCost(priced, batchOf(priced)) : null,
    }];
  });
}

/** The slots the one button fills: empty, failed and stale ones. */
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

/** The set for another look, named by `hero`. A view that was not drawn from it gives way to the newest take that
 *  was, where there is one: nothing has to be bought again. The others stay, to be redrawn from it. (An image is
 *  in the set only once, so the look itself is not also one of its views.) */
export function setForLook({ images, selection }: Pick<CastDraft, 'images' | 'selection'>, hero: string): string[] {
  const views = selection.views.filter((id) => id !== hero);
  views.forEach((id, k) => {
    const image = images.find((i) => i.id === id);
    if (!image || image.parentId === hero) return;
    const isTakeOfIt = (i: CastImage) => i.role === 'view' && i.view === image.view && (i.view !== 'custom' || textOf(i) === textOf(image));
    const take = images.filter((i) => isTakeOfIt(i) && i.parentId === hero && isUsableLook(i)).at(-1);
    if (take && !views.includes(take.id)) views[k] = take.id;
  });
  return views;
}
