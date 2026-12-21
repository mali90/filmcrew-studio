// THE money hook: every paid cast button prices and buys through it, so every promise about money is
// pinned here once, at the wire (msw logs each request; the assertions count them).
//
// SPEC (A3-2):
//   · before a click only POST …/estimate leaves, and only while `enabled`
//   · a click sends the estimated body plus the LATEST quote and one fresh clientToken, and then
//     invalidates ['cast-draft', id] and ['cast-drafts']
//   · two clicks are two orders with two tokens; a double click (or two order() calls in one tick)
//     while one is in flight is ONE order
//   · a price is one for the draft on screen: quoted on another revision (updatedAt) it is none. The button waits, the
//     draft is read again — once per answer, not in a loop — and its revision brings a price of its own
//   · 409 (the plan moved): nothing was bought; the estimate is re-read, the button waits, and the
//     NEW price is on screen before it can be clicked again — the next click carries the new quote and
//     a new token
//   · a network error, a 5xx or no answer MAY have been accepted: the token is kept, nothing is
//     re-sent on its own, and Retry sends the same order (same token) — the server cannot buy it twice
//   · 200 {duplicate:true} is a success; any other 4xx is a refusal in the server's words, and drops
//     the token
//   · an unconfirmed order keeps its token even when its button has gone and come back, after a reload, and when a
//     repeat of it is refused at the door; a click that turns out to repeat one that HAD landed says so
//   · Retry is the click it repeats, whatever another button ordered or settled meanwhile
//   · a click on anything but that same quote first looks what became of it: one GET of the draft, inside the same
//     guards. It had landed: nothing is bought, the page gets that draft, and it is said. It had not: the click is
//     an order of its own, once. The draft cannot be read: nothing is bought, and the key is kept
//   · an unconfirmed order is answered once the draft holds a batch with its token: the page says that it went
//     through, and the next click is a new order
//   · a 409 that changed nothing (the draft is busy) is not called a changed order
//   · an unknown price leaves the button enabled with 'rate not on file', never '$0.00'; a body the
//     server will not price is a reason, never a price
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { CastBatch, CastBatchBody, CastOrderBody } from '../../../../../shared/api-types';
import { http, HttpResponse, server } from '../../../test/msw';
import { CAST_AT, CAST_DRAFT_ID as D, castQuote, makeCastBatch, makeCastDraft, makeCastEstimate } from '../../../test/fixtures';
import { CHANGED, TOKEN, accepted, armBatches, estimatesIn, gate, orderedBody, ordersIn, recordRequests, refusal, requestsTo, shop, type SeenRequest } from '../../../test/cast';
import { installStorage } from '../../../test/storage';
import { pageText } from '../../../test/text';
import { Button } from '../../ui/Button';
import { useFirstBatch } from './first-batch';
import { useCastOrder } from './useCastOrder';

const LOOKS: CastBatchBody = { kind: 'looks', count: 4 };
const tokenOf = (r: { json: unknown }) => (r.json as CastOrderBody).clientToken;
const BUSY = 'a cast command is already working on this draft';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function Harness({ draftId = D, body = LOOKS, enabled = true, updatedAt = CAST_AT, batches }: { draftId?: string; body?: CastBatchBody | null; enabled?: boolean; updatedAt?: string; batches?: CastBatch[] }) {
  const o = useCastOrder({ draftId, body, enabled, updatedAt, batches });
  return (
    <div>
      <Button costUsd={o.costUsd} costUnknown={o.costUnknown} loading={o.ordering} onClick={() => { void o.order(); }}>Generate 4 looks</Button>
      <button type="button" onClick={() => { void o.order(); void o.order(); }}>two in one tick</button>
      <button type="button" onClick={() => { void o.retry(); }}>Retry</button>
      {o.notice && <p data-testid="notice" data-kind={o.notice.kind} data-retry={JSON.stringify(o.notice.click)}>{o.notice.message} {o.notice.hint}</p>}
      {o.refusal && <p data-testid="refusal">{o.refusal}</p>}
    </div>
  );
}

function mount(props: Parameters<typeof Harness>[0] = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const invalidate = vi.spyOn(client, 'invalidateQueries');
  const tree = (p: Parameters<typeof Harness>[0]) => <QueryClientProvider client={client}><Harness {...p} /></QueryClientProvider>;
  const view = render(tree(props));
  return { client, invalidate, rerender: (p: Parameters<typeof Harness>[0]) => view.rerender(tree(p)), unmount: view.unmount };
}
const buy = () => screen.getByRole('button', { name: /generate 4 looks/i });
const priced = (price: string) => waitFor(() => { expect(buy()).toBeEnabled(); expect(buy()).toHaveTextContent(price); });
const notice = () => screen.findByTestId('notice');

describe('useCastOrder — before and at the click', () => {
  it('before a click only the estimate is asked for, and the button carries its total', async () => {
    const seen = recordRequests();
    armBatches();
    mount();
    await priced('≈ $0.21');
    expect(ordersIn(seen)).toHaveLength(0);
    expect(estimatesIn(seen)[0]!.json).toEqual(LOOKS);
    expect(seen.every((r) => /\/estimate$/.test(r.path)), 'nothing but estimates left').toBe(true);
  });

  it('prices nothing while disabled', async () => {
    const seen = recordRequests();
    armBatches();
    mount({ enabled: false });
    await act(async () => { await sleep(100); });
    expect(seen).toHaveLength(0);
    expect(buy()).toBeDisabled();
  });

  it('a click sends the priced body with the LATEST quote and a token, then refreshes the draft and the list', async () => {
    const seen = recordRequests();
    armBatches({ estimate: (n, body) => HttpResponse.json(makeCastEstimate(body, n === 1 ? { quote: 'a'.repeat(64), updatedAt: 't1' } : { quote: 'b'.repeat(64), updatedAt: 't2' })) });
    const { invalidate, rerender } = mount({ updatedAt: 't1' });
    await priced('≈ $0.21');
    rerender({ updatedAt: 't2' }); // the draft moved: a new plan, so a new quote
    await waitFor(() => expect(estimatesIn(seen)).toHaveLength(2));
    await priced('≈ $0.21');

    await userEvent.click(buy());
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
    const [order] = ordersIn(seen);
    expect(order!.path).toBe(`/api/cast/drafts/${D}/batches`);
    expect(order!.json).toEqual({ ...LOOKS, quote: 'b'.repeat(64), expectUpdatedAt: 't2', clientToken: expect.stringMatching(TOKEN) });
    await waitFor(() => {
      const keys = invalidate.mock.calls.map((c) => JSON.stringify(c[0]?.queryKey));
      expect(keys).toContain(JSON.stringify(['cast-draft', D]));
      expect(keys).toContain(JSON.stringify(['cast-drafts']));
    });
  });

  it('Retry sends the original confirmed revision when the draft has changed under the same quote', async () => {
    const seen = recordRequests();
    let revision = '2026-12-18T15:00:00.000Z';
    armBatches({
      estimate: (_n, body) => HttpResponse.json(makeCastEstimate(body, { updatedAt: revision })),
      order: (n, body) => (n === 1 ? HttpResponse.error() : accepted(body)),
    });
    const page = mount({ draftId: D.slice(0, -4) + 'f206', updatedAt: revision });
    await priced('≈ $0.21');
    await userEvent.click(buy());
    await notice();
    revision = '2026-12-18T15:00:01.000Z';
    page.rerender({ draftId: D.slice(0, -4) + 'f206', updatedAt: revision });
    await priced('≈ $0.21');
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(2));
    const [first, retry] = ordersIn(seen);
    expect(first!.json).toMatchObject({ expectUpdatedAt: '2026-12-18T15:00:00.000Z' });
    expect(retry!.json).toEqual(first!.json);
  });

  it('a repeat purchase after reopening a draft sends the original confirmed revision when the draft has changed under the same quote', async () => {
    const seen = recordRequests();
    let revision = '2026-12-18T15:00:00.000Z';
    armBatches({
      estimate: (_n, body) => HttpResponse.json(makeCastEstimate(body, { updatedAt: revision })),
      order: (n, body) => (n === 1 ? HttpResponse.error() : accepted(body)),
    });
    const page = mount({ draftId: D.slice(0, -4) + 'f207', updatedAt: revision });
    await priced('≈ $0.21');
    await userEvent.click(buy());
    await notice();
    revision = '2026-12-18T15:00:01.000Z';
    page.unmount();
    mount({ draftId: D.slice(0, -4) + 'f207', updatedAt: revision });
    await priced('≈ $0.21');
    await userEvent.click(buy());
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(2));
    const [first, retry] = ordersIn(seen);
    expect(first!.json).toMatchObject({ expectUpdatedAt: '2026-12-18T15:00:00.000Z' });
    expect(retry!.json).toEqual(first!.json);
  });

  it('two clicks are two orders with two tokens', async () => {
    const seen = recordRequests();
    armBatches();
    mount();
    await priced('≈ $0.21');
    await userEvent.click(buy());
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
    await priced('≈ $0.21');
    await userEvent.click(buy());
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(2));
    const [first, second] = ordersIn(seen);
    expect(tokenOf(first!)).not.toBe(tokenOf(second!));
  });

  it('a double click while the order is in flight buys once', async () => {
    const seen = recordRequests();
    const answer = gate();
    armBatches({ order: async (_n, body) => { await answer.opened; return accepted(body); } });
    mount();
    await priced('≈ $0.21');
    fireEvent.click(screen.getByRole('button', { name: 'two in one tick' }));
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
    expect(buy(), 'loading while the order is out').toBeDisabled();
    fireEvent.click(buy());
    await act(async () => { await sleep(50); });
    expect(ordersIn(seen)).toHaveLength(1);
    await act(async () => { answer.open(); });
    await priced('≈ $0.21');
    expect(ordersIn(seen)).toHaveLength(1);
  });

  it('a double click buys once even when the answer beats the second click', async () => {
    const seen = recordRequests();
    armBatches(); // answers at once, as a server on this machine does
    mount();
    await priced('≈ $0.21');
    fireEvent.click(buy());
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
    await act(async () => { await sleep(150); }); // an ordinary double click: the order is long answered
    fireEvent.click(buy());
    await act(async () => { await sleep(100); });
    expect(ordersIn(seen)).toHaveLength(1);
    await priced('≈ $0.21'); // and the button comes back for a click of its own
  });

  it('a price quoted on another revision of the draft is none: nothing can be bought at it, and the draft is read again, once per answer', async () => {
    const seen = recordRequests();
    armBatches({ estimate: (_n, body) => HttpResponse.json(makeCastEstimate(body, { updatedAt: 't2' })) }); // another tab changed it
    const { invalidate, rerender } = mount({ updatedAt: 't1' });
    const reads = () => invalidate.mock.calls.filter((c) => JSON.stringify(c[0]?.queryKey) === JSON.stringify(['cast-draft', D])).length;
    const twoMore = () => fireEvent.click(screen.getByRole('button', { name: 'two in one tick' })); // past the disabled button
    await waitFor(() => expect(reads()).toBe(1));
    await act(async () => { await sleep(1000); });
    expect([estimatesIn(seen).length, reads()], 'asked once, read once').toEqual([1, 1]);
    expect(buy()).toBeDisabled();
    expect(buy()).toHaveTextContent('≈ $…');
    twoMore();
    await waitFor(() => expect(reads(), 'that could not be read, perhaps: it looks again by and by').toBe(2), { timeout: 6000 });
    expect(estimatesIn(seen)).toHaveLength(2);
    twoMore();

    rerender({ updatedAt: 't2' }); // now this page shows that one
    await priced('≈ $0.21');
    expect(reads()).toBe(2);
    expect(ordersIn(seen)).toHaveLength(0);
  }, 10_000);

  it('cannot buy while the price is being read: no price on the button, no order', async () => {
    const seen = recordRequests();
    const answer = gate();
    armBatches({ estimate: async (_n, body) => { await answer.opened; return HttpResponse.json(makeCastEstimate(body)); } });
    mount();
    await waitFor(() => expect(estimatesIn(seen)).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: 'two in one tick' })); // past the disabled button
    await act(async () => { answer.open(); });
    await priced('≈ $0.21');
    expect(ordersIn(seen)).toHaveLength(0);
  });
});

describe('orders in flight outlive their buttons and the 500 ms double-click window', () => {
  const waiting = (id: string) => `kva-cast-unanswered:${id}`;
  const earlier = (id: string) => JSON.stringify({ 'older-order': castQuote(id, { kind: 'looks', count: 2 }) });
  /** A different step mounted a new button for the same order. Call the hook directly too, past the button. */
  const pressAgain = async (id: string, seen: SeenRequest[]) => {
    await act(() => sleep(550));
    mount({ draftId: id });
    await waitFor(() => expect(estimatesIn(seen)).toHaveLength(2));
    await act(() => sleep(50));
    const disabled = buy().hasAttribute('disabled');
    fireEvent.click(screen.getByRole('button', { name: 'two in one tick' }));
    await act(() => sleep(100));
    return disabled;
  };

  it('a remount cannot pass an earlier draft read, even if another POST would lose its answer', async () => {
    const id = D.slice(0, -4) + 'f201';
    onTestFinished(installStorage({ [waiting(id)]: earlier(id) }));
    const seen = recordRequests();
    const check = gate();
    const { order, bought } = shop({ lost: () => true });
    armBatches({ order });
    let reads = 0;
    server.use(http.get('/api/cast/drafts/:id', async () => {
      reads += 1;
      if (reads === 1) await check.opened;
      return HttpResponse.json({ draft: makeCastDraft({ id, batches: [] }) });
    }));
    const first = mount({ draftId: id });
    await priced('≈ $0.21');
    await userEvent.click(buy());
    await waitFor(() => expect(reads).toBe(1));
    first.unmount();
    const disabled = await pressAgain(id, seen);
    check.open();
    await waitFor(() => expect(bought.length).toBeGreaterThan(0));
    await priced('≈ $0.21');
    expect(bought).toHaveLength(1);
    expect(ordersIn(seen)).toHaveLength(1);
    expect(reads).toBe(1);
    expect(disabled).toBe(true);
  });

  it.each(['same', 'different'])('another tab sent a %s quote during the read: no fresh purchase', async (what) => {
    const id = D.slice(0, -4) + (what === 'same' ? 'f202' : 'f203');
    onTestFinished(installStorage({ [waiting(id)]: earlier(id) }));
    const seen = recordRequests();
    const remote = 'other-tab-key';
    const quote = castQuote(id, what === 'same' ? LOOKS : { kind: 'more', count: 4, imageId: 'i001' });
    const { order, bought } = shop();
    order(1, { ...LOOKS, quote, clientToken: remote });
    armBatches({ order });
    let reads = 0;
    server.use(http.get('/api/cast/drafts/:id', () => {
      reads += 1;
      localStorage.setItem(waiting(id), JSON.stringify({ [remote]: quote }));
      return HttpResponse.json({ draft: makeCastDraft({ id, batches: reads === 1 ? [] : bought }) });
    }));
    mount({ draftId: id });
    await priced('≈ $0.21');
    await userEvent.click(buy());
    await priced('≈ $0.21');
    expect(bought).toHaveLength(1);
    if (what === 'same') expect(ordersIn(seen).map(tokenOf)).toEqual([remote]);
    else expect(ordersIn(seen)).toHaveLength(0);
    expect(await notice()).toHaveAttribute('data-kind', 'already-placed');
  });

  it('a pending Retry keeps a remounted order from sending again', async () => {
    const id = D.slice(0, -4) + 'f204';
    onTestFinished(installStorage());
    const seen = recordRequests();
    const answer = gate();
    armBatches({ order: async (n, body) => {
      if (n === 1) return HttpResponse.error();
      if (n === 2) await answer.opened;
      return accepted(body);
    } });
    const first = mount({ draftId: id });
    await priced('≈ $0.21');
    await userEvent.click(buy());
    await notice();
    await priced('≈ $0.21');
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(2));
    first.unmount();
    const disabled = await pressAgain(id, seen);
    answer.open();
    await priced('≈ $0.21');
    expect(ordersIn(seen)).toHaveLength(2);
    expect(ordersIn(seen)[1]!.json).toEqual(ordersIn(seen)[0]!.json);
    expect(disabled).toBe(true);
  });

  it('a slow first quote keeps a draft button from buying before the first order arrives', async () => {
    const id = D.slice(0, -4) + 'f205';
    const draft = makeCastDraft({ id, batches: [], images: [] });
    const quote = gate();
    const seen = recordRequests();
    server.use(http.post('/api/cast/drafts', () => HttpResponse.json({ draft }, { status: 201 })));
    armBatches({ estimate: async (n, body) => {
      if (n === 1) await quote.opened;
      return HttpResponse.json(makeCastEstimate(body, {}, id));
    } });
    function Start() {
      const first = useFirstBatch(undefined);
      return <button type="button" onClick={() => void first.order({ brief: { ...draft.brief, model: null }, model: draft.model, count: 4, shown: { usd: 0.2108, unknown: false } })}>First order</button>;
    }
    render(<QueryClientProvider client={new QueryClient()}><MemoryRouter><Start /></MemoryRouter></QueryClientProvider>);
    await userEvent.click(screen.getByRole('button', { name: 'First order' }));
    await waitFor(() => expect(estimatesIn(seen)).toHaveLength(1));
    const disabled = await pressAgain(id, seen);
    quote.open();
    await waitFor(() => expect(ordersIn(seen).length).toBeGreaterThan(0));
    await priced('≈ $0.21');
    expect(ordersIn(seen)).toHaveLength(1);
    expect(disabled).toBe(true);
  });
});

describe('useCastOrder — a click on something else while an earlier order is in doubt', () => {
  const TWO: CastBatchBody = { kind: 'looks', count: 2 };
  const KEPT = `kva-cast-unanswered:${D}`;
  const DRAFT = `/api/cast/drafts/${D}`;
  const reads = (seen: SeenRequest[]) => requestsTo(seen, 'GET', DRAFT);
  const holding = (bought: CastBatch[]) => HttpResponse.json({ draft: makeCastDraft({ batches: [makeCastBatch(), ...bought] }) });

  /** Four looks ordered, and no answer — the server took the order all the same, or it never `arrived`. Then the
   *  person asks for two. `read` answers whoever reads the draft. */
  async function inDoubt(arrived: boolean, read: (bought: CastBatch[]) => Response | Promise<Response> = holding) {
    onTestFinished(installStorage());
    const seen = recordRequests();
    const { bought, order } = shop({ lost: (n) => n === 1 });
    armBatches({ order: (n, body) => (n === 1 && !arrived ? HttpResponse.error() : order(n, body)) });
    server.use(http.get('/api/cast/drafts/:id', () => read(bought)));
    const page = mount();
    await priced('≈ $0.21');
    await userEvent.click(buy());
    expect(await notice()).toHaveAttribute('data-kind', 'unconfirmed');
    page.rerender({ body: TWO });
    await priced('≈ $0.11');
    return { seen, bought, ...page };
  }

  it('it had landed: nothing more is bought, the page has that draft, and it is said — and the click after that is an order', async () => {
    const { seen, bought, client } = await inDoubt(true);
    await userEvent.click(buy());
    await waitFor(() => expect(screen.getByTestId('notice')).toHaveAttribute('data-kind', 'already-placed'));
    expect(screen.getByTestId('notice')).toHaveTextContent('Your earlier order had gone through after all — its looks are on the Look step. Nothing more was bought');
    expect(ordersIn(seen)).toHaveLength(1);
    expect(bought, 'one purchase in all').toHaveLength(1);
    expect(client.getQueryData(['cast-draft', D])).toMatchObject({ draft: { batches: [{ id: 'b001' }, { clientToken: tokenOf(ordersIn(seen)[0]!) }] } });

    await priced('≈ $0.11');
    await userEvent.click(buy());
    await waitFor(() => expect(bought).toHaveLength(2));
    expect(orderedBody(ordersIn(seen)[1]!)).toEqual(TWO);
    expect(reads(seen), 'nothing is in doubt any more').toHaveLength(1);
  });

  it('it never arrived: the new one is bought, once, under a key of its own', async () => {
    const { seen, bought } = await inDoubt(false);
    await userEvent.click(buy());
    await waitFor(() => expect(bought).toHaveLength(1));
    await act(async () => { await sleep(700); });
    expect(seen.filter((r) => r.path === DRAFT || ordersIn([r]).length).map((r) => r.method), 'looked first').toEqual(['POST', 'GET', 'POST']);
    const [lost, placed] = ordersIn(seen);
    expect(orderedBody(placed!)).toEqual(TWO);
    expect(tokenOf(placed!)).toMatch(TOKEN);
    expect(tokenOf(placed!)).not.toBe(tokenOf(lost!));
    expect(localStorage.getItem(KEPT), 'neither is in doubt any more').toBeNull();
    expect(screen.queryByTestId('notice')).not.toBeInTheDocument();
  });

  it.each([
    ['a dropped connection', () => HttpResponse.error()],
    ['a 500', () => refusal(500, 'its draft.json cannot be read')],
    ['an answer cut short', () => new HttpResponse('{"draft":', { status: 200, headers: { 'content-type': 'application/json' } })],
  ] as const)('the draft cannot be read (%s): nothing is bought, that is said, and the key is kept', async (_what, read) => {
    const { seen, rerender } = await inDoubt(true, read);
    const kept = localStorage.getItem(KEPT);
    await userEvent.click(buy());
    await waitFor(() => expect(screen.getByTestId('notice')).toHaveAttribute('data-kind', 'rejected'));
    expect(screen.getByTestId('notice')).toHaveTextContent('No new order was sent. An earlier order may already have gone through.');
    await act(async () => { await sleep(700); });
    expect(ordersIn(seen), 'ZERO more').toHaveLength(1);
    expect(localStorage.getItem(KEPT)).toBe(kept);

    rerender({ body: LOOKS }); // asked for as before, it is the same order: there is nothing to look up
    await priced('≈ $0.21');
    await userEvent.click(buy());
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(2));
    expect(ordersIn(seen)[1]!.json).toEqual(ordersIn(seen)[0]!.json);
    expect(reads(seen)).toHaveLength(1);
  });

  it('views that landed on a page that has not heard of it: their quote has moved, and they are not bought again', async () => {
    onTestFinished(installStorage());
    const seen = recordRequests();
    const { bought, order } = shop({ lost: (n) => n === 1 });
    // as the server quotes views: for what the draft has of them
    armBatches({ estimate: (_n, body) => HttpResponse.json(makeCastEstimate(body, { quote: castQuote(D, [body, bought.map((b) => b.id)]) })), order });
    server.use(http.get('/api/cast/drafts/:id', () => holding(bought)));
    const { client } = mount({ body: { kind: 'views', heroId: 'i001', views: [{ view: 'profile' }] } });
    await priced('≈ $0.05');
    await userEvent.click(buy());
    expect(await notice()).toHaveAttribute('data-kind', 'unconfirmed');
    await act(() => client.invalidateQueries({ queryKey: ['cast-draft-estimate', D] })); // the price is read again; the draft on screen is the old one
    await priced('≈ $0.05');
    expect(estimatesIn(seen)).toHaveLength(2);

    await userEvent.click(buy());
    await waitFor(() => expect(screen.getByTestId('notice')).toHaveAttribute('data-kind', 'already-placed'));
    expect(screen.getByTestId('notice')).toHaveTextContent('its views are on the Views step');
    expect(ordersIn(seen)).toHaveLength(1);
    expect(bought).toHaveLength(1);
  });

  it.each(['landed', 'missing', 'unreadable'] as const)('Retry checks another unanswered order first (%s), even after its own key was settled', async (other) => {
    onTestFinished(installStorage());
    const id = D.slice(0, -4) + ({ landed: 'f101', missing: 'f102', unreadable: 'f103' })[other];
    const seen = recordRequests();
    const { bought, order } = shop({ lost: (n) => n === 2 });
    armBatches({ order: (n, body) => (n === 1 || (n === 2 && other === 'missing') ? HttpResponse.error() : order(n, body)) });
    let reads = 0;
    server.use(http.get('/api/cast/drafts/:id', () => {
      reads += 1;
      return reads === 2 && other === 'unreadable' ? HttpResponse.error() : HttpResponse.json({ draft: makeCastDraft({ id, batches: bought }) });
    }));
    render(<QueryClientProvider client={new QueryClient()}>
      <section aria-label="Looks"><Harness draftId={id} /></section>
      <section aria-label="Variations"><Harness draftId={id} body={{ kind: 'more', imageId: 'i001', count: 4 }} /></section>
    </QueryClientProvider>);
    const looks = within(screen.getByRole('region', { name: 'Looks' }));
    const more = within(screen.getByRole('region', { name: 'Variations' }));
    for (const pane of [looks, more]) {
      const button = pane.getByRole('button', { name: /generate/i });
      await waitFor(() => expect(button).toBeEnabled());
      await userEvent.click(button);
      expect(await pane.findByTestId('notice')).toHaveAttribute('data-kind', 'unconfirmed');
    }
    expect(reads).toBe(1);
    await waitFor(() => expect(looks.getByRole('button', { name: /generate/i })).toBeEnabled());
    await userEvent.click(looks.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(reads).toBe(2));
    if (other === 'missing') {
      await waitFor(() => expect(ordersIn(seen)).toHaveLength(3));
      expect(ordersIn(seen)[2]!.json).toEqual(ordersIn(seen)[0]!.json);
      expect(bought).toHaveLength(1);
    } else {
      expect(await looks.findByTestId('notice')).toHaveAttribute('data-kind', other === 'landed' ? 'already-placed' : 'rejected');
      expect(ordersIn(seen)).toHaveLength(2);
      expect(bought).toHaveLength(1); // the variations landed, whether or not the draft was readable
      if (other === 'unreadable') {
        expect(localStorage.getItem(`kva-cast-unanswered:${id}`)).toContain(tokenOf(ordersIn(seen)[1]!));
        await waitFor(() => expect(looks.getByRole('button', { name: /generate/i })).toBeEnabled());
        await userEvent.click(looks.getByRole('button', { name: 'Retry' }));
        expect(await looks.findByTestId('notice')).toHaveAttribute('data-kind', 'already-placed');
        expect(ordersIn(seen)).toHaveLength(2);
      }
    }
  });

  it('a blocked same-quote click keeps the original Retry while another token cannot be checked', async () => {
    const id = D.slice(0, -4) + 'f305';
    const key = `kva-cast-unanswered:${id}`;
    onTestFinished(installStorage());
    const seen = recordRequests();
    let revision = CAST_AT;
    armBatches({
      estimate: (_n, body) => HttpResponse.json(makeCastEstimate(body, { updatedAt: revision }, id)),
      order: (n, body) => n === 1 ? HttpResponse.error() : accepted(body),
    });
    let reads = 0;
    server.use(http.get('/api/cast/drafts/:id', () => ++reads === 1 ? HttpResponse.error() : HttpResponse.json({ draft: makeCastDraft({ id, batches: [] }) })));
    const page = mount({ draftId: id });
    await priced('≈ $0.21');
    await userEvent.click(buy());
    const original = (await notice()).getAttribute('data-retry');
    expect(original).toContain(tokenOf(ordersIn(seen)[0]!));
    const open = JSON.stringify({ ...JSON.parse(localStorage.getItem(key)!), 'other-token': castQuote(id, TWO) });
    localStorage.setItem(key, open);
    revision = '2026-12-18T15:00:01.000Z';
    page.rerender({ draftId: id, updatedAt: revision });
    await priced('≈ $0.21');
    await userEvent.click(buy());
    const blocked = await notice();
    expect(ordersIn(seen)).toHaveLength(1);
    expect(localStorage.getItem(key)).toBe(open);
    expect(blocked).toHaveAttribute('data-retry', original!);
    expect(blocked).toHaveTextContent('No new order was sent. An earlier order may already have gone through.');
    page.rerender({ draftId: id, updatedAt: revision, body: TWO });
    await priced('≈ $0.11');
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(2));
    expect(ordersIn(seen)[1]!.json).toEqual(ordersIn(seen)[0]!.json);
    expect(reads).toBe(2);
  });

  it('a normal click matching one stored quote still checks every other key', async () => {
    const id = D.slice(0, -4) + 'f104';
    const earlier = 'another-unanswered';
    onTestFinished(installStorage({ [`kva-cast-unanswered:${id}`]: JSON.stringify({ 'same-order': castQuote(id, LOOKS), [earlier]: castQuote(id, TWO) }) }));
    const seen = recordRequests();
    armBatches();
    server.use(http.get('/api/cast/drafts/:id', () => HttpResponse.json({ draft: makeCastDraft({ id, batches: [makeCastBatch({ clientToken: earlier })] }) })));
    mount({ draftId: id });
    await priced('≈ $0.21');
    await userEvent.click(buy());
    expect(await notice()).toHaveAttribute('data-kind', 'already-placed');
    expect(ordersIn(seen)).toHaveLength(0);
    expect(requestsTo(seen, 'GET', `/api/cast/drafts/${id}`)).toHaveLength(1);
    await priced('≈ $0.21');
    await userEvent.click(buy());
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
    expect(tokenOf(ordersIn(seen)[0]!)).toBe('same-order');
  });

  it('two fast clicks while it looks are one order', async () => {
    const answer = gate();
    const { seen, bought } = await inDoubt(false, async (b) => { await answer.opened; return holding(b); });
    const twoMore = () => fireEvent.click(screen.getByRole('button', { name: 'two in one tick' })); // past the disabled button
    twoMore();
    await waitFor(() => expect(reads(seen)).toHaveLength(1));
    expect(buy(), 'loading while it looks').toBeDisabled();
    twoMore();
    await act(async () => { await sleep(700); }); // the time of a double click is over, the look is not
    expect(buy()).toBeDisabled();
    twoMore();
    expect(ordersIn(seen)).toHaveLength(1);
    await act(async () => { answer.open(); });
    await waitFor(() => expect(bought).toHaveLength(1));
    await act(async () => { await sleep(100); });
    expect(ordersIn(seen), 'the lost one, and this one').toHaveLength(2);
    expect(reads(seen)).toHaveLength(1);
  });

  it('a key from before a reload is looked into as well — also one whose quote matches nothing any more, as after an update of the server', async () => {
    const token = 'kept-from-an-older-day';
    onTestFinished(installStorage({ [KEPT]: JSON.stringify({ [token]: 'a'.repeat(64) }) }));
    const seen = recordRequests();
    armBatches();
    server.use(http.get('/api/cast/drafts/:id', () => holding([makeCastBatch({ id: 'b002', clientToken: token })])));
    mount(); // the very same four looks: but nothing here can tell
    await priced('≈ $0.21');
    await userEvent.click(buy());
    await waitFor(() => expect(screen.getByTestId('notice')).toHaveAttribute('data-kind', 'already-placed'));
    expect(ordersIn(seen)).toHaveLength(0);
    expect(localStorage.getItem(KEPT)).toBeNull();
  });
});

describe('useCastOrder — what comes back', () => {
  it('409: nothing was bought — the new price is on screen before another click can buy', async () => {
    const seen = recordRequests();
    const reread = gate();
    armBatches({
      estimate: async (n, body) => {
        if (n === 1) return HttpResponse.json(makeCastEstimate(body, { quote: 'a'.repeat(64) }));
        await reread.opened;
        return HttpResponse.json(makeCastEstimate(body, { estUsd: 0.4216, quote: 'c'.repeat(64) }));
      },
      order: (n, body) => (n === 1 ? refusal(409, CHANGED, 'get a new estimate for it') : accepted(body)),
    });
    mount();
    await priced('≈ $0.21');
    await userEvent.click(buy());

    const said = await notice();
    expect(said).toHaveAttribute('data-kind', 'price-changed');
    expect(said).toHaveTextContent('The order changed since the price was shown — nothing was bought.');
    expect(said).toHaveTextContent('this is no longer the order that was quoted');
    await waitFor(() => expect(estimatesIn(seen)).toHaveLength(2));
    expect(buy(), 'no buying while the new price is loading').toBeDisabled();
    expect(ordersIn(seen)).toHaveLength(1);

    await act(async () => { reread.open(); });
    await priced('≈ $0.42');
    expect(ordersIn(seen), 'the new price is shown; nothing is bought without a new click').toHaveLength(1);

    await userEvent.click(buy());
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(2));
    const [first, second] = ordersIn(seen);
    expect((second!.json as CastOrderBody).quote).toBe('c'.repeat(64));
    expect(tokenOf(second!)).not.toBe(tokenOf(first!));
  });

  for (const [what, answer] of [
    ['a dropped connection', () => HttpResponse.error()],
    ['a 503', () => refusal(503, 'service unavailable', 'try again')],
  ] as const) {
    it(`${what} may have been accepted: nothing is re-sent on its own, and Retry sends the SAME order`, async () => {
      const seen = recordRequests();
      armBatches({ order: (n, body) => (n === 1 ? answer() : accepted(body)) });
      mount();
      await priced('≈ $0.21');
      await userEvent.click(buy());
      const said = await notice();
      expect(said).toHaveAttribute('data-kind', 'unconfirmed');
      expect(said).toHaveTextContent(/same order/i);
      await act(async () => { await sleep(1200); });
      expect(ordersIn(seen), 'never re-sent automatically').toHaveLength(1);

      await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
      await waitFor(() => expect(ordersIn(seen)).toHaveLength(2));
      const [first, second] = ordersIn(seen);
      expect(second!.json, 'the same order, token included').toEqual(first!.json);
      await waitFor(() => expect(screen.queryByTestId('notice')).not.toBeInTheDocument());
    });
  }

  it('another order\'s 409 puts every price on the draft in doubt: this button waits for its own to be read again', async () => {
    const seen = recordRequests();
    const reread = gate();
    armBatches({
      estimate: async (n, body) => {
        if (n === 1) return HttpResponse.json(makeCastEstimate(body));
        await reread.opened;
        return HttpResponse.json(makeCastEstimate(body, { estUsd: 0.4216 }));
      },
    });
    const { client } = mount();
    await priced('≈ $0.21');
    act(() => { void client.invalidateQueries({ queryKey: ['cast-draft-estimate', D] }); }); // what that 409 does
    await waitFor(() => expect(buy()).toBeDisabled());
    expect(pageText(), 'the outdated price is not on offer').not.toMatch(/\$0\.21/);
    await act(async () => { reread.open(); });
    await priced('≈ $0.42');
    expect(ordersIn(seen)).toHaveLength(0);
  });

  it('an answer cut short may have been an acceptance: unconfirmed, and Retry is the same order', async () => {
    const seen = recordRequests();
    armBatches({ order: (n, body) => (n === 1 ? new HttpResponse('{"batch":', { status: 202, headers: { 'content-type': 'application/json' } }) : accepted(body)) });
    mount();
    await priced('≈ $0.21');
    await userEvent.click(buy());
    expect(await notice()).toHaveAttribute('data-kind', 'unconfirmed');
    await priced('≈ $0.21');
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(2));
    expect(ordersIn(seen)[1]!.json).toEqual(ordersIn(seen)[0]!.json);
  });

  it('an unconfirmed order outlives its button: clicked again after a remount it is still the same order, and says it bought nothing more', async () => {
    const seen = recordRequests();
    armBatches({
      order: (n, body) => (n === 1 ? HttpResponse.error()
        : n === 2 ? HttpResponse.json({ duplicate: true, batch: makeCastBatch({ id: 'b002' }), estUsd: 0.2108 }) : accepted(body)),
    });
    const first = mount();
    await priced('≈ $0.21');
    await userEvent.click(buy());
    expect(await notice()).toHaveAttribute('data-kind', 'unconfirmed');
    first.unmount(); // another tile was selected, or another step opened

    mount();
    await priced('≈ $0.21');
    await userEvent.click(buy());
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(2));
    expect(tokenOf(ordersIn(seen)[1]!)).toBe(tokenOf(ordersIn(seen)[0]!));
    const said = await notice();
    expect(said).toHaveAttribute('data-kind', 'already-placed');
    expect(said).toHaveTextContent('this click bought nothing more');

    await priced('≈ $0.21');
    await userEvent.click(buy()); // settled now, so this one IS a new order
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(3));
    expect(tokenOf(ordersIn(seen)[2]!)).not.toBe(tokenOf(ordersIn(seen)[0]!));
  });

  // Two failed looks each offer "Try again", and both ask for one more look: the server quotes them alike.
  it('Retry is its own click, though another button with the same quote has settled that order meanwhile', async () => {
    const seen = recordRequests();
    const { bought, order } = shop();
    armBatches({ order: (n, body) => (n === 1 ? HttpResponse.error() : order(n, body)) });
    const pane = (name: string) => <div data-testid={name}><Harness body={{ kind: 'looks', count: 1 }} /></div>;
    render(<QueryClientProvider client={new QueryClient()}>{pane('a')}{pane('b')}</QueryClientProvider>);
    const inPane = (name: string) => within(screen.getByTestId(name));
    const press = async (name: string, what: RegExp) => {
      await waitFor(() => { for (const p of ['a', 'b']) expect(inPane(p).getByRole('button', { name: /generate/i })).toBeEnabled(); });
      await userEvent.click(inPane(name).getByRole('button', { name: what }));
    };
    await press('a', /generate/i); // never arrived
    expect(await inPane('a').findByTestId('notice')).toHaveAttribute('data-kind', 'unconfirmed');
    await press('b', /generate/i); // the same order again: this one is placed
    await waitFor(() => expect(bought).toHaveLength(1));
    await press('a', /^Retry$/);
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(3));
    expect(new Set(ordersIn(seen).map(tokenOf)).size, 'one click, one key').toBe(1);
    await act(async () => { await sleep(100); });
    expect(bought, 'and one purchase').toHaveLength(1);
  });

  it('an unconfirmed order outlives a reload: the same click after it carries the same token', async () => {
    onTestFinished(installStorage());
    const seen = recordRequests();
    armBatches({ order: (n, body) => (n === 1 ? HttpResponse.error() : accepted(body)) });
    mount();
    await priced('≈ $0.21');
    await userEvent.click(buy());
    await notice();
    const [first] = ordersIn(seen);
    expect(JSON.parse(localStorage.getItem(`kva-cast-unanswered:${D}`)!)).toEqual({ [tokenOf(first!)]: { quote: (first!.json as CastOrderBody).quote, expectUpdatedAt: CAST_AT } });

    vi.resetModules(); // a reload: every module starts over, and only the browser's storage is left
    const { placeQuotedOrder } = await import('./placeQuotedOrder');
    const draft = makeCastDraft();
    await placeQuotedOrder({ draft, body: LOOKS, order: { model: draft.model, shown: { usd: 0.2108, unknown: false } } });
    expect(tokenOf(ordersIn(seen)[1]!)).toBe(tokenOf(first!));
    expect(localStorage.getItem(`kva-cast-unanswered:${D}`), 'answered, so it is not kept').toBeNull();
  });

  it('in a browser that keeps nothing the key holds for as long as the page does: Retry, and the button come back, are the same order', async () => {
    onTestFinished(installStorage());
    const refuse = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('QuotaExceededError'); });
    const seen = recordRequests();
    const { bought, order } = shop({ lost: (n) => n < 3 });
    armBatches({ order });
    const body: CastBatchBody = { kind: 'looks', count: 3 }; // no other spec here has left a key for this one
    const first = mount({ body });
    await priced('≈ $0.16');
    await userEvent.click(buy());
    expect(await notice()).toHaveAttribute('data-kind', 'unconfirmed');
    expect(refuse).toHaveBeenCalled();
    await priced('≈ $0.16');
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(2));
    await notice();
    first.unmount();

    mount({ body });
    await priced('≈ $0.16');
    await userEvent.click(buy());
    await waitFor(() => expect(screen.getByTestId('notice')).toHaveAttribute('data-kind', 'already-placed'));
    expect(ordersIn(seen)).toHaveLength(3);
    expect(new Set(ordersIn(seen).map(tokenOf)).size, 'one click, one key').toBe(1);
    expect(bought, 'and one purchase').toHaveLength(1);
  });

  it.each(['not json', '[]', '"x"', JSON.stringify({ short: castQuote(D, LOOKS), '../../etc/passwd': castQuote(D, LOOKS), 'tok-12345678': 7 })])('what is kept damaged (%s) is nothing kept', async (stored) => {
    onTestFinished(installStorage({ [`kva-cast-unanswered:${D}`]: stored }));
    const seen = recordRequests();
    armBatches();
    mount();
    await priced('≈ $0.21');
    await userEvent.click(buy());
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
    expect(tokenOf(ordersIn(seen)[0]!)).toMatch(/^[0-9a-f]{32}$/);
  });

  it('once the draft holds the order it had gone through: the page says so, and the next click is a new order', async () => {
    onTestFinished(installStorage());
    const seen = recordRequests();
    const { bought, order } = shop({ lost: (n) => n === 1 });
    armBatches({ order });
    const { rerender } = mount();
    await priced('≈ $0.21');
    await userEvent.click(buy());
    expect(await notice()).toHaveAttribute('data-kind', 'unconfirmed');
    expect(bought).toHaveLength(1);

    rerender({ batches: [makeCastBatch(), makeCastBatch({ id: 'b050', clientToken: 'somebody-elses' })] });
    expect(screen.getByTestId('notice'), 'another order on the draft says nothing of this one').toHaveAttribute('data-kind', 'unconfirmed');
    rerender({ batches: [makeCastBatch(), ...bought] });
    expect(screen.getByTestId('notice')).toHaveAttribute('data-kind', 'already-placed');
    expect(screen.getByTestId('notice')).toHaveTextContent('Your order had gone through after all — its looks are on the Look step.');

    await priced('≈ $0.21');
    await userEvent.click(buy());
    await waitFor(() => expect(bought, 'not swallowed as a repeat').toHaveLength(2));
    expect(tokenOf(ordersIn(seen)[1]!)).not.toBe(tokenOf(ordersIn(seen)[0]!));
    await waitFor(() => expect(screen.queryByTestId('notice')).not.toBeInTheDocument());
  });

  it.each([
    ['Retry', 409, 'f301'],
    ['Generate', 400, 'f302'],
  ] as const)('%s after a lost answer gets HTTP %i, and the draft cannot be read: keep the original click and its uncertainty', async (action, status, suffix) => {
    const id = D.slice(0, -4) + suffix;
    onTestFinished(installStorage());
    const seen = recordRequests();
    const { order, bought } = shop({ lost: (n) => n === 1 });
    armBatches({ order: (n, body) => (n === 2 ? refusal(status, BUSY) : order(n, body)) });
    server.use(http.get('/api/cast/drafts/:id', () => HttpResponse.error()));
    const page = mount({ draftId: id });
    await priced('≈ $0.21');
    await userEvent.click(buy());
    expect(await notice()).toHaveAttribute('data-kind', 'unconfirmed');
    await priced('≈ $0.21');
    const retry = () => screen.getByRole('button', { name: 'Retry' });
    await userEvent.click(action === 'Retry' ? retry() : buy());
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(2));
    await priced('≈ $0.21');
    expect(await notice()).toHaveAttribute('data-kind', 'unconfirmed');
    expect(await notice()).toHaveTextContent(/may have been accepted/i);
    expect(await notice()).not.toHaveTextContent('nothing was bought');
    expect(requestsTo(seen, 'GET', `/api/cast/drafts/${id}`)).toHaveLength(1);
    const first = ordersIn(seen)[0]!;
    expect(localStorage.getItem(`kva-cast-unanswered:${id}`)).toContain(tokenOf(first));
    // Retry must not borrow the button's new order.
    page.rerender({ draftId: id, body: { kind: 'looks', count: 2 } });
    await priced('≈ $0.11');
    await userEvent.click(retry());
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(3));
    expect(ordersIn(seen).map((r) => r.json)).toEqual([first.json, first.json, first.json]);
    expect(bought).toHaveLength(1);
    await waitFor(() => expect(localStorage.getItem(`kva-cast-unanswered:${id}`)).toBeNull());
  });

  it.each([true, false])('a fresh draft settles a refused repeat (original had landed: %s)', async (landed) => {
    const id = D.slice(0, -4) + (landed ? 'f303' : 'f304');
    onTestFinished(installStorage());
    const seen = recordRequests();
    const { order, bought } = shop({ lost: () => true });
    armBatches({ order: (n, body) => (n === 1 ? landed ? order(n, body) : HttpResponse.error() : refusal(409, BUSY)) });
    server.use(http.get('/api/cast/drafts/:id', () => HttpResponse.json({ draft: makeCastDraft({ id, batches: bought }) })));
    const page = mount({ draftId: id });
    await priced('≈ $0.21');
    await userEvent.click(buy());
    expect(await notice()).toHaveAttribute('data-kind', 'unconfirmed');
    await priced('≈ $0.21');
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(2));
    await priced('≈ $0.21');
    expect(await notice()).toHaveAttribute('data-kind', landed ? 'already-placed' : 'rejected');
    expect(page.client.getQueryData(['cast-draft', id])).toEqual({ draft: makeCastDraft({ id, batches: bought }) });
    expect(bought).toHaveLength(landed ? 1 : 0);
    expect(localStorage.getItem(`kva-cast-unanswered:${id}`)).toBeNull();
    expect(estimatesIn(seen), 'a 409 refreshes the other offers too').toHaveLength(2);
  });

  it('a repeat refused at the door settles nothing: the next click is still the same order', async () => {
    const seen = recordRequests();
    // The server takes the draft's lock before it looks for the token, so a busy draft's 409 does not
    // say whether the first send arrived. The follow-up read is turned away too.
    server.use(http.get('/api/cast/drafts/:id', () => refusal(409, BUSY)));
    armBatches({ order: (n, body) => (n === 1 ? HttpResponse.error() : n === 2 ? refusal(409, BUSY) : accepted(body)) });
    mount();
    await priced('≈ $0.21');
    await userEvent.click(buy());
    await notice();
    await priced('≈ $0.21');
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(2));
    await priced('≈ $0.21');
    await userEvent.click(buy());
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(3));
    expect(new Set(ordersIn(seen).map(tokenOf)).size).toBe(1);
  });

  it('a 409 from a busy draft is not called a changed order', async () => {
    const seen = recordRequests();
    armBatches({ order: () => refusal(409, BUSY, 'wait for it to finish') });
    mount();
    await priced('≈ $0.21');
    await userEvent.click(buy());
    await waitFor(() => expect(screen.getByTestId('notice')).toHaveAttribute('data-kind', 'rejected'));
    expect(screen.getByTestId('notice')).toHaveTextContent(BUSY);
    expect(screen.getByTestId('notice')).not.toHaveTextContent(/order changed/);
    expect(estimatesIn(seen), 'the price was read again all the same').toHaveLength(2);
    expect(ordersIn(seen)).toHaveLength(1);
  });

  it('a repeated order the server already took (200 duplicate) is a success: no second order, no error', async () => {
    const seen = recordRequests();
    armBatches({ order: (n, body) => (n === 1 ? HttpResponse.json({ duplicate: true, batch: makeCastBatch({ id: 'b002' }), estUsd: 0.2108 }) : accepted(body)) });
    mount();
    await priced('≈ $0.21');
    await userEvent.click(buy());
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
    await priced('≈ $0.21');
    expect(screen.queryByTestId('notice')).not.toBeInTheDocument();
    await userEvent.click(buy());
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(2));
    expect(tokenOf(ordersIn(seen)[1]!), 'the next click is a new order').not.toBe(tokenOf(ordersIn(seen)[0]!));
  });

  it('any other refusal is said in the server\'s words, and the next click is a new order', async () => {
    const seen = recordRequests();
    armBatches({ order: (n, body) => (n === 1 ? refusal(400, 'FAL_KEY not set — GPT Image 2.6 Sunburst runs on fal.ai. Nothing was sent.', 'add the key in Settings') : accepted(body)) });
    mount();
    await priced('≈ $0.21');
    await userEvent.click(buy());
    const said = await notice();
    expect(said).toHaveAttribute('data-kind', 'rejected');
    expect(said).toHaveTextContent('FAL_KEY not set');
    expect(said).toHaveTextContent('add the key in Settings');
    await priced('≈ $0.21');
    await userEvent.click(buy());
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(2));
    expect(tokenOf(ordersIn(seen)[1]!)).not.toBe(tokenOf(ordersIn(seen)[0]!));
    expect(orderedBody(ordersIn(seen)[1]!)).toEqual(LOOKS);
  });

  it('an unknown price never blocks and never reads as $0', async () => {
    const seen = recordRequests();
    armBatches({ estimate: (_n, body) => HttpResponse.json(makeCastEstimate(body, { estUsd: null, perImage: [null, null, null, null], unknownPrice: true })) });
    mount();
    await waitFor(() => expect(buy()).toBeEnabled());
    expect(buy()).toHaveTextContent('rate not on file');
    expect(pageText()).not.toMatch(/\$0/);
    await userEvent.click(buy());
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
  });

  it('a total that is simply missing is an unknown price too: never $0, and never "loading" for good', async () => {
    armBatches({ estimate: (_n, body) => HttpResponse.json({ ...makeCastEstimate(body), estUsd: null, unknownPrice: undefined }) });
    mount();
    await waitFor(() => expect(buy()).toBeEnabled());
    expect(buy()).toHaveTextContent('rate not on file');
    expect(pageText()).not.toMatch(/\$/);
  });

  it('a button that comes back asks for its price again, and waits for it: the list may have moved meanwhile', async () => {
    const seen = recordRequests();
    const reread = gate();
    armBatches({
      estimate: async (n, body) => {
        if (n === 1) return HttpResponse.json(makeCastEstimate(body));
        await reread.opened;
        return HttpResponse.json(makeCastEstimate(body, { estUsd: 0.4216 }));
      },
    });
    const { rerender } = mount();
    await priced('≈ $0.21');
    rerender({ enabled: false });
    rerender({ enabled: true });
    await waitFor(() => expect(estimatesIn(seen)).toHaveLength(2));
    expect(buy(), 'the price it had is not on offer').toBeDisabled();
    expect(pageText()).not.toMatch(/\$0\.21/);
    await act(async () => { reread.open(); });
    await priced('≈ $0.42');
  });

  it('a body the server will not price is a reason, not a price', async () => {
    const seen = recordRequests();
    // The estimate runs the same planner as the order, so it refuses what the order would (a third
    // pending batch is a 409 there too) — the person reads why before any click.
    armBatches({ estimate: () => refusal(409, '2 batches are already queued or running for this draft', 'wait for one to finish, or cancel it') });
    mount();
    expect(await screen.findByTestId('refusal')).toHaveTextContent('2 batches are already queued or running for this draft');
    expect(buy()).toBeDisabled();
    expect(pageText()).not.toMatch(/\$\d/);
    expect(estimatesIn(seen), 'a refusal is an answer: it is not asked again').toHaveLength(1);
    expect(ordersIn(seen)).toHaveLength(0);
  });

  it('a price nobody answered for is said, and asked for again by itself', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'], shouldAdvanceTime: true });
    onTestFinished(() => { vi.useRealTimers(); });
    const seen = recordRequests();
    armBatches({ estimate: (n, body) => (n <= 2 ? HttpResponse.error() : HttpResponse.json(makeCastEstimate(body))) });
    mount();
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); }); // one retry, then it is said
    expect(await screen.findByTestId('refusal')).toHaveTextContent(/price could not be read/i);
    expect(buy()).toBeDisabled();
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    await priced('≈ $0.21');
    expect(screen.queryByTestId('refusal')).not.toBeInTheDocument();
    expect(ordersIn(seen)).toHaveLength(0);
  });
});
