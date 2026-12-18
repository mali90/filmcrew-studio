// The creator's five steps as pure rules: where a draft resumes, and what is locked and why
// (ux-spec §3.0). The page only renders these — so a reload, a deep link and a click all agree.
//
// SPEC (A3-3):
//   · steps in order: Describe · Look · Views · Profile · Save
//   · deriveStep: no images → describe; images but no chosen look → look; a chosen look → views
//   · stepLocks: Look and Profile need a description ('Write a description first.'), Views needs a
//     chosen look ('Choose a look first.'), Describe and Save are always reachable (Save lists what is
//     missing instead)
//   · stepperSteps: each node's state and its words — style, '8 looks · 1 chosen', '3 of 4' or
//     'generating', drafted / written / optional
//   · stuckReport: the server's last report while work is pending, on every step that does not list the batch
//     it is about; nothing once nothing is pending
import { describe, expect, it } from 'vitest';
import type { CastBatch, CastDraft, CastImage, CastViewId } from '../../../../../shared/api-types';
import { makeCastBatch, makeCastDraft, makeCastImage } from '../../../test/fixtures';
import { CREATOR_STEPS, deriveStep, lookName, stepLocks, stepperSteps, stuckReport, type CreatorStep } from './creator-steps';

const NEEDS_DESCRIPTION = 'Write a description first.';
const NEEDS_LOOK = 'Choose a look first.';

describe('creator steps', () => {
  it('are five, in order, with their labels', () => {
    expect(CREATOR_STEPS.map((s) => s.key)).toEqual(['describe', 'look', 'views', 'profile', 'save']);
    expect(CREATOR_STEPS.map((s) => s.label)).toEqual(['Describe', 'Look', 'Views', 'Profile', 'Save']);
  });
});

describe('deriveStep', () => {
  it('no images yet → Describe', () => {
    expect(deriveStep(makeCastDraft({ images: [], batches: [] }))).toBe('describe');
  });

  it('images but no chosen look → Look — even when none of them arrived', () => {
    expect(deriveStep(makeCastDraft())).toBe('look');
    const refused = makeCastImage({ id: 'i001', status: 'refused', error: { kind: 'refused', message: 'content policy' } });
    expect(deriveStep(makeCastDraft({ images: [refused] }))).toBe('look');
  });

  it('a chosen look → Views', () => {
    expect(deriveStep(makeCastDraft({ selection: { hero: 'i002', views: [], descriptions: {} } }))).toBe('views');
  });
});

describe('stuckReport', () => {
  const SAID = 'its journal cannot be read';
  const pending = (kind: CastBatch['kind'], error: string | null = SAID) => makeCastDraft({ lastError: SAID, batches: [makeCastBatch({ kind, state: 'running', error })] });
  const steps = (draft: CastDraft) => CREATOR_STEPS.map((s) => s.key).filter((step) => stuckReport(draft, step) === SAID);

  it('is said on every step but the one that shows the batch with the same words', () => {
    expect(steps(pending('views'))).toEqual(['describe', 'look', 'profile', 'save']);
    expect(steps(pending('more'))).toEqual(['describe', 'views', 'profile', 'save']);
    expect(steps(pending('retrieve')), 'a check is listed nowhere').toHaveLength(5);
    expect(steps(pending('views', null)), 'nor is it said there when the batch does not say it').toHaveLength(5);
  });

  it('is over with the work it was about: the server keeps its last one', () => {
    expect(stuckReport(makeCastDraft({ lastError: SAID }), 'save')).toBeNull();
    expect(stuckReport({ ...pending('views'), lastError: null }, 'save')).toBeNull();
  });

  it('reads both shapes a report comes in', () => {
    expect(stuckReport({ ...pending('views'), lastError: { message: SAID } }, 'save')).toBe(SAID);
  });
});

describe('stepLocks', () => {
  it('before a description: Look and Profile wait for one, Views for a look', () => {
    expect(stepLocks({ description: '', hero: null })).toEqual({
      describe: null, look: NEEDS_DESCRIPTION, views: NEEDS_LOOK, profile: NEEDS_DESCRIPTION, save: null,
    });
    expect(stepLocks({ description: '   \n', hero: null }).look, 'blank is no description').toBe(NEEDS_DESCRIPTION);
  });

  it('with a description, Look and Profile open and Views still waits for a look', () => {
    expect(stepLocks({ description: 'A night-shift baker', hero: null })).toEqual({
      describe: null, look: null, views: NEEDS_LOOK, profile: null, save: null,
    });
  });

  it('with a chosen look, everything is open', () => {
    expect(Object.values(stepLocks({ description: 'A night-shift baker', hero: 'i002' }))).toEqual([null, null, null, null, null]);
  });
});

// ── What the steps say (ux-spec §3.0 sub-labels) ────────────────────────────────────────────────
const view = (id: string, v: CastViewId) => makeCastImage({ id, batchId: 'b002', role: 'view', view: v, parentId: 'i002' });
const held = (views: CastImage[], over: Partial<CastDraft> = {}) => makeCastDraft({
  images: [makeCastImage({ id: 'i001' }), makeCastImage({ id: 'i002' }), ...views],
  selection: { hero: 'i002', views: views.map((i) => i.id), descriptions: {} },
  ...over,
});
const THREE = [view('i005', 'three-quarter'), view('i006', 'profile'), view('i007', 'full-body')];
const stepsOf = (draft: CastDraft | null, current: CreatorStep = 'describe', brief = draft?.brief ?? { description: '', style: '3d-animated' }) =>
  Object.fromEntries(stepperSteps({ draft, brief, current }).map((s) => [s.key, s]));

describe('stepperSteps', () => {
  it('a new character: where they are, and why the rest waits', () => {
    const steps = stepsOf(null);
    expect(steps.describe).toMatchObject({ state: 'current', sub: '3D animated' });
    expect(steps.look).toMatchObject({ state: 'locked', lockedReason: NEEDS_DESCRIPTION, sub: undefined });
    expect(steps.views).toMatchObject({ state: 'locked', lockedReason: NEEDS_LOOK });
    expect(steps.save).toMatchObject({ state: 'available', lockedReason: undefined });
  });

  it('counts the looks that arrived, and the chosen one', () => {
    const refused = makeCastImage({ id: 'i003', status: 'refused' });
    const draft = makeCastDraft({ images: [makeCastImage({ id: 'i001' }), makeCastImage({ id: 'i002' }), refused] });
    expect(stepsOf(draft).look).toMatchObject({ state: 'available', sub: '2 looks' });
    const chosen = { ...draft, selection: { hero: 'i002', views: [], descriptions: {} } };
    expect(stepsOf(chosen).look).toMatchObject({ state: 'done', sub: '2 looks · 1 chosen' });
    expect(stepsOf(makeCastDraft({ images: [refused] })).look!.sub, 'none arrived').toBeUndefined();
  });

  it('the set: the look is the front, every slot counts once, and the extras are said apart', () => {
    expect(stepsOf(held([])).views).toMatchObject({ state: 'available', sub: '1 of 4' });
    expect(stepsOf(held(THREE.slice(0, 2))).views).toMatchObject({ state: 'available', sub: '3 of 4' });
    expect(stepsOf(held(THREE)).views).toMatchObject({ state: 'done', sub: '4 of 4' });
    expect(stepsOf(held([...THREE, view('i008', 'expression')])).views!.sub).toBe('4 of 4 + 1');
    expect(stepsOf(held([THREE[0]!, view('i008', 'back')])).views).toMatchObject({ state: 'available', sub: '2 of 4 + 1' });
  });

  it('views being drawn are generating, not done; looks being drawn are no views', () => {
    const drawing = (kind: 'views' | 'looks') => held(THREE, { batches: [makeCastBatch({ kind, state: 'running' })] });
    expect(stepsOf(drawing('views')).views).toMatchObject({ state: 'available', sub: 'generating' });
    expect(stepsOf(drawing('looks')).views).toMatchObject({ state: 'done', sub: '4 of 4' });
  });

  it.each([
    ['none', 'optional', 'available'], ['queued', 'drafting', 'available'], ['running', 'drafting', 'available'],
    ['ready', 'drafted', 'done'], ['edited', 'written', 'done'], ['failed', 'draft failed', 'available'],
  ] as const)('a profile that is %s is "%s"', (state, sub, node) => {
    expect(stepsOf(makeCastDraft({ profile: { ...makeCastDraft().profile, state } })).profile).toMatchObject({ sub, state: node });
  });

  it('the step the person is on is the current one, done or not', () => {
    expect(stepsOf(held(THREE), 'views').views!.state).toBe('current');
    expect(stepsOf(held(THREE), 'views').describe!.state).toBe('done');
  });
});

describe('lookName', () => {
  it('numbers every look that was asked for, and the batch it came with — views aside', () => {
    const refused = makeCastImage({ id: 'i003', status: 'refused' });
    const later = makeCastImage({ id: 'i008', batchId: 'b003', role: 'variation' });
    const draft = held(THREE, { images: [makeCastImage({ id: 'i001' }), makeCastImage({ id: 'i002' }), refused, ...THREE, later] });
    expect(lookName(draft, makeCastImage({ id: 'i002' }))).toBe('Look 2, batch 1');
    expect(lookName(draft, later), 'the refused one keeps its number').toBe('Look 4, batch 2');
  });
});

describe('a local look without a written brief', () => {
  it('opens Look, Views and Profile, and can be saved without paying for a description', async () => {
    const { saveBlockers } = await import('./useCharacterSave');
    const { resumeStep } = await import('./creator-steps');
    const draft = makeCastDraft({
      kind: 'upload', batches: [], brief: { name: 'Kai', style: null, description: '', look: '' },
      images: [makeCastImage({ id: 'i001', role: 'upload' })], selection: { hero: 'i001', views: [], descriptions: {} },
    });
    expect(resumeStep(draft, 'look')).toBe('look');
    expect(stepsOf(draft, 'views').profile?.state).toBe('available');
    expect(saveBlockers(draft, { ...draft.brief, model: draft.model })).toEqual([]);
  });
});
