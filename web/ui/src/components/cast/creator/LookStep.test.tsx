// The Look step inside its page, judged by what leaves the browser: every request is recorded at msw and
// counted. (The first claims about the step — candidates, refusals, the busy button — are in
// pages/CastCreator.look.test.tsx; here is every request it can make, and what makes it make none.)
//
// SPEC (A3-5, ux-spec §3.2, §3.7, §5, §8):
//   · only a press sends anything. An image nobody can be sure of, events, re-reads and coming back to the
//     page send nothing at all but prices
//   · Check again: one POST …/retrieve for the image's own batch, no body, never an order
//   · Try again / 4 more like this / Apply change: one order each, of exactly that body, with its own quote
//     and a token; the words of a change are priced once they rest
//   · Cancel: one POST …/cancel, no body
//   · Use this look: one PUT of the look and the set, and Views only once the draft has it. In the set, a view
//     from another look gives way to the newest one drawn from this; where there is none it stays. One of the three
//     every character starts with that is not in the set at all is put there, if it was drawn from this look
//   · 'Edit description' and 'Edit the description' land in the text, which is as it was
//   · the candidate is this browser's: it survives a reload and is nobody's choice until it is used
//   · a batch that ended while the person was away is 'New'; a saved draft takes no orders
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CastBatch, CastDraft, CastImage, CastOrderBody } from '../../../../../shared/api-types';
import { accepted, armBatches, changesIn, estimatesIn, gate, orderedBody, ordersIn, priceAt, quotesItself, recordRequests, refusal, requestsTo, selectionRoute, shop, TOKEN } from '../../../test/cast';
import { focusedOnStep, pricedButton, rail, railButton, renderCreator, stepButton } from '../../../test/creator';
import { CAST_DRAFT_ID as D, CAST_IMAGE_MODELS, makeCastBatch, makeCastDraft, makeCastEstimate, makeCastImage } from '../../../test/fixtures';
import { MockEventSource } from '../../../test/mock-event-source';
import { http, HttpResponse, server } from '../../../test/msw';
import { installStorage, PAID_CONFIRMED } from '../../../test/storage';
import { pageText, textWith } from '../../../test/text';
import { ARRIVAL_GAP_MS, LiveAnnouncer } from './LiveAnnouncer';

const PATH = `/cast/drafts/${D}`;
const DRAFT = `/api${PATH}`;
const sleep = (ms: number) => act(() => new Promise((r) => { setTimeout(r, ms); }));
const unsent = { ...makeCastImage().provenance, submits: 0, requestId: null };
const looks = (batchId: string, ids: string[], over: Partial<CastImage> = {}) => ids.map((id) => makeCastImage({ id, batchId, ...over }));
const FOUR = looks('b001', ['i001', 'i002', 'i003', 'i004']);
const draftOf = (images: CastImage[], batches: Partial<CastBatch>[], over: Partial<CastDraft> = {}) => makeCastDraft({
  images, batches: batches.map((b) => makeCastBatch({ imageIds: images.filter((i) => i.batchId === (b.id ?? 'b001')).map((i) => i.id), ...b })), ...over,
});
const fourLooks = (over: Partial<CastDraft> = {}) => draftOf(FOUR, [{}], over);

/** The draft as the server holds it. `land` changes it there, and its stream says that it moved. */
function serve(draft: CastDraft) {
  const state = { draft };
  server.use(
    http.get('/api/cast/drafts/:id', () => HttpResponse.json({ draft: state.draft })),
    selectionRoute(state),
  );
  const tell = () => act(() => { MockEventSource.emit(`${DRAFT}/events`, { type: 'batch', draftId: D, batchId: 'b001', state: 'done' }); });
  return { state, tell, land: (next: CastDraft) => { state.draft = next; tell(); } };
}
async function openLook(draft: CastDraft) {
  const served = serve(draft);
  localStorage.setItem(`kva-cast-step:${D}`, 'look');
  const page = renderCreator(PATH);
  await focusedOnStep('look');
  return { ...served, ...page };
}
const look = (n: number) => within(screen.getByRole('radiogroup', { name: 'Looks' })).getByRole('radio', { name: new RegExp(`^Look ${n},`) });
const ordered = (seen: ReturnType<typeof recordRequests>) => ordersIn(seen).map(orderedBody);
/** Two presses with no time for the page to show the first: a busy button is not what stops the second. */
const pressTwice = (button: HTMLElement) => act(() => { button.click(); button.click(); });
/** One order, of the body it was priced for, with one token. */
function boughtOnce(seen: ReturnType<typeof recordRequests>, body: object) {
  expect(ordered(seen)).toEqual([body]);
  expect(quotesItself(ordersIn(seen)[0]!), 'the quote of exactly this body').toBe(true);
  expect((ordersIn(seen)[0]!.json as CastOrderBody).clientToken).toMatch(TOKEN);
}

let restoreStorage: () => void;
beforeEach(() => { restoreStorage = installStorage(PAID_CONFIRMED); });
afterEach(() => restoreStorage());

// ── An outcome nobody knows ─────────────────────────────────────────────────────────────────────

describe('Look — an image that may have been billed', () => {
  const lost = (over: Partial<CastImage> = {}) => makeCastImage({ id: 'i005', batchId: 'b002', status: 'abandoned', error: { kind: 'transient', message: 'timed out' }, ...over });
  const withLost = (image = lost(), checks: Partial<CastBatch>[] = []) => draftOf([...FOUR, image], [{}, { id: 'b002', state: 'failed' }, ...checks.map((c) => ({ kind: 'retrieve' as const, imageIds: ['i005'], estUsd: 0, ...c }))]);
  const answerCheck = (taken = () => {}) => server.use(http.post('/api/cast/drafts/:id/batches/:bid/retrieve', () => {
    taken();
    return HttpResponse.json({ batch: makeCastBatch({ id: 'b003', kind: 'retrieve', state: 'queued', imageIds: ['i005'] }), queued: { id: 'j3', position: 0 }, estUsd: 0 }, { status: 202 });
  }));

  it('Check again asks once, for its own batch, with no body — and orders nothing', async () => {
    const seen = recordRequests();
    const { state, land } = await openLook(withLost());
    answerCheck(() => { state.draft = withLost(lost(), [{ id: 'b003', state: 'queued' }]); });
    const button = screen.getByRole('button', { name: 'Check again' });
    expect(button).not.toHaveTextContent('$');
    pressTwice(button);
    expect(await screen.findByRole('button', { name: 'Checking…' })).toBeDisabled();
    await sleep(200);
    expect(screen.getByRole('button', { name: 'Checking…' }), 'for as long as the check runs').toBeDisabled();
    land(withLost(lost(), [{ id: 'b003', state: 'failed' }]));
    expect(await screen.findByText(textWith('Still no answer from fal.ai.'))).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check again' })).toBeEnabled();
    land(withLost(lost({ status: 'done', url: '/api/media/x/i005.png', error: null }), [{ id: 'b003', state: 'done' }]));
    await waitFor(() => expect(look(5)).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /^try again/i }), 'it is there: no second one is for sale in its place').not.toBeInTheDocument();
    expect(changesIn(seen).map((r) => [r.method, r.path, r.body])).toEqual([['POST', `${DRAFT}/batches/b002/retrieve`, '']]);
  });

  it('sends nothing by itself: not for events, not for re-reads, not on coming back', async () => {
    const seen = recordRequests();
    const ambiguous = lost({ status: 'failed', provenance: { ...makeCastImage().provenance, requestId: null }, error: { kind: 'ambiguous', message: 'reset' } });
    for (const image of [lost(), ambiguous]) {
      const { tell, unmount } = await openLook(withLost(image));
      for (let n = 0; n < 3; n += 1) { tell(); await sleep(200); }
      expect(screen.getAllByText(textWith('it may have been billed'))).not.toHaveLength(0);
      expect(screen.queryByRole('button', { name: /^try again/i }), 'a second purchase is not a way to find out').not.toBeInTheDocument();
      unmount();
    }
    expect(changesIn(seen)).toEqual([]);
  });

  it('a check that could not be made is said, and can be asked for again', async () => {
    const seen = recordRequests();
    server.use(http.post('/api/cast/drafts/:id/batches/:bid/retrieve', () => refusal(409, '2 batches are already queued or running for this draft', 'wait for one to finish')));
    await openLook(withLost());
    await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't check — 2 batches are already queued or running for this draft — wait for one to finish");
    await userEvent.click(await screen.findByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(requestsTo(seen, 'POST', `${DRAFT}/batches/b002/retrieve`)).toHaveLength(2));
    expect(ordersIn(seen)).toHaveLength(0);
  });

  it('one that slipped into the history can still be fetched from there', async () => {
    const seen = recordRequests();
    answerCheck();
    await openLook(draftOf([lost({ id: 'i001', batchId: 'b001' }), ...looks('b002', ['i002'])], [{ state: 'failed' }, { id: 'b002' }]));
    expect(screen.queryByRole('button', { name: 'Check again' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /^Earlier looks/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(changesIn(seen).map((r) => r.path)).toEqual([`${DRAFT}/batches/b001/retrieve`]));
  });
});

// ── Orders ──────────────────────────────────────────────────────────────────────────────────────

describe('Look — every order', () => {
  const failed = (over: Partial<CastImage> = {}) => makeCastImage({ id: 'i005', batchId: 'b002', status: 'failed', provenance: unsent, error: { kind: 'validation', message: 'bad size' }, ...over });

  it.each([
    ['looks', {}, {}, { kind: 'looks', count: 1 }],
    ['more', { parentId: 'i002' }, { parentId: 'i002' }, { kind: 'more', imageId: 'i002', count: 1 }],
    ['edit', { parentId: 'i002' }, { parentId: 'i002', instruction: 'add glasses' }, { kind: 'edit', imageId: 'i002', instruction: 'add glasses' }],
  ] as [CastBatch['kind'], Partial<CastImage>, Partial<CastBatch>, object][])('Try again on one that failed (%s) buys one of the same', async (kind, image, batch, body) => {
    const seen = recordRequests();
    armBatches();
    await openLook(draftOf([...FOUR, failed(image)], [{}, { id: 'b002', kind, state: 'failed', ...batch }]));
    const button = await pricedButton(/^try again\b/i, '≈ $0.05');
    expect(ordersIn(seen)).toHaveLength(0);
    pressTwice(button);
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
    await sleep(600);
    boughtOnce(seen, body);
  });

  it('two failed looks, one order nobody answered: pressed at the other one it is bought once, and neither offers to repeat it', async () => {
    const seen = recordRequests();
    const { bought, order } = shop({ lost: (n) => n === 1 });
    const two = [failed(), failed({ id: 'i006' })];
    const draft = draftOf([...FOUR, ...two], [{}, { id: 'b002', state: 'failed' }]);
    const { state, tell } = await openLook(draft);
    armBatches({ order }); // taken, but the first answer is lost — and the page is not told yet
    const tile = (n: number) => within(screen.getByRole('group', { name: `Look ${n}` }));
    const tryAgain = async (n: number) => { await waitFor(() => expect(tile(n).getByRole('button', { name: /^try again/i })).toBeEnabled()); return tile(n).getByRole('button', { name: /^try again/i }); };
    await userEvent.click(await tryAgain(5));
    expect(await tile(5).findByRole('button', { name: /^retry 1 look\b/i })).toHaveTextContent('≈ $0.05');
    await userEvent.click(await tryAgain(6));
    expect(await tile(6).findByText(textWith('this click bought nothing more'))).toBeInTheDocument();
    expect(bought).toHaveLength(1);

    state.draft = { ...draft, batches: [...draft.batches, ...bought] };
    tell();
    expect(await tile(5).findByText('Your order had gone through after all — its looks are on the Look step.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^retry/i })).not.toBeInTheDocument();
    await userEvent.click(await tryAgain(5)); // now it is another one
    await waitFor(() => expect(bought).toHaveLength(2));
    const tokens = ordersIn(seen).map((r) => (r.json as CastOrderBody).clientToken);
    expect([tokens[1] === tokens[0], tokens[2] === tokens[0]]).toEqual([true, false]);
  });

  it('a price for a draft that another tab has changed is none: no button sells at it, and once this page has read the draft the new one stands beside the new words and the new model', async () => {
    const seen = recordRequests();
    const { state } = await openLook(fourLooks());
    priceAt(() => state.draft.updatedAt);
    await pricedButton(/^generate 4 more looks\b/i, '≈ $0.21');
    const { open, opened } = gate();
    server.use(http.get('/api/cast/drafts/:id', async () => { await opened; return HttpResponse.json({ draft: state.draft }); }));
    state.draft = fourLooks({ model: 'nano-banana-3@fal', brief: { ...state.draft.brief, description: 'A day-shift baker' }, updatedAt: '2026-12-12T11:00:00.000Z' });
    armBatches({ estimate: (_n, body) => HttpResponse.json(makeCastEstimate(body, { model: 'nano-banana-3@fal', estUsd: 0.0828, perImage: [0.0414, 0.0414] })) });
    const reads = () => requestsTo(seen, 'GET', DRAFT).length;
    const before = reads();
    await userEvent.click(screen.getByRole('button', { name: 'Options' }));
    await userEvent.click(screen.getByRole('radio', { name: '2' })); // …and nobody has told this page

    await waitFor(() => expect(reads(), 'it goes to read the draft').toBe(before + 1));
    const button = screen.getByRole('button', { name: /^generate 2 more looks\b/i });
    await sleep(400);
    expect(button).toBeDisabled();
    expect(button).toHaveTextContent('≈ $…');
    expect(screen.queryByText(textWith('2 looks ×')), 'nor is it told how a price is made up').not.toBeInTheDocument();
    fireEvent.click(button);

    open();
    await pricedButton(/^generate 2 more looks\b/i, '≈ $0.08');
    expect(screen.getByText(textWith('2 looks × ≈ $0.041 · Nano Banana 3 on fal.ai'))).toBeInTheDocument();
    expect(screen.getByText('A day-shift baker')).toBeInTheDocument();
    expect(reads()).toBe(before + 1);
    expect(changesIn(seen), 'ZERO orders').toEqual([]);
  });

  it('an order nobody answered for is repeated as what it was: Retry says what it buys and for how much, whatever the button beside it is for by now', async () => {
    const seen = recordRequests();
    armBatches({ order: (n, body) => (n === 1 ? HttpResponse.error() : accepted(body)) });
    await openLook(fourLooks());
    await userEvent.click(await pricedButton(/^generate 4 more looks\b/i, '≈ $0.21'));
    expect(await screen.findByText(textWith('if the first one arrived, nothing is bought twice'))).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Options' }));
    await userEvent.click(screen.getByRole('radio', { name: '1' }));
    await pricedButton(/^generate 1 more look\b/i, '≈ $0.05');
    await userEvent.click(await pricedButton(/^retry 4 looks\b/i, '≈ $0.21'));
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(2));
    expect(ordersIn(seen)[1]!.json, 'the same body, quote and key').toEqual(ordersIn(seen)[0]!.json);
    expect(ordered(seen)[1]).toEqual({ kind: 'looks', count: 4 });
  });

  it('… and one without a rate says that, never $0', async () => {
    armBatches({ estimate: (_n, body) => HttpResponse.json(makeCastEstimate(body, { estUsd: null, unknownPrice: true, perImage: [null] })), order: () => HttpResponse.error() });
    await openLook(fourLooks());
    await userEvent.click(await pricedButton(/^generate 4 more looks\b/i, 'rate not on file'));
    await pricedButton(/^retry 4 looks\b/i, 'rate not on file');
    expect(pageText()).not.toContain('$0.00');
  });

  for (const older of ['read', 'stream snapshot'] as const) {
    it(`a late ${older} cannot show a different endpoint from the one that is about to be bought`, async () => {
      const first = fourLooks();
      const queryKey = ['cast-draft', D];
      const custom = { provider: 'fal', family: 'gpt-image', t2i: 'studio/catalog', edit: null };
      const saved = { ...first, model: 'custom@fal', custom: { ...custom, t2i: 'studio/saved' }, updatedAt: '2026-12-12T12:00:00.000Z' };
      const seen = recordRequests();
      let current = first;
      server.use(
        http.get('/api/cast/image-models', () => HttpResponse.json({
          ...CAST_IMAGE_MODELS,
          custom: { ...custom, ready: true, error: null, models: [{ id: saved.model, provider: 'fal', providerLabel: 'fal.ai', prices: null, available: true }] },
        })),
        http.patch('/api/cast/drafts/:id', () => {
          current = saved;
          return HttpResponse.json({ draft: current });
        }),
      );
      armBatches({ estimate: (_n, body) => HttpResponse.json(makeCastEstimate(body, {
        model: current.model, updatedAt: current.updatedAt,
        ...(current.custom ? { unknownPrice: true, estUsd: null, perImage: [null], quote: 'b'.repeat(64) } : {}),
      })) });
      const { client } = await openLook(first);
      await pricedButton(/^generate 4 more looks/i, '≈ $0.21');
      const { open, opened } = gate();
      const began = gate();
      server.use(http.get('/api/cast/drafts/:id', async () => {
        const draft = current;
        began.open();
        await opened;
        return HttpResponse.json({ draft });
      }));
      const stale = older === 'read' ? client.invalidateQueries({ queryKey }) : null;
      if (stale) await began.opened;
      await userEvent.click(screen.getByRole('button', { name: 'Options' }));
      await userEvent.click(screen.getByRole('radio', { name: /custom model/i }));
      const button = await pricedButton(/^generate 4 more looks/i, 'rate not on file');
      expect(rail()).toHaveTextContent('Custom model (studio/saved)');
      await act(async () => {
        open();
        if (stale) await stale;
        else MockEventSource.emit(`${DRAFT}/events`, { type: 'snapshot', draft: first });
      });
      await sleep(50);
      expect(rail()).toHaveTextContent('Custom model (studio/saved)');
      expect(pageText()).not.toContain('studio/catalog');
      await userEvent.click(button);
      await waitFor(() => expect(ordersIn(seen).map((r) => (r.json as CastOrderBody).quote)).toEqual(['b'.repeat(64)]));
    });
  }

  it('a custom model uses the saved endpoint everywhere, including Options, until the person switches away', async () => {
    const custom = (t2i: string) => ({ family: 'gpt-image', t2i, edit: null });
    server.use(http.get('/api/cast/image-models', () => HttpResponse.json({
      ...CAST_IMAGE_MODELS, custom: { ...custom('new-model'), ready: true, error: null, models: [{ id: 'custom@fal', provider: 'fal', providerLabel: 'fal.ai', prices: null, available: true }] },
    })));
    armBatches({ estimate: (_n, body) => HttpResponse.json(makeCastEstimate(body, { model: 'custom@fal', estUsd: null, unknownPrice: true, perImage: [null] })) });
    const made = { provenance: { ...makeCastImage().provenance, model: 'custom@fal', estUsd: null, target: 'old-model' } };
    const refused = makeCastImage({ id: 'i002', status: 'refused', error: { kind: 'refused', message: 'content_policy_violation: violence' }, ...made });
    const { state } = await openLook(draftOf([makeCastImage(made), refused], [{ state: 'partial', model: 'custom@fal' }], { model: 'custom@fal', custom: { provider: 'fal', ...custom('old-model') } }));
    await pricedButton(/^generate 4 more looks\b/i, 'rate not on file');
    expect(screen.getByText(textWith("there's no per-image rate on file for Custom model (old-model) on fal.ai"))).toBeInTheDocument();
    expect(rail()).toHaveTextContent('Custom model (old-model) on fal.ai');
    expect(screen.getByText(textWith('Custom model (old-model) on fal.ai refused this image — reason: violence.'))).toBeInTheDocument();
    expect(pageText()).not.toContain('new-model');
    await userEvent.click(screen.getByRole('button', { name: 'Options' }));
    expect(screen.getByRole('radio', { name: /custom model/i })).toHaveTextContent('Custom model (old-model)');
    server.use(http.patch('/api/cast/drafts/:id', () => {
      state.draft = { ...state.draft, model: 'nano-banana-3@fal', custom: null, updatedAt: '2026-12-12T11:00:00.000Z' };
      return HttpResponse.json({ draft: state.draft });
    }));
    priceAt(() => state.draft.updatedAt);
    armBatches({ estimate: (_n, body) => HttpResponse.json(makeCastEstimate(body, { model: state.draft.model })) });
    await userEvent.click(screen.getByRole('radio', { name: /nano banana 3/i }));
    await waitFor(() => expect(state.draft.model).toBe('nano-banana-3@fal'));
    expect(screen.getByRole('radio', { name: /custom model/i })).toHaveTextContent('Custom model (new-model)');
  });

  it('a custom edit names its own endpoint beside the price, and new looks name the text endpoint', async () => {
    const model = 'custom@fal';
    const custom = { provider: 'fal', family: 'gpt-image', t2i: 'studio/create', edit: 'other/stylize' };
    armBatches({ estimate: (_n, body) => HttpResponse.json(makeCastEstimate(body, { model, estUsd: null, unknownPrice: true, perImage: [null] })) });
    await openLook(fourLooks({ model, custom }));
    await userEvent.click(look(1));
    const looks = await pricedButton(/^generate 4 more looks/i, 'rate not on file');
    const more = await pricedButton(/^4 more like this/i, 'rate not on file');
    expect(looks.parentElement!.nextElementSibling).toHaveTextContent('Custom model (studio/create) on fal.ai');
    expect(more.parentElement!.nextElementSibling).toHaveTextContent('Custom model (other/stylize) on fal.ai');
  });

  it('4 more like this is of the look on screen, whichever was looked at before', async () => {
    const seen = recordRequests();
    armBatches();
    await openLook(fourLooks());
    expect(screen.queryByRole('button', { name: /4 more like this/i }), 'nothing to be like yet').not.toBeInTheDocument();
    expect(estimatesIn(seen).some((r) => (r.json as { kind: string }).kind !== 'looks'), 'and nothing priced for it').toBe(false);
    await userEvent.click(look(1));
    await pricedButton(/^4 more like this\b/i, '≈ $0.21');
    await userEvent.click(look(3));
    expect(screen.getByText('Look 3 · batch 1')).toBeInTheDocument();
    const more = await pricedButton(/^4 more like this\b/i, '≈ $0.21');
    expect(more, 'it spends money, so it looks like a button').toHaveClass('border', 'bg-surface-2');
    expect(more.parentElement!.nextElementSibling).toHaveTextContent('token costs for your prompt and reference image');
    await userEvent.click(more);
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
    boughtOnce(seen, { kind: 'more', imageId: 'i003', count: 4 });
  });

  it('what an order for one look came to is not said of the next one: its Retry would buy images like the other', async () => {
    const seen = recordRequests();
    armBatches({ order: () => refusal(502, 'bad gateway') });
    await openLook(fourLooks());
    await userEvent.click(look(1));
    await userEvent.click(await pricedButton(/^4 more like this\b/i, '≈ $0.21'));
    expect(await screen.findByRole('button', { name: /^retry 4 more like this\b/i })).toHaveTextContent('≈ $0.21');
    expect(screen.getByRole('button', { name: /^retry 4 more like this/i }).nextElementSibling).toHaveTextContent('token costs for your prompt and reference image');
    await userEvent.click(look(3));
    await pricedButton(/^4 more like this\b/i, '≈ $0.21');
    expect(screen.getByText('Look 3 · batch 1')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^retry/i })).not.toBeInTheDocument();

    // the same for a change — and the words of it stay, to be tried on the look one goes to
    await userEvent.click(screen.getByRole('button', { name: 'Change something' }));
    await userEvent.type(screen.getByRole('textbox', { name: 'What should change?' }), 'a hat');
    await userEvent.click(await pricedButton(/^apply change\b/i, '≈ $0.05'));
    expect(await screen.findByRole('button', { name: /^retry the change\b/i })).toHaveTextContent('≈ $0.05');
    await userEvent.click(look(2));
    await pricedButton(/^apply change\b/i, '≈ $0.05');
    expect(screen.getByRole('textbox', { name: 'What should change?' })).toHaveValue('a hat');
    expect(screen.queryByRole('button', { name: /^retry/i })).not.toBeInTheDocument();
    expect(ordered(seen)).toEqual([{ kind: 'more', imageId: 'i001', count: 4 }, { kind: 'edit', imageId: 'i003', instruction: 'a hat' }]);
  });

  it('a change is priced when its words rest, and bought with exactly those', async () => {
    const seen = recordRequests();
    armBatches();
    await openLook(fourLooks());
    await userEvent.click(look(2));
    const change = screen.getByRole('button', { name: 'Change something' });
    expect(change).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(change);
    expect(change).toHaveAttribute('aria-expanded', 'true');
    const box = screen.getByRole('textbox', { name: 'What should change?' });
    expect(box).toHaveFocus();
    expect(box).toHaveAttribute('maxlength', '500');
    expect(screen.getByText(textWith('Everything else stays the same — drawn from this look.'))).toBeInTheDocument();
    const apply = screen.getByRole('button', { name: /^apply change/i });
    expect(apply).toBeDisabled();
    expect(apply).toHaveAccessibleDescription('Say what should change first.');

    await userEvent.type(box, ' Give her round glasses ');
    expect(apply, 'no price for words still being typed').toBeDisabled();
    await pricedButton(/^apply change\b/i, '≈ $0.05');
    expect(apply.parentElement!.nextElementSibling).toHaveTextContent('token costs for your prompt and reference image');
    const edits = estimatesIn(seen).filter((r) => (r.json as { kind: string }).kind === 'edit');
    expect(edits.map((r) => r.json), 'one quote, not one per letter').toEqual([{ kind: 'edit', imageId: 'i002', instruction: 'Give her round glasses' }]);
    await userEvent.type(box, 'and a hat');
    expect(apply, 'the price was for other words').toBeDisabled();
    await userEvent.click(await pricedButton(/^apply change\b/i, '≈ $0.05'));
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
    boughtOnce(seen, { kind: 'edit', imageId: 'i002', instruction: 'Give her round glasses and a hat' });
    await waitFor(() => expect(box).not.toBeInTheDocument());
    expect(change).toHaveFocus();
  });

  it('Generate more stays here, with the keyboard still on it', async () => {
    const seen = recordRequests();
    armBatches();
    await openLook(fourLooks());
    const button = await pricedButton(/^generate 4 more looks\b/i, '≈ $0.21');
    button.focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
    // most browsers drop the focus of a button that is disabled; jsdom has to be told
    Object.defineProperty(document, 'activeElement', { configurable: true, get: () => document.body });
    const focus = vi.spyOn(button, 'focus');
    try {
      await pricedButton(/^generate 4 more looks\b/i, '≈ $0.21');
      await waitFor(() => expect(focus).toHaveBeenCalled());
    } finally { delete (document as unknown as Record<string, unknown>).activeElement; }
    expect(screen.getByRole('heading', { level: 2, name: 'Pick a look' })).toBeInTheDocument();
    boughtOnce(seen, { kind: 'looks', count: 4 });
  });

  it('a key held down is one press', async () => {
    await openLook(fourLooks());
    const button = await pricedButton(/^generate 4 more looks\b/i, '≈ $0.21');
    expect(fireEvent.keyDown(button, { key: 'Enter' }), 'a press goes through').toBe(true);
    expect(fireEvent.keyDown(button, { key: 'Enter', repeat: true }), 'its repeats do not').toBe(false);
    expect(fireEvent.keyDown(button, { key: 'Tab', repeat: true })).toBe(true);
  });

  it('a price that moved is shown before anything can be bought at it', async () => {
    const seen = recordRequests();
    armBatches({
      estimate: (n, body) => HttpResponse.json(makeCastEstimate(body, body.kind === 'more' && n > 2 ? { estUsd: 0.3, perImage: [0.075, 0.075, 0.075, 0.075], quote: 'f'.repeat(64) } : {})),
      order: (n, body) => (n === 1 ? refusal(409, 'this is no longer the order that was quoted') : accepted(body)),
    });
    await openLook(fourLooks());
    await userEvent.click(look(1));
    await userEvent.click(await pricedButton(/^4 more like this\b/i, '≈ $0.21'));
    expect(await screen.findByText(textWith('The order changed since the price was shown — nothing was bought.'))).toBeInTheDocument();
    const button = await pricedButton(/^4 more like this\b/i, '≈ $0.30');
    expect(ordersIn(seen)).toHaveLength(1);
    await userEvent.click(button);
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(2));
    expect((ordersIn(seen)[1]!.json as CastOrderBody).quote).toBe('f'.repeat(64));
  });

  it('a model without a rate says so on every button, and none of them says $0', async () => {
    armBatches({ estimate: (_n, body) => HttpResponse.json(makeCastEstimate(body, { estUsd: null, unknownPrice: true, perImage: [null] })) });
    const image = { provenance: { ...makeCastImage().provenance, estUsd: null } };
    await openLook(draftOf(looks('b001', ['i001'], image), [{ estUsd: null }]));
    await userEvent.click(look(1));
    for (const name of [/^generate 4 more looks/i, /^4 more like this/i]) await pricedButton(name, 'rate not on file');
    expect(look(1)).toHaveAccessibleDescription('unpriced');
    expect(screen.getByRole('group', { name: 'Batch 1 · 1 look · unpriced images' })).toBeInTheDocument();
    expect(pageText()).not.toContain('$0.00');
  });

  it('the choices of the last batch count here too: how many, and on what', async () => {
    localStorage.setItem('kva-cast-looks-count', '1');
    const seen = recordRequests();
    server.use(http.patch('/api/cast/drafts/:id', () => HttpResponse.json({ draft: fourLooks({ model: 'nano-banana-3@fal', updatedAt: '2026-12-12T11:00:00.000Z' }) })));
    await openLook(fourLooks());
    await pricedButton(/^generate 1 more look\b/i, '≈ $0.05');
    await userEvent.click(screen.getByRole('button', { name: 'Options' }));
    await userEvent.click(screen.getByRole('radio', { name: /nano banana 3/i }));
    await waitFor(() => expect(requestsTo(seen, 'PATCH', DRAFT).map((r) => r.json))
      .toEqual([{ model: 'nano-banana-3@fal', expect: { model: makeCastDraft().model } }]));
  });
});

describe('Look — before the first look', () => {
  it('a new character is offered the first batch, and nothing is sent for being looked at', async () => {
    localStorage.setItem('kva-cast-brief', JSON.stringify({ name: 'Gull', description: 'A nervous dragon', look: '', style: 'anime', model: null }));
    const seen = recordRequests();
    renderCreator('/cast/new');
    await userEvent.click(await screen.findByRole('button', { name: /^Look\b/ }));
    await focusedOnStep('look');
    expect(screen.getByRole('heading', { name: 'No looks yet' })).toBeInTheDocument();
    expect(screen.getByText('A nervous dragon')).toBeInTheDocument();
    await pricedButton(/^generate 4 looks\b/i, '≈ $0.21');
    expect(railButton(/use this look/i)).toBeDisabled();
    expect(changesIn(seen)).toEqual([]);

    server.use(http.post('/api/cast/drafts', () => HttpResponse.json({ draft: makeCastDraft({ images: [], batches: [] }) }, { status: 201 })));
    armBatches();
    await userEvent.click(screen.getByRole('button', { name: /^generate 4 looks\b/i }));
    await waitFor(() => expect(ordered(seen)).toEqual([{ kind: 'looks', count: 4 }]));
  });

  it('without a key there is no button, but a way to get one', async () => {
    server.use(http.get('/api/cast/image-models', () => HttpResponse.json({ ...CAST_IMAGE_MODELS, models: CAST_IMAGE_MODELS.models.map((m) => ({ ...m, available: false })), keys: { fal: false, segmind: false } })));
    await openLook(fourLooks());
    expect(await screen.findByRole('link', { name: 'Open Settings' })).toHaveAttribute('href', '/settings');
    expect(screen.queryByRole('button', { name: /generate/i })).not.toBeInTheDocument();
    expect(look(1), 'the looks that are there can still be used').toBeInTheDocument();
  });
});

// ── Batches as they run ─────────────────────────────────────────────────────────────────────────

describe('Look — a batch under way', () => {
  const waiting = looks('b002', ['i005', 'i006'], { status: 'pending', provenance: unsent });
  const queued = () => draftOf([...FOUR, ...waiting], [{}, { id: 'b002', state: 'queued' }]);

  it('a queued one is called off for nothing, and folds up to a line', async () => {
    const seen = recordRequests();
    const { open, opened } = gate();
    server.use(http.post('/api/cast/drafts/:id/batches/:bid/cancel', async () => { await opened; return HttpResponse.json({ cancelled: true, state: 'cancelled' }); }));
    const { state } = await openLook(queued());
    const batch = screen.getByRole('group', { name: 'Batch 2 · 2 looks · ≈ $0.11' });
    expect(batch).toHaveTextContent('No charge if cancelled before sending. Images already sent may still bill.');
    expect(screen.getByText('Keeps going if you leave — this draft waits on the Cast page.')).toBeInTheDocument();
    const cancel = within(batch).getByRole('button', { name: 'Cancel batch 2' });
    cancel.focus();
    pressTwice(cancel);
    expect(await within(batch).findByRole('button', { name: 'Cancelling…' })).toBeDisabled();
    state.draft = draftOf([...FOUR, ...looks('b002', ['i005', 'i006'], { status: 'not-sent', provenance: unsent })], [{}, { id: 'b002', state: 'cancelled', error: 'Cancelled before sending — nothing was sent (no charge).' }]);
    open();
    expect(await within(batch).findByText('Cancelled before sending — nothing billed.')).toBeInTheDocument();
    expect(batch).toHaveAccessibleName('Batch 2 · 2 looks · nothing billed');
    expect(batch, 'the keyboard is where the button was').toHaveFocus();
    expect(screen.queryByText(/Keeps going/)).not.toBeInTheDocument();
    expect(changesIn(seen).map((r) => [r.method, r.path, r.body])).toEqual([['POST', `${DRAFT}/batches/b002/cancel`, '']]);
  });

  it('one that is running says what a cancel cannot take back, and winds down only once', async () => {
    const seen = recordRequests();
    server.use(http.post('/api/cast/drafts/:id/batches/:bid/cancel', () => HttpResponse.json({ cancelled: true, state: 'running' })));
    await openLook(draftOf([...FOUR, ...looks('b002', ['i005'], { status: 'submitted' })], [{}, { id: 'b002', state: 'running', startedAt: new Date(Date.now() - 65_000).toISOString() }]));
    const batch = screen.getByRole('group', { name: 'Batch 2 · 1 look · ≈ $0.05' });
    expect(batch).toHaveTextContent('Images that already arrived stay in the draft. The ones in flight may still bill — Check again can fetch them later.');
    expect(batch).toHaveTextContent(/Generating1:0\d/);
    await userEvent.click(within(batch).getByRole('button', { name: 'Cancel batch 2' }));
    await waitFor(() => expect(requestsTo(seen, 'POST', `${DRAFT}/batches/b002/cancel`)).toHaveLength(1));
    await sleep(100);
    expect(within(batch).getByRole('button', { name: 'Cancelling…' }), 'it has been told').toBeDisabled();
  });

  it('a batch that ends leaves the looks being compared where they are', async () => {
    const { land } = await openLook(queued());
    expect(look(1)).toBeInTheDocument();
    land(draftOf([...FOUR, ...looks('b002', ['i005', 'i006'])], [{}, { id: 'b002' }]));
    await waitFor(() => expect(look(5)).toBeInTheDocument());
    expect(look(1)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Earlier looks/ })).not.toBeInTheDocument();
  });

  it('next time, only the last batch is laid out: the rest is history', async () => {
    await openLook(draftOf([...FOUR, ...looks('b002', ['i005', 'i006'])], [{}, { id: 'b002' }]));
    expect(look(5)).toBeInTheDocument();
    expect(within(screen.getByRole('radiogroup', { name: 'Looks' })).getAllByRole('radio')).toHaveLength(2);
    await userEvent.click(screen.getByRole('button', { name: 'Earlier looks · 4' }));
    await userEvent.click(screen.getByRole('radio', { name: 'Look 3, 3D animated, batch 1' }));
    expect(within(rail()).getByText('Selected · Look 3, batch 1')).toBeInTheDocument();
  });

  it('what went wrong with a batch as a whole is said', async () => {
    await openLook(draftOf(looks('b001', ['i001'], { status: 'not-sent', provenance: unsent }), [{ state: 'failed', error: 'The image job could not be queued (disk full) — nothing was sent (no charge).' }]));
    expect(screen.getByText('The image job could not be queued (disk full) — nothing was sent (no charge).')).toBeInTheDocument();
  });
});

describe('Look — every image refused', () => {
  it('says so once, and leads to the text, which is as it was', async () => {
    const seen = recordRequests();
    await openLook(draftOf(looks('b001', ['i001', 'i002'], { status: 'refused', error: { kind: 'refused', message: 'content_policy_violation: violence' } }), [{ state: 'failed' }]));
    expect(await screen.findByText(textWith("All 2 looks were refused by GPT Image 2.6 Sunburst on fal.ai's content filter (reason: violence)."))).toHaveTextContent('the provider may still charge for refused images');
    await userEvent.click(screen.getByRole('button', { name: 'Edit the description' }));
    const who = await screen.findByLabelText('Who are they?');
    expect(who).toHaveFocus();
    expect(who).toHaveValue('A night-shift baker who sings to her dough');
    expect(changesIn(seen)).toEqual([]);
    await userEvent.click(stepButton('Look'));
    await focusedOnStep('look');
    await userEvent.click(stepButton('Describe'));
    await focusedOnStep('describe'); // asked for once, not for good
  });

  it('is not said when one of them arrived; Edit description goes the same way', async () => {
    await openLook(draftOf([...looks('b001', ['i001']), ...looks('b001', ['i002'], { status: 'refused', error: null })], [{ state: 'partial' }]));
    expect(screen.queryByRole('button', { name: 'Edit the description' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Edit description' }));
    expect(await screen.findByLabelText('Who are they?')).toHaveFocus();
  });
});

// ── Choosing ────────────────────────────────────────────────────────────────────────────────────

describe('Look — using one', () => {
  const view = makeCastImage({ id: 'i009', batchId: 'b009', role: 'view', view: 'profile', parentId: 'i001' });
  const chosen = () => draftOf([...FOUR, view], [{}, { id: 'b009', kind: 'views' }], { selection: { hero: 'i001', views: ['i009'], descriptions: { i009: 'side on' } } });

  it('saves the look with the set it has no views for as it was, and opens Views once the draft has it', async () => {
    const seen = recordRequests();
    const { open, opened } = gate();
    const { state } = await openLook(chosen());
    server.use(http.put('/api/cast/drafts/:id/selection', async () => { await opened; })); // then as ever
    await userEvent.click(look(2));
    const use = railButton(/use this look/i);
    pressTwice(use);
    await waitFor(() => expect(use).toBeDisabled());
    await sleep(50);
    expect(screen.getByRole('heading', { level: 2, name: 'Pick a look' }), 'not before it is saved').toBeInTheDocument();
    open();
    await focusedOnStep('views');
    expect(changesIn(seen).map((r) => [r.method, r.path, r.json])).toEqual([['PUT', `${DRAFT}/selection`, { hero: 'i002', views: ['i009'], expect: { hero: 'i001', views: ['i009'] } }]]);
    expect(state.draft.selection.descriptions, 'what is not sent is not changed').toEqual({ i009: 'side on' });
    expect(within(rail()).getByText('Chosen look')).toBeInTheDocument();
    expect(screen.getByText('From an earlier look')).toBeInTheDocument();
  });

  it('back on a look that has its views, they are in the set again, in the same write: nothing is for sale', async () => {
    const seen = recordRequests();
    const views = ['three-quarter', 'profile', 'full-body'] as const;
    const from = (parentId: string, first: number) => views.map((v, k) => makeCastImage({ id: `i0${first + k}`, batchId: 'b009', role: 'view', view: v, parentId }));
    const { state } = await openLook(draftOf([...FOUR, ...from('i001', 10), ...from('i002', 20)], [{}, { id: 'b009', kind: 'views' }], { selection: { hero: 'i002', views: ['i020', 'i021', 'i022'], descriptions: {} } }));
    await userEvent.click(look(1));
    await userEvent.click(railButton(/use this look/i));
    await focusedOnStep('views');
    expect(state.draft.selection).toEqual({ hero: 'i001', views: ['i010', 'i011', 'i012'], descriptions: {} });
    expect(changesIn(seen), 'one write').toHaveLength(1);
    await sleep(300);
    expect(screen.queryByText('From an earlier look')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^(generate|redraw)/i })).not.toBeInTheDocument();
  });

  it('back on a look whose views came while another one was chosen, they are in the set: one write, and they are not sold again', async () => {
    const three = (over: Partial<CastImage> = {}) => (['three-quarter', 'profile', 'full-body'] as const).map((v, k) => makeCastImage({ id: `i01${k}`, batchId: 'b002', role: 'view', view: v, parentId: 'i001', ...over }));
    const draft = (views: CastImage[], state: CastBatch['state'], selection: Partial<CastDraft['selection']>) => draftOf(
      [...FOUR, ...views], [{}, { id: 'b002', kind: 'views', parentId: 'i001', state }], { selection: { hero: null, views: [], descriptions: {}, ...selection } });
    const { state, land } = await openLook(draft(three({ status: 'submitted', url: null }), 'running', { hero: 'i001' }));
    await userEvent.click(look(2)); // while they are being drawn
    await userEvent.click(railButton(/use this look/i));
    await focusedOnStep('views');
    land(draft(three(), 'done', state.draft.selection)); // they are no views of this one: the server leaves them out
    await pricedButton(/^generate 3 views\b/i, '≈ $0.15');
    await userEvent.click(stepButton('Look'));
    await focusedOnStep('look');

    const seen = recordRequests();
    await userEvent.click(look(1));
    await userEvent.click(railButton(/use this look/i));
    await focusedOnStep('views');
    await sleep(300);
    expect(changesIn(seen).map((r) => [r.method, r.path, r.json]), 'the look and its views together')
      .toEqual([['PUT', `${DRAFT}/selection`, { hero: 'i001', views: ['i010', 'i011', 'i012'], expect: { hero: 'i002', views: [] } }]]);
    const slots = within(screen.getByRole('list', { name: 'Reference views' }));
    for (const name of ['Three-quarter', 'Profile', 'Full body']) expect(slots.getByRole('button', { name: `${name} view, done, take 1 of 1` })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^(generate|redraw)/i })).not.toBeInTheDocument();
  });

  it('another tab chose a different hero before the PUT arrived: the newer choice wins', async () => {
    const seen = recordRequests();
    const { state } = await openLook(chosen());
    await userEvent.click(look(2));
    state.draft = { ...chosen(), selection: { ...chosen().selection, hero: 'i003' } };
    await userEvent.click(railButton(/use this look/i));
    expect(await screen.findByText(textWith("Couldn't use this look — the chosen look changed"))).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Pick a look' })).toBeInTheDocument();
    expect(requestsTo(seen, 'PUT', `${DRAFT}/selection`)).toHaveLength(1);
    expect(state.draft.selection.hero).toBe('i003');
    expect(ordersIn(seen)).toHaveLength(0);
  });

  it('another tab chose the same hero and removed a default view: go to Views without putting it back', async () => {
    const seen = recordRequests();
    const initial = { ...chosen(), selection: { hero: null, views: [], descriptions: {} } };
    const { state } = await openLook(initial);
    await userEvent.click(look(1));
    state.draft = { ...initial, selection: { ...initial.selection, hero: 'i001' } };
    // A second, ordinary refetch cannot be needed to unlock Views after the conflict read.
    let reads = 0;
    server.use(http.get('/api/cast/drafts/:id', () => ++reads === 1 ? HttpResponse.json({ draft: state.draft }) : HttpResponse.error()));
    await userEvent.click(railButton(/use this look/i));
    await focusedOnStep('views');
    expect(requestsTo(seen, 'PUT', `${DRAFT}/selection`)).toHaveLength(1);
    expect(state.draft.selection.views).toEqual([]);
    expect(screen.getByRole('button', { name: /Profile view, empty, 1 take kept/i })).toBeInTheDocument();
    expect(ordersIn(seen)).toHaveLength(0);
  });

  it('a newer hero snapshot wins over a delayed conflict read that would have allowed the same choice', async () => {
    const seen = recordRequests();
    const { state, client } = await openLook(chosen());
    const { open, opened } = gate();
    const older = { ...chosen(), updatedAt: '2026-12-12T12:00:00.000Z', selection: { ...chosen().selection, hero: 'i002' } };
    let reads = 0;
    server.use(http.get('/api/cast/drafts/:id', async () => {
      if (++reads !== 1) return HttpResponse.json({ draft: state.draft });
      await opened;
      return HttpResponse.json({ draft: older });
    }));
    await userEvent.click(look(2));
    state.draft = older;
    await userEvent.click(railButton(/use this look/i));
    await waitFor(() => expect(reads).toBe(1));
    state.draft = { ...chosen(), updatedAt: '2026-12-12T12:00:01.000Z', selection: { ...chosen().selection, hero: 'i003' } };
    act(() => { MockEventSource.emit(`${DRAFT}/events`, { type: 'snapshot', draft: state.draft }); });
    expect(client.getQueryData(['cast-draft', D])).toMatchObject({ draft: { selection: { hero: 'i003' } } });
    open();
    expect(await screen.findByText(textWith("Couldn't use this look — the chosen look changed"))).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Pick a look' })).toBeInTheDocument();
    expect(requestsTo(seen, 'PUT', `${DRAFT}/selection`)).toHaveLength(1);
    expect(ordersIn(seen)).toHaveLength(0);
  });

  it('a hero choice queued behind a view edit cannot override a new hero seen by that writer', async () => {
    const seen = recordRequests();
    const { state } = await openLook(chosen());
    const { open, opened } = gate();
    server.use(http.put('/api/cast/drafts/:id/selection', async () => { await opened; }));
    await userEvent.click(stepButton('Views'));
    await focusedOnStep('views');
    await userEvent.click(screen.getByRole('button', { name: /^Profile view, done/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Remove from set' }));
    await waitFor(() => expect(requestsTo(seen, 'PUT', `${DRAFT}/selection`)).toHaveLength(1));
    await userEvent.click(stepButton('Look'));
    await focusedOnStep('look');
    await userEvent.click(look(2));
    await userEvent.click(railButton(/use this look/i));
    state.draft = { ...chosen(), selection: { ...chosen().selection, hero: 'i003' } };
    open();
    expect(await screen.findByText(textWith("Couldn't use this look — the chosen look changed"))).toBeInTheDocument();
    expect(state.draft.selection).toMatchObject({ hero: 'i003', views: [] });
    expect(requestsTo(seen, 'PUT', `${DRAFT}/selection`).map((r) => (r.json as { hero: string }).hero)).toEqual(['i001', 'i003']);
    expect(ordersIn(seen)).toHaveLength(0);
  });

  it('the look that is chosen already needs no saving', async () => {
    const seen = recordRequests();
    await openLook(chosen());
    expect(look(1)).toHaveAttribute('aria-checked', 'true');
    await userEvent.click(railButton(/use this look/i));
    await focusedOnStep('views');
    expect(changesIn(seen)).toEqual([]);
  });

  it('someone who went on to another step meanwhile is not fetched from it', async () => {
    const { open, opened } = gate();
    await openLook(fourLooks());
    server.use(http.put('/api/cast/drafts/:id/selection', async () => { await opened; return HttpResponse.json({ draft: fourLooks({ selection: { hero: 'i002', views: [], descriptions: {} } }) }); }));
    await userEvent.click(look(2));
    await userEvent.click(railButton(/use this look/i));
    await userEvent.click(stepButton('Save'));
    open();
    await sleep(100);
    expect(screen.getByRole('heading', { level: 2, name: 'Save to your cast' })).toHaveFocus();
  });

  it('the one being weighed is remembered here, and only here', async () => {
    const first = await openLook(chosen());
    await userEvent.click(look(3));
    expect(localStorage.getItem(`kva-cast-candidate:${D}`)).toBe('i003');
    first.unmount();
    await openLook(chosen());
    expect(look(3)).toHaveAttribute('aria-checked', 'true');
    expect(within(rail()).getByText('Selected · Look 3, batch 1')).toBeInTheDocument();
    await userEvent.click(stepButton('Views'));
    await focusedOnStep('views');
    expect(within(rail()).getByText('Chosen look'), 'the views are of the one that was chosen').toBeInTheDocument();
  });

  it.each([['i999', 'gone'], ['i005', 'refused'], ['i009', 'a view']])('a remembered %s (%s) is no candidate', async (id) => {
    localStorage.setItem(`kva-cast-candidate:${D}`, id);
    await openLook(draftOf([...FOUR, makeCastImage({ id: 'i005', status: 'refused', error: null }), view], [{}]));
    expect(within(rail()).getByText('No look yet')).toBeInTheDocument();
    expect(railButton(/use this look/i)).toHaveAccessibleDescription('Pick a look first.');
  });
});

describe('Look — coming back, and after the end', () => {
  it('marks the batch that ended while the person was away, and no other', async () => {
    const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
    localStorage.setItem(`kva-cast-visit:${D}`, at(30));
    const draft = (b003: Partial<CastBatch>) => draftOf(
      [...FOUR, ...looks('b002', ['i005']), ...looks('b003', ['i006'], b003.state === 'running' ? { status: 'submitted' } : {})],
      [{ endedAt: at(90) }, { id: 'b002', endedAt: at(10) }, { id: 'b003', ...b003 }],
    );
    const { land } = await openLook(draft({ state: 'running', endedAt: null }));
    expect(within(screen.getByRole('group', { name: /^Batch 2/ })).getByText('New')).toBeInTheDocument();
    land(draft({ state: 'done', endedAt: new Date(Date.now() + 1000).toISOString() }));
    await waitFor(() => expect(look(6)).toBeInTheDocument());
    expect(screen.getAllByText('New'), 'the one that ended in front of them is not').toHaveLength(1);
    expect(Date.parse(localStorage.getItem(`kva-cast-visit:${D}`)!), 'this visit counts as one').toBeGreaterThan(Date.now() - 10_000);
  });

  it('a saved draft keeps its looks to look at, takes no order, and leaves nothing behind in the browser', async () => {
    localStorage.setItem(`kva-cast-visit:${D}`, '2026-12-01T10:00:00.000Z');
    const seen = recordRequests();
    await openLook(draftOf([...FOUR, makeCastImage({ id: 'i005', status: 'failed', provenance: unsent, error: null })], [{}], { status: 'committed', commit: { slug: 'bea', mode: 'create' } }));
    expect(look(1)).toBeInTheDocument();
    await userEvent.click(look(1));
    expect(screen.getByText('This draft is closed — nothing more can be generated in it.')).toBeInTheDocument();
    for (const name of [/generate/i, /more like this/i, /change something/i, /try again/i]) expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
    await sleep(50);
    expect(estimatesIn(seen)).toEqual([]);
    expect(localStorage.getItem(`kva-cast-visit:${D}`)).toBeNull();
  });
});

// ── For someone who cannot see it ───────────────────────────────────────────────────────────────

describe('LiveAnnouncer', () => {
  const stage = (done: number, state: CastBatch['state'] = 'running') => draftOf(FOUR.map((i, k) => (k < done ? i : { ...i, status: 'submitted' as const, url: null })), [{ state }]);

  it('is on the page once, hidden and polite, and the clocks are not in it', async () => {
    const { land } = await openLook(stage(1));
    const said = screen.getByTestId('announcer');
    expect(said).toHaveClass('sr-only');
    expect(said).toHaveAttribute('aria-live', 'polite');
    expect(said).toHaveTextContent('Generating 4 looks.');
    expect(screen.getByText('Generating').closest('[aria-live], [role="status"], [role="alert"]')).toBeNull();
    land(stage(4, 'done'));
    await waitFor(() => expect(said).toHaveTextContent('4 of 4 looks ready. Pick one to continue.'));
  });

  it('says one arrival in five seconds, the latest; an ending is never held back', () => {
    vi.useFakeTimers();
    try {
      const view = render(<LiveAnnouncer draft={stage(0)} />);
      const said = () => screen.getByTestId('announcer').textContent;
      const next = (done: number, state?: CastBatch['state']) => { view.rerender(<LiveAnnouncer draft={stage(done, state)} />); act(() => { vi.advanceTimersByTime(0); }); };
      next(1);
      expect(said()).toBe('Look 1 ready — 1 of 4.');
      next(2);
      next(3);
      expect(said()).toBe('Look 1 ready — 1 of 4.');
      act(() => { vi.advanceTimersByTime(ARRIVAL_GAP_MS - 1); });
      expect(said()).toBe('Look 1 ready — 1 of 4.');
      act(() => { vi.advanceTimersByTime(1); });
      expect(said()).toBe('Look 3 ready — 3 of 4.');
      next(4);
      next(4, 'done');
      expect(said()).toBe('4 of 4 looks ready. Pick one to continue.');
      act(() => { vi.advanceTimersByTime(ARRIVAL_GAP_MS * 2); });
      expect(said(), 'an arrival still waiting to be said is old news').toBe('4 of 4 looks ready. Pick one to continue.');
    } finally { vi.useRealTimers(); }
  });
});
