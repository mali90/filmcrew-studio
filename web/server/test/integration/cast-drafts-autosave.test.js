// A PATCH can lose its answer after it was written. The replay must be safe even if the other
// writer has saved since, and even when the draft's selection or other brief fields have moved.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { bootCastStudio, runCli } from '../helpers/cast-studio.js';

const S = await bootCastStudio({ name: 'cast-autosave', mocks: false });
test.after(() => S.close());
const patch = (d, body) => S.api.patch(`/api/cast/drafts/${d.id}`, body);

async function standaloneProfile(draft) {
  const result = await runCli('src/cli/cast-profile.js', ['--draft', S.draftDir(draft.id)], {
    ...S.childEnv, CAST_STUDIO_DIR: S.dirs.studio, PROFILES_DIR: S.dirs.profiles,
    ELEMENTS_REFERENCES_DIR: S.dirs.refs, DOTENV_CONFIG_PATH: S.envFile,
  });
  assert.equal(result.code, 0, result.stderr);
}

test('standalone profile-only work appears in the list without an invented Studio job', async () => {
  const d = await S.newDraft({ name: 'Dara' });
  const empty = await S.newDraft({ name: 'Ada' });
  const listed = async () => (await S.api.get('/api/cast/drafts?status=open')).json().drafts;
  assert.ok(!(await listed()).some((row) => row.id === d.id));
  const before = S.draftBytes(d.id);
  await standaloneProfile(d);
  fs.writeFileSync(path.join(S.draftDir(empty.id), 'profile', 'draft-2.md'), ' \n');
  const rows = await listed();
  const card = rows.find((row) => row.id === d.id);
  assert.ok(card, 'the CLI answer is work to come back to');
  assert.equal(card.done, 0);
  assert.equal(card.totals.submits, 0);
  assert.match(card.profileVersion, /^[a-f0-9]{64}$/);
  assert.equal(card.profileVersion, (await S.view(d.id)).profileVersion);
  assert.equal(card.hasProfileDraft, true);
  assert.equal((await S.view(d.id)).hasProfileDraft, true);
  assert.ok(!rows.some((row) => row.id === empty.id), 'a blank draft still only has the local template');
  assert.deepEqual(S.draftBytes(d.id), before);
  const profile = (await S.api.get(`/api/cast/drafts/${d.id}/profile`)).json();
  assert.equal(profile.source, 'profile/draft-1.md');
  assert.match(profile.text, /fake-llm cast profile/);
  assert.deepEqual((await S.view(d.id)).profile.drafts, []);
});

test('a manually written profile appears in the list with no assumed LLM job or charge', async () => {
  const d = await S.newDraft({ name: 'Reed' });
  const file = path.join(S.draftDir(d.id), 'profile', 'edited.md');
  const before = S.draftBytes(d.id);
  const listed = async () => (await S.api.get('/api/cast/drafts?status=open')).json().drafts.find((row) => row.id === d.id);
  fs.writeFileSync(file, '  \n');
  assert.equal(await listed(), undefined);
  fs.writeFileSync(file, 'My local profile.');
  const row = await listed();
  assert.ok(row, 'a local edit is work worth returning to');
  assert.equal(row.hasProfileDraft, false);
  assert.match(row.profileVersion, /^[a-f0-9]{64}$/);
  const view = await S.view(d.id);
  assert.equal(view.profileVersion, row.profileVersion);
  assert.equal(view.hasProfileDraft, false);
  assert.deepEqual(view.profile.drafts, []);
  assert.equal(view.totals.submits, 0);
  assert.deepEqual(S.draftBytes(d.id), before);
});

test('a new local edit invalidates an empty discard with no manifest change', async () => {
  const d = await S.newDraft({ name: 'Wes' });
  const file = path.join(S.draftDir(d.id), 'profile', 'edited.md');
  const url = `/api/cast/drafts/${d.id}?images=0&done=0&updatedAt=${encodeURIComponent(d.updatedAt)}`;
  fs.writeFileSync(file, 'New work since confirmation');
  const stale = await S.api.del(url);
  assert.equal(stale.statusCode, 409, stale.body);
  assert.equal(fs.readFileSync(file, 'utf8'), 'New work since confirmation');
  const current = await S.view(d.id);
  assert.equal(current.updatedAt, d.updatedAt);
  assert.equal((await S.api.del(url + '&profileVersion=' + current.profileVersion)).statusCode, 200);
});

test('a local edit over a numbered answer expires discard even at the same length and mtime', async () => {
  const d = await S.newDraft({ name: 'Ida' });
  const folder = path.join(S.draftDir(d.id), 'profile');
  const file = path.join(folder, 'edited.md');
  const before = S.draftBytes(d.id);
  fs.writeFileSync(path.join(folder, 'draft-1.md'), 'Earlier answer');
  const replace = (text) => {
    fs.writeFileSync(file, text);
    fs.utimesSync(file, 1700000000, 1700000000);
  };
  replace('First');
  const initial = await S.view(d.id);
  replace('Later');
  const url = `/api/cast/drafts/${d.id}?images=0&done=0&updatedAt=${encodeURIComponent(d.updatedAt)}&profileVersion=`;
  const stale = await S.api.del(url + initial.profileVersion);
  assert.equal(stale.statusCode, 409, stale.body);
  assert.deepEqual(S.draftBytes(d.id), before);
  assert.equal(fs.readFileSync(file, 'utf8'), 'Later');
  const current = await S.view(d.id);
  assert.notEqual(initial.profileVersion, current.profileVersion);
  assert.equal(current.hasProfileDraft, true);
  assert.equal((await S.api.del(url + current.profileVersion)).statusCode, 200);
});

test('a standalone profile purchase invalidates a discard with the same manifest, even on redraft', async () => {
  const d = await S.newDraft({ name: 'Rue' });
  const confirm = (v) => S.api.del(`/api/cast/drafts/${d.id}?images=0&done=0&updatedAt=${encodeURIComponent(v.updatedAt)}`
    + (v.profileVersion ? '&profileVersion=' + v.profileVersion : ''));
  const before = S.draftBytes(d.id);
  for (let n = 1; n <= 2; n++) {
    const stale = await S.view(d.id);
    await standaloneProfile(d);
    const file = path.join(S.draftDir(d.id), 'profile', `draft-${n}.md`);
    const answer = fs.readFileSync(file);
    const refused = await confirm(stale);
    assert.equal(refused.statusCode, 409, refused.body);
    assert.deepEqual(fs.readFileSync(file), answer);
    assert.deepEqual(S.draftBytes(d.id), before);
    assert.notEqual((await S.view(d.id)).profileVersion, stale.profileVersion);
  }
  const latest = await S.view(d.id);
  assert.equal((await confirm(latest)).statusCode, 200);
  assert.ok(!fs.existsSync(S.draftDir(d.id)));
});

test('a replaced numbered answer invalidates deletion even at the same file count and length', async () => {
  const d = await S.newDraft({ name: 'Anna' });
  const file = path.join(S.draftDir(d.id), 'profile', 'draft-1.md');
  fs.writeFileSync(file, 'one');
  const first = await S.view(d.id);
  fs.writeFileSync(file + '.tmp', 'two');
  fs.renameSync(file + '.tmp', file);
  const second = await S.view(d.id);
  assert.notEqual(first.profileVersion, second.profileVersion);
  assert.equal(first.updatedAt, second.updatedAt);
  const url = `/api/cast/drafts/${d.id}?images=0&done=0&updatedAt=${encodeURIComponent(first.updatedAt)}`;
  assert.equal((await S.api.del(url + '&profileVersion=' + first.profileVersion)).statusCode, 409);
  assert.equal(fs.readFileSync(file, 'utf8'), 'two');
});

test('the profile inventory never follows a linked folder or confirms its deletion', async () => {
  const d = await S.newDraft({ name: 'Rin' });
  const link = path.join(S.draftDir(d.id), 'profile');
  const outside = fs.mkdtempSync(path.join(S.dirs.tmp, 'outside-'));
  fs.writeFileSync(path.join(outside, 'draft-1.md'), 'outside');
  fs.rmdirSync(link);
  fs.symlinkSync(outside, link, 'junction');
  const view = await S.view(d.id);
  assert.equal(view.profileVersion, undefined);
  assert.ok(!(await S.api.get('/api/cast/drafts')).json().drafts.some((row) => row.id === d.id));
  const url = `/api/cast/drafts/${d.id}?images=0&done=0&updatedAt=${encodeURIComponent(d.updatedAt)}`;
  assert.equal((await S.api.del(url)).statusCode, 409);
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.equal(fs.readFileSync(path.join(outside, 'draft-1.md'), 'utf8'), 'outside');
});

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
  const reviewed = `${confirm}&updatedAt=${encodeURIComponent(current.updatedAt)}`;
  assert.equal((await S.api.del(reviewed)).statusCode, 409);
  const fresh = await S.api.del(`${reviewed}&profileVersion=${current.profileVersion}`);
  assert.equal(fresh.statusCode, 200, fresh.body);
  assert.ok(!fs.existsSync(S.draftDir(d.id)));
});
