// The stderr sentinel parser — the bridge from the CLIs' human log lines to typed run events.
// Fixture lines mirror src/lib/logger.js output exactly (ANSI codes, [ts] TAG prefixes).
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSentinel } from '../../lib/job-manager.js';

const CYAN = '\x1b[1m\x1b[36m';
const RESET = '\x1b[0m';
const ts = '[2026-07-04T12:00:00.000Z]';

test('engine agent + QC steps (ANSI-wrapped ▶ lines from log.step)', () => {
  assert.deepEqual(parseSentinel(`${CYAN}▶ Engine — agent 3-cinematographer.md${RESET}`),
    { type: 'agent', idx: 3, state: 'started' });
  assert.deepEqual(parseSentinel('▶ Engine — agent 0-showrunner.md'),
    { type: 'agent', idx: 0, state: 'started' });
  assert.deepEqual(parseSentinel('▶ Engine — revising agent 2-scene-director.md'),
    { type: 'agent', idx: 2, state: 'started', revision: true });
  assert.deepEqual(parseSentinel('▶ Engine — QC (cycle 2/3)'),
    { type: 'agent', idx: 7, state: 'started', cycle: 2 });
  assert.deepEqual(parseSentinel(`${ts} INF ✓ QC pass`), { type: 'qc', state: 'pass' });
  assert.deepEqual(parseSentinel(`${ts} WRN QC fail → re-running agents [1, 2]. Notes: [shots] weak`),
    { type: 'qc', state: 'redo', owners: [1, 2] });
});

test('render job lifecycle lines', () => {
  assert.deepEqual(parseSentinel(`${CYAN}▶ [K1] fal Kling reference-to-video — 3 shot(s), 13s, 1 element(s)${RESET}`),
    { type: 'job', jobId: 'K1', state: 'started' });
  assert.deepEqual(parseSentinel('▶ [K2] fal Seedance 2.0 reference-to-video [probe] — 2 shot(s)'),
    { type: 'job', jobId: 'K2', state: 'started' });
  assert.deepEqual(parseSentinel('▶ Render job — K2 — Seedance 2.0 (fal) [take 2]'),
    { type: 'job', jobId: 'K2', state: 'started' });
  assert.deepEqual(parseSentinel(`${ts} INF [K1] clip -> /runs/x/K1/out.mp4`),
    { type: 'job', jobId: 'K1', state: 'done', clip: '/runs/x/K1/out.mp4' });
  assert.deepEqual(parseSentinel(`${ts} ERR [K2] failed: fal job req_1 FAILED: boom`),
    { type: 'job', jobId: 'K2', state: 'failed', message: 'fal job req_1 FAILED: boom' });
});

test('assemble / master / upscale lines', () => {
  assert.deepEqual(parseSentinel('▶ Assemble — "Ocean Lighthouse" from runs/x (no re-render)'),
    { type: 'assemble', state: 'started' });
  assert.deepEqual(parseSentinel(`${ts} INF ✅ Master: /out/ocean-2.mp4  (2 job clip(s))`),
    { type: 'master', path: '/out/ocean-2.mp4' });
  assert.deepEqual(parseSentinel('▶ fal Topaz upscale 4× [Proteus] : clip.mp4'),
    { type: 'upscale', state: 'started' });
});

// ── cast protocol lines (leg A2-2) ──────────────────────────────────────────
// src/lib/image-gen.js and src/cli/cast-profile.js print these on stderr at any LOG_LEVEL; they are
// the cast service's live feed (the journal stays the authority). The fixture normaliser and the line
// shapes come from test/helpers/cast-fixtures.js — the SAME ones the engine's own specs assert the
// CLIs print — so the parser and the printer can never drift apart unnoticed.
const HOST_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const { protocolLines, LINE } = await import(path.join(HOST_ROOT, 'test/helpers/cast-fixtures.js'));
const MODEL = 'gpt-image-2.6-sunburst@fal';
const DRAFT_ID = '20261212-100000-a3f9';

/** [raw line as the CLI prints it, the LINE shape it must satisfy, the event it must parse to] */
const CAST_FIXTURES = [
  [`▶ Cast batch b001 — 4 × ${MODEL} (looks)`, LINE.header,
    { type: 'cast-batch', batchId: 'b001', count: 4, model: MODEL, kind: 'looks', state: 'started' }],
  ['▶ Cast batch b012 — 1 × nano-banana-3@segmind (retrieve)', LINE.header,
    { type: 'cast-batch', batchId: 'b012', count: 1, model: 'nano-banana-3@segmind', kind: 'retrieve', state: 'started' }],
  ['◇ cast b001/i003 submitted req_103', LINE.submitted,
    { type: 'cast-image', batchId: 'b001', imageId: 'i003', state: 'submitted', requestId: 'req_103' }],
  ['◆ cast b001/i002 done images/i002.png', LINE.done,
    { type: 'cast-image', batchId: 'b001', imageId: 'i002', state: 'done', file: 'images/i002.png' }],
  ['✕ cast b001/i004 refused: the provider refused this generated image (content_policy_violation) — it may still be billed', LINE.ended,
    { type: 'cast-image', batchId: 'b001', imageId: 'i004', state: 'refused', message: 'the provider refused this generated image (content_policy_violation) — it may still be billed' }],
  ['✕ cast b002/i007 failed: fal job req_7 FAILED: boom', LINE.ended,
    { type: 'cast-image', batchId: 'b002', imageId: 'i007', state: 'failed', message: 'fal job req_7 FAILED: boom' }],
  [`▶ Cast profile — ${DRAFT_ID}`, LINE.profile,
    { type: 'cast-profile', draftId: DRAFT_ID, state: 'started' }],
];

/** The three ways a line can reach the manager: bare, log.step's ANSI wrap, or a logger prefix. */
const variants = (line) => [line, `${CYAN}${line}${RESET}`, `${ts} INF ${line}`, `[2026-12-12 10:00:00.000] WRN ${line}`];

test('cast protocol: all five line shapes parse — bare, ANSI-wrapped and [ts] TAG prefixed', () => {
  for (const [line, shape, want] of CAST_FIXTURES) {
    for (const v of variants(line)) {
      const norm = protocolLines(v);
      assert.equal(norm.length, 1, JSON.stringify(v));
      assert.match(norm[0], shape, `the fixture normaliser agrees this is a ${want.type} line: ${JSON.stringify(v)}`);
      assert.deepEqual(parseSentinel(v), want, JSON.stringify(v));
    }
  }
});

test('cast protocol: a near miss is NOT an event (a bad id or a file outside images/ never reaches the UI)', () => {
  for (const line of [
    '◇ cast b001/i003 submitted',                      // no request id
    '◇ cast b001/../i003 submitted req_1',             // not an image id
    '◆ cast b001/i002 done ../../etc/passwd',          // a "file" that is not a draft image
    '◆ cast b001/i002 done /abs/images/i002.png',
    '◆ cast b001/i002 done images/i002.exe',
    '✕ cast b001/i004 exploded: x',                    // neither refused nor failed
    '▶ Cast batch b001 — four × x (looks)',
    '▶ Cast profile — ',
    'cast b001/i001 done images/i001.png',             // no marker
  ]) {
    assert.equal(parseSentinel(line), null, JSON.stringify(line));
  }
});

test('cast protocol: a cast line never yields a RUN event, and no run line yields a cast event', () => {
  for (const [line] of CAST_FIXTURES) {
    for (const v of variants(line)) assert.match(parseSentinel(v).type, /^cast-/, JSON.stringify(v));
  }
  for (const line of [
    '▶ Engine — agent 3-cinematographer.md', '▶ [K1] fal Kling reference-to-video — 3 shot(s)',
    `${ts} INF [K1] clip -> /runs/x/K1/out.mp4`, `${ts} ERR [K2] failed: fal job req_1 FAILED: boom`,
    '▶ Render job — K2 — Seedance 2.0 (fal) [take 2]', `${ts} INF ✅ Master: /out/ocean-2.mp4`,
  ]) {
    assert.doesNotMatch(String(parseSentinel(line)?.type), /^cast-/, line);
  }
});

// The cast patterns are tried BEFORE every existing one (tech-design A.2): a generic run pattern
// added later — or a loosened one, such as an unanchored `failed: (.+)` — must never be able to claim
// a cast line first. With today's line shapes no generic pattern overlaps a cast line, so the order
// cannot be observed through parseSentinel's output; it is held down in the function's own body.
test('cast protocol: the cast patterns come BEFORE the generic run patterns in parseSentinel', () => {
  const body = parseSentinel.toString()
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n').map((l) => l.replace(/^\s*\/\/.*$/, '')).join('\n');
  const firstCast = body.search(/cast/i);
  const firstGeneric = body.search(/Engine/);
  assert.ok(firstGeneric > 0, 'the generic engine pattern is still in parseSentinel');
  assert.ok(firstCast > 0 && firstCast < firstGeneric,
    'the cast line patterns (or the call that tries them) must come before the first generic pattern');
});

test('everything else is null (plain chatter never becomes an event)', () => {
  for (const line of ['', '   ', `${ts} INF downloading…`, 'random text', `${ts} WRN Agent 3 validation failed (attempt 1/3):`]) {
    assert.equal(parseSentinel(line), null, JSON.stringify(line));
  }
});
