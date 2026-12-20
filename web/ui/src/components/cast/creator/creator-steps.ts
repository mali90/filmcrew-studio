// The creator's five steps as pure rules (ux-spec §3.0): which one a draft resumes on, what keeps one
// locked, and the words each carries in the stepper and the rail. The page only renders these, so a
// reload, a deep link and a click all agree.
import type { CastBatch, CastDraft } from '../../../../../shared/api-types';
import { DEFAULT_VIEWS, STYLE_PRESETS } from '../../../../../shared/cast-styles';
import { MAX_REFS } from '../../../lib/cast-limits';
import { placesLeft } from '../../../lib/cast-slots';
import { isPendingBatch, looksOf } from '../../../lib/cast-tiles';
import type { CreatorStepperStep } from './CreatorStepper';

export { isPendingBatch, lookName } from '../../../lib/cast-tiles';

export type CreatorStep = 'describe' | 'look' | 'views' | 'profile' | 'save';

/** The five steps in order, with their labels. */
export const CREATOR_STEPS: readonly { key: CreatorStep; label: string }[] = [
  { key: 'describe', label: 'Describe' },
  { key: 'look', label: 'Look' },
  { key: 'views', label: 'Views' },
  { key: 'profile', label: 'Profile' },
  { key: 'save', label: 'Save' },
];

// ── Where a draft stands ──────────────────────────────────────────────────────────────────────

/** Is there still something to do in it? A saved draft belongs to its character and a discarded one was put
 *  away. One whose save stopped half way (`committing`) is neither: saving again finishes it. */
export const isUnfinished = ({ status }: Pick<CastDraft, 'status'>): boolean => status === 'open' || status === 'committing';

/** Where a draft resumes with no remembered step: no images → describe; images, no chosen look → look;
 *  a chosen look → views. */
export function deriveStep(draft: Pick<CastDraft, 'images' | 'selection'>): CreatorStep {
  if (draft.selection.hero) return 'views';
  return draft.images.length ? 'look' : 'describe';
}

/** Per step, why it is locked (null = reachable). For a text brief, Look and Profile need a description; Views needs a
 *  chosen look; Describe and Save are always reachable. */
export function stepLocks({ description, hero, kind = 'scratch' }: { description: string; hero: string | null; kind?: CastDraft['kind'] }): Record<CreatorStep, string | null> {
  const needsDescription = kind !== 'scratch' || description.trim() ? null : 'Write a description first.';
  return { describe: null, look: needsDescription, views: hero ? null : 'Choose a look first.', profile: needsDescription, save: null };
}

/** The step a draft opens on: the one the person left it on, unless that one is locked by now (or is
 *  not a step at all — it comes from this browser's storage). */
export function resumeStep(draft: CastDraft, remembered: string | null): CreatorStep {
  if (draft.target) {
    if (draft.target.existingRefs.length || draft.status === 'committing') return 'views';
    return draft.selection.hero && remembered !== 'look' ? 'views' : 'look';
  }
  const locks = stepLocks({ kind: draft.kind, description: draft.brief.description, hero: draft.selection.hero });
  const known = CREATOR_STEPS.find((s) => s.key === remembered)?.key;
  return known && !locks[known] ? known : deriveStep(draft);
}

/**
 * Why work that is under way may never come to an end, in the server's words: a batch whose journal it cannot
 * read stays pending on purpose, and nothing can be saved or discarded until that is put right. Null when the
 * open step says it already, beside the batch. And null once nothing is pending: the server keeps its last
 * report, so by then it is about something that is over.
 */
export function stuckReport({ batches, lastError }: Pick<CastDraft, 'batches' | 'lastError'>, step: CreatorStep): string | null {
  const report = typeof lastError === 'string' ? lastError : lastError?.message;
  const pending = batches.filter(isPendingBatch);
  // a check is listed on no step
  const isListed = ({ kind }: CastBatch) => kind !== 'retrieve' && step === (kind === 'views' ? 'views' : 'look');
  return report && pending.length && !pending.some((b) => b.error === report && isListed(b)) ? report : null;
}

// ── What a draft holds, in words ──────────────────────────────────────────────────────────────

export const isProfilePending = (profile: Pick<CastDraft['profile'], 'state'>): boolean => profile.state === 'queued' || profile.state === 'running';

/** An art style's name; null for none, or for one this build does not know (never a crash). */
export const styleName = (id: string | null | undefined): string | null => STYLE_PRESETS.find((s) => s.id === id)?.label ?? null;

/** How many of the views every video model can use are in the set. The chosen look is the front. */
function defaultViewsHeld(draft: Pick<CastDraft, 'images' | 'selection'>): number {
  const { hero, views } = draft.selection;
  const held = new Set(views.map((id) => draft.images.find((i) => i.id === id)?.view));
  return DEFAULT_VIEWS.filter((v) => (v === 'front' ? !!hero : held.has(v))).length;
}

/** "3 of 4" — and "4 of 4 + 1" with a view beyond those. */
export function viewsWord(draft: Pick<CastDraft, 'images' | 'selection' | 'target'> & Partial<Pick<CastDraft, 'batches'>> | null): string {
  if (!draft) return `0 of ${DEFAULT_VIEWS.length}`;
  if (draft.target) return `${MAX_REFS - placesLeft({ ...draft, batches: draft.batches ?? [] })} of ${MAX_REFS}`;
  const held = defaultViewsHeld(draft);
  const extra = draft.selection.views.length + (draft.selection.hero ? 1 : 0) - held;
  return `${held} of ${DEFAULT_VIEWS.length}${extra > 0 ? ` + ${extra}` : ''}`;
}

type ProfileSummary = Pick<CastDraft, 'profile' | 'profileVersion' | 'hasProfileDraft'>;

/** Studio records its own jobs. The server also finds numbered answers from the CLI. */
export function hasNumberedProfile(draft: ProfileSummary | null): boolean {
  return !!(draft?.hasProfileDraft || draft?.profile.drafts.length);
}

/** Where the profile stands, in a word. */
export function profileWord(draft: ProfileSummary | null): string {
  switch (draft?.profile.state) {
    case 'queued': case 'running': return 'drafting';
    case 'ready': return 'drafted';
    case 'edited': return 'written';
    case 'failed': return 'draft failed';
    default: return hasNumberedProfile(draft) ? 'drafted' : draft?.profileVersion ? 'written' : 'optional';
  }
}

function looksWord(draft: CastDraft | null): string | undefined {
  const arrived = draft ? looksOf(draft).filter((i) => i.status === 'done').length : 0;
  if (!arrived) return undefined;
  return `${arrived} look${arrived === 1 ? '' : 's'}${draft!.selection.hero ? ' · 1 chosen' : ''}`;
}

/** The stepper's five nodes: where the person is, what is done, and why the rest is locked. */
export function stepperSteps({ draft, brief, current, previewStyle }: {
  previewStyle?: string;
  draft: CastDraft | null;
  brief: { description: string; style: string | null };
  current: CreatorStep;
}): CreatorStepperStep[] {
  const locks = stepLocks({ kind: draft?.kind, description: brief.description, hero: draft?.selection.hero ?? null });
  const drawingViews = !!draft?.batches.some((b) => b.kind === 'views' && isPendingBatch(b));
  const done: Record<CreatorStep, boolean> = {
    describe: !!brief.description.trim() || (draft?.kind === 'upload' && draft.images.length > 0),
    look: !!draft?.selection.hero,
    views: !!draft && !drawingViews && defaultViewsHeld(draft) === DEFAULT_VIEWS.length,
    profile: draft?.profile.state === 'ready' || draft?.profile.state === 'edited' || (draft?.profile.state === 'none' && !!draft.profileVersion),
    save: draft?.status === 'committed',
  };
  const subs: Record<CreatorStep, string | undefined> = {
    describe: previewStyle ?? styleName(brief.style) ?? undefined,
    look: looksWord(draft),
    views: drawingViews ? 'generating' : viewsWord(draft),
    profile: profileWord(draft),
    save: undefined,
  };
  const nodes = draft?.target ? CREATOR_STEPS.filter((s) => s.key === 'look' || s.key === 'views') : CREATOR_STEPS;
  return nodes.map(({ key, label }) => ({
    key,
    label,
    sub: subs[key],
    state: key === current ? 'current' : locks[key] ? 'locked' : done[key] ? 'done' : 'available',
    lockedReason: locks[key] ?? undefined,
  }));
}
