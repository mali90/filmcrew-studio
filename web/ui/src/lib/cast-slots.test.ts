// The reference set as slots, from the draft and the slots the person added. Which slots are `open` is money: the
// one button that fills the set buys exactly those, so a view that is there, on its way, refused, or perhaps
// already paid for must never be among them.
//
// SPEC (A3-6, ux-spec §3.3, §3.7; the set is the server's, A3 findings 4 and 5):
//   · the send order: Front (the chosen look, locked), Three-quarter, Profile, Full body, then the extras
//   · a slot is stale when what it shows was drawn from another look than the chosen one
//   · seven slots at most, the face among them
//   · openForBatch: empty, failed and stale slots — nothing else, and none of a view the chosen look has a picture of
//     already, in the set or kept beside it
//   · a custom slot carries its text, from the person's wish or from the prompt it was drawn with
//   · only what is in the set fills a slot: with takes that are not, it is empty, and says that they are there
//   · an extra view has a slot while it is in the set, was added here, is on its way, or can still be fetched
//   · setForLook: another look brings the views back that were drawn from it — each in the place it has in the set,
//     and each of the three every character starts with that the set has nothing for
import { describe, expect, it } from 'vitest';
import type { CastBatch, CastDraft, CastImage, CastViewId, CastViewRequest } from '../../../shared/api-types';
import { STYLE_PRESETS } from '../../../shared/cast-styles';
import { imageModelLabel } from '../../../shared/image-models';
// The engine's own prompt: the words of a custom view are read back out of what it really asks for.
import { viewPrompt } from '../../../../src/lib/cast-prompts.js';
import { makeCastBatch, makeCastDraft, makeCastImage } from '../test/fixtures';
import { buildSlots, openForBatch, setForLook, setWith, slotLabel, takeWord, type Slot } from './cast-slots';

const HERO = 'i002';
const OLD = 'i001';
const LOOKS = [makeCastImage({ id: OLD }), makeCastImage({ id: HERO })];
const unsent = { ...makeCastImage().provenance, submits: 0, requestId: null };
const view = (id: string, v: CastViewId, over: Partial<CastImage> = {}) => makeCastImage({ id, batchId: 'b002', role: 'view', view: v, parentId: HERO, ...over });
const THREE = [view('i003', 'three-quarter'), view('i004', 'profile'), view('i005', 'full-body')];
const IN = ['i003', 'i004', 'i005'];
const draftOf = (images: CastImage[], views: string[] = [], batch: Partial<CastBatch> = {}, more: Partial<CastBatch>[] = []): CastDraft => makeCastDraft({
  images: [...LOOKS, ...images],
  batches: [makeCastBatch(), ...[{ id: 'b002', kind: 'views' as const, ...batch }, ...more].map((b) => makeCastBatch({ imageIds: images.filter((i) => i.batchId === b.id).map((i) => i.id), parentId: HERO, ...b }))],
  selection: { hero: HERO, views, descriptions: {} },
});
const custom = (id: string, text: string, over: Partial<CastImage> = {}) => view(id, 'custom', {
  prompt: (viewPrompt as (o: object) => string)({ brief: { description: 'A baker. Look: not a label', look: 'grey bun' }, style: STYLE_PRESETS[0]!.id, view: 'custom', text }), ...over,
});
const slotOf = (slots: Slot[], v: CastViewId) => slots.find((s) => s.view === v)!;
const openViews = (draft: CastDraft, added: CastViewRequest[] = []) => openForBatch(buildSlots(draft, added)).map((s) => s.view);
const lost = { status: 'abandoned' as const, url: null, error: { kind: 'transient', message: 'timed out' } };
const refused = { status: 'refused' as const, url: null, error: { kind: 'refused', message: 'content_policy_violation: violence' } };
const failed = { status: 'failed' as const, url: null, provenance: unsent, error: { kind: 'validation', message: 'bad size' } };
const drawing = { status: 'submitted' as const, url: null };

describe('buildSlots', () => {
  it('opens with the four every video model can use, in send order; the look is the face and is locked', () => {
    const slots = buildSlots(draftOf([]));
    expect(slots.map((s) => [s.view, s.shape, s.locked, s.extra, s.state])).toEqual([
      ['front', 'square', true, false, 'done'], ['three-quarter', 'square', false, false, 'empty'],
      ['profile', 'square', false, false, 'empty'], ['full-body', 'portrait', false, false, 'empty'],
    ]);
    expect(slots[0]).toMatchObject({ chosen: LOOKS[1], request: null, open: false, removable: false });
  });

  it('shows the separate Front and each distinct custom in the order the set sends them', () => {
    const images = [view('i006', 'front'), ...THREE, custom('i007', 'waving'), custom('i008', 'asleep')];
    const slots = buildSlots(draftOf(images, images.map((i) => i.id)));
    expect(slots.map((s) => s.chosen?.id)).toEqual([HERO, 'i006', ...IN, 'i007', 'i008']);
    expect(slots[1]).toMatchObject({ locked: false, removable: true, open: false });
    expect(slots.slice(-2).map((s) => s.hint)).toEqual(['waving', 'asleep']);
    expect(openForBatch(slots)).toEqual([]);
  });

  it('a new take keeps the same custom slot even when its picture is now the newest', () => {
    const images = [custom('i006', 'waving'), custom('i007', 'asleep'), custom('i008', 'waving')];
    const draft = draftOf(images, ['i006', 'i007']);
    const after = ['i008', 'i007'];
    expect(buildSlots(draftOf(images, after)).slice(-2).map((s) => s.hint)).toEqual(['waving', 'asleep']);
    expect(setWith(draft, 'i006', 'i008')).toEqual(after);
  });

  it('a separately selected take cannot replace the main picture as well', () => {
    const images = [...THREE, view('i006', 'profile'), view('i007', 'profile')];
    const slots = buildSlots(draftOf(images, [...IN, 'i006']));
    expect(slotOf(slots, 'profile').takes.map((i) => i.id)).toEqual(['i004', 'i007']);
  });

  it('reserves an additional Front before arrival and offers only replacements at the limit', () => {
    const held = [view('i003', 'three-quarter', { parentId: OLD }), THREE[2]!, view('i006', 'expression'), view('i007', 'back'), custom('i008', 'asleep')];
    const ids = held.map((i) => i.id);
    for (const draft of [
      draftOf([...held, view('i009', 'front', drawing)], ids, { state: 'running' }),
      draftOf([...held, view('i009', 'front')], ['i009', ...ids]),
    ]) {
      expect(openViews(draft)).toEqual(['three-quarter']);
    }
  });

  it('extras come after them in their own order, from the set and from what the person added', () => {
    const slots = buildSlots(draftOf([...THREE, view('i006', 'expression')], [...IN, 'i006']), [{ view: 'custom', text: 'waving' }, { view: 'back' }]);
    expect(slots.map((s) => s.view)).toEqual(['front', 'three-quarter', 'profile', 'full-body', 'expression', 'back', 'custom']);
    expect(slots.map((s) => s.extra)).toEqual([false, false, false, false, true, true, true]);
    expect(slotOf(slots, 'back')).toMatchObject({ state: 'empty', shape: 'portrait', open: true });
  });

  it('there are never more than seven, the face among them', () => {
    const everything: CastViewRequest[] = [{ view: 'expression' }, { view: 'back' }, { view: 'custom', text: 'a' }, { view: 'custom', text: 'b' }, { view: 'expression' }];
    expect(buildSlots(draftOf(THREE, IN), everything)).toHaveLength(7);
  });

  it.each<[string, Partial<CastImage>, string[], Partial<CastBatch>, boolean]>([
    ['in the set', {}, ['i006'], {}, true],
    ['on its way', drawing, [], { state: 'running' }, true],
    ['accepted, and not heard of since', lost, [], { state: 'failed' }, true],
    ['there, and taken out of the set', {}, [], {}, false],
    ['refused', refused, [], { state: 'failed' }, false],
    ['perhaps made, with nothing to ask about', { ...lost, status: 'failed', error: { kind: 'ambiguous', message: 'reset' } }, [], { state: 'failed' }, false],
  ])('an extra view that is %s, in a browser that never added it', (_what, over, views, batch, hasSlot) => {
    const draft = draftOf([view('i006', 'back', over)], views, batch);
    expect(buildSlots(draft).some((s) => s.view === 'back')).toBe(hasSlot);
    expect(slotOf(buildSlots(draft, [{ view: 'back' }]), 'back'), 'in one that did, it has a slot in any case').toBeDefined();
  });

  it('a slot can be emptied when that changes something: what is in the set, and what is only there because it was added', () => {
    const removable = (draft: CastDraft, v: CastViewId, added: CastViewRequest[] = []) => slotOf(buildSlots(draft, added), v).removable;
    expect(removable(draftOf(THREE, IN), 'profile')).toBe(true);
    expect(removable(draftOf(THREE, []), 'profile'), 'one of the four is always there').toBe(false);
    expect(removable(draftOf(THREE, IN), 'back', [{ view: 'back' }])).toBe(true);
    expect(removable(draftOf([view('i006', 'back', refused)], [], { state: 'failed' }), 'back', [{ view: 'back' }])).toBe(true);
    for (const [over, state] of [[drawing, 'running'], [lost, 'failed']] as const) {
      expect(removable(draftOf([view('i006', 'back', over)], [], { state }), 'back', [{ view: 'back' }]), `${over.status}: it would be there all the same`).toBe(false);
    }
  });

  it('takes are the pictures of that view, oldest first; the chosen one is shown', () => {
    const draft = draftOf([...THREE, view('i006', 'three-quarter', failed), view('i007', 'three-quarter')], ['i007', 'i004', 'i005']);
    const slot = slotOf(buildSlots(draft), 'three-quarter');
    expect(slot.takes.map((i) => i.id)).toEqual(['i003', 'i007']);
    expect(takeWord(slot)).toBe('take 2 of 2');
    expect(slotLabel(slot)).toBe('Three-quarter view, done, take 2 of 2');
    expect(takeWord(slotOf(buildSlots(draftOf(draft.images.slice(2), ['i003'])), 'three-quarter'))).toBe('take 1 of 2');
    expect(slotLabel(buildSlots(draft)[0]!)).toBe('Front view, done');
  });

  it('is stale when its take was drawn from another look than the chosen one', () => {
    const slots = buildSlots(draftOf([view('i003', 'three-quarter', { parentId: OLD }), view('i004', 'profile')], ['i003', 'i004']));
    expect(slots.map((s) => [s.view, s.stale])).toEqual([['front', false], ['three-quarter', true], ['profile', false], ['full-body', false]]);
    expect(slotLabel(slotOf(slots, 'three-quarter'))).toBe('Three-quarter view, done, take 1 of 1, from an earlier look');
  });

  it('a custom slot carries its text — the note\'s, then the one its picture was drawn with', () => {
    const noted = slotOf(buildSlots(draftOf([]), [{ view: 'custom', text: 'one hand raised' }]), 'custom');
    expect(noted).toMatchObject({ hint: 'one hand raised', request: { view: 'custom', text: 'one hand raised' } });
    for (const text of ['laughing. Head back.', 'Look: at the dough', 'ends with a stop.']) {
      expect(slotOf(buildSlots(draftOf([custom('i006', text)], ['i006'])), 'custom').request, text).toEqual({ view: 'custom', text });
    }
    const wordless = slotOf(buildSlots(draftOf([view('i006', 'custom', { parentId: OLD })], ['i006'])), 'custom');
    expect(wordless, 'without its words there is nothing to order').toMatchObject({ request: null, open: false, stale: true });
    const another = slotOf(buildSlots(draftOf([custom('i006', 'asleep', drawing)], [], { state: 'running' }), [{ view: 'custom', text: 'waving' }]), 'custom');
    expect(another, 'one that is being drawn comes before one that is only wished for').toMatchObject({ state: 'drawing', request: { view: 'custom', text: 'asleep' }, open: false });
  });

  it('a custom request keeps its words when another look is still drawing something else', () => {
    const asked = { view: 'custom' as const, text: 'jumping' };
    const busy = custom('i006', 'waving', { ...drawing, parentId: OLD });
    const draft = draftOf([...THREE, busy], IN, { state: 'running' });
    const slots = buildSlots(draft, [asked]);
    expect(openForBatch(slots).map((s) => s.request)).toEqual([asked]);
    expect(slotOf(slots, 'custom')).toMatchObject({ hint: 'jumping', state: 'empty', removable: true });
    expect(openViews(draft)).toEqual([]);
  });

  it('custom views of other words are not takes of this one', () => {
    const draft = draftOf([custom('i006', 'waving'), custom('i007', 'asleep'), custom('i008', 'waving')], ['i008']);
    expect(slotOf(buildSlots(draft), 'custom').takes.map((i) => i.id)).toEqual(['i006', 'i008']);
  });
});

describe('openForBatch', () => {
  it('a failed preflight leaves the view open and never announces a user cancellation', () => {
    const d = draftOf([view('i003', 'profile', { status: 'not-sent', url: null, provenance: unsent })], [], { state: 'failed' });
    const slot = slotOf(buildSlots(d), 'profile');
    expect(slotLabel(slot)).toBe('Profile view, stopped');
    expect(slot.hint).toBe('Stopped before sending — nothing billed.');
    expect(openViews(d)).toContain('profile');
  });

  it('counts empty, failed and never-sent slots', () => {
    expect(openViews(draftOf([]))).toEqual(['three-quarter', 'profile', 'full-body']);
    expect(openViews(draftOf([THREE[0]!, view('i004', 'profile', failed)], ['i003'], { state: 'partial' }))).toEqual(['profile', 'full-body']);
    const calledOff = draftOf([view('i003', 'three-quarter', { status: 'not-sent', url: null, provenance: unsent })], [], { state: 'cancelled' });
    expect(openViews(calledOff)).toEqual(['three-quarter', 'profile', 'full-body']);
    expect(slotOf(buildSlots(calledOff), 'three-quarter')).toMatchObject({ state: 'cancelled', hint: 'Cancelled before sending — nothing billed.' });
  });

  it.each([
    ['Back to recover', view('i006', 'back', { ...lost, parentId: OLD }), 'failed'],
    ['custom to recover', custom('i006', 'waving', { ...lost, parentId: OLD }), 'failed'],
    ['Expression still arriving', view('i006', 'expression', { ...drawing, parentId: OLD }), 'running'],
  ] as const)('an earlier look keeps %s visible without adding it to a purchase', (_what, image, state) => {
    const draft = draftOf([image], [], { parentId: OLD, state });
    const slot = slotOf(buildSlots(draft), image.view!);
    expect(slot).toBeDefined();
    if (state === 'failed') expect(slot.troubles).toMatchObject([{ canCheck: true }]);
    expect(openViews(draft)).toEqual(['three-quarter', 'profile', 'full-body']);
    const added = slotOf(buildSlots(draft, [slot.request!]), image.view!);
    expect(added).toMatchObject({ open: true, removable: true });
  });

  it('counts stale ones', () => {
    const old = THREE.map((i) => ({ ...i, parentId: OLD }));
    expect(openViews(draftOf(old, IN))).toEqual(['three-quarter', 'profile', 'full-body']);
    expect(openViews(draftOf([old[0]!, THREE[1]!, THREE[2]!], IN))).toEqual(['three-quarter']);
  });

  it.each([
    ['there', THREE, IN, {}],
    ['in the set with its file gone (its own tile says so)', THREE.map((i) => ({ ...i, url: null })), IN, {}],
    ['queued', THREE.map((i) => ({ ...i, status: 'pending' as const, url: null, provenance: unsent })), [], { state: 'queued' as const }],
    ['being drawn', THREE.map((i) => ({ ...i, ...drawing })), [], { state: 'running' as const }],
    ['refused', THREE.map((i) => ({ ...i, ...refused })), [], { state: 'failed' as const }],
    ['perhaps made and billed', THREE.map((i) => ({ ...i, ...lost })), [], { state: 'failed' as const }],
    ['perhaps made, with nothing to ask about', THREE.map((i) => ({ ...i, ...lost, status: 'failed' as const, error: { kind: 'ambiguous', message: 'reset' } })), [], { state: 'failed' as const }],
  ])('never one that is %s', (_what, images, views, batch) => {
    expect(openViews(draftOf(images, views, batch))).toEqual([]);
  });

  it.each([
    ['refused', refused, 'It may still bill'],
    ['perhaps made and billed', lost, 'Check again fetches the result'],
    ['perhaps made, with nothing to ask about', { ...lost, status: 'failed' as const, error: { kind: 'ambiguous', message: 'reset' } }, 'look for it in your fal.ai dashboard'],
  ])('nor one that was %s, when the redraw after it failed or was never sent — and the slot still says so', (_what, first, says) => {
    const notSent = { status: 'not-sent' as const, url: null, provenance: unsent };
    for (const [then, over, state] of [['failed', failed, 'failed'], ['called off', notSent, 'cancelled']] as const) {
      const draft = draftOf([view('i003', 'profile', first), view('i006', 'profile', { batchId: 'b003', ...over })], [], { state: 'failed' }, [{ id: 'b003', kind: 'views', state }]);
      expect(openViews(draft), then).toEqual(['three-quarter', 'full-body']);
      const slot = slotOf(buildSlots(draft), 'profile');
      expect(slot.troubles[0]!.words.join(' '), then).toContain(says);
      expect(slot.request, 'another try is this slot\'s own').toEqual({ view: 'profile' });
    }
    // drawn from the other look, it says nothing about one from this
    const other = draftOf([view('i003', 'profile', { ...first, parentId: OLD }), view('i006', 'profile', { batchId: 'b003', ...failed })], [], { state: 'failed' }, [{ id: 'b003', kind: 'views', state: 'failed' }]);
    expect(openViews(other)).toContain('profile');
  });

  it('a stale slot is open until its redraw is ordered, and what became of that redraw decides', () => {
    const stale = view('i003', 'three-quarter', { parentId: OLD });
    const redrawn = (over: Partial<CastImage>, state: CastBatch['state']) => draftOf(
      [stale, THREE[1]!, THREE[2]!, view('i006', 'three-quarter', { batchId: 'b003', ...over })], IN, {}, [{ id: 'b003', kind: 'views', state }]);
    expect(openViews(redrawn(drawing, 'running'))).toEqual([]);
    expect(slotOf(buildSlots(redrawn(drawing, 'running')), 'three-quarter')).toMatchObject({ state: 'drawing', stale: true, coming: true, chosen: { id: 'i003' } });
    expect(openViews(redrawn(failed, 'failed'))).toEqual(['three-quarter']);
    expect(openViews(redrawn(refused, 'failed'))).toEqual([]);
    expect(openViews(redrawn(lost, 'failed'))).toEqual([]);
  });

  it('a view of an earlier look that is still being drawn does not stand in for one of the new look', () => {
    const draft = draftOf([view('i003', 'three-quarter', { ...drawing, parentId: OLD })], [], { state: 'running' });
    expect(slotOf(buildSlots(draft), 'three-quarter')).toMatchObject({ state: 'drawing', stale: true, open: true });
  });

  it('a good take stays good when its redraw comes to nothing — and the slot says what happened', () => {
    const draft = draftOf([...THREE, view('i006', 'three-quarter', { batchId: 'b003', ...refused })], IN, {}, [{ id: 'b003', kind: 'views', state: 'failed' }]);
    const slot = slotOf(buildSlots(draft), 'three-quarter');
    expect(slot).toMatchObject({ state: 'done', open: false, chosen: { id: 'i003' } });
    expect(slot.troubles.map((t) => t.words.join(' '))).toEqual(["GPT Image 2.6 Sunburst on fal.ai refused this image — reason: violence. It may still bill — the provider doesn't say."]);
  });

  it('an outcome nobody knows can be checked for as long as it is unknown, whatever was drawn since', () => {
    const slot = slotOf(buildSlots(draftOf([view('i006', 'three-quarter', lost), view('i007', 'three-quarter')], ['i007'])), 'three-quarter');
    expect(slot.state).toBe('done');
    expect(slot.troubles).toMatchObject([{ state: 'unknown', canCheck: true, checking: false }]);
  });
});

describe('images of a view that can still be fetched', () => {
  const checks = (draft: CastDraft, v: CastViewId) => slotOf(buildSlots(draft), v).troubles.filter((t) => t.canCheck).map((t) => [t.image.id, t.image.batchId]);

  it('each batch that has one can be asked about, not only the newest; a check asks for all of its batch, so once is enough', () => {
    const two = [view('i003', 'profile', lost), view('i006', 'profile', { batchId: 'b003', ...lost })];
    const b003 = [{ id: 'b003', kind: 'views' as const, state: 'failed' as const }];
    expect(checks(draftOf(two, [], { state: 'failed' }, b003), 'profile')).toEqual([['i003', 'b002'], ['i006', 'b003']]);
    expect(checks(draftOf([...two, view('i007', 'profile', { batchId: 'b003', ...lost })], [], { state: 'failed' }, b003), 'profile')).toEqual([['i003', 'b002'], ['i007', 'b003']]);
    expect(checks(draftOf([...two, view('i008', 'profile', { batchId: 'b004' })], ['i008'], { state: 'failed' }, [...b003, { id: 'b004', kind: 'views' }]), 'profile'), 'and whatever came of a later one').toHaveLength(2);
  });

  it('also a custom view in other words than the one in the slot, which then says which one that is', () => {
    const draft = draftOf([custom('i006', 'asleep', lost), custom('i007', 'waving', { batchId: 'b003' })], ['i007'], { state: 'failed' }, [{ id: 'b003', kind: 'views' }]);
    const slot = slotOf(buildSlots(draft), 'custom');
    expect(slot).toMatchObject({ hint: 'waving', state: 'done' });
    expect(slot.troubles.map((t) => [t.canCheck, t.words[0]])).toEqual([[true, '“asleep”']]);
  });
});

it('an image of a custom model is named by the endpoint it was sent to, whatever the draft has picked since', () => {
  const sent = draftOf([view('i003', 'profile', { ...refused, provenance: { ...makeCastImage().provenance, model: 'custom@fal', target: 'old-model/edit' } })], [], { state: 'failed' });
  const name = imageModelLabel('custom@fal', { family: 'gpt-image', t2i: 'old-model/edit', edit: null }); // as everywhere else
  for (const now of [
    { model: 'custom@fal', custom: { provider: 'fal', family: 'gpt-image', t2i: 'new-model', edit: 'new-model/edit' } },
    { model: 'nano-banana-3@fal', custom: null },
  ]) {
    expect(slotOf(buildSlots({ ...sent, ...now }), 'profile').troubles[0]!.words[0], now.model).toContain(`${name} on fal.ai refused this image`);
  }
});

describe('a view that was asked about again', () => {
  it('has "still no answer" only once the provider was asked: not from a check that was called off, or never began', () => {
    const words = (check: Partial<CastBatch>) => slotOf(buildSlots(draftOf([view('i003', 'three-quarter', lost)], [], { state: 'failed' }, [{ id: 'b003', kind: 'retrieve', imageIds: ['i003'], ...check }])), 'three-quarter').troubles[0]!.words.join(' ');
    expect(words({ state: 'failed' })).toContain('Still no answer from fal.ai.');
    expect(words({ state: 'cancelled' })).not.toContain('Still no answer');
    expect(words({ state: 'failed', startedAt: null })).not.toContain('Still no answer');
  });
});

describe('takes that are not in the set', () => {
  const two = [...THREE, view('i006', 'three-quarter')];

  it('do not fill their slot: it is empty, says that they are there — and is not for the button, which would buy what is there', () => {
    const slot = slotOf(buildSlots(draftOf(two, ['i004', 'i005'])), 'three-quarter');
    expect(slot).toMatchObject({ state: 'empty', chosen: null, stale: false, open: false, hint: '2 takes kept, not in the set', cost: null });
    expect(slot.takes.map((i) => i.id)).toEqual(['i003', 'i006']);
    expect(slot.current?.id, 'the newest of them').toBe('i006');
    expect([takeWord(slot), slotLabel(slot)]).toEqual([null, 'Three-quarter view, empty, 2 takes kept, not in the set']);
    expect(openViews(draftOf(two))).toEqual([]);
  });

  it('leave it to the button while all of them are from an earlier look: there is none of this one', () => {
    const old = view('i003', 'profile', { parentId: OLD });
    expect(slotOf(buildSlots(draftOf([old])), 'profile')).toMatchObject({ state: 'empty', hint: '1 take kept, not in the set', current: null, open: true });
    expect(slotOf(buildSlots(draftOf([view('i006', 'profile'), old])), 'profile'), 'one of this look is enough, though it is the older').toMatchObject({ hint: '2 takes kept, not in the set', open: false });
  });

  it('nor is a view from an earlier look redrawn by the button when one of the chosen look is kept beside it', () => {
    const slot = slotOf(buildSlots(draftOf([view('i003', 'profile', { parentId: OLD }), view('i006', 'profile')], ['i003'])), 'profile');
    expect(slot).toMatchObject({ state: 'done', stale: true, chosen: { id: 'i003' }, current: { id: 'i006' }, open: false });
  });

  it('count only if they can be used, and show the same: a picture that is gone, or a custom view of other words, is none', () => {
    expect(openViews(draftOf([view('i003', 'profile', { url: null })]))).toContain('profile');
    const draft = draftOf([custom('i006', 'waving')]);
    expect(openViews(draft, [{ view: 'custom', text: 'asleep' }])).toContain('custom');
    expect(openViews(draft, [{ view: 'custom', text: 'waving' }])).not.toContain('custom');
  });

  it('nor does a newer one that was passed over: the older is the one in the set', () => {
    expect(slotLabel(slotOf(buildSlots(draftOf(two, IN)), 'three-quarter'))).toBe('Three-quarter view, done, take 1 of 2');
  });

  it.each([['refused', refused], ['perhaps made and billed', lost]])('with a redraw that was %s the slot is empty, says so, and is still not swept into the next order', (_what, over) => {
    const draft = draftOf([THREE[0]!, view('i006', 'three-quarter', { batchId: 'b003', ...over })], [], {}, [{ id: 'b003', kind: 'views', state: 'failed' }]);
    const slot = slotOf(buildSlots(draft), 'three-quarter');
    expect(slot).toMatchObject({ state: 'empty', hint: '1 take kept, not in the set', open: false });
    expect(slot.troubles).toHaveLength(1);
  });

  it('while a redraw is on its way, that is what the slot says — be the take in the set or not', () => {
    const redrawn = (views: string[]) => slotOf(buildSlots(draftOf([THREE[0]!, view('i006', 'three-quarter', { batchId: 'b003', ...drawing })], views, {}, [{ id: 'b003', kind: 'views', state: 'running' }])), 'three-quarter');
    expect(redrawn([])).toMatchObject({ state: 'drawing', chosen: null, coming: true, open: false });
    expect(redrawn([]).hint, 'what is kept beside the set is no news now').not.toContain('kept');
    expect(redrawn(['i003'])).toMatchObject({ state: 'drawing', chosen: { id: 'i003' }, coming: true, open: false });
  });
});

describe('setForLook', () => {
  it('back on a look that has its views, they are in the set again: the newest of each, where the others were', () => {
    const images = [THREE[0]!, THREE[1]!, view('i006', 'three-quarter', { parentId: OLD }), view('i007', 'profile', { parentId: OLD }), view('i008', 'three-quarter')];
    expect(setForLook(draftOf(images, ['i006', 'i007']), HERO)).toEqual(['i008', 'i004']);
    expect(setForLook(draftOf(images, ['i007', 'i006']), HERO), 'in whatever order they stood').toEqual(['i004', 'i008']);
  });

  it('what it has no finished view of stays, to be redrawn; what is drawn from it already is left as it was chosen', () => {
    const images = [THREE[0]!, view('i006', 'three-quarter'), view('i007', 'profile', { parentId: OLD }), view('i008', 'profile', drawing), view('i009', 'profile', { url: null })];
    expect(setForLook(draftOf(images, ['i003', 'i007']), HERO)).toEqual(['i003', 'i007']);
  });

  it('what the set has nothing for is filled, where the look has it: they came while another one was chosen, and joined nothing', () => {
    const late = [...THREE, view('i006', 'profile'), view('i007', 'full-body', { parentId: OLD }), view('i008', 'three-quarter', drawing), view('i009', 'three-quarter', { url: null })];
    expect(setForLook(draftOf(late), HERO), 'the newest of each that can be used, in send order').toEqual(['i003', 'i006', 'i005']);
    expect(setForLook(draftOf(late, ['i005']), HERO), 'before what is there, if it is sent before that').toEqual(['i003', 'i006', 'i005']);
    expect(setForLook(draftOf(late, ['i004', 'i007']), HERO), 'a take that was chosen stays; one from another look gives way').toEqual(['i003', 'i004', 'i005']);
    expect(setForLook(draftOf(late), OLD), 'and only what was drawn from that look').toEqual(['i007']);
  });

  it('but not an extra view, nor a second front: the look is the front', () => {
    const images = [THREE[0]!, view('i006', 'back'), view('i007', 'expression'), custom('i008', 'waving'), view('i009', 'front')];
    expect(setForLook(draftOf(images), HERO)).toEqual(['i003']);
  });

  it('and not beyond what a render can use, the face among them', () => {
    const others = ['i006', 'i007', 'i008', 'i009', 'i010', 'i011'].map((id) => makeCastImage({ id, role: 'edit', view: null }));
    const images = [...THREE, ...others];
    const held = others.map((i) => i.id);
    expect(setForLook(draftOf(images, held.slice(0, 4)), HERO)).toEqual(['i003', 'i004', ...held.slice(0, 4)]);
    expect(setForLook(draftOf(images, held.slice(0, 5)), HERO)).toEqual(['i003', ...held.slice(0, 5)]);
    expect(setForLook(draftOf(images, held), HERO)).toEqual(held);
  });

  it('a custom view gives way only to one of the same words', () => {
    const images = [custom('i006', 'waving', { parentId: OLD }), custom('i007', 'asleep')];
    expect(setForLook(draftOf(images, ['i006']), HERO)).toEqual(['i006']);
    expect(setForLook(draftOf([...images, custom('i008', 'waving'), custom('i009', 'asleep')], ['i006']), HERO)).toEqual(['i008']);
  });

  it('never the same image twice, nor the look itself among its views', () => {
    const images = [THREE[1]!, view('i006', 'profile', { parentId: OLD }), view('i007', 'profile', { parentId: OLD })];
    expect(setForLook(draftOf(images, ['i006', 'i007', HERO]), HERO)).toEqual(['i004', 'i007']);
    expect(setForLook(draftOf(images, ['i004', 'i006']), HERO)).toEqual(['i004', 'i006']);
  });
});

describe('setWith', () => {
  it('replaces, adds and takes out in send order, and drops nothing it was not asked to', () => {
    const draft = draftOf([...THREE, view('i006', 'profile'), makeCastImage({ id: 'i007', role: 'edit', view: null })], ['i005', 'i007', 'i004']);
    expect(setWith(draft, 'i004', 'i006')).toEqual(['i006', 'i005', 'i007']);
    expect(setWith(draft, null, 'i003')).toEqual(['i003', 'i004', 'i005', 'i007']);
    expect(setWith(draft, 'i005', null)).toEqual(['i004', 'i007']);
  });
});
