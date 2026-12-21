// THE money-safety file for the cast creator's SERVER — tech-design A.4 scenarios 9–14 (plus #7 at
// the route), each named after its number. The engine's own scenarios 1–8 live in
// test/integration/cast-images-money.test.js; these prove the server never undoes them.
//
// Every claim is proven by COUNTING THE REQUESTS THE MOCKS RECEIVED (imagePosts / mockRequests),
// by draft.json's BYTES, and by the studio's file LISTING — never by reading a log line.
//
//   #7  missing key       → a 400 that says nothing was sent; ZERO requests; nothing written
//   #9  traversal         → draft/batch/image ids and media paths that try to walk out: 400/404,
//                           nothing written, nothing sent; a file linked out of the draft is never served
//   #10 7-reference cap   → on the selection AND on a views batch, before anything is queued
//   #11 prefix takeover   → a save that would claim another character's file: 409, nothing written
//   #12 commit twice / after a crash → the same result; different bytes at a target → 409, no overwrite
//   #13 concurrency       → two pending batches per draft, ever; one clientToken buys once, however
//                           often it is sent; no write is lost under the per-draft mutex; 64 images per draft
//   #14 cancel            → a queued batch: no submit, no charge, and a late child buys nothing; an
//                           active batch: no new submit, accepted images `abandoned`, and "Check again"
//                           fetches them with ZERO POSTs
//   …and every paid body is validated strictly: an unknown field, a wrong type, or a model/provider
//   on the batch (that is the draft's, via PATCH) is a 400 before anything is written or sent.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bootCastStudio, HOST_ROOT, NO_QUOTE, NO_REV, tree, token, waitFor, sleep, runCli } from '../helpers/cast-studio.js';

// A mutable copy of the real price table, so one spec can move a price between a quote and an order.
const PRICES = structuredClone((await import('../../lib/estimator.js')).IMAGE_PRICES);
const S = await bootCastStudio({ name: 'cast-money', imagePrices: PRICES });
test.after(() => S.close());
const { api, fal } = S;
const SUNBURST_FAL = 'gpt-image-2.6-sunburst@fal';
const SUNBURST_SG = 'gpt-image-2.6-sunburst@segmind';
const batches = (id) => `/api/cast/drafts/${id}/batches`;
const setEnv = (text = '') => fs.writeFileSync(S.envFile, text);
const errOf = (res) => `${res.json().error ?? ''} ${res.json().hint ?? ''}`;
test.afterEach(() => {
  for (const k of ['imageStatusPending', 'imageDelayMs', 'imageSubmit5xx', 'imageRefusal']) delete fal.opts[k];
});

/** Assert that `fn` changes nothing: draft.json bytes, the draft's files, and zero requests to either mock. */
async function nothingChanges(id, fn, what) {
  const bytes = id ? S.draftBytes(id) : null;
  const files = tree(S.dirs.studio);
  const m0 = S.mockRequests();
  const q0 = S.queueIds().length;
  await fn();
  await sleep(50);
  if (id) assert.deepEqual(S.draftBytes(id), bytes, `${what}: draft.json byte-identical`);
  assert.deepEqual(tree(S.dirs.studio), files, `${what}: no file written in the studio`);
  assert.equal(S.mockRequests(), m0, `${what}: ZERO requests reached the providers`);
  assert.equal(S.queueIds().length, q0, `${what}: nothing was queued`);
}

/** Wait until no batch is in the cast lane: what a spec counts (POSTs, queue slots) is then its own. */
const idleCastLane = () => waitFor(() => !S.queueIds().some((j) => j.lane === 'cast'), { timeoutMs: 45000, what: 'an idle cast lane' });
/** Hold the cast lane: images are accepted and then polled as IN_PROGRESS until released. */
const holdImages = () => { fal.opts.imageStatusPending = true; };
const releaseImages = () => { delete fal.opts.imageStatusPending; };
/** Wait until every image of the batch is accepted (submitted with a request id) in the server's view. */
async function waitAccepted(id, bid) {
  return waitFor(async () => {
    const v = await S.view(id);
    const b = v.batches.find((x) => x.id === bid);
    const imgs = (b?.imageIds ?? []).map((i) => v.images.find((x) => x.id === i));
    return imgs.length && imgs.every((x) => x.status === 'submitted' && x.provenance?.requestId) && v;
  }, { timeoutMs: 20000, what: `${id}/${bid} accepted by the provider` });
}

// ── strict bodies ───────────────────────────────────────────────────────────
test('a paid body is validated strictly — unknown fields, wrong types, a model/provider, a missing or malformed clientToken or quote → 400, nothing written, nothing sent', async () => {
  const d = await S.newDraft({ name: 'Strict', model: SUNBURST_FAL });
  await S.seedImages(d.id, 1);
  const tok = token();
  // A quote in the right shape, so each 400 below is for what the line says (the order route checks
  // the body before it ever compares a quote).
  const Q = 'f'.repeat(64);
  for (const body of [
    { kind: 'looks', count: 1, quote: Q }, // no clientToken: a double click could buy twice
    { kind: 'looks', count: 1, clientToken: tok }, // no quote: nobody was shown a price for it
    { kind: 'looks', count: 1, clientToken: tok, quote: 'f'.repeat(63) },
    { kind: 'looks', count: 1, clientToken: tok, quote: 'F'.repeat(64) },
    { kind: 'looks', count: 1, clientToken: tok, quote: 1234 },
    { kind: 'looks', count: 1, clientToken: tok, quote: null },
    { kind: 'looks', count: 1, clientToken: 'short', quote: Q },
    { kind: 'looks', count: 1, clientToken: 'has spaces in it', quote: Q },
    { kind: 'looks', count: 1, clientToken: 'x'.repeat(65), quote: Q },
    { kind: 'looks', count: 1, clientToken: 12345678, quote: Q },
    { kind: 'looks', count: 1, clientToken: tok, quote: Q, model: 'nano-banana-3@fal' }, // PATCH the draft instead
    { kind: 'looks', count: 1, clientToken: tok, quote: Q, provider: 'segmind' },
    { kind: 'looks', count: 1, clientToken: tok, quote: Q, bogus: true },
    { kind: 'looks', count: '1', clientToken: tok, quote: Q },
    { kind: 'looks', count: 1.5, clientToken: tok, quote: Q },
    { kind: 'looks', count: 0, clientToken: tok, quote: Q },
    { kind: 'looks', count: 9, clientToken: tok, quote: Q },
    { kind: 'more', imageId: 'i001', count: 5, clientToken: tok, quote: Q },
    { kind: 'edit', imageId: 'i001', clientToken: tok, quote: Q }, // neither instruction nor preset
    { kind: 'edit', imageId: 'i001', instruction: 'blue', preset: 'clean-front', clientToken: tok, quote: Q }, // both: one would be dropped yet paid for
    { kind: 'edit', imageId: 'i001', instruction: 'x'.repeat(501), clientToken: tok, quote: Q },
    { kind: 'edit', imageId: 'i001', instruction: 'blue', count: 2, clientToken: tok, quote: Q },
    { kind: 'restyle', imageId: 'i001', style: 'anime', clientToken: tok, quote: Q },
    { kind: 'views', heroId: 'i001', views: [{ view: 'three-quarter', expression: 'smile' }], clientToken: tok, quote: Q }, // expression only for 'expression'
    { kind: 'views', heroId: 'i001', views: [{ view: 'profile', text: 'from below' }], clientToken: tok, quote: Q }, // text only for 'custom'
    { kind: 'views', heroId: 'i001', views: [{ view: 'custom' }], clientToken: tok, quote: Q },
    { kind: 'views', heroId: 'i001', views: [{ view: 'custom', text: 'x'.repeat(201) }], clientToken: tok, quote: Q },
    { kind: 'views', heroId: 'i001', views: [{ view: 'sideways' }], clientToken: tok, quote: Q },
    { kind: 'views', heroId: 'i001', views: 'three-quarter', clientToken: tok, quote: Q },
    { kind: 'views', heroId: 'i001', views: [], clientToken: tok, quote: Q },
    { kind: 'retrieve', imageIds: 'i001', clientToken: tok, quote: Q },
    { kind: 'bogus', clientToken: tok, quote: Q },
    { clientToken: tok, quote: Q },
  ]) {
    await nothingChanges(d.id, async () => {
      const r = await api.post(batches(d.id), body);
      assert.equal(r.statusCode, 400, `${JSON.stringify(body).slice(0, 100)} → ${r.statusCode} ${r.body}`);
      assert.ok(r.json().error);
    }, JSON.stringify(body).slice(0, 60));
  }
  for (const raw of [[], 'looks', null]) {
    const r = await api.raw('POST', batches(d.id), JSON.stringify(raw), { 'content-type': 'application/json' });
    assert.equal(r.statusCode, 400, `${JSON.stringify(raw)} → ${r.statusCode}`);
  }
});

// ── the order is the quote ──────────────────────────────────────────────────
// POST …/estimate fingerprints the whole plan it priced (provider, model, endpoint, kind, every slot's
// arguments, shape and source image, each price, the total, the unknown-price flag), and POST …/batches
// must send that quote back. Whatever moved in between — the draft's model switched in another tab, a
// different count or view list, the brief, a price row — the order is a 409 BEFORE the request file,
// before draft.json, before the queue: nothing is written and nothing reaches a provider.
test('a confirmed order names its revision even when the quote did not move, and replay still finds the original batch', async () => {
  const { id } = await S.newDraft({ name: 'Before', model: SUNBURST_FAL });
  const path = `/api/cast/drafts/${id}`;
  const body = { kind: 'looks', count: 1 };
  const price = async () => (await api.post(`${path}/estimate`, body)).json();
  const first = await price();
  assert.equal((await api.patch(path, { brief: { name: 'After' } })).statusCode, 200);
  const next = await price();
  assert.equal(first.quote, next.quote, 'a rename does not change the work order');
  assert.notEqual(first.updatedAt, next.updatedAt);
  const order = { ...body, quote: first.quote, clientToken: token(), expectUpdatedAt: first.updatedAt };
  await nothingChanges(id, async () => {
    const stale = await api.post(batches(id), order);
    assert.equal(stale.statusCode, 409, stale.body);
    assert.match(stale.json().error, /changed|revision/i);
    assert.equal((await api.post(batches(id), { ...order, expectUpdatedAt: 42 })).statusCode, 400);
    assert.equal((await api.post(`${path}/estimate`, { ...body, expectUpdatedAt: first.updatedAt })).statusCode, 400);
  }, 'a stale or invalid revision');
  const count = S.imagePosts();
  const fresh = { ...order, expectUpdatedAt: next.updatedAt };
  const bought = await api.post(batches(id), fresh);
  assert.equal(bought.statusCode, 202, bought.body);
  await S.waitBatch(id, bought.json().batch.id);
  const replay = await api.post(batches(id), fresh);
  assert.equal(replay.statusCode, 200, replay.body);
  assert.equal(replay.json().duplicate, true);
  assert.equal(replay.json().batch.id, bought.json().batch.id);
  assert.equal(S.imagePosts() - count, 1);
});

test('an order is bound to its quote: a model switched in another tab, a changed count, view list, brief or price row → 409, ZERO POSTs, draft.json byte-identical, no request file; the matching quote buys exactly N', async () => {
  const d = await S.newDraft({ name: 'Quoted', model: SUNBURST_FAL });
  await S.seedImages(d.id, 1);
  const est = async (body) => {
    const r = await api.post(`/api/cast/drafts/${d.id}/estimate`, body);
    assert.equal(r.statusCode, 200, r.body);
    assert.match(r.json().quote, /^[0-9a-f]{64}$/, 'an estimate returns its quote');
    return r.json();
  };
  const refused = async (body, quote, what, between) => {
    if (between) await between();
    await nothingChanges(d.id, async () => {
      const r = await api.post(batches(d.id), { ...body, clientToken: token(), quote });
      assert.equal(r.statusCode, 409, `${what} → ${r.statusCode} ${r.body}`);
      assert.match(r.json().error, /no longer the order that was quoted/, what);
      assert.match(r.json().error, /Nothing was sent and nothing was written/, what);
    }, what);
    assert.ok(!fs.existsSync(path.join(S.draftDir(d.id), 'batches')) || !fs.readdirSync(path.join(S.draftDir(d.id), 'batches')).some((f) => f.endsWith('.request.json')), `${what}: no request file`);
  };
  const looks2 = { kind: 'looks', count: 2 };

  // Another tab switches the draft to another model on the SAME provider (the key is there, so
  // nothing else would stop it): the order would be priced and sent on the new model.
  const q1 = await est(looks2);
  assert.equal(q1.model, SUNBURST_FAL);
  await refused(looks2, q1.quote, 'the model switched after the quote', async () => {
    assert.equal((await api.patch(`/api/cast/drafts/${d.id}`, { model: 'nano-banana-3@fal' })).statusCode, 200);
  });
  assert.equal((await api.patch(`/api/cast/drafts/${d.id}`, { model: SUNBURST_FAL })).statusCode, 200);

  // The same quote for a different order: more images than were priced.
  const q2 = await est(looks2);
  await refused({ kind: 'looks', count: 3 }, q2.quote, 'a count the quote did not price');
  // …another view list for the same hero (and another hero).
  const views = { kind: 'views', heroId: 'i001', views: [{ view: 'three-quarter' }, { view: 'profile' }] };
  const q3 = await est(views);
  await refused({ ...views, views: [{ view: 'three-quarter' }, { view: 'full-body' }] }, q3.quote, 'a view list the quote did not price');
  // …the brief edited in another tab (the prompt that would be sent is not the one priced).
  const q4 = await est(looks2);
  await refused(looks2, q4.quote, 'the brief changed after the quote', async () => {
    assert.equal((await api.patch(`/api/cast/drafts/${d.id}`, { brief: { look: 'a green scarf' } })).statusCode, 200);
  });
  // …and a price row that moved between the quote and the order.
  const q5 = await est(looks2);
  const row = PRICES[SUNBURST_FAL].perImageUsd;
  const was = row.square;
  try {
    await refused(looks2, q5.quote, 'the price row moved after the quote', async () => { row.square = was + 0.01; });
  } finally { row.square = was; }

  // The control: a quote for exactly this order buys exactly what it priced.
  const p0 = S.imagePosts();
  const q6 = await est(looks2);
  const ok = await api.post(batches(d.id), { ...looks2, clientToken: token(), quote: q6.quote });
  assert.equal(ok.statusCode, 202, ok.body);
  assert.equal(ok.json().estUsd, q6.estUsd, 'the order\'s figure is the quote\'s');
  await S.waitBatch(d.id, ok.json().batch.id);
  assert.equal(S.imagePosts() - p0, 2, 'exactly the two images quoted');
});

// A view is another matter than a look: four more looks are four more looks, but a second profile is bought by somebody
// who has not heard of the first. Two tabs show one price for the same views, and one of them orders. The quote of
// a views order therefore names the takes the draft lists of each view from that look: the other tab's is refused
// like any order that changed, and it sees the views before it can buy again.
const quoteFor = async (id, body) => {
  const r = await api.post(`/api/cast/drafts/${id}/estimate`, body);
  assert.equal(r.statusCode, 200, r.body);
  return r.json().quote;
};
const orderAt = (id, body, quote) => api.post(batches(id), { ...body, clientToken: token(), quote });

test('a queued order with changed provider arguments is refused before claiming or charging any image', async (t) => {
  const d = await S.newDraft({ name: 'Iris', model: SUNBURST_FAL });
  t.after(() => { releaseImages(); return S.waitIdle(d.id); });
  await idleCastLane();
  holdImages();
  const posts = S.imagePosts();
  const first = await S.order(d.id, { kind: 'looks', count: 1, clientToken: token() });
  assert.equal(first.statusCode, 202, first.body);
  const active = first.json().batch.id;
  await waitAccepted(d.id, active);
  const body = { kind: 'looks', count: 2 };
  const order = { ...body, clientToken: token(), quote: await quoteFor(d.id, body) };
  const queued = await api.post(batches(d.id), order);
  assert.equal(queued.statusCode, 202, queued.body);
  assert.ok(queued.json().queued.position >= 1);
  const bid = queued.json().batch.id;
  const pathBase = path.join(S.draftDir(d.id), 'batches', bid);
  const request = JSON.parse(fs.readFileSync(pathBase + '.request.json', 'utf8'));
  request.items.at(-1).args.prompt = 'Changed behind the quote';
  fs.writeFileSync(pathBase + '.request.json', JSON.stringify(request));
  releaseImages();
  assert.equal((await S.waitBatch(d.id, active)).state, 'done');
  const refused = await S.waitBatch(d.id, bid);
  assert.equal(S.imagePosts() - posts, 1, 'only the first order was submitted');
  assert.equal(refused.state, 'failed');
  assert.match(refused.error, /nothing was sent.*no charge/i);
  assert.match(refused.error, /verify.*order|order.*verified/i);
  assert.match(refused.error, /review.*price/i);
  assert.doesNotMatch(refused.error, /fingerprint|draft\.json|cast-images/i);
  assert.ok(!fs.existsSync(pathBase + '.journal.json'));
  const v = await S.view(d.id);
  assert.equal(v.totals.submits, 1);
  for (const img of v.images.filter((x) => x.batchId === bid)) {
    assert.equal(img.status, 'not-sent');
    assert.equal(img.provenance.submits, 0);
  }
  const replay = await api.post(batches(d.id), order);
  assert.equal(replay.statusCode, 200, replay.body);
  assert.equal(replay.json().batch.id, bid);
  assert.equal(S.imagePosts() - posts, 1);
});

test('an order for views is bound to the takes the draft holds of them: another tab\'s order for the same views since → 409, ZERO POSTs, draft.json byte-identical — while they are drawn, and after; a Redraw at a fresh quote buys one', async (t) => {
  const d = await S.newDraft({ name: 'Two Tabs', model: SUNBURST_FAL });
  t.after(() => { releaseImages(); return S.waitIdle(d.id); }); // whatever it bought: a held batch would hold up the end of the file
  await S.seedImages(d.id, 1);
  const views = { kind: 'views', heroId: 'i001', views: [{ view: 'three-quarter' }, { view: 'profile' }] };
  const shown = await quoteFor(d.id, views); // in both tabs
  const staleTab = async (what) => {
    const before = { bytes: S.draftBytes(d.id), posts: S.imagePosts(), queue: S.queueIds().length, files: tree(S.draftDir(d.id)) };
    const r = await orderAt(d.id, views, shown);
    assert.equal(r.statusCode, 409, `${what} → ${r.statusCode} ${r.body}`);
    assert.match(r.json().error, /no longer the order that was quoted.*Nothing was sent and nothing was written/, what);
    await sleep(50);
    assert.deepEqual({ bytes: S.draftBytes(d.id), posts: S.imagePosts(), queue: S.queueIds().length, files: tree(S.draftDir(d.id)) }, before, `${what}: draft.json byte-identical, ZERO POSTs, nothing queued or written`);
  };

  await idleCastLane();
  holdImages();
  const p0 = S.imagePosts();
  const a = await orderAt(d.id, views, shown);
  assert.equal(a.statusCode, 202, a.body);
  const A = a.json().batch.id;
  const accepted = await waitAccepted(d.id, A);
  // A journal snapshot can already include both receipts while the second
  // atomic write is still finishing. Each job polls only after its own write.
  // Wait for both polls before comparing the entire directory, including temps.
  const receipts = a.json().batch.imageIds.map((id) => accepted.images.find((i) => i.id === id).provenance.requestId);
  await waitFor(() => receipts.every((id) => fal.requests.some((r) => r.method === 'GET' && r.path === '/img/st/' + id)),
    { what: 'both accepted views to start polling' });
  await staleTab('while they are being drawn');
  const whileDrawn = await quoteFor(d.id, views);
  assert.notEqual(whileDrawn, shown);
  releaseImages();
  await S.waitBatch(d.id, A);
  assert.equal(await quoteFor(d.id, views), whileDrawn, 'an image that only moves on, from drawn to done, is the same image');
  await staleTab('after they have been drawn, too');
  assert.equal(S.imagePosts() - p0, 2, 'the two views, once');

  const redraw = { kind: 'views', heroId: 'i001', views: [{ view: 'profile' }] };
  const r = await orderAt(d.id, redraw, await quoteFor(d.id, redraw));
  assert.equal(r.statusCode, 202, r.body);
  await S.waitBatch(d.id, r.json().batch.id);
  assert.equal(S.imagePosts() - p0, 3, 'another take, on purpose: exactly one more');
});

test('an order for views is bound to nothing else of the draft: looks, another view, the same view from another look, a custom view in other words — all of them ordered in between, and the price shown still buys', async () => {
  const d = await S.newDraft({ name: 'In Between', model: SUNBURST_FAL });
  await S.seedImages(d.id, 2);
  const profile = { kind: 'views', heroId: 'i001', views: [{ view: 'profile' }] };
  const waving = { kind: 'views', heroId: 'i001', views: [{ view: 'custom', text: 'waving' }] };
  const shown = [await quoteFor(d.id, profile), await quoteFor(d.id, waving)];
  for (const [what, body] of [
    ['a batch of looks', { kind: 'looks', count: 1 }],
    ['more like the look', { kind: 'more', imageId: 'i001', count: 1 }],
    ['another view', { kind: 'views', heroId: 'i001', views: [{ view: 'back' }] }],
    ['the same views from another look', { kind: 'views', heroId: 'i002', views: [{ view: 'profile' }, { view: 'custom', text: 'waving' }] }],
    ['a custom view in other words', { kind: 'views', heroId: 'i001', views: [{ view: 'custom', text: 'asleep' }] }],
  ]) {
    const r = await S.order(d.id, { ...body, clientToken: token() });
    assert.equal(r.statusCode, 202, `${what}: ${r.body}`);
    await S.waitBatch(d.id, r.json().batch.id);
    assert.deepEqual([await quoteFor(d.id, profile), await quoteFor(d.id, waving)], shown, what);
  }
  for (const [k, body] of [profile, waving].entries()) {
    const r = await orderAt(d.id, body, shown[k]);
    assert.equal(r.statusCode, 202, r.body);
    await S.waitBatch(d.id, r.json().batch.id);
    const again = await orderAt(d.id, body, shown[k]);
    assert.equal(again.statusCode, 409, 'the same again at that price: it is there now');
  }
  // looks are never bound to the looks there are
  const looks = { kind: 'looks', count: 1 };
  const atPrice = await quoteFor(d.id, looks);
  for (let n = 0; n < 2; n += 1) {
    const r = await orderAt(d.id, looks, atPrice);
    assert.equal(r.statusCode, 202, r.body);
    await S.waitBatch(d.id, r.json().batch.id);
  }
});

// A quote binds what is bought, not what the person sees beside the price: asked for after another tab changed the
// draft, it is a good quote for a draft this page does not show. So an estimate says which revision it priced, and the
// page holds the price back until it shows that one — which rests on every change a plan reads moving the revision.
test('an estimate names the revision of the draft it priced, and every write an order depends on moves it — forward, whatever the clock says', async () => {
  const d = await S.newDraft({ name: 'Revisions', model: SUNBURST_FAL });
  await S.seedImages(d.id, 2);
  const looks = { kind: 'looks', count: 1 };
  const priced = async () => {
    const r = await api.post(`/api/cast/drafts/${d.id}/estimate`, looks);
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().updatedAt, (await S.view(d.id)).updatedAt, 'the one a page that reads the draft now shows');
    return r.json().updatedAt;
  };
  let last = await priced();
  const moves = async (what, write) => {
    const r = await write();
    assert.ok(r.statusCode < 300, `${what}: ${r.statusCode} ${r.body}`);
    const now = await priced();
    assert.ok(now > last, `${what}: ${last} → ${now}`);
    last = now;
  };
  const patch = (body) => () => api.patch(`/api/cast/drafts/${d.id}`, body);
  const select = (body) => () => api.put(`/api/cast/drafts/${d.id}/selection`, body);
  await moves('the description', patch({ brief: { description: 'A day-shift baker' } }));
  await moves('how they look', patch({ brief: { look: 'a grey bun' } }));
  await moves('the style', patch({ style: 'anime' }));
  await moves('the model', patch({ model: 'nano-banana-3@fal' }));
  await moves('the chosen look', select({ hero: 'i001', views: [] }));
  await moves('another one', select({ hero: 'i002', views: [] }));
  await moves('an order', () => S.order(d.id, { ...looks, clientToken: token() }));
  await S.waitBatch(d.id, 'b001');
  await S.waitIdle(d.id);

  const ahead = '2099-01-01T00:00:00.000Z'; // written while the clock was ahead
  fs.writeFileSync(path.join(S.draftDir(d.id), 'draft.json'), JSON.stringify({ ...S.draftJson(d.id), updatedAt: ahead }));
  last = await priced();
  assert.equal(last, ahead);
  await moves('a change after the clock went back', patch({ brief: { description: 'A night-shift baker' } }));
});

test('the bodiless routes take NO body — a cancel, a "Check again", a discard and a profile draft sent with options are a 400 that changes nothing (an option is refused, never dropped)', async () => {
  const d = await S.newDraft({ name: 'Bodiless', model: SUNBURST_FAL });
  // An ended batch whose one image the provider accepted and nobody fetched. Without the guards, each
  // call below would ANSWER: the cancel its "already ended", "Check again" a queued retrieve, the
  // discard a discarded draft, the profile a queued LLM call — with the body's options silently dropped.
  await S.seedImages(d.id, [{ status: 'abandoned', requestId: 'req_bodiless' }]);
  const cd = await import(path.join(HOST_ROOT, 'src/lib/cast-draft.js'));
  const raw = await cd.readDraft(S.draftDir(d.id));
  const at = new Date().toISOString();
  await cd.writeDraft(S.draftDir(d.id), {
    ...raw,
    seq: { ...raw.seq, batch: 1 },
    batches: [{
      id: 'b001', kind: 'looks', jobId: `cast:${d.id}/b001`, queueId: null, pid: null, state: 'cancelled', model: SUNBURST_FAL, provider: 'fal',
      imageIds: ['i001'], parentId: null, instruction: null, estUsd: 0.0527, billedUsd: null, error: null, createdAt: at, startedAt: at, endedAt: at,
    }],
  });
  // Let the server write the fold once (its ledger row), so the bytes below are its own.
  assert.equal((await api.patch(`/api/cast/drafts/${d.id}`, { brief: { look: 'settled' } })).statusCode, 200);
  const v = await S.view(d.id);
  assert.equal(v.images.find((x) => x.id === 'i001').status, 'abandoned', 'precondition: there IS something to check');
  const llm0 = S.llmCalls();
  await nothingChanges(d.id, async () => {
    for (const [url, body] of [
      [`${batches(d.id)}/b001/cancel`, { force: true }],
      [`${batches(d.id)}/b001/retrieve`, { imageIds: ['i001'] }],
      [`/api/cast/drafts/${d.id}/discard`, { force: true }],
      [`/api/cast/drafts/${d.id}/profile`, { model: 'claude-fable-5-2' }],
    ]) {
      const r = await api.post(url, body);
      assert.equal(r.statusCode, 400, `${url} ${JSON.stringify(body)} → ${r.statusCode} ${r.body}`);
      assert.match(r.json().error, /unknown field/, `${url}: the field is named`);
    }
    for (const raw of [[], '"go"']) {
      const r = await api.raw('POST', `/api/cast/drafts/${d.id}/discard`, typeof raw === 'string' ? raw : JSON.stringify(raw), { 'content-type': 'application/json' });
      assert.equal(r.statusCode, 400, `discard ${JSON.stringify(raw)} → ${r.statusCode} ${r.body}`);
    }
  }, 'bodiless routes');
  assert.equal(S.llmCalls(), llm0, 'ZERO LLM calls');
  assert.equal(S.draftJson(d.id).status, 'open', 'not discarded');
  // The control: the same calls WITHOUT a body answer — so the refusals above were about the body.
  const c = await api.post(`${batches(d.id)}/b001/cancel`);
  assert.deepEqual([c.statusCode, c.json().cancelled, c.json().state], [200, false, 'cancelled']);
  assert.equal((await api.post(`/api/cast/drafts/${d.id}/discard`)).statusCode, 200);
});

// ── #7 ──────────────────────────────────────────────────────────────────────
test('#7 missing key: a Segmind draft with no SEGMIND_API_KEY → 400 "nothing was sent", ZERO requests, nothing written, nothing queued', async () => {
  setEnv('');
  const d = await S.newDraft({ name: 'Keyless', model: SUNBURST_SG });
  await nothingChanges(d.id, async () => {
    const r = await S.order(d.id, { kind: 'looks', count: 2, clientToken: token() });
    assert.equal(r.statusCode, 400, r.body);
    assert.match(errOf(r), /SEGMIND_API_KEY/, 'names the key');
    assert.match(errOf(r), /nothing was sent/i, 'and says nothing was sent');
  }, '#7');
  assert.equal(S.sg.requests.length, 0, 'not one request reached Segmind');

  // The key in the .env FILE (as the child will read it) is a key: the same batch now runs.
  setEnv('SEGMIND_API_KEY=sk-from-file\n');
  try {
    const p0 = S.imagePosts();
    const r = await S.order(d.id, { kind: 'looks', count: 1, clientToken: token() });
    assert.equal(r.statusCode, 202, r.body);
    const b = await S.waitBatch(d.id, r.json().batch.id);
    assert.equal(b.state, 'done', JSON.stringify(b));
    assert.equal(S.imagePosts() - p0, 1);
    await S.waitIdle(d.id);
    await sleep(200); // let the last write section release its lock before the next spec snapshots the tree
  } finally { setEnv(''); }
});

// A Segmind request that carries a reference image uploads it through fal's storage when
// SEGMIND_UPLOAD_MODE is fal-storage (config.js's default whenever a fal key is set). With that mode
// and NO fal key, the child could only fail at the upload — so the server refuses it before a request
// file exists. A batch with no reference (looks) needs no upload, and still runs.
const SGFAL = await bootCastStudio({ name: 'cast-money-sgfal', falKey: false, segmindKey: true, childEnv: { SEGMIND_UPLOAD_MODE: 'fal-storage' } });
test.after(() => SGFAL.close());

test('#7 missing key: a fal draft on an install with no FAL_KEY → 400 naming FAL_KEY, ZERO requests, nothing written, nothing queued', async () => {
  const d = await SGFAL.newDraft({ name: 'Falless', model: SUNBURST_FAL });
  const bytes = SGFAL.draftBytes(d.id);
  const files = tree(SGFAL.dirs.studio);
  const m0 = SGFAL.mockRequests();
  const r = await SGFAL.order(d.id, { kind: 'looks', count: 2, clientToken: token() });
  assert.equal(r.statusCode, 400, r.body);
  assert.match(errOf(r), /FAL_KEY/, 'names the key');
  assert.match(errOf(r), /nothing was sent/i);
  await sleep(50);
  assert.deepEqual(SGFAL.draftBytes(d.id), bytes, 'draft.json byte-identical');
  assert.deepEqual(tree(SGFAL.dirs.studio), files, 'no request file, nothing written');
  assert.equal(SGFAL.mockRequests(), m0, 'ZERO requests reached fal or Segmind');
  assert.equal(SGFAL.queueIds().length, 0, 'nothing was queued');
});

test('#7 missing key for the UPLOAD: a Segmind edit or view whose reference goes through fal (fal-storage) with no FAL_KEY → 400 naming FAL_KEY, ZERO requests; looks still run', async () => {
  const d = await SGFAL.newDraft({ name: 'Uploader', model: SUNBURST_SG });
  await SGFAL.seedImages(d.id, 1);
  const bytes = SGFAL.draftBytes(d.id);
  const files = tree(SGFAL.dirs.studio);
  const m0 = SGFAL.mockRequests();
  for (const body of [
    { kind: 'edit', imageId: 'i001', instruction: 'give her a blue scarf' },
    { kind: 'restyle', imageId: 'i001' },
    { kind: 'views', heroId: 'i001', views: [{ view: 'profile' }] },
  ]) {
    const r = await SGFAL.order(d.id, { ...body, clientToken: token() });
    assert.equal(r.statusCode, 400, `${body.kind} → ${r.statusCode} ${r.body}`);
    assert.match(errOf(r), /FAL_KEY/, `${body.kind}: names the missing key`);
    assert.match(errOf(r), /fal-storage/, `${body.kind}: and why it is needed`);
    assert.match(errOf(r), /nothing was sent/i);
  }
  await sleep(50);
  assert.deepEqual(SGFAL.draftBytes(d.id), bytes, 'draft.json byte-identical');
  assert.deepEqual(tree(SGFAL.dirs.studio), files, 'no request file, nothing written');
  assert.equal(SGFAL.mockRequests(), m0, 'ZERO requests reached fal or Segmind');
  assert.equal(SGFAL.queueIds().length, 0, 'nothing was queued');

  const p0 = SGFAL.imagePosts();
  const ok = await SGFAL.order(d.id, { kind: 'looks', count: 1, clientToken: token() });
  assert.equal(ok.statusCode, 202, `looks carry no reference, so they need no upload: ${ok.body}`);
  const b = await SGFAL.waitBatch(d.id, ok.json().batch.id);
  assert.equal(b.state, 'done', JSON.stringify(b));
  assert.equal(SGFAL.imagePosts() - p0, 1, 'one Segmind POST');
  await SGFAL.waitIdle(d.id);
});

// ── #9 ──────────────────────────────────────────────────────────────────────
test('#9 traversal: draft ids that try to walk out are 400/404 on every route — nothing written anywhere, nothing sent', async () => {
  const before = tree(S.dirs.tmp);
  const m0 = S.mockRequests();
  for (const id of ['..', '%2e%2e', '..%2f..%2fprofiles', '%2fetc%2fpasswd', 'abc', '20261212-100000-a3f9x', '20261212-100000-A3F9', '20261212-100000-a3f9%2f..', '.', '%00']) {
    for (const [method, url, body] of [
      ['GET', `/api/cast/drafts/${id}`],
      ['PATCH', `/api/cast/drafts/${id}`, { brief: { look: 'x' } }],
      ['DELETE', `/api/cast/drafts/${id}?images=0`],
      ['POST', `/api/cast/drafts/${id}/estimate`, { kind: 'looks', count: 1 }],
      ['POST', `/api/cast/drafts/${id}/batches`, { kind: 'looks', count: 1, clientToken: token(), quote: NO_QUOTE }],
      ['POST', `/api/cast/drafts/${id}/batches/b001/cancel`, {}],
      ['POST', `/api/cast/drafts/${id}/batches/b001/retrieve`, {}],
      ['PUT', `/api/cast/drafts/${id}/selection`, { hero: null, views: [] }],
      ['POST', `/api/cast/drafts/${id}/profile`, { clientToken: token() }],
      ['PUT', `/api/cast/drafts/${id}/profile`, { markdown: 'x' }],
      ['POST', `/api/cast/drafts/${id}/commit`, { expect: { name: 'x', style: 'anime', hero: 'i001', views: [], descriptions: {}, profile: NO_REV } }],
      ['POST', `/api/cast/drafts/${id}/discard`, {}],
      ['GET', `/api/cast/drafts/${id}/events`],
    ]) {
      const r = await api.raw(method, url, body);
      assert.ok([400, 404].includes(r.statusCode), `${method} ${url} → ${r.statusCode} ${r.body}`);
    }
  }
  assert.deepEqual(tree(S.dirs.tmp), before, 'nothing was created, moved or deleted anywhere under the server\'s roots');
  assert.equal(S.mockRequests(), m0);
});

test('#9 traversal: batch ids and image ids in paths and bodies are checked against the engine\'s shapes', async () => {
  const d = await S.newDraft({ name: 'Walker', model: SUNBURST_FAL });
  await S.seedImages(d.id, 1);
  await nothingChanges(d.id, async () => {
    for (const bid of ['..%2fb001', 'b1', 'b0001', 'B001', '%2e%2e', 'b001.request', 'b999']) {
      for (const action of ['cancel', 'retrieve']) {
        const r = await api.post(`${batches(d.id)}/${bid}/${action}`);
        assert.ok([400, 404].includes(r.statusCode), `${bid}/${action} → ${r.statusCode} ${r.body}`);
      }
    }
    for (const body of [
      { kind: 'edit', imageId: '../i001', instruction: 'x', clientToken: token(), quote: NO_QUOTE },
      { kind: 'edit', imageId: 'images/i001.png', instruction: 'x', clientToken: token(), quote: NO_QUOTE },
      { kind: 'more', imageId: 'i001/../../x', count: 1, clientToken: token(), quote: NO_QUOTE },
      { kind: 'views', heroId: '/etc/passwd', views: [{ view: 'profile' }], clientToken: token(), quote: NO_QUOTE },
      { kind: 'retrieve', imageIds: ['../../i001'], clientToken: token(), quote: NO_QUOTE },
      { kind: 'looks', count: 1, clientToken: token(), quote: NO_QUOTE, draftDir: '/tmp/elsewhere' }, // no path comes from the client
    ]) {
      const r = await api.post(batches(d.id), body);
      assert.equal(r.statusCode, 400, `${JSON.stringify(body)} → ${r.statusCode} ${r.body}`);
    }
    for (const body of [{ hero: '..', views: [] }, { hero: 'i001', views: ['../i001'] }, { hero: 'i001', views: [], descriptions: { '../x': 'y' } }]) {
      const r = await api.put(`/api/cast/drafts/${d.id}/selection`, body);
      assert.equal(r.statusCode, 400, `${JSON.stringify(body)} → ${r.statusCode}`);
    }
  }, '#9 ids');
});

test('#9 traversal: media paths that climb out of elements/ are 404; an image linked OUT of its draft is never given a URL', async () => {
  for (const p of [
    'studio/drafts/%2e%2e/%2e%2e/%2e%2e/package.json',
    'studio/..%2f..%2f..%2fpackage.json',
    '..%2f..%2fpackage.json',
    'studio/drafts/%2e%2e%2f%2e%2e%2fenvroot%2f.env',
  ]) {
    const r = await api.get(`/api/media/elements/${p}`);
    assert.equal(r.statusCode, 404, `${p} → ${r.statusCode}`);
  }
  const d = await S.newDraft({ name: 'Linker', model: SUNBURST_FAL });
  await S.seedImages(d.id, 2);
  const secret = path.join(S.dirs.profiles, 'secret.png');
  fs.copyFileSync(path.join(S.draftDir(d.id), 'images', 'i002.png'), secret);
  fs.rmSync(path.join(S.draftDir(d.id), 'images', 'i002.png'));
  fs.symlinkSync(secret, path.join(S.draftDir(d.id), 'images', 'i002.png'));
  const v = await S.view(d.id);
  assert.match(v.images.find((x) => x.id === 'i001').url, /^\/api\/media\/elements\/studio\/drafts\//, 'a real draft file is served');
  assert.equal(v.images.find((x) => x.id === 'i002').url, null, 'a file that links out of the draft gets no URL (draftOwnFile)');
});

// ── #10 ─────────────────────────────────────────────────────────────────────
test('#10 the 7-reference cap: a selection of hero + 7 views and a views batch that would make 8 are refused before anything is queued', async () => {
  const d = await S.newDraft({ name: 'Seven', model: SUNBURST_FAL });
  await S.seedImages(d.id, 9);
  await nothingChanges(d.id, async () => {
    const r = await api.put(`/api/cast/drafts/${d.id}/selection`, { hero: 'i001', views: ['i002', 'i003', 'i004', 'i005', 'i006', 'i007', 'i008'] });
    assert.equal(r.statusCode, 400, r.body);
    assert.match(r.json().error, /at most 7/);
    const v = await S.order(d.id, {
      kind: 'views', heroId: 'i001', clientToken: token(),
      views: ['front', 'three-quarter', 'profile', 'full-body', 'back', 'expression', 'custom'].map((view) => ({ view, ...(view === 'expression' ? { expression: 'smiling' } : {}), ...(view === 'custom' ? { text: 'from above' } : {}) })),
    });
    assert.equal(v.statusCode, 400, v.body);
    assert.match(v.json().error, /at most 7/);
  }, '#10');
  const ok = await api.put(`/api/cast/drafts/${d.id}/selection`, { hero: 'i001', views: ['i002', 'i003', 'i004', 'i005', 'i006', 'i007'] });
  assert.equal(ok.statusCode, 200, 'hero + 6 views is exactly 7');
});

// ── #11 ─────────────────────────────────────────────────────────────────────
test('#11 prefix takeover: a save whose slug would claim another character\'s reference is a 409 naming the file — nothing written', async () => {
  const d = await S.newDraft({ name: 'Ann', model: SUNBURST_FAL });
  await S.seedImages(d.id, 1);
  assert.equal((await api.put(`/api/cast/drafts/${d.id}/selection`, { hero: 'i001', views: [] })).statusCode, 200);
  // Ann Marie arrives after the draft was named: ann-marie-01.png is hers (longest slug wins).
  fs.writeFileSync(path.join(S.dirs.profiles, 'ann-marie.md'), '# Ann Marie\n');
  fs.copyFileSync(path.join(S.draftDir(d.id), 'images', 'i001.png'), path.join(S.dirs.refs, 'ann-marie-01.png'));
  try {
    const refsBefore = fs.readdirSync(S.dirs.refs).sort();
    const bytes = S.draftBytes(d.id);
    const r = await S.commit(d.id);
    assert.equal(r.statusCode, 409, r.body);
    assert.match(errOf(r), /ann-marie-01\.png/, 'the refusal names the file it would take');
    assert.deepEqual(fs.readdirSync(S.dirs.refs).sort(), refsBefore, 'no reference written');
    assert.ok(!fs.existsSync(path.join(S.dirs.profiles, 'ann.md')), 'no profile written');
    assert.ok(!fs.existsSync(path.join(S.dirs.studio, 'characters', 'ann.json')), 'no character file');
    assert.deepEqual(S.draftBytes(d.id), bytes, 'the draft is still open, unchanged');
  } finally {
    fs.rmSync(path.join(S.dirs.profiles, 'ann-marie.md'), { force: true });
    fs.rmSync(path.join(S.dirs.refs, 'ann-marie-01.png'), { force: true });
  }
});

// ── #12 ─────────────────────────────────────────────────────────────────────
test('#12 commit twice (even at once) → one save and the same answer; a crash mid-save resumes; different bytes at a target → 409, never overwritten', async () => {
  const d = await S.newDraft({ name: 'Twice', model: SUNBURST_FAL });
  await S.seedImages(d.id, 2);
  assert.equal((await api.put(`/api/cast/drafts/${d.id}/selection`, { hero: 'i001', views: ['i002'] })).statusCode, 200);
  const body = await S.expectFor(d.id);
  assert.deepEqual(body.expect.views, ['i002']);
  const [a, b] = await Promise.all([api.post(`/api/cast/drafts/${d.id}/commit`, body), api.post(`/api/cast/drafts/${d.id}/commit`, body)]);
  assert.deepEqual([a.statusCode, b.statusCode].sort(), [200, 201], `one save, one "already saved": ${a.body} / ${b.body}`);
  assert.deepEqual(a.json(), b.json(), 'the repeat answers with the same body as the save');
  const saved = a.json();
  assert.deepEqual(saved.files.map((f) => f.file), ['twice-01.png', 'twice-02.png']);
  assert.deepEqual(saved.files.map((f) => f.imageId), ['i001', 'i002']);
  assert.equal(saved.profile, 'twice.md');
  const mine = () => fs.readdirSync(S.dirs.refs).filter((f) => f.startsWith('twice-')).sort();
  assert.deepEqual(mine(), ['twice-01.png', 'twice-01.txt', 'twice-02.png', 'twice-02.txt']);
  const later = await api.post(`/api/cast/drafts/${d.id}/commit`, body);
  assert.equal(later.statusCode, 200, later.body);
  assert.deepEqual(later.json(), saved, 'and again, later: the recorded result, nothing written');

  // A crash after `committing` was recorded and one file was placed: the RECORDED plan is finished.
  const cd = await import(path.join(HOST_ROOT, 'src/lib/cast-draft.js'));
  const done = await cd.readDraft(S.draftDir(d.id));
  await cd.writeDraft(S.draftDir(d.id), { ...done, status: 'committing', commit: { ...done.commit, committedAt: null } });
  fs.rmSync(path.join(S.dirs.refs, 'twice-02.png'));
  const resumed = await api.post(`/api/cast/drafts/${d.id}/commit`, body);
  assert.ok([200, 201].includes(resumed.statusCode), resumed.body);
  assert.deepEqual(resumed.json(), saved, 'the resumed save finishes with the same result');
  assert.deepEqual(mine(), ['twice-01.png', 'twice-01.txt', 'twice-02.png', 'twice-02.txt'], 'the missing file was placed again');
  assert.deepEqual(fs.readFileSync(path.join(S.dirs.refs, 'twice-02.png')), fs.readFileSync(path.join(S.draftDir(d.id), 'images', 'i002.png')));
  assert.equal(S.draftJson(d.id).status, 'committed');

  // Different bytes already at a target: refused, and those bytes stay.
  const again = await cd.readDraft(S.draftDir(d.id));
  await cd.writeDraft(S.draftDir(d.id), { ...again, status: 'committing', commit: { ...again.commit, committedAt: null } });
  fs.rmSync(path.join(S.dirs.refs, 'twice-02.png'));
  fs.writeFileSync(path.join(S.dirs.refs, 'twice-02.png'), Buffer.from('someone else\'s image'));
  const clash = await api.post(`/api/cast/drafts/${d.id}/commit`, body);
  assert.equal(clash.statusCode, 409, clash.body);
  assert.equal(fs.readFileSync(path.join(S.dirs.refs, 'twice-02.png'), 'utf8'), 'someone else\'s image', 'never overwritten');
});

// ── #13 ─────────────────────────────────────────────────────────────────────
test('#13 three batch POSTs at once: at most TWO are pending per draft — the third is a 409 that bought nothing', async () => {
  const d = await S.newDraft({ name: 'Racer', model: SUNBURST_FAL });
  holdImages();
  const p0 = S.imagePosts();
  const res = await Promise.all([0, 1, 2].map(() => S.order(d.id, { kind: 'looks', count: 1, clientToken: token() })));
  const codes = res.map((r) => r.statusCode).sort();
  assert.deepEqual(codes, [202, 202, 409], res.map((r) => r.body).join('\n'));
  assert.match(res.find((r) => r.statusCode === 409).json().error, /already queued or running/);
  assert.equal(S.draftJson(d.id).batches.length, 2, 'two batches recorded, not three');
  assert.equal(fs.readdirSync(path.join(S.draftDir(d.id), 'batches')).filter((f) => f.endsWith('.request.json')).length, 2, 'two work orders');
  releaseImages();
  for (const r of res.filter((x) => x.statusCode === 202)) await S.waitBatch(d.id, r.json().batch.id);
  assert.equal(S.imagePosts() - p0, 2, 'exactly two images bought');
});

test('#13 one clientToken buys ONCE — sent three times at once, and again after the batch ended', async () => {
  const d = await S.newDraft({ name: 'Doubler', model: SUNBURST_FAL });
  const tok = token();
  const p0 = S.imagePosts();
  const res = await Promise.all([0, 1, 2].map(() => S.order(d.id, { kind: 'looks', count: 2, clientToken: tok })));
  assert.deepEqual(res.map((r) => r.statusCode).sort(), [200, 200, 202], res.map((r) => r.body).join('\n'));
  const bid = res.find((r) => r.statusCode === 202).json().batch.id;
  for (const r of res.filter((x) => x.statusCode === 200)) {
    assert.equal(r.json().duplicate, true);
    assert.equal(r.json().batch.id, bid, 'the duplicate answers with the batch it already bought');
  }
  assert.equal(S.draftJson(d.id).batches.length, 1);
  await S.waitBatch(d.id, bid);
  // A page that never got its 202 goes by this: the draft it reads names the click behind each batch.
  assert.deepEqual((await S.view(d.id)).batches.map((b) => [b.id, b.clientToken]), [[bid, tok]]);
  const late = await S.order(d.id, { kind: 'looks', count: 2, clientToken: tok });
  assert.equal(late.statusCode, 200, late.body);
  assert.equal(late.json().duplicate, true);
  await sleep(300);
  assert.equal(S.imagePosts() - p0, 2, 'two images, once');
  assert.equal(S.draftJson(d.id).batches.length, 1);
});

test('#13 the per-draft mutex: concurrent PATCH and selection writes never lose one another', async () => {
  const d = await S.newDraft({ name: 'Mutex', model: SUNBURST_FAL });
  await S.seedImages(d.id, 2);
  for (let k = 0; k < 8; k += 1) {
    const look = `look-${k}`;
    const hero = k % 2 ? 'i001' : 'i002';
    const [p, s] = await Promise.all([
      api.patch(`/api/cast/drafts/${d.id}`, { brief: { look } }),
      api.put(`/api/cast/drafts/${d.id}/selection`, { hero, views: [] }),
    ]);
    assert.equal(p.statusCode, 200, p.body);
    assert.equal(s.statusCode, 200, s.body);
    const disk = S.draftJson(d.id);
    assert.equal(disk.brief.look, look, `round ${k}: the PATCH survived`);
    assert.equal(disk.selection.hero, hero, `round ${k}: the selection survived`);
  }
});

test('#13 a save and a batch POST at once never both go through — whichever the mutex takes first wins; the other is a 409 that bought (or saved) nothing', async () => {
  for (const [name, slug, batchFirst] of [['Race One', 'race-one', true], ['Race Two', 'race-two', false]]) {
    const d = await S.newDraft({ name, model: SUNBURST_FAL });
    await S.seedImages(d.id, 1);
    assert.equal((await api.put(`/api/cast/drafts/${d.id}/selection`, { hero: 'i001', views: [] })).statusCode, 200);
    await idleCastLane();
    const p0 = S.imagePosts();
    const saveBody = await S.expectFor(d.id);
    const save = () => api.post(`/api/cast/drafts/${d.id}/commit`, saveBody);
    const order = () => S.order(d.id, { kind: 'looks', count: 1, clientToken: token() });
    const both = await Promise.all(batchFirst ? [order(), save()] : [save(), order()]);
    const [b, c] = batchFirst ? both : [both[1], both[0]];
    const said = `${name}: batch ${b.statusCode} ${b.body} / save ${c.statusCode} ${c.body}`;
    assert.equal([b, c].filter((r) => r.statusCode < 300).length, 1, `exactly one goes through — ${said}`);
    if (b.statusCode === 202) {
      assert.equal(c.statusCode, 409, `a save while the batch may still buy images is refused — ${said}`);
      assert.ok(!fs.existsSync(path.join(S.dirs.profiles, `${slug}.md`)), 'nothing was saved');
      assert.ok(!fs.readdirSync(S.dirs.refs).some((f) => f.startsWith(`${slug}-`)), 'no reference was copied');
      assert.equal(S.draftJson(d.id).status, 'open');
      await S.waitBatch(d.id, b.json().batch.id);
      assert.equal(S.imagePosts() - p0, 1, 'the one batch bought its one image');
    } else {
      assert.equal(c.statusCode, 201, said);
      assert.equal(b.statusCode, 409, `a saved draft takes no paid work — ${said}`);
      await sleep(200);
      assert.equal(S.imagePosts(), p0, 'nothing was bought for a saved draft');
      assert.equal(fs.readdirSync(path.join(S.draftDir(d.id), 'batches')).filter((f) => f.endsWith('.request.json')).length, 0, 'no work order was written');
      assert.equal(S.draftJson(d.id).status, 'committed');
    }
  }
});

test('#13 a draft holds at most 64 images: a batch that would pass it is a 409 that bought nothing', async () => {
  const d = await S.newDraft({ name: 'Full', model: SUNBURST_FAL });
  await S.seedImages(d.id, 63);
  await nothingChanges(d.id, async () => {
    const r = await S.order(d.id, { kind: 'looks', count: 2, clientToken: token() });
    assert.equal(r.statusCode, 409, r.body);
    assert.match(r.json().error, /at most 64 images/);
  }, '#13 64');
});

test('#13 a save while a batch is pending is refused — the batch may still be buying images', async () => {
  const d = await S.newDraft({ name: 'Pending', model: SUNBURST_FAL });
  await S.seedImages(d.id, 1);
  assert.equal((await api.put(`/api/cast/drafts/${d.id}/selection`, { hero: 'i001', views: [] })).statusCode, 200);
  holdImages();
  const r = await S.order(d.id, { kind: 'looks', count: 1, clientToken: token() });
  assert.equal(r.statusCode, 202, r.body);
  const refs = fs.readdirSync(S.dirs.refs).sort();
  for (const [url, body] of [[`/api/cast/drafts/${d.id}/commit`, await S.expectFor(d.id)], [`/api/cast/drafts/${d.id}/discard`, {}]]) {
    const c = await api.post(url, body);
    assert.equal(c.statusCode, 409, `${url} → ${c.body}`);
  }
  assert.deepEqual(fs.readdirSync(S.dirs.refs).sort(), refs);
  assert.equal(S.draftJson(d.id).status, 'open');
  releaseImages();
  await S.waitBatch(d.id, r.json().batch.id);
});

test('#13 a save or a discard while a PROFILE draft is pending is refused — its LLM answer would be thrown away; nothing is copied', async () => {
  const d = await S.newDraft({ name: 'Drafting', model: SUNBURST_FAL });
  await S.seedImages(d.id, 1);
  assert.equal((await api.put(`/api/cast/drafts/${d.id}/selection`, { hero: 'i001', views: [] })).statusCode, 200);
  const chars = path.join(S.dirs.studio, 'characters');
  const disk = () => ({ refs: tree(S.dirs.refs), profiles: tree(S.dirs.profiles), chars: tree(chars) });
  S.overlay.FAKE_LLM_SLEEP_MS = '2500';
  try {
    const p = await S.draftProfile(d.id);
    assert.equal(p.statusCode, 202, p.body);
    const before = disk();
    for (const [url, body] of [[`/api/cast/drafts/${d.id}/commit`, await S.expectFor(d.id)], [`/api/cast/drafts/${d.id}/discard`, {}]]) {
      const c = await api.post(url, body);
      assert.equal(c.statusCode, 409, `${url} → ${c.body}`);
      assert.match(c.json().error, /profile draft/);
    }
    assert.deepEqual(disk(), before, 'no reference, profile or character file was written');
    assert.equal(S.draftJson(d.id).status, 'open');
    await waitFor(async () => (await S.view(d.id)).profile.state === 'ready', { timeoutMs: 30000, what: 'the profile draft to land' });
  } finally { delete S.overlay.FAKE_LLM_SLEEP_MS; }
  // Once it has landed, the same save goes through — and saves the answer that was paid for.
  const c = await S.commit(d.id);
  assert.equal(c.statusCode, 201, c.body);
  assert.equal(c.json().profile, 'drafting.md');
  assert.equal(fs.readFileSync(path.join(S.dirs.profiles, 'drafting.md'), 'utf8').trimEnd(),
    fs.readFileSync(path.join(S.draftDir(d.id), 'profile', 'draft-1.md'), 'utf8').trimEnd());
});

test('#14 a QUEUED profile draft cancelled from the queue never calls the LLM; a RUNNING one is stopped and says the LLM may have been called', async () => {
  const holder = await S.newDraft({ name: 'Holder' });
  const waiter = await S.newDraft({ name: 'Waiter' });
  const llm0 = S.llmCalls();
  S.overlay.FAKE_LLM_SLEEP_MS = '2500';
  try {
    const a = await S.draftProfile(holder.id);
    const b = await S.draftProfile(waiter.id);
    assert.equal(a.statusCode, 202, a.body);
    assert.equal(b.statusCode, 202, b.body);
    assert.ok(b.json().queued.position >= 1, 'the second waits behind the first on the plan lane');
    const c = await api.post(`/api/queue/${b.json().queued.id}/cancel`, {});
    assert.equal(c.statusCode, 200, c.body);
    assert.equal(c.json().cancelled, true);
    // Recorded before the cancel answered: never left pending.
    assert.equal(S.draftJson(waiter.id).profile.state, 'failed');
    assert.match(S.draftJson(waiter.id).profile.error, /the LLM was not called/);
    assert.ok(!S.queueIds().some((j) => j.runId.startsWith(`cast:${waiter.id}/`)), 'gone from the queue');
    await waitFor(async () => (await S.view(holder.id)).profile.state === 'ready', { timeoutMs: 30000, what: 'the first profile draft' });
    await sleep(300);
    assert.equal(S.llmCalls() - llm0, 1, 'only the draft that ran called the LLM');
    assert.deepEqual(fs.readdirSync(path.join(S.draftDir(waiter.id), 'profile')), []);

    // A RUNNING one: its child is stopped; nothing is recorded as drafted, and the LLM is not called free.
    const r = await S.draftProfile(waiter.id);
    assert.equal(r.statusCode, 202, r.body);
    await waitFor(async () => (await S.view(waiter.id)).profile.state === 'running', { timeoutMs: 10000, what: 'the profile child to start' });
    // …and past its pre-LLM checks: it claimed its journal, so the LLM call is under way.
    const journal = path.join(S.draftDir(waiter.id), 'profile', 'p2.journal.json');
    await waitFor(() => fs.existsSync(journal), { timeoutMs: 10000, what: 'the profile child to claim its job' });
    const k = await api.post(`/api/queue/${r.json().queued.id}/cancel`, {});
    assert.equal(k.statusCode, 200, k.body);
    assert.equal(k.json().cancelled, true);
    const v = await waitFor(async () => {
      const x = await S.view(waiter.id);
      return x.profile.state === 'failed' && x;
    }, { timeoutMs: 10000, what: 'the stopped profile job to end' });
    assert.match(v.profile.error, /may already have been called/);
    assert.doesNotMatch(v.profile.error, /\bfree\b/i);
    assert.deepEqual(fs.readdirSync(path.join(S.draftDir(waiter.id), 'profile')).filter((f) => f.endsWith('.md')), [], 'no profile draft');
    await waitFor(() => S.draftJson(waiter.id).profile.state === 'failed', { what: 'the end persisted' });
  } finally { delete S.overlay.FAKE_LLM_SLEEP_MS; }
});

// ── #14 ─────────────────────────────────────────────────────────────────────
test('#14 cancel QUEUED → no submit, no charge, and a late child for it buys nothing; cancel ACTIVE → no new submit, accepted images abandoned; "Check again" fetches them with ZERO POSTs', async () => {
  const d = await S.newDraft({ name: 'Canceller', model: SUNBURST_FAL });
  await idleCastLane();
  holdImages();
  const p0 = S.imagePosts();
  const a = await S.order(d.id, { kind: 'looks', count: 2, clientToken: token() });
  assert.equal(a.statusCode, 202, a.body);
  const A = a.json().batch.id;
  await waitAccepted(d.id, A);
  const b = await S.order(d.id, { kind: 'looks', count: 1, clientToken: token() });
  assert.equal(b.statusCode, 202, b.body);
  const B = b.json().batch.id;
  assert.ok(b.json().queued.position >= 1, 'B waits behind A in the cast lane');

  // cancel B while it is still queued
  const cb = await api.post(`${batches(d.id)}/${B}/cancel`);
  assert.equal(cb.statusCode, 200, cb.body);
  assert.equal(cb.json().cancelled, true);
  const vb = await S.view(d.id);
  const bb = vb.batches.find((x) => x.id === B);
  assert.equal(bb.state, 'cancelled');
  assert.match(String(bb.error), /nothing was sent/i);
  assert.match(String(bb.error), /no charge/i);
  for (const id of bb.imageIds) assert.equal(vb.images.find((x) => x.id === id).status, 'not-sent');
  const rowB = vb.ledger.find((r) => r.batchId === B);
  assert.equal(rowB.images, 0);
  assert.equal(rowB.submits, 0);
  assert.equal(rowB.estUsd, 0, 'a batch that never ran costs nothing');
  assert.equal(S.draftJson(d.id).batches.find((x) => x.id === B).state, 'cancelled', 'persisted before anyone could start it');
  assert.ok(!S.queueIds().some((j) => j.runId === `cast:${d.id}/${B}`), 'gone from the queue');
  assert.ok(!fs.existsSync(path.join(S.draftDir(d.id), 'batches', `${B}.journal.json`)), 'its child never started');

  // a late child for B — the request file still exists — refuses before any request
  const late = await runCli('src/cli/cast-images.js', ['--draft', S.draftDir(d.id), '--batch', B], { ...S.childEnv, DOTENV_CONFIG_PATH: S.envFile });
  assert.equal(late.code, 1, late.stderr);
  assert.match(late.stderr, /cancelled/);

  // cancel A while it is running: SIGTERM; nothing new is sent; accepted images stay retrievable
  const ca = await api.post(`${batches(d.id)}/${A}/cancel`);
  assert.equal(ca.statusCode, 200, ca.body);
  assert.equal(ca.json().cancelled, true);
  const ba = await S.waitBatch(d.id, A);
  assert.equal(ba.state, 'cancelled');
  const va = await S.view(d.id);
  for (const id of ba.imageIds) {
    const img = va.images.find((x) => x.id === id);
    assert.equal(img.status, 'abandoned', `${id}: accepted, so it may still bill — kept for "Check again"`);
    assert.ok(img.provenance.requestId, `${id} keeps its request id`);
  }
  assert.equal(S.imagePosts() - p0, 2, 'two images were bought before the cancel, and not one after');
  assert.equal(va.totals.mayHaveBilledUsd, 0.1054, 'the abandoned images are shown as "may have billed", not as free');
  assert.deepEqual(await api.post(`${batches(d.id)}/${A}/cancel`).then((r) => [r.statusCode, r.json().cancelled, r.json().state]), [200, false, 'cancelled'], 'cancelling an ended batch changes nothing');

  // "Check again": GETs only
  releaseImages();
  const p1 = S.imagePosts();
  const rt = await api.post(`${batches(d.id)}/${A}/retrieve`);
  assert.equal(rt.statusCode, 202, rt.body);
  assert.equal(rt.json().batch.kind, 'retrieve');
  assert.equal(rt.json().estUsd, 0);
  const R = rt.json().batch.id;
  const br = await S.waitBatch(d.id, R);
  assert.equal(br.state, 'done', JSON.stringify(br));
  const vr = await S.view(d.id);
  for (const id of ba.imageIds) assert.equal(vr.images.find((x) => x.id === id).status, 'done', `${id} fetched`);
  assert.equal(S.imagePosts(), p1, 'a retrieve sends ZERO POSTs — an accepted request is never re-sent');
  const rowR = vr.ledger.find((r) => r.batchId === R);
  assert.equal(rowR.estUsd, 0);
  assert.equal(rowR.submits, 0);
  assert.equal((await api.post(`${batches(d.id)}/${A}/retrieve`)).statusCode, 400, 'nothing left to check');
  // Another tab may still be showing the confirmation from before Check again.
  const remove = `/api/cast/drafts/${d.id}?images=${va.images.length}`;
  const done = (v) => v.images.filter((i) => i.status === 'done').length;
  assert.equal(va.images.length, vr.images.length);
  assert.ok(done(vr) > done(va));
  const stale = await api.del(`${remove}&done=${done(va)}`);
  assert.equal(stale.statusCode, 409, stale.body);
  assert.equal((await api.del(remove)).statusCode, 400, 'confirm both counts');
  assert.equal((await api.del(`${remove}&done=bad`)).statusCode, 400);
  assert.deepEqual((await S.view(d.id)).images, vr.images);
  assert.equal((await api.del(`${remove}&done=${done(vr)}&updatedAt=${encodeURIComponent(vr.updatedAt)}`)).statusCode, 200);

});

test('#14 an ambiguous submit (fal 5xx) is never re-sent: one POST per image, "may have billed", and "Check again" is a 400 that sends NOTHING and records no batch', async () => {
  const d = await S.newDraft({ name: 'Ambiguous', model: SUNBURST_FAL });
  await idleCastLane(); // the POST count below must be this batch's alone
  fal.opts.imageSubmit5xx = true; // the mock records the job (it may bill), then answers 500
  const p0 = S.imagePosts();
  const r = await S.order(d.id, { kind: 'looks', count: 2, clientToken: token() });
  assert.equal(r.statusCode, 202, r.body);
  const b = await S.waitBatch(d.id, r.json().batch.id);
  delete fal.opts.imageSubmit5xx;
  assert.equal(b.state, 'failed', JSON.stringify(b));
  assert.equal(S.imagePosts() - p0, 2, 'exactly one POST per image: a submit that may have been accepted is never sent again');
  const v = await S.view(d.id);
  for (const id of b.imageIds) {
    const img = v.images.find((x) => x.id === id);
    assert.equal(img.status, 'failed', id);
    assert.equal(img.error.kind, 'ambiguous', `${id}: may have been queued and billed`);
    assert.equal(img.provenance.requestId, null, `${id}: no request id — nothing to ask the provider about`);
  }
  assert.equal(v.totals.mayHaveBilledUsd, 0.1054, 'shown as "may have billed", never as free');

  const bytes = S.draftBytes(d.id);
  const p1 = S.imagePosts();
  const m1 = S.mockRequests();
  for (const res of [
    await api.post(`${batches(d.id)}/${b.id}/retrieve`),
    await S.order(d.id, { kind: 'retrieve', clientToken: token() }),
    await S.order(d.id, { kind: 'retrieve', imageIds: [b.imageIds[0]], clientToken: token() }),
  ]) {
    assert.equal(res.statusCode, 400, res.body);
    assert.match(res.json().error, /nothing to check/i);
  }
  await sleep(100);
  assert.equal(S.imagePosts(), p1, 'no POST');
  assert.equal(S.mockRequests(), m1, 'not even a GET');
  assert.deepEqual(S.draftBytes(d.id), bytes, 'no retrieve batch recorded');
  assert.equal(S.queueIds().filter((j) => String(j.runId).startsWith(`cast:${d.id}/`)).length, 0, 'nothing queued');
});

test('#14 POST /api/queue/:queueId/cancel cancels a cast job by its queue id or its exact run id, the same way; an unknown id is a 404', async () => {
  const d = await S.newDraft({ name: 'Queuer', model: SUNBURST_FAL });
  await idleCastLane();
  holdImages();
  const a = await S.order(d.id, { kind: 'looks', count: 1, clientToken: token() });
  await waitAccepted(d.id, a.json().batch.id);
  const b = await S.order(d.id, { kind: 'looks', count: 1, clientToken: token() });
  const B = b.json().batch.id;
  const p0 = S.imagePosts();

  const byQueueId = await api.post(`/api/queue/${b.json().queued.id}/cancel`);
  assert.equal(byQueueId.statusCode, 200, byQueueId.body);
  assert.ok(byQueueId.json().cancelled);
  assert.equal((await S.batchOf(d.id, B)).state, 'cancelled', 'the cast service recorded it (not just the queue)');

  const byRunId = await api.post(`/api/queue/${encodeURIComponent(`cast:${d.id}/${a.json().batch.id}`)}/cancel`);
  assert.equal(byRunId.statusCode, 200, byRunId.body);
  assert.ok(byRunId.json().cancelled);
  const A = await S.waitBatch(d.id, a.json().batch.id);
  assert.equal(A.state, 'cancelled');
  assert.equal(S.imagePosts(), p0, 'no submit after either cancel');

  for (const id of ['j999999', 'nope', encodeURIComponent(`cast:${d.id}/b099`), encodeURIComponent('web-no-such-run')]) {
    assert.equal((await api.post(`/api/queue/${id}/cancel`)).statusCode, 404, id);
  }
  releaseImages();
});

test('#14 a cancel while a terminal command holds the draft is a 409 and cancels NOTHING (the job still runs to its end)', async () => {
  const d = await S.newDraft({ name: 'Held', model: SUNBURST_FAL });
  await idleCastLane();
  holdImages();
  const a = await S.order(d.id, { kind: 'looks', count: 1, clientToken: token() });
  const A = a.json().batch.id;
  await waitAccepted(d.id, A);
  const { release } = S.holdLock(d.id, { command: 'cast-draft discard' });
  try {
    const r = await api.post(`${batches(d.id)}/${A}/cancel`);
    assert.equal(r.statusCode, 409, r.body);
    assert.match(r.json().error, /already working on draft/);
    const q = await api.post(`/api/queue/${a.json().queued.id}/cancel`);
    assert.equal(q.statusCode, 409, q.body);
    assert.ok(S.queueIds().some((j) => j.runId === `cast:${d.id}/${A}`), 'the job was not touched');
  } finally { release(); }
  releaseImages();
  const b = await S.waitBatch(d.id, A);
  assert.equal(b.state, 'done', 'it ran to its end');
});
