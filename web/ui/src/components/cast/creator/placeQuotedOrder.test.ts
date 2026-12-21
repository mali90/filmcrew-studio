// The first batch on /cast/new. The price on that button came from GET /api/cast/image-models (no
// draft existed to quote), so once the click has created the draft the server quotes it for real —
// and only a quote that IS the price the person clicked may be bought. Anything else comes back for
// the button to show first.
//
// SPEC (A3-2): placeQuotedOrder({draft, body, order}) → exactly one POST …/batches carrying the
// estimate's own quote when estUsd and the unknown flag match what was shown; otherwise zero POSTs to
// …/batches and {changed: 'price', estimate}. An order nobody confirmed keeps its token, so the same
// order from the draft's own page is a repeat of it, never a second purchase.
import { describe, expect, it, onTestFinished } from 'vitest';
import type { CastBatchBody, CastOrderBody } from '../../../../../shared/api-types';
import { HttpResponse } from '../../../test/msw';
import { installStorage } from '../../../test/storage';
import { CAST_DRAFT_ID as D, castQuote, makeCastDraft, makeCastEstimate } from '../../../test/fixtures';
import { TOKEN, accepted, armBatches, estimatesIn, ordersIn, recordRequests, refusal } from '../../../test/cast';
import { placeQuotedOrder } from './placeQuotedOrder';

const LOOKS: CastBatchBody = { kind: 'looks', count: 4 };
const draft = makeCastDraft({ images: [], batches: [] });
const offered = (usd: number | null) => ({ draft, body: LOOKS, order: { model: draft.model, shown: { usd, unknown: usd === null } } });
const unpriced = (body: CastBatchBody) => HttpResponse.json(makeCastEstimate(body, { estUsd: null, perImage: [null, null, null, null], unknownPrice: true }));

describe('placeQuotedOrder', () => {
  it('the quoted price is the shown price: one order, with that quote and a token', async () => {
    const seen = recordRequests();
    armBatches();
    const out = await placeQuotedOrder(offered(0.2108));
    expect(out.changed).toBeNull();
    if (!out.changed) expect(out.result.batch.id).toBe('b002');
    expect(estimatesIn(seen)).toHaveLength(1);
    expect(ordersIn(seen)).toHaveLength(1);
    expect(ordersIn(seen)[0]!.json).toEqual({ ...LOOKS, quote: castQuote(D, LOOKS), expectUpdatedAt: draft.updatedAt, clientToken: expect.stringMatching(TOKEN) });
  });

  it('a price the page added up itself (4 × $0.0527) is the same price, whatever the float dust', async () => {
    const seen = recordRequests();
    armBatches();
    const out = await placeQuotedOrder(offered(0.0527 + 0.0527 + 0.0527 + 0.0527));
    expect(out.changed).toBeNull();
    expect(ordersIn(seen)).toHaveLength(1);
  });

  it('a different price buys NOTHING and hands back the new one to show', async () => {
    const seen = recordRequests();
    armBatches({ estimate: (_n, body) => HttpResponse.json(makeCastEstimate(body, { estUsd: 0.222, perImage: [0.0555, 0.0555, 0.0555, 0.0555] })) });
    const out = await placeQuotedOrder(offered(0.2108));
    expect(out.changed).toBe('price');
    expect(out.estimate.estUsd).toBe(0.222);
    expect(ordersIn(seen)).toHaveLength(0);
  });

  it('"rate not on file" is part of the price: known against unknown never buys, unknown against unknown does', async () => {
    const seen = recordRequests();
    armBatches({ estimate: (_n, body) => unpriced(body) });
    const changed = await placeQuotedOrder(offered(0.2108));
    expect(changed.changed).toBe('price');
    expect(ordersIn(seen)).toHaveLength(0);
    const same = await placeQuotedOrder(offered(null));
    expect(same.changed).toBeNull();
    expect(ordersIn(seen)).toHaveLength(1);
  });

  it('every order is its own click: two calls, two tokens', async () => {
    const seen = recordRequests();
    armBatches();
    await placeQuotedOrder(offered(0.2108));
    await placeQuotedOrder(offered(0.2108));
    const tokens = ordersIn(seen).map((r) => (r.json as CastOrderBody).clientToken);
    expect(new Set(tokens).size).toBe(2);
  });

  it('an order that got no answer is never sent again here, and asking for it again is the same order', async () => {
    const seen = recordRequests();
    armBatches({ order: (n, body) => (n === 1 ? refusal(503, 'service unavailable') : accepted(body)) });
    const order = offered(0.2108);
    await expect(placeQuotedOrder(order)).rejects.toThrow(/service unavailable/);
    expect(ordersIn(seen)).toHaveLength(1);
    await placeQuotedOrder(order);
    expect(ordersIn(seen)[1]!.json).toEqual(ordersIn(seen)[0]!.json);
  });

  it('a different unanswered order appeared on the new draft before its quote came back: show the draft before buying', async () => {
    const id = D.slice(0, -4) + 'f105';
    const kept = `kva-cast-unanswered:${id}`;
    onTestFinished(installStorage());
    const seen = recordRequests();
    armBatches({ estimate: (_n, body) => {
      localStorage.setItem(kept, JSON.stringify({ 'other-tab': castQuote(id, { kind: 'looks', count: 2 }) }));
      return HttpResponse.json(makeCastEstimate(body, {}, id));
    } });
    const out = await placeQuotedOrder({ ...offered(0.2108), draft: { ...draft, id } });
    expect(ordersIn(seen)).toHaveLength(0);
    expect(localStorage.getItem(kept)).toContain('other-tab');
    expect(out.changed).toBe('order');
  });

  it('an estimate the server refuses orders nothing', async () => {
    const seen = recordRequests();
    armBatches({ estimate: () => refusal(400, 'describe the character first') });
    await expect(placeQuotedOrder(offered(0.2108))).rejects.toThrow(/describe the character first/);
    expect(ordersIn(seen)).toHaveLength(0);
  });
});
