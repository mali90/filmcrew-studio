import test from 'node:test';
import assert from 'node:assert/strict';
import { bootCastStudio, token, tree } from '../helpers/cast-studio.js';

test('views: a separate front joining the set closes the last place before estimate and before submit', async (t) => {
  const S = await bootCastStudio({ name: 'cast-view-cap' });
  t.after(() => S.close());
  const { id } = await S.newDraft();
  const base = `/api/cast/drafts/${id}`;
  const [hero, ...views] = await S.seedImages(id, [
    {}, ...['three-quarter', 'profile', 'full-body', 'expression', 'back'].map((view) => ({ role: 'view', view })),
  ]);
  const selected = await S.api.put(`${base}/selection`, { hero, views });
  assert.equal(selected.statusCode, 200, selected.body);
  const body = { kind: 'views', heroId: hero, views: [{ view: 'custom', text: 'waving' }] };
  const quote = await S.api.post(`${base}/estimate`, body);
  assert.equal(quote.statusCode, 200, quote.body);

  const front = await S.order(id, { ...body, views: [{ view: 'front' }], clientToken: token() });
  assert.equal(front.statusCode, 202, front.body);
  await S.waitBatch(id, front.json().batch.id);
  await S.waitIdle(id);
  assert.deepEqual((await S.view(id)).selection.views, ['i007', ...views]);
  const before = { bytes: S.draftBytes(id), files: tree(S.draftDir(id)), posts: S.imagePosts() };

  const estimate = await S.api.post(`${base}/estimate`, body);
  const order = await S.order(id, { ...body, quote: quote.json().quote, clientToken: token() });
  for (const response of [estimate, order]) {
    assert.equal(response.statusCode, 400, response.body);
    assert.match(response.json().error, /at most 7/);
  }
  assert.deepEqual({ bytes: S.draftBytes(id), files: tree(S.draftDir(id)), posts: S.imagePosts() }, before);
  assert.equal(S.queueIds().length, 0);
});
