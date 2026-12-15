// Step 3 — the reference set. Every view is drawn from the CHOSEN LOOK alone, never from another view
// (a view drawn from a view drifts a little more each time), so every order this page places names
// the look as its source. The set it keeps is what a save will copy, in this order.
//
// SPEC (A3-6, ux-spec §3.3, §5.1):
//   · Front is the chosen look ('Sent as the face'); Three-quarter, Profile and Full body start empty
//   · 'Generate 3 views' (≈ $0.15) with the mixed formula line orders
//     {kind:'views', heroId:<look>, views:[three-quarter, profile, full-body]}
//   · 'Redraw' on a slot is a one-item views batch from the look (≈ $0.05 square, ≈ $0.04 portrait)
//   · 'Remove from set' saves the selection without it and deletes nothing
//   · views drawn from an earlier look say so ('From an earlier look') and are offered again:
//     'Redraw 3 views from the new look'
//   · 'Add a view' offers Expression, Back and Custom, up to 7 images; then it is 'Full'
//   · several takes of a view: 'take 2 of 2', with 'Previous take' / 'Next take' buttons that change
//     the saved selection
//   · 'Next: profile' stays open while views are being drawn
//   · a view the person paid for JOINS THE SET by itself when it is done (the server never adds one:
//     only PUT …/selection does, and only images in the set are saved) — the newest view per slot drawn
//     from the chosen look, in send order, with one PUT and no click, whatever step is open and after
//     coming back to the draft; a redraw's new take takes its slot; a view the person took out of the
//     set is never put back by itself
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CastDraft, CastImage, CastViewId } from '../../../shared/api-types';
import { http, HttpResponse, server } from '../test/msw';
import { CAST_DRAFT_ID as D, makeCastBatch, makeCastDraft, makeCastImage } from '../test/fixtures';
import { MockEventSource } from '../test/mock-event-source';
import { armBatches, orderedBody, ordersIn, quotesItself, recordRequests, requestsTo } from '../test/cast';
import { textWith, wholeText } from '../test/text';
import { PAID_CONFIRMED, installStorage } from '../test/storage';
import { focusedOnStep, pricedButton, railButton, renderCreator } from '../test/creator';

const HERO = 'i002';
const LOOKS = [makeCastImage({ id: 'i001' }), makeCastImage({ id: HERO })];
const view = (id: string, v: CastViewId, parentId = HERO): CastImage => makeCastImage({
  id, batchId: 'b002', role: 'view', view: v, parentId,
  provenance: { ...makeCastImage().provenance, ...(v === 'full-body' || v === 'back' ? { height: 1536, estUsd: 0.0412 } : {}) },
});
const THREE = [view('i005', 'three-quarter'), view('i006', 'profile'), view('i007', 'full-body')];
const onViews = (images: CastImage[], views: string[], over: Partial<CastDraft> = {}) => makeCastDraft({
  images: [...LOOKS, ...images],
  batches: [makeCastBatch(), makeCastBatch({ id: 'b002', kind: 'views', imageIds: images.map((i) => i.id), parentId: HERO })],
  selection: { hero: HERO, views, descriptions: {} },
  ...over,
});
/** Serve the draft and keep it in step with saved selections, as the server does. `land` is a batch
 *  finishing: the draft changes on disk and its stream says so. */
async function open(draft: CastDraft, step: 'views' | 'profile' = 'views') {
  let current = draft;
  server.use(
    http.get('/api/cast/drafts/:id', () => HttpResponse.json({ draft: current })),
    http.put('/api/cast/drafts/:id/selection', async ({ request }) => {
      const body = (await request.json()) as CastDraft['selection'];
      current = { ...current, selection: { hero: body.hero, views: body.views, descriptions: body.descriptions ?? current.selection.descriptions } };
      return HttpResponse.json({ draft: current });
    }),
  );
  localStorage.setItem(`kva-cast-step:${D}`, step);
  renderCreator(`/cast/drafts/${D}`);
  await focusedOnStep(step);
  return {
    land: (next: (d: CastDraft) => CastDraft) => act(() => {
      current = next(current);
      MockEventSource.emit(`/api/cast/drafts/${D}/events`, { type: 'batch', draftId: D, batchId: 'b002', state: 'done' });
    }),
  };
}
const slot = (name: RegExp) => screen.getByRole('button', { name });
const selections = (seen: ReturnType<typeof recordRequests>) => requestsTo(seen, 'PUT', `/api/cast/drafts/${D}/selection`).map((r) => r.json);

let restoreStorage: () => void;
beforeEach(() => { restoreStorage = installStorage(PAID_CONFIRMED); });
afterEach(() => restoreStorage());

describe('CastCreator — drawing the set', () => {
  it('the chosen look is the face, and the three missing views are ordered from it', async () => {
    const seen = recordRequests();
    armBatches();
    await open(onViews([], []));
    const face = screen.getByText(textWith('Sent as the face'));
    const list = face.closest('ul, ol, [role="list"]') as HTMLElement;
    expect(list, 'the slots are a list').not.toBeNull();
    expect([...list.querySelectorAll('img')].map((img) => img.getAttribute('src'))).toContain(LOOKS[1]!.url);
    expect(screen.getByText(textWith('Kling uses the first four per character — Front as the face. Seedance can carry more.'))).toBeInTheDocument();

    const button = await pricedButton(/^generate 3 views\b/i, '≈ $0.15');
    expect(screen.getByText(wholeText('3 views — 2 square × ≈ $0.053 + 1 portrait × ≈ $0.041 · GPT Image 2.6 Sunburst on fal.ai'))).toBeInTheDocument();
    await userEvent.click(button);
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
    expect(orderedBody(ordersIn(seen)[0]!)).toEqual({
      kind: 'views', heroId: HERO, views: [{ view: 'three-quarter' }, { view: 'profile' }, { view: 'full-body' }],
    });
    expect(quotesItself(ordersIn(seen)[0]!)).toBe(true);
  });

  it('Redraw is one view, drawn from the look — never from the view it replaces', async () => {
    const seen = recordRequests();
    armBatches();
    await open(onViews(THREE, ['i005', 'i006', 'i007']));
    expect(screen.queryByRole('button', { name: /^generate \d views?/i }), 'nothing is missing').not.toBeInTheDocument();

    await userEvent.click(slot(/^three-quarter/i));
    await userEvent.click(await pricedButton(/^redraw\b/i, '≈ $0.05'));
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
    expect(orderedBody(ordersIn(seen)[0]!)).toEqual({ kind: 'views', heroId: HERO, views: [{ view: 'three-quarter' }] });

    await userEvent.click(slot(/^full body/i));
    await userEvent.click(await pricedButton(/^redraw\b/i, '≈ $0.04'));
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(2));
    expect(orderedBody(ordersIn(seen)[1]!)).toEqual({ kind: 'views', heroId: HERO, views: [{ view: 'full-body' }] });
  });

  it('views from an earlier look are marked, and redrawn from the new one in one order', async () => {
    const seen = recordRequests();
    armBatches();
    await open(onViews([view('i005', 'three-quarter', 'i001'), view('i006', 'profile', 'i001'), view('i007', 'full-body', 'i001')], ['i005', 'i006', 'i007']));
    expect(screen.getAllByText(textWith('From an earlier look'))).toHaveLength(3);
    await userEvent.click(await pricedButton(/^redraw 3 views from the new look\b/i, '≈ $0.15'));
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
    expect(orderedBody(ordersIn(seen)[0]!)).toEqual({
      kind: 'views', heroId: HERO, views: [{ view: 'three-quarter' }, { view: 'profile' }, { view: 'full-body' }],
    });
  });

  it('an extra view is one more slot, ordered like the others; seven images is full', async () => {
    const seen = recordRequests();
    armBatches();
    await open(onViews(THREE, ['i005', 'i006', 'i007']));
    await userEvent.click(screen.getByRole('button', { name: /add a view/i }));
    await userEvent.click(screen.getByRole('button', { name: /^expression/i }));
    await userEvent.click(await pricedButton(/^generate 1 view\b/i, '≈ $0.05'));
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
    const body = orderedBody(ordersIn(seen)[0]!);
    expect(body).toMatchObject({ kind: 'views', heroId: HERO });
    expect((body as { views: { view: string }[] }).views.map((v) => v.view)).toEqual(['expression']);
  });

  it('at seven images the set is full', async () => {
    const extra = [view('i008', 'expression'), view('i009', 'back'), view('i010', 'custom')];
    await open(onViews([...THREE, ...extra], ['i005', 'i006', 'i007', 'i008', 'i009', 'i010']));
    const full = screen.getByRole('button', { name: 'Full' });
    expect(full).toBeDisabled();
    expect(full.getAttribute('title') ?? '').toMatch(/at most 7 reference images/i);
    expect(screen.queryByRole('button', { name: /^generate \d views?/i })).not.toBeInTheDocument();
  });
});

describe('CastCreator — keeping the set', () => {
  it('Remove from set keeps the image and saves the set without it', async () => {
    const seen = recordRequests();
    await open(onViews(THREE, ['i005', 'i006', 'i007']));
    await userEvent.click(slot(/^three-quarter/i));
    await userEvent.click(screen.getByRole('button', { name: /remove from set/i }));
    await waitFor(() => expect(selections(seen)).toHaveLength(1));
    expect(selections(seen)[0]).toMatchObject({ hero: HERO, views: ['i006', 'i007'] });
    expect(requestsTo(seen, 'DELETE', `/api/cast/drafts/${D}`), 'nothing is deleted').toHaveLength(0);
    await pricedButton(/^generate 1 view\b/i, '≈ $0.05');
  });

  it('another take of a view can be chosen, and the choice is what a save would copy', async () => {
    const seen = recordRequests();
    const second = view('i008', 'three-quarter');
    await open(onViews([...THREE, second], ['i008', 'i006', 'i007'], {
      batches: [makeCastBatch(), makeCastBatch({ id: 'b002', kind: 'views', imageIds: ['i005', 'i006', 'i007'], parentId: HERO }), makeCastBatch({ id: 'b003', kind: 'views', imageIds: ['i008'], parentId: HERO })],
    }));
    await userEvent.click(slot(/^three-quarter/i));
    expect(screen.getByText(textWith('take 2 of 2'))).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Previous take' }));
    await waitFor(() => expect(selections(seen)).toHaveLength(1));
    expect(selections(seen)[0]).toMatchObject({ hero: HERO, views: ['i005', 'i006', 'i007'] });
    expect(await screen.findByText(textWith('take 1 of 2'))).toBeInTheDocument();
  });

  it('the next step stays open while views are still being drawn', async () => {
    const drawing = THREE.map((v) => ({ ...v, status: 'submitted' as const, url: null }));
    await open(onViews(drawing, [], { batches: [makeCastBatch(), makeCastBatch({ id: 'b002', kind: 'views', state: 'running', imageIds: drawing.map((i) => i.id), parentId: HERO })] }));
    const next = railButton(/next: profile/i);
    expect(next).toBeEnabled();
    await userEvent.click(next);
    await focusedOnStep('profile');
  });
});

describe('CastCreator — finished views join the set', () => {
  const drawing = THREE.map((v) => ({ ...v, status: 'submitted' as const, url: null }));
  const running = () => onViews(drawing, [], {
    batches: [makeCastBatch(), makeCastBatch({ id: 'b002', kind: 'views', state: 'running', imageIds: drawing.map((i) => i.id), parentId: HERO })],
  });
  const landed = (d: CastDraft): CastDraft => ({
    ...d, images: [...LOOKS, ...THREE], batches: d.batches.map((b) => ({ ...b, state: 'done' as const })),
  });

  it('when a batch finishes, its views are saved into the set — once, in send order, with no click', async () => {
    const seen = recordRequests();
    const draft = await open(running());
    await new Promise((r) => setTimeout(r, 50));
    expect(selections(seen), 'nothing to add while they are being drawn').toHaveLength(0);
    draft.land(landed);
    await waitFor(() => expect(selections(seen)).toHaveLength(1), { timeout: 3000 });
    expect(selections(seen)[0]).toMatchObject({ hero: HERO, views: ['i005', 'i006', 'i007'] });
    await new Promise((r) => setTimeout(r, 400));
    expect(selections(seen), 'one write, not one per image or per refresh').toHaveLength(1);
    expect(ordersIn(seen)).toHaveLength(0);
  });

  it('whatever step is open — a draft left while it was drawing has its views when the person comes back', async () => {
    const seen = recordRequests();
    await open(onViews(THREE, []), 'profile');
    await waitFor(() => expect(selections(seen)).toHaveLength(1), { timeout: 3000 });
    expect(selections(seen)[0]).toMatchObject({ hero: HERO, views: ['i005', 'i006', 'i007'] });
  });

  it('a redraw takes the slot it redrew — the earlier take stays one click away', async () => {
    const seen = recordRequests();
    const draft = await open(onViews(THREE, ['i005', 'i006', 'i007']));
    await new Promise((r) => setTimeout(r, 400));
    expect(selections(seen), 'a set that already holds every view is left alone').toHaveLength(0);
    draft.land((d) => ({
      ...d, images: [...d.images, view('i008', 'three-quarter')],
      batches: [...d.batches, makeCastBatch({ id: 'b003', kind: 'views', imageIds: ['i008'], parentId: HERO })],
    }));
    await waitFor(() => expect(selections(seen)).toHaveLength(1), { timeout: 3000 });
    expect(selections(seen)[0]).toMatchObject({ hero: HERO, views: ['i008', 'i006', 'i007'] });
    await userEvent.click(slot(/^three-quarter/i));
    expect(await screen.findByText(textWith('take 2 of 2'))).toBeInTheDocument();
  });

  it('a view taken out of the set stays out, however often the draft is read again', async () => {
    const seen = recordRequests();
    const draft = await open(onViews(THREE, ['i005', 'i006', 'i007']));
    await userEvent.click(slot(/^three-quarter/i));
    await userEvent.click(screen.getByRole('button', { name: /remove from set/i }));
    await waitFor(() => expect(selections(seen)).toHaveLength(1));
    draft.land((d) => ({ ...d }));
    await new Promise((r) => setTimeout(r, 600));
    expect(selections(seen), 'never put back by itself').toHaveLength(1);
  });

  it('views drawn from an earlier look never join by themselves', async () => {
    const seen = recordRequests();
    await open(onViews([view('i005', 'three-quarter', 'i001')], []));
    await new Promise((r) => setTimeout(r, 400));
    expect(selections(seen)).toHaveLength(0);
  });
});
