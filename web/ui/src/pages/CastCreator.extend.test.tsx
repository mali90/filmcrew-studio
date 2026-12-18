// T3 is the same creator, on a server-owned session. The only paid calls here
// must be explicit orders. Appending references never replaces a profile.
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CastDraft, CastImage, CastViewId } from '../../../shared/api-types';
import { api } from '../api/client';
import { armBatches, changesIn, gate, orderedBody, ordersIn, priceAt, quotesItself, recordRequests, refusal, requestsTo, selectionRoute } from '../test/cast';
import { arrivedAt, cameBy, focusedOnStep, rail, railButton, renderCreator, steps } from '../test/creator';
import { CAST_DRAFT_ID as D, CAST_IMAGE_MODELS, makeCastBatch, makeCastDraft, makeCastImage } from '../test/fixtures';
import { http, HttpResponse, server } from '../test/msw';
import { installStorage, PAID_CONFIRMED } from '../test/storage';
import { buildSlots, openForBatch, placesLeft, setForLook } from '../lib/cast-slots';

const path = '/cast/bea/generate';
const draftPath = '/api/cast/drafts/' + D;
const base = '/api/cast/drafts';
const existing = (n: number, view: CastViewId | null = null): CastImage => makeCastImage({
  id: 'i00' + n, role: 'existing', view, batchId: null,
  provenance: { source: 'existing', origin: 'bea-0' + n + '.png', submits: 0 },
});
const extra = (id: string, view: CastViewId, parentId = 'i001') => makeCastImage({ id, view, parentId, role: 'view' });
const bound = (count = 2, more: Partial<CastDraft> = {}): CastDraft => {
  const images = Array.from({ length: count }, (_, k) => existing(k + 1, k === 0 ? 'front' : k === 1 ? 'profile' : null));
  return makeCastDraft({
    kind: 'extend', images, batches: [],
    target: { name: 'Bea', slug: 'bea', heroRef: count ? 'bea-01.png' : null, existingRefs: images.map((i) => i.provenance!.origin!), remembered: false },
    selection: { hero: count ? 'i001' : null, views: [], descriptions: {} },
    brief: { name: 'Bea', style: count ? null : '3d-animated', description: count ? '' : 'A night-shift baker.', look: '' },
    ...more,
  });
};
const withView = () => {
  const draft = bound();
  draft.images.push(extra('i003', 'full-body'));
  draft.selection.views.push('i003');
  return draft;
};
const slots = () => within(screen.getByRole('list', { name: 'Reference views' }));
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const setup = (draft = bound(), location = path) => {
  const seen = recordRequests();
  const held = { draft };
  server.use(
    http.post(base, () => HttpResponse.json(held, { status: 201 })),
    http.get(draftPath, () => HttpResponse.json(held)),
    http.patch(draftPath, async ({ request }) => {
      const value = await request.json() as { style?: string | null; brief?: Partial<CastDraft['brief']> };
      held.draft = { ...held.draft, updatedAt: new Date(Date.parse(held.draft.updatedAt) + 100).toISOString(),
        brief: { ...held.draft.brief, ...value.brief, ...('style' in value && { style: value.style }) } };
      return HttpResponse.json(held);
    }),
    selectionRoute(held),
    http.post(draftPath + '/commit', () => HttpResponse.json({ slug: 'bea', mode: 'append', profile: null, files: [] }, { status: 201 })),
  );
  armBatches();
  priceAt(() => held.draft.updatedAt);
  return { held, seen, ...renderCreator(location) };
};
let restore: () => void;
beforeEach(() => { restore = installStorage(PAID_CONFIRMED); });
afterEach(() => { cleanup(); restore(); });

describe('locked references', () => {
  it('an unresolved earlier view can free a place for a new suggestion but never for a removed retry', () => {
    const d = bound(5, { images: Array.from({ length: 5 }, (_, i) => existing(i + 1)) });
    d.batches.push(makeCastBatch({ kind: 'views', state: 'failed', imageIds: ['i006', 'i007'] }));
    d.images.push({ ...extra('i006', 'three-quarter'), status: 'abandoned', url: null });
    expect(openForBatch(buildSlots(d)).map((s) => s.view)).toEqual(['profile', 'full-body']);
    d.images.push({ ...extra('i007', 'full-body'), status: 'failed', url: null });
    expect(openForBatch(buildSlots(d, [{ view: 'full-body' }])).map((s) => s.view)).toEqual(['profile', 'full-body']);
    const released = buildSlots(d);
    expect(openForBatch(released).map((s) => s.view)).toEqual(['profile']);
    expect(released.find((s) => s.view === 'three-quarter')?.troubles[0]?.canCheck).toBe(true);
    expect(released.find((s) => s.view === 'full-body')?.troubles[0]?.state).toBe('failed');
  });

  it.each(['failed', 'not-sent', 'refused', 'abandoned'] as const)('a released %s Full body never crowds out either of the two original suggestions', (status) => {
    const d = bound(5, { images: Array.from({ length: 5 }, (_, i) => existing(i + 1)) });
    const bulk = (...views: CastViewId[]) => openForBatch(buildSlots(d, views.map((view) => ({ view })))).map((s) => s.view);
    expect(bulk()).toEqual(['three-quarter', 'profile']);
    expect(bulk('full-body')).toEqual(['three-quarter', 'full-body']);
    d.batches.push(makeCastBatch({ kind: 'views', state: status === 'not-sent' ? 'cancelled' : 'failed', imageIds: ['i006'] }));
    d.images.push({ ...extra('i006', 'full-body'), status, url: null });
    expect(bulk()).toEqual(['three-quarter', 'profile']);
    expect(bulk('profile')).toEqual(['three-quarter', 'profile']);
    expect(bulk('back')).toEqual(['three-quarter', 'back']);
    if (status !== 'not-sent') expect(buildSlots(d).find((s) => s.view === 'full-body')?.troubles).toHaveLength(1);
  });

  it('preserves reference order first, skips tagged views, offers only as many as fit', () => {
    for (const n of [1, 2, 5, 6, 7]) {
      const draft = bound(n);
      const all = buildSlots(draft);
      expect(placesLeft(draft)).toBe(7 - n);
      expect(all.filter((s) => s.locked).map((s) => s.chosen?.id)).toEqual(draft.images.map((i) => i.id));
      const wanted = n < 2 ? ['three-quarter', 'profile', 'full-body'] : ['three-quarter', 'full-body'];
      expect(openForBatch(all).map((s) => s.view)).toEqual(wanted.slice(0, 7 - n));
      expect(all.length).toBeLessThanOrEqual(7);
    }
  });
  it('accounts for pending images and a redraw, and keeps explicit extras ahead of suggestions', () => {
    const d = bound(6);
    expect(openForBatch(buildSlots(d, [{ view: 'back' }])).map((s) => s.view)).toEqual(['back']);
    d.images.push(extra('i007', 'full-body', 'i002'), extra('i008', 'three-quarter', 'i002'));
    expect(setForLook(d, 'i002')).toHaveLength(1);
    d.batches.push(makeCastBatch({ state: 'running', kind: 'views', imageIds: ['i009'] }));
    d.images.push({ ...extra('i009', 'back'), status: 'submitted', url: null });
    expect(placesLeft(d)).toBe(0);
    expect(openForBatch(buildSlots(d))).toHaveLength(0);
    expect(buildSlots(d).some((s) => s.view === 'back' && s.coming)).toBe(true);
    d.images.push(extra('i010', 'back'));
    d.selection.views.push('i010');
    expect(placesLeft(d)).toBe(0);
    expect(buildSlots(d).find((s) => s.view === 'back')?.extra).toBe(true);
  });
});

describe('Generate for an existing character', () => {
  it('explains that releasing a failed Profile after removing Back will keep Profile as a suggestion', async () => {
    const d = bound(5, { images: Array.from({ length: 5 }, (_, i) => existing(i + 1)) });
    d.batches.push(makeCastBatch({ kind: 'views', state: 'failed', imageIds: ['i006'] }));
    d.images.push({ ...extra('i006', 'profile'), status: 'failed', url: null });
    const key = 'kva-cast-slots:' + D;
    localStorage.setItem(key, JSON.stringify([{ view: 'back' }, { view: 'profile' }]));
    const { seen } = setup(d);
    await focusedOnStep('views');
    await userEvent.click(button('Back view, empty'));
    await userEvent.click(button('Remove from set'));
    await userEvent.click(button('Profile view, failed'));
    expect(screen.getByText('Three-quarter, Profile')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Remove from set' })).toBeNull();
    const release = button('Allow another view instead');
    expect(release).toHaveAccessibleDescription(/Profile stays in this order until you choose another view/i);
    await userEvent.click(release);
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([]);
    await userEvent.click(button('Add a view'));
    await userEvent.click(button('Full body'));
    expect(screen.getByText('Three-quarter, Full body')).toBeVisible();
    expect(ordersIn(seen)).toHaveLength(0);
  });

  it('names and sends only the two restored suggestions after a failed alternative is removed', async () => {
    const d = bound(5, { images: Array.from({ length: 5 }, (_, i) => existing(i + 1)) });
    const { seen, held, client } = setup(d);
    await focusedOnStep('views');
    await userEvent.click(button('Add a view'));
    await userEvent.click(button('Full body'));
    expect(slots().queryByRole('button', { name: /^Profile view/ })).toBeNull();
    const failed = { ...extra('i006', 'full-body'), status: 'failed' as const, url: null };
    held.draft = { ...d, images: [...d.images, failed],
      batches: [makeCastBatch({ kind: 'views', state: 'failed', imageIds: [failed.id] })] };
    act(() => { client.setQueryData(['cast-draft', D], { ...held }); });
    await userEvent.click(await screen.findByRole('button', { name: 'Full body view, failed' }));
    await userEvent.click(button('Remove from set'));
    expect(button('Profile view, empty')).toBeVisible();
    const bulk = within(screen.getByRole('group', { name: 'Drawing the views' }));
    expect(bulk.getByText('Views in this order')).toBeVisible();
    expect(bulk.getByText('Three-quarter, Profile')).toBeVisible();
    await waitFor(() => expect(button(/^Generate 2 views/)).toBeEnabled());
    await userEvent.click(button(/^Generate 2 views/));
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
    expect(orderedBody(ordersIn(seen)[0]!)).toEqual({
      kind: 'views', heroId: 'i001', views: [{ view: 'three-quarter' }, { view: 'profile' }],
    });
    expect(quotesItself(ordersIn(seen)[0]!)).toBe(true);
  });

  it.each(['failed', 'not-sent'] as const)('removing a %s alternative restores the suggestion and only Profile is ordered after switching', async (status) => {
    const key = 'kva-cast-slots:' + D;
    const d = bound(6, { images: Array.from({ length: 6 }, (_, i) => existing(i + 1)) });
    d.batches.push(makeCastBatch({ kind: 'views', state: status === 'failed' ? 'failed' : 'cancelled', imageIds: ['i007'] }));
    d.images.push({ ...extra('i007', 'full-body'), status, url: null, error: { kind: 'validation', message: 'Bad size' } });
    localStorage.setItem(key, JSON.stringify([{ view: 'full-body' }]));
    const { seen, unmount } = setup(d);
    await focusedOnStep('views');
    await userEvent.click(button(/^Full body view/));
    await userEvent.click(button('Remove from set'));
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([]);
    expect(openForBatch(buildSlots(d)).map((s) => s.view)).toEqual(['three-quarter']);
    expect(button('Three-quarter view, empty')).toBeVisible();
    if (status === 'failed') expect(screen.getByText(/Bad size/)).toBeVisible();
    await userEvent.click(button('Add a view'));
    await userEvent.click(button('Profile'));
    expect(button('Profile view, empty')).toHaveFocus();
    expect(button('Full')).toBeDisabled();
    expect(ordersIn(seen)).toHaveLength(0);
    unmount();
    renderCreator(path);
    await focusedOnStep('views');
    if (status === 'failed') expect(screen.getByText(/Bad size/)).toBeVisible();
    await waitFor(() => expect(button(/^Generate 1 view/)).toBeEnabled());
    await userEvent.click(button(/^Generate 1 view/));
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
    expect(orderedBody(ordersIn(seen)[0]!)).toEqual({ kind: 'views', heroId: 'i001', views: [{ view: 'profile' }] });
    expect(quotesItself(ordersIn(seen)[0]!)).toBe(true);
  });

  it('a failed original suggestion remains individually retryable without blocking a different single-slot order', async () => {
    const d = bound(6, { images: Array.from({ length: 6 }, (_, i) => existing(i + 1)) });
    d.batches.push(makeCastBatch({ kind: 'views', state: 'failed', imageIds: ['i007'] }));
    d.images.push({ ...extra('i007', 'three-quarter'), status: 'failed', url: null });
    const { seen } = setup(d);
    await focusedOnStep('views');
    await userEvent.click(button('Add a view'));
    await userEvent.click(button('Profile'));
    expect(button('Three-quarter view, failed')).toBeVisible();
    await waitFor(() => expect(button(/^Generate 1 view/)).toBeEnabled());
    await userEvent.click(button('Three-quarter view, failed'));
    await waitFor(() => expect(button(/^Redraw/)).toBeEnabled());
    await userEvent.click(button(/^Generate 1 view/));
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
    expect(orderedBody(ordersIn(seen)[0]!)).toEqual({ kind: 'views', heroId: 'i001', views: [{ view: 'profile' }] });
  });

  it('a removed alternative with a take from a different look stays available for free without taking over the batch', async () => {
    const d = bound(6);
    d.images.push(extra('i007', 'full-body', 'i002'));
    const key = 'kva-cast-slots:' + D;
    localStorage.setItem(key, JSON.stringify([{ view: 'full-body' }]));
    const { seen } = setup(d);
    await focusedOnStep('views');
    localStorage.setItem(key, '[]');
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key, newValue: '[]' })); });
    await userEvent.click(button(/^Full body view, empty, 1 take kept/));
    expect(button('Put it in the set')).toBeEnabled();
    await waitFor(() => expect(button(/^Generate 1 view/)).toBeEnabled());
    await userEvent.click(button(/^Generate 1 view/));
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
    expect(orderedBody(ordersIn(seen)[0]!)).toEqual({ kind: 'views', heroId: 'i001', views: [{ view: 'three-quarter' }] });
  });

  it('replaces the last suggestion with a missing Profile, keeps it after reload and orders just that view', async () => {
    const { seen, unmount } = setup(bound(6, { images: Array.from({ length: 6 }, (_, i) => existing(i + 1)) }));
    await focusedOnStep('views');
    expect(button('Three-quarter view, empty')).toBeVisible();
    await userEvent.click(button('Add a view'));
    expect(button('Full body')).toBeVisible();
    expect(slots().queryByRole('button', { name: 'Three-quarter' })).toBeNull();
    await userEvent.click(button('Profile'));
    expect(button('Profile view, empty')).toHaveFocus();
    expect(slots().queryByRole('button', { name: /^Three-quarter view/ })).toBeNull();
    expect(button('Full')).toBeDisabled();
    expect(ordersIn(seen)).toHaveLength(0);
    unmount();
    renderCreator(path);
    await focusedOnStep('views');
    expect(button('Profile view, empty')).toBeVisible();
    await waitFor(() => expect(button(/^Generate 1 view/)).toBeEnabled());
    await userEvent.click(button(/^Generate 1 view/));
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
    expect(orderedBody(ordersIn(seen)[0]!)).toEqual({ kind: 'views', heroId: 'i001', views: [{ view: 'profile' }] });
    expect(quotesItself(ordersIn(seen)[0]!)).toBe(true);
  });

  it('restores the requested Full body from storage and goes back to the suggestion on removal', async () => {
    const key = 'kva-cast-slots:' + D;
    localStorage.setItem(key, JSON.stringify([{ view: 'full-body' }]));
    const { seen } = setup(bound(6));
    await focusedOnStep('views');
    await userEvent.click(button('Full body view, empty'));
    await userEvent.click(button('Remove from set'));
    expect(button('Three-quarter view, empty')).toBeVisible();
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([]);
    await userEvent.click(button('Add a view'));
    expect(slots().queryByRole('button', { name: 'Profile' }), 'already tagged on a locked reference').toBeNull();
    expect(button('Full body')).toBeVisible();
    expect(changesIn(seen).map((r) => r.json)).toEqual([{ kind: 'extend', target: 'bea' }]);
  });

  it('keeps Check again for an abandoned alternative without blocking the last available place', async () => {
    const d = bound(6, { images: Array.from({ length: 6 }, (_, i) => existing(i + 1)) });
    d.batches.push(makeCastBatch({ kind: 'views', state: 'failed', imageIds: ['i007'] }));
    d.images.push({ ...extra('i007', 'profile'), status: 'abandoned', url: null });
    localStorage.setItem('kva-cast-slots:' + D, JSON.stringify([{ view: 'profile' }]));
    const { seen } = setup(d);
    await focusedOnStep('views');
    expect(button('Check again')).toBeEnabled();
    await userEvent.click(button('Add a view'));
    await userEvent.click(button('Full body'));
    expect(button('Check again')).toBeEnabled();
    expect(button('Full body view, empty')).toBeVisible();
    expect(slots().queryByRole('button', { name: /^Three-quarter view/ })).toBeNull();
    await waitFor(() => expect(button(/^Generate 1 view/)).toBeEnabled());
    expect(ordersIn(seen)).toHaveLength(0);
  });

  it('allows a free Full body upload in the last place without changing the selected take or ordering', async () => {
    const draft = bound(5);
    draft.images.push(extra('i006', 'back'));
    draft.selection.views.push('i006');
    server.use(http.get('/api/cast/image-models', () => HttpResponse.json({
      ...CAST_IMAGE_MODELS, keys: { fal: false, segmind: false }, models: CAST_IMAGE_MODELS.models.map((m) => ({ ...m, available: false })),
    })));
    const { seen, held } = setup(draft);
    await focusedOnStep('views');
    await userEvent.click(button('Add a view'));
    await userEvent.click(button('Full body'));
    await userEvent.click(button('Full body view, empty'));
    await userEvent.click(button('Use my own image'));
    await userEvent.click(screen.getByRole('checkbox', { name: /I made this image/ }));
    const item = new File([Uint8Array.of(255, 216, 255, 224)], 'body.jpeg', { type: 'image/jpeg' });
    const image = { ...extra('i007', 'full-body'), batchId: null, provenance: { source: 'upload' as const } };
    const send = vi.spyOn(api, 'uploadCastImage').mockImplementation(async () => {
      held.draft = { ...draft, updatedAt: new Date(Date.parse(draft.updatedAt) + 100).toISOString(),
        images: [...draft.images, image], selection: { ...draft.selection, views: ['i007', 'i006'] } };
      return { ...held, image };
    });
    vi.stubGlobal('createImageBitmap', async () => ({ width: 1024, height: 1536, close: vi.fn() }));
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL() { return 'blob:body'; }
      static revokeObjectURL() {}
    });
    try {
      fireEvent.change(screen.getByLabelText('Image file'), { target: { files: [item] } });
      await userEvent.click(await screen.findByRole('button', { name: 'Use this image' }));
      await waitFor(() => expect(send).toHaveBeenCalledWith(D, item, {
        consent: true, expectUpdatedAt: draft.updatedAt, heroId: 'i001', expectImageId: null, view: { view: 'full-body' },
      }));
      expect(await screen.findByRole('button', { name: /^Full body view, done/ })).toBeVisible();
      expect(button(/^Back view, done/)).toBeVisible();
      expect(button('Full')).toBeDisabled();
      expect(send).toHaveBeenCalledTimes(1);
      expect(ordersIn(seen)).toHaveLength(0);
    } finally {
      send.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('keeps another tab’s requested default without adding it to this purchase or crowding out queued work', async () => {
    const d = bound(5, { images: Array.from({ length: 5 }, (_, i) => existing(i + 1)) });
    d.batches.push(makeCastBatch({ state: 'queued', kind: 'views', imageIds: ['i006'] }));
    d.images.push({ ...extra('i006', 'back'), status: 'pending', url: null });
    const { seen } = setup(d);
    await focusedOnStep('views');
    const key = 'kva-cast-slots:' + D;
    const newValue = JSON.stringify([{ view: 'profile' }]);
    localStorage.setItem(key, newValue);
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key, newValue })); });
    await userEvent.click(button('Add a view'));
    await userEvent.click(button('Full body'));
    expect(button(/^Back view, queued/)).toBeVisible();
    expect(button('Full')).toBeDisabled();
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([{ view: 'profile' }, { view: 'full-body' }]);
    await waitFor(() => expect(button(/^Generate 1 view/)).toBeEnabled());
    await userEvent.click(button(/^Generate 1 view/));
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
    expect(orderedBody(ordersIn(seen)[0]!)).toEqual({ kind: 'views', heroId: 'i001', views: [{ view: 'full-body' }] });
  });

  it('redirects a bound draft, shows locked references ahead of suggestions, and does not create general work', async () => {
    const { seen } = setup(bound(), '/cast/drafts/' + D);
    await arrivedAt(path);
    await focusedOnStep('views');
    expect(cameBy()).toBe('REPLACE');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('More views of Bea');
    expect(screen.queryByRole('navigation', { name: 'Character steps' })).not.toBeInTheDocument();
    expect(screen.queryByText('Discard draft')).not.toBeInTheDocument();
    expect(screen.getByRole('radiogroup', { name: 'Drawn from' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'bea-01' })).toHaveAttribute('aria-checked', 'true');
    expect(button('Match my image')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getAllByRole('radio')).toHaveLength(10);
    expect(slots().getAllByRole('button').slice(0, 2).map((b) => b.getAttribute('aria-label'))).toEqual([
      expect.stringMatching(/On Bea · bea-01/), expect.stringMatching(/On Bea · bea-02/),
    ]);
    expect(slots().queryByRole('button', { name: /^Profile view/ })).toBeNull();
    expect(rail().textContent).not.toContain('Look 0');
    expect(railButton(/^Add 0 views to Bea/)).toBeDisabled();
    expect(localStorage.getItem('kva-cast-last-draft')).toBeNull();
    expect(changesIn(seen).map((r) => r.json)).toEqual([{ kind: 'extend', target: 'bea' }]);
  });
  it('selects the second drawing source, saves the style and quotes just the two missing views before one explicit order', async () => {
    const { seen } = setup();
    await focusedOnStep('views');
    await userEvent.click(screen.getByRole('radio', { name: 'bea-02' }));
    await screen.findByText(/bea-01 stays the face Kling sends/i);
    await userEvent.click(screen.getByRole('radio', { name: 'Anime' }));
    await waitFor(() => expect(requestsTo(seen, 'PATCH', draftPath)).toHaveLength(1));
    expect(requestsTo(seen, 'PATCH', draftPath)[0]!.json).toEqual({ style: 'anime', expect: { style: null } });
    expect(requestsTo(seen, 'PUT', draftPath + '/selection')[0]!.json).toMatchObject({ hero: 'i002', expect: { hero: 'i001' } });
    expect(ordersIn(seen)).toHaveLength(0);
    await waitFor(() => expect(button(/^Generate 2 views/)).toBeEnabled());
    await userEvent.click(button(/^Generate 2 views/));
    await waitFor(() => expect(ordersIn(seen)).toHaveLength(1));
    const order = ordersIn(seen)[0]!;
    expect(orderedBody(order)).toEqual({ kind: 'views', heroId: 'i002', views: [{ view: 'three-quarter' }, { view: 'full-body' }] });
    expect(quotesItself(order)).toBe(true);
    expect(seen.filter((r) => r.path.endsWith('/profile'))).toHaveLength(0);
  });
  it('shows a remembered style compactly, skips paid controls with no keys, offers the viewer and a free append', async () => {
    const d = withView();
    d.brief.style = 'anime';
    d.target!.remembered = true;
    server.use(http.get('/api/cast/image-models', () => HttpResponse.json({
      ...CAST_IMAGE_MODELS, keys: { fal: false, segmind: false }, models: CAST_IMAGE_MODELS.models.map((m) => ({ ...m, available: false })),
    })));
    const { seen } = setup(d);
    await focusedOnStep('views');
    await screen.findByRole('link', { name: 'Open Settings' });
    expect(screen.queryByRole('radiogroup', { name: 'Art style' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Generate/ })).toBeNull();
    await userEvent.click(button(/Change style/));
    expect(screen.getByRole('radio', { name: 'Anime' })).toHaveAttribute('aria-checked', 'true');
    const original = slots().getByRole('button', { name: /On Bea · bea-01/ });
    await userEvent.click(original);
    const viewer = await screen.findByRole('dialog');
    expect(within(viewer).getByRole('img')).toHaveAttribute('src', d.images[0]!.url);
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(original).toHaveFocus());
    await userEvent.click(slots().getByRole('button', { name: /^Full body view/ }));
    expect(button('Use my own image')).toBeEnabled();
    expect(screen.queryByRole('button', { name: /^Redraw/ })).toBeNull();
    fireEvent.click(railButton(/^Add 1 view to Bea/));
    await arrivedAt('/cast/bea');
    expect(changesIn(seen).map((r) => r.json)).toEqual([
      { kind: 'extend', target: 'bea' }, { expect: { name: 'Bea', style: 'anime', hero: 'i001', views: ['i003'], descriptions: {}, profile: null } },
    ]);
    expect(seen.filter((r) => r.path.endsWith('/profile'))).toHaveLength(0);
  });
  it('with no references asks for a look first, edits the profile excerpt on the draft only, and adds the first look as the face', async () => {
    const draft = bound(0);
    draft.images = [makeCastImage()];
    draft.batches = [makeCastBatch({ imageIds: ['i001'] })];
    const { seen } = setup(draft);
    await focusedOnStep('look');
    expect(within(steps()).getAllByRole('button')).toHaveLength(2);
    const field = screen.getByLabelText('Who are they?');
    expect(field).toHaveValue('A night-shift baker.');
    fireEvent.change(field, { target: { value: 'A baker with a red apron.' } });
    await userEvent.click(screen.getByRole('radio', { name: /Look 1/ }));
    await userEvent.click(railButton(/^Use this look/));
    await focusedOnStep('views');
    await waitFor(() => expect(railButton(/^Add 1 view to Bea/)).toBeEnabled());
    await userEvent.click(railButton(/^Add 1 view to Bea/));
    await arrivedAt('/cast/bea');
    expect(ordersIn(seen)).toHaveLength(0);
    expect(seen.some((r) => r.path.includes('/profiles/') || r.path.endsWith('/profile'))).toBe(false);
    expect(requestsTo(seen, 'POST', draftPath + '/commit')[0]!.json).toMatchObject({ expect: { profile: null, hero: 'i001' } });
  });
  it('an empty character still starts at Look, including after a stale saved step', async () => {
    localStorage.setItem('kva-cast-step:' + D, 'save');
    const { seen } = setup(bound(0));
    await focusedOnStep('look');
    expect(within(steps()).getAllByRole('button')).toHaveLength(2);
    expect(screen.getByLabelText('Who are they?')).toHaveValue('A night-shift baker.');
    expect(button(/Use my own image/i)).toBeEnabled();
    expect(ordersIn(seen)).toEqual([]);
  });
  it('does not overwrite simultaneous work or automatically retry a stale append', async () => {
    const d = withView();
    const { seen } = setup(d);
    const pause = gate();
    server.use(http.post(draftPath + '/commit', async () => {
      await pause.opened;
      return refusal(409, 'The drawing source changed');
    }));
    await focusedOnStep('views');
    const add = railButton(/^Add 1 view to Bea/);
    fireEvent.click(add);
    fireEvent.click(add);
    await waitFor(() => expect(requestsTo(seen, 'POST', draftPath + '/commit')).toHaveLength(1));
    act(() => pause.open());
    expect(await screen.findByRole('alert')).toHaveTextContent(/drawing source changed/i);
    expect(requestsTo(seen, 'POST', draftPath + '/commit')).toHaveLength(1);
    expect(seen.filter((r) => r.path.endsWith('/profile'))).toHaveLength(0);
    expect(ordersIn(seen)).toHaveLength(0);
  });
  it('a lost append response re-reads the same draft, returns to the character and does not append twice', async () => {
    const { held, seen } = setup(withView());
    server.use(http.post(draftPath + '/commit', () => {
      held.draft = { ...held.draft, status: 'committed', commit: { slug: 'bea', mode: 'append' } };
      return HttpResponse.error();
    }));
    await focusedOnStep('views');
    await userEvent.click(railButton(/^Add 1 view to Bea/));
    await arrivedAt('/cast/bea');
    expect(requestsTo(seen, 'POST', draftPath + '/commit')).toHaveLength(1);
    expect(ordersIn(seen)).toHaveLength(0);
  });
});

it('returning to an open character keeps any unanswered paid order and local extra slot', async () => {
  const key = 'kva-cast-unanswered:' + D;
  const pending = JSON.stringify({ 'unresolved-token': 'b'.repeat(64) });
  const slotsKey = 'kva-cast-slots:' + D;
  const added = JSON.stringify([{ view: 'back' }]);
  localStorage.setItem(key, pending);
  localStorage.setItem(slotsKey, added);
  localStorage.setItem('kva-cast-last-draft', '20261212-110000-abcd');
  setup();
  await focusedOnStep('views');
  expect(localStorage.getItem(key)).toBe(pending);
  expect(localStorage.getItem(slotsKey)).toBe(added);
  expect(localStorage.getItem('kva-cast-last-draft')).toBe('20261212-110000-abcd');
  expect(slots().getByRole('button', { name: /^Back view/ })).toBeVisible();
});

it('shows the new default when a remembered model was removed, without ordering', async () => {
  const d = bound();
  d.target!.unavailableModel = 'custom@fal';
  const { seen } = setup(d);
  await focusedOnStep('views');
  const warning = await screen.findByText(/custom@fal is no longer available/i);
  expect(warning).toHaveTextContent(d.model);
  expect(ordersIn(seen)).toHaveLength(0);
});

it('keeps rapid keyboard moves between drawing sources in order and blocks payment until the last save', async () => {
  const { held, seen } = setup(bound(3));
  const pause = gate();
  server.use(http.put(draftPath + '/selection', async ({ request }) => {
    const body = await request.json() as { hero: string; expect: { hero: string } };
    if (body.hero === 'i002') await pause.opened;
    if (held.draft.selection.hero !== body.expect.hero) return refusal(409, 'selection moved');
    held.draft = { ...held.draft, selection: { ...held.draft.selection, hero: body.hero } };
    return HttpResponse.json(held);
  }));
  await focusedOnStep('views');
  const source = (n: number) => screen.getByRole('radio', { name: 'bea-0' + n });
  const buy = () => button(/^Generate 2 views/);
  await waitFor(() => expect(buy()).toBeEnabled());
  source(1).focus();
  try {
    await userEvent.keyboard('{ArrowRight}{ArrowRight}');
    expect(source(3)).toHaveFocus();
    expect(buy()).toBeDisabled();
  } finally { act(() => pause.open()); }
  await waitFor(() => expect(source(3)).toHaveAttribute('aria-checked', 'true'));
  expect(source(3)).toHaveFocus();
  expect(requestsTo(seen, 'PUT', draftPath + '/selection').map((x) => x.json)).toMatchObject([
    { hero: 'i002', expect: { hero: 'i001' } },
    { hero: 'i003', expect: { hero: 'i002' } },
  ]);
  expect(ordersIn(seen)).toHaveLength(0);
});
