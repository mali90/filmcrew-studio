// The Views step inside its page, judged by what leaves the browser: every request is recorded at msw and
// counted. (The first claims about the step — the order of three, the cap, a batch that lands at once — are in
// pages/CastCreator.views.test.tsx; here is every request it can make, and what makes it make none.)
//
// SPEC (A3-6, ux-spec §3.3, §3.7, §5):
//   · an order's source is ALWAYS the look that is chosen now — never a view, never the look a view came from
//   · Generate asks for exactly the open slots, in send order, at the quoted price, once. A view the draft has a
//     picture of from the chosen look is not among them, in the set or not: what is there is offered for nothing,
//     and said to be there beside the slot's own Redraw
//   · the set is written by PUT …/selection alone: one PUT per decision, none of them an order — and none
//     without a decision. A finished view is in the set when the draft comes with it: the server puts it there
//   · so whatever was decided stands in any browser: a take that was chosen, a view that was taken out
//   · a PUT names the set it was worked out from. When that has moved (another tab, a view that arrived) the
//     change is worked out anew from what is there now, three times at most; any other 409 is said, once
//   · an extra slot is this browser's until a view fills it, and one that can be had for nothing is not for sale
//   · an unpriced view says so, and never $0 · Check again and Cancel buy nothing · a saved draft takes nothing
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CastBatch, CastDraft, CastImage, CastOrderBody, CastSelectionBody, CastViewId } from '../../../../../shared/api-types';
import { STYLE_PRESETS } from '../../../../../shared/cast-styles';
import { viewPrompt } from '../../../../../../src/lib/cast-prompts.js';
import { armBatches, CHANGED, changesIn, estimatesIn, gate, orderedBody, ordersIn, priceAt, quotesItself, recordRequests, refusal, requestsTo, selectionRoute, SET_MOVED, TOKEN } from '../../../test/cast';
import { focusedOnStep, pricedButton, railButton, renderCreator, stepButton } from '../../../test/creator';
import { CAST_DRAFT_ID as D, castQuote, makeCastBatch, makeCastDraft, makeCastEstimate, makeCastImage } from '../../../test/fixtures';
import { MockEventSource } from '../../../test/mock-event-source';
import { http, HttpResponse, server } from '../../../test/msw';
import { installStorage, PAID_CONFIRMED } from '../../../test/storage';
import { pageText, textWith, wholeText } from '../../../test/text';

const PATH = `/cast/drafts/${D}`;
const DRAFT = `/api${PATH}`;
const HERO = 'i002';
const OLD = 'i001';
const LOOKS = [makeCastImage({ id: OLD }), makeCastImage({ id: HERO })];
const sleep = (ms: number) => act(() => new Promise((r) => { setTimeout(r, ms); }));
const view = (id: string, v: CastViewId, over: Partial<CastImage> = {}) => makeCastImage({ id, batchId: 'b002', role: 'view', view: v, parentId: HERO, ...over });
const THREE = [view('i003', 'three-quarter'), view('i004', 'profile'), view('i005', 'full-body')];
const IN = ['i003', 'i004', 'i005'];
const drawing = { status: 'submitted' as const, url: null };
const draftOf = (images: CastImage[], views: string[] = [], batches: Partial<CastBatch>[] = [{}], over: Partial<CastDraft> = {}): CastDraft => makeCastDraft({
  images: [...LOOKS, ...images],
  batches: [makeCastBatch(), ...(images.length ? batches : []).map((b) => makeCastBatch({ id: 'b002', kind: 'views', parentId: HERO, imageIds: images.filter((i) => i.batchId === (b.id ?? 'b002')).map((i) => i.id), ...b }))],
  selection: { hero: HERO, views, descriptions: {} },
  ...over,
});

/** The draft as the server holds it. `land` changes it there, and its stream says that it moved. */
function serve(draft: CastDraft) {
  const state = { draft };
  server.use(
    http.get('/api/cast/drafts/:id', () => HttpResponse.json({ draft: state.draft })),
    selectionRoute(state),
  );
  const tell = () => act(() => { MockEventSource.emit(`${DRAFT}/events`, { type: 'batch', draftId: D, batchId: 'b002', state: 'done' }); });
  return { state, tell, land: (next: CastDraft) => { state.draft = next; tell(); } };
}
async function openViews(draft: CastDraft, step: 'views' | 'look' | 'profile' = 'views') {
  const served = serve(draft);
  localStorage.setItem(`kva-cast-step:${D}`, step);
  const page = renderCreator(PATH);
  await focusedOnStep(step);
  return { ...served, ...page };
}
const slot = (name: RegExp) => within(screen.getByRole('list', { name: 'Reference views' })).getByRole('button', { name });
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const puts = (seen: ReturnType<typeof recordRequests>) => requestsTo(seen, 'PUT', `${DRAFT}/selection`).map((r) => (r.json as CastSelectionBody).views);
const ordered = (seen: ReturnType<typeof recordRequests>) => ordersIn(seen).map(orderedBody);
/** Two presses with no time for the page to show the first. */
const pressTwice = (b: HTMLElement) => act(() => { b.click(); b.click(); });

let restoreStorage: () => void;
beforeEach(() => { restoreStorage = installStorage(PAID_CONFIRMED); });
afterEach(() => restoreStorage());

// ── Orders ──────────────────────────────────────────────────────────────────────────────────────

describe('Views — every order', () => {
  it('Generate asks for exactly the open slots, in send order, from the chosen look — and adds them up by shape', async () => {
    const seen = recordRequests();
    armBatches();
    await openViews(draftOf([]));
    const generate = await pricedButton(/^generate 3 views\b/i, '≈ $0.15');
    expect(screen.getByText(wholeText('3 views — 2 square × ≈ $0.053 + 1 portrait × ≈ $0.041 · GPT Image 2.6 Sunburst on fal.ai'))).toBeInTheDocument();
    expect(changesIn(seen), 'nothing leaves before a click').toEqual([]);
    pressTwice(generate);
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
    await sleep(700);
    expect(ordered(seen), 'a double click buys once').toEqual([{ kind: 'views', heroId: HERO, views: [{ view: 'three-quarter' }, { view: 'profile' }, { view: 'full-body' }] }]);
    expect(quotesItself(ordersIn(seen)[0]!)).toBe(true);
    expect((ordersIn(seen)[0]!.json as CastOrderBody).clientToken).toMatch(TOKEN);
  });

  it('shows an additional selected Front, counts it and removes just that picture for free', async () => {
    const seen = recordRequests();
    const held = [...THREE, view('i006', 'expression'), view('i007', 'back')];
    const ids = held.map((i) => i.id);
    const front = view('i008', 'front');
    await openViews(draftOf([...held, front], [front.id, ...ids]));
    expect(button('Full')).toBeDisabled();
    const extra = slot(/^additional front/i);
    expect(extra.querySelector('img')).toHaveAttribute('src', front.url);
    await userEvent.click(extra);
    await userEvent.click(button('Remove from set'));
    await waitFor(() => expect(puts(seen)).toEqual([ids]));
    expect(await screen.findByRole('button', { name: 'Add a view' })).toBeEnabled();
    expect(slot(/^front view/i).querySelector('img')).toHaveAttribute('src', LOOKS[1]!.url);
    expect(ordersIn(seen)).toEqual([]);
  });

  it('offers no eighth picture at either paid button, but a redraw of a selected view still fits', async () => {
    const seen = recordRequests();
    const held = [view('i006', 'front'), THREE[0]!, THREE[2]!, view('i007', 'expression'), view('i008', 'back'), view('i009', 'custom')];
    await openViews(draftOf(held, held.map((i) => i.id)));
    await userEvent.click(slot(/^profile/i));
    expect(screen.queryByRole('button', { name: /^generate \d/i })).not.toBeInTheDocument();
    expect(button(/^generate this view/i)).toBeDisabled();
    expect(button(/^generate this view/i)).toHaveAccessibleDescription(/remove one first/i);
    expect(estimatesIn(seen)).toHaveLength(0);
    await userEvent.click(slot(/^three-quarter/i));
    expect(await pricedButton(/^redraw/i, '≈ $0.05')).toBeEnabled();
    expect(ordersIn(seen)).toEqual([]);
  });

  it('a different custom image arriving does not erase the local request or its words', async () => {
    const key = `kva-cast-slots:${D}`;
    const words = [{ view: 'custom', text: 'jumping' }];
    localStorage.setItem(key, JSON.stringify(words));
    const prompt = (viewPrompt as (o: object) => string)({ brief: { description: 'A baker' }, style: STYLE_PRESETS[0]!.id, view: 'custom', text: 'waving' });
    const seen = recordRequests();
    armBatches();
    await openViews(draftOf([...THREE, view('i006', 'custom', { prompt })], [...IN, 'i006']));
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual(words);
    expect(slot(/^additional custom/i).querySelector('img')).toHaveAttribute('src', view('i006', 'custom').url);
    await userEvent.click(await pricedButton(/^generate 1 view/i, '≈ $0.05'));
    await waitFor(() => expect(ordered(seen)).toEqual([{ kind: 'views', heroId: HERO, views: words }]));
  });

  it('only what is missing is asked for', async () => {
    const seen = recordRequests();
    armBatches();
    await openViews(draftOf([THREE[1]!], ['i004']));
    await userEvent.click(await pricedButton(/^generate 2 views\b/i, '≈ $0.09'));
    await waitFor(() => expect(ordered(seen)).toEqual([{ kind: 'views', heroId: HERO, views: [{ view: 'three-quarter' }, { view: 'full-body' }] }]));
  });

  it('an order that is in cannot be placed again from a page that does not show it yet', async () => {
    const seen = recordRequests();
    const { state, tell } = await openViews(draftOf([]));
    armBatches({ order: () => HttpResponse.json({ batch: makeCastBatch({ id: 'b002', kind: 'views', state: 'queued', imageIds: IN }), queued: { id: 'j2', position: 0 }, estUsd: 0.1466 }, { status: 202 }) });
    await userEvent.click(await pricedButton(/^generate 3 views\b/i, '≈ $0.15'));
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
    await sleep(900);
    const generate = button(/^generate 3 views\b/i);
    expect(generate).toBeDisabled();
    expect(generate).toHaveAccessibleDescription('Your order is in — it shows here in a moment.');
    await userEvent.click(slot(/^profile/i));
    expect(button(/^generate this view/i), 'nor one of it').toBeDisabled();

    state.draft = draftOf(THREE.map((i) => ({ ...i, status: 'pending' as const, url: null })), [], [{ state: 'queued' }]);
    tell();
    await waitFor(() => expect(screen.queryByRole('button', { name: /^generate 3 views/i })).not.toBeInTheDocument());
    expect(slot(/^three-quarter/i)).toHaveAccessibleName('Three-quarter view, queued');
    await sleep(200); // (and not for want of a price)
    expect(button(/^generate this view/i), 'one that is on its way is not sold twice').toBeDisabled();
    expect(button(/^generate this view/i)).toHaveAccessibleDescription('This view is being drawn already.');
    expect(ordersIn(seen)).toHaveLength(1);
  });

  it('while the server will not take the last words about them, no view is sold — and the button says why', async () => {
    const seen = recordRequests();
    await openViews(draftOf([]));
    server.use(http.patch('/api/cast/drafts/:id', () => refusal(409, 'a cast command is already working on this draft', 'wait for it to finish')));
    await userEvent.click(stepButton('Describe'));
    await userEvent.type(screen.getByLabelText('Who are they?'), '!');
    await userEvent.click(stepButton('Views'));
    await focusedOnStep('views');
    await waitFor(() => expect(button(/^generate 3 views\b/i)).toHaveAccessibleDescription('Your last change to the description is not on the draft yet.'));
    expect(button(/^generate 3 views\b/i)).toBeDisabled();
    await userEvent.click(slot(/^profile/i));
    expect(button(/^generate this view/i), 'nor one by itself').toBeDisabled();
    expect(ordersIn(seen)).toEqual([]);
  });

  it('ordered in another tab since the price was shown: the order is refused, and while this page cannot read the draft it sells them to nobody', async () => {
    const seen = recordRequests();
    const { state, tell } = await openViews(draftOf([]));
    priceAt(() => state.draft.updatedAt);
    armBatches({ // a quote for views names the takes there are of them
      estimate: (_n, body) => HttpResponse.json(makeCastEstimate(body, { quote: castQuote(D, [body, state.draft.images.map((i) => i.id)]) })),
      order: () => refusal(409, CHANGED),
    });
    const generate = await pricedButton(/^generate 3 views\b/i, '≈ $0.15');
    server.use(http.get('/api/cast/drafts/:id', () => HttpResponse.error()));
    state.draft = { ...draftOf(THREE.map((i) => ({ ...i, ...drawing })), [], [{ state: 'running' }]), updatedAt: '2026-12-12T11:00:00.000Z' };
    await userEvent.click(generate);
    expect(await screen.findByText(textWith('The order changed since the price was shown — nothing was bought.'))).toBeInTheDocument();
    const estimates = estimatesIn(seen).length;
    await sleep(1000); // past a double click, and past the price being read again
    expect(estimates, 'it was: for the draft as that tab left it').toBe(2);
    expect(button(/^generate 3 views\b/i), 'for slots that are not open any more').toBeDisabled();
    fireEvent.click(button(/^generate 3 views\b/i));

    server.use(http.get('/api/cast/drafts/:id', () => HttpResponse.json({ draft: state.draft })));
    tell();
    expect(await screen.findByRole('button', { name: 'Three-quarter view, drawing' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^generate \d/i })).not.toBeInTheDocument();
    expect(ordersIn(seen), 'the one that bought nothing').toHaveLength(1);
  });

  it('what the order of one view came to is not said of another', async () => {
    const seen = recordRequests();
    armBatches({ order: () => refusal(502, 'bad gateway') });
    await openViews(draftOf(THREE, IN));
    await userEvent.click(slot(/^three-quarter/i));
    await userEvent.click(await pricedButton(/^redraw\b/i, '≈ $0.05'));
    expect(await screen.findByRole('button', { name: /^retry 1 view\b/i })).toHaveTextContent('≈ $0.05');
    await userEvent.click(slot(/^profile/i));
    await pricedButton(/^redraw\b/i, '≈ $0.05');
    expect(screen.queryByText(textWith('the order may have been accepted'))).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^retry/i }), 'it would order the other view').not.toBeInTheDocument();
    expect(ordered(seen)).toEqual([{ kind: 'views', heroId: HERO, views: [{ view: 'three-quarter' }] }]);
  });

  it('Redraw of a view from an earlier look is one view, drawn from the look that is chosen NOW', async () => {
    const seen = recordRequests();
    armBatches();
    await openViews(draftOf([view('i003', 'three-quarter', { parentId: OLD }), THREE[1]!, THREE[2]!], IN));
    expect(screen.getAllByText('From an earlier look')).toHaveLength(1);
    await userEvent.click(slot(/^three-quarter/i));
    expect(button(/^redraw 1 view from the new look/i)).toBeInTheDocument();
    const redraw = await pricedButton(/^redraw\b(?! \d)/i, '≈ $0.05');
    expect(redraw, 'it spends money, so it looks like a button').toHaveClass('border', 'bg-surface-2');
    await userEvent.click(redraw);
    await waitFor(() => expect(ordered(seen)).toEqual([{ kind: 'views', heroId: HERO, views: [{ view: 'three-quarter' }] }]));
  });

  it('when every open slot is stale the button says what it does; when one is merely missing it does not', async () => {
    const old = THREE.map((i) => ({ ...i, parentId: OLD }));
    const { land } = await openViews(draftOf(old, IN));
    await pricedButton(/^redraw 3 views from the new look\b/i, '≈ $0.15');
    land(draftOf(old.slice(0, 2), IN.slice(0, 2)));
    await pricedButton(/^generate 3 views\b/i, '≈ $0.15');
    land(draftOf([old[0]!, THREE[1]!, THREE[2]!], IN));
    await pricedButton(/^redraw 1 view from the new look\b/i, '≈ $0.05');
  });

  it('a price that moved is shown before anything can be bought at it', async () => {
    const seen = recordRequests();
    armBatches({
      estimate: (n, body) => HttpResponse.json(n === 1 ? makeCastEstimate(body) : makeCastEstimate(body, { estUsd: 0.3, perImage: [0.11, 0.11, 0.08], quote: 'f'.repeat(64) })),
      order: () => refusal(409, 'this is no longer the order that was quoted'),
    });
    await openViews(draftOf([]));
    await userEvent.click(await pricedButton(/^generate 3 views\b/i, '≈ $0.15'));
    await pricedButton(/^generate 3 views\b/i, '≈ $0.30');
    expect(ordersIn(seen), 'nothing is bought at the new price by itself').toHaveLength(1);
    expect(screen.getByRole('alert')).toHaveTextContent('nothing was bought');
  });

  it('one shape without a rate leaves the order without a figure — never $0 — and can still be bought', async () => {
    armBatches({ estimate: (_n, body) => HttpResponse.json(makeCastEstimate(body, { estUsd: null, unknownPrice: true, perImage: [0.0527, 0.0527, null] })) });
    await openViews(draftOf([]));
    await waitFor(() => expect(button(/^generate 3 views/i)).toBeEnabled());
    expect(button(/^generate 3 views/i)).toHaveTextContent('rate not on file');
    expect(screen.getByText(textWith('Price not set'))).toBeInTheDocument();
    expect(pageText()).not.toMatch(/\$0\.00|3 views ×|2 square/);
  });

  it('images an estimate leaves out are named', async () => {
    armBatches({ estimate: (_n, body) => HttpResponse.json(makeCastEstimate(body, { skipped: ['i005', 'i006'] })) });
    await openViews(draftOf([]));
    expect(await screen.findByText('Left out of this order: i005, i006.')).toBeInTheDocument();
  });

  it('refused views are not swept into the next order: that is asked for on the view itself', async () => {
    const refused = THREE.map((i) => ({ ...i, status: 'refused' as const, url: null, error: { kind: 'refused', message: 'content_policy_violation: violence' } }));
    const seen = recordRequests();
    armBatches();
    await openViews(draftOf(refused, [], [{ state: 'failed' }]));
    expect(screen.getAllByText(textWith("It may still bill — the provider doesn't say."))).toHaveLength(3);
    expect(screen.queryByRole('button', { name: /^(generate|redraw) \d/i })).not.toBeInTheDocument();
    await userEvent.click(slot(/^profile/i));
    await userEvent.click(await pricedButton(/^redraw\b/i, '≈ $0.05'));
    await waitFor(() => expect(ordered(seen)).toEqual([{ kind: 'views', heroId: HERO, views: [{ view: 'profile' }] }]));
  });
});

// ── Free: the set ───────────────────────────────────────────────────────────────────────────────

describe('Views — the set', () => {
  it('Remove from set is one PUT without the view and no order; it stays out, also in a browser that knows nothing of it, and can go back in', async () => {
    const seen = recordRequests();
    const first = await openViews(draftOf(THREE, IN));
    await userEvent.click(slot(/^profile/i));
    pressTwice(button('Remove from set'));
    await waitFor(() => expect(slot(/^profile/i)).toHaveAccessibleName('Profile view, empty, 1 take kept, not in the set'));
    expect(slot(/^profile/i), 'the keyboard\'s place is on the slot').toHaveFocus();
    expect(screen.getByText('3 of 7')).toBeInTheDocument();
    first.tell();
    await sleep(400);
    first.unmount();
    for (const key of ['step', 'slots', 'visit']) localStorage.removeItem(`kva-cast-${key}:${D}`);
    await openViews(first.state.draft);
    await sleep(300);
    expect(puts(seen), 'never put back by itself').toEqual([['i003', 'i005']]);
    expect((requestsTo(seen, 'PUT', `${DRAFT}/selection`)[0]!.json)).toEqual({ hero: HERO, views: ['i003', 'i005'], expect: { hero: HERO, views: IN } });

    await userEvent.click(slot(/^profile/i));
    const keep = button('Put it in the set');
    expect(keep).not.toHaveTextContent('$');
    await userEvent.click(keep);
    await waitFor(() => expect(slot(/^profile/i)).toHaveAccessibleName('Profile view, done, take 1 of 1'));
    expect(puts(seen)).toEqual([['i003', 'i005'], IN]);
    expect(changesIn(seen).map((r) => r.method), 'no order, nothing deleted').toEqual(['PUT', 'PUT']);
  });

  it('a view that was taken out is not sold again by the button that fills the set: it asks for what was never drawn', async () => {
    const seen = recordRequests();
    armBatches();
    await openViews(draftOf(THREE.slice(0, 2), IN.slice(0, 2)));
    await userEvent.click(slot(/^profile/i));
    await userEvent.click(button('Remove from set'));
    await waitFor(() => expect(slot(/^profile/i)).toHaveAccessibleName('Profile view, empty, 1 take kept, not in the set'));
    await pricedButton(/^redraw\b(?! \d)/i, '≈ $0.05'); // its own, for another take
    await userEvent.click(await pricedButton(/^generate 1 view\b/i, '≈ $0.04'));
    await waitFor(() => expect(ordered(seen)).toEqual([{ kind: 'views', heroId: HERO, views: [{ view: 'full-body' }] }]));

    expect(button('Put it in the set')).not.toHaveTextContent('$');
    await userEvent.click(button('Put it in the set'));
    await waitFor(() => expect(puts(seen)).toEqual([['i003'], IN.slice(0, 2)]));
    expect(ordersIn(seen)).toHaveLength(1);
  });

  it('a view from an earlier look says which take is of the chosen one, and only its own button would redraw it', async () => {
    const seen = recordRequests();
    await openViews(draftOf([view('i003', 'three-quarter', { parentId: OLD }), THREE[1]!, THREE[2]!, view('i006', 'three-quarter')], IN));
    expect(slot(/^three-quarter/i)).toHaveAccessibleName('Three-quarter view, done, take 1 of 2, from an earlier look');
    expect(screen.queryByRole('button', { name: /^(generate|redraw) \d/i })).not.toBeInTheDocument();
    await userEvent.click(slot(/^three-quarter/i));
    expect(screen.getByText('Take 2 is from your chosen look.')).toBeInTheDocument();
    await userEvent.click(button('Next take'));
    await waitFor(() => expect(slot(/^three-quarter/i)).toHaveAccessibleName('Three-quarter view, done, take 2 of 2'));
    expect(screen.queryByText(textWith('is from your chosen look'))).not.toBeInTheDocument();
    expect(puts(seen)).toEqual([['i006', 'i004', 'i005']]);
  });

  it('a replacement that stops two queued moves gets one alert and stays in the set', async () => {
    const seen = recordRequests();
    const takes = [...THREE, view('i006', 'three-quarter'), view('i007', 'three-quarter')];
    const { state } = await openViews(draftOf(takes, ['i007', 'i004', 'i005']));
    await userEvent.click(slot(/^three-quarter/i));
    const { open, opened } = gate();
    server.use(http.put('/api/cast/drafts/:id/selection', async () => { await opened; }));
    pressTwice(button('Previous take'));
    await waitFor(() => expect(puts(seen)).toHaveLength(1));
    state.draft = draftOf([...takes, view('i008', 'three-quarter')], ['i008', 'i004', 'i005']);
    open();
    await screen.findByRole('button', { name: 'Three-quarter view, done, take 4 of 4' });
    expect(puts(seen)).toHaveLength(1);
    expect(screen.getAllByText(textWith("Couldn't change the set — that view changed meanwhile."))).toHaveLength(1);
    expect(state.draft.selection.views[0]).toBe('i008');
  });

  it('a third press while the second PUT is in flight continues from its destination', async () => {
    const seen = recordRequests();
    const draft = draftOf([...THREE, view('i006', 'three-quarter'), view('i007', 'three-quarter'), view('i008', 'three-quarter')], ['i008', 'i004', 'i005']);
    const { state } = await openViews(draft);
    const { open, opened } = gate();
    let writes = 0;
    server.use(http.put('/api/cast/drafts/:id/selection', async () => {
      if (++writes === 2) await opened;
      // Let the usual handler check the set and update it.
    }));
    await userEvent.click(slot(/^three-quarter/i));
    pressTwice(button('Previous take'));
    await screen.findByText(textWith('take 3 of 4'));
    await waitFor(() => expect(writes).toBe(2));
    await userEvent.click(button('Previous take'));
    open();
    await waitFor(() => expect(state.draft.selection.views).toEqual(IN));
    expect(puts(seen).map((v) => v[0])).toEqual(['i007', 'i006', 'i003']);
    expect(ordersIn(seen)).toHaveLength(0);
  });

  it('another take is one PUT with that one in its place — and two presses are two takes back', async () => {
    const seen = recordRequests();
    const draft = draftOf([...THREE, view('i006', 'three-quarter'), view('i007', 'three-quarter')], ['i007', 'i004', 'i005']);
    await openViews(draft);
    await userEvent.click(slot(/^three-quarter/i));
    expect(screen.getByText(textWith('take 3 of 3'))).toBeInTheDocument();
    expect(button('Next take')).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(button('Next take'));
    await userEvent.click(button('Previous take'));
    expect(await screen.findByText(textWith('take 2 of 3'))).toBeInTheDocument();
    expect(puts(seen)).toEqual([['i006', 'i004', 'i005']]);

    await userEvent.click(button('Next take'));
    await screen.findByText(textWith('take 3 of 3'));
    pressTwice(button('Previous take'));
    expect(await screen.findByText(textWith('take 1 of 3'))).toBeInTheDocument();
    expect(button('Previous take'), 'the button at the end of the row keeps the keyboard\'s place').not.toBeDisabled();
    expect(puts(seen).at(-1)).toEqual(['i003', 'i004', 'i005']);
    await sleep(300);
    expect(puts(seen), 'and the newest does not push itself back in').toHaveLength(4);
    expect(ordersIn(seen)).toHaveLength(0);
  });

  it('a change that could not be saved is said, once, and the set on the page is the one that is saved', async () => {
    const seen = recordRequests();
    await openViews(draftOf(THREE, IN));
    server.use(http.put('/api/cast/drafts/:id/selection', () => refusal(409, 'another command is using this draft', 'wait for it')));
    await userEvent.click(slot(/^profile/i));
    await userEvent.click(button('Remove from set'));
    expect(await screen.findByText(textWith("Couldn't change the set — another command is using this draft — wait for it"))).toBeInTheDocument();
    expect(slot(/^profile/i)).toHaveAccessibleName('Profile view, done, take 1 of 1');
    await sleep(300);
    expect(puts(seen), 'the set had not moved: the same again would be refused again').toHaveLength(1);
  });

  it('an extra view has a slot until it is removed, and the slot survives a reload', async () => {
    const seen = recordRequests();
    armBatches();
    const first = await openViews(draftOf(THREE, IN));
    await userEvent.click(button('Add a view'));
    await userEvent.click(button('Custom…'));
    await userEvent.type(screen.getByRole('textbox', { name: 'What should it show?' }), 'one hand raised{Enter}');
    expect(slot(/^custom view/i)).toHaveFocus();
    expect(changesIn(seen), 'a slot is not an order').toEqual([]);
    first.unmount();

    await openViews(draftOf(THREE, IN));
    await userEvent.click(await pricedButton(/^generate 1 view\b/i, '≈ $0.05'));
    await waitFor(() => expect(ordered(seen)).toEqual([{ kind: 'views', heroId: HERO, views: [{ view: 'custom', text: 'one hand raised' }] }]));
    await userEvent.click(slot(/^custom view/i));
    await userEvent.click(button('Remove from set'));
    await waitFor(() => expect(screen.queryByRole('button', { name: /^custom view/i })).not.toBeInTheDocument());
    expect(puts(seen), 'there was nothing of it in the set').toEqual([]);
    expect(document.activeElement).not.toBe(document.body);
  });

  it('a custom view is redrawn with the words it was drawn with', async () => {
    const seen = recordRequests();
    armBatches();
    const prompt = (viewPrompt as (o: object) => string)({ brief: { description: 'A baker' }, style: STYLE_PRESETS[0]!.id, view: 'custom', text: 'asleep on the flour sacks' });
    await openViews(draftOf([...THREE, view('i006', 'custom', { prompt })], [...IN, 'i006']));
    await userEvent.click(slot(/^custom view/i));
    expect(screen.getByText('“asleep on the flour sacks”')).toBeInTheDocument();
    await userEvent.click(await pricedButton(/^redraw\b/i, '≈ $0.05'));
    await waitFor(() => expect(ordered(seen)).toEqual([{ kind: 'views', heroId: HERO, views: [{ view: 'custom', text: 'asleep on the flour sacks' }] }]));
  });

  it('adding a view that was taken out brings its picture back for nothing', async () => {
    const seen = recordRequests();
    await openViews(draftOf([...THREE, view('i006', 'back')], [...IN, 'i006']));
    await userEvent.click(slot(/^back view/i));
    await userEvent.click(button('Remove from set'));
    await waitFor(() => expect(screen.queryByRole('button', { name: /^back view/i })).not.toBeInTheDocument());
    await userEvent.click(button('Add a view'));
    await userEvent.click(button('Back'));
    await waitFor(() => expect(puts(seen)).toEqual([IN, [...IN, 'i006']]));
    expect(await screen.findByRole('button', { name: 'Back view, done, take 1 of 1' })).toHaveFocus();
    expect(screen.queryByRole('button', { name: /^generate/i })).not.toBeInTheDocument();
  });

  it('a custom view comes back like that with the same words; other words are another view, to be drawn', async () => {
    const seen = recordRequests();
    const prompt = (viewPrompt as (o: object) => string)({ brief: { description: 'A baker' }, style: STYLE_PRESETS[0]!.id, view: 'custom', text: 'waving' });
    await openViews(draftOf([...THREE, view('i006', 'custom', { prompt })], IN));
    const addCustom = async (text: string) => {
      await userEvent.click(button('Add a view'));
      await userEvent.click(button('Custom…'));
      await userEvent.type(screen.getByRole('textbox', { name: 'What should it show?' }), `${text}{Enter}`);
    };
    await addCustom('asleep');
    expect(slot(/^custom view/i)).toHaveAccessibleName('Custom view, empty');
    await pricedButton(/^generate 1 view\b/i, '≈ $0.05');
    await userEvent.click(slot(/^custom view/i));
    await userEvent.click(button('Remove from set'));
    await waitFor(() => expect(screen.queryByRole('button', { name: /^custom view/i })).not.toBeInTheDocument());
    expect(puts(seen)).toEqual([]);

    await addCustom('waving');
    expect(await screen.findByRole('button', { name: 'Custom view, done, take 1 of 1' })).toBeInTheDocument();
    expect(puts(seen)).toEqual([[...IN, 'i006']]);
    expect(screen.queryByRole('button', { name: /^generate/i })).not.toBeInTheDocument();
  });

  it('one that only an earlier look has a take of gets its slot, which says so: what it shows is for the person to choose', async () => {
    const seen = recordRequests();
    await openViews(draftOf([...THREE, view('i006', 'back', { parentId: OLD })], IN));
    await userEvent.click(button('Add a view'));
    await userEvent.click(button('Back'));
    expect(slot(/^back view/i)).toHaveAccessibleName('Back view, empty, 1 take kept, not in the set');
    await pricedButton(/^generate 1 view\b/i, '≈ $0.04');
    expect(changesIn(seen)).toEqual([]);
    await userEvent.click(slot(/^back view/i));
    await userEvent.click(button('Put it in the set'));
    await waitFor(() => expect(slot(/^back view/i)).toHaveAccessibleName('Back view, done, take 1 of 1, from an earlier look'));
    expect(puts(seen)).toEqual([[...IN, 'i006']]);
  });

  it('a slot that was added here is held by its view from then on: taken out in another browser, it is gone here, too', async () => {
    const { land } = await openViews(draftOf(THREE, IN));
    await userEvent.click(button('Add a view'));
    await userEvent.click(button('Back'));
    const back = [...THREE, view('i006', 'back', { batchId: 'b003', status: 'refused', url: null, error: { kind: 'refused', message: 'content_policy_violation: violence' } })];
    land(draftOf(back, IN, [{}, { id: 'b003', state: 'failed' }]));
    await waitFor(() => expect(slot(/^back view/i), 'nothing filled it: it stays, and says why').toHaveAccessibleName('Back view, refused'));
    const drawn = [...back, view('i007', 'back', { batchId: 'b004' })];
    land(draftOf(drawn, [...IN, 'i007'], [{}, { id: 'b003', state: 'failed' }, { id: 'b004' }]));
    await waitFor(() => expect(slot(/^back view/i)).toHaveAccessibleName('Back view, done, take 1 of 1'));
    land(draftOf(drawn, IN, [{}, { id: 'b003', state: 'failed' }, { id: 'b004' }]));
    await waitFor(() => expect(screen.queryByRole('button', { name: /^back view/i })).not.toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /^generate/i }), 'and is not for sale').not.toBeInTheDocument();
  });

  it('a pending custom view of another look never substitutes its words into a new purchase', async () => {
    const seen = recordRequests();
    armBatches();
    localStorage.setItem(`kva-cast-slots:${D}`, JSON.stringify([{ view: 'custom', text: 'jumping' }]));
    const prompt = (viewPrompt as (o: object) => string)({ brief: { description: 'A baker' }, style: STYLE_PRESETS[0]!.id, view: 'custom', text: 'waving' });
    const busy = view('i006', 'custom', { batchId: 'b003', parentId: OLD, ...drawing, prompt });
    await openViews(draftOf([...THREE, busy], IN, [{}, { id: 'b003', parentId: OLD, state: 'running' }]));
    await userEvent.click(await pricedButton(/^(generate|redraw) 1 view\b/i, '≈ $0.05'));
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
    expect(ordered(seen)).toEqual([{ kind: 'views', heroId: HERO, views: [{ view: 'custom', text: 'jumping' }] }]);
  });

  it.each(['storage', 'snapshot'] as const)('a Back slot removed in another tab stays recoverable without being bought here on %s', async (via) => {
    const seen = recordRequests();
    armBatches();
    const key = `kva-cast-slots:${D}`;
    localStorage.setItem(key, JSON.stringify([{ view: 'back' }]));
    const abandoned = view('i006', 'back', { parentId: OLD, status: 'abandoned', url: null, error: { kind: 'transient', message: 'timed out' } });
    const draft = draftOf([abandoned], [], [{ parentId: OLD, state: 'failed' }]);
    await openViews(draft);
    await waitFor(() => expect(button(/^generate 4 views/i)).toBeEnabled());
    localStorage.setItem(key, '[]');
    if (via === 'storage') act(() => { window.dispatchEvent(new StorageEvent('storage', { key, newValue: '[]' })); });
    else act(() => { MockEventSource.emit(`${DRAFT}/events`, { type: 'snapshot', draft: { ...draft, brief: { ...draft.brief, name: 'Charlotte' } } }); });
    await sleep(100);
    expect(button('Check again')).toBeEnabled();
    await userEvent.click(button(/^generate \d+ views/i));
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
    expect(ordered(seen)).toEqual([{ kind: 'views', heroId: HERO, views: [{ view: 'three-quarter' }, { view: 'profile' }, { view: 'full-body' }] }]);
  });

  it('a different tab adding a view never adds it to a purchase here, even when this tab adds its own view', async () => {
    const seen = recordRequests();
    armBatches();
    await openViews(draftOf(THREE, IN));
    const key = `kva-cast-slots:${D}`;
    const newValue = JSON.stringify([{ view: 'back' }]);
    localStorage.setItem(key, newValue);
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key, newValue })); });
    await userEvent.click(button('Add a view'));
    await userEvent.click(button('Expression'));
    await waitFor(() => expect(button(/^generate \d+ views?/i)).toBeEnabled());
    await userEvent.click(button(/^generate \d+ views?/i));
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
    expect(ordered(seen)).toEqual([{ kind: 'views', heroId: HERO, views: [{ view: 'expression' }] }]);
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([{ view: 'back' }, { view: 'expression' }]);
  });

  it('the front is changed on the Look step, and has nothing to buy or remove', async () => {
    await openViews(draftOf(THREE, IN));
    await userEvent.click(slot(/^front/i));
    expect(screen.queryByRole('button', { name: /redraw|generate|remove from set/i })).not.toBeInTheDocument();
    await userEvent.click(button('Change look'));
    await focusedOnStep('look');
  });

  it.each(['[{"view":"front"},{"view":"custom"},{"view":"nope"},null]', 'not json', '{"added":[{"view":"back"}]}', '"x"'])(
    'damaged notes are no notes: %s', async (stored) => {
      localStorage.setItem(`kva-cast-slots:${D}`, stored);
      await openViews(draftOf(THREE, IN));
      expect(within(screen.getByRole('list', { name: 'Reference views' })).getAllByRole('button', { pressed: false })).toHaveLength(4);
    });
});

// ── The set is the draft's ──────────────────────────────────────────────────────────────────────

describe('Views — the set the draft comes with', () => {
  const running = (done: number, views: string[]) => draftOf(THREE.map((i, k) => (k < done ? i : { ...i, ...drawing })), views, [{ state: 'running' }]);
  const put = (seen: ReturnType<typeof recordRequests>) => requestsTo(seen, 'PUT', `${DRAFT}/selection`).map((r) => r.json as CastSelectionBody);

  it('a view that arrives is in it already: it is shown, and this page writes nothing', async () => {
    const seen = recordRequests();
    const { land } = await openViews(running(0, []));
    land(running(1, ['i003']));
    expect(await screen.findByRole('button', { name: 'Three-quarter view, done, take 1 of 1' })).toBeInTheDocument();
    land(draftOf(THREE, IN));
    expect(await screen.findByText('4 of 7')).toBeInTheDocument();
    await sleep(300);
    expect(changesIn(seen)).toEqual([]);
  });

  it('opened where nothing is known of it: the older take that was chosen stays, what was taken out stays out — and nothing is written', async () => {
    const seen = recordRequests();
    const { tell } = await openViews(draftOf([...THREE, view('i006', 'three-quarter')], ['i003', 'i005']));
    expect(slot(/^three-quarter/i)).toHaveAccessibleName('Three-quarter view, done, take 1 of 2');
    expect(slot(/^profile/i)).toHaveAccessibleName('Profile view, empty, 1 take kept, not in the set');
    tell();
    await sleep(400);
    expect(changesIn(seen)).toEqual([]);
  });

  it('a look chosen in another tab while a take is being changed here: the new look stays, and the take is changed', async () => {
    const seen = recordRequests();
    const { state } = await openViews(draftOf([...THREE, view('i006', 'three-quarter')], ['i006', 'i004', 'i005']));
    await userEvent.click(slot(/^three-quarter/i));
    state.draft = { ...state.draft, selection: { ...state.draft.selection, hero: OLD } }; // and nobody has told this page yet
    await userEvent.click(button('Previous take'));
    await waitFor(() => expect(state.draft.selection).toMatchObject({ hero: OLD, views: IN }));
    expect(put(seen)).toEqual([
      { hero: HERO, views: IN, expect: { hero: HERO, views: ['i006', 'i004', 'i005'] } },
      { hero: OLD, views: IN, expect: { hero: OLD, views: ['i006', 'i004', 'i005'] } },
    ]);
    await waitFor(() => expect(screen.getAllByText('From an earlier look'), 'the page shows the draft as it is').toHaveLength(3));
    expect(screen.queryByText(textWith("Couldn't change the set"))).not.toBeInTheDocument();
  });

  it('a view that arrived the moment before is not dropped by a change worked out without it', async () => {
    const { state } = await openViews(running(1, ['i003']));
    await userEvent.click(slot(/^three-quarter/i));
    state.draft = running(2, ['i003', 'i004']);
    await userEvent.click(button('Remove from set'));
    await waitFor(() => expect(state.draft.selection.views).toEqual(['i004']));
    expect(await screen.findByRole('button', { name: 'Profile view, done, take 1 of 1' })).toBeInTheDocument();
  });

  it.each([
    ['taken out', ['i006', 'i004', 'i005'], 'Remove from set'],
    ['changed for another take', ['i006', 'i004', 'i005'], 'Previous take'],
    ['put in', ['i004', 'i005'], 'Put it in the set'],
  ])('a view %s while a newer take of it arrives: that one has not been seen, so it stays, and the page says so', async (_what, set, press) => {
    const seen = recordRequests();
    const takes = [...THREE, view('i006', 'three-quarter')];
    const { state } = await openViews(draftOf([...takes, view('i007', 'three-quarter', { batchId: 'b003', ...drawing })], set, [{}, { id: 'b003', state: 'running' }]));
    await userEvent.click(slot(/^three-quarter/i));
    state.draft = draftOf([...takes, view('i007', 'three-quarter', { batchId: 'b003' })], ['i007', 'i004', 'i005'], [{}, { id: 'b003' }]); // nobody has told this page yet
    const before = JSON.stringify(state.draft);
    await userEvent.click(button(press));
    expect(await screen.findByText("Couldn't change the set — that view changed meanwhile. What it holds now is on screen.")).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Three-quarter view, done, take 3 of 3' })).toBeInTheDocument();
    expect(JSON.stringify(state.draft), 'nothing was written').toBe(before);
    expect(puts(seen), 'the one that was refused').toHaveLength(1);
  });

  it('a change somebody else has made already is not made again', async () => {
    const seen = recordRequests();
    const { state } = await openViews(draftOf(THREE, IN));
    await userEvent.click(slot(/^profile/i));
    state.draft = draftOf(THREE, ['i003', 'i005']);
    await userEvent.click(button('Remove from set'));
    await waitFor(() => expect(slot(/^profile/i)).toHaveAccessibleName('Profile view, empty, 1 take kept, not in the set'));
    expect(puts(seen)).toHaveLength(1);
    expect(screen.queryByText(textWith("Couldn't change the set"))).not.toBeInTheDocument();
  });

  it.each([
    ['Remove from set', ['i006', 'i004', 'i005']],
    ['Previous take', ['i006', 'i004', 'i005']],
    ['Put it in the set', ['i004', 'i005']],
  ] as const)('%s waits for another write: the take that arrived in the queue is never changed unseen', async (press, selected) => {
    const seen = recordRequests();
    const takes = [...THREE, view('i006', 'three-quarter')];
    const { state } = await openViews(draftOf(takes, [...selected]));
    // The first write gets a conflict, then succeeds with the new three-quarter take still in the set.
    const { open, opened } = gate();
    server.use(http.put('/api/cast/drafts/:id/selection', async () => { await opened; server.use(selectionRoute(state)); return refusal(409, SET_MOVED); }));
    await userEvent.click(slot(/^profile/i));
    await userEvent.click(button('Remove from set'));
    await waitFor(() => expect(put(seen)).toHaveLength(1));
    await userEvent.click(slot(/^three-quarter/i));
    await userEvent.click(button(press));
    state.draft = draftOf([...takes, view('i007', 'three-quarter')], ['i007', 'i004', 'i005']);
    open();
    expect(await screen.findByText("Couldn't change the set — that view changed meanwhile. What it holds now is on screen.")).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Three-quarter view, done, take 3 of 3' })).toBeInTheDocument();
    expect(puts(seen)).toEqual([selected.filter((v) => v !== 'i004'), ['i007', 'i005']]);
    expect(state.draft.selection.views).toEqual(['i007', 'i005']);
  });

  it('Put it in the set queues the exact take offered, even when a newer one is kept beside it', async () => {
    const seen = recordRequests();
    const takes = [...THREE, view('i006', 'three-quarter')];
    const { state } = await openViews(draftOf(takes, ['i004', 'i005']));
    const { open, opened } = gate();
    server.use(http.put('/api/cast/drafts/:id/selection', async () => { await opened; server.use(selectionRoute(state)); return refusal(409, SET_MOVED); }));
    await userEvent.click(slot(/^profile/i));
    await userEvent.click(button('Remove from set'));
    await waitFor(() => expect(put(seen)).toHaveLength(1));
    await userEvent.click(slot(/^three-quarter/i));
    await userEvent.click(button('Put it in the set'));
    // The other tab has removed Full body and set another Three-quarter aside.
    state.draft = draftOf([...takes, view('i007', 'three-quarter')], ['i004']);
    open();
    await waitFor(() => expect(puts(seen)).toHaveLength(3));
    expect(puts(seen)).toEqual([['i005'], [], ['i006']]);
    expect(await screen.findByRole('button', { name: 'Three-quarter view, done, take 2 of 3' })).toBeInTheDocument();
  });

  it('a set that moves every time is given up after three tries, and that is said', async () => {
    const seen = recordRequests();
    const { state } = await openViews(draftOf(THREE, IN));
    server.use(http.put('/api/cast/drafts/:id/selection', () => {
      state.draft = draftOf(THREE, state.draft.selection.views.length > 2 ? ['i003', 'i004'] : IN);
      return refusal(409, SET_MOVED, 'reload it');
    }));
    await userEvent.click(slot(/^profile/i));
    await userEvent.click(button('Remove from set'));
    expect(await screen.findByText(textWith(`Couldn't change the set — ${SET_MOVED} — reload it`))).toBeInTheDocument();
    await sleep(300);
    expect(puts(seen)).toHaveLength(3);
  });

  it('views that land while another look is being chosen do not bring the old look back', async () => {
    const seen = recordRequests();
    const { state, land } = await openViews(running(0, []), 'look');
    const { open, opened } = gate();
    server.use(http.put('/api/cast/drafts/:id/selection', async () => { await opened; server.use(selectionRoute(state)); return refusal(409, SET_MOVED); }));
    await userEvent.click(within(screen.getByRole('radiogroup', { name: 'Looks' })).getByRole('radio', { name: /^Look 1,/ }));
    await userEvent.click(railButton(/use this look/i));
    await waitFor(() => expect(puts(seen)).toHaveLength(1));
    land(draftOf(THREE, IN)); // they join the set, which is another one now than this page sent back
    open();
    await focusedOnStep('views');
    expect(put(seen)).toEqual([
      { hero: OLD, views: [], expect: { hero: HERO, views: [] } },
      { hero: OLD, views: IN, expect: { hero: HERO, views: IN } },
    ]);
    expect(await screen.findAllByText('From an earlier look')).toHaveLength(3);
  });

  it('a saved draft keeps its set as it was saved, and takes no order', async () => {
    const seen = recordRequests();
    await openViews(draftOf(THREE, ['i003'], [{}], { status: 'committed', commit: { slug: 'bea', mode: 'create' } }));
    await userEvent.click(slot(/^three-quarter/i));
    await sleep(300);
    expect(screen.queryByRole('button', { name: /generate|redraw|remove|add a view|put it in/i })).not.toBeInTheDocument();
    expect(screen.getByText(textWith('This draft is closed'))).toBeInTheDocument();
    expect([...changesIn(seen), ...estimatesIn(seen)]).toEqual([]);
  });
});

// ── A batch under way, and one nobody heard back from ───────────────────────────────────────────

describe('Views — under way', () => {
  const queued = () => draftOf(THREE.map((i) => ({ ...i, status: 'pending' as const, url: null, provenance: { ...makeCastImage().provenance, submits: 0, requestId: null } })), [], [{ state: 'queued' }]);

  it('a queued batch is called off for nothing, and its slots are open again', async () => {
    const seen = recordRequests();
    const { state } = await openViews(queued());
    server.use(http.post('/api/cast/drafts/:id/batches/:bid/cancel', () => {
      state.draft = draftOf(THREE.map((i) => ({ ...i, status: 'not-sent' as const, url: null, provenance: { ...makeCastImage().provenance, submits: 0, requestId: null } })), [], [{ state: 'cancelled' }]);
      return HttpResponse.json({ cancelled: true, state: 'cancelled' });
    }));
    expect(screen.getByText('No charge if cancelled before sending. Images already sent may still bill.')).toBeInTheDocument();
    expect(screen.getByText('Views keep generating while you write.')).toBeInTheDocument();
    await userEvent.click(button('Cancel drawing three-quarter, profile, full body'));
    await pricedButton(/^generate 3 views\b/i, '≈ $0.15');
    expect(slot(/^profile/i)).toHaveAccessibleName('Profile view, cancelled');
    expect(changesIn(seen).map((r) => [r.method, r.path, r.body])).toEqual([['POST', `${DRAFT}/batches/b002/cancel`, '']]);
  });

  it('one that is running says what a cancel cannot take back; the keyboard keeps its place when it ends', async () => {
    const { land } = await openViews(draftOf(THREE.map((i) => ({ ...i, ...drawing })), [], [{ state: 'running' }]));
    expect(screen.getByText(textWith('The ones in flight may still bill'))).toBeInTheDocument();
    button(/^cancel drawing/i).focus();
    land(draftOf(THREE, IN));
    await waitFor(() => expect(screen.queryByRole('button', { name: /^cancel drawing/i })).not.toBeInTheDocument());
    expect(screen.getByRole('group', { name: 'Drawing the views' })).toHaveFocus();
  });

  it('one that is running names every view it was asked for, though one of them will not come and has no slot', async () => {
    const refused = view('i003', 'back', { status: 'refused', url: null, error: { kind: 'refused', message: 'content_policy_violation: violence' } });
    await openViews(draftOf([refused, view('i004', 'expression', drawing)], [], [{ state: 'running' }]));
    expect(screen.queryByRole('button', { name: /^back view/i })).not.toBeInTheDocument();
    expect(screen.getByText(textWith('2 views · expression, back'))).toBeInTheDocument();
    expect(button('Cancel drawing expression, back')).toBeInTheDocument();
  });

  it('one that cannot end says why, once, on every step: nothing can be saved or discarded under it', async () => {
    const stuck = "The image job ended, but its journal cannot be read. Check the draft folder's permissions.";
    await openViews(draftOf(THREE.map((i) => ({ ...i, ...drawing })), [], [{ state: 'running', error: stuck }], { lastError: stuck }));
    expect(within(screen.getByRole('group', { name: 'Drawing the views' })).getByText(stuck), 'beside the batch').toBeInTheDocument();
    for (const step of ['Profile', 'Save', 'Look', 'Views']) {
      await userEvent.click(stepButton(step));
      expect(screen.getAllByText(stuck), step).toHaveLength(1);
    }
  });

  it('an abandoned extra from the old look stays recoverable and never joins the paid batch on its own', async () => {
    const seen = recordRequests();
    const abandoned = view('i003', 'back', { parentId: OLD, status: 'abandoned', url: null, error: { kind: 'transient', message: 'timed out' } });
    armBatches();
    server.use(http.post('/api/cast/drafts/:id/batches/:bid/retrieve', () => refusal(409, 'another command holds this draft')));
    await openViews(draftOf([abandoned], [], [{ parentId: OLD, state: 'failed' }]));
    await userEvent.click(button('Check again'));
    await waitFor(() => expect(changesIn(seen).map((r) => r.path)).toEqual([`${DRAFT}/batches/b002/retrieve`]));
    expect(ordersIn(seen)).toHaveLength(0);
    await waitFor(() => expect(button(/^generate \d+ views/i)).toBeEnabled());
    await userEvent.click(button(/^generate \d+ views/i));
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
    expect(ordered(seen)).toEqual([{ kind: 'views', heroId: HERO, views: [{ view: 'three-quarter' }, { view: 'profile' }, { view: 'full-body' }] }]);
    expect(estimatesIn(seen).every((r) => !JSON.stringify(r.json).includes('"back"'))).toBe(true);
  });

  it('Check again asks once, for its own batch, and orders nothing; what it brings is in the set', async () => {
    const seen = recordRequests();
    const lost = view('i003', 'three-quarter', { status: 'abandoned', url: null, error: { kind: 'transient', message: 'timed out' } });
    const others = THREE.slice(1);
    const check = (state: CastBatch['state']): Partial<CastBatch> => ({ id: 'b003', kind: 'retrieve', state, imageIds: ['i003'], estUsd: 0 });
    const { state, land } = await openViews(draftOf([lost, ...others], ['i004', 'i005'], [{ state: 'partial' }]));
    server.use(http.post('/api/cast/drafts/:id/batches/:bid/retrieve', () => {
      state.draft = draftOf([lost, ...others], ['i004', 'i005'], [{ state: 'partial' }, check('queued')]);
      return HttpResponse.json({ batch: makeCastBatch(check('queued')), queued: { id: 'j3', position: 0 }, estUsd: 0 }, { status: 202 });
    }));
    await sleep(300);
    expect(screen.queryByRole('button', { name: /^(generate|redraw)/i }), 'it may have been paid for: not offered again').not.toBeInTheDocument();
    pressTwice(button('Check again'));
    expect(await screen.findByRole('button', { name: 'Checking…' })).toBeDisabled();
    await sleep(200);
    land(draftOf([THREE[0]!, ...others], IN, [{ state: 'done' }, check('done')]));
    expect(await screen.findByRole('button', { name: 'Three-quarter view, done, take 1 of 1' })).toBeInTheDocument();
    expect(changesIn(seen).map((r) => [r.method, r.path])).toEqual([['POST', `${DRAFT}/batches/b002/retrieve`]]);
  });

  it('of two batches that each left one behind, each can be asked', async () => {
    const seen = recordRequests();
    const lost = { status: 'abandoned' as const, url: null, error: { kind: 'transient', message: 'timed out' } };
    server.use(http.post('/api/cast/drafts/:id/batches/:bid/retrieve', () => refusal(409, 'another command holds this draft')));
    await openViews(draftOf([view('i003', 'three-quarter', lost), view('i006', 'three-quarter', { batchId: 'b003', ...lost })], [], [{ state: 'failed' }, { id: 'b003', state: 'failed' }]));
    expect(screen.getAllByRole('button', { name: 'Check again' })).toHaveLength(2);
    for (const k of [0, 1]) {
      await userEvent.click(screen.getAllByRole('button', { name: 'Check again' })[k]!);
      await waitFor(() => expect(changesIn(seen)).toHaveLength(k + 1));
      await waitFor(() => expect(screen.getAllByRole('button', { name: 'Check again' })).toHaveLength(2));
    }
    expect(changesIn(seen).map((r) => r.path)).toEqual([`${DRAFT}/batches/b002/retrieve`, `${DRAFT}/batches/b003/retrieve`]);
  });

  it('is announced like the looks are', async () => {
    const { land } = await openViews(draftOf(THREE.map((i) => ({ ...i, ...drawing })), [], [{ state: 'running' }]));
    expect(screen.getByTestId('announcer')).toHaveTextContent('Generating 3 views.');
    land(draftOf([THREE[0]!, THREE[1]!, { ...THREE[2]!, status: 'refused', url: null, error: { kind: 'refused', message: 'x' } }], [], [{ state: 'partial' }]));
    await waitFor(() => expect(screen.getByTestId('announcer')).toHaveTextContent('2 of 3 views ready — 1 refused.'));
  });

  it('moving between the steps sends nothing', async () => {
    const seen = recordRequests();
    await openViews(draftOf(THREE, IN));
    await userEvent.click(stepButton('Look'));
    await focusedOnStep('look');
    await userEvent.click(stepButton('Views'));
    await focusedOnStep('views');
    await userEvent.click(slot(/^profile/i));
    await sleep(200);
    expect(changesIn(seen)).toEqual([]);
  });
});
