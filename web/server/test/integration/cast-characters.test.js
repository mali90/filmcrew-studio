// Character profiles: CRUD, reference linking (filename-prefix renames), voice re-keying, and
// starring a cast in a run. All cast roots are isolated tmp dirs — the real repo's profiles/,
// elements/ and voices/ are never touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const HOST_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const { buildApp } = await import('../../app.js');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kva-cast-'));
const dirs = {
  runs: path.join(tmpRoot, 'runs'),
  out: path.join(tmpRoot, 'out'),
  profiles: path.join(tmpRoot, 'profiles'),
  elements: path.join(tmpRoot, 'elements'),
  voices: path.join(tmpRoot, 'voices'),
};
const FAKE = path.join(HOST_ROOT, 'test/helpers/fake-llm.mjs');
fs.chmodSync(FAKE, 0o755);

// While `holdMints` is set, a queued voice mint starts a harmless sleeper instead of mint-voice.js, so
// a cancel can be aimed at a job that is reliably still queued (or running) — and nothing is minted.
let holdMints = false;
const spawnCli = (script, args, { env, cwd } = {}) => (holdMints && script.endsWith('mint-voice.js')
  ? spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
  : spawn(process.execPath, [script, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] }));

const createApp = () => buildApp({
  root: HOST_ROOT,
  runsDir: dirs.runs,
  outDir: dirs.out,
  profilesDir: dirs.profiles,
  elementsRoot: dirs.elements,
  voicesFile: path.join(dirs.voices, 'voices.json'),
  childEnv: {
    PATH: process.env.PATH, HOME: process.env.HOME,
    LLM_PROVIDER: 'claude', LLM_TRANSPORT: 'cli', LLM_CLI_BIN: FAKE, LLM_MODEL: 'fake',
  },
  spawnCli,
});

const app = await createApp();
test.after(async () => { await app.close(); fs.rmSync(tmpRoot, { recursive: true, force: true }); });

const get = (url) => app.inject({ method: 'GET', url });
const post = (url, payload) => app.inject({ method: 'POST', url, payload });
const put = (url, payload) => app.inject({ method: 'PUT', url, payload });
const del = (url) => app.inject({ method: 'DELETE', url });

// tiny valid PNG for uploads
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const uploadRef = async (filename, character) => {
  const boundary = '----kvatest';
  const parts = [];
  if (character) parts.push(`--${boundary}\r\ncontent-disposition: form-data; name="character"\r\n\r\n${character}\r\n`);
  parts.push(`--${boundary}\r\ncontent-disposition: form-data; name="file"; filename="${filename}"\r\ncontent-type: image/png\r\n\r\n`);
  const body = Buffer.concat([Buffer.from(parts.join('')), PNG, Buffer.from(`\r\n--${boundary}--\r\n`)]);
  return app.inject({ method: 'POST', url: '/api/cast/references', payload: body, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } });
};

test('profile CRUD: create → read (character-first view) → update → duplicate 409 → bad name 400', async () => {
  const created = await post('/api/cast/profiles', { name: 'The Keeper', description: 'Calm, wry, weathered.' });
  assert.equal(created.statusCode, 201, created.body);
  assert.equal(created.json().slug, 'the-keeper');
  assert.ok(fs.existsSync(path.join(dirs.profiles, 'the-keeper.md')), 'the same artifact a CLI user would make');

  let chars = (await get('/api/cast/characters')).json().characters;
  assert.equal(chars.length, 1);
  assert.equal(chars[0].name, 'The Keeper');
  assert.deepEqual(chars[0].refs, []);
  assert.equal(chars[0].voice, null);

  const updated = await put('/api/cast/profiles/the-keeper', { description: 'Now with a limp.' });
  assert.equal(updated.statusCode, 200);
  chars = (await get('/api/cast/characters')).json().characters;
  assert.match(chars[0].description, /Now with a limp/);
  assert.equal(chars[0].name, 'The Keeper', 'display name survives a description-only update');

  assert.equal((await post('/api/cast/profiles', { name: 'the keeper' })).statusCode, 409, 'slug-insensitive uniqueness');
  assert.equal((await post('/api/cast/profiles', { name: '../evil' })).statusCode, 400);
  assert.equal((await post('/api/cast/profiles', { name: '' })).statusCode, 400);
});

test('references: character upload auto-names <slug>-NN, assign/unassign rename on disk', async () => {
  const up = await uploadRef('face.png', 'The Keeper');
  assert.equal(up.statusCode, 201, up.body);
  assert.equal(up.json().added, 'the-keeper-01.png');

  let view = (await get('/api/cast/characters')).json();
  assert.equal(view.characters[0].refs.length, 1);
  assert.equal(view.characters[0].refs[0].id, 'the-keeper-01');
  assert.match(view.characters[0].refs[0].url, /^\/api\/media\/elements\/references\//);
  assert.equal(view.unassigned.references.length, 0);

  // a plain upload lands unassigned; assigning renames it into the character's prefix
  assert.equal((await uploadRef('harbor.png')).statusCode, 201);
  view = (await get('/api/cast/characters')).json();
  assert.equal(view.unassigned.references.length, 1);
  const assign = await post('/api/cast/references/harbor/assign', { character: 'the-keeper' });
  assert.equal(assign.statusCode, 200, assign.body);
  assert.equal(assign.json().id, 'the-keeper-harbor');
  assert.ok(fs.existsSync(path.join(dirs.elements, 'references', 'the-keeper-harbor.png')));

  // unassign strips the prefix again
  const unassign = await post('/api/cast/references/the-keeper-harbor/assign', {});
  assert.equal(unassign.json().id, 'harbor');
  view = (await get('/api/cast/characters')).json();
  assert.equal(view.characters[0].refs.length, 1);
  assert.equal(view.unassigned.references.length, 1);

  assert.equal((await post('/api/cast/references/harbor/assign', { character: 'nobody' })).statusCode, 404);
});

test('voices: re-keying links a minted voice to a character without ever destroying the paid id', async () => {
  fs.mkdirSync(dirs.voices, { recursive: true });
  fs.writeFileSync(path.join(dirs.voices, 'voices.json'), JSON.stringify({
    oldvoice: { name: 'oldvoice', voice_id: 'v_123', ref_clip: null, minted_at: 'then' },
    spare: { name: 'spare', voice_id: 'v_456', ref_clip: null, minted_at: 'then' },
  }));

  const linked = await post('/api/cast/voices/oldvoice/assign', { character: 'The Keeper' });
  assert.equal(linked.statusCode, 200, linked.body);
  assert.equal(linked.json().key, 'the-keeper');

  let view = (await get('/api/cast/characters')).json();
  assert.equal(view.characters[0].voice.voiceId, 'v_123');
  assert.equal(view.characters[0].voice.name, 'The Keeper');
  assert.equal(view.unassigned.voices.length, 1);

  // a second voice cannot silently replace the first (it cost money)
  assert.equal((await post('/api/cast/voices/spare/assign', { character: 'The Keeper' })).statusCode, 409);

  // unlink keeps the entry under an unassigned key
  const unlinked = await post('/api/cast/voices/the-keeper/assign', {});
  assert.match(unlinked.json().key, /^unassigned-/);
  view = (await get('/api/cast/characters')).json();
  assert.equal(view.characters[0].voice, null);
  assert.equal(view.unassigned.voices.length, 2);
  const map = JSON.parse(fs.readFileSync(path.join(dirs.voices, 'voices.json'), 'utf8'));
  assert.ok(Object.values(map).some((v) => v.voice_id === 'v_123'), 'the paid voice id survives');
});

test('starring a cast: the run records it and the engine filters to those profiles', async () => {
  const res = await post('/api/runs', { idea: 'the keeper at dusk', backend: 'kling', aspect: '9:16', durationS: null, cast: ['the-keeper'] });
  assert.equal(res.statusCode, 201, res.body);
  const { runId } = res.json();

  for (let t = 0; ; t += 150) {
    const run = (await get(`/api/runs/${runId}`)).json().run;
    if (run.status === 'plan-ready') break;
    if (run.status === 'attention') assert.fail(`plan failed: ${JSON.stringify(run.error)}`);
    if (t > 60000) assert.fail(`timeout (last: ${run.status})`);
    await sleep(150);
  }
  const run = (await get(`/api/runs/${runId}`)).json().run;
  assert.deepEqual(run.manifest.cast, ['the-keeper']);
  assert.deepEqual(run.spec.cast, ['the-keeper'], 'the engine stamped the starred cast onto the spec');
});

test('starring an unknown character is a 400 BEFORE any engine spend', async () => {
  const res = await post('/api/runs', { idea: 'x', backend: 'kling', aspect: '9:16', durationS: null, cast: ['nobody'] });
  assert.equal(res.statusCode, 400);
  assert.match(res.json().hint, /Cast page/);
});

test('deleting a character unlinks its assets by default (they move to Unassigned)', async () => {
  const before = (await get('/api/cast/characters')).json();
  const refCount = before.characters[0].refs.length;
  assert.ok(refCount >= 1);

  const res = await del('/api/cast/profiles/the-keeper');
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().refsDeleted, 0);

  const after = (await get('/api/cast/characters')).json();
  assert.equal(after.characters.length, 0);
  assert.ok(after.unassigned.references.length >= refCount, 'refs survive into the pool');
});

// Two characters whose slugs PREFIX one another (ann / ann-marie; jack / jack-jr in a real cast).
// Asked one name at a time, "ann-marie-01" belongs to both — the junior's face shows up on the
// senior's card, and the engine, which shares this rule, attaches it to a PAID render as the senior.
test('a character never borrows the references of another whose slug it prefixes', async () => {
  assert.equal((await post('/api/cast/profiles', { name: 'Ann' })).statusCode, 201);
  assert.equal((await post('/api/cast/profiles', { name: 'Ann Marie' })).statusCode, 201);
  assert.equal((await uploadRef('face.png', 'Ann')).json().added, 'ann-01.png');
  assert.equal((await uploadRef('face.png', 'Ann Marie')).json().added, 'ann-marie-01.png');

  const view = (await get('/api/cast/characters')).json();
  const refIds = (s) => view.characters.find((c) => c.slug === s).refs.map((r) => r.id);
  assert.deepEqual(refIds('ann'), ['ann-01'], 'the longest matching slug owns the file');
  assert.deepEqual(refIds('ann-marie'), ['ann-marie-01']);
  assert.ok(!view.unassigned.references.some((r) => r.id.startsWith('ann')), 'both are claimed, once each');

  // Re-linking reads the old owner by the same rule: "ann-marie-01" is Ann Marie's, so it is her
  // prefix that comes off — not "ann"'s, which would have made Ann's file out of "marie-01".
  const moved = await post('/api/cast/references/ann-marie-01/assign', { character: 'ann' });
  assert.equal(moved.json().id, 'ann-01-2', 'stripped to "01", re-prefixed for Ann, de-duped against ann-01');
  assert.equal((await post('/api/cast/references/ann-01-2/assign', { character: 'ann-marie' })).json().id, 'ann-marie-01-2');
  assert.equal((await get('/api/cast/characters')).json().characters.find((c) => c.slug === 'ann').refs.length, 1,
    'the round trip left Ann exactly what she started with');

  // …and so does a delete that takes its references with it.
  assert.equal((await del('/api/cast/profiles/ann?deleteRefs=1')).json().refsDeleted, 1, 'only Ann\'s own file');
  assert.ok(fs.existsSync(path.join(dirs.elements, 'references', 'ann-marie-01-2.png')), 'the other character keeps hers');
  await del('/api/cast/profiles/ann-marie?deleteRefs=1');
});

test('a description that already starts with the heading never doubles it (editor regression)', async () => {
  const created = await post('/api/cast/profiles', { name: 'Echo', description: '# Echo\n\nSpeaks twice.' });
  assert.equal(created.statusCode, 201);
  let content = fs.readFileSync(path.join(dirs.profiles, 'echo.md'), 'utf8');
  assert.equal((content.match(/^# Echo$/gm) ?? []).length, 1, `create doubled the heading:\n${content}`);

  // saving from the editor used to grow one heading per save — PUT must be idempotent
  await put('/api/cast/profiles/echo', { description: '# Echo\n\nSpeaks once now.' });
  await put('/api/cast/profiles/echo', { description: (await get('/api/cast/characters')).json().characters.find((c) => c.slug === 'echo').description });
  content = fs.readFileSync(path.join(dirs.profiles, 'echo.md'), 'utf8');
  assert.equal((content.match(/^# Echo$/gm) ?? []).length, 1, `PUT doubled the heading:\n${content}`);
  await del('/api/cast/profiles/echo');
});

test('validate-llm (cli transport) pings with the CHILD env — valid at setup means valid at run time', async () => {
  // the harness routes the child env to the fake CLI; if validate used the server process env it
  // would try the real `claude` binary instead and this would not deterministically succeed
  const res = await post('/api/setup/validate-llm', { provider: 'claude', transport: 'cli' });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(res.json(), { ok: true });
});

test('voice staging: a selected clip is SAVED with the character before any minting', async () => {
  await post('/api/cast/profiles', { name: 'Stager' });
  const boundary = '----kvastage';
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\ncontent-disposition: form-data; name="character"\r\n\r\nStager\r\n`),
    Buffer.from(`--${boundary}\r\ncontent-disposition: form-data; name="clip"; filename="take.mp3"\r\ncontent-type: audio/mpeg\r\n\r\nFAKE-MP3\r\n--${boundary}--\r\n`),
  ]);
  const res = await app.inject({ method: 'POST', url: '/api/cast/voices/stage', payload: body, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } });
  assert.equal(res.statusCode, 201, res.body);
  assert.equal(res.json().key, 'stager');
  assert.equal(res.json().clipName, 'stager.mp3');
  assert.ok(fs.existsSync(path.join(dirs.voices, 'stager.mp3')), 'the clip survives on disk');

  // the character now shows a staged voice: no paid id yet, but lip-sync ready (clip exists)
  const view = (await get('/api/cast/characters')).json();
  const stager = view.characters.find((c) => c.slug === 'stager');
  assert.equal(stager.voice.voiceId, null);
  assert.equal(stager.voice.refClipAvailable, true);
  assert.equal(stager.voice.clipName, 'stager.mp3');

  // mint-from-staged: a JSON POST (no re-upload) queues the paid mint using the saved clip
  holdMints = true; // the mint child is a sleeper, so the cancel below always finds it
  try {
    const mint = await post('/api/cast/voices', { name: 'Stager' });
    assert.equal(mint.statusCode, 202, mint.body);
    assert.ok(mint.json().queued);
    // don't let the mint child run on — through the generic queue route (a mint is not a run, so the
    // run-scoped cancel route has always 404'd here)
    const qid = mint.json().queued.id;
    const cancel = await post(`/api/queue/${qid}/cancel`, {});
    assert.equal(cancel.statusCode, 200, cancel.body);
    assert.ok(['queued', 'active'].includes(cancel.json().cancelled), `the manager's own answer: ${cancel.body}`);
    assert.equal(cancel.json().jobId, qid);
    assert.match(cancel.json().runId, /^voice-Stager:/);
    await waitUntil(() => !queued().some((j) => j.id === qid), 'the mint to leave the queue');
    assert.equal((await post(`/api/queue/${qid}/cancel`, {})).statusCode, 404, 'a second cancel finds nothing to cancel');
  } finally { holdMints = false; }

  // and minting from nothing is a clean 400
  await del('/api/cast/profiles/stager');
  const none = await post('/api/cast/voices', { name: 'Nobody' });
  assert.equal(none.statusCode, 400);
  assert.match(none.json().hint, /saved before minting/);
});

test('a bundled voice clip in the voices dir (no voices.json entry) shows as a STAGED voice — the sample cast', async () => {
  await post('/api/cast/profiles', { name: 'Wren' });
  fs.mkdirSync(dirs.voices, { recursive: true });
  fs.writeFileSync(path.join(dirs.voices, 'wren.mp3'), 'FAKE-MP3'); // the shipped sample clip, NOT in voices.json
  const wren = (await get('/api/cast/characters')).json().characters.find((c) => c.slug === 'wren');
  assert.ok(wren, 'the Wren character is listed');
  assert.equal(wren.voice.voiceId, null, 'staged, not minted');
  assert.equal(wren.voice.refClipAvailable, true, "the shipped clip is recognized as Wren's voice");
  const vf = path.join(dirs.voices, 'voices.json');
  const map = fs.existsSync(vf) ? JSON.parse(fs.readFileSync(vf, 'utf8')) : {};
  assert.equal(map.wren, undefined, 'the synthetic entry is read-only — never written into the account voices.json');
  fs.rmSync(path.join(dirs.voices, 'wren.mp3'));
  await del('/api/cast/profiles/wren');
});

test('a character holds at most 7 reference images (Kling per-job cap) — upload and assign both refuse the 8th', async () => {
  await post('/api/cast/profiles', { name: 'Crowd' });
  for (let i = 0; i < 7; i++) {
    const r = await uploadRef(`shot${i}.png`, 'Crowd');
    assert.equal(r.statusCode, 201, r.body);
  }
  const eighth = await uploadRef('extra.png', 'Crowd');
  assert.equal(eighth.statusCode, 400);
  assert.match(eighth.json().hint, /at most 7 per job/);

  // linking an existing unassigned ref hits the same ceiling
  assert.equal((await uploadRef('loose.png')).statusCode, 201);
  const assign = await post('/api/cast/references/loose/assign', { character: 'crowd' });
  assert.equal(assign.statusCode, 400);
  assert.match(assign.json().hint, /unlink one first/);

  await del('/api/cast/profiles/crowd?deleteRefs=1');
  await post('/api/cast/references/loose/assign', {}).catch(() => {});
});

// ── leg A2: the generic queue cancel, and the cast studio's side of a character ──
/** Queue a (held) mint for `name` from an uploaded clip — the multipart form of POST /api/cast/voices. */
async function mintVoice(name, target = app) {
  const boundary = '----kvamint';
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\ncontent-disposition: form-data; name="name"\r\n\r\n${name}\r\n`),
    Buffer.from(`--${boundary}\r\ncontent-disposition: form-data; name="clip"; filename="take.mp3"\r\ncontent-type: audio/mpeg\r\n\r\nFAKE-MP3\r\n--${boundary}--\r\n`),
  ]);
  return target.inject({ method: 'POST', url: '/api/cast/voices', payload: body, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } });
}
const queued = () => {
  const q = app.ctx.mgr.snapshot();
  return [...q.active, ...q.queued];
};

test('POST /api/queue/:queueId/cancel cancels a voice mint by its queue id or its exact run id — queued or running — and 404s anything it does not know', async () => {
  holdMints = true;
  try {
    const first = await mintVoice('Alpha');
    const second = await mintVoice('Beta');
    const third = await mintVoice('Gamma');
    for (const r of [first, second, third]) assert.equal(r.statusCode, 202, r.body);
    await sleep(50);
    assert.ok(queued().some((j) => j.id === first.json().queued.id), 'the first mint holds the spend lane');

    // a QUEUED mint, by queue id: removed, and it never starts
    const byId = await post(`/api/queue/${second.json().queued.id}/cancel`, {});
    assert.equal(byId.statusCode, 200, byId.body);
    assert.ok(byId.json().cancelled);
    assert.ok(!queued().some((j) => j.id === second.json().queued.id), 'gone from the queue');

    // a QUEUED mint, by its exact run id
    const gamma = queued().find((j) => j.id === third.json().queued.id).runId;
    const byRun = await post(`/api/queue/${encodeURIComponent(gamma)}/cancel`, {});
    assert.equal(byRun.statusCode, 200, byRun.body);
    assert.ok(byRun.json().cancelled);
    assert.ok(!queued().some((j) => j.runId === gamma));

    // the RUNNING mint, by queue id: its child is stopped
    const active = await post(`/api/queue/${first.json().queued.id}/cancel`, {});
    assert.equal(active.statusCode, 200, active.body);
    assert.ok(active.json().cancelled);
    await waitUntil(() => !queued().some((j) => j.id === first.json().queued.id), 'the running mint to stop');

    for (const id of ['j999999', 'voice-Nobody', 'voice-Alpha', encodeURIComponent('cast:20261212-100000-a3f9/b001'), '..%2f..']) {
      const r = await post(`/api/queue/${id}/cancel`, {});
      assert.equal(r.statusCode, 404, `${id} → ${r.statusCode} ${r.body}`);
    }
    const map = fs.existsSync(path.join(dirs.voices, 'voices.json')) ? JSON.parse(fs.readFileSync(path.join(dirs.voices, 'voices.json'), 'utf8')) : {};
    for (const k of ['alpha', 'beta', 'gamma']) assert.ok(!map[k]?.voice_id, `${k}: nothing was minted`);
  } finally { holdMints = false; }
});

async function waitUntil(fn, what, timeoutMs = 10000) {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > timeoutMs) assert.fail(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

test('a stale voice cancel cannot stop the next server’s first mint for the same person', async () => {
  holdMints = true;
  const start = async (server) => {
    const response = await mintVoice('Echo', server);
    assert.equal(response.statusCode, 202, response.body);
    const { active, queued } = server.ctx.mgr.snapshot();
    return [...active, ...queued].find((j) => j.id === response.json().queued.id);
  };
  const first = await createApp();
  const next = await createApp();
  try {
    const old = await start(first);
    await first.close();
    const current = await start(next);
    assert.equal(current.id, old.id, 'the queue number was reused');
    const cancel = (runId) => next.inject({ method: 'POST', url: `/api/queue/${old.id}/cancel`, payload: { runId } });
    assert.equal((await cancel(old.runId)).statusCode, 404);
    assert.equal((await cancel(current.runId)).statusCode, 200);
  } finally {
    holdMints = false;
    await Promise.all([first.close(), next.close()]);
  }
});

test('POST /api/queue/:queueId/cancel with {runId}: the job with that queue id, if it is that run\'s — of two mints for one character the one that was meant; anything else is a 404 that cancels NOTHING', async () => {
  holdMints = true;
  try {
    const ids = [];
    for (let n = 0; n < 2; n += 1) ids.push((await mintVoice('Echo')).json().queued.id);
    await sleep(50);
    const [running, waiting] = ids;
    const [first, second] = ids.map((id) => queued().find((j) => j.id === id).runId);
    const cancel = (id, runId) => post(`/api/queue/${id}/cancel`, { runId });
    for (const [id, runId] of [[waiting, first], [running, second], [waiting, 'voice-Other'], [running, 'voice-Other'], ['voice-Echo', 'voice-Echo'], ['j999999', 'voice-Echo']]) {
      const r = await cancel(id, runId);
      assert.equal(r.statusCode, 404, `${id} of ${runId} → ${r.statusCode} ${r.body}`);
    }
    assert.deepEqual(queued().map((j) => j.id), ids, 'both are there');
    const r = await cancel(waiting, second);
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().jobId, waiting);
    assert.deepEqual(queued().map((j) => j.id), [running], 'and the one that runs goes on');
    assert.equal((await cancel(running, first)).statusCode, 200);
    await waitUntil(() => !queued().length, 'the running mint to stop');
  } finally { holdMints = false; }
});

test('POST /api/queue/:queueId/cancel takes no other body — a cancel sent with options is a 400 that cancels NOTHING', async () => {
  holdMints = true;
  try {
    const mint = await mintVoice('Delta');
    assert.equal(mint.statusCode, 202, mint.body);
    const qid = mint.json().queued.id;
    await sleep(50);
    for (const payload of [{ force: true }, ['all'], { runId: 'voice-Delta', force: true }, { runId: 7 }]) {
      const r = await app.inject({ method: 'POST', url: `/api/queue/${qid}/cancel`, payload });
      assert.equal(r.statusCode, 400, `${JSON.stringify(payload)} → ${r.statusCode} ${r.body}`);
      assert.ok(queued().some((j) => j.id === qid), `${JSON.stringify(payload)}: the job is untouched`);
    }
    // the control: the same cancel, empty, goes through
    const ok = await post(`/api/queue/${qid}/cancel`, {});
    assert.equal(ok.statusCode, 200, ok.body);
    await waitUntil(() => !queued().some((j) => j.id === qid), 'the mint to leave the queue');
  } finally { holdMints = false; }
});

test('deleting a character also removes its studio character file and the drafts it was SAVED from — never an open draft, another character\'s, or anything a draftIds entry points outside the studio', async () => {
  const cd = await import(path.join(HOST_ROOT, 'src/lib/cast-draft.js'));
  const studio = path.join(dirs.elements, 'studio'); // buildApp's default castStudioDir
  const chars = path.join(studio, 'characters');
  const make = async (name, status, slug) => {
    const { draft, draftDir } = await cd.createDraft(studio, { kind: 'scratch', brief: { name, description: 'x', look: '', style: '3d-animated' }, model: 'gpt-image-2.6-sunburst@fal' });
    if (status !== 'open') {
      await cd.writeDraft(draftDir, { ...draft, status, commit: { slug, name, mode: 'create', files: [], profileFile: null, startedAt: draft.createdAt, committedAt: draft.createdAt } });
    }
    return { id: draft.id, dir: draftDir };
  };
  const saved = await make('Dora', 'committed', 'dora');
  const savedAgain = await make('Dora', 'committed', 'dora');
  const stillOpen = await make('Dora', 'open');
  const otherSaved = await make('Eli', 'committed', 'eli');
  fs.mkdirSync(chars, { recursive: true });
  const outsideVictim = path.join(dirs.profiles, 'victim.md');
  fs.writeFileSync(outsideVictim, '# Victim\n');
  fs.writeFileSync(path.join(chars, 'dora.json'), JSON.stringify({
    v: 1, slug: 'dora', name: 'Dora', refs: [],
    draftIds: [saved.id, savedAgain.id, stillOpen.id, '../../../profiles', '..', otherSaved.id],
  }));
  fs.writeFileSync(path.join(chars, 'eli.json'), JSON.stringify({ v: 1, slug: 'eli', name: 'Eli', refs: [], draftIds: [otherSaved.id] }));
  assert.equal((await post('/api/cast/profiles', { name: 'Dora' })).statusCode, 201);
  assert.equal((await post('/api/cast/profiles', { name: 'Eli' })).statusCode, 201);

  const res = await del('/api/cast/profiles/dora?draftImages=0'); // its drafts hold no image: 0 to confirm
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().draftsDeleted, 2, 'the two drafts Dora was saved from');
  assert.ok(!fs.existsSync(path.join(chars, 'dora.json')), 'the studio history file goes with the character');
  assert.ok(!fs.existsSync(saved.dir) && !fs.existsSync(savedAgain.dir), 'the drafts Dora was saved from go too');
  assert.ok(fs.existsSync(path.join(stillOpen.dir, 'draft.json')), 'an OPEN draft is never deleted with a character');
  assert.ok(fs.existsSync(path.join(otherSaved.dir, 'draft.json')), 'a draft another character was saved from is never deleted (its commit names eli)');
  assert.ok(fs.existsSync(path.join(chars, 'eli.json')), 'another character\'s studio file is untouched');
  assert.ok(fs.existsSync(outsideVictim), 'a draftIds entry that walks out of the studio is never followed');
  assert.ok(fs.existsSync(path.join(dirs.profiles, 'eli.md')));

  // Eli's own delete takes Eli's saved draft (the earlier delete of the-keeper, who has no studio file
  // at all, already showed a character made by hand deletes exactly as before)
  const eli = await del('/api/cast/profiles/eli?draftImages=0');
  assert.equal(eli.statusCode, 200, eli.body);
  assert.ok(!fs.existsSync(otherSaved.dir) && !fs.existsSync(path.join(chars, 'eli.json')));
  assert.ok(fs.existsSync(path.join(stillOpen.dir, 'draft.json')), 'the open draft outlives both characters');
  fs.rmSync(outsideVictim, { force: true });
});

test('a saved draft a terminal command holds, or one with a batch still pending, makes the character delete a 409 — and NOTHING is deleted', async () => {
  const cd = await import(path.join(HOST_ROOT, 'src/lib/cast-draft.js'));
  const studio = path.join(dirs.elements, 'studio');
  const chars = path.join(studio, 'characters');
  fs.mkdirSync(chars, { recursive: true });
  const saved = async (name, slug, extra = {}) => {
    const { draft, draftDir } = await cd.createDraft(studio, { kind: 'scratch', brief: { name, description: 'x', look: '', style: '3d-animated' }, model: 'gpt-image-2.6-sunburst@fal' });
    await cd.writeDraft(draftDir, { ...draft, status: 'committed', commit: { slug, name, mode: 'create', files: [], profileFile: null, startedAt: draft.createdAt, committedAt: draft.createdAt }, ...extra });
    fs.writeFileSync(path.join(chars, `${slug}.json`), JSON.stringify({ v: 1, slug, name, refs: [], draftIds: [draft.id] }));
    assert.equal((await post('/api/cast/profiles', { name })).statusCode, 201);
    return { id: draft.id, dir: draftDir, profile: path.join(dirs.profiles, `${slug}.md`), charFile: path.join(chars, `${slug}.json`) };
  };
  const untouched = (c, what) => {
    assert.ok(fs.existsSync(c.profile), `${what}: the profile is still there`);
    assert.ok(fs.existsSync(path.join(c.dir, 'draft.json')), `${what}: the saved draft is still there`);
    assert.ok(fs.existsSync(c.charFile), `${what}: the studio file is still there`);
  };

  // 1. A terminal command holds the saved draft's writer lock.
  const locked = await saved('Gus', 'gus');
  const lock = path.join(locked.dir, '.writer.lock');
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), command: 'cast-images' }));
  try {
    const r = await del('/api/cast/profiles/gus?deleteRefs=1&draftImages=0');
    assert.equal(r.statusCode, 409, r.body);
    assert.match(r.json().error, /already working on/);
    for (const p of new Set([tmpRoot, fs.realpathSync(tmpRoot)])) assert.ok(!r.body.includes(p), `no absolute path in the refusal: ${r.body}`);
    assert.ok(r.json().error.includes(`<studio>/drafts/${locked.id}/.writer.lock`), 'it names the lock to delete, studio-relative');
    untouched(locked, 'a held lock');
    assert.ok(fs.existsSync(path.join(lock, 'owner.json')), 'the lock is never broken');
  } finally { fs.rmSync(lock, { recursive: true, force: true }); }
  assert.equal((await del('/api/cast/profiles/gus?draftImages=0')).statusCode, 200, 'with the lock gone, it deletes');
  assert.ok(!fs.existsSync(locked.dir) && !fs.existsSync(locked.charFile));

  // 2. A "Check again" batch is still pending on the saved draft (a live process holds it).
  const busy = await saved('Hal', 'hal', {
    seq: { image: 0, batch: 1, profile: 0 },
    batches: [{ id: 'b001', kind: 'retrieve', state: 'running', pid: process.pid, model: 'gpt-image-2.6-sunburst@fal', provider: 'fal', imageIds: [], createdAt: new Date().toISOString() }],
  });
  const r2 = await del('/api/cast/profiles/hal?draftImages=0');
  assert.equal(r2.statusCode, 409, r2.body);
  assert.match(r2.json().error, /still pending/);
  untouched(busy, 'a pending batch');
  // what the delete answers once nothing is pending (as GET lists it: deleted, with its draft)
  const d = JSON.parse(fs.readFileSync(path.join(busy.dir, 'draft.json'), 'utf8'));
  await cd.writeDraft(busy.dir, { ...d, batches: [{ ...d.batches[0], state: 'done', endedAt: new Date().toISOString() }] });
  const ok = await del('/api/cast/profiles/hal?draftImages=0');
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().draftsDeleted, 1);
  assert.ok(!fs.existsSync(busy.dir) && !fs.existsSync(busy.charFile) && !fs.existsSync(busy.profile));
});

test('"new" is a reserved character name (it is the creator\'s route) — refused on create, nothing written', async () => {
  for (const name of ['new', 'New', ' NEW ']) {
    const r = await post('/api/cast/profiles', { name, description: 'x' });
    assert.equal(r.statusCode, 400, `${JSON.stringify(name)} → ${r.statusCode} ${r.body}`);
  }
  assert.ok(!fs.existsSync(path.join(dirs.profiles, 'new.md')));
});
