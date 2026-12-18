// The Describe step inside its page, judged by what leaves the browser: every request is recorded at msw
// and counted. (What the step says on /cast/new — copy, prices, styles — is in
// pages/CastCreator.describe.test.tsx; here are the orders, the autosave, and what can go wrong in either.)
//
// SPEC (A3-4, ux-spec §3.1, §5, §6):
//   · /cast/new sends no POST until Generate is pressed and confirmed; then exactly one draft, one estimate
//     and one order — {kind, count as the button said, the estimate's quote, a token} — and the address
//     becomes the draft's by replacement, on Look. Going to another step and back cannot buy twice
//   · a price that differs, an estimate that fails and an order nobody answered each land on the draft's
//     Describe step with the reason; the last is never a second purchase when Generate is pressed again
//   · a draft that cannot be created is an error in place: nothing priced, nothing ordered, nothing lost
//   · on a draft: typing is one PATCH once it rests, a pick is one at once, and Generate has no price while
//     the draft is behind what is on screen. A refused save is said and not repeated; an unanswered one is
//   · what a profile is being drafted from cannot be edited
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CastDraft, CastOrderBody, CreateCastDraftBody, PatchCastDraftBody } from '../../../../../shared/api-types';
import { accepted, armBatches, changesIn, estimatesIn, gate, ordersIn, priceAt, recordRequests, refusal, requestsTo, TOKEN, type SeenRequest } from '../../../test/cast';
import { arrivedAt, cameBy, focusedOnStep, here, pricedButton, rail, renderCreator, stepButton, stepHeading } from '../../../test/creator';
import { CAST_DRAFT_ID as D, CAST_IMAGE_MODELS, castQuote, makeCastBatch, makeCastDraft, makeCastEstimate, makeCastImage } from '../../../test/fixtures';
import { MockEventSource } from '../../../test/mock-event-source';
import { http, HttpResponse, server } from '../../../test/msw';
import { installStorage, PAID_CONFIRMED } from '../../../test/storage';
import { textWith } from '../../../test/text';

const PATH = `/cast/drafts/${D}`;
const DRAFT = `/api${PATH}`;
const WHO = 'A night-shift baker who sings to her dough';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const who = () => screen.getByLabelText('Who are they?');
const looks = () => screen.getByLabelText(/how do they look/i);
const named = () => screen.getByLabelText('Name');
const generate = (n = 4) => screen.getByRole('button', { name: new RegExp(`^generate ${n} looks?\\b`, 'i') });
const priced = (price: string, n = 4) => pricedButton(new RegExp(`^generate ${n} looks?\\b`, 'i'), price);
const style = (name: RegExp) => screen.getByRole('radio', { name });
const posts = (seen: SeenRequest[]) => seen.filter((r) => r.method === 'POST').map((r) => r.path);
const patches = (seen: SeenRequest[]) => requestsTo(seen, 'PATCH', DRAFT).map((r) => r.json as PatchCastDraftBody);

/** One draft as the server keeps it: made by the create route or given, changed by PATCH, read back. */
function serveDraft(over: Partial<CastDraft> = {}, { patch }: { patch?: (n: number) => Response | Promise<void | Response> | undefined } = {}) {
  const state = { draft: makeCastDraft({ images: [], batches: [], ...over }) };
  priceAt(() => state.draft.updatedAt);
  let revision = 0;
  let calls = 0;
  const change = (next: Partial<CastDraft>) => {
    revision += 1;
    state.draft = { ...state.draft, ...next, updatedAt: `2026-12-12T11:00:${String(revision).padStart(2, '0')}.000Z` };
  };
  server.use(
    http.post('/api/cast/drafts', async ({ request }) => {
      const b = (await request.json()) as CreateCastDraftBody;
      change({ model: b.model!, brief: { name: b.name ?? '', description: b.description, look: b.look ?? '', style: b.style ?? null } });
      return HttpResponse.json({ draft: state.draft }, { status: 201 });
    }),
    http.get('/api/cast/drafts/:id', () => HttpResponse.json({ draft: state.draft })),
    http.patch('/api/cast/drafts/:id', async ({ request }) => {
      const b = (await request.json()) as PatchCastDraftBody;
      calls += 1;
      const answer = await patch?.(calls);
      if (answer) return answer;
      const text = Object.fromEntries(Object.entries(b.brief ?? {}).map(([k, v]) => [k, v.trim()])); // as the server does
      change({ brief: { ...state.draft.brief, ...text, ...(b.style !== undefined ? { style: b.style } : {}) }, ...(b.model ? { model: b.model } : {}) });
      return HttpResponse.json({ draft: state.draft });
    }),
  );
  return { state, change };
}

async function openNew() {
  renderCreator('/cast/new');
  await stepHeading('describe');
}
async function openDraft() {
  const page = renderCreator(PATH);
  await focusedOnStep('describe');
  return page;
}

let restoreStorage: () => void;
beforeEach(() => { restoreStorage = installStorage(PAID_CONFIRMED); });
afterEach(() => restoreStorage());

describe('Describe on /cast/new', () => {
  it('everything but Generate sends no POST at all', async () => {
    const seen = recordRequests(/^\/api\//);
    await openNew();
    await userEvent.type(named(), 'Bea');
    await userEvent.type(who(), WHO);
    await userEvent.type(looks(), 'silver hair');
    for (const name of [/anime/i, /realistic/i, /storybook/i]) await userEvent.click(style(name));
    await userEvent.click(screen.getByRole('button', { name: 'Options' }));
    await userEvent.click(style(/nano banana 3/i));
    for (const n of ['1', '2']) await userEvent.click(screen.getByRole('radio', { name: n }));
    for (const step of ['Look', 'Profile', 'Save', 'Describe']) await userEvent.click(stepButton(step));
    await focusedOnStep('describe');
    expect(looks(), 'the words are still here').toHaveValue('silver hair');
    await sleep(900); // past an autosave's rest
    expect(seen.filter((r) => r.method !== 'GET')).toEqual([]);
  });

  it('waits for a word about them, saying so; either field will do', async () => {
    await openNew();
    await waitFor(() => expect(generate()).toHaveTextContent('≈ $0.21'));
    expect(generate()).toBeDisabled();
    expect(generate()).toHaveAttribute('title', 'Describe them first — a line is enough.');
    expect(generate()).toHaveAccessibleDescription('Describe them first — a line is enough.');
    await userEvent.type(who(), '  ');
    expect(generate()).toBeDisabled();
    await userEvent.type(looks(), 'round glasses');
    expect(generate()).toBeEnabled();
    expect(screen.queryByText('Describe them first — a line is enough.')).not.toBeInTheDocument();
  });

  it('Cancel sends nothing; Continue creates, prices and orders once each, for what the button said', async () => {
    localStorage.removeItem('kva-paid-confirmed');
    localStorage.setItem('kva-cast-looks-count', '2');
    const seen = recordRequests();
    const { state } = serveDraft();
    armBatches();
    await openNew();
    await userEvent.type(named(), 'Bea');
    await userEvent.type(who(), WHO);
    await userEvent.click(style(/anime/i));
    await userEvent.click(await priced('≈ $0.11', 2));
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    await sleep(100);
    expect(posts(seen)).toEqual([]);

    await userEvent.click(generate(2));
    await userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Continue' }));
    await arrivedAt(PATH);
    expect(cameBy(), 'Back goes to the page before the creator').toBe('REPLACE');
    await focusedOnStep('look');
    expect(posts(seen).slice(0, 3)).toEqual(['/api/cast/drafts', `${DRAFT}/estimate`, `${DRAFT}/batches`]);
    expect(requestsTo(seen, 'POST', '/api/cast/drafts').map((r) => r.json)).toEqual([
      { kind: 'scratch', name: 'Bea', description: WHO, look: '', style: 'anime', model: CAST_IMAGE_MODELS.default },
    ]);
    const body = { kind: 'looks', count: 2 };
    expect(ordersIn(seen).map((r) => r.json)).toEqual([{ ...body, quote: castQuote(D, body), expectUpdatedAt: state.draft.updatedAt, clientToken: expect.stringMatching(TOKEN) }]);
    expect(localStorage.getItem('kva-cast-last-draft')).toBe(D);
    expect(localStorage.getItem('kva-cast-brief'), 'the brief is the draft\'s now: the next character starts blank').toBeNull();
  });

  it('a line about their look alone is the description the server asks for', async () => {
    const seen = recordRequests();
    serveDraft();
    armBatches();
    await openNew();
    await userEvent.type(looks(), 'round glasses, yellow apron');
    await userEvent.click(await priced('≈ $0.21'));
    await arrivedAt(PATH);
    expect(requestsTo(seen, 'POST', '/api/cast/drafts')[0]!.json).toMatchObject({ description: 'round glasses, yellow apron', look: '' });
  });

  it('another price orders nothing: the draft opens on Describe with the new one, and not under a double click', async () => {
    const seen = recordRequests();
    serveDraft();
    armBatches({ estimate: (_n, body) => HttpResponse.json(makeCastEstimate(body, { estUsd: 0.222, perImage: [0.0555, 0.0555, 0.0555, 0.0555] })) });
    await openNew();
    await userEvent.type(who(), WHO);
    const button = await priced('≈ $0.21');
    const clickedAt = Date.now();
    fireEvent.click(button);
    await priced('≈ $0.22');
    expect(Date.now() - clickedAt, 'the second half of a double click has passed').toBeGreaterThanOrEqual(499);
    expect(here()).toBe(PATH);
    expect(cameBy()).toBe('REPLACE');
    await focusedOnStep('describe');
    expect(screen.getByRole('alert')).toHaveTextContent('The price changed since it was shown — nothing was bought.');
    expect(screen.getByText(textWith('4 looks × ≈ $0.056'))).toBeInTheDocument();
    expect(who()).toHaveValue(WHO);
    await userEvent.click(stepButton('Profile'));
    await userEvent.click(stepButton('Describe'));
    await priced('≈ $0.22');
    expect(screen.queryByRole('alert'), 'said once: it is no news to someone who comes back').not.toBeInTheDocument();
    expect(ordersIn(seen)).toHaveLength(0);
  });

  it('what the page had to say about the first click is over once the new price is pressed', async () => {
    serveDraft();
    const { open, opened } = gate();
    armBatches({
      estimate: (_n, body) => HttpResponse.json(makeCastEstimate(body, { estUsd: 0.222, perImage: [0.0555, 0.0555, 0.0555, 0.0555] })),
      order: async (_n, body) => { await opened; return accepted(body); },
    });
    await openNew();
    await userEvent.type(who(), WHO);
    await userEvent.click(await priced('≈ $0.21'));
    const button = await priced('≈ $0.22');
    expect(screen.getByRole('alert')).toHaveTextContent('nothing was bought');
    await userEvent.click(button);
    expect(screen.queryByText(textWith('nothing was bought')), 'it would be untrue of this one').not.toBeInTheDocument();
    open();
    await focusedOnStep('look');
  });

  it('with a Segmind key only, the looks are Segmind\'s: its price, its model on the draft, and no word of a missing key', async () => {
    localStorage.setItem('kva-cast-looks-count', '2');
    server.use(http.get('/api/cast/image-models', () => HttpResponse.json({
      ...CAST_IMAGE_MODELS, default: 'gpt-image-2.6-sunburst@segmind', keys: { fal: false, segmind: true },
      models: CAST_IMAGE_MODELS.models.map((m) => ({ ...m, available: m.provider === 'segmind' })),
    })));
    const seen = recordRequests();
    serveDraft();
    armBatches({ estimate: (_n, body) => HttpResponse.json(makeCastEstimate(body, { model: 'gpt-image-2.6-sunburst@segmind', provider: 'segmind', estUsd: 0.111, perImage: [0.0555, 0.0555] })) });
    await openNew();
    await userEvent.type(who(), WHO);
    const button = await priced('≈ $0.11', 2);
    expect(screen.getByText(textWith('2 looks × ≈ $0.056 · GPT Image 2.6 Sunburst on Segmind'))).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Open Settings' })).not.toBeInTheDocument();
    await userEvent.click(button);
    await focusedOnStep('look');
    expect(requestsTo(seen, 'POST', '/api/cast/drafts').map((r) => (r.json as CreateCastDraftBody).model)).toEqual(['gpt-image-2.6-sunburst@segmind']);
    expect(ordersIn(seen)).toHaveLength(1);
  });

  it('a draft that cannot be created is said in place: nothing is priced or ordered, and the words are kept', async () => {
    const seen = recordRequests();
    server.use(http.post('/api/cast/drafts', () => refusal(409, 'a character profile bea.md already exists', 'pick another name')));
    await openNew();
    await userEvent.type(named(), 'Bea');
    await userEvent.type(who(), WHO);
    await userEvent.click(await priced('≈ $0.21'));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't start generating — a character profile bea.md already exists — pick another name");
    expect(posts(seen)).toEqual(['/api/cast/drafts']);
    expect(here()).toBe('/cast/new');
    expect(who()).toHaveValue(WHO);
    expect(localStorage.getItem('kva-cast-brief')).toContain(WHO);
    await waitFor(() => expect(generate()).toBeEnabled());
  });

  it('a price that could not be confirmed orders nothing, and says so on the draft', async () => {
    const seen = recordRequests();
    serveDraft();
    armBatches({ estimate: (n, body) => (n === 1 ? refusal(503, 'service unavailable') : HttpResponse.json(makeCastEstimate(body))) });
    await openNew();
    await userEvent.type(who(), WHO);
    await userEvent.click(await priced('≈ $0.21'));
    await waitFor(() => expect(here()).toBe(PATH), { timeout: 2000 });
    await focusedOnStep('describe');
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't start generating — the price could not be confirmed, so nothing was bought — service unavailable");
    expect(ordersIn(seen)).toHaveLength(0);
    await userEvent.click(await priced('≈ $0.21'));
    await focusedOnStep('look');
    expect(ordersIn(seen)).toHaveLength(1);
    expect(requestsTo(seen, 'POST', '/api/cast/drafts'), 'the same draft').toHaveLength(1);
  });

  it('an order without an answer that did land goes on to its looks', async () => {
    const seen = recordRequests();
    const { change } = serveDraft();
    armBatches({ order: (_n, { clientToken }) => { change({ batches: [makeCastBatch({ state: 'running', clientToken })] }); return refusal(502, 'bad gateway'); } });
    await openNew();
    await userEvent.type(who(), WHO);
    await userEvent.click(await priced('≈ $0.21'));
    await arrivedAt(PATH);
    await focusedOnStep('look');
    expect(ordersIn(seen)).toHaveLength(1);
  });

  it('one that may or may not have is said, never sent by itself, and pressed again is the same order', async () => {
    const seen = recordRequests();
    serveDraft();
    armBatches({ order: (n, body) => (n === 1 ? refusal(502, 'bad gateway') : accepted(body)) });
    await openNew();
    await userEvent.type(who(), WHO);
    await userEvent.click(await priced('≈ $0.21'));
    await waitFor(() => expect(here()).toBe(PATH), { timeout: 2000 });
    await focusedOnStep('describe');
    expect(screen.getByRole('alert')).toHaveTextContent('No clear answer came back (bad gateway) — the order may have been accepted.');
    await sleep(300);
    expect(ordersIn(seen)).toHaveLength(1);
    await userEvent.click(await priced('≈ $0.21'));
    await focusedOnStep('look');
    const [first, second] = ordersIn(seen).map((r) => r.json as CastOrderBody);
    expect(second, 'same quote, same token: the server cannot buy it twice').toEqual(first);
  });

  it('… and Retry is that same order, too', async () => {
    const seen = recordRequests();
    serveDraft();
    armBatches({ order: (n, body) => (n === 1 ? refusal(502, 'bad gateway') : accepted(body)) });
    await openNew();
    await userEvent.type(who(), WHO);
    await userEvent.click(await priced('≈ $0.21'));
    await userEvent.click(await pricedButton(/^retry 4 looks\b/i, '≈ $0.21'));
    await focusedOnStep('look');
    expect(ordersIn(seen)[1]!.json).toEqual(ordersIn(seen)[0]!.json);
  });

  it('if it turns up on the draft after all, the page says that instead', async () => {
    const seen = recordRequests();
    const { change } = serveDraft();
    armBatches({ order: () => refusal(502, 'bad gateway') });
    await openNew();
    await userEvent.type(who(), WHO);
    await userEvent.click(await priced('≈ $0.21'));
    expect(await screen.findByText(textWith('the order may have been accepted'), {}, { timeout: 2000 })).toBeInTheDocument();
    const turnsUp = (clientToken: string) => {
      change({ batches: [makeCastBatch({ state: 'queued', clientToken })] });
      act(() => { MockEventSource.emit(`${DRAFT}/events`, { type: 'batch', draftId: D, batchId: 'b001', state: 'queued' }); });
    };
    const reads = requestsTo(seen, 'GET', DRAFT).length;
    turnsUp('from-another-tab');
    await waitFor(() => expect(requestsTo(seen, 'GET', DRAFT).length).toBeGreaterThan(reads));
    await act(() => sleep(50));
    expect(screen.getByText(textWith('the order may have been accepted')), 'some other order is not this one').toBeInTheDocument();
    turnsUp((ordersIn(seen)[0]!.json as CastOrderBody).clientToken);
    expect(await screen.findByText(textWith('Your order had gone through after all'))).toBeInTheDocument();
    expect(screen.queryByText(textWith('the order may have been accepted'))).not.toBeInTheDocument();
  });

  it('while the purchase is under way the step is busy and fixed, from whichever step one comes back to it', async () => {
    const seen = recordRequests();
    serveDraft();
    const { open, opened } = gate();
    armBatches({ order: async (_n, body) => { await opened; return accepted(body); } });
    await openNew();
    await userEvent.type(who(), WHO);
    const button = await priced('≈ $0.21');
    await userEvent.click(screen.getByRole('button', { name: 'Options' }));
    await userEvent.click(button);
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
    expect(who()).toHaveAttribute('readonly');
    for (const name of [/nano banana 3/i, '2']) expect(screen.getByRole('radio', { name }), 'what was bought is not changed behind it').toBeDisabled();
    await userEvent.click(stepButton('Profile'));
    await userEvent.click(stepButton('Describe'));
    await focusedOnStep('describe');
    expect(generate()).toBeDisabled();
    fireEvent.click(generate());
    open();
    await arrivedAt(PATH);
    await focusedOnStep('look');
    expect(requestsTo(seen, 'POST', '/api/cast/drafts')).toHaveLength(1);
    expect(ordersIn(seen)).toHaveLength(1);
  });

  it('someone who has left meanwhile is not fetched back — and the order they clicked is still placed, once', async () => {
    const seen = recordRequests();
    serveDraft();
    const { open, opened } = gate();
    armBatches({ estimate: async (_n, body) => { await opened; return HttpResponse.json(makeCastEstimate(body)); } });
    await openNew();
    await userEvent.type(who(), WHO);
    await userEvent.click(await priced('≈ $0.21'));
    await waitFor(() => expect(estimatesIn(seen)).toHaveLength(1));
    await userEvent.click(screen.getByRole('button', { name: 'Cast' }));
    await arrivedAt('/cast');
    open();
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
    await sleep(100);
    expect(here()).toBe('/cast');
  });

  it('left and come back to while the draft is being created, the same click is the same purchase', async () => {
    const seen = recordRequests();
    serveDraft();
    armBatches();
    const { open, opened } = gate();
    server.use(http.post('/api/cast/drafts', async () => { await opened; return HttpResponse.json({ draft: makeCastDraft({ images: [], batches: [] }) }, { status: 201 }); }));
    const first = renderCreator('/cast/new');
    await stepHeading('describe');
    await userEvent.type(who(), WHO);
    await userEvent.click(await priced('≈ $0.21'));
    await waitFor(() => expect(requestsTo(seen, 'POST', '/api/cast/drafts')).toHaveLength(1));
    first.unmount();
    await openNew();
    expect(who()).toHaveValue(WHO);
    await userEvent.click(await priced('≈ $0.21'));
    open();
    await arrivedAt(PATH);
    await focusedOnStep('look');
    expect(requestsTo(seen, 'POST', '/api/cast/drafts')).toHaveLength(1);
    expect(ordersIn(seen)).toHaveLength(1);
  });

  it('a spark fills both fields and picks a style; with words there, it is gone', async () => {
    await openNew();
    const spark = screen.getByRole('button', { name: 'A tiny sock-puppet detective' });
    expect(screen.getByRole('group', { name: 'Need a spark?' })).toContainElement(spark);
    await userEvent.click(spark);
    expect(who()).toHaveFocus();
    expect((who() as HTMLTextAreaElement).value).toMatch(/sock-puppet detective/);
    expect((looks() as HTMLTextAreaElement).value).toMatch(/sock/);
    expect(style(/claymation/i)).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryByText('Need a spark?')).not.toBeInTheDocument();
    await priced('≈ $0.21');
  });

  it('a name nobody can have is refused before a click, and no name is fine', async () => {
    await openNew();
    await userEvent.type(who(), WHO);
    expect(screen.getByText("Optional for now — you'll need one to save.")).toBeInTheDocument();
    await priced('≈ $0.21');
    await userEvent.type(named(), 'new');
    expect(screen.getByText('“new” is reserved — try another name.')).toBeInTheDocument();
    expect(generate()).toBeDisabled();
    expect(generate()).toHaveAccessibleDescription('Fix the name first.');
    await userEvent.type(named(), 't');
    expect(generate()).toBeEnabled();
  });

  it('without a key there is no Generate and no Options, but two ways on', async () => {
    server.use(http.get('/api/cast/image-models', () => HttpResponse.json({
      ...CAST_IMAGE_MODELS, models: CAST_IMAGE_MODELS.models.map((m) => ({ ...m, available: false })), keys: { fal: false, segmind: false },
    })));
    await openNew();
    await userEvent.type(who(), WHO);
    expect(await screen.findByRole('link', { name: 'Open Settings' })).toHaveAttribute('href', '/settings');
    expect(screen.getByRole('link', { name: /create a blank character/i })).toHaveAttribute('href', '/cast/new/blank');
    expect(screen.queryByRole('button', { name: /generate/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Options' })).not.toBeInTheDocument();
  });

  it('a model list that cannot be read has no price to click, and can be asked for again', async () => {
    server.use(http.get('/api/cast/image-models', () => refusal(500, 'disk trouble')));
    await openNew();
    await userEvent.type(who(), WHO);
    expect(await screen.findByText(textWith('The image models could not be read — disk trouble'))).toBeInTheDocument();
    expect(generate()).toBeDisabled();
    expect(generate()).toHaveTextContent('≈ $…');
    server.use(http.get('/api/cast/image-models', () => HttpResponse.json(CAST_IMAGE_MODELS)));
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await priced('≈ $0.21');
  });

  it('the bare form is one link away', async () => {
    await openNew();
    expect(await screen.findByRole('link', { name: 'Create a blank character instead — you add images yourself.' })).toHaveAttribute('href', '/cast/new/blank');
  });
});

describe('Describe on a draft', () => {
  it('a burst of typing is one save once it rests, and there is no price until the new quote is in', async () => {
    const seen = recordRequests();
    serveDraft();
    const { open, opened } = gate();
    armBatches({ estimate: async (n, body) => { if (n > 1) await opened; return HttpResponse.json(makeCastEstimate(body)); } });
    await openDraft();
    await priced('≈ $0.21');
    await userEvent.type(who(), ', loudly');
    const typedAt = Date.now();
    expect(generate(), 'the price on file is for the old words').toBeDisabled();
    expect(generate()).toHaveTextContent('≈ $…');
    expect(within(rail()).getByRole('status')).toHaveTextContent('Saving…');
    await sleep(400);
    expect(patches(seen)).toEqual([]);
    await waitFor(() => expect(patches(seen)).toHaveLength(1), { timeout: 2000 });
    expect(Date.now() - typedAt).toBeGreaterThanOrEqual(700);
    await waitFor(() => expect(estimatesIn(seen)).toHaveLength(2));
    expect(generate()).toBeDisabled();
    expect(generate()).toHaveTextContent('≈ $…');
    open();
    await priced('≈ $0.21');
    expect(patches(seen)).toEqual([{ brief: { description: `${WHO}, loudly` }, expect: { brief: { description: WHO } } }]);
    expect(within(rail()).getByRole('status')).toHaveTextContent(/^Draft saved · /);
    expect(ordersIn(seen)).toHaveLength(0);
  });

  it('a style and a model are saved at once, each by itself', async () => {
    const seen = recordRequests();
    serveDraft();
    await openDraft();
    await userEvent.click(style(/anime/i));
    await waitFor(() => expect(patches(seen)).toEqual([{ style: 'anime', expect: { style: '3d-animated' } }]), { timeout: 500 });
    await userEvent.click(await screen.findByRole('button', { name: 'Options' }));
    await userEvent.click(style(/nano banana 3/i));
    await waitFor(() => expect(patches(seen)).toEqual([
      { style: 'anime', expect: { style: '3d-animated' } }, { model: 'nano-banana-3@fal', expect: { model: makeCastDraft().model } },
    ]), { timeout: 500 });
  });

  it('Generate buys the quote of the draft as it stands, once, and goes on to Look', async () => {
    const seen = recordRequests();
    const { state } = serveDraft();
    armBatches();
    await openDraft();
    const button = await priced('≈ $0.21');
    expect(screen.getByText(textWith('4 looks × ≈ $0.053 · GPT Image 2.6 Sunburst on fal.ai'))).toBeInTheDocument();
    fireEvent.click(button);
    fireEvent.click(button);
    await focusedOnStep('look');
    const body = { kind: 'looks', count: 4 };
    expect(ordersIn(seen).map((r) => r.json)).toEqual([{ ...body, quote: castQuote(D, body), expectUpdatedAt: state.draft.updatedAt, clientToken: expect.stringMatching(TOKEN) }]);
    expect(posts(seen)).not.toContain('/api/cast/drafts');
  });

  it('someone who went on to another step while the order was out is not fetched from it', async () => {
    const seen = recordRequests();
    serveDraft();
    const { open, opened } = gate();
    armBatches({ order: async (_n, body) => { await opened; return accepted(body); } });
    await openDraft();
    await userEvent.click(await priced('≈ $0.21'));
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
    await userEvent.click(stepButton('Profile'));
    await focusedOnStep('profile');
    const before = requestsTo(seen, 'GET', DRAFT).length;
    open();
    await waitFor(() => expect(requestsTo(seen, 'GET', DRAFT).length, 'the order is in, and the draft is read again').toBeGreaterThan(before));
    await act(() => sleep(100));
    expect(screen.getByRole('heading', { level: 2, name: 'Profile' })).toHaveFocus();
  });

  it('an order the server turns away says why and stays here; one without an answer offers the same order again', async () => {
    const seen = recordRequests();
    serveDraft();
    armBatches({ order: (n, body) => (n === 1 ? refusal(400, 'no fal key', 'add one in Settings') : n === 2 ? refusal(502, 'bad gateway') : accepted(body)) });
    await openDraft();
    await userEvent.click(await priced('≈ $0.21'));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't start generating — no fal key — add one in Settings");
    await userEvent.click(await priced('≈ $0.21'));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('the order may have been accepted'));
    await userEvent.click(await pricedButton(/^retry 4 looks\b/i, '≈ $0.21'));
    await focusedOnStep('look');
    const tokens = ordersIn(seen).map((r) => (r.json as CastOrderBody).clientToken);
    expect(tokens).toHaveLength(3);
    expect(tokens[2]).toBe(tokens[1]);
    expect(tokens[1]).not.toBe(tokens[0]);
  });

  it('a refused save is said and not repeated; the words stay, and the person can ask again', async () => {
    const seen = recordRequests();
    serveDraft({}, { patch: (n) => (n === 1 ? refusal(409, 'a profile is being drafted', 'wait for it') : undefined) });
    await openDraft();
    await priced('≈ $0.21');
    const reads = requestsTo(seen, 'GET', DRAFT).length;
    await userEvent.type(who(), '!');
    expect(await screen.findByText(textWith("Couldn't save the draft — a profile is being drafted — wait for it"), {}, { timeout: 2000 })).toBeInTheDocument();
    await waitFor(() => expect(requestsTo(seen, 'GET', DRAFT).length, 'it looks at the draft again').toBeGreaterThan(reads));
    await sleep(2500); // past the first wait of a retry
    expect(patches(seen), 'and does not ask again').toHaveLength(1);
    expect(who()).toHaveValue(`${WHO}!`);
    expect(generate(), 'nothing to buy for words the draft does not have').toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Save again' }));
    await priced('≈ $0.21');
    const change = { brief: { description: `${WHO}!` }, expect: { brief: { description: WHO } } };
    expect(patches(seen)).toEqual([change, change]);
    expect(screen.queryByText(textWith("Couldn't save the draft"))).not.toBeInTheDocument();
  }, 10_000);

  it('a save without an answer is sent again by itself, said while it waits', async () => {
    const seen = recordRequests();
    serveDraft({}, { patch: (n) => (n === 1 ? HttpResponse.error() : undefined) });
    await openDraft();
    await userEvent.click(style(/comic/i));
    expect((await screen.findAllByText("Couldn't save the draft — retrying.")).length).toBeGreaterThan(0);
    expect(generate()).toBeDisabled();
    const change = { style: 'comic', expect: { style: '3d-animated' } };
    await waitFor(() => expect(patches(seen)).toEqual([change, { ...change, pending: { style: 'comic' } }]), { timeout: 4000 });
    await priced('≈ $0.21');
    expect(screen.queryByText("Couldn't save the draft — retrying.")).not.toBeInTheDocument();
  }, 10_000);

  it('a save in the middle of a sentence eats nothing, and what is typed during one follows it', async () => {
    const seen = recordRequests();
    const { open, opened } = gate();
    serveDraft({}, { patch: async (n) => { if (n === 2) await opened; } });
    await openDraft();
    await userEvent.type(who(), ' ');
    await userEvent.type(looks(), 'tall ');
    await waitFor(() => expect(within(rail()).getByRole('status')).toHaveTextContent(/^Draft saved/), { timeout: 2000 });
    expect(looks(), 'the server trims; the box does not').toHaveValue('tall ');
    await userEvent.type(looks(), 'and');
    await waitFor(() => expect(patches(seen)).toHaveLength(2), { timeout: 2000 });
    await userEvent.type(looks(), ' thin');
    await sleep(900);
    expect(patches(seen), 'one at a time').toHaveLength(2);
    expect(looks()).toHaveValue('tall and thin');
    open();
    await waitFor(() => expect(patches(seen)).toHaveLength(3));
    expect(patches(seen)[2]).toEqual({ brief: { look: 'tall and thin' }, expect: { brief: { look: 'tall and' } } });
    await priced('≈ $0.21');
  }, 10_000);

  it('a name or a description the server would refuse waits here, and holds nothing else up', async () => {
    const seen = recordRequests();
    serveDraft();
    await openDraft();
    await userEvent.type(named(), '/');
    await userEvent.clear(who());
    await userEvent.type(looks(), 'tall');
    await waitFor(() => expect(patches(seen)).toEqual([{ brief: { look: 'tall' }, expect: { brief: { look: '' } } }]), { timeout: 2000 });
    expect(generate()).toBeDisabled();
    expect(generate()).toHaveAccessibleDescription('Describe them first — a line is enough.');
    await userEvent.type(who(), 'A baker');
    expect(generate()).toHaveAccessibleDescription('Fix the name first.');
    await userEvent.type(named(), '{Backspace}');
    await waitFor(() => expect(patches(seen).at(-1)).toEqual({ brief: { description: 'A baker' }, expect: { brief: { description: WHO } } }), { timeout: 2000 });
    await priced('≈ $0.21');
  }, 10_000);

  it('going on to another step, or away, saves the last words at once', async () => {
    const seen = recordRequests();
    serveDraft();
    const page = await openDraft();
    await userEvent.type(who(), ' a');
    await userEvent.click(stepButton('Save'));
    await waitFor(() => expect(patches(seen)).toEqual([{ brief: { description: `${WHO} a` }, expect: { brief: { description: WHO } } }]), { timeout: 400 });
    await userEvent.click(stepButton('Describe'));
    await userEvent.type(who(), 'b');
    page.unmount();
    await waitFor(() => expect(patches(seen)).toHaveLength(2), { timeout: 400 });
    expect(patches(seen)[1]).toEqual({ brief: { description: `${WHO} ab` }, expect: { brief: { description: `${WHO} a` } } });
  });

  const withSegmind = {
    ...CAST_IMAGE_MODELS, keys: { fal: true, segmind: true },
    models: CAST_IMAGE_MODELS.models.map((m) => ({ ...m, available: true })),
  };

  it.each(['fresh cache', 'stale cache', 'failed refresh'])('rechecks the saved provider before switching it (%s)', async (scenario) => {
    const seen = recordRequests();
    const model = 'nano-banana-3@segmind';
    const { state } = serveDraft({ model });
    // Hold the draft GET while we seed the catalog left by a previous page.
    const draft = gate();
    const refresh = gate();
    server.use(
      http.get('/api/cast/drafts/:id', async () => { await draft.opened; return HttpResponse.json({ draft: state.draft }); }),
      http.get('/api/cast/image-models', async () => {
        await refresh.opened;
        return scenario === 'failed refresh' ? refusal(500, 'cannot check keys') : HttpResponse.json(withSegmind);
      }),
    );
    const { client } = renderCreator(PATH);
    if (scenario === 'fresh cache') client.setQueryDefaults(['cast-image-models'], { staleTime: 10_000 }); // as in main.tsx
    client.setQueryData(['cast-image-models'], CAST_IMAGE_MODELS);
    draft.open();
    await focusedOnStep('describe');
    try {
      await waitFor(() => expect(requestsTo(seen, 'GET', '/api/cast/image-models')).toHaveLength(1));
      expect.soft(patches(seen), 'no switch while waiting for the current key status').toEqual([]);
    } finally { refresh.open(); }
    await waitFor(() => expect(client.getQueryState(['cast-image-models'])?.fetchStatus).toBe('idle'));
    if (scenario === 'failed refresh') {
      expect(await screen.findByText(textWith('The image models could not be read — cannot check keys'))).toBeInTheDocument();
      server.use(http.get('/api/cast/image-models', () => HttpResponse.json(withSegmind)));
      await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    }
    await priced('≈ $0.21');
    expect(patches(seen)).toEqual([]);
    expect(state.draft.model).toBe(model);
    expect(ordersIn(seen)).toEqual([]);
  });

  it('rechecks the provider when another tab adds a key and picks it on an already open draft', async () => {
    const seen = recordRequests();
    const { change, state } = serveDraft();
    await openDraft();
    await priced('≈ $0.21');
    server.use(http.get('/api/cast/image-models', () => HttpResponse.json(withSegmind)));
    change({ model: 'nano-banana-3@segmind' });
    act(() => { MockEventSource.emit(`${DRAFT}/events`, { type: 'draft', draftId: D, status: 'open', active: 0, updatedAt: state.draft.updatedAt }); });
    await waitFor(() => expect(requestsTo(seen, 'GET', '/api/cast/image-models')).toHaveLength(2));
    await priced('≈ $0.21');
    expect(patches(seen)).toEqual([]);
    expect(state.draft.model).toBe('nano-banana-3@segmind');
    expect(ordersIn(seen)).toEqual([]);
  });

  it.each(['initial', 'background'])('an earlier image catalog (%s read) cannot verify a newly picked provider', async (read) => {
    const seen = recordRequests();
    const { change, state } = serveDraft();
    const old = gate();
    const delay = () => server.use(http.get('/api/cast/image-models', async () => { await old.opened; return HttpResponse.json(CAST_IMAGE_MODELS); }));
    if (read === 'initial') delay();
    const { client } = await openDraft();
    if (read === 'background') {
      await priced('≈ $0.21');
      delay();
      void client.invalidateQueries({ queryKey: ['cast-image-models'] });
    }
    await waitFor(() => expect(requestsTo(seen, 'GET', '/api/cast/image-models')).toHaveLength(read === 'initial' ? 1 : 2));
    server.use(http.get('/api/cast/image-models', () => HttpResponse.json(withSegmind)));
    change({ model: 'nano-banana-3@segmind' });
    act(() => { client.setQueryData(['cast-draft', D], { draft: state.draft }); });
    try {
      await waitFor(() => expect(rail()).toHaveTextContent('Nano Banana 3 on Segmind'));
    } finally { old.open(); }
    await waitFor(() => expect(client.getQueryData(['cast-image-models'])).toEqual(withSegmind));
    await priced('≈ $0.21');
    expect(patches(seen)).toEqual([]);
    expect(state.draft.model).toBe('nano-banana-3@segmind');
  });

  it('a draft whose provider has lost its key moves to the other one, once, before it has a price', async () => {
    const seen = recordRequests();
    serveDraft({ model: 'nano-banana-3@segmind' });
    await openDraft();
    expect(await screen.findByText('Nano Banana 3 needs a Segmind key — switched to Nano Banana 3 on fal.ai.')).toBeInTheDocument();
    await priced('≈ $0.21');
    expect(patches(seen)).toEqual([{ model: 'nano-banana-3@fal', expect: { model: 'nano-banana-3@segmind' } }]);
    expect(ordersIn(seen)).toHaveLength(0);
  });

  it('while its profile is being drafted the words are fixed, and why is said', async () => {
    const seen = recordRequests();
    serveDraft({ profile: { ...makeCastDraft().profile, state: 'running', jobId: `cast:${D}/p1` } });
    await openDraft();
    expect(screen.getByText('The profile is being drafted from this description — edit it once it lands.')).toBeInTheDocument();
    for (const field of [named(), who(), looks()]) {
      expect(field).toHaveAttribute('readonly');
      await userEvent.type(field, 'x');
    }
    await userEvent.click(style(/comic/i));
    await sleep(900);
    expect(changesIn(seen)).toEqual([]);
    await priced('≈ $0.21'); // looks do not wait for a profile
  });

  it('once a look is chosen, changing style explains that only an explicit Restyle converts it', async () => {
    const image = makeCastImage({ id: 'i001' });
    serveDraft({ images: [image], batches: [makeCastBatch({ imageIds: ['i001'] })], selection: { hero: 'i001', views: [], descriptions: {} } });
    localStorage.setItem(`kva-cast-step:${D}`, 'describe');
    await openDraft();
    expect(screen.getByText(/^New looks will be 3D animated — your chosen look and its views don't change\./)).toBeInTheDocument();
    await userEvent.click(style(/anime/i));
    expect(screen.getByText(/^New looks will be Anime/)).toBeInTheDocument();
    expect(screen.getByText(/restyle on the look step/i)).toBeInTheDocument();
  });

  it('a draft that was saved takes no more words or orders', async () => {
    serveDraft({ status: 'committed', commit: { slug: 'bea', mode: 'create' } });
    const seen = recordRequests();
    await openDraft();
    expect(who()).toHaveAttribute('readonly');
    expect(screen.queryByRole('button', { name: /generate/i })).not.toBeInTheDocument();
    await sleep(50);
    expect(estimatesIn(seen)).toEqual([]);
  });
});
