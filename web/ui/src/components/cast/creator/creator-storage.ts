// What the creator keeps in this browser: the brief nobody has paid for yet (a draft exists only from
// its first image, ux-spec §2), the last draft, the step each draft was left on, what was decided about
// each of its views, the paid orders nobody has answered for, and how many looks the person asks for at a
// time. A store that is missing or refuses (private mode) means "nothing remembered", and anything read back
// is checked: it may be from another version, or edited.
import type { CastViewRequest } from '../../../../../shared/api-types';
import { EXTRA_VIEWS, STYLE_PRESETS, VIEWS } from '../../../../../shared/cast-styles';
import { CLIENT_TOKEN_RE, DRAFT_ID_RE, LIMITS } from '../../../lib/cast-limits';
import type { Settled, SlotNotes } from '../../../lib/cast-slots';
import type { CreatorStep } from './creator-steps';

const BRIEF_KEY = 'kva-cast-brief';
const LAST_DRAFT_KEY = 'kva-cast-last-draft';
const LOOKS_COUNT_KEY = 'kva-cast-looks-count';
const stepKey = (draftId: string) => `kva-cast-step:${draftId}`;
const candidateKey = (draftId: string) => `kva-cast-candidate:${draftId}`;
const visitKey = (draftId: string) => `kva-cast-visit:${draftId}`;
const slotsKey = (draftId: string) => `kva-cast-slots:${draftId}`;
const unansweredKey = (draftId: string) => `kva-cast-unanswered:${draftId}`;
const profileKey = (draftId: string) => `kva-cast-previous-profile:${draftId}`;

/** What the person has said about the character so far. `model` null = whatever the server defaults to. */
export interface CreatorBrief { name: string; description: string; look: string; style: string | null; model: string | null }

const read = (key: string): string | null => { try { return localStorage.getItem(key); } catch { return null; } };
const write = (key: string, value: string) => { try { localStorage.setItem(key, value); } catch { /* private mode */ } };
const remove = (key: string) => { try { localStorage.removeItem(key); } catch { /* private mode */ } };

export function readBrief(): CreatorBrief {
  let stored: Partial<Record<keyof CreatorBrief, unknown>> | null = null;
  try { stored = JSON.parse(read(BRIEF_KEY) ?? 'null'); } catch { /* damaged: start blank */ }
  const text = (value: unknown) => (typeof value === 'string' ? value : '');
  return {
    name: text(stored?.name),
    description: text(stored?.description),
    look: text(stored?.look),
    style: (STYLE_PRESETS.find((s) => s.id === stored?.style) ?? STYLE_PRESETS.find((s) => s.recommended))?.id ?? null,
    model: text(stored?.model) || null,
  };
}
export const writeBrief = (brief: CreatorBrief) => write(BRIEF_KEY, JSON.stringify(brief));
/** A brief that has become a draft, or that the person is done with: the next readBrief is a blank one. */
export const clearBrief = () => remove(BRIEF_KEY);

export const readStep = (draftId: string): string | null => read(stepKey(draftId));
export const writeStep = (draftId: string, step: CreatorStep) => write(stepKey(draftId), step);

/** The look the person was weighing when they left: not a choice yet, so the draft knows nothing of it. */
export const readCandidate = (draftId: string): string | null => read(candidateKey(draftId));
export const writeCandidate = (draftId: string, imageId: string) => write(candidateKey(draftId), imageId);

/** When this browser last had the draft open (ISO): a batch that ended after that is news. */
export const readVisit = (draftId: string): string | null => read(visitKey(draftId));
export const writeVisit = (draftId: string, at: string) => write(visitKey(draftId), at);

/** The slots the person added to a draft's set, and what they have settled about each view: the draft has no
 *  place for either. Null when nothing is kept (or it cannot be read). */
export function readSlotNotes(draftId: string): SlotNotes | null {
  let stored: { added?: unknown; settled?: unknown } | null = null;
  try { stored = JSON.parse(read(slotsKey(draftId)) ?? 'null'); } catch { /* damaged: nothing remembered */ }
  if (!stored || typeof stored !== 'object') return null;
  const added = (Array.isArray(stored.added) ? stored.added : []).flatMap((a: { view?: unknown; text?: unknown } | null): CastViewRequest[] => {
    const view = EXTRA_VIEWS.find((v) => v === a?.view);
    if (!view || view !== 'custom') return view ? [{ view }] : [];
    const text = typeof a!.text === 'string' ? a!.text.trim() : '';
    return text && text.length <= LIMITS.viewText ? [{ view, text }] : []; // without its words it cannot be ordered
  });
  const settled = Object.fromEntries(VIEWS.flatMap(({ id }) => {
    const s = (stored!.settled as Record<string, Partial<Settled> | null> | undefined)?.[id];
    return s && typeof s.hero === 'string' ? [[id, { hero: s.hero, upTo: typeof s.upTo === 'string' ? s.upTo : null, out: s.out === true }]] : [];
  }));
  return { added, settled };
}
export const writeSlotNotes = (draftId: string, notes: SlotNotes) => write(slotsKey(draftId), JSON.stringify(notes));
/** Hear when another tab writes them. Not every change of them comes with one of the draft. */
export function onSlotNotes(draftId: string, hear: () => void): () => void {
  const listen = (e: StorageEvent) => { if (e.key === slotsKey(draftId)) hear(); };
  window.addEventListener('storage', listen);
  return () => window.removeEventListener('storage', listen);
}

/** Paid orders of a draft that nobody has answered for (orders.ts): clientToken → the quote it was clicked at. */
export type Unanswered = Record<string, string>;
export function readUnanswered(draftId: string): Unanswered {
  let stored: unknown = null;
  try { stored = JSON.parse(read(unansweredKey(draftId)) ?? 'null'); } catch { /* damaged: nothing remembered */ }
  if (!stored || typeof stored !== 'object') return {};
  return Object.fromEntries(Object.entries(stored).filter(([token, quote]) => CLIENT_TOKEN_RE.test(token) && typeof quote === 'string'));
}
export function writeUnanswered(draftId: string, orders: Unanswered) {
  if (Object.keys(orders).length) write(unansweredKey(draftId), JSON.stringify(orders));
  else remove(unansweredKey(draftId));
}

/** The profile text a draft (or a restore) replaced: for this session only — the server keeps its own copy. */
export const readPreviousProfile = (draftId: string): string | null => { try { return sessionStorage.getItem(profileKey(draftId)); } catch { return null; } };
export const writePreviousProfile = (draftId: string, text: string) => { try { sessionStorage.setItem(profileKey(draftId), text); } catch { /* private mode */ } };

/** The last draft worked on — an id a link may be built from, or null. */
export function readLastDraft(): string | null {
  const id = read(LAST_DRAFT_KEY);
  return id && DRAFT_ID_RE.test(id) ? id : null;
}
export const writeLastDraft = (draftId: string) => write(LAST_DRAFT_KEY, draftId);

/** A draft that is gone, or done with, is not one to pick up again. */
export function forgetDraft(draftId: string) {
  for (const key of [stepKey(draftId), candidateKey(draftId), visitKey(draftId), slotsKey(draftId), unansweredKey(draftId)]) remove(key);
  try { sessionStorage.removeItem(profileKey(draftId)); } catch { /* private mode */ }
  if (read(LAST_DRAFT_KEY) === draftId) remove(LAST_DRAFT_KEY);
}

/** Looks per batch, as offered. */
export const LOOKS_COUNTS = [1, 2, 4] as const;
export type LooksCount = typeof LOOKS_COUNTS[number];
export const readLooksCount = (): LooksCount => LOOKS_COUNTS.find((n) => String(n) === read(LOOKS_COUNT_KEY)) ?? 4;
export const writeLooksCount = (count: LooksCount) => write(LOOKS_COUNT_KEY, String(count));
