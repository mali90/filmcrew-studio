// What became of each look, from the draft alone. The states are money: `failed` offers to buy the image
// again, so it may only ever mean "certainly not made"; everything the provider may have taken is
// `unknown`, and can at most be looked up.
//
// SPEC (A3-5, ux-spec §3.7, §5.3, §5.4):
//   · tileStateOf: every image status in every batch state · canCheck: abandoned, with a request id
//   · a tile's cost is the receipt, else the estimate, else "unpriced" — and nothing for what was never sent
//   · retryBody: one item of the same kind, from the same parent, with the same words
//   · batches: numbered among the looks, named for what was asked, priced as the sum of their tiles
//   · newsOf: what a screen reader is told — orders and endings always, arrivals one at a time
import { describe, expect, it } from 'vitest';
import type { CastBatch, CastBatchState, CastDraft, CastImage, CastImageStatus } from '../../../shared/api-types';
import { STYLE_PRESETS } from '../../../shared/cast-styles';
// The engine's own prompts: the style is read back out of what it really asks the image model for.
import { heroPrompt, styleById, variationPrompt } from '../../../../src/lib/cast-prompts.js';
// …and its own words for a refusal, with the provider's answer in them.
import { imageContentPolicyError } from '../../../../src/lib/queue-transport.js';
import { makeCastBatch, makeCastDraft, makeCastImage } from '../test/fixtures';
import {
  canCheck, checksOn, costOf, currentBatchIds, failureCopy, isCalledOff, lookBatches, modelNames, newsOf, refusalCopy, refusalReason, retryBody, tileCost, tileStateOf, unsentCopy, type TileState,
} from './cast-tiles';

const ENDED: CastBatchState[] = ['done', 'partial', 'failed', 'cancelled', 'interrupted'];
const BATCH_STATES: CastBatchState[] = ['queued', 'running', ...ENDED];
const IMAGE_STATUSES: CastImageStatus[] = ['pending', 'submitted', 'done', 'failed', 'refused', 'abandoned', 'not-sent'];
const prov = (over: Partial<NonNullable<CastImage['provenance']>>) => ({ ...makeCastImage().provenance, ...over });
const AMBIGUOUS = { kind: 'ambiguous', message: 'no answer' };
const rejected = (over: Partial<CastImage> = {}) => makeCastImage({ status: 'failed', provenance: prov({ submits: 0, requestId: null }), error: { kind: 'validation', message: 'image_size is invalid' }, ...over });

describe('tileStateOf', () => {
  const settled: Partial<Record<CastImageStatus, TileState>> = { done: 'done', refused: 'refused', failed: 'failed', abandoned: 'unknown' };
  it.each(IMAGE_STATUSES.flatMap((status) => BATCH_STATES.map((state) => [status, state] as const)))('%s in a %s batch', (status, state) => {
    const expected = status === 'not-sent' ? (state === 'cancelled' ? 'cancelled' : 'stopped')
      : settled[status] ?? (state === 'queued' ? 'queued' : state === 'running' ? 'drawing' : 'unknown');
    expect(tileStateOf(makeCastImage({ status, error: null }), makeCastBatch({ state }))).toBe(expected);
  });

  it('a failure nobody can be sure of is never offered as one', () => {
    for (const state of BATCH_STATES) expect(tileStateOf(makeCastImage({ status: 'failed', error: AMBIGUOUS }), makeCastBatch({ state }))).toBe('unknown');
    for (const kind of ['validation', 'transient', 'download', 'unknown']) {
      expect(tileStateOf(makeCastImage({ status: 'failed', error: { kind, message: 'm' } }), makeCastBatch({ state: 'failed' })), kind).toBe('failed');
    }
  });

  it('work whose batch the draft does not list has no one left working on it', () => {
    expect(tileStateOf(makeCastImage({ status: 'submitted' }), undefined)).toBe('unknown');
    expect(tileStateOf(makeCastImage({ status: 'done' }), undefined)).toBe('done');
  });
});

describe('canCheck', () => {
  it.each(IMAGE_STATUSES)('%s', (status) => {
    expect(canCheck(makeCastImage({ status, provenance: prov({ requestId: 'req_1' }) }))).toBe(status === 'abandoned');
    expect(canCheck(makeCastImage({ status, provenance: prov({ requestId: null }) })), 'nothing to ask about').toBe(false);
    expect(canCheck(makeCastImage({ status, provenance: null }))).toBe(false);
  });
});

describe('tileCost', () => {
  const [done, queued] = [makeCastBatch(), makeCastBatch({ state: 'queued' })];
  it('is the receipt, else the estimate, else unpriced', () => {
    expect(tileCost(makeCastImage({ provenance: prov({ billedUsd: 0.0527 }) }), done)).toBe('$0.05 billed');
    expect(tileCost(makeCastImage(), done)).toBe('≈ $0.053');
    expect(tileCost(makeCastImage({ provenance: prov({ estUsd: null }) }), done)).toBe('unpriced');
  });
  it('never rounds a receipt down to nothing', () => {
    expect(tileCost(makeCastImage({ provenance: prov({ billedUsd: 0.003 }) }), done)).toBe('$0.003 billed');
    expect(tileCost(makeCastImage({ provenance: prov({ billedUsd: 0 }) }), done)).toBe('$0.00 billed');
  });
  it('says what is about to be paid, and nothing for what never was', () => {
    expect(tileCost(makeCastImage({ status: 'pending' }), queued)).toBe('≈ $0.053');
    expect(tileCost(makeCastImage({ status: 'not-sent' }), makeCastBatch({ state: 'cancelled' }))).toBeNull();
    expect(tileCost(rejected(), done)).toBeNull();
    expect(tileCost(makeCastImage({ status: 'refused' }), done), 'it may still bill').toBe('≈ $0.053');
  });
});

describe('retryBody', () => {
  const child = rejected({ parentId: 'i002' });
  it('asks for one more of the same', () => {
    expect(retryBody(rejected(), makeCastBatch({ kind: 'looks' }))).toEqual({ kind: 'looks', count: 1 });
    expect(retryBody(child, makeCastBatch({ kind: 'more', parentId: 'i002' }))).toEqual({ kind: 'more', imageId: 'i002', count: 1 });
    expect(retryBody(child, makeCastBatch({ kind: 'edit', parentId: 'i002', instruction: 'add glasses' }))).toEqual({ kind: 'edit', imageId: 'i002', instruction: 'add glasses' });
  });
  it('can request another clean front or restyle only with a known source and appropriate style', () => {
    const image = { ...child, role: 'edit' as const };
    const clean = makeCastBatch({ kind: 'edit', parentId: image.parentId, instruction: null });
    const restyle = makeCastBatch({ kind: 'restyle', parentId: image.parentId });
    expect(retryBody(image, clean)).toEqual({ kind: 'edit', imageId: image.parentId, preset: 'clean-front' });
    expect(retryBody(image, { ...clean, parentId: 'i009' })).toBeNull();
    expect(lookBatches(makeCastDraft({ images: [image], batches: [restyle] }))[0]!.tiles[0]!.retry)
      .toEqual({ kind: 'restyle', imageId: image.parentId });
    expect(lookBatches(makeCastDraft({
      images: [image], batches: [restyle], brief: { name: 'Bea', description: 'A baker', look: '', style: null },
    }))[0]!.tiles[0]!.retry).toBeNull();
  });
  it('is none where the order cannot be made again', () => {
    expect(retryBody(rejected(), makeCastBatch({ kind: 'more' })), 'no parent').toBeNull();
    expect(retryBody(child, makeCastBatch({ kind: 'edit', instruction: null }))).toBeNull();
    expect(retryBody(child, makeCastBatch({ kind: 'restyle' }))).toBeNull();
    expect(retryBody(child, undefined)).toBeNull();
  });
});

describe('the words', () => {
  it('a refusal keeps the provider\'s own reason, and no JSON', () => {
    const wrapped = (detail: string) => `fal m/t2i: the generated image was flagged by content moderation as sensitive (content_policy_violation) — often a false positive on a benign description. [${detail}]`;
    expect(refusalReason('content_policy_violation: violence')).toBe('violence');
    expect(refusalReason(wrapped('the result holds no image'))).toBe('the result holds no image');
    expect(refusalReason(wrapped('fal job req_1 on m/t2i: HTTP 422 on the result request: [{"loc":["body"],"msg":"Output image has sensitive content.","type":"x"}]'))).toBe('Output image has sensitive content');
    expect(refusalReason(wrapped('fal job req_1 on m/t2i: HTTP 422 on the result request: [{"loc":["body"],"msg":"Output image has sensi')), 'the engine keeps the start of an answer').toBe('Output image has sensi…');
    expect(refusalReason(wrapped('HTTP 422: {"detail":[{"loc":["body","generated_im')), 'better none than half an answer').toBeNull();
    expect(refusalReason('content_policy_violation')).toBeNull();
    expect(refusalReason(null)).toBeNull();
  });

  // As the two transports word a refusal (src/lib/fal.js, segmind.js), at the length a real one has.
  const JOB = '764cabcf-b745-4b3e-ae38-1200304cf45b';
  const T2I = 'openai/gpt-image-2.6/sunburst/text-to-image';
  const SLUG = 'gpt-image-2.6-sunburst';
  const FLAGGED = JSON.stringify([{ loc: ['body', 'generated_image'], msg: 'Output image has sensitive content.', type: 'content_policy_violation' }]);
  it.each([
    ['the image, on fal', 'fal', T2I, `fal job ${JOB} on ${T2I}: HTTP 422 on the result request: ${FLAGGED}`],
    ['the prompt, on fal', 'fal', T2I, `fal ${T2I}: the request was rejected (HTTP 422): ${FLAGGED}`],
    ['the image, on Segmind', 'Segmind', SLUG, `Segmind job ${JOB} on ${SLUG} FAILED: ${FLAGGED}`],
    ['the image, on Segmind, in plain text', 'Segmind', SLUG, `Segmind job ${JOB} on ${SLUG} FAILED: Output image has sensitive content.`],
  ])('the provider\'s sentence arrives whole behind a real job id: %s', (_what, provider, target, answer) => {
    const message: string = imageContentPolicyError(new Error(answer), target, provider).message;
    expect(refusalReason(message)).toBe('Output image has sensitive content');
    expect(refusalReason(message.slice(0, -1)), 'a message whose end was cut off still holds it').toBe('Output image has sensitive content');
  });

  it('a long reason is cut to what a tile holds', () => {
    const reason = refusalReason(imageContentPolicyError(new Error(`Segmind job ${JOB} on ${SLUG} FAILED: ${'on and on '.repeat(30)}`), SLUG, 'Segmind').message)!;
    expect(reason).toMatch(/^on and on .*…$/);
    expect(reason.length).toBeLessThanOrEqual(81);
  });

  it('a refusal says who refused, why if that is known, and that it may still bill', () => {
    const refused = (message: string) => refusalCopy(makeCastImage({ status: 'refused', error: { kind: 'refused', message } }), 'Nano Banana 3', 'Segmind');
    expect(refused('content_policy_violation: violence')).toBe("Nano Banana 3 on Segmind refused this image — reason: violence. It may still bill — the provider doesn't say.");
    expect(refused('HTTP 422: {"msg":"Output image has sensi')).toBe("Nano Banana 3 on Segmind refused this image — reason: Output image has sensi… It may still bill — the provider doesn't say.");
    expect(refused('')).toBe("Nano Banana 3 on Segmind refused this image. It may still bill — the provider doesn't say.");
  });

  it('a failure says "rejected" only of a request the provider turned down', () => {
    expect(failureCopy(rejected(), 'fal.ai')).toBe('fal.ai rejected this request — image_size is invalid. We never retry on our own.');
    expect(failureCopy(rejected({ error: { kind: 'validation', message: 'fal m/edit: the request was rejected (HTTP 422): image_size is invalid.' } }), 'fal.ai'))
      .toBe('fal.ai rejected this request — HTTP 422: image_size is invalid. We never retry on our own.');
    expect(failureCopy(rejected({ error: { kind: 'transient', message: 'Not queued — connect ECONNREFUSED' } }), 'fal.ai'))
      .toBe('Not queued — connect ECONNREFUSED. Nothing was billed. We never retry on our own.');
    const taken = makeCastImage({ status: 'failed', error: { kind: 'download', message: 'the file is not an image' } });
    expect(failureCopy(taken, 'fal.ai')).toBe('fal.ai could not finish this image — the file is not an image. It may still have been billed. We never retry on our own.');
  });

  it('a failure of a job says what the provider said of it, not which job it was', () => {
    const failed = (message: string, provider: string) => failureCopy(makeCastImage({ status: 'failed', error: { kind: 'validation', message } }), provider);
    expect(failed(`fal job ${JOB} on ${T2I}: HTTP 422 on the result request: [{"loc":["body"],"msg":"The model did not generate an image.","type":"no_media_generated"}]`, 'fal.ai'))
      .toBe('fal.ai could not finish this image — The model did not generate an image. It may still have been billed. We never retry on our own.');
    expect(failed(`Segmind job ${JOB} on ${SLUG} FAILED: the reference image could not be read`, 'Segmind'))
      .toBe('Segmind could not finish this image — the reference image could not be read. It may still have been billed. We never retry on our own.');
    expect(failed(`fal job ${JOB} on ${T2I} ended FAILED: out of memory`, 'fal.ai'))
      .toBe('fal.ai could not finish this image — out of memory. It may still have been billed. We never retry on our own.');
  });

  it('an image that was never sent says why it was not', () => {
    const image = makeCastImage({ status: 'not-sent' });
    expect(unsentCopy(image, makeCastBatch({ state: 'cancelled' }))).toBe('Cancelled before sending — nothing billed.');
    expect(unsentCopy(image, makeCastBatch({ state: 'interrupted' }))).toBe('Stopped before sending — nothing billed.');
    expect(unsentCopy(image, makeCastBatch({ state: 'failed' }))).toBe('Stopped before sending — nothing billed.');
    const said = { kind: 'unknown', message: 'Not sent: the disk is full (no charge).' };
    expect(unsentCopy({ ...image, error: said }, makeCastBatch({ state: 'failed' }))).toBe(said.message);
  });

  it('a model is named with its provider; one this build does not know, as it is', () => {
    expect(modelNames('nano-banana-3@segmind')).toEqual({ model: 'Nano Banana 3', provider: 'Segmind' });
    expect(modelNames('custom@fal', { family: 'gpt-image', t2i: 'my/endpoint', edit: null }).provider).toBe('fal.ai');
    expect(modelNames('painter-9@moon')).toEqual({ model: 'painter-9@moon', provider: null });
  });
});

// ── Batches ─────────────────────────────────────────────────────────────────────────────────────
const inBatch = (batchId: string, ids: string[], over: Partial<CastImage> = {}) => ids.map((id) => makeCastImage({ id, batchId, ...over }));
const draftOf = (batches: Partial<CastBatch>[], images: CastImage[], over: Partial<CastDraft> = {}) => makeCastDraft({
  images, batches: batches.map((b) => makeCastBatch({ imageIds: images.filter((i) => i.batchId === b.id).map((i) => i.id), ...b })), ...over,
});

describe('uploaded looks', () => {
  const original = makeCastImage({ batchId: null, role: 'upload', provenance: { source: 'upload', submits: 0 } });
  const result = makeCastImage({ id: 'i002', role: 'edit', parentId: 'i001' });
  const batch = makeCastBatch({ kind: 'edit', parentId: 'i001', imageIds: ['i002'] });

  it('keeps the original as a selectable look without making it a paid batch or assigning a style', () => {
    const batches = lookBatches(makeCastDraft({ images: [original, result], batches: [batch] }));
    expect(batches).toHaveLength(2);
    expect(batches[0]).toMatchObject({ title: 'Your image', batch: undefined, cost: 'nothing billed', tiles: [
      { id: 'i001', usable: true, label: 'Look 1, your image', style: null, cost: null },
    ] });
    expect(batches[1]).toMatchObject({ id: 'b001', number: 1, tiles: [{ id: 'i002', label: 'Look 2, 3D animated, batch 1' }] });
  });

  it('identifies a retained original separately from a prepared local copy', () => {
    const copy = { ...original, id: 'i002', provenance: { ...original.provenance, originalId: original.id } };
    const batches = lookBatches(makeCastDraft({ images: [original, copy], batches: [] }));
    expect(batches.map((b) => b.tiles[0]!.label)).toEqual(['Look 1, your original', 'Look 2, prepared image']);
    expect(batches.every((b) => b.tiles[0]!.usable && !b.tiles[0]!.cost)).toBe(true);
  });
  it('shows a later upload last, without moving the earlier upload or counting per-slot files as looks', () => {
    const later = { ...original, id: 'i003' };
    const side = { ...original, id: 'i004', role: 'view' as const, view: 'profile' as const };
    const batches = lookBatches(makeCastDraft({ images: [original, result, later, side], batches: [batch] }));
    expect(batches.map((b) => b.tiles.map((t) => t.id))).toEqual([['i001'], ['i002'], ['i003']]);
    expect(currentBatchIds(batches)).toEqual([batches[2]!.id]);
  });

  it('uses the same receipts for Studio history as the creator', () => {
    expect(costOf([original], undefined)).toBe('nothing billed');
    expect(costOf([result], batch)).toBe(lookBatches(makeCastDraft({ images: [result], batches: [batch] }))[0]!.cost);
  });
});

describe('lookBatches', () => {
  const draft = draftOf(
    [{ id: 'b001' }, { id: 'b002', kind: 'views', parentId: 'i002' }, { id: 'b003', kind: 'more', parentId: 'i002' }, { id: 'b004', kind: 'edit', parentId: 'i005', instruction: 'add glasses' }, { id: 'b005', kind: 'retrieve', imageIds: ['i006'] }],
    [...inBatch('b001', ['i001', 'i002']), ...inBatch('b002', ['i003', 'i004'], { role: 'view', view: 'profile' }), ...inBatch('b003', ['i005']), ...inBatch('b003', ['i006'], { status: 'abandoned' }), ...inBatch('b004', ['i007'], { role: 'edit' })],
  );

  it('are numbered among the looks and named for what was asked; views and checks are not batches of looks', () => {
    expect(lookBatches(draft).map((b) => [b.id, b.number, b.title, b.tiles.map((t) => t.name)])).toEqual([
      ['b001', 1, '2 looks', ['Look 1', 'Look 2']],
      ['b003', 2, 'More like look 2 · 2 images', ['Look 3', 'Look 4']],
      ['b004', 3, 'Change to look 3 · 1 image', ['Look 5']],
    ]);
  });

  it('a check is told apart from an answer', () => {
    const waiting = (state: CastBatchState) => lookBatches({ ...draft, batches: draft.batches.map((b) => (b.kind === 'retrieve' ? { ...b, state } : b)) })[1]!.tiles[1]!;
    expect(waiting('running')).toMatchObject({ state: 'unknown', canCheck: true, checking: true, checked: false });
    expect(waiting('failed')).toMatchObject({ state: 'unknown', canCheck: true, checking: false, checked: true });
    expect(lookBatches(draft)[0]!.tiles[0]).toMatchObject({ checking: false, checked: false });
  });

  it('only a check that asked the provider, and ended, has an answer to tell', () => {
    const { startedAt } = makeCastBatch();
    const answered = (...checks: Partial<CastBatch>[]) => checksOn({ batches: checks.map((c, k) => makeCastBatch({ id: `b00${k + 5}`, kind: 'retrieve', imageIds: ['i006'], ...c })) }, 'i006').answered;
    for (const state of ['done', 'partial', 'failed'] as const) expect(answered({ state, startedAt }), state).toBe(true);
    for (const state of ['queued', 'running', 'cancelled', 'interrupted'] as const) expect(answered({ state, startedAt }), state).toBe(false);
    expect(answered({ state: 'failed', startedAt: null }), 'it never began: the provider was not asked').toBe(false);
    expect(answered({ state: 'cancelled', startedAt: null })).toBe(false);
    expect(answered({ state: 'failed', startedAt }, { state: 'cancelled', startedAt }), 'an answer is not taken back by a later check').toBe(true);
    expect(answered({ state: 'done', startedAt, imageIds: ['i009'] }), 'nor one about another image').toBe(false);
  });

  it('cost what their tiles do: receipts and estimates apart, and only what was sent', () => {
    const cost = (images: CastImage[], state: CastBatchState = 'done') => lookBatches(draftOf([{ id: 'b001', state }], images))[0]!.cost;
    expect(cost(inBatch('b001', ['i001', 'i002', 'i003', 'i004']))).toBe('≈ $0.21');
    expect(cost([...inBatch('b001', ['i001']), ...inBatch('b001', ['i002'], { provenance: prov({ billedUsd: 0.06 }) })])).toBe('$0.06 billed + ≈ $0.05 est.');
    expect(cost([...inBatch('b001', ['i001']), rejected({ id: 'i002' })])).toBe('≈ $0.05');
    expect(cost(inBatch('b001', ['i001'], { provenance: prov({ estUsd: null }) }))).toBe('unpriced images');
    expect(cost(inBatch('b001', ['i001', 'i002'], { status: 'pending', provenance: prov({ submits: 0 }) }), 'queued'), 'what it will come to').toBe('≈ $0.11');
    expect(cost(inBatch('b001', ['i001', 'i002'], { status: 'not-sent', provenance: prov({ submits: 0 }) }), 'cancelled')).toBe('nothing billed');
  });

  it('a look keeps the style it was asked for in, whatever the draft is set to now', () => {
    const brief = { name: 'Bea', description: 'A baker', look: '', style: 'comic' };
    const asked = (prompt: string) => lookBatches(makeCastDraft({ brief, images: [makeCastImage({ prompt })] }))[0]!.tiles[0]!;
    for (const { id, label } of STYLE_PRESETS) {
      for (const write of [heroPrompt, variationPrompt] as ((of: object) => string)[]) {
        expect(asked(write({ brief, style: styleById(id) })).label).toBe(`Look 1, ${label}, batch 1`);
      }
    }
    expect(asked('a prompt from somewhere else'), 'no style rather than a wrong one').toMatchObject({ style: null, label: 'Look 1, batch 1' });
  });

  it('only an image that can be shown can be chosen', () => {
    const tiles = lookBatches(makeCastDraft({ images: [makeCastImage({ id: 'i001' }), makeCastImage({ id: 'i002', url: null }), rejected({ id: 'i003' })] }))[0]!.tiles;
    expect(tiles.map((t) => t.usable)).toEqual([true, false, false]);
  });
});

describe('currentBatchIds', () => {
  const of = (...states: CastBatchState[]) => currentBatchIds(lookBatches(draftOf(
    states.map((state, k) => ({ id: `b00${k + 1}`, state })),
    states.flatMap((state, k) => inBatch(`b00${k + 1}`, [`i00${k + 1}`], { status: state === 'cancelled' ? 'not-sent' : state === 'queued' ? 'pending' : 'done' })),
  )));
  it('are what is being drawn and the last batch that came to something', () => {
    expect(of('done', 'partial')).toEqual(['b002']);
    expect(of('done', 'partial', 'running', 'queued')).toEqual(['b002', 'b003', 'b004']);
    expect(of('done', 'cancelled'), 'one that was called off before it was sent has nothing to show').toEqual(['b001']);
    expect(of('cancelled')).toEqual([]);
  });
  it('a batch that was stopped, not called off, still says so', () => {
    const [b] = lookBatches(draftOf([{ id: 'b001', state: 'interrupted' }], inBatch('b001', ['i001'], { status: 'not-sent' })));
    expect(isCalledOff(b!)).toBe(false);
    expect(currentBatchIds([b!])).toEqual(['b001']);
  });
});

describe('newsOf', () => {
  const ids = ['i001', 'i002', 'i003', 'i004'];
  const stage = (state: CastBatchState, statuses: CastImageStatus[]) => draftOf([{ id: 'b001', state }], ids.map((id, k) => makeCastImage({ id, status: statuses[k]!, error: null })));
  const drawing = stage('running', ['submitted', 'submitted', 'submitted', 'submitted']);
  const none = makeCastDraft({ images: [], batches: [] });

  it('an order taken', () => {
    expect(newsOf(none, drawing)).toEqual({ said: 'Generating 4 looks.', arrival: null });
    expect(newsOf(null, drawing).said, 'the page that opens on one').toBe('Generating 4 looks.');
    expect(newsOf(null, stage('done', ['done', 'done', 'done', 'done'])), 'old news').toEqual({ said: null, arrival: null });
  });

  it('an image that came in, by its name and the count', () => {
    const two = stage('running', ['submitted', 'done', 'submitted', 'submitted']);
    expect(newsOf(drawing, two)).toEqual({ said: null, arrival: 'Look 2 ready — 1 of 4.' });
    expect(newsOf(two, stage('running', ['submitted', 'done', 'submitted', 'done'])).arrival).toBe('Look 4 ready — 2 of 4.');
    expect(newsOf(two, two)).toEqual({ said: null, arrival: null });
  });

  it('a batch that ended, with what is missing and what may have been billed', () => {
    expect(newsOf(drawing, stage('partial', ['done', 'done', 'refused', 'done'])).said).toBe('3 of 4 looks ready — 1 refused. Pick one to continue.');
    expect(newsOf(drawing, stage('partial', ['done', 'abandoned', 'failed', 'refused'])).said)
      .toBe("1 of 4 looks ready — 1 refused, 1 failed. Look 2's outcome is unknown — it may have been billed. Pick one to continue.");
    expect(newsOf(drawing, stage('cancelled', ['not-sent', 'not-sent', 'not-sent', 'not-sent'])).said).toBe('Cancelled before sending — nothing billed.');
    expect(newsOf(none, stage('done', ['done', 'done', 'done', 'done'])).said, 'one that began and ended between two reads').toBe('4 of 4 looks ready. Pick one to continue.');
  });

  it('a profile being drafted, and how that ended', () => {
    const at = (profile: Partial<CastDraft['profile']>) => makeCastDraft({ images: [], batches: [], profile: { ...none.profile, ...profile } });
    const [queued, running] = [at({ state: 'queued' }), at({ state: 'running' })];
    expect(newsOf(none, queued).said).toBe('The profile is being drafted.');
    expect(newsOf(queued, running).said).toBeNull();
    expect(newsOf(running, at({ state: 'ready' })).said).toBe('The profile is drafted.');
    expect(newsOf(running, at({ state: 'failed', error: 'no answer' })).said).toBe('The profile was not drafted.');
    expect(newsOf(running, at({ state: 'edited', error: 'no answer' })).said, 'the text it would have replaced is still there').toBe('The profile was not drafted.');
    expect(newsOf(null, at({ state: 'ready' })).said, 'old news').toBeNull();
    expect(newsOf(none, at({ state: 'edited' })).said, 'the person\'s own typing').toBeNull();
  });

  it('views are spoken of as views, by what each one shows', () => {
    const at = (state: CastBatchState, statuses: CastImageStatus[]) => draftOf([{ id: 'b001' }, { id: 'b002', kind: 'views' }].map((b, k) => (k ? { ...b, state } : b)) as Partial<CastBatch>[], [
      ...inBatch('b001', ['i001']),
      ...(['three-quarter', 'profile'] as const).map((view, k) => makeCastImage({ id: `i00${k + 2}`, batchId: 'b002', role: 'view', view, status: statuses[k]!, error: null })),
    ]);
    const began = at('running', ['submitted', 'submitted']);
    expect(newsOf(stage('done', ['done', 'done', 'done', 'done']), began).said).toBe('Generating 2 views.');
    expect(newsOf(began, at('running', ['submitted', 'done'])).arrival).toBe('Profile view ready — 1 of 2.');
    expect(newsOf(began, at('partial', ['done', 'abandoned'])).said).toBe("1 of 2 views ready. Profile view's outcome is unknown — it may have been billed.");
    expect(newsOf(began, at('cancelled', ['not-sent', 'not-sent'])).said).toBe('Cancelled before sending — nothing billed.');
  });

  it('a check that brought the image', () => {
    expect(newsOf(stage('partial', ['done', 'abandoned', 'done', 'done']), stage('partial', ['done', 'done', 'done', 'done'])).arrival).toBe('Look 2 ready — 4 of 4.');
  });
});

it('explicit style information wins over a misleading prompt or newer draft setting', () => {
  const draft = makeCastDraft();
  const face = draft.images[0]!;
  face.provenance = prov({ style: 'anime' });
  face.prompt = 'A legacy instruction';
  expect(lookBatches(draft)[0]!.tiles[0]!.style).toBe('Anime');
  face.provenance = prov({ style: null });
  face.prompt = null;
  expect(lookBatches(draft)[0]!.tiles[0]!.style).toBeNull();
});
