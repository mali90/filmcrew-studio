// The typed client for the cast-draft routes (web/server/routes/cast-drafts.js), judged by what
// actually leaves the browser: method, path, query, body and content-type, captured at msw.
//
// SPEC (A3-1): one method per route —
//   GET image-models · GET drafts[?status=] · POST drafts · GET/PATCH drafts/:id · DELETE drafts/:id?images=n
//   POST …/estimate · POST …/batches (quote + clientToken) · POST …/batches/:bid/cancel and …/retrieve
//   PUT …/selection · GET/POST/PUT …/profile · POST …/commit {expect} · POST …/discard
//   · the body-less routes (cancel, retrieve, discard) send NO body and NO content-type: the server
//     refuses anything else there (noBody)
//   · selection and the profile edit are PUTs, not POSTs
//   · a 200 {duplicate:true} answer to an order is a result, not an error
//   · a refusal keeps the server's words (ApiClientError: status, message, hint)
import { describe, expect, it, vi } from 'vitest';
import type { CastBatchBody, CastCommitExpect } from '../../../shared/api-types';
import { http, HttpResponse, server } from '../test/msw';
import { CAST_AT, CAST_DRAFT_ID, castQuote, makeCastBatch, makeCastDraft, makeCastImage, makeCastProfile } from '../test/fixtures';
import { api, ApiClientError, type HistoryConfirmation } from './client';

type Seen = { method: string; path: string; search: string; contentType: string | null; body: string };

function capture(answer: unknown = {}, status = 200): Seen[] {
  const seen: Seen[] = [];
  server.use(http.all('/api/cast/*', async ({ request }) => {
    const url = new URL(request.url);
    seen.push({
      method: request.method, path: url.pathname, search: url.search,
      contentType: request.headers.get('content-type'), body: await request.text(),
    });
    return HttpResponse.json(answer as Record<string, unknown>, { status });
  }));
  return seen;
}

const D = CAST_DRAFT_ID;
const LOOKS: CastBatchBody = { kind: 'looks', count: 4 };
const EXPECT: CastCommitExpect = { name: 'Bea', style: 'anime', hero: 'i002', views: ['i005', 'i006', 'i007'], descriptions: { i002: 'front' }, profile: 'e'.repeat(64) };

const CASES: { name: string; call: () => Promise<unknown>; want: { method: string; path: string; search?: string; body?: unknown } }[] = [
  { name: 'castImageModels', call: () => api.castImageModels(), want: { method: 'GET', path: '/api/cast/image-models' } },
  { name: 'castDrafts', call: () => api.castDrafts(), want: { method: 'GET', path: '/api/cast/drafts' } },
  { name: 'castDrafts(open)', call: () => api.castDrafts('open'), want: { method: 'GET', path: '/api/cast/drafts', search: '?status=open' } },
  {
    name: 'createCastDraft',
    call: () => api.createCastDraft({ name: 'Bea', description: 'A baker', look: '', style: '3d-animated', model: 'gpt-image-2.6-sunburst@fal' }),
    want: { method: 'POST', path: '/api/cast/drafts', body: { name: 'Bea', description: 'A baker', look: '', style: '3d-animated', model: 'gpt-image-2.6-sunburst@fal' } },
  },
  { name: 'castDraft', call: () => api.castDraft(D), want: { method: 'GET', path: `/api/cast/drafts/${D}` } },
  {
    name: 'patchCastDraft',
    call: () => api.patchCastDraft(D, { brief: { description: 'A night baker' }, style: 'anime' }),
    want: { method: 'PATCH', path: `/api/cast/drafts/${D}`, body: { brief: { description: 'A night baker' }, style: 'anime' } },
  },
  { name: 'deleteCastDraft', call: () => api.deleteCastDraft(D, 11, 9, CAST_AT), want: { method: 'DELETE', path: `/api/cast/drafts/${D}`, search: `?images=11&done=9&updatedAt=${encodeURIComponent(CAST_AT)}` } },
  { name: 'estimateCastBatch', call: () => api.estimateCastBatch(D, LOOKS), want: { method: 'POST', path: `/api/cast/drafts/${D}/estimate`, body: LOOKS } },
  {
    name: 'orderCastBatch',
    call: () => api.orderCastBatch(D, { ...LOOKS, quote: castQuote(D, LOOKS), clientToken: 'tok-12345678' }),
    want: { method: 'POST', path: `/api/cast/drafts/${D}/batches`, body: { ...LOOKS, quote: castQuote(D, LOOKS), clientToken: 'tok-12345678' } },
  },
  { name: 'cancelCastBatch', call: () => api.cancelCastBatch(D, 'b002'), want: { method: 'POST', path: `/api/cast/drafts/${D}/batches/b002/cancel` } },
  { name: 'retrieveCastBatch', call: () => api.retrieveCastBatch(D, 'b002'), want: { method: 'POST', path: `/api/cast/drafts/${D}/batches/b002/retrieve` } },
  {
    name: 'setCastSelection',
    call: () => api.setCastSelection(D, { hero: 'i002', views: ['i005'] }),
    want: { method: 'PUT', path: `/api/cast/drafts/${D}/selection`, body: { hero: 'i002', views: ['i005'] } },
  },
  { name: 'castProfile', call: () => api.castProfile(D), want: { method: 'GET', path: `/api/cast/drafts/${D}/profile` } },
  {
    name: 'draftCastProfile',
    call: () => api.draftCastProfile(D, 'tok-abcdefgh', { updatedAt: 'revision', textRev: null }),
    want: { method: 'POST', path: `/api/cast/drafts/${D}/profile`, body: { clientToken: 'tok-abcdefgh', expect: { updatedAt: 'revision', textRev: null } } },
  },
  {
    name: 'saveCastProfile',
    call: () => api.saveCastProfile(D, { markdown: '# Bea\n', expect: null }),
    want: { method: 'PUT', path: `/api/cast/drafts/${D}/profile`, body: { markdown: '# Bea\n', expect: null } },
  },
  { name: 'commitCastDraft', call: () => api.commitCastDraft(D, EXPECT), want: { method: 'POST', path: `/api/cast/drafts/${D}/commit`, body: { expect: EXPECT } } },
  { name: 'discardCastDraft', call: () => api.discardCastDraft(D), want: { method: 'POST', path: `/api/cast/drafts/${D}/discard` } },
];

describe('api — the cast-draft routes', () => {
  for (const { name, call, want } of CASES) {
    it(`${name} sends ${want.method} ${want.path.replace(D, ':id')}${want.search ?? ''}`, async () => {
      const seen = capture(name === 'castProfile' ? makeCastProfile() : { draft: makeCastDraft() });
      await call();
      expect(seen).toHaveLength(1);
      const [req] = seen;
      expect(req.method).toBe(want.method);
      expect(req.path).toBe(want.path);
      expect(req.search).toBe(want.search ?? '');
      if (want.body === undefined) {
        // The server's noBody accepts nothing but an absent (or empty) body — and no JSON header.
        expect(req.body, 'no body is sent').toBe('');
        expect(req.contentType, 'no content-type without a body').toBeNull();
      } else {
        expect(JSON.parse(req.body)).toEqual(want.body);
        expect(req.contentType).toMatch(/application\/json/);
      }
    });
  }

  it('an id off the page\'s URL stays one path segment: it can never reach another route', async () => {
    const seen = capture();
    server.use(http.all('/api/app/*', ({ request }) => { seen.push({ method: request.method, path: new URL(request.url).pathname, search: '', contentType: null, body: '' }); return HttpResponse.json({}); }));
    await api.discardCastDraft('../../app/quit?');
    expect(seen.map((r) => r.path)).toEqual([`/api/cast/drafts/${encodeURIComponent('../../app/quit?')}/discard`]);
  });

  it.each(['{"dra', 'null', '{}', '{"draft":{}}'])('a broken 200 draft read (%s) cannot settle an unanswered purchase', async (body) => {
    server.use(http.get('/api/cast/drafts/:id', () => new HttpResponse(body, { status: 200 })));
    await expect(api.castDraft(D)).rejects.toThrow(/draft/i);
  });

  it.each([
    ['truncated JSON', '{"text'],
    ['null', 'null'],
    ['empty', '{}'],
    ['missing text', JSON.stringify({ ...makeCastProfile(), text: undefined })],
    ['missing source', JSON.stringify({ ...makeCastProfile(), source: undefined })],
    ['missing edit revision', JSON.stringify({ ...makeCastProfile(), textRev: undefined })],
    ['missing save revision', JSON.stringify({ ...makeCastProfile(), rev: undefined })],
    ['edited text without a revision', JSON.stringify({ ...makeCastProfile(), source: 'profile/edited.md' })],
    ['invalid revision', JSON.stringify({ ...makeCastProfile(), rev: 'cut-off' })],
  ])('a broken 200 profile read (%s) is a recoverable error', async (_case, body) => {
    server.use(http.get('/api/cast/drafts/:id/profile', () => new HttpResponse(body, { status: 200 })));
    await expect(api.castProfile(D)).rejects.toThrow(/profile/i);
  });

  it('a recorded commit can be resumed from its revision even when the original file is unavailable', async () => {
    const recorded = { ...makeCastProfile(), source: 'recorded', text: null, chars: 0, textRev: null };
    capture(recorded);
    await expect(api.castProfile(D)).resolves.toEqual(recorded);
  });

  it('a repeated click answered 200 {duplicate:true} is a result, not an error', async () => {
    const batch = makeCastBatch({ id: 'b002' });
    capture({ duplicate: true, batch, estUsd: 0.2108 }, 200);
    const result = await api.orderCastBatch(D, { ...LOOKS, quote: 'a'.repeat(64), clientToken: 'tok-12345678' });
    expect(result.duplicate).toBe(true);
    expect(result.batch.id).toBe('b002');
    expect(result.estUsd).toBe(0.2108);
  });

  it('a refusal keeps the server\'s words', async () => {
    capture({ error: 'this is no longer the order that was quoted', hint: 'get a new estimate for it' }, 409);
    const err = await api.orderCastBatch(D, { ...LOOKS, quote: 'a'.repeat(64), clientToken: 'tok-12345678' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiClientError);
    expect((err as ApiClientError).status).toBe(409);
    expect((err as ApiClientError).message).toBe('this is no longer the order that was quoted');
    expect((err as ApiClientError).hint).toBe('get a new estimate for it');
  });
});

describe('Cast uploads and bound drafts', () => {
  it('attaches the consent and the exact view, source and revision before the file', async () => {
    const image = makeCastDraft().images[0]!;
    // Inspect the raw FormData. Node's fetch cannot encode a jsdom File stream.
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ draft: makeCastDraft(), image }), { status: 201 }));
    try {
      const file = new File(['image'], 'own.png', { type: 'image/png' });
      await api.uploadCastImage(D, file, {
        consent: true, expectUpdatedAt: CAST_AT, heroId: 'i001', expectImageId: 'i002', view: { view: 'custom', text: 'waving' },
      });
      expect(spy).toHaveBeenCalledOnce();
      const [path, init] = spy.mock.calls[0]!;
      expect(path).toBe(`/api/cast/drafts/${D}/uploads`);
      expect(init?.headers).toBeUndefined();
      expect(init?.method).toBe('POST');
      expect(init?.body).toBeInstanceOf(FormData);
      const entries: [string, FormDataEntryValue][] = [];
      (init?.body as FormData).forEach((v, k) => entries.push([k, v]));
      expect(entries).toEqual([['consent', 'true'], ['expectUpdatedAt', CAST_AT], ['view', 'custom'], ['text', 'waving'], ['heroId', 'i001'], ['expectImageId', 'i002'], ['file', file]]);
    } finally { spy.mockRestore(); }
  });

  it('reads history, adds a reference and confirms deletion with its count and version', async () => {
    const version = 'e'.repeat(64);
    const seen = capture({ refs: ['bea-01.png'], drafts: [], version, draftImages: 2, generated: 1, uploads: 1, unused: 1, used: {} });
    await api.castHistory('bea');
    const source = { draftId: D, imageId: 'i004', version };
    await api.addCastReference('bea', source);
    await api.deleteProfile('bea', false, { draftImages: 2, version });
    expect(seen.map(({ method, path }) => [method, path])).toEqual([
      ['GET', '/api/cast/profiles/bea/history'], ['POST', '/api/cast/profiles/bea/references'], ['DELETE', '/api/cast/profiles/bea'],
    ]);
    expect(JSON.parse(seen[1]!.body)).toEqual(source);
    expect(seen[2]!.search).toBe(`?draftImages=2&historyVersion=${version}`);
  });

  it('never treats unreadable history as a confirmation to remove no images', async () => {
    capture({ drafts: [], version: 'c'.repeat(64), draftImages: 0, generated: 0, uploads: 0, unused: 0, used: {} });
    await expect(api.castHistory('bea')).rejects.toThrow(/history/i);
  });

  it('sends a positive confirmed request count separately from the number of saved pictures', async () => {
    const seen = capture();
    const version = 'f'.repeat(64);
    await api.deleteProfile('bea', true, { version, draftImages: 0, recoverable: 2 });
    await api.deleteProfile('bea', false, { version, draftImages: 1, recoverable: 0 });
    expect(seen[0]).toMatchObject({
      method: 'DELETE', path: '/api/cast/profiles/bea', body: '',
      search: `?deleteRefs=1&draftImages=0&historyVersion=${version}&abandonRequests=2`,
    });
    expect(seen[1]!.search).toBe(`?draftImages=1&historyVersion=${version}`);
  });

  it.each([null, -1, 0.5, '1', 2, 0, undefined])('rejects an invalid or inconsistent recoverable count of %j', async (recoverable) => {
    const images = [
      makeCastImage({ status: 'abandoned' }),
      makeCastImage({ status: 'abandoned', provenance: { requestId: null } }),
    ];
    capture({
      drafts: [makeCastDraft({ images })], refs: [], version: 'c'.repeat(64), draftImages: 0,
      generated: 0, uploads: 0, unused: 0, used: {}, recoverable,
    });
    await expect(api.castHistory('bea')).rejects.toThrow(/history/i);
  });

  it('never downgrades a malformed confirmation into an unconfirmed profile delete', async () => {
    const seen = capture();
    const version = 'b'.repeat(64);
    for (const invalid of [null, { version, draftImages: 0, recoverable: -1 }, { version: '', draftImages: 2 }]) {
      await expect(api.deleteProfile('bea', false, invalid as HistoryConfirmation)).rejects.toThrow(/history/i);
    }
    expect(seen).toHaveLength(0);
  });
});
