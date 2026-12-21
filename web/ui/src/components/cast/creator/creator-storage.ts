// What the creator keeps in this browser: the brief nobody has paid for yet (a draft exists only from
// its first image, ux-spec §2), the last draft, the step each draft was left on, the slots added to its set
// that nothing has filled yet, the paid orders nobody has answered for, and how many looks the person asks for
// at a time. A store that is missing or refuses (private mode) means "nothing remembered", and anything read
// back is checked: it may be from another version, or edited.
import type { CastViewRequest } from '../../../../../shared/api-types';
import { STYLE_PRESETS, VIEWS } from '../../../../../shared/cast-styles';
import { CLIENT_TOKEN_RE, DRAFT_ID_RE, LIMITS } from '../../../lib/cast-limits';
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
/** On return from creating a draft, clear only the words that were sent. Another tab can have started
 *  a new character while the request was out. An explicit Start over needs no comparison. */
export function clearBrief(sent?: CreatorBrief) {
  if (sent) {
    const kept = readBrief();
    if ((Object.keys(kept) as (keyof CreatorBrief)[]).some((field) => kept[field] !== sent[field])) return;
  }
  remove(BRIEF_KEY);
}

export const readStep = (draftId: string): string | null => read(stepKey(draftId));
export const writeStep = (draftId: string, step: CreatorStep) => write(stepKey(draftId), step);

/** The look the person was weighing when they left: not a choice yet, so the draft knows nothing of it. */
export const readCandidate = (draftId: string): string | null => read(candidateKey(draftId));
export const writeCandidate = (draftId: string, imageId: string) => write(candidateKey(draftId), imageId);

/** When this browser last had the draft open (ISO): a batch that ended after that is news. */
export const readVisit = (draftId: string): string | null => read(visitKey(draftId));
export const writeVisit = (draftId: string, at: string) => write(visitKey(draftId), at);

/** Unfilled additions include defaults chosen instead of an automatic suggestion.
 *  The front is always the chosen look and can never be added as a new slot. */
export function readAddedSlots(draftId: string): CastViewRequest[] | null {
  let stored: unknown = null;
  try { stored = JSON.parse(read(slotsKey(draftId)) ?? 'null'); } catch { /* damaged: nothing remembered */ }
  if (!Array.isArray(stored)) return null;
  return stored.flatMap((a: { view?: unknown; text?: unknown } | null): CastViewRequest[] => {
    const view = VIEWS.find((v) => v.id !== 'front' && v.id === a?.view)?.id;
    if (!view || view !== 'custom') return view ? [{ view }] : [];
    const text = typeof a!.text === 'string' ? a!.text.trim() : '';
    return text && text.length <= LIMITS.viewText ? [{ view, text }] : []; // without its words it cannot be ordered
  });
}
export function writeAddedSlots(draftId: string, added: CastViewRequest[]): boolean {
  try { localStorage.setItem(slotsKey(draftId), JSON.stringify(added)); return true; } catch { return false; }
}

export function watchAddedSlots(draftId: string, refresh: () => void) {
  const onChange = (event: StorageEvent) => { if (event.key === null || event.key === slotsKey(draftId)) refresh(); };
  window.addEventListener('storage', onChange);
  return () => window.removeEventListener('storage', onChange);
}

/** The quote fingerprints the request, except for the exact revision the person confirmed.
 *  Remember both across reloads. Older pages kept only a quote string. */
export type Unanswered = Record<string, string | { quote: string; expectUpdatedAt: string }>;
export function readUnanswered(draftId: string): Unanswered {
  let stored: unknown = null;
  try { stored = JSON.parse(read(unansweredKey(draftId)) ?? 'null'); } catch { /* damaged: nothing remembered */ }
  if (!stored || typeof stored !== 'object') return {};
  const open: Unanswered = {};
  for (const [token, order] of Object.entries(stored)) {
    if (!CLIENT_TOKEN_RE.test(token)) continue;
    if (typeof order === 'string') open[token] = order;
    else if (typeof order?.quote === 'string' && typeof order.expectUpdatedAt === 'string') {
      open[token] = { quote: order.quote, expectUpdatedAt: order.expectUpdatedAt };
    }
  }
  return open;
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
