// Child-process job runner with four FIFO lanes:
//   plan   — engine/revise runs and cast profile drafts (LLM cost only)
//   spend  — render/probe/render-job/upscale/mint (fal cost; strictly one at a time)
//   free   — assemble/stitch (no cost, fast — never queues behind a paid render)
//   cast   — cast creator image batches (image cost; one batch at a time, since each one already
//            fans out to several provider requests; never waits behind a long render in spend)
// Every unit of work is a spawned CLI (`node src/cli/….js`) — the host repo's config.js snapshots
// process.env at import, so a fresh child per job is the ONLY way .env edits apply (this mirrors
// how the init wizard runs doctor/render). Children report through two channels the manager fuses
// into typed events: stderr lines (parsed by parseSentinel) and the stdout JSON tail on exit.
import { spawn } from 'node:child_process';

const ANSI = /\x1b\[[0-9;]*m/g;
const PREFIX = /^\[[^\]]*\]\s+(?:DBG|INF|WRN|ERR)\s+/;

// The cast protocol (src/lib/image-gen.js runBatch, src/cli/cast-profile.js). Ids and files use the
// engine's own shapes (cast-draft.js BATCH_ID_RE / IMAGE_ID_RE / DRAFT_ID_RE and its image-file rule),
// so a line can never hand the UI an id or a path the engine itself would refuse. An ended line
// whose message came out empty still ends its image (message ''): the outcome matters more than the text.
const CAST_BATCH = /^▶ Cast batch (b\d{3}) — (\d+) × (.+) \(([a-z]+)\)$/;
const CAST_SUBMITTED = /^◇ cast (b\d{3})\/(i\d{3}) submitted (\S+)$/;
const CAST_DONE = /^◆ cast (b\d{3})\/(i\d{3}) done (images\/i\d{3}\.(?:png|jpe?g|webp))$/;
const CAST_ENDED = /^✕ cast (b\d{3})\/(i\d{3}) (refused|failed):(?: (.*))?$/;
const CAST_PROFILE = /^▶ Cast profile — (\d{8}-\d{6}-[0-9a-f]{4})$/;

/** A normalised cast protocol line → a typed cast event, or null. */
function parseCastLine(line) {
  let m;
  if ((m = line.match(CAST_BATCH))) return { type: 'cast-batch', batchId: m[1], count: Number(m[2]), model: m[3], kind: m[4], state: 'started' };
  if ((m = line.match(CAST_SUBMITTED))) return { type: 'cast-image', batchId: m[1], imageId: m[2], state: 'submitted', requestId: m[3] };
  if ((m = line.match(CAST_DONE))) return { type: 'cast-image', batchId: m[1], imageId: m[2], state: 'done', file: m[3] };
  if ((m = line.match(CAST_ENDED))) return { type: 'cast-image', batchId: m[1], imageId: m[2], state: m[3], message: (m[4] ?? '').trim() };
  if ((m = line.match(CAST_PROFILE))) return { type: 'cast-profile', draftId: m[1], state: 'started' };
  return null;
}

/**
 * One stderr line → a typed run event, or null. The patterns mirror src/lib/logger.js call sites
 * (engine steps, per-job render steps, clip/master lines) — see the fixtures in sentinels.test.js.
 * Cast lines are tried FIRST: a generic run pattern (an unanchored `failed: …`, say) must never be
 * able to claim a cast line and turn an image outcome into a run event.
 */
export function parseSentinel(rawLine) {
  const line = String(rawLine ?? '').replace(ANSI, '').replace(PREFIX, '').trim();
  if (!line) return null;

  const castEvt = parseCastLine(line);
  if (castEvt) return castEvt;

  let m;
  if ((m = line.match(/^▶ Engine — agent (\d+)-/))) return { type: 'agent', idx: Number(m[1]), state: 'started' };
  if ((m = line.match(/^▶ Engine — revising agent (\d+)-/))) return { type: 'agent', idx: Number(m[1]), state: 'started', revision: true };
  if ((m = line.match(/^▶ Engine — QC \(cycle (\d+)\/\d+\)/))) return { type: 'agent', idx: 7, state: 'started', cycle: Number(m[1]) };
  if (/^✓ QC pass/.test(line)) return { type: 'qc', state: 'pass' };
  if ((m = line.match(/^QC fail → re-running agents \[([^\]]*)\]/))) {
    return { type: 'qc', state: 'redo', owners: m[1].split(',').map((s) => Number(s.trim())).filter(Number.isInteger) };
  }
  if ((m = line.match(/^▶ \[([^\]]+)\] fal /))) return { type: 'job', jobId: m[1], state: 'started' };
  if ((m = line.match(/^▶ Render job — (\S+)/))) return { type: 'job', jobId: m[1], state: 'started' };
  if ((m = line.match(/^\[([^\]]+)\] clip -> (.+)$/))) return { type: 'job', jobId: m[1], state: 'done', clip: m[2].trim() };
  if ((m = line.match(/^\[([^\]]+)\] failed: (.+)$/))) return { type: 'job', jobId: m[1], state: 'failed', message: m[2].trim() };
  if (/^▶ Assemble — /.test(line)) return { type: 'assemble', state: 'started' };
  if ((m = line.match(/^✅ Master: (\S+)/))) return { type: 'master', path: m[1] };
  if (/^▶ fal Topaz upscale /.test(line)) return { type: 'upscale', state: 'started' };
  return null;
}

/** The last parseable JSON object in a CLI's stdout (every CLI prints its result as the tail). */
export function jsonTail(stdout) {
  const lines = String(stdout ?? '').trim().split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const start = lines.slice(i).join('\n').trim();
    if (!start.startsWith('{')) continue;
    try { return JSON.parse(start); } catch { /* keep scanning up */ }
  }
  return null;
}

/**
 * @param {{spawnCli?: Function, onEvent?: (runId:string, evt:object) => void}} deps
 *   `spawnCli(script, args, {env, cwd})` must return a child-process-like object; injectable for
 *   tests. `onEvent` receives every typed event: {type:'log'|'queue'|'start'|<parsed>|'done'|'error'}.
 */
export function createJobManager({ spawnCli, onEvent = () => {} } = {}) {
  const doSpawn = spawnCli ?? ((script, args, { env, cwd } = {}) =>
    spawn(process.execPath, [script, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] }));

  let nextId = 1;
  const lanes = {
    plan: { active: null, queue: [] }, spend: { active: null, queue: [] },
    free: { active: null, queue: [] }, cast: { active: null, queue: [] },
  };

  const emitQueue = () => onEvent('*', { type: 'queue', ...snapshot() });

  function snapshot() {
    const publicJob = (j) => j && { id: j.id, runId: j.runId, lane: j.lane, kind: j.kind, startedAt: j.startedAt ?? null };
    return {
      active: Object.values(lanes).map((l) => publicJob(l.active)).filter(Boolean),
      queued: Object.values(lanes).flatMap((l) => l.queue.map(publicJob)),
    };
  }

  function pump(laneName) {
    const lane = lanes[laneName];
    if (lane.active || !lane.queue.length) return;
    const job = lane.queue.shift();
    lane.active = job;
    job.startedAt = new Date().toISOString();

    let child;
    try {
      child = doSpawn(job.script, job.args, { env: job.env, cwd: job.cwd });
    } catch (e) {
      lane.active = null;
      onEvent(job.runId, { type: 'error', kind: job.kind, jobIdRef: job.id, message: `could not start ${job.script}: ${e.message}`, logTail: [] });
      emitQueue();
      queueMicrotask(() => pump(laneName));
      return;
    }
    job.child = child;
    job.pid = child.pid;
    onEvent(job.runId, { type: 'start', kind: job.kind, jobIdRef: job.id, pid: child.pid });
    emitQueue();

    let stdout = '';
    const logTail = [];
    let stderrBuf = '';
    child.stdout?.on('data', (d) => { stdout += d; });
    child.stderr?.on('data', (d) => {
      stderrBuf += d;
      let nl;
      while ((nl = stderrBuf.indexOf('\n')) !== -1) {
        const line = stderrBuf.slice(0, nl);
        stderrBuf = stderrBuf.slice(nl + 1);
        if (!line.trim()) continue;
        logTail.push(line);
        if (logTail.length > 60) logTail.shift();
        onEvent(job.runId, { type: 'log', line });
        const evt = parseSentinel(line);
        if (evt) onEvent(job.runId, evt);
      }
    });
    child.on('error', (e) => onEvent(job.runId, { type: 'log', line: `spawn error: ${e.message}` }));
    child.on('close', (code, signal) => {
      lane.active = null;
      if (job.cancelled || signal === 'SIGTERM') {
        // A child that stops on SIGTERM may still print its JSON tail (cast-images does: what it had
        // bought by then). It rides along, as `cancelled`, for a service that keeps it as a record;
        // a cancel is never read as a success.
        const result = jsonTail(stdout);
        onEvent(job.runId, { type: 'error', kind: job.kind, jobIdRef: job.id, message: `${job.kind} was cancelled`, logTail: [...logTail], cancelled: true, ...(result ? { result } : {}) });
      } else if (code === 0) {
        onEvent(job.runId, { type: 'done', kind: job.kind, jobIdRef: job.id, result: jsonTail(stdout) });
      } else {
        onEvent(job.runId, { type: 'error', kind: job.kind, jobIdRef: job.id, message: `${job.script} exited ${code}`, logTail: [...logTail] });
      }
      emitQueue();
      pump(laneName);
    });
  }

  return {
    /** Add work; returns {id, position} — position = jobs ahead in the lane (0 = runs immediately). */
    enqueue({ runId, lane, kind, script, args = [], env, cwd }) {
      if (!lanes[lane]) throw new Error(`unknown lane "${lane}" (use plan|spend|free|cast)`);
      const job = { id: `j${nextId++}`, runId, lane, kind, script, args, env, cwd };
      const position = (lanes[lane].active ? 1 : 0) + lanes[lane].queue.length;
      lanes[lane].queue.push(job);
      emitQueue();
      queueMicrotask(() => pump(lane));
      return { id: job.id, position };
    },
    /**
     * Cancel by job id or runId: 'queued' (removed), 'active' (killed), or false. With `exactId`, only
     * the job whose QUEUE id it is: a run may be named like a queue id ("j1"), and a caller that has
     * resolved one job must never cancel another that merely shares the name.
     */
    cancel(idOrRunId, { exactId = false } = {}) {
      const is = (j) => j.id === idOrRunId || (!exactId && j.runId === idOrRunId);
      for (const lane of Object.values(lanes)) {
        const qi = lane.queue.findIndex(is);
        if (qi !== -1) {
          const [job] = lane.queue.splice(qi, 1);
          onEvent(job.runId, { type: 'error', kind: job.kind, jobIdRef: job.id, message: `${job.kind} was cancelled while queued`, logTail: [] });
          emitQueue();
          return 'queued';
        }
      }
      for (const lane of Object.values(lanes)) {
        const j = lane.active;
        if (j && is(j)) {
          j.cancelled = true;
          j.child?.kill('SIGTERM');
          return 'active';
        }
      }
      return false;
    },
    snapshot,
    /** SIGTERM every active child (graceful shutdown). */
    shutdown() {
      for (const lane of Object.values(lanes)) {
        lane.queue.length = 0;
        if (lane.active) { lane.active.cancelled = true; lane.active.child?.kill('SIGTERM'); }
      }
    },
  };
}

export default { createJobManager, parseSentinel, jsonTail };
