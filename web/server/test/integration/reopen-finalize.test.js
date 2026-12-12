// WS2-P6 — reopen after finalize, and the server-side guard that makes it necessary.
//
// TODAY'S HOLE: once a run is approved, the UI hides the spend buttons — and that is the ONLY thing
// stopping post-approval spend. A stale tab, a second browser, a curl, or a double-click that lands
// after the approve all still reach POST /render and bill the user against a run that is already
// delivered. `assertNotFinalized` closes it server-side; `POST /reopen` is the front door that
// opens it again, deliberately.
//
// The other half is that reopening must LOSE NOTHING. The delivered file stays on disk, the old
// approval stays in the manifest until a new one supersedes it, and `finals[]` keeps the history —
// which is what lets FinalCard say "your final file stays on disk either way" and mean it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const HOST_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const { startFalServer } = await import(path.join(HOST_ROOT, 'test/helpers/fal-server.js'));
const { hasFfmpeg, tinyMp4Bytes } = await import(path.join(HOST_ROOT, 'test/helpers/ffmpeg-clips.js'));
const { pending } = await import(path.join(HOST_ROOT, 'test/helpers/tdd.js'));
const { buildApp } = await import('../../app.js');

const FF = await hasFfmpeg();
const fal = await startFalServer({ videoBytes: FF ? await tinyMp4Bytes() : Buffer.from('FAKE-MP4') });

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kva-reopen-'));
const runsDir = path.join(tmpRoot, 'runs');
const outDir = path.join(tmpRoot, 'out');
const envRoot = path.join(tmpRoot, 'envroot');
fs.mkdirSync(envRoot, { recursive: true });
fs.writeFileSync(path.join(envRoot, '.env'), '# isolated\n');
const FAKE = path.join(HOST_ROOT, 'test/helpers/fake-llm.mjs');
fs.chmodSync(FAKE, 0o755);

const app = await buildApp({
  root: HOST_ROOT,
  castStudioDir: path.join(tmpRoot, 'studio'), // isolated: cast recovery writes at boot
  runsDir,
  outDir,
  envRoot,
  childEnv: {
    PATH: process.env.PATH, HOME: process.env.HOME,
    LLM_PROVIDER: 'claude', LLM_TRANSPORT: 'cli', LLM_CLI_BIN: FAKE, LLM_MODEL: 'fake',
    FAL_BASE_URL: fal.baseUrl, FAL_KEY: 'fake', FAL_UPLOAD_MODE: 'data-uri', FAL_MAX_RETRIES: '1',
    FAL_STORAGE_INITIATE_URL: `${fal.baseUrl}/storage/upload/initiate`,
    FAL_KLING_ENDPOINT: 'submit', FAL_TOPAZ_ENDPOINT: 'topaz-submit',
    FAL_SEEDANCE_ENDPOINT: 'seedance-submit', FAL_SEEDANCE_PROBE_ENDPOINT: 'seedance-probe',
    SEEDANCE_UPLOAD_MODE: 'data-uri',
    VIDEO_WIDTH: '128', VIDEO_HEIGHT: '128', VIDEO_FPS: '15', VIDEO_INTERPOLATE: 'false',
    SEGMIND_API_KEY: '', SEGMIND_BASE_URL: 'http://127.0.0.1:1',
  },
});
test.after(async () => { await app.close(); await fal.close(); fs.rmSync(tmpRoot, { recursive: true, force: true }); });

const get = (url) => app.inject({ method: 'GET', url });
const post = (url, payload) => app.inject({ method: 'POST', url, payload });
const manifestOf = (runId) => JSON.parse(fs.readFileSync(path.join(runsDir, runId, 'web.json'), 'utf8'));

async function waitForStatus(runId, statuses, timeoutMs = 120000) {
  const want = new Set([].concat(statuses));
  const t0 = Date.now();
  for (;;) {
    const run = (await get(`/api/runs/${runId}`)).json().run;
    if (want.has(run.status)) return run;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timeout waiting for ${[...want]} (last: ${run.status} err=${JSON.stringify(run.error)})`);
    await sleep(150);
  }
}
async function approvedRun(idea) {
  const { runId } = (await post('/api/runs', { idea, backend: 'kling', aspect: '9:16', durationS: null })).json();
  await waitForStatus(runId, 'plan-ready');
  await post(`/api/runs/${runId}/render`, { mode: 'full' });
  await waitForStatus(runId, 'review');
  const r = await post(`/api/runs/${runId}/approve`, { upscale: false });
  assert.equal(r.statusCode, 200, r.body);
  await waitForStatus(runId, ['complete', 'review']);
  return runId;
}

const FF_SKIP = FF ? null : 'ffmpeg not installed';
let PENDING = { skip: FF_SKIP };
if (FF) {
  // One full approve, once, as a preflight: it names a missing guard ONCE at load instead of
  // letting every spec below rediscover it. It is deliberately NOT wrapped in a try/catch any
  // more — swallowing the error here is what let a regressed guard (render answering 202 again)
  // silently park the whole file, so the one test that would have caught it never ran.
  const probe = await approvedRun('an arming probe for the reopen guard');
  const probeStatus = (await post(`/api/runs/${probe}/render`, { mode: 'full' })).statusCode;
  PENDING = pending(probeStatus === 409, `WS2-P6: POST /render on a finalized run answered ${probeStatus}, want 409 (assertNotFinalized)`);
}

// ── The guard ───────────────────────────────────────────────────────────────────────────────────

test('every spending action 409s on a finalized run — the UI is no longer the only lock', PENDING, async () => {
  const runId = await approvedRun('a keeper closing the light for the last time');
  const submitsBefore = fal.requests.filter((q) => q.method === 'POST').length;
  const specBefore = fs.readFileSync(path.join(runsDir, runId, 'spec.json'), 'utf8');

  for (const [url, payload] of [
    [`/api/runs/${runId}/render`, { mode: 'full' }],
    [`/api/runs/${runId}/revise`, { feedback: 'warmer ending', scope: 'all' }],
    [`/api/runs/${runId}/rerender-job`, { jobId: 'K1' }],
    [`/api/runs/${runId}/assemble`, {}],
    // Approving again is a spending action too — it is the one that bills Topaz a second time for
    // a master already delivered.
    [`/api/runs/${runId}/approve`, { upscale: true }],
    // Replanning is the same class of action as revising, and strictly worse on a delivered run: a
    // full engine pass (LLM spend) that REWRITES spec.json under a file the user already has, which
    // would desynchronise the prompt views, the lineage and the finals history from that file.
    [`/api/runs/${runId}/plan`, {}],
  ]) {
    const r = await post(url, payload);
    assert.equal(r.statusCode, 409, `${url} must refuse work on a delivered run (got ${r.statusCode})`);
    assert.match(r.body, /reopen/i, 'the message must name the way forward, not just say no');
  }
  await sleep(300); // any child that slipped past the guard would have submitted by now
  assert.equal(fal.requests.filter((q) => q.method === 'POST').length, submitsBefore,
    'a refused action must cost exactly nothing — not one job was submitted');
  assert.equal(fs.readFileSync(path.join(runsDir, runId, 'spec.json'), 'utf8'), specBefore,
    'and the plan behind the delivered file is byte-for-byte where it was');
});

test('the guard is on the SERVICE, so a stale tab cannot spend by racing the UI', PENDING, async () => {
  const runId = await approvedRun('a second keeper, a second light');
  const [a, b] = await Promise.all([
    post(`/api/runs/${runId}/render`, { mode: 'full' }),
    post(`/api/runs/${runId}/render`, { mode: 'full' }),
  ]);
  assert.equal(a.statusCode, 409);
  assert.equal(b.statusCode, 409);
});

// ── Reopen ──────────────────────────────────────────────────────────────────────────────────────

test('approve → render 409 → reopen → render 202 (the plan\'s verification case, end to end)', PENDING, async () => {
  const runId = await approvedRun('the lamp goes dark at dawn');
  assert.equal((await post(`/api/runs/${runId}/render`, { mode: 'full' })).statusCode, 409);

  const re = await post(`/api/runs/${runId}/reopen`, {});
  assert.equal(re.statusCode, 200, re.body);

  const m = manifestOf(runId);
  assert.ok(m.reopenedAt, 'the manifest records WHEN it was reopened — that timestamp is what "complete" compares against');
  assert.ok(m.approved, 'the previous approval is KEPT until a new one supersedes it');
  assert.ok(Array.isArray(m.finals) && m.finals.length >= 1, 'the delivered file is in the history');
  // `final` is the delivered file, named exactly as `approved.final` names it
  assert.ok(fs.existsSync(m.finals[0].final ?? m.approved.final), 'the final mp4 is still on disk — nothing was deleted');

  const again = await post(`/api/runs/${runId}/render`, { mode: 'full' });
  assert.ok([200, 202].includes(again.statusCode), `a reopened run renders again (got ${again.statusCode})`);
  await waitForStatus(runId, ['review', 'error']);
});

test('a reopened run is NOT complete until it is approved again', PENDING, async () => {
  const runId = await approvedRun('a third keeper');
  assert.equal((await get(`/api/runs/${runId}`)).json().run.status, 'complete');

  await post(`/api/runs/${runId}/reopen`, {});
  const reopened = (await get(`/api/runs/${runId}`)).json().run;
  assert.notEqual(reopened.status, 'complete', 'approved.at is older than reopenedAt — the run is open again');

  await post(`/api/runs/${runId}/render`, { mode: 'full' });
  await waitForStatus(runId, 'review');
  assert.equal((await post(`/api/runs/${runId}/approve`, { upscale: false })).statusCode, 200);
  await waitForStatus(runId, 'complete');

  const m = manifestOf(runId);
  assert.ok(new Date(m.approved.at) > new Date(m.reopenedAt), 'complete iff approved.at > reopenedAt');
  assert.equal(m.finals.length, 2, 'both deliveries are on record');
  assert.notEqual(m.finals[0].final, m.finals[1].final, 'the second approval writes a NEW file, never over the first');
  for (const f of m.finals) assert.ok(fs.existsSync(f.final), `${f.final} still on disk`);
  assert.equal(m.finals[0].replacedBy, m.finals[1].id, 'the superseded delivery says what replaced it');
});

// The approve route was the hole in the guard: free or not, a second approval of a master already
// delivered appends a duplicate `finals` entry and stamps the genuine prior delivery `replacedBy`
// something that replaced nothing. A stale tab reloading, or a retried POST, is all it takes.
test('approving twice needs a reopen in between — the delivery history never duplicates itself', PENDING, async () => {
  const runId = await approvedRun('a fifth keeper, asked twice for the same light');
  const before = manifestOf(runId);

  const again = await post(`/api/runs/${runId}/approve`, { upscale: false });
  assert.equal(again.statusCode, 409, `a delivered run re-approved must refuse (got ${again.statusCode}: ${again.body})`);
  assert.match(again.json().hint, /reopen/i, 'and name the way forward');

  const after = manifestOf(runId);
  assert.equal(after.finals.length, before.finals.length, 'the refused approval wrote no delivery');
  assert.equal(after.finals.at(-1).replacedBy ?? null, null, 'and never marked the real one superseded');
  assert.deepEqual(after.approved, before.approved, '`approved` is byte-for-byte where it was');

  // …and the deliberate path still works: reopening is what makes a second delivery legitimate,
  // and it lands as exactly ONE more entry.
  assert.equal((await post(`/api/runs/${runId}/reopen`, {})).statusCode, 200);
  assert.equal((await post(`/api/runs/${runId}/approve`, { upscale: false })).statusCode, 200);
  const redelivered = manifestOf(runId);
  assert.equal(redelivered.finals.length, before.finals.length + 1, 'one reopen, one more delivery');
  assert.equal(redelivered.finals.at(-2).replacedBy, redelivered.finals.at(-1).id, 'and the old one says what replaced it');
  assert.equal((await get(`/api/runs/${runId}`)).json().run.status, 'complete');

  // …and to a file of its OWN. Nothing was re-rendered and nothing was upscaled, so the master is
  // still the file already on the user's disk — recording that path again would list ONE mp4 as two
  // finals, with both "Earlier finals" links downloading the same bytes, under a card that promises
  // the earlier final stays put and "approving again writes a new final beside it".
  const [old, fresh] = redelivered.finals.slice(-2);
  assert.notEqual(fresh.final, old.final, 'a second delivery is a second FILE, not the same path twice');
  for (const f of redelivered.finals) assert.ok(fs.existsSync(f.final), `${f.final} is missing from disk`);
  assert.equal(Buffer.compare(fs.readFileSync(fresh.final), fs.readFileSync(old.final)), 0,
    'nothing was re-rendered, so the new file is the same cut byte for byte');
  assert.equal((await get(`/api/runs/${runId}`)).json().run.finalFsPath, fresh.final);
});

// A delivery record describes the FILE that went out, not the button that sent it. An upscale
// rewrites the take's render.json with the HD master it delivered, so after a reopen the run's
// latest master IS that upscaled file — and a plain "Replace final" copies it byte for byte. Filing
// that copy as `upscaled: false` makes the Final card's "Upscaled" row and the delivery history
// call a 1080p Topaz master a plain cut, about a file the user can play.
test('a plain redelivery of an upscaled master still records the file as upscaled', PENDING, async () => {
  const { runId } = (await post('/api/runs', { idea: 'a keeper worth upscaling twice', backend: 'kling', aspect: '9:16', durationS: null })).json();
  await waitForStatus(runId, 'plan-ready');
  await post(`/api/runs/${runId}/render`, { mode: 'full' });
  await waitForStatus(runId, 'review');
  assert.equal((await post(`/api/runs/${runId}/approve`, { upscale: true })).statusCode, 202);
  assert.equal((await waitForStatus(runId, ['complete', 'error'])).status, 'complete');
  const upscaledFinal = manifestOf(runId).approved;
  assert.equal(upscaledFinal.upscaled, true, 'the paid delivery is on record as upscaled');

  assert.equal((await post(`/api/runs/${runId}/reopen`, {})).statusCode, 200);
  assert.equal((await post(`/api/runs/${runId}/approve`, { upscale: false })).statusCode, 200);

  const m = manifestOf(runId);
  const fresh = m.finals.at(-1);
  assert.equal(Buffer.compare(fs.readFileSync(fresh.final), fs.readFileSync(upscaledFinal.final)), 0,
    'nothing was re-rendered and nothing was upscaled again — this IS the upscaled master, copied');
  assert.equal(fresh.upscaled, true, 'so the record says upscaled: the approval ran no Topaz, but the file went through one');
  assert.equal(m.approved.upscaled, true, 'and the card reads the same answer');
});

test('reopening twice is idempotent-ish: it never loses a final and never double-counts', PENDING, async () => {
  const runId = await approvedRun('a fourth keeper');
  await post(`/api/runs/${runId}/reopen`, {});
  const first = manifestOf(runId);
  const second = await post(`/api/runs/${runId}/reopen`, {});
  assert.ok([200, 409].includes(second.statusCode), 'a second reopen is either a no-op or an honest conflict');
  const m = manifestOf(runId);
  assert.equal(m.finals.length, first.finals.length, 'no phantom final was appended');
});

test('reopen is REFUSED while an upscale is in flight (the final is still being written)', PENDING, async () => {
  const { runId } = (await post('/api/runs', { idea: 'a keeper and a paid upscale', backend: 'kling', aspect: '9:16', durationS: null })).json();
  await waitForStatus(runId, 'plan-ready');
  await post(`/api/runs/${runId}/render`, { mode: 'full' });
  await waitForStatus(runId, 'review');

  const approve = await post(`/api/runs/${runId}/approve`, { upscale: true });
  assert.equal(approve.statusCode, 202, approve.body); // the paid Topaz tail is QUEUED (202); a plain approve is 200
  // The upscale runs as a queued child; while it does, reopening would race the file it is writing.
  const during = await post(`/api/runs/${runId}/reopen`, {});
  if (during.statusCode !== 200) {
    assert.equal(during.statusCode, 409);
    assert.match(during.body, /upscal/i, 'the refusal says WHY — an upscale is still running');
  }
  await waitForStatus(runId, ['complete', 'review', 'error']);
});

test('reopen on a run that was never approved is a 409, not a silent success', PENDING, async () => {
  const { runId } = (await post('/api/runs', { idea: 'never finished', backend: 'kling', aspect: '9:16', durationS: null })).json();
  await waitForStatus(runId, 'plan-ready');
  const r = await post(`/api/runs/${runId}/reopen`, {});
  assert.equal(r.statusCode, 409);
  assert.equal(manifestOf(runId).reopenedAt ?? null, null);
});

// P2 set the contract for the sibling feature ("continuity exposes take/job ids only, never fs
// paths"). The delivery history has no reason to be looser: the UI takes basename() of every entry
// it draws, so the host's directory layout was riding the wire for nothing.
test('the delivery history reaches the browser as file NAMES, never host paths', PENDING, async () => {
  const runId = await approvedRun('a sixth keeper');
  await post(`/api/runs/${runId}/reopen`, {});
  const m = (await get(`/api/runs/${runId}`)).json().run.manifest;

  for (const entry of [...(m.finals ?? []), ...(m.history ?? [])]) {
    if (!entry.final) continue;
    assert.ok(!/[/\\]/.test(entry.final), `${entry.final} is a path, not a name`);
    assert.match(entry.final, /\.mp4$/, 'the NAME survives — it is what the copy and the media url use');
  }
  // On disk the manifest still holds the real path: nothing about the delivery moved, only the view.
  assert.ok(path.isAbsolute(manifestOf(runId).finals[0].final), 'the server keeps the path it needs');
});

test('the take history records the reopen so the user can see what happened when', PENDING, async () => {
  const runId = await approvedRun('a fifth keeper');
  await post(`/api/runs/${runId}/reopen`, {});
  const run = (await get(`/api/runs/${runId}`)).json().run;
  const m = run.manifest;
  const entries = [...(m.takes ?? []), ...(m.history ?? []), ...(m.cuts ?? [])];
  assert.ok(JSON.stringify(entries).includes('reopen'), 'TakesHistory needs a row for "reopened for changes"');
});
