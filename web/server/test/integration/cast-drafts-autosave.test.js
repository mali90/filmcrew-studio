// A PATCH can lose its answer after it was written. The replay must be safe even if the other
// writer has saved since, and even when the draft's selection or other brief fields have moved.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { bootCastStudio } from '../helpers/cast-studio.js';

const S = await bootCastStudio({ name: 'cast-autosave', mocks: false });
test.after(() => S.close());
const patch = (d, body) => S.api.patch(`/api/cast/drafts/${d.id}`, body);
const ok = async (d, body) => {
  const res = await patch(d, body);
  assert.equal(res.statusCode, 200, res.body);
  return res.json().draft;
};
const refused = async (d, body, status) => {
  const before = S.draftBytes(d.id);
  const res = await patch(d, body);
  assert.equal(res.statusCode, status, res.body);
  assert.deepEqual(S.draftBytes(d.id), before, 'no field changes on a refusal');
};

test('PATCH guards each field under the writer lock, including an unanswered save followed by another tab', async () => {
  const d = await S.newDraft({ description: 'Night baker' });
  const first = { brief: { description: 'Day baker ' }, expect: { brief: { description: 'Night baker' } } };
  await ok(d, first);
  const newer = await ok(d, { brief: { description: 'Another tab' } }); // an older client without expect
  await refused(d, first, 409);
  await refused(d, {
    brief: { description: 'Bakery owner', look: 'Tall' }, style: 'anime',
    expect: { brief: { description: 'Night baker', look: '' }, style: d.brief.style },
    pending: { brief: { description: 'Day baker' } },
  }, 409);
  const look = await ok(d, { brief: { look: 'Tall' }, expect: { brief: { look: '' } } });
  assert.deepEqual(look.brief, { ...newer.brief, look: 'Tall' }, 'another field can still be saved');
});

test('a replay already on disk is a no-op, and a pending value can be replaced, including by the original', async () => {
  const d = await S.newDraft({ name: 'Ana' });
  const first = { brief: { name: 'Ann ' }, style: 'comic', expect: { brief: { name: 'Ana' }, style: d.brief.style } };
  const saved = await ok(d, first);
  assert.equal((await ok(d, first)).updatedAt, saved.updatedAt, 'no spurious new revision for the same save');
  const back = await ok(d, {
    ...first.expect, expect: first.expect, pending: { brief: { name: 'Ann ' }, style: 'comic' },
  });
  assert.deepEqual(back.brief, d.brief);
});

test('two conditional edits from the same base cannot both land, including model and style picks', async () => {
  const d = await S.newDraft();
  const expect = { style: d.brief.style, model: d.model };
  const replies = await Promise.all(['anime', 'comic'].map((style) => patch(d, { style, expect, model: 'nano-banana-3@fal' })));
  assert.deepEqual(replies.map((r) => r.statusCode).sort(), [200, 409]);
  await refused(d, { model: 'gpt-image-2.6-flare@fal', expect: { model: d.model } }, 409);
  await refused(d, { style: 'claymation', expect: { style: d.brief.style } }, 409);
});

test('replaying a custom choice keeps the endpoint on the draft even when Settings changed or removed it', async () => {
  const d = await S.newDraft();
  const pick = { model: 'custom@fal', expect: { model: d.model } };
  try {
    fs.writeFileSync(S.envFile, 'IMAGE_CUSTOM_FAMILY=gpt-image\nIMAGE_CUSTOM_T2I=artist/first\n');
    const selected = await ok(d, pick);
    assert.equal(selected.custom.t2i, 'artist/first');
    for (const env of ['IMAGE_CUSTOM_FAMILY=gpt-image\nIMAGE_CUSTOM_T2I=artist/second\n', '']) {
      fs.writeFileSync(S.envFile, env);
      assert.deepEqual((await ok(d, pick)).custom, selected.custom);
      assert.deepEqual((await ok(d, { ...pick, brief: { look: 'Tall' }, expect: { ...pick.expect, brief: { look: '' } } })).custom, selected.custom);
    }
  } finally { fs.writeFileSync(S.envFile, ''); }
});

test('guarded PATCH refuses missing, extra or ill-typed fields before writing anything', async () => {
  const d = await S.newDraft();
  const edit = { brief: { look: 'Tall' }, expect: { brief: { look: '' } } };
  for (const body of [
    { ...edit, expect: null }, { ...edit, expect: {} }, { ...edit, expect: { brief: { look: 7 } } },
    { ...edit, style: 'anime' }, { ...edit, expect: { ...edit.expect, model: d.model } },
    { ...edit, expect: { brief: { ...edit.expect.brief, wrong: 'x' } } },
    { brief: edit.brief, pending: edit.expect }, { ...edit, pending: { brief: { name: 'Not changing' } } },
    { ...edit, pending: { brief: { look: null } } }, { ...edit, pending: { surprise: true } },
  ]) await refused(d, body, 400);
});

test('DELETE refuses a confirmation that predates new profile text, even with no images', async () => {
  const d = await S.newDraft({ name: 'Orla' });
  const base = `/api/cast/drafts/${d.id}`;
  const confirm = `${base}?images=0&done=0`;
  const saved = await S.api.put(`${base}/profile`, { markdown: 'Another tab saved this paragraph.' });
  assert.equal(saved.statusCode, 200, saved.body);
  const current = saved.json().draft;
  assert.notEqual(current.updatedAt, d.updatedAt);
  const before = S.draftBytes(d.id);
  const stale = await S.api.del(`${confirm}&updatedAt=${encodeURIComponent(d.updatedAt)}`);
  assert.equal(stale.statusCode, 409, stale.body);
  assert.deepEqual(S.draftBytes(d.id), before);
  assert.equal((await S.api.del(confirm)).statusCode, 400);
  assert.deepEqual(S.draftBytes(d.id), before);
  const fresh = await S.api.del(`${confirm}&updatedAt=${encodeURIComponent(current.updatedAt)}`);
  assert.equal(fresh.statusCode, 200, fresh.body);
  assert.ok(!fs.existsSync(S.draftDir(d.id)));
});
