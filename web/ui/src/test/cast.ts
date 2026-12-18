// Shared helpers for the cast creator specs. Money claims are judged by what LEFT the browser, so
// every request to the cast routes is logged at msw (handled or not) and counted — never by what the
// page says it did.
import { onTestFinished } from 'vitest';
import type { CastBatch, CastBatchBody, CastDraft, CastOrderBody, CastProfileBody, CastProfileView, CastSelectionBody } from '../../../shared/api-types';
import { http, HttpResponse, server } from './msw';
import { CAST_AT, CAST_DRAFT_ID, castQuote, makeCastBatch, makeCastEstimate, pricing } from './fixtures';

/** The server's client-token shape (web/server/lib/cast-service.js CLIENT_TOKEN_RE). */
export const TOKEN = /^[A-Za-z0-9_-]{8,64}$/;

export interface SeenRequest { method: string; path: string; search: string; body: string; json: unknown; /** It outlives the page. */ keepalive: boolean }

/** Log every request to a path from now until the test ends (read it inside waitFor: bodies land async). */
export function recordRequests(match: RegExp = /^\/api\/(cast|queue)\//): SeenRequest[] {
  const seen: SeenRequest[] = [];
  const onStart = async ({ request }: { request: Request }) => {
    const url = new URL(request.url);
    if (!match.test(url.pathname)) return;
    const body = await request.clone().text();
    let json: unknown;
    try { json = body ? JSON.parse(body) : undefined; } catch { json = undefined; }
    seen.push({ method: request.method, path: url.pathname, search: url.search, body, json, keepalive: request.keepalive });
  };
  server.events.on('request:start', onStart);
  onTestFinished(() => { server.events.removeListener('request:start', onStart); });
  return seen;
}

const isOrder = (r: SeenRequest) => r.method === 'POST' && /\/batches$/.test(r.path);
const isEstimate = (r: SeenRequest) => r.method === 'POST' && /\/estimate$/.test(r.path);
/** Anything that changes or buys: every method but GET, the free estimate aside. */
export const changesIn = (seen: SeenRequest[]) => seen.filter((r) => r.method !== 'GET' && !isEstimate(r));
export const ordersIn = (seen: SeenRequest[]) => seen.filter(isOrder);
export const estimatesIn = (seen: SeenRequest[]) => seen.filter(isEstimate);
export const requestsTo = (seen: SeenRequest[], method: string, path: string) => seen.filter((r) => r.method === method && r.path === path);

/** An order's batch body, without the quote and the token. */
export const orderedBody = (r: SeenRequest): CastBatchBody => {
  const { quote: _quote, clientToken: _token, expectUpdatedAt: _revision, ...body } = r.json as CastOrderBody;
  return body as CastBatchBody;
};
/** True when an order carries the quote of exactly the body it sends (castQuote, as the estimate answers). */
export const quotesItself = (r: SeenRequest, draftId = CAST_DRAFT_ID) => (r.json as CastOrderBody).quote === castQuote(draftId, orderedBody(r));

/**
 * Answer the estimate and the order. `estimate(n, body)` / `order(n, body)` see the 1-based count of
 * that route's calls, so a spec can move a price between two of them; left out, every estimate prices
 * as the server would and every order is accepted (202, a queued batch b002).
 */
export function armBatches({ estimate, order }: {
  estimate?: (n: number, body: CastBatchBody) => Response | Promise<Response>;
  order?: (n: number, body: CastOrderBody) => Response | Promise<Response>;
} = {}) {
  let estimates = 0;
  let orders = 0;
  server.use(
    http.post('/api/cast/drafts/:id/estimate', async ({ request, params }) => {
      const body = (await request.json()) as CastBatchBody;
      estimates += 1;
      return estimate ? estimate(estimates, body) : HttpResponse.json(makeCastEstimate(body, {}, String(params.id)));
    }),
    http.post('/api/cast/drafts/:id/batches', async ({ request }) => {
      const body = (await request.json()) as CastOrderBody;
      orders += 1;
      return order ? order(orders, body) : accepted(body);
    }),
  );
}

/** For the rest of this test an estimate is priced on this revision, read when it is asked for: the server prices the
 *  draft it holds, which may be another one than the page shows. */
export function priceAt(revision: () => string) {
  pricing.at = revision;
  onTestFinished(() => { pricing.at = () => CAST_AT; });
}

/** The server's 202 for an order: the batch, queued. */
export function accepted(body: CastBatchBody) {
  const count = 'count' in body ? body.count : 'views' in body ? body.views.length : 1;
  const imageIds = Array.from({ length: count }, (_, k) => `i${String(101 + k).padStart(3, '0')}`);
  const batch = makeCastBatch({ id: 'b002', kind: body.kind, state: 'queued', imageIds, estUsd: makeCastEstimate(body).estUsd });
  return HttpResponse.json({ batch, queued: { id: 'j2', position: 0 }, estUsd: batch.estUsd }, { status: 202 });
}

/**
 * Orders placed as the server places them: one batch per clientToken, however often it is sent (a repeat is a
 * 200 `duplicate`). `bought` is every purchase so far, which is what a money claim counts. `lost(n)` is true
 * for a call whose order is taken and whose answer never arrives.
 */
export function shop({ lost = () => false }: { lost?: (n: number) => boolean } = {}) {
  const bought: CastBatch[] = [];
  const order = (n: number, body: CastOrderBody) => {
    const before = bought.find((b) => b.clientToken === body.clientToken);
    if (!before) bought.push(makeCastBatch({ id: `b1${String(bought.length).padStart(2, '0')}`, kind: body.kind, state: 'queued', imageIds: [], clientToken: body.clientToken }));
    if (lost(n)) return HttpResponse.error();
    return before ? HttpResponse.json({ duplicate: true, batch: before, estUsd: before.estUsd })
      : HttpResponse.json({ batch: bought.at(-1), queued: { id: `j${n}`, position: 0 }, estUsd: bought.at(-1)!.estUsd }, { status: 202 });
  };
  return { bought, order };
}

export const refusal = (status: number, error: string, hint = 'nothing was sent') => HttpResponse.json({ error, hint }, { status });

/**
 * PUT …/selection as the server answers it (select in web/server/lib/cast-service.js): a 409 when the set it was
 * worked out from (`expect`) is not the one the draft holds; otherwise it is kept, descriptions left out included.
 */
export const selectionRoute = (held: { draft: CastDraft }) => http.put('/api/cast/drafts/:id/selection', async ({ request }) => {
  const { hero, views, descriptions, expect: from } = (await request.json()) as CastSelectionBody;
  const { selection } = held.draft;
  if (from && JSON.stringify([from.hero, from.views]) !== JSON.stringify([selection.hero, selection.views])) return refusal(409, SET_MOVED, 'reload it, and make the change again');
  held.draft = { ...held.draft, selection: { hero, views, descriptions: descriptions ?? selection.descriptions } };
  return HttpResponse.json({ draft: held.draft });
});
export const SET_MOVED = 'the chosen look or the set of views changed since this page showed it — nothing was changed';

/**
 * PUT …/profile as the server judges it (saveProfile in web/server/lib/cast-service.js): a 409 when the draft holds
 * another text than the one the edit was based on — unless it holds this very one, or the last one this page has no
 * answer for. Null when it is taken. `own` is the person's file as it is, blank included.
 */
export const profileRefusal = (now: CastProfileView, own: string | null, { markdown, expect: from, pending }: CastProfileBody) => (
  from === undefined || now.textRev === from || (own !== null && (own === markdown || own === pending)) ? null : refusal(409, PROFILE_MOVED, 'read it again'));
export const PROFILE_MOVED = 'the profile changed since this page showed it (in another tab, or a new draft landed) — nothing was written';
export const CHANGED = 'this is no longer the order that was quoted — the draft, the order or the price list changed since the price was shown. Nothing was sent and nothing was written.';

/** A promise a handler can wait on, resolved by the test. */
export function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
}
