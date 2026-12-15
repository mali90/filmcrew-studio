// The Views step inside its page, judged by what leaves the browser: every request is recorded at msw and
// counted. (The first claims about the step — the order of three, the cap, a batch that lands at once — are in
// pages/CastCreator.views.test.tsx; here is every request it can make, and what makes it make none.)
//
// SPEC (A3-6, ux-spec §3.3, §3.7, §5):
//   · an order's source is ALWAYS the look that is chosen now — never a view, never the look a view came from
//   · Generate asks for exactly the open slots, in send order, at the quoted price, once
//   · the set is written by PUT …/selection alone: one PUT per decision, none of them an order
//   · a finished view joins the set by itself, once; what the person decided is not undone — not by a newer
//     read, not after a reload, not by another tab, not by a look chosen meanwhile
//   · a join that could not be saved is said on every step, and tried again
//   · an unpriced view says so, and never $0 · Check again and Cancel buy nothing · a saved draft takes nothing
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CastBatch, CastDraft, CastImage, CastOrderBody, CastViewId } from '../../../../../shared/api-types';
import { STYLE_PRESETS } from '../../../../../shared/cast-styles';
import { viewPrompt } from '../../../../../../src/lib/cast-prompts.js';
import { armBatches, changesIn, estimatesIn, gate, orderedBody, ordersIn, quotesItself, recordRequests, refusal, requestsTo, TOKEN } from '../../../test/cast';
import { focusedOnStep, pricedButton, railButton, renderCreator, stepButton } from '../../../test/creator';
import { CAST_DRAFT_ID as D, makeCastBatch, makeCastDraft, makeCastEstimate, makeCastImage } from '../../../test/fixtures';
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
    http.put('/api/cast/drafts/:id/selection', async ({ request }) => {
      state.draft = { ...state.draft, selection: (await request.json()) as CastDraft['selection'] };
      return HttpResponse.json({ draft: state.draft });
    }),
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
const puts = (seen: ReturnType<typeof recordRequests>) => requestsTo(seen, 'PUT', `${DRAFT}/selection`).map((r) => (r.json as CastDraft['selection']).views);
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

  it('what the order of one view came to is not said of another', async () => {
    const seen = recordRequests();
    armBatches({ order: () => refusal(502, 'bad gateway') });
    await openViews(draftOf(THREE, IN));
    await userEvent.click(slot(/^three-quarter/i));
    await userEvent.click(await pricedButton(/^redraw\b/i, '≈ $0.05'));
    expect(await screen.findByRole('button', { name: 'Retry the same order' })).toBeInTheDocument();
    await userEvent.click(slot(/^profile/i));
    await pricedButton(/^redraw\b/i, '≈ $0.05');
    expect(screen.queryByText(textWith('the order may have been accepted'))).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry the same order' }), 'it would order the other view').not.toBeInTheDocument();
    expect(ordered(seen)).toEqual([{ kind: 'views', heroId: HERO, views: [{ view: 'three-quarter' }] }]);
  });

  it('Redraw of a view from an earlier look is one view, drawn from the look that is chosen NOW', async () => {
    const seen = recordRequests();
    armBatches();
    await openViews(draftOf([view('i003', 'three-quarter', { parentId: OLD }), THREE[1]!, THREE[2]!], IN));
    expect(screen.getAllByText('From an earlier look')).toHaveLength(1);
    await userEvent.click(slot(/^three-quarter/i));
    expect(button(/^redraw 1 view from the new look/i)).toBeInTheDocument();
    await userEvent.click(await pricedButton(/^redraw\b(?! \d)/i, '≈ $0.05'));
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
  it('Remove from set is one PUT without the view and no order; it stays out after a reload, and can go back in', async () => {
    const seen = recordRequests();
    const first = await openViews(draftOf(THREE, IN));
    await userEvent.click(slot(/^profile/i));
    pressTwice(button('Remove from set'));
    await waitFor(() => expect(slot(/^profile/i)).toHaveAccessibleName('Profile view, empty'));
    expect(slot(/^profile/i), 'the keyboard\'s place is on the slot').toHaveFocus();
    expect(screen.getByText('3 of 7')).toBeInTheDocument();
    first.tell();
    await sleep(400);
    first.unmount();
    await openViews(first.state.draft);
    await sleep(300);
    expect(puts(seen), 'never put back by itself').toEqual([['i003', 'i005']]);

    await userEvent.click(slot(/^profile/i));
    const keep = button('Put it in the set');
    expect(keep).not.toHaveTextContent('$');
    await userEvent.click(keep);
    await waitFor(() => expect(slot(/^profile/i)).toHaveAccessibleName('Profile view, done, take 1 of 1'));
    expect(puts(seen)).toEqual([['i003', 'i005'], IN]);
    expect(changesIn(seen).map((r) => r.method), 'no order, nothing deleted').toEqual(['PUT', 'PUT']);
  });

  it('another take is one PUT with that one in its place — and two presses are two takes back', async () => {
    const seen = recordRequests();
    const draft = draftOf([...THREE, view('i006', 'three-quarter'), view('i007', 'three-quarter')], ['i007', 'i004', 'i005']);
    const { state } = await openViews(draft);
    await userEvent.click(slot(/^three-quarter/i));
    expect(screen.getByText(textWith('take 3 of 3'))).toBeInTheDocument();
    expect(button('Next take')).toHaveAttribute('aria-disabled', 'true');
    await userEvent.click(button('Next take'));
    await userEvent.click(button('Previous take'));
    expect(await screen.findByText(textWith('take 2 of 3'))).toBeInTheDocument();
    expect(puts(seen)).toEqual([['i006', 'i004', 'i005']]);

    state.draft = draft;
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

  it('a change that could not be saved is said, and the set on the page is the one that is saved', async () => {
    await openViews(draftOf(THREE, IN));
    server.use(http.put('/api/cast/drafts/:id/selection', () => refusal(409, 'another command is using this draft', 'wait for it')));
    await userEvent.click(slot(/^profile/i));
    await userEvent.click(button('Remove from set'));
    expect(await screen.findByText(textWith("Couldn't change the set — another command is using this draft — wait for it"))).toBeInTheDocument();
    expect(slot(/^profile/i)).toHaveAccessibleName('Profile view, done, take 1 of 1');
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
    expect(await screen.findByRole('button', { name: 'Back view, done, take 1 of 1' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^generate/i })).not.toBeInTheDocument();
  });

  it('the front is changed on the Look step, and has nothing to buy or remove', async () => {
    await openViews(draftOf(THREE, IN));
    await userEvent.click(slot(/^front/i));
    expect(screen.queryByRole('button', { name: /redraw|generate|remove from set/i })).not.toBeInTheDocument();
    await userEvent.click(button('Change look'));
    await focusedOnStep('look');
  });

  it.each(['{"added":[{"view":"front"},{"view":"custom"},{"view":"nope"},null],"settled":{"profile":7,"x":{}}}', 'not json', '[]', '"x"'])(
    'damaged notes are no notes: %s', async (stored) => {
      localStorage.setItem(`kva-cast-slots:${D}`, stored);
      await openViews(draftOf(THREE, IN));
      expect(within(screen.getByRole('list', { name: 'Reference views' })).getAllByRole('button', { pressed: false })).toHaveLength(4);
    });
});

// ── Finished views join by themselves ───────────────────────────────────────────────────────────

describe('Views — a finished view joins the set', () => {
  const running = (done: number) => draftOf(THREE.map((i, k) => (k < done ? i : { ...i, ...drawing })), [], [{ state: 'running' }]);

  it('the first take of a slot is chosen through exactly one PUT', async () => {
    const seen = recordRequests();
    const { land, state, tell } = await openViews(running(0));
    await sleep(200);
    expect(puts(seen)).toEqual([]);
    land(running(1));
    await waitFor(() => expect(puts(seen)).toEqual([['i003']]));
    expect(await screen.findByRole('button', { name: 'Three-quarter view, done, take 1 of 1' })).toBeInTheDocument();
    for (let n = 0; n < 3; n += 1) { tell(); await sleep(200); }
    expect(puts(seen), 'not once per read').toHaveLength(1);
    land({ ...running(3), selection: state.draft.selection });
    await waitFor(() => expect(puts(seen)).toEqual([['i003'], IN]));
    expect(ordersIn(seen)).toEqual([]);
  });

  it('views that land while another look is being chosen do not bring the old look back', async () => {
    const seen = recordRequests();
    const { land, state } = await openViews(running(0), 'look');
    const { open, opened } = gate();
    server.use(http.put('/api/cast/drafts/:id/selection', async ({ request }) => {
      const body = (await request.json()) as CastDraft['selection'];
      await opened;
      state.draft = { ...state.draft, selection: body };
      return HttpResponse.json({ draft: state.draft });
    }));
    land(running(3)); // the set is being written …
    await waitFor(() => expect(puts(seen)).toHaveLength(1));
    await userEvent.click(within(screen.getByRole('radiogroup', { name: 'Looks' })).getByRole('radio', { name: /^Look 1,/ }));
    await userEvent.click(railButton(/use this look/i)); // … when the person takes another look
    await sleep(100);
    expect(puts(seen), 'one write at a time').toHaveLength(1);
    open();
    await focusedOnStep('views');
    await sleep(300);
    expect(requestsTo(seen, 'PUT', `${DRAFT}/selection`).map((r) => r.json)).toEqual([
      { hero: HERO, views: IN, descriptions: {} }, { hero: OLD, views: IN, descriptions: {} },
    ]);
    expect(screen.getAllByText('From an earlier look')).toHaveLength(3);
  });

  it('what was taken out in another tab is not put back by this one', async () => {
    const seen = recordRequests();
    const { land } = await openViews(draftOf(THREE, IN));
    localStorage.setItem(`kva-cast-slots:${D}`, JSON.stringify({ added: [], settled: { profile: { hero: HERO, upTo: 'i004', out: true } } }));
    land(draftOf(THREE, ['i003', 'i005']));
    await waitFor(() => expect(screen.getByText('3 of 7')).toBeInTheDocument());
    await sleep(300);
    expect(puts(seen)).toEqual([]);
  });

  it('without an answer it is said — on whatever step — and tried again by itself', async () => {
    const seen = recordRequests();
    const served = serve(draftOf(THREE));
    let broken = true;
    server.use(http.put('/api/cast/drafts/:id/selection', async ({ request }) => {
      if (broken) { broken = false; return HttpResponse.json({ error: 'boom', hint: 'see the log' }, { status: 500 }); }
      served.state.draft = { ...served.state.draft, selection: (await request.json()) as CastDraft['selection'] };
      return HttpResponse.json({ draft: served.state.draft });
    }));
    localStorage.setItem(`kva-cast-step:${D}`, 'profile');
    renderCreator(PATH);
    expect(await screen.findByRole('alert')).toHaveTextContent('Finished views are in this draft, but not in the set a save copies yet — boom — see the log');
    await waitFor(() => expect(puts(seen)).toEqual([IN, IN]), { timeout: 4000 });
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  });

  it('refused, it waits for the person', async () => {
    const seen = recordRequests();
    const served = serve(draftOf(THREE));
    const save = http.put('/api/cast/drafts/:id/selection', async ({ request }) => {
      served.state.draft = { ...served.state.draft, selection: (await request.json()) as CastDraft['selection'] };
      return HttpResponse.json({ draft: served.state.draft });
    });
    server.use(http.put('/api/cast/drafts/:id/selection', () => refusal(409, 'another command is using this draft', 'wait for it')));
    localStorage.setItem(`kva-cast-step:${D}`, 'views');
    renderCreator(PATH);
    expect(await screen.findByRole('alert')).toHaveTextContent('another command is using this draft');
    expect(screen.queryByRole('button', { name: /^generate/i }), 'a view that is there is not offered for money').not.toBeInTheDocument();
    await sleep(2500);
    expect(puts(seen)).toHaveLength(1);
    server.use(save);
    await userEvent.click(button('Try again'));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(puts(seen)).toEqual([IN, IN]);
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
    expect(screen.getByText('Not sent yet — cancelling costs nothing.')).toBeInTheDocument();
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

  it('one that cannot end says why, once, on every step: nothing can be saved or discarded under it', async () => {
    const stuck = "The image job ended, but its journal cannot be read. Check the draft folder's permissions.";
    await openViews(draftOf(THREE.map((i) => ({ ...i, ...drawing })), [], [{ state: 'running', error: stuck }], { lastError: stuck }));
    expect(within(screen.getByRole('group', { name: 'Drawing the views' })).getByText(stuck), 'beside the batch').toBeInTheDocument();
    for (const step of ['Profile', 'Save', 'Look', 'Views']) {
      await userEvent.click(stepButton(step));
      expect(screen.getAllByText(stuck), step).toHaveLength(1);
    }
  });

  it('Check again asks once, for its own batch, and orders nothing; what it brings joins the set', async () => {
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
    land(draftOf([THREE[0]!, ...others], ['i004', 'i005'], [{ state: 'done' }, check('done')]));
    await waitFor(() => expect(puts(seen)).toEqual([IN]));
    expect(changesIn(seen).map((r) => [r.method, r.path])).toEqual([['POST', `${DRAFT}/batches/b002/retrieve`], ['PUT', `${DRAFT}/selection`]]);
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
