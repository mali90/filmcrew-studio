// The first-paid question in front of a cast order, inside the page: it stands over the button, and behind it
// another tab can change what that button buys — at the same total, as two models cost the same. What counts is
// what left the browser; the notice is how the person learns that their "Continue" bought nothing.
//
// SPEC (A3, finding 2; ux-spec §5.5):
//   · Continue buys what the question was asked about: the same revision and quote (on a draft), the same brief, model, count and
//     price (on /cast/new), and once
//   · anything else — another order at the same total, a price being read again — orders nothing, creates nothing,
//     and says so; the question stays unanswered, and the next click buys what the button shows then
//   · a button that went off behind the question sells nothing either, whatever turned it off
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CastDraft, CastOrderBody, CreateCastDraftBody } from '../../../../../shared/api-types';
import { armBatches, changesIn, estimatesIn, gate, ordersIn, recordRequests, requestsTo, type SeenRequest } from '../../../test/cast';
import { focusedOnStep, pricedButton, renderCreator, stepHeading } from '../../../test/creator';
import { CAST_DRAFT_ID as D, CAST_IMAGE_MODELS, castQuote, makeCastDraft, makeCastEstimate } from '../../../test/fixtures';
import { MockEventSource } from '../../../test/mock-event-source';
import { http, HttpResponse, server } from '../../../test/msw';
import { installStorage } from '../../../test/storage';
import { textWith } from '../../../test/text';
import { PaidOrder } from './PaidOrder';
import { OrderNotice } from './OrderNotice';
import { noticeOf } from './useCastOrder';

const PATH = `/cast/drafts/${D}`;
const DRAFT = `/api${PATH}`;
const LOOKS = { kind: 'looks', count: 4 } as const;
const sleep = (ms: number) => act(() => new Promise((r) => { setTimeout(r, ms); }));
const answer = async (name: 'Continue' | 'Cancel') => userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name }));
const notice = () => screen.queryByText(textWith('while you were being asked, so nothing was bought'));

let restoreStorage: () => void;
beforeEach(() => { restoreStorage = installStorage(); }); // nobody has been asked yet
afterEach(() => restoreStorage());

describe('the first-paid question on a draft', () => {
  const quoteOf = (draft: CastDraft) => castQuote(D, [LOOKS, draft.brief.description]);
  /** A draft whose quote follows its description, as the server's does. `hold` keeps every later price back. */
  async function open(hold?: Promise<void>) {
    const state = { draft: makeCastDraft() };
    armBatches({ estimate: async (n, body) => { if (n > 1) await hold; return HttpResponse.json(makeCastEstimate(body, { quote: quoteOf(state.draft), updatedAt: state.draft.updatedAt })); } });
    server.use(http.get('/api/cast/drafts/:id', () => HttpResponse.json({ draft: state.draft })));
    localStorage.setItem(`kva-cast-step:${D}`, 'look');
    const seen = recordRequests();
    const { client } = renderCreator(PATH);
    await focusedOnStep('look');
    await userEvent.click(await pricedButton(/^generate 4 more looks\b/i, '≈ $0.21'));
    /** Another tab saves something, and this page has read it: the draft, and a price for it (asked for, at least). */
    const elsewhere = async (brief: Partial<CastDraft['brief']>) => {
      state.draft = { ...state.draft, brief: { ...state.draft.brief, ...brief }, updatedAt: '2026-12-12T11:00:00.000Z' };
      const before = estimatesIn(seen).length;
      act(() => { MockEventSource.emit(`${DRAFT}/events`, { type: 'draft', draftId: D, status: 'open', active: 0, updatedAt: state.draft.updatedAt }); });
      await waitFor(() => expect(estimatesIn(seen).length).toBeGreaterThan(before));
      await sleep(50);
    };
    return { state, seen, elsewhere, client };
  }
  const orders = (seen: SeenRequest[]) => ordersIn(seen).map((r) => (r.json as CastOrderBody).quote);

  it('re-quoted at the same total behind it: Continue orders nothing and says so, and the next click buys the new order', async () => {
    const { state, seen, elsewhere } = await open();
    await elsewhere({ description: 'A day-shift baker' });
    await answer('Continue');
    await sleep(300);
    expect(orders(seen)).toEqual([]);
    expect(notice()).toBeInTheDocument();
    expect(localStorage.getItem('kva-paid-confirmed'), 'it was never answered').toBeNull();

    await userEvent.click(await pricedButton(/^generate 4 more looks\b/i, '≈ $0.21'));
    await answer('Continue');
    await waitFor(() => expect(orders(seen)).toEqual([quoteOf(state.draft)]));
    expect(notice(), 'it would be untrue of this one').not.toBeInTheDocument();
  });

  it('its price being read again at that moment: Continue orders nothing, and the button waits for the price', async () => {
    const { open: release, opened } = gate();
    const { seen, elsewhere } = await open(opened);
    await elsewhere({ description: 'A day-shift baker' });
    await answer('Continue');
    await sleep(100);
    expect(notice()).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^generate 4 more looks\b/i })).toBeDisabled();
    release();
    await pricedButton(/^generate 4 more looks\b/i, '≈ $0.21');
    expect(orders(seen), 'not when the price arrives, either').toEqual([]);
  });

  it('a different revision with the same quote needs its own confirmation', async () => {
    const { seen, elsewhere } = await open();
    await elsewhere({ name: 'Beatrix' });
    await answer('Continue');
    await sleep(300);
    expect(orders(seen)).toEqual([]);
    expect(notice()).toBeInTheDocument();
    expect(localStorage.getItem('kva-paid-confirmed')).toBeNull();
    await userEvent.click(await pricedButton(/^generate 4 more looks\b/i, '≈ $0.21'));
    await answer('Continue');
    await waitFor(() => expect(orders(seen)).toHaveLength(1));
  });

  it('the same revision and quote read again: the order is still bought once', async () => {
    const { state, seen, client } = await open();
    await act(() => client.invalidateQueries({ queryKey: ['cast-draft-estimate', D] }));
    expect(estimatesIn(seen).length).toBeGreaterThan(1);
    await answer('Continue');
    await waitFor(() => expect(orders(seen)).toEqual([quoteOf(state.draft)]));
    await sleep(600);
    expect(orders(seen)).toHaveLength(1);
    expect(notice()).not.toBeInTheDocument();
  });
});

describe('the first-paid question on /cast/new', () => {
  const FLARE = 'gpt-image-2.6-flare@fal';
  /** The page with the question up. `reread`: the list of models is read again behind it, and says this. */
  async function open() {
    let draftModel = CAST_IMAGE_MODELS.default;
    server.use(
      http.post('/api/cast/drafts', async ({ request }) => {
        const { model, description } = (await request.json()) as CreateCastDraftBody;
        draftModel = model ?? draftModel;
        return HttpResponse.json({ draft: makeCastDraft({ images: [], batches: [], model, brief: { name: '', description, look: '', style: '3d-animated' } }) }, { status: 201 });
      }),
    );
    armBatches({ estimate: (_n, body) => HttpResponse.json(makeCastEstimate(body, { model: draftModel })) });
    const seen = recordRequests();
    const { client } = renderCreator('/cast/new');
    await stepHeading('describe');
    await userEvent.type(screen.getByLabelText('Who are they?'), 'A night-shift baker');
    await userEvent.click(await pricedButton(/^generate 4 looks\b/i, '≈ $0.21'));
    const reread = async (change: Partial<typeof CAST_IMAGE_MODELS>) => {
      server.use(http.get('/api/cast/image-models', () => HttpResponse.json({ ...CAST_IMAGE_MODELS, ...change })));
      await act(() => client.invalidateQueries({ queryKey: ['cast-image-models'] })); // as on coming back to the window
    };
    return { seen, reread };
  }

  it('another default model at the same price: Continue creates and orders nothing, and says so', async () => {
    const { seen, reread } = await open();
    await reread({ default: FLARE });
    await answer('Continue');
    await sleep(300);
    expect(changesIn(seen)).toEqual([]);
    expect(notice()).toBeInTheDocument();
    expect(screen.getByText(textWith('4 looks × ≈ $0.053 · GPT Image 2.6 Flare on fal.ai'))).toBeInTheDocument();

    await userEvent.click(await pricedButton(/^generate 4 looks\b/i, '≈ $0.21'));
    await answer('Continue');
    await focusedOnStep('look');
    expect(requestsTo(seen, 'POST', '/api/cast/drafts').map((r) => (r.json as CreateCastDraftBody).model), 'the one the button names now').toEqual([FLARE]);
    expect(ordersIn(seen)).toHaveLength(1);
  });

  it('a model that cannot be had any more: the button went off behind the question, and Continue sends nothing', async () => {
    const { seen, reread } = await open();
    await reread({ models: CAST_IMAGE_MODELS.models.map((m) => ({ ...m, available: m.provider === 'segmind' })), keys: { fal: false, segmind: true } });
    await answer('Continue');
    await sleep(300);
    expect(changesIn(seen)).toEqual([]);
    expect(notice()).toBeInTheDocument();
  });

  it('read again, and nothing of it has changed that this click buys: it is bought, once', async () => {
    const { seen, reread } = await open();
    await reread({ defaultSource: 'env' });
    await answer('Continue');
    await focusedOnStep('look');
    await sleep(300);
    expect(requestsTo(seen, 'POST', '/api/cast/drafts')).toHaveLength(1);
    expect(ordersIn(seen)).toHaveLength(1);
  });
});

it('the formula describes the main button before the warning and differently priced Retry', () => {
  const lost = noticeOf(new Error('connection closed'), { body: LOOKS, quote: 'a'.repeat(64), expectUpdatedAt: makeCastDraft().updatedAt, token: 'older-order', shown: { usd: 0.2108, unknown: false } });
  render(
    <PaidOrder label="Generate 1 look" identity="new-order" costUsd={0.0527} costUnknown={false} ordering={false} onPaidClick={() => {}} items={[{ shape: 'square', count: 1, perUsd: 0.0527 }]} modelLabel="A model" providerLabel="a provider">
      <OrderNotice notice={lost} onRetry={() => {}} />
    </PaidOrder>,
  );
  const labels = screen.getAllByText(textWith(/Generate 1 look|1 look × ≈|Retry 4 looks/));
  expect.soft(labels.map((el) => el.textContent)).toEqual([expect.stringContaining('Generate 1 look'), expect.stringContaining('1 look × ≈'), expect.stringContaining('Retry 4 looks')]);
  expect(screen.getByRole('alert')).toHaveTextContent('may have been accepted. Retry sends the same order');
  expect(screen.getByRole('button', { name: /^retry 4 looks/i }).nextElementSibling).toHaveTextContent('excludes your prompt’s token costs');
});

it('a button that went off behind the question sells nothing, though what it would buy is still the same', async () => {
  const onPaidClick = vi.fn();
  const order = (blocked: string | null) => (
    <PaidOrder label="Generate" blocked={blocked} identity="the same" costUsd={0.21} costUnknown={false} ordering={false} onPaidClick={onPaidClick} items={[]} modelLabel="A model" providerLabel="a provider" />
  );
  const { rerender } = render(order(null));
  await userEvent.click(screen.getByRole('button', { name: /^generate/i }));
  rerender(order('Fix the name first.'));
  await answer('Continue');
  expect(onPaidClick).not.toHaveBeenCalled();
  expect(notice()).toBeInTheDocument();
  expect(localStorage.getItem('kva-paid-confirmed'), 'it was never answered').toBeNull();

  rerender(order(null));
  await userEvent.click(screen.getByRole('button', { name: /^generate/i }));
  await answer('Continue');
  expect(onPaidClick).toHaveBeenCalledTimes(1);
});

it.each(['Escape', 'Cancel', 'Continue'] as const)('keeps the keyboard at the order when %s closes the question during repricing', async (action) => {
  const onPaidClick = vi.fn();
  const order = (ready: boolean) => (
    <>
      <button>Unrelated</button>
      <PaidOrder label="Generate" identity={ready ? 'order' : undefined} costUsd={ready ? 0.21 : null} costUnknown={false} ordering={false} onPaidClick={onPaidClick} items={[]} modelLabel="A model" providerLabel="a provider" />
      <button>After order</button>
    </>
  );
  const { rerender } = render(order(true));
  const generate = screen.getByRole('button', { name: /^generate/i });
  await userEvent.click(generate);
  rerender(order(false));
  if (action === 'Escape') await userEvent.keyboard('{Escape}');
  else await answer(action);
  expect(generate).toBeDisabled();
  expect(generate.parentElement).toHaveFocus();
  if (action === 'Cancel') {
    await userEvent.tab();
    expect(screen.getByRole('button', { name: 'After order' })).toHaveFocus();
  }
  rerender(order(true));
  expect(action === 'Cancel' ? screen.getByRole('button', { name: 'After order' }) : generate).toHaveFocus();
  expect(onPaidClick).not.toHaveBeenCalled();
  expect(localStorage.getItem('kva-paid-confirmed')).toBeNull();
});
