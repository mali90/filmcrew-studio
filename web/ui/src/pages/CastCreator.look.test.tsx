// Step 2 — picking a look, and every way a look can end up other than "done". Each of those ends is
// money: a refused image may still be billed, a request that may have been accepted must never be sent
// again, and a "Try again" is a new purchase.
//
// SPEC (A3-5, ux-spec §3.2, §3.7, §5.1, §5.4):
//   · candidates are radios in the 'Looks' group, named "Look 2, 3D animated", drawn from the URLs the
//     API returned; choosing one shows it in the rail and buys nothing
//   · 'Use this look' saves the selection (PUT, {hero, views}) and only then opens Views
//   · '4 more like this' orders {kind:'more', imageId, count:4}; 'Change something' → 'Apply change'
//     orders {kind:'edit', imageId, instruction} with the words typed; 'Generate 4 more looks' orders
//     {kind:'looks', count:4} — each order carries the quote of exactly its own body
//   · refused: who refused, and that it may still bill · unconfirmed: 'Outcome unknown' with a free
//     'Check again' that only retrieves — and NOTHING is ever re-sent on its own · rejected: 'Try
//     again' with a price · queued: 'Cancel' ("No charge if cancelled before sending. Images already sent may still bill.")
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CastDraft, CastImage } from '../../../shared/api-types';
import { http, HttpResponse, server } from '../test/msw';
import { CAST_DRAFT_ID as D, CAST_IMAGE_MODELS, makeCastBatch, makeCastDraft, makeCastEstimate, makeCastImage } from '../test/fixtures';
import { accepted, armBatches, changesIn, orderedBody, ordersIn, quotesItself, recordRequests, requestsTo } from '../test/cast';
import { textWith } from '../test/text';
import { PAID_CONFIRMED, installStorage } from '../test/storage';
import { focusedOnStep, pricedButton, rail, railButton, renderCreator } from '../test/creator';

const DRAFT_PATH = `/cast/drafts/${D}`;
const LOOKS: CastImage[] = [1, 2, 3, 4].map((n) => makeCastImage({ id: `i00${n}` }));
const fourLooks = (over: Partial<CastDraft> = {}) => makeCastDraft({
  images: LOOKS, batches: [makeCastBatch({ imageIds: LOOKS.map((i) => i.id), estUsd: 0.2108 })], ...over,
});
const serve = (draft: CastDraft) => server.use(http.get('/api/cast/drafts/:id', () => HttpResponse.json({ draft })));
const look = (n: number) => within(screen.getByRole('radiogroup', { name: 'Looks' })).getByRole('radio', { name: new RegExp(`^Look ${n}\\b`) });
async function openLook(draft = fourLooks()) {
  serve(draft);
  renderCreator(DRAFT_PATH);
  await focusedOnStep('look');
}

let restoreStorage: () => void;
beforeEach(() => { restoreStorage = installStorage(PAID_CONFIRMED); });
afterEach(() => restoreStorage());

describe('CastCreator — choosing a look', () => {
  it('candidates are named radios showing the API\'s own images; choosing one is free', async () => {
    const seen = recordRequests();
    await openLook();
    for (const [k, img] of LOOKS.entries()) {
      const tile = look(k + 1);
      expect(tile).toHaveAccessibleName(/3D animated/i);
      expect(tile.querySelector('img') ?? within(tile.closest('li, div')!).getByRole('img'), img.id).toHaveAttribute('src', img.url!);
    }
    expect(within(rail()).getByText(textWith('No look yet'))).toBeInTheDocument();
    expect(railButton(/use this look/i)).toBeDisabled();

    await userEvent.click(look(2));
    expect(look(2)).toHaveAttribute('aria-checked', 'true');
    await waitFor(() => expect([...rail().querySelectorAll('img')].map((img) => img.getAttribute('src'))).toContain(LOOKS[1]!.url));
    expect(railButton(/use this look/i)).toBeEnabled();
    await new Promise((r) => setTimeout(r, 900));
    expect(changesIn(seen), 'looking at candidates saves and buys nothing').toEqual([]);
  });

  it('Use this look saves the choice first, then opens Views', async () => {
    const seen = recordRequests();
    const chosen = fourLooks({ selection: { hero: 'i002', views: [], descriptions: {} } });
    server.use(http.put('/api/cast/drafts/:id/selection', () => {
      serve(chosen);
      return HttpResponse.json({ draft: chosen });
    }));
    await openLook();
    await userEvent.click(look(2));
    await userEvent.click(railButton(/use this look/i));
    await focusedOnStep('views');
    const saved = requestsTo(seen, 'PUT', `/api/cast/drafts/${D}/selection`);
    expect(saved).toHaveLength(1);
    expect(saved[0]!.json).toMatchObject({ hero: 'i002', views: [] });
    // The server refuses an unknown field here (no `locked`, whatever the spec's older route said).
    expect(Object.keys(saved[0]!.json as object).filter((k) => !['hero', 'views', 'descriptions', 'expect'].includes(k))).toEqual([]);
    expect(ordersIn(seen)).toHaveLength(0);
  });

  it('a refused save stays on Look with the server\'s reason', async () => {
    server.use(http.put('/api/cast/drafts/:id/selection', () => HttpResponse.json({ error: 'a cast command is already working on this draft', hint: 'wait for it' }, { status: 409 })));
    await openLook();
    await userEvent.click(look(1));
    await userEvent.click(railButton(/use this look/i));
    expect(await screen.findByText(textWith('a cast command is already working on this draft'))).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Pick a look' })).toBeInTheDocument();
  });
});

describe('CastCreator — more looks and changes', () => {
  it.each(['removed', 'incomplete', 'replaced'])('keeps the draft’s own custom model when its settings are %s', async (state) => {
    const seen = recordRequests();
    const model = 'custom@fal';
    const saved = { provider: 'fal', family: 'gpt-image', t2i: 'studio/first', edit: null };
    const custom = state === 'removed' ? null : {
      family: 'gpt-image', t2i: state === 'incomplete' ? null : 'studio/second', edit: null,
      ready: state === 'replaced', error: state === 'incomplete' ? 'missing endpoint' : null,
      models: [{ id: model, provider: 'fal', providerLabel: 'fal.ai', prices: null, available: true }],
    };
    server.use(
      http.get('/api/cast/image-models', () => HttpResponse.json({ ...CAST_IMAGE_MODELS, custom })),
      http.patch('/api/cast/drafts/:id', () => HttpResponse.json({ draft: fourLooks() })),
    );
    armBatches({ estimate: (_n, body) => HttpResponse.json(makeCastEstimate(body, { model, estUsd: null, unknownPrice: true, perImage: [null] })) });
    await openLook(fourLooks({ model, custom: saved }));
    await userEvent.click(await screen.findByRole('button', { name: 'Options' }));
    expect(changesIn(seen)).toEqual([]);
    const own = screen.getByRole('radio', { name: /custom model \(studio\/first\)/i });
    expect(own).toBeEnabled();
    expect(own).toHaveAttribute('aria-checked', 'true');
    const buy = await pricedButton(/^generate 4 more looks\b/i, 'rate not on file');
    await userEvent.click(buy);
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
    expect(changesIn(seen)).toEqual(ordersIn(seen));
  });

  it('4 more like this orders variations of the chosen look, at the price shown', async () => {
    const seen = recordRequests();
    armBatches();
    await openLook();
    await userEvent.click(look(3));
    await userEvent.click(await pricedButton(/^4 more like this\b/i, '≈ $0.21'));
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
    expect(orderedBody(ordersIn(seen)[0]!)).toEqual({ kind: 'more', imageId: 'i003', count: 4 });
    expect(quotesItself(ordersIn(seen)[0]!)).toBe(true);
  });

  it('Change something orders an edit with the words typed, priced for one image', async () => {
    const seen = recordRequests();
    armBatches();
    await openLook();
    await userEvent.click(look(1));
    await userEvent.click(screen.getByRole('button', { name: /change something/i }));
    const box = screen.getByRole('textbox', { name: /change/i });
    await userEvent.type(box, 'Give her round glasses');
    await userEvent.click(await pricedButton(/^apply change\b/i, '≈ $0.05'));
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
    expect(orderedBody(ordersIn(seen)[0]!)).toEqual({ kind: 'edit', imageId: 'i001', instruction: 'Give her round glasses' });
    expect(quotesItself(ordersIn(seen)[0]!), 'quoted for exactly these words').toBe(true);
  });

  it('Generate 4 more looks orders a fresh batch from the description', async () => {
    const seen = recordRequests();
    armBatches();
    await openLook();
    await userEvent.click(await pricedButton(/^generate 4 more looks\b/i, '≈ $0.21'));
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
    expect(orderedBody(ordersIn(seen)[0]!)).toEqual({ kind: 'looks', count: 4 });
  });
});

describe('CastCreator — looks that did not simply arrive', () => {
  const refused = makeCastImage({ id: 'i005', batchId: 'b002', status: 'refused', error: { kind: 'refused', message: 'content_policy_violation: violence' } });
  const lost = makeCastImage({ id: 'i006', batchId: 'b002', status: 'abandoned', error: { kind: 'ambiguous', message: 'no answer within 120 s' } });
  const rejected = makeCastImage({ id: 'i007', batchId: 'b002', status: 'failed', provenance: { ...makeCastImage().provenance, submits: 0, requestId: null }, error: { kind: 'validation', message: 'image_size is invalid' } });
  const waiting = makeCastImage({ id: 'i008', batchId: 'b003', status: 'pending' });
  const troubled = () => fourLooks({
    images: [...LOOKS, refused, lost, rejected, waiting],
    batches: [
      makeCastBatch({ imageIds: LOOKS.map((i) => i.id) }),
      makeCastBatch({ id: 'b002', state: 'partial', imageIds: ['i005', 'i006', 'i007'] }),
      makeCastBatch({ id: 'b003', state: 'queued', imageIds: ['i008'] }),
    ],
  });

  it('says who refused and that it may still bill; a rejected one can be bought again', async () => {
    await openLook(troubled());
    expect(await screen.findByText(textWith('GPT Image 2.6 Sunburst on fal.ai refused this image'))).toHaveTextContent(/may still bill/i);
    expect(screen.getByText(textWith('fal.ai rejected this request'))).toHaveTextContent(/never retry on our own/i);
    const tryAgain = screen.getByRole('button', { name: /^try again\b/i });
    await waitFor(() => expect(tryAgain).toHaveTextContent(/\$0\.05/));
    expect(screen.queryByRole('radio', { name: /Look 5\b/ }), 'an image that never arrived cannot be chosen').not.toBeInTheDocument();
  });

  it('an unconfirmed image is only ever checked — never ordered again, by us or by the button', async () => {
    const seen = recordRequests();
    server.use(http.post('/api/cast/drafts/:id/batches/:bid/retrieve', () => HttpResponse.json({
      batch: makeCastBatch({ id: 'b004', kind: 'retrieve', state: 'queued', imageIds: ['i006'], estUsd: 0 }), queued: { id: 'j4', position: 0 }, estUsd: 0,
    }, { status: 202 })));
    await openLook(troubled());
    expect((await screen.findAllByText(textWith('Outcome unknown'))).length).toBeGreaterThan(0);
    const check = screen.getByRole('button', { name: /^check again\b/i });
    expect(check, 'fetching a result costs nothing').not.toHaveTextContent('$');
    await new Promise((r) => setTimeout(r, 300));
    expect(requestsTo(seen, 'POST', `/api/cast/drafts/${D}/batches/b002/retrieve`), 'nothing is asked again on its own').toHaveLength(0);

    fireEvent.click(check);
    fireEvent.click(check);
    await waitFor(() => expect(requestsTo(seen, 'POST', `/api/cast/drafts/${D}/batches/b002/retrieve`)).toHaveLength(1));
    const [asked] = requestsTo(seen, 'POST', `/api/cast/drafts/${D}/batches/b002/retrieve`);
    expect(asked!.body, 'the route takes no body').toBe('');
    await new Promise((r) => setTimeout(r, 100));
    expect(requestsTo(seen, 'POST', `/api/cast/drafts/${D}/batches/b002/retrieve`)).toHaveLength(1);
    expect(ordersIn(seen), 'a check never becomes an order').toHaveLength(0);
  });

  it('a queued batch can be cancelled for nothing', async () => {
    const seen = recordRequests();
    server.use(http.post('/api/cast/drafts/:id/batches/:bid/cancel', () => HttpResponse.json({ cancelled: true, state: 'cancelled' })));
    await openLook(troubled());
    expect((await screen.findAllByText(textWith('Queued'))).length).toBeGreaterThan(0);
    expect(screen.getByText(textWith('No charge if cancelled before sending. Images already sent may still bill.'))).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /^cancel\b/i }));
    await waitFor(() => expect(requestsTo(seen, 'POST', `/api/cast/drafts/${D}/batches/b003/cancel`)).toHaveLength(1));
    expect(requestsTo(seen, 'POST', `/api/cast/drafts/${D}/batches/b003/cancel`)[0]!.body).toBe('');
    expect(ordersIn(seen)).toHaveLength(0);
  });

  it('while the server is taking an order, its button is busy — a second click cannot pay twice', async () => {
    const seen = recordRequests();
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    armBatches({ order: async (_n, body) => { await held; return accepted(body); } });
    await openLook();
    const button = await pricedButton(/^generate 4 more looks\b/i, '≈ $0.21');
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
    expect(button).toBeDisabled();
    release();
    await new Promise((r) => setTimeout(r, 100));
    expect(ordersIn(seen)).toHaveLength(1);
  });
});
