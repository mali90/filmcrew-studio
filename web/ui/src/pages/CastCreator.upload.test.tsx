// The image path goes through the creator, first-paid question, order book and selection writer used for text.
// Browser decoding is stubbed in jsdom. Files, consent and chosen revision are observed at the upload client,
// and all other writes, including EVERY purchase, at the mock server.
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CastDraft, CastImageModelsResponse, CastOrderBody } from '../../../shared/api-types';
import { api } from '../api/client';
import { holdOrders, isHeld } from '../components/cast/creator/orders';
import { accepted, armBatches, changesIn, gate, orderedBody, ordersIn, priceAt, quotesItself, recordRequests, refusal, requestsTo, selectionRoute } from '../test/cast';
import { arrivedAt, focusedOnStep, pricedButton, railButton, renderCreator, stepButton } from '../test/creator';
import { CAST_AT, CAST_DRAFT_ID as D, CAST_IMAGE_MODELS, makeCastBatch, makeCastDraft, makeCastEstimate, makeCastImage } from '../test/fixtures';
import { http, HttpResponse, server } from '../test/msw';
import { installStorage } from '../test/storage';

const PATH = `/cast/drafts/${D}`;
const AFTER = '2026-12-12T10:01:00.000Z';
const ownImage = /use my own image/i;
const asLook = /use my image as the look/i;
const clean = /^make a clean front view/i;
const accept = /I made this image or have the right to use it/i;
const file = (type = 'image/png', bytes = [137, 80, 78, 71, 13, 10, 26, 10]) =>
  new File([Uint8Array.from(bytes)], `portrait.${type.split('/')[1]}`, { type });
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const pick = (item: File) => fireEvent.change(screen.getByLabelText('Image file'), { target: { files: [item] } });
const consent = () => screen.getByRole('checkbox', { name: accept });
const preview = async (item = file()) => {
  await userEvent.click(button(ownImage));
  await userEvent.click(consent());
  pick(item);
  return screen.findByRole('button', { name: asLook });
};
const confirm = async (name: string) => userEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name }));
const models = (value: CastImageModelsResponse) => server.use(http.get('/api/cast/image-models', () => HttpResponse.json(value)));
const noKeys = () => models({ ...CAST_IMAGE_MODELS, keys: { fal: false, segmind: false }, models: CAST_IMAGE_MODELS.models.map((m) => ({ ...m, available: false })) });
const upload = (id = 'i001') => makeCastImage({
  role: 'upload', id, batchId: null, provenance: { source: 'upload', submits: 0, width: 1024, height: 1024 },
});
const empty = () => makeCastDraft({ kind: 'upload', brief: { name: '', description: '', look: '', style: null }, batches: [], images: [] });
const bitmap = (width = 1024, height = width) => ({ width, height, close: vi.fn() });
const decode = vi.fn(async () => bitmap());
const revoke = vi.fn();
let restore: () => void;

beforeEach(() => {
  restore = installStorage();
  decode.mockReset().mockResolvedValue(bitmap());
  revoke.mockReset();
  vi.stubGlobal('createImageBitmap', decode);
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: vi.fn(() => 'blob:chosen') });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revoke });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    drawImage: vi.fn(), getImageData: () => ({ data: new Uint8ClampedArray([44, 44, 44, 255]) }),
  } as unknown as CanvasRenderingContext2D);
});
afterEach(() => {
  cleanup();
  restore();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(URL, 'createObjectURL');
  Reflect.deleteProperty(URL, 'revokeObjectURL');
});

function studio(start = empty()) {
  const state = { draft: start };
  const send = vi.spyOn(api, 'uploadCastImage').mockImplementation(async (_id, _file, options) => {
    const original = upload(`i00${state.draft.images.length + 1}`);
    const image = options.view ? { ...original, role: 'view' as const, view: options.view.view, parentId: options.heroId ?? null } : original;
    const { selection } = state.draft;
    state.draft = { ...state.draft, updatedAt: AFTER, images: [...state.draft.images, image],
      kind: state.draft.kind === 'extend' ? 'extend' : 'upload', brief: { ...state.draft.brief, ...(options.style !== undefined ? { style: options.style } : {}) },
      selection: options.select === false ? selection : options.view ? { ...selection, views: [image.id] } : { ...selection, hero: image.id } };
    return { draft: state.draft, image };
  });
  server.use(
    http.post('/api/cast/drafts', async ({ request }) => {
      if (state.draft.kind === 'extend') return HttpResponse.json(state, { status: 201 });
      const brief = await request.json() as CastDraft['brief'];
      state.draft = { ...state.draft, brief: { ...state.draft.brief, ...brief } };
      return HttpResponse.json(state, { status: 201 });
    }),
    http.get('/api/cast/drafts/:id', () => HttpResponse.json(state)),
    selectionRoute(state),
  );
  priceAt(() => state.draft.updatedAt);
  armBatches();
  return { send, state };
}

describe('Start from an image', () => {
  it('requires consent, gives guidance, and revokes a local preview on withdrawal before any writes', async () => {
    const seen = recordRequests();
    const { send } = studio();
    renderCreator('/cast/new');
    await focusedOnStep('describe');
    await userEvent.click(button(ownImage));
    expect(button('Choose an image')).toBeDisabled();
    expect(screen.getByLabelText('Image file')).toBeDisabled();
    expect(screen.getByText('Works best as a hero image')).toBeInTheDocument();
    expect(screen.getByText(/can.t check the face itself/i)).toBeInTheDocument();
    expect(screen.getByText(/PNG, JPEG or WebP/i)).toHaveTextContent(/512 px/);
    await userEvent.click(consent());
    expect(button('Choose an image')).toBeEnabled();
    pick(file());
    await screen.findByRole('button', { name: asLook });
    expect(button('Match my image')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByLabelText(/anything your image doesn't show/i)).toBeInTheDocument();
    expect(screen.getByRole('img', { name: /preview/i })).toHaveAttribute('src', 'blob:chosen');
    await userEvent.click(consent());
    expect(screen.queryByRole('button', { name: asLook })).not.toBeInTheDocument();
    expect(revoke).toHaveBeenCalledWith('blob:chosen');
    expect(send).not.toHaveBeenCalled();
    expect(changesIn(seen)).toEqual([]);
  });

  it('blocks short images, invalid signatures, HEIC, oversize inputs and unreadable images in the browser', async () => {
    const { send } = studio();
    renderCreator('/cast/new');
    await focusedOnStep('describe');
    await userEvent.click(button(ownImage));
    await userEvent.click(consent());
    decode.mockResolvedValueOnce(bitmap(400, 1024));
    pick(file());
    expect(await screen.findByText(/400×1024/)).toHaveTextContent(/at least 512 px/i);
    for (const image of [file('image/heic'), file('image/png', [0, 1, 2]), file('image/jpeg')]) {
      pick(image);
      await screen.findByText(/file type isn't supported/i);
      expect(screen.queryByRole('button', { name: asLook })).not.toBeInTheDocument();
    }
    const huge = file();
    Object.defineProperty(huge, 'size', { value: 20 * 1024 * 1024 + 1 });
    pick(huge);
    await screen.findByText(/over 20 MB/i);
    expect(decode).toHaveBeenCalledTimes(1);
    decode.mockRejectedValueOnce(new Error('bad data'));
    pick(file());
    await screen.findByText(/couldn.t read this image/i);
    expect(send).not.toHaveBeenCalled();
  });

  it('rejects a mismatched extension before it can create a draft', async () => {
    const seen = recordRequests();
    studio();
    renderCreator('/cast/new');
    await userEvent.click(button(ownImage));
    await userEvent.click(consent());
    pick(new File([file()], 'not-a-photo.jpeg', { type: 'image/png' }));
    await screen.findByText(/file type isn't supported/i);
    expect(decode).not.toHaveBeenCalled();
    expect(changesIn(seen)).toEqual([]);
  });

  it('checks transparency across the full bitmap, including an isolated pixel in the second tile', async () => {
    studio();
    decode.mockResolvedValueOnce(bitmap(1800, 1024));
    const pixels = vi.fn().mockReturnValueOnce({ data: new Uint8ClampedArray([0, 0, 0, 255]) })
      .mockReturnValue({ data: new Uint8ClampedArray([0, 0, 0, 250]) });
    vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValue({
      drawImage: vi.fn(), getImageData: pixels,
    } as unknown as CanvasRenderingContext2D);
    renderCreator('/cast/new');
    await preview();
    expect(screen.getByText(/filled with grey/i)).toBeInTheDocument();
    expect(pixels).toHaveBeenCalledTimes(2);
  });

  it('does not create a preview or leak a blob URL after the person withdraws consent while decoding', async () => {
    const decoding = gate();
    const decoded = bitmap();
    decode.mockImplementationOnce(() => decoding.opened.then(() => decoded));
    studio();
    renderCreator('/cast/new');
    await userEvent.click(button(ownImage));
    await userEvent.click(consent());
    pick(file());
    await waitFor(() => expect(decode).toHaveBeenCalled());
    await userEvent.click(consent());
    await act(async () => decoding.open());
    expect(decoded.close).toHaveBeenCalled();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: asLook })).not.toBeInTheDocument();
  });

  it('previews the current upload style in both summaries and the stepper without changing the saved brief', async () => {
    const seen = recordRequests();
    studio();
    renderCreator('/cast/new');
    const summaries = (label: string) => {
      expect(screen.getByRole('navigation', { name: 'Character steps' })).toHaveTextContent(label);
      expect(screen.getByRole('complementary', { name: 'Character so far' })).toHaveTextContent(label);
      expect(screen.getByRole('group', { name: 'Character so far, in short' })).toHaveTextContent(label);
    };
    await preview();
    summaries('Match my image');
    await userEvent.click(screen.getByRole('radio', { name: /anime/i }));
    summaries('Anime');
    await userEvent.click(consent());
    summaries('3D animated');
    expect(changesIn(seen)).toEqual([]);
  });

  it('accepts the limits, warns of a soft cropped transparent image, and can change the style explicitly', async () => {
    decode.mockResolvedValueOnce(bitmap(512, 1024));
    vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValue({
      drawImage: vi.fn(), getImageData: () => ({ data: new Uint8ClampedArray([44, 44, 44, 0]) }),
    } as unknown as CanvasRenderingContext2D);
    const seen = recordRequests();
    const { send } = studio();
    renderCreator('/cast/new');
    const image = file('image/webp', [82, 73, 70, 70, 26, 0, 0, 0, 87, 69, 66, 80]);
    Object.defineProperty(image, 'size', { value: 20 * 1024 * 1024 });
    const use = await preview(image);
    expect(screen.getByText(/under 1024 px/i)).toBeInTheDocument();
    expect(screen.getByText(/cropped like the preview/i)).toBeInTheDocument();
    expect(screen.getByText(/filled with grey/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('radio', { name: /anime/i }));
    expect(button('Match my image')).toHaveAttribute('aria-pressed', 'false');
    await userEvent.click(use);
    await focusedOnStep('views');
    expect(requestsTo(seen, 'POST', '/api/cast/drafts')[0]?.json).toMatchObject({ kind: 'upload', style: 'anime' });
    expect(send).toHaveBeenCalledWith(D, image, expect.objectContaining({ consent: true }));
    expect(ordersIn(seen)).toEqual([]);
  });

  it('uses a local image with no text, no keys, and no paid requests, and retains the uploaded look across reload', async () => {
    noKeys();
    const seen = recordRequests();
    const { send } = studio();
    const first = renderCreator('/cast/new');
    await screen.findByRole('link', { name: 'Open Settings' });
    const image = file('image/jpeg', [255, 216, 255, 224]);
    const use = await preview(image);
    expect(screen.queryByRole('button', { name: clean })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^generate/i })).not.toBeInTheDocument();
    expect(send).not.toHaveBeenCalled();
    fireEvent.click(use);
    fireEvent.click(use);
    await arrivedAt(PATH);
    await focusedOnStep('views');
    expect(requestsTo(seen, 'POST', '/api/cast/drafts').map((r) => r.json)).toEqual([expect.objectContaining({ kind: 'upload', style: null, description: '' })]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(D, image, expect.objectContaining({ consent: true, expectUpdatedAt: CAST_AT }));
    expect(ordersIn(seen)).toEqual([]);
    first.unmount();
    renderCreator(PATH);
    await focusedOnStep('views');
    await userEvent.click(stepButton('Look'));
    await focusedOnStep('look');
    expect(screen.getByRole('radio', { name: /look 1, your image/i })).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryByRole('button', { name: clean })).not.toBeInTheDocument();
    expect(ordersIn(seen)).toEqual([]);
  });

  it('never restores an older preview over a newer choice', async () => {
    const slow = gate();
    decode.mockImplementationOnce(() => slow.opened.then(() => bitmap(400, 512)));
    const { send } = studio();
    renderCreator('/cast/new');
    await userEvent.click(button(ownImage));
    await userEvent.click(consent());
    pick(file());
    await waitFor(() => expect(decode).toHaveBeenCalledTimes(1));
    const next = file();
    pick(next);
    const use = await screen.findByRole('button', { name: asLook });
    await act(async () => slow.open());
    expect(screen.queryByText(/400×512/)).not.toBeInTheDocument();
    await userEvent.click(use);
    await focusedOnStep('views');
    expect(send.mock.calls[0]![1]).toBe(next);
  });

  it('retains a newer browser brief when local creation finishes', async () => {
    const { send } = studio();
    const slow = gate();
    const normal = send.getMockImplementation()!;
    send.mockImplementationOnce(async (...args) => { await slow.opened; return normal(...args); });
    renderCreator('/cast/new');
    fireEvent.change(screen.getByLabelText('Who are they?'), { target: { value: 'An inventor' } });
    await userEvent.click(await preview());
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(button(clean)).toBeDisabled();
    expect(button(clean).querySelector('.animate-spin')).toBeNull();
    const newer = JSON.stringify({ description: 'A gardener', style: 'anime' });
    localStorage.setItem('kva-cast-brief', newer);
    slow.open();
    await focusedOnStep('views');
    expect(localStorage.getItem('kva-cast-brief')).toBe(newer);
  });

  it('keeps the brief and sends no purchase when an upload loses its response', async () => {
    const seen = recordRequests();
    const { send } = studio();
    send.mockRejectedValueOnce(new Error('No upload response'));
    renderCreator('/cast/new');
    fireEvent.change(screen.getByLabelText('Who are they?'), { target: { value: 'A mechanic' } });
    await preview();
    await userEvent.click(await pricedButton(clean, '≈ $0.05'));
    await confirm('Continue');
    await screen.findByText(/No upload response/);
    expect(localStorage.getItem('kva-cast-brief')).toContain('A mechanic');
    expect(ordersIn(seen)).toEqual([]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('reuses the new draft after an unanswered upload that the server never received', async () => {
    const seen = recordRequests();
    const { send } = studio();
    send.mockRejectedValueOnce(new Error('Try another picture'));
    renderCreator('/cast/new');
    await userEvent.click(await preview());
    await arrivedAt(PATH);
    await focusedOnStep('describe');
    expect(screen.getByText(/Try another picture/)).toBeInTheDocument();
    await userEvent.click(consent());
    pick(file());
    await userEvent.click(await screen.findByRole('button', { name: asLook }));
    await focusedOnStep('views');
    expect(send).toHaveBeenCalledTimes(2);
    expect(requestsTo(seen, 'POST', '/api/cast/drafts')).toHaveLength(1);
    expect(ordersIn(seen)).toEqual([]);
  });

  it.each(['new', 'existing'])('opens the original without a second upload or paid request after a lost response on a %s draft', async (which) => {
    const seen = recordRequests();
    const { send } = studio(which === 'new' ? empty() : makeCastDraft());
    const normal = send.getMockImplementation()!;
    send.mockImplementationOnce(async (...args) => {
      await normal(...args);
      throw new Error('Network dropped');
    });
    localStorage.setItem(`kva-cast-step:${D}`, 'describe');
    renderCreator(which === 'new' ? '/cast/new' : PATH);
    await focusedOnStep('describe');
    await preview();
    await userEvent.click(await pricedButton(clean, '≈ $0.05'));
    await confirm('Continue');
    await focusedOnStep('look');
    expect(screen.getByText(/upload response.*no paid request/i)).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /your image/i })).toHaveAttribute('aria-checked', 'true');
    expect(send).toHaveBeenCalledTimes(1);
    expect(requestsTo(seen, 'POST', '/api/cast/drafts')).toHaveLength(which === 'new' ? 1 : 0);
    expect(ordersIn(seen)).toEqual([]);
  });

  it('a truncated upload receipt pointing to an older image cannot buy a clean front of it', async () => {
    const seen = recordRequests();
    const { send } = studio(makeCastDraft());
    const normal = send.getMockImplementation()!;
    send.mockImplementationOnce(async (...args) => {
      const saved = await normal(...args);
      return { ...saved, image: saved.draft.images[0]! };
    });
    localStorage.setItem(`kva-cast-step:${D}`, 'describe');
    renderCreator(PATH);
    await focusedOnStep('describe');
    await preview();
    await userEvent.click(await pricedButton(clean, '≈ $0.05'));
    await confirm('Continue');
    await focusedOnStep('look');
    expect(screen.getByText(/upload response.*no paid request/i)).toBeInTheDocument();
    expect(ordersIn(seen)).toEqual([]);
  });

  it('requires a new choice if a different look was selected in another tab before using this upload', async () => {
    const { send, state } = studio(makeCastDraft());
    localStorage.setItem(`kva-cast-step:${D}`, 'describe');
    const { client } = renderCreator(PATH);
    await focusedOnStep('describe');
    await preview();
    state.draft = { ...state.draft, updatedAt: AFTER, selection: { ...state.draft.selection, hero: 'i002' } };
    await act(async () => client.setQueryData(['cast-draft', D], { draft: state.draft }));
    await screen.findByText(/look changed.*choose.*again/i);
    expect(screen.queryByRole('button', { name: asLook })).not.toBeInTheDocument();
    expect(send).not.toHaveBeenCalled();
  });

  it('cannot take the person to the wrong look when a newer choice beats the response to the cache', async () => {
    const { send, state } = studio(makeCastDraft());
    const slow = gate();
    const normal = send.getMockImplementation()!;
    send.mockImplementationOnce(async (...args) => {
      const reply = await normal(...args);
      state.draft = { ...reply.draft, updatedAt: '2026-12-12T11:00:00.000Z', selection: { ...reply.draft.selection, hero: 'i001' } };
      await slow.opened;
      return reply;
    });
    localStorage.setItem(`kva-cast-step:${D}`, 'describe');
    const { client } = renderCreator(PATH);
    await focusedOnStep('describe');
    await userEvent.click(await preview());
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    await act(async () => client.setQueryData(['cast-draft', D], { draft: state.draft }));
    await act(async () => slow.open());
    await screen.findByText(/another tab chose a different look/i);
    expect(screen.getByRole('heading', { name: 'Describe them' })).toBeInTheDocument();
    expect(client.getQueryData(['cast-draft', D])).toEqual({ draft: state.draft });
  });

  it('uploads to an existing draft with its revision and selected style, without creating a second draft', async () => {
    const seen = recordRequests();
    const { send } = studio(makeCastDraft());
    localStorage.setItem(`kva-cast-step:${D}`, 'describe');
    renderCreator(PATH);
    await focusedOnStep('describe');
    await userEvent.click(await preview());
    await focusedOnStep('views');
    expect(send.mock.calls[0]![2]).toMatchObject({ consent: true, style: null, expectUpdatedAt: CAST_AT });
    expect(requestsTo(seen, 'POST', '/api/cast/drafts')).toEqual([]);
    expect(ordersIn(seen)).toEqual([]);
  });
});

describe('Requested edits of an upload', () => {
  it('uses the one-reference price in Options and for the confirmed first clean front', async () => {
    const seen = recordRequests();
    const model = 'nano-banana-3@fal';
    studio({ ...empty(), model });
    models({ ...CAST_IMAGE_MODELS, default: model });
    armBatches({ estimate: (_n, body) => HttpResponse.json(makeCastEstimate(body, { model, estUsd: 0.0512, perImage: [0.0512] })) });
    renderCreator('/cast/new');
    await preview();
    await userEvent.click(screen.getByRole('button', { name: 'Options' }));
    expect(screen.getByRole('radio', { name: /Nano Banana 3/i })).toHaveTextContent('≈ $0.051 square');
    const purchase = await pricedButton(clean, '≈ $0.05');
    expect(purchase.parentElement!.nextElementSibling).toHaveTextContent('1 image × ≈ $0.051');
    await userEvent.click(purchase);
    await confirm('Continue');
    await focusedOnStep('look');
    expect(ordersIn(seen).map(orderedBody)).toEqual([{ kind: 'edit', imageId: 'i001', preset: 'clean-front' }]);
  });

  it('a cancelled question stores nothing, Continue buys one clean front on the uploaded revision', async () => {
    const seen = recordRequests();
    const { send } = studio();
    renderCreator('/cast/new');
    await preview();
    const purchase = await pricedButton(clean, '≈ $0.05');
    expect(purchase.parentElement!.nextElementSibling).toHaveTextContent(/1 image × ≈ \$0\.053.*reference image/);
    await userEvent.click(purchase);
    await confirm('Cancel');
    expect(changesIn(seen)).toEqual([]);
    expect(send).not.toHaveBeenCalled();
    await userEvent.click(purchase);
    await confirm('Continue');
    await focusedOnStep('look');
    expect(send.mock.calls[0]![2]).toMatchObject({ consent: true, select: false });
    expect(ordersIn(seen).map(orderedBody)).toEqual([{ kind: 'edit', imageId: 'i001', preset: 'clean-front' }]);
    expect(ordersIn(seen)[0]!.json).toMatchObject({ expectUpdatedAt: AFTER });
    expect(quotesItself(ordersIn(seen)[0]!)).toBe(true);
    expect(requestsTo(seen, 'POST', '/api/cast/drafts')).toHaveLength(1);
  });

  it('a custom edit endpoint changing during the first-paid question invalidates the click even at the same rate', async () => {
    const model = 'custom@fal';
    const own = { provider: 'fal', family: 'gpt-image', t2i: 'studio/creator', edit: 'studio/edit' };
    const catalog = (edit: string): CastImageModelsResponse => ({
      ...CAST_IMAGE_MODELS, default: model,
      custom: { ...own, edit, ready: true, error: null, models: [{ id: model, provider: 'fal', providerLabel: 'fal.ai', available: true, prices: null }] },
    });
    const seen = recordRequests();
    const { send } = studio({ ...empty(), model, custom: own });
    models(catalog(own.edit));
    const { client } = renderCreator('/cast/new');
    await preview();
    const purchase = await pricedButton(clean, 'rate not on file');
    expect(purchase.parentElement!.nextElementSibling).toHaveTextContent('Custom model (studio/edit)');
    await userEvent.click(purchase);
    await screen.findByRole('dialog');
    models(catalog('studio/other'));
    await act(() => client.invalidateQueries({ queryKey: ['cast-image-models'] }));
    await confirm('Continue');
    expect(await screen.findByText(/nothing was bought/i)).toBeInTheDocument();
    expect(send).not.toHaveBeenCalled();
    expect(changesIn(seen)).toEqual([]);
    expect(localStorage.getItem('kva-paid-confirmed')).toBeNull();
  });

  it('does not buy after the existing draft revision moves during confirmation', async () => {
    const seen = recordRequests();
    const { send, state } = studio(makeCastDraft());
    localStorage.setItem(`kva-cast-step:${D}`, 'describe');
    const { client } = renderCreator(PATH);
    await focusedOnStep('describe');
    await preview();
    await userEvent.click(await pricedButton(clean, '≈ $0.05'));
    await screen.findByRole('dialog');
    state.draft = { ...state.draft, updatedAt: AFTER };
    await act(async () => client.setQueryData(['cast-draft', D], { draft: state.draft }));
    await confirm('Continue');
    expect(await screen.findByText(/nothing was bought/i)).toBeInTheDocument();
    expect(send).not.toHaveBeenCalled();
    expect(changesIn(seen)).toEqual([]);
  });

  it('on an existing draft, a clean front uses one upload and Retry keeps the first exact order', async () => {
    const seen = recordRequests();
    const { send } = studio(makeCastDraft());
    localStorage.setItem(`kva-cast-step:${D}`, 'describe');
    armBatches({ order: (n, body) => n === 1 ? refusal(502, 'gateway') : accepted(body) });
    renderCreator(PATH);
    await focusedOnStep('describe');
    await preview();
    await userEvent.click(await pricedButton(clean, '≈ $0.05'));
    await confirm('Continue');
    await focusedOnStep('look');
    const retry = await pricedButton(/^retry/i, '≈ $0.05');
    await userEvent.click(retry);
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(2));
    const [original, again] = ordersIn(seen);
    expect(original!.json).toMatchObject({ kind: 'edit', imageId: 'i003', preset: 'clean-front', expectUpdatedAt: AFTER });
    expect(again!.json).toEqual(original!.json);
    expect(requestsTo(seen, 'POST', '/api/cast/drafts')).toEqual([]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('a lost order and its Retry keep one uploaded original, token, revision, quote, and preset', async () => {
    const seen = recordRequests();
    const { send } = studio();
    armBatches({ order: (n, body) => n === 1 ? refusal(502, 'gateway') : accepted(body) });
    renderCreator('/cast/new');
    await preview();
    await userEvent.click(await pricedButton(clean, '≈ $0.05'));
    await confirm('Continue');
    await focusedOnStep('look');
    const retry = await screen.findByRole('button', { name: /^retry/i });
    await waitFor(() => expect(retry).toBeEnabled());
    await userEvent.click(retry);
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(2));
    const [original, again] = ordersIn(seen);
    expect(again!.json).toEqual(original!.json);
    expect((again!.json as CastOrderBody).clientToken).toBeTruthy();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([{ estUsd: 0.0805, perImage: [0.0805] }, { updatedAt: '2026-12-12T10:02:00.000Z' }])(
    'when the clean front quote changes before submission, the original is kept and nothing is bought (%j)', async (moved) => {
      const seen = recordRequests();
      studio();
      armBatches({ estimate: (n, body) => HttpResponse.json(makeCastEstimate(body, n === 1 ? moved : {})) });
      renderCreator('/cast/new');
      await preview();
      await userEvent.click(await pricedButton(clean, '≈ $0.05'));
      await confirm('Continue');
      await focusedOnStep('look');
      expect(await screen.findByText(/nothing was bought/i)).toBeInTheDocument();
      expect(ordersIn(seen)).toEqual([]);
      expect(screen.getByRole('radio', { name: /look 1, your image/i })).toBeEnabled();
    },
  );

  it('offers Restyle for a distinct target style, keeping the original selectable in history', async () => {
    const seen = recordRequests();
    const original = upload();
    const draft = makeCastDraft({
      kind: 'upload', images: [original, makeCastImage({ id: 'i002', parentId: 'i001', role: 'edit' })],
      brief: { name: 'Piper', description: 'Bookbinder', look: '', style: 'anime' },
      batches: [makeCastBatch({ kind: 'restyle', parentId: 'i001', imageIds: ['i002'] })],
    });
    studio(draft);
    localStorage.setItem(`kva-cast-step:${D}`, 'look');
    renderCreator(PATH);
    await focusedOnStep('look');
    await userEvent.click(screen.getByRole('radio', { name: /look 2/i }));
    expect(screen.queryByRole('button', { name: /restyle/i })).not.toBeInTheDocument();
    await userEvent.click(button(/earlier looks/i));
    await userEvent.click(screen.getByRole('radio', { name: /look 1, your image/i }));
    const picked = await pricedButton(/^restyle as anime/i, '≈ $0.05');
    expect(screen.queryByText(/batch 0/i)).not.toBeInTheDocument();
    expect(ordersIn(seen)).toEqual([]);
    await userEvent.click(picked);
    await confirm('Continue');
    await waitFor(() => expect(ordersIn(seen).map(orderedBody)).toEqual([{ kind: 'restyle', imageId: 'i001' }]));
    await userEvent.click(railButton(/^use this look/i));
    await focusedOnStep('views');
    expect(ordersIn(seen)).toHaveLength(1);
  });

  it('lets a selected look open the full-size viewer without billing or changing selection', async () => {
    const seen = recordRequests();
    studio(makeCastDraft());
    localStorage.setItem(`kva-cast-step:${D}`, 'look');
    renderCreator(PATH);
    await focusedOnStep('look');
    await userEvent.click(screen.getByRole('radio', { name: /look 1/i }));
    const larger = button(/view larger/i);
    await userEvent.click(larger);
    expect(screen.getByRole('dialog').querySelector('img')).toHaveAttribute('src', makeCastImage().url);
    await userEvent.keyboard('{ArrowRight}');
    expect(screen.getByRole('dialog').querySelector('img')).toHaveAttribute('src', makeCastImage({ id: 'i002' }).url);
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(larger).toHaveFocus());
    expect(screen.getByRole('radio', { name: /look 1/i })).toHaveAttribute('aria-checked', 'true');
    expect(changesIn(seen)).toEqual([]);
  });
});

describe('First image for a character with no references', () => {
  async function open(id: string) {
    const seen = recordRequests();
    localStorage.setItem('kva-paid-confirmed', '1');
    const target = { name: 'Bea', slug: 'bea', heroRef: null, existingRefs: [] };
    const draft = makeCastDraft({ id, kind: 'extend', target, images: [], batches: [], brief: { name: 'Bea', description: 'A baker', look: '', style: null } });
    const { state, send } = studio(draft);
    const { client } = renderCreator('/cast/bea/generate');
    await focusedOnStep('look');
    await preview();
    return { seen, send, state, client };
  }

  it('replaces the style and model controls while uploading, and restores them on Cancel', async () => {
    const { send, seen } = await open(D + '21');
    expect(screen.getAllByRole('radiogroup', { name: 'Art style' })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Options' })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: /^generate /i })).not.toBeInTheDocument();
    await userEvent.click(button('Cancel upload'));
    expect(button(ownImage)).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getAllByRole('radiogroup', { name: 'Art style' })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Options' })).toHaveLength(1);
    expect(send).not.toHaveBeenCalled();
    expect(ordersIn(seen)).toEqual([]);
  });

  it('retires the preview after a clean front and blocks a fast second click on the refreshed draft', async () => {
    const id = D + '22';
    const { seen, send, state, client } = await open(id);
    const first = await pricedButton(clean, '≈ $0.05');
    armBatches({ order: (_n, body) => {
      state.draft = { ...state.draft, updatedAt: '2026-12-12T10:02:00.000Z',
        batches: [makeCastBatch({ kind: 'edit', state: 'queued', parentId: 'i001', clientToken: body.clientToken, imageIds: ['i002'] })],
        images: [...state.draft.images, makeCastImage({ id: 'i002', role: 'edit', parentId: 'i001', status: 'pending' })] };
      return accepted(body);
    } });
    fireEvent.click(first);
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
    await waitFor(() => expect(client.getQueryData(['cast-draft', id])).toEqual({ draft: state.draft }));
    expect(isHeld(id)).toBe(true);
    fireEvent.click(first);
    expect(send).toHaveBeenCalledTimes(1);
    expect(ordersIn(seen)).toHaveLength(1);
    expect(screen.queryByRole('button', { name: asLook })).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: accept })).not.toBeInTheDocument();
    expect(button(ownImage)).toHaveAttribute('aria-expanded', 'false');
    expect(button(clean)).toBeDisabled();
    expect(revoke).toHaveBeenCalledWith('blob:chosen');
  });

  it('respects the paid hold before writing the file, even as another button completes', async () => {
    const id = D + '23';
    const { seen, send } = await open(id);
    const first = await pricedButton(clean, '≈ $0.05');
    act(() => {
      // The stale DOM button is clicked in the same turn that an earlier order settles.
      const release = holdOrders(id, Date.now());
      release!();
      fireEvent.click(first);
    });
    expect(send).not.toHaveBeenCalled();
    expect(ordersIn(seen)).toEqual([]);
    expect(first).toBeDisabled();
    expect(button(asLook)).toBeEnabled();
    await waitFor(() => expect(first).toBeEnabled());
  });

  it('holds every draft purchase while the upload is in flight and releases after a refusal', async () => {
    const id = D + '24';
    const { seen, send } = await open(id);
    const pending = gate();
    send.mockImplementationOnce(async () => { await pending.opened; throw new Error('File was refused'); });
    try {
      fireEvent.click(await pricedButton(clean, '≈ $0.05'));
      await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
      expect(isHeld(id)).toBe(true);
    } finally { await act(async () => pending.open()); }
    await screen.findByText(/File was refused/);
    await waitFor(() => expect(isHeld(id)).toBe(false));
    expect(ordersIn(seen)).toEqual([]);
  });

  it('shows a 502 on its clean-front button and retries the identical order without uploading again', async () => {
    const id = D + '25';
    const { seen, send, state } = await open(id);
    armBatches({ order: (n, body) => n === 1 ? refusal(502, 'gateway') : accepted(body) });
    await userEvent.click(await pricedButton(clean, '≈ $0.05'));
    const retry = await pricedButton(/^retry the change/i, '≈ $0.05');
    expect(screen.getByText(/No clear answer came back/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: asLook })).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: clean })).toHaveLength(1);
    expect(state.draft.kind).toBe('extend');
    await userEvent.click(retry);
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(2));
    const [original, repeated] = ordersIn(seen);
    expect(original!.json).toMatchObject({
      kind: 'edit', imageId: 'i001', preset: 'clean-front', expectUpdatedAt: AFTER,
      clientToken: expect.any(String), quote: expect.any(String),
    });
    expect(repeated!.json).toEqual(original!.json);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('a changed quote on the already-open Look step leaves a notice by the repriced clean-front button', async () => {
    const { seen, send } = await open(D + '26');
    armBatches({ estimate: (_n, body) => HttpResponse.json(makeCastEstimate(body,
      body.kind === 'edit' ? { estUsd: 0.0805, perImage: [0.0805] } : {})) });
    await userEvent.click(await pricedButton(clean, '≈ $0.05'));
    const moved = await screen.findByText(/price changed.*nothing was bought/i);
    const current = await pricedButton(clean, '≈ $0.08');
    expect(current.parentElement!.parentElement).toContainElement(moved);
    expect(screen.queryByRole('button', { name: asLook })).not.toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /your image/i })).toHaveAttribute('aria-checked', 'true');
    expect(send).toHaveBeenCalledTimes(1);
    expect(ordersIn(seen)).toEqual([]);
  });
});

describe('Per-view image', () => {
  it('does not apply a pending file to a changed view or hero', async () => {
    const draft = { ...empty(), images: [upload(), upload('i002')], selection: { hero: 'i001', views: [], descriptions: {} } };
    const { send, state } = studio(draft);
    const { client } = renderCreator(PATH);
    await focusedOnStep('views');
    await userEvent.click(button(/^profile view/i));
    await userEvent.click(button(ownImage));
    await userEvent.click(consent());
    pick(file());
    await screen.findByRole('button', { name: /use this image/i });
    state.draft = { ...state.draft, updatedAt: AFTER };
    await act(async () => client.setQueryData(['cast-draft', D], { draft: state.draft }));
    await screen.findByText(/draft changed.*check the view/i);
    expect(screen.queryByRole('button', { name: /use this image/i })).not.toBeInTheDocument();
    expect(send).not.toHaveBeenCalled();
  });

  it('refreshes once and surfaces the saved view when its response is lost', async () => {
    const seen = recordRequests();
    const draft = { ...empty(), images: [upload()], selection: { hero: 'i001', views: [], descriptions: {} } };
    const { send } = studio(draft);
    const normal = send.getMockImplementation()!;
    send.mockImplementationOnce(async (...args) => {
      await normal(...args);
      throw new Error('Network dropped');
    });
    renderCreator(PATH);
    await focusedOnStep('views');
    await userEvent.click(button(/^profile view/i));
    await userEvent.click(button(ownImage));
    await userEvent.click(consent());
    pick(file());
    await userEvent.click(await screen.findByRole('button', { name: /use this image/i }));
    await screen.findByText(/upload response.*check the new view/i);
    expect(button(/^profile view/i).querySelector('img')).toHaveAttribute('src', upload('i002').url);
    expect(screen.queryByRole('button', { name: /use this image/i })).not.toBeInTheDocument();
    expect(send).toHaveBeenCalledTimes(1);
    expect(ordersIn(seen)).toEqual([]);
  });

  it('requires separate consent and puts one image in its slot with the original hero and no generation', async () => {
    const seen = recordRequests();
    noKeys();
    const draft = { ...empty(), images: [upload()], selection: { hero: 'i001', views: [], descriptions: {} } };
    const { send } = studio(draft);
    localStorage.setItem(`kva-cast-step:${D}`, 'views');
    renderCreator(PATH);
    await focusedOnStep('views');
    await userEvent.click(button(/^profile view/i));
    await userEvent.click(button(ownImage));
    expect(button('Choose an image')).toBeDisabled();
    await userEvent.click(consent());
    const item = file();
    decode.mockResolvedValueOnce(bitmap(512, 1200));
    pick(item);
    const apply = await screen.findByRole('button', { name: /use this image/i });
    expect(screen.queryByText(/cropped like/i)).not.toBeInTheDocument();
    await userEvent.click(apply);
    await waitFor(() => expect(send).toHaveBeenCalledWith(D, item, {
      consent: true, expectUpdatedAt: CAST_AT, heroId: 'i001', expectImageId: null, view: { view: 'profile' },
    }));
    await waitFor(() => expect(button(/^profile view/i).querySelector('img')).toHaveAttribute('src', upload('i002').url));
    expect(ordersIn(seen)).toEqual([]);
  });
});

describe('An exhausted character session', () => {
  const nextId = '20261212-100001-0001';
  const noSpace = () => makeCastDraft({
    kind: 'extend', target: { name: 'Bea', slug: 'bea', existingRefs: [], heroRef: null, restartReason: 'full' },
    images: Array.from({ length: 64 }, (_, i) => makeCastImage({ id: 'i' + String(i + 1).padStart(3, '0'), status: 'failed' })),
    batches: [], selection: { hero: null, views: [], descriptions: {} },
  });
  it('explains the last place before a two-file upload and offers a fresh session', async () => {
    const old = noSpace();
    const draft = makeCastDraft({
      ...old, target: { ...old.target!, restartReason: 'one-left' }, images: old.images.slice(0, 63),
    });
    server.use(
      http.post('/api/cast/drafts', () => HttpResponse.json({ draft }, { status: 201 })),
      http.get('/api/cast/drafts/' + D, () => HttpResponse.json({ draft })),
    );
    renderCreator('/cast/bea/generate');
    await focusedOnStep('look');
    expect(screen.getByText(/one image left/i)).toHaveTextContent(/original.*prepared copy/i);
    expect(screen.getByRole('button', { name: 'Start a new session' })).toBeEnabled();
  });

  it('starts a separate session on one explicit click, preserving old pictures and the paid request count', async () => {
    const seen = recordRequests();
    const old = noSpace();
    const fresh = makeCastDraft({ ...old, id: nextId, target: { ...old.target!, restartReason: undefined }, images: [] });
    let calls = 0;
    const hold = gate();
    server.use(
      http.post('/api/cast/drafts', async () => {
        calls++;
        if (calls !== 1) await hold.opened;
        return HttpResponse.json({ draft: calls === 1 ? old : fresh }, { status: 201 });
      }),
      http.get('/api/cast/drafts/' + D, () => HttpResponse.json({ draft: old })),
      http.get('/api/cast/drafts/' + nextId, () => HttpResponse.json({ draft: fresh })),
    );
    armBatches();
    renderCreator('/cast/bea/generate');
    const restart = await screen.findByRole('button', { name: 'Start a new session' });
    expect(screen.getByText(/stay in Studio history/i)).toBeInTheDocument();
    expect(calls).toBe(1);
    try {
      fireEvent.click(restart);
      fireEvent.click(restart);
      await waitFor(() => expect(calls).toBe(2));
    } finally { hold.open(); }
    await focusedOnStep('look');
    expect(screen.queryByRole('button', { name: 'Start a new session' })).toBeNull();
    expect(requestsTo(seen, 'POST', '/api/cast/drafts').map((r) => r.json)).toEqual([
      { kind: 'extend', target: 'bea' },
      { kind: 'extend', target: 'bea', replace: D, expectUpdatedAt: old.updatedAt },
    ]);
    expect(ordersIn(seen)).toEqual([]);
  });
});
