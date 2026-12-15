// The reference set as slots (ux-spec §3.3): what each place holds, what is on its way to it, and what the
// next order should ask for, worked out from the draft and the few things only this browser knows. The screen
// renders this and the page saves by it, so the button, the pictures and the saved set are the same story.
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
import { MAX_REFS } from './cast-limits';
import { canCheck, checksOn, failureCopy, isUsableLook, modelNames, refusalCopy, tileCost, tileStateOf, unknownCopy, unsentCopy, type TileState } from './cast-tiles';

// ── What only this browser knows ──────────────────────────────────────────────────────────────

/** The last word the person has had on which take of a view is in the set. Takes that come later are news. */
export interface Settled {
  /** The chosen look at the time: for another one, the question is open again. */
  hero: string;
  /** The newest take that had come to an end by then; null when there was none. */
  upTo: string | null;
  /** They took the view out of the set. */
  out: boolean;
}

export interface SlotNotes {
  /** The slots the person added to the default four. */
  added: CastViewRequest[];
  settled: Partial<Record<CastViewId, Settled>>;
}
export const NO_NOTES: SlotNotes = { added: [], settled: {} };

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
  /** What the view shows, in a few words (for a custom one, the person's own) — or why it was never drawn. */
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
  /** The take that is in the set. */
  chosen: string | null;
  /** The picture on the tile: the chosen take, or one that waits beside the set. */
  shown: CastImage | null;
  state: 'empty' | TileState;
  /** What it shows was drawn from an earlier look. */
  stale: boolean;
  /** A view from the chosen look is queued or being drawn. */
  coming: boolean;
  /** Asked for by the button that fills the set. */
  open: boolean;
  /** Requests that brought no picture and still matter. */
  troubles: SlotTrouble[];
  cost: string | null;
}

type Draft = Pick<CastDraft, 'images' | 'batches' | 'selection'>;

const textOf = (image: CastImage | null | undefined): string | null => (image?.prompt ? viewTextOfPrompt(image.prompt) : null);
const placeOf = (draft: Pick<CastDraft, 'images'>, id: string | null) => draft.images.findIndex((i) => i.id === id);
/** Was it asked for after that one? (Everything came after nothing.) */
const isAfter = (draft: Pick<CastDraft, 'images'>, id: string, other: string | null) => placeOf(draft, id) > placeOf(draft, other);

/** Front, the three default views, then the extra ones the set holds, the person added, or an order is still
 *  owed for — in send order, each view once, so there are never more than MAX_REFS. */
export function buildSlots(draft: Draft, notes: SlotNotes = NO_NOTES, custom?: CustomImageModel | null): Slot[] {
  const { hero, views } = draft.selection;
  return VIEWS.flatMap(({ id: view, label, hint }): Slot[] => {
    const shape = shapeFor(view);
    const extra = !DEFAULT_VIEWS.includes(view);
    if (view === 'front') {
      const face = draft.images.find((i) => i.id === hero) ?? null;
      return [{
        view, label, hint, shape, extra, locked: true, request: null, takes: face ? [face] : [], chosen: hero, shown: face,
        state: face ? 'done' : 'empty', stale: false, coming: false, open: false, troubles: [], cost: null,
      }];
    }
    const batchOf = (image: CastImage): CastBatch | undefined => draft.batches.find((b) => b.id === image.batchId);
    const stateOf = (image: CastImage) => tileStateOf(image, batchOf(image));
    const isPending = (image: CastImage) => stateOf(image) === 'queued' || stateOf(image) === 'drawing';
    const isFromLook = (image: CastImage) => image.parentId === hero;

    const drawn = draft.images.filter((i) => i.role === 'view' && i.view === view);
    const chosen = drawn.find((i) => views.includes(i.id)) ?? null;
    const added = notes.added.find((a) => a.view === view);
    // Custom views of other words are other views: they are not takes of this one.
    const text = view === 'custom' ? textOf(chosen) ?? added?.text ?? textOf(drawn.at(-1)) : null;
    const all = text ? drawn.filter((i) => (textOf(i) ?? text) === text) : drawn;
    // What was there when the person took the view out no longer counts; what they ordered since does.
    const settled = notes.settled[view];
    const live = settled?.out && !chosen ? all.filter((i) => isAfter(draft, i.id, settled.upTo)) : all;
    if (extra && !chosen && !added && !live.length) return [];

    const arrived = live.filter(isUsableLook);
    const fromLook = live.filter(isFromLook);
    const shown = chosen ?? arrived.filter(isFromLook).at(-1) ?? arrived.at(-1) ?? null;
    const pending = fromLook.filter(isPending).at(-1);
    const onItsWay = pending ?? live.filter(isPending).at(-1);
    const last = fromLook.at(-1);
    const lastState = last && stateOf(last);
    const stale = !!(shown ?? onItsWay) && !isFromLook((shown ?? onItsWay)!);
    const holds = !!shown && !stale;
    const state = pending ? stateOf(pending)
      : holds ? 'done'
        : lastState && lastState !== 'done' ? lastState
          : onItsWay ? stateOf(onItsWay)
            : shown ? 'done' : 'empty';
    const request: CastViewRequest | null = view !== 'custom' ? { view } : text ? { view, text } : null;

    const lost = all.filter((i) => stateOf(i) === 'unknown' && canCheck(i)).at(-1);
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
    const priced = pending ?? shown ?? onItsWay ?? last;
    return [{
      view, label, shape,
      hint: state === 'cancelled' && last ? unsentCopy(last, batchOf(last)) : text ?? hint,
      extra, locked: false, request, takes: all.filter(isUsableLook), chosen: chosen?.id ?? null,
      shown, state, stale, coming: !!pending,
      open: !!request && !pending && !holds && lastState !== 'refused' && lastState !== 'unknown',
      troubles,
      cost: priced ? tileCost(priced, batchOf(priced)) : null,
    }];
  });
}

/** The slots the one button fills: empty, failed and stale ones. */
export const openForBatch = (slots: Slot[]): Slot[] => slots.filter((s) => s.open);

/** "take 2 of 2"; null while the slot shows no take. */
export function takeWord({ locked, takes, shown }: Slot): string | null {
  const at = takes.findIndex((i) => i.id === shown?.id);
  return locked || at < 0 ? null : `take ${at + 1} of ${takes.length}`;
}

/** The whole of a slot, for someone who cannot see it: "Three-quarter view, done, take 2 of 2". */
export function slotLabel(slot: Slot): string {
  return [
    `${slot.label} view`, slot.state === 'unknown' ? 'outcome unknown' : slot.state, takeWord(slot),
    slot.stale && 'from an earlier look', !!slot.shown && !slot.chosen && 'not in the set',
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

/**
 * The set once the finished views have joined it, or null when none is waiting to. Only the page puts a view
 * there — the server never does — and only what is in the set is saved, so one left out is a paid image lost.
 * The newest view drawn from the chosen look takes its slot; what the person has settled stays as it is.
 */
export function joinedSet(draft: Draft, notes: SlotNotes): string[] | null {
  const { hero } = draft.selection;
  let views = draft.selection.views;
  for (const slot of hero ? buildSlots(draft, notes) : []) {
    const settled = notes.settled[slot.view];
    const since = settled && (settled.out || settled.hero === hero) ? settled.upTo : null;
    const take = slot.locked ? undefined : slot.takes.filter((i) => i.parentId === hero && isAfter(draft, i.id, since)).at(-1);
    if (!take || take.id === slot.chosen) continue;
    const next = setWith({ images: draft.images, selection: { ...draft.selection, views } }, slot.chosen, take.id);
    if (next.length < MAX_REFS) views = next; // the face is one of them
  }
  return views === draft.selection.views ? null : views;
}

/** The person has decided about a view as it stands now. */
export function settle(draft: Draft, notes: SlotNotes, view: CastViewId, out: boolean): SlotNotes {
  const ended = draft.images.filter((i) => {
    const state = tileStateOf(i, draft.batches.find((b) => b.id === i.batchId));
    return i.role === 'view' && i.view === view && state !== 'queued' && state !== 'drawing';
  });
  return { ...notes, settled: { ...notes.settled, [view]: { hero: draft.selection.hero ?? '', upTo: ended.at(-1)?.id ?? null, out } } };
}
