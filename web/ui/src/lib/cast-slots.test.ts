// The reference set as slots, from the draft alone. Which slots are `open` is money: the one button that
// fills the set buys exactly those, so a view that is there, on its way, refused, or perhaps already paid for
// must never be among them. Which views join the set is money too: only what is in the set is saved.
//
// SPEC (A3-6, ux-spec §3.3, §3.7):
//   · the send order: Front (the chosen look, locked), Three-quarter, Profile, Full body, then the extras
//   · a slot is stale when what it shows was drawn from another look than the chosen one
//   · seven slots at most, the face among them
//   · openForBatch: empty, failed and stale slots — nothing else
//   · a custom slot carries its text, from the person's note or from the prompt it was drawn with
//   · joinedSet: the newest view from the chosen look takes its slot, in send order; never one the person has
//     decided about, never one from an earlier look
import { describe, expect, it } from 'vitest';
import type { CastBatch, CastDraft, CastImage, CastViewId } from '../../../shared/api-types';
import { STYLE_PRESETS } from '../../../shared/cast-styles';
// The engine's own prompt: the words of a custom view are read back out of what it really asks for.
import { viewPrompt } from '../../../../src/lib/cast-prompts.js';
import { makeCastBatch, makeCastDraft, makeCastImage } from '../test/fixtures';
import { buildSlots, joinedSet, NO_NOTES, openForBatch, setWith, settle, slotLabel, takeWord, type Slot, type SlotNotes } from './cast-slots';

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
const openViews = (draft: CastDraft, notes: SlotNotes = NO_NOTES) => openForBatch(buildSlots(draft, notes)).map((s) => s.view);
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
    expect(slots[0]).toMatchObject({ chosen: HERO, request: null, open: false });
    expect(slots[0]!.shown!.url).toBe(LOOKS[1]!.url);
  });

  it('extras come after them in their own order, from the set and from what the person added', () => {
    const notes: SlotNotes = { added: [{ view: 'custom', text: 'waving' }, { view: 'back' }], settled: {} };
    const slots = buildSlots(draftOf([...THREE, view('i006', 'expression')], [...IN, 'i006']), notes);
    expect(slots.map((s) => s.view)).toEqual(['front', 'three-quarter', 'profile', 'full-body', 'expression', 'back', 'custom']);
    expect(slots.map((s) => s.extra)).toEqual([false, false, false, false, true, true, true]);
    expect(slotOf(slots, 'back')).toMatchObject({ state: 'empty', shape: 'portrait', open: true });
  });

  it('there are never more than seven, the face among them', () => {
    const everything: SlotNotes = { added: [{ view: 'expression' }, { view: 'back' }, { view: 'custom', text: 'a' }, { view: 'custom', text: 'b' }, { view: 'expression' }], settled: {} };
    expect(buildSlots(draftOf(THREE, IN), everything)).toHaveLength(7);
  });

  it('an extra view that was ordered has its slot even if this browser has forgotten that it was added', () => {
    const slots = buildSlots(draftOf([view('i006', 'back', lost)]));
    expect(slotOf(slots, 'back')).toMatchObject({ state: 'unknown', open: false });
    expect(slotOf(slots, 'back').troubles[0]).toMatchObject({ canCheck: true });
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
    const noted = slotOf(buildSlots(draftOf([]), { added: [{ view: 'custom', text: 'one hand raised' }], settled: {} }), 'custom');
    expect(noted).toMatchObject({ hint: 'one hand raised', request: { view: 'custom', text: 'one hand raised' } });
    for (const text of ['laughing. Head back.', 'Look: at the dough', 'ends with a stop.']) {
      expect(slotOf(buildSlots(draftOf([custom('i006', text)], ['i006'])), 'custom').request, text).toEqual({ view: 'custom', text });
    }
    const wordless = slotOf(buildSlots(draftOf([view('i006', 'custom', failed)])), 'custom');
    expect(wordless, 'without its words there is nothing to order').toMatchObject({ request: null, open: false });
  });

  it('custom views of other words are not takes of this one', () => {
    const draft = draftOf([custom('i006', 'waving'), custom('i007', 'asleep'), custom('i008', 'waving')], ['i008']);
    expect(slotOf(buildSlots(draft), 'custom').takes.map((i) => i.id)).toEqual(['i006', 'i008']);
  });
});

describe('openForBatch', () => {
  it('counts empty, failed and never-sent slots', () => {
    expect(openViews(draftOf([]))).toEqual(['three-quarter', 'profile', 'full-body']);
    expect(openViews(draftOf([THREE[0]!, view('i004', 'profile', failed)], ['i003'], { state: 'partial' }))).toEqual(['profile', 'full-body']);
    const calledOff = draftOf([view('i003', 'three-quarter', { status: 'not-sent', url: null, provenance: unsent })], [], { state: 'cancelled' });
    expect(openViews(calledOff)).toEqual(['three-quarter', 'profile', 'full-body']);
    expect(slotOf(buildSlots(calledOff), 'three-quarter')).toMatchObject({ state: 'cancelled', hint: 'Cancelled before sending — nothing billed.' });
  });

  it('counts stale ones', () => {
    const old = THREE.map((i) => ({ ...i, parentId: OLD }));
    expect(openViews(draftOf(old, IN))).toEqual(['three-quarter', 'profile', 'full-body']);
    expect(openViews(draftOf([old[0]!, THREE[1]!, THREE[2]!], IN))).toEqual(['three-quarter']);
  });

  it.each([
    ['there', THREE, IN, {}],
    ['there, and only waiting to join the set', THREE, [], {}],
    ['queued', THREE.map((i) => ({ ...i, status: 'pending' as const, url: null, provenance: unsent })), [], { state: 'queued' as const }],
    ['being drawn', THREE.map((i) => ({ ...i, ...drawing })), [], { state: 'running' as const }],
    ['refused', THREE.map((i) => ({ ...i, ...refused })), [], { state: 'failed' as const }],
    ['perhaps made and billed', THREE.map((i) => ({ ...i, ...lost })), [], { state: 'failed' as const }],
    ['perhaps made, with nothing to ask about', THREE.map((i) => ({ ...i, ...lost, status: 'failed' as const, error: { kind: 'ambiguous', message: 'reset' } })), [], { state: 'failed' as const }],
  ])('never one that is %s', (_what, images, views, batch) => {
    expect(openViews(draftOf(images, views, batch))).toEqual([]);
  });

  it('a stale slot is open until its redraw is ordered, and what became of that redraw decides', () => {
    const stale = view('i003', 'three-quarter', { parentId: OLD });
    const redrawn = (over: Partial<CastImage>, state: CastBatch['state']) => draftOf(
      [stale, THREE[1]!, THREE[2]!, view('i006', 'three-quarter', { batchId: 'b003', ...over })], IN, {}, [{ id: 'b003', kind: 'views', state }]);
    expect(openViews(redrawn(drawing, 'running'))).toEqual([]);
    expect(slotOf(buildSlots(redrawn(drawing, 'running')), 'three-quarter')).toMatchObject({ state: 'drawing', stale: true, coming: true, chosen: 'i003' });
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
    expect(slot).toMatchObject({ state: 'done', open: false, chosen: 'i003' });
    expect(slot.troubles.map((t) => t.words.join(' '))).toEqual(["GPT Image 2.6 Sunburst on fal.ai refused this image — reason: violence. It may still bill — the provider doesn't say."]);
  });

  it('an outcome nobody knows can be checked for as long as it is unknown, whatever was drawn since', () => {
    const slot = slotOf(buildSlots(draftOf([view('i006', 'three-quarter', lost), view('i007', 'three-quarter')], ['i007'])), 'three-quarter');
    expect(slot.state).toBe('done');
    expect(slot.troubles).toMatchObject([{ state: 'unknown', canCheck: true, checking: false }]);
  });
});

describe('a view that was asked about again', () => {
  it('has "still no answer" only once the provider was asked: not from a check that was called off, or never began', () => {
    const words = (check: Partial<CastBatch>) => slotOf(buildSlots(draftOf([view('i003', 'three-quarter', lost)], [], { state: 'failed' }, [{ id: 'b003', kind: 'retrieve', imageIds: ['i003'], ...check }])), 'three-quarter').troubles[0]!.words.join(' ');
    expect(words({ state: 'failed' })).toContain('Still no answer from fal.ai.');
    expect(words({ state: 'cancelled' })).not.toContain('Still no answer');
    expect(words({ state: 'failed', startedAt: null })).not.toContain('Still no answer');
  });
});

describe('joinedSet', () => {
  it('the finished views join in send order, whatever order they came in', () => {
    const draft = draftOf([view('i003', 'full-body'), view('i004', 'expression'), view('i005', 'three-quarter'), view('i006', 'profile', drawing)], [], { state: 'running' });
    expect(joinedSet(draft, NO_NOTES)).toEqual(['i005', 'i003', 'i004']);
    expect(joinedSet(draftOf(THREE, IN), NO_NOTES), 'a set that holds them is left alone').toBeNull();
    expect(joinedSet({ ...draft, selection: { hero: null, views: [], descriptions: {} } }, NO_NOTES)).toBeNull();
  });

  it('a redraw takes its slot; one from an earlier look takes none', () => {
    expect(joinedSet(draftOf([...THREE, view('i006', 'profile')], IN), NO_NOTES)).toEqual(['i003', 'i006', 'i005']);
    expect(joinedSet(draftOf([...THREE, view('i006', 'profile', { parentId: OLD })], IN), NO_NOTES)).toBeNull();
    expect(joinedSet(draftOf([view('i003', 'profile', { parentId: OLD })]), NO_NOTES)).toBeNull();
  });

  it('back on a look that has its views, they return: nothing needs to be bought again', () => {
    const draft = draftOf([THREE[0]!, view('i006', 'three-quarter', { parentId: OLD })], ['i006']);
    const otherLook = settle({ ...draft, selection: { ...draft.selection, hero: OLD } }, NO_NOTES, 'three-quarter', false);
    expect(joinedSet(draft, NO_NOTES)).toEqual(['i003']);
    expect(joinedSet(draft, otherLook), 'what was decided for the other look was about the other look').toEqual(['i003']);
  });

  it('what the person has decided stands until a newer view arrives', () => {
    const two = [...THREE, view('i006', 'three-quarter')];
    const before = draftOf(two, ['i006', 'i004', 'i005']);
    const first = settle(before, NO_NOTES, 'three-quarter', false); // they went back to take 1
    expect(joinedSet(draftOf(two, IN), first)).toBeNull();
    expect(joinedSet(draftOf([...two, view('i007', 'three-quarter')], IN), first)).toEqual(['i007', 'i004', 'i005']);

    const out = settle(before, NO_NOTES, 'three-quarter', true); // or took it out
    expect(joinedSet(draftOf(two, ['i004', 'i005']), out)).toBeNull();
    expect(openViews(draftOf(two, ['i004', 'i005']), out), 'the place is empty again').toEqual(['three-quarter']);
    expect(joinedSet(draftOf([...two, view('i007', 'three-quarter')], ['i004', 'i005']), out)).toEqual(['i007', 'i004', 'i005']);
  });

  it('taken out while its redraw is being drawn: that one was ordered, and still joins', () => {
    const redraw = { id: 'b003', kind: 'views' as const, state: 'running' as const };
    const during = draftOf([...THREE, view('i006', 'three-quarter', { batchId: 'b003', ...drawing })], IN, {}, [redraw]);
    const out = settle(during, NO_NOTES, 'three-quarter', true);
    const without = { ...during, selection: { ...during.selection, views: ['i004', 'i005'] } };
    expect(slotOf(buildSlots(without, out), 'three-quarter')).toMatchObject({ state: 'drawing', open: false });
    expect(joinedSet(draftOf([...THREE, view('i006', 'three-quarter', { batchId: 'b003' })], ['i004', 'i005'], {}, [{ ...redraw, state: 'done' }]), out)).toEqual(['i006', 'i004', 'i005']);
  });

  it('never fills the set beyond seven images', () => {
    const six = [...THREE, view('i006', 'expression'), view('i007', 'back'), view('i008', 'custom')];
    const twice = view('i009', 'profile', { parentId: OLD }); // a second profile in the set, put there by another tool
    const draft = draftOf([...six.slice(0, 5), twice, six[5]!], ['i003', 'i004', 'i009', 'i005', 'i006', 'i007']);
    expect(joinedSet(draft, NO_NOTES)).toBeNull();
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
