// Step 1 on /cast/new — and the first purchase. No draft exists yet: the brief lives in this
// browser, the price on the button comes from GET /api/cast/image-models, and the click is what
// creates the draft, quotes the batch on it, and buys it — in that order, once.
//
// SPEC (A3-4, ux-spec §3.1, §4, §5):
//   · typing, picking a style, opening Options and moving between steps send NOTHING (no draft, no
//     estimate, no order): the only requests are reads
//   · the button says what it buys and what it costs ("Generate 4 looks" ≈ $0.21) with the formula
//     line under it; looks-per-batch 1 | 2 | 4 and the model change both; it waits for a description
//     ("Describe them first — a line is enough.")
//   · the click: POST drafts (the brief) → POST …/estimate → POST …/batches with that quote and one
//     token, then /cast/drafts/<id> on Look. A double click is one draft and one order, also when its
//     second half lands on the Look step's own button
//   · the first paid click asks once, in words that cover images; Cancel creates nothing
//   · a price that moved between the page and the new draft's quote buys nothing: the button shows the
//     new price first
//   · an unknown price is 'rate not on file' and 'Price not set', and still buys; no key → no paid
//     button, a way to Settings
//   · eight styles in the 'Art style' group, exactly the recommended one marked (from data); Realistic
//     warns harder when the default video model is Seedance
//   · the brief survives a reload, 'Start over' clears it; 'Pick up your last draft' appears only while
//     that draft still exists
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CastImageModelsResponse, CreateCastDraftBody } from '../../../shared/api-types';
import { http, HttpResponse, server } from '../test/msw';
import { CAST_DRAFT_ID as D, CAST_IMAGE_MODELS, SETUP_COMPLETE, makeCastDraft, makeCastEstimate } from '../test/fixtures';
import { armBatches, changesIn, estimatesIn, ordersIn, quotesItself, recordRequests, requestsTo, TOKEN } from '../test/cast';
import { pageText, textWith, wholeText } from '../test/text';
import { PAID_CONFIRMED, installStorage } from '../test/storage';
import { arrivedAt, focusedOnStep, pricedButton, renderCreator, stepButton, stepHeading } from '../test/creator';

const WHO = 'A night-shift baker who sings to her dough';
const generate = (n = 4) => new RegExp(`^generate ${n} looks?\\b`, 'i');
const describeThem = (text = WHO) => userEvent.type(screen.getByLabelText(/who are they/i), text);
/** The create route: the new draft, empty (the server answers the order before any image lands). */
function createsDraft() {
  let draft = makeCastDraft({ images: [], batches: [] });
  server.use(
    http.post('/api/cast/drafts', async ({ request }) => {
      const brief = (await request.json()) as CreateCastDraftBody;
      draft = makeCastDraft({
        images: [], batches: [], model: brief.model ?? 'gpt-image-2.6-sunburst@fal',
        brief: { name: brief.name ?? '', description: brief.description, look: brief.look ?? '', style: brief.style ?? '3d-animated' },
      });
      return HttpResponse.json({ draft }, { status: 201 });
    }),
    http.get('/api/cast/drafts/:id', () => HttpResponse.json({ draft })),
  );
}
const unpriced: CastImageModelsResponse = { ...CAST_IMAGE_MODELS, models: CAST_IMAGE_MODELS.models.map((m) => ({ ...m, prices: null })) };

let restoreStorage: () => void;
beforeEach(() => { restoreStorage = installStorage(PAID_CONFIRMED); });
afterEach(() => restoreStorage());

describe('CastCreator — Describe, before a click', () => {
  it('typing, styles, Options and the steps send nothing but reads', async () => {
    const seen = recordRequests();
    renderCreator('/cast/new');
    await stepHeading('describe');
    await describeThem();
    await userEvent.type(screen.getByLabelText(/how do they look/i), 'silver hair');
    await userEvent.click(within(screen.getByRole('radiogroup', { name: 'Art style' })).getByRole('radio', { name: /anime/i }));
    await userEvent.click(screen.getByRole('button', { name: /options/i }));
    await userEvent.click(screen.getByRole('radio', { name: '2' }));
    await userEvent.click(stepButton('Look'));
    await focusedOnStep('look');
    await userEvent.click(stepButton('Profile'));
    await focusedOnStep('profile');
    await userEvent.click(stepButton('Describe'));
    await focusedOnStep('describe');
    await new Promise((r) => setTimeout(r, 900)); // past an autosave debounce
    expect(changesIn(seen), 'nothing was created, saved or bought').toEqual([]);
    expect(estimatesIn(seen), 'no draft, so nothing to estimate yet').toEqual([]);
  });

  it('the button waits for a description, then says what it buys and what it costs', async () => {
    renderCreator('/cast/new');
    await stepHeading('describe');
    const button = () => screen.getByRole('button', { name: generate() });
    await waitFor(() => expect(button()).toHaveTextContent('≈ $0.21'));
    expect(button()).toBeDisabled();
    expect(screen.getByText(textWith('Describe them first — a line is enough.'))).toBeInTheDocument();
    await describeThem();
    await waitFor(() => expect(button()).toBeEnabled());
    expect(screen.getByText(wholeText('4 looks × ≈ $0.053 · GPT Image 2.6 Sunburst on fal.ai'))).toBeInTheDocument();
    expect(screen.getByText(wholeText('Estimates — image models bill by tokens, so the charge can differ slightly.'))).toBeInTheDocument();
  });

  it('looks per batch and the model change the order and its price', async () => {
    renderCreator('/cast/new');
    await stepHeading('describe');
    await describeThem();
    await userEvent.click(screen.getByRole('button', { name: /options/i }));
    await userEvent.click(within(screen.getByRole('radiogroup', { name: /looks per batch/i })).getByRole('radio', { name: '2' }));
    await pricedButton(generate(2), '≈ $0.11');
    expect(screen.getByText(textWith('2 looks × ≈ $0.053'))).toBeInTheDocument();
    await userEvent.click(within(screen.getByRole('radiogroup', { name: /looks per batch/i })).getByRole('radio', { name: '1' }));
    await pricedButton(generate(1), '≈ $0.05');
    await userEvent.click(screen.getByRole('radio', { name: /nano banana 3/i }));
    await pricedButton(generate(1), '≈ $0.04');
    expect(screen.getByText(wholeText('1 look × ≈ $0.041 · Nano Banana 3 on fal.ai'))).toBeInTheDocument();
  });

  it('eight styles, the recommended one marked by the data and chosen by default', async () => {
    renderCreator('/cast/new');
    await stepHeading('describe');
    const group = screen.getByRole('radiogroup', { name: 'Art style' });
    const tiles = within(group).getAllByRole('radio');
    expect(tiles).toHaveLength(8);
    expect(tiles.filter((t) => /recommended/i.test(t.textContent ?? '')).map((t) => t.textContent)).toEqual([expect.stringContaining('3D animated')]);
    expect(within(group).getByRole('radio', { name: /3d animated/i })).toHaveAttribute('aria-checked', 'true');

    await userEvent.click(within(group).getByRole('radio', { name: /realistic/i }));
    expect(within(group).getByRole('radio', { name: /realistic/i })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByText(textWith('Realistic faces are the most likely to be refused'))).toBeInTheDocument();
  });

  it('Realistic warns harder when videos render on Seedance', async () => {
    server.use(
      http.get('/api/setup/status', () => HttpResponse.json({ ...SETUP_COMPLETE, defaults: { ...SETUP_COMPLETE.defaults, backend: 'seedance-2.0@fal' } })),
      http.get('/api/settings/defaults', () => HttpResponse.json({ ...SETUP_COMPLETE.defaults, backend: 'seedance-2.0@fal' })),
    );
    renderCreator('/cast/new');
    await stepHeading('describe');
    await userEvent.click(within(screen.getByRole('radiogroup', { name: 'Art style' })).getByRole('radio', { name: /realistic/i }));
    expect(await screen.findByText(textWith('Your default video model is Seedance, which checks realistic faces for likeness'))).toBeInTheDocument();
  });

  it('with no image key there is nothing to buy — and a way to add one', async () => {
    server.use(http.get('/api/cast/image-models', () => HttpResponse.json({
      ...CAST_IMAGE_MODELS, models: CAST_IMAGE_MODELS.models.map((m) => ({ ...m, available: false })), keys: { fal: false, segmind: false },
    })));
    renderCreator('/cast/new');
    await stepHeading('describe');
    await describeThem();
    expect(await screen.findByText(textWith('Generating needs a fal.ai or Segmind key.'))).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: generate() })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /open settings/i })).toHaveAttribute('href', '/settings');
  });
});

describe('CastCreator — the first batch', () => {
  it('one click: the draft, its quote, and one order for exactly that quote — then Look', async () => {
    const seen = recordRequests();
    createsDraft();
    armBatches();
    renderCreator('/cast/new');
    await stepHeading('describe');
    await describeThem();
    await userEvent.click(await pricedButton(generate(), '≈ $0.21'));
    await arrivedAt(`/cast/drafts/${D}`);
    await focusedOnStep('look');

    const created = requestsTo(seen, 'POST', '/api/cast/drafts');
    expect(created).toHaveLength(1);
    expect(created[0]!.json).toMatchObject({ description: WHO, style: '3d-animated' });
    expect(ordersIn(seen)).toHaveLength(1);
    const [order] = ordersIn(seen);
    expect(order!.json).toMatchObject({ kind: 'looks', count: 4, clientToken: expect.stringMatching(TOKEN) });
    expect(quotesItself(order!), 'the quote is the estimate of exactly this body').toBe(true);
    const order_ = seen.map((r) => `${r.method} ${r.path}`);
    expect(order_.indexOf('POST /api/cast/drafts')).toBeLessThan(order_.findIndex((r) => r.endsWith('/batches')));
  });

  it('a double click is one draft and one order', async () => {
    const seen = recordRequests();
    createsDraft();
    armBatches();
    renderCreator('/cast/new');
    await stepHeading('describe');
    await describeThem();
    const button = await pricedButton(generate(), '≈ $0.21');
    fireEvent.click(button);
    fireEvent.click(button);
    await arrivedAt(`/cast/drafts/${D}`);
    await new Promise((r) => setTimeout(r, 100));
    expect(requestsTo(seen, 'POST', '/api/cast/drafts')).toHaveLength(1);
    expect(ordersIn(seen)).toHaveLength(1);
  });

  // The order opens the Look step, whose own paid button can come up under the pointer: in a short window the
  // second half of a double click landed on that one. It is another button, with a new quote — and no click.
  const secondHalf = async (n: RegExp, path: string) => {
    const seen = recordRequests();
    createsDraft();
    armBatches();
    localStorage.setItem(`kva-cast-step:${D}`, 'describe');
    renderCreator(path);
    await stepHeading('describe');
    if (path === '/cast/new') await describeThem();
    const clickedAt = Date.now();
    fireEvent.click(await pricedButton(generate(), '≈ $0.21'));
    await focusedOnStep('look');
    const next = screen.getByRole('button', { name: n });
    for (; Date.now() < clickedAt + 450; await act(() => new Promise((r) => { setTimeout(r, 20); }))) fireEvent.click(next);
    expect(ordersIn(seen), 'bought once').toHaveLength(1);
    fireEvent.click(await pricedButton(n, '≈ $0.21')); // and a click of its own does buy
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(2));
  };
  it('nor does the second half of one buy from the button that takes its place: on the draft it creates', () => secondHalf(/^generate 4 looks\b/i, '/cast/new'));
  it('… and on a saved draft', () => secondHalf(/^generate 4 looks\b/i, `/cast/drafts/${D}`));

  it('the first paid click asks once, in words that cover images; Cancel creates nothing', async () => {
    restoreStorage();
    restoreStorage = installStorage();
    const seen = recordRequests();
    createsDraft();
    armBatches();
    renderCreator('/cast/new');
    await stepHeading('describe');
    await describeThem();
    await userEvent.click(await pricedButton(generate(), '≈ $0.21'));
    const dialog = await screen.findByRole('dialog', { name: 'This one spends real money' });
    expect(dialog).toHaveTextContent('Generating images and rendering video call your provider (fal.ai or Segmind)');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await new Promise((r) => setTimeout(r, 100));
    expect(changesIn(seen), 'not even a draft').toEqual([]);

    await userEvent.click(screen.getByRole('button', { name: generate() }));
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Continue' }));
    await arrivedAt(`/cast/drafts/${D}`);
    expect(ordersIn(seen)).toHaveLength(1);
  });

  it('a price that moved before the order buys nothing: the new price is shown first', async () => {
    const seen = recordRequests();
    createsDraft();
    armBatches({ estimate: (_n, body) => HttpResponse.json(makeCastEstimate(body, { estUsd: 0.222, perImage: [0.0555, 0.0555, 0.0555, 0.0555] })) });
    renderCreator('/cast/new');
    await stepHeading('describe');
    await describeThem();
    await userEvent.click(await pricedButton(generate(), '≈ $0.21'));
    const button = await pricedButton(generate(), '≈ $0.22');
    expect(ordersIn(seen), 'nothing was bought at the price nobody saw').toHaveLength(0);
    await userEvent.click(button);
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
  });

  it('a model with no rate on file says so — and still buys', async () => {
    server.use(http.get('/api/cast/image-models', () => HttpResponse.json(unpriced)));
    const seen = recordRequests();
    createsDraft();
    armBatches({ estimate: (_n, body) => HttpResponse.json(makeCastEstimate(body, { estUsd: null, perImage: [null, null, null, null], unknownPrice: true })) });
    renderCreator('/cast/new');
    await stepHeading('describe');
    await describeThem();
    const button = await pricedButton(generate(), 'rate not on file');
    expect(screen.getByText(textWith('Price not set — this still costs money'))).toBeInTheDocument();
    expect(pageText(), 'unknown is never $0').not.toMatch(/\$0(\.0+)?(?![\d.])/);
    await userEvent.click(button);
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
  });
});

describe('CastCreator — the unsaved brief', () => {
  it('survives a reload, and Start over clears it', async () => {
    const first = renderCreator('/cast/new');
    await stepHeading('describe');
    await describeThem();
    await waitFor(() => expect(localStorage.getItem('kva-cast-brief')).toContain(WHO));
    first.unmount();
    renderCreator('/cast/new');
    await waitFor(() => expect(screen.getByLabelText(/who are they/i)).toHaveValue(WHO));
    await userEvent.click(screen.getByRole('button', { name: /start over/i }));
    await waitFor(() => expect(screen.getByLabelText(/who are they/i)).toHaveValue(''));
  });

  it('offers the last draft only while it still exists, and the bare form always', async () => {
    localStorage.setItem('kva-cast-last-draft', D);
    const first = renderCreator('/cast/new');
    const link = await screen.findByRole('link', { name: 'Pick up your last draft' });
    expect(link).toHaveAttribute('href', `/cast/drafts/${D}`);
    expect(screen.getByRole('link', { name: /create a blank character instead/i })).toHaveAttribute('href', '/cast/new/blank');
    first.unmount();

    server.use(http.get('/api/cast/drafts/:id', () => HttpResponse.json({ error: 'no such draft', hint: '' }, { status: 404 })));
    renderCreator('/cast/new');
    await stepHeading('describe');
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByRole('link', { name: 'Pick up your last draft' })).not.toBeInTheDocument();
  });
});
