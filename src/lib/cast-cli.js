// Plumbing shared by the cast CLIs: reading flags,
// finding the --draft folder, showing paths and refusals, and the one-writer guard. It imports
// config (for resolvePath), so it is for the CLIs only — never for the config-free cast-draft.js /
// cast-commit.js, nor for the web server.
//
// ONE WRITER PER draft.json. Standalone CLIs serialise on the draft's writer lock (cast-draft.js,
// withDraftLock), held across read → check → write. The web server takes that same lock around each
// of its own short write sections, but its JOBS run without it (`cast-images --batch` and
// `cast-profile --server` never write draft.json); so a standalone write also refuses any draft that
// still has a batch queued or running (assertNoActiveBatches), and a save or discard refuses one whose
// web profile draft is still being written (assertNoPendingProfile). A draft open in the web app is the
// web app's to change.
import fs from 'node:fs';
import path from 'node:path';
import { resolvePath } from '../../config.js';
import {
  ACTIVE_BATCH_STATES, DRAFT_ID_RE, PROFILE_JOB_RE, draftDirFor, isPidAlive, profileJobStatus, readProfileJournal, readRequest, writeDraft, writeRequest,
} from './cast-draft.js';

/** A refusal before anything is sent or written: the CLI prints the message (and hint) and exits 1. */
export const bad = (message, hint) => Object.assign(new Error(message), { statusCode: 400, ...(hint ? { hint } : {}) });

/** A path as a person reads it: relative inside the working folder, absolute outside it. */
export function shown(p) {
  const r = path.relative(process.cwd(), p);
  return r && !r.startsWith('..') && !path.isAbsolute(r) ? r : p;
}

/** Print a JSON tail on stdout (the job manager and scripts read the last JSON document). */
export const printJson = (o) => process.stdout.write(`${JSON.stringify(o, null, 2)}\n`);

/**
 * Refuse any flag this CLI does not read, and stray words. parseArgs reads `--count=1` as a flag
 * named "count=1", so without this a paid command would silently ignore it and use the default —
 * four images instead of one. Checked before anything is created, sent or written.
 * @param {object} args  parsed argv
 * @param {string[]} known  the flags this CLI reads
 * @param {string} usage
 * @param {{positionals?:number}} [o]  how many bare words are expected (a subcommand)
 */
export function assertKnownArgs(args, known, usage, { positionals = 0 } = {}) {
  const unknown = Object.keys(args).find((k) => k !== '_' && !known.includes(k));
  if (unknown !== undefined) {
    const eq = unknown.indexOf('=');
    throw bad(`unknown option --${unknown}${eq > 0 ? ` — write it as --${unknown.slice(0, eq)} ${unknown.slice(eq + 1)}` : ''}`, usage);
  }
  const extra = (args._ ?? [])[positionals];
  if (extra !== undefined) throw bad(`unexpected argument "${extra}"`, usage);
}

/**
 * Readers over parsed argv (src/lib/args.js), each refusing with `usage` as the hint:
 *   text(name, {required})  a flag's value — `--flag` with nothing after it is a mistake, not ''
 *   list(name)              a comma-separated flag (`--views a,b`) as a non-empty list
 *   draftDir(studioDir)     --draft as a folder, or a bare draft id looked up under the studio
 */
export function argReader(args, usage) {
  function text(name, { required = false } = {}) {
    const v = args[name];
    if (v === undefined) {
      if (required) throw bad(`--${name} is required`, usage);
      return undefined;
    }
    if (v === true) throw bad(`--${name} needs a value`, usage);
    return String(v);
  }
  function list(name) {
    const items = text(name, { required: true }).split(',').map((s) => s.trim()).filter(Boolean);
    if (!items.length) throw bad(`--${name} needs at least one value`, usage);
    return items;
  }
  function draftDir(studioDir) {
    const v = text('draft', { required: true });
    if (DRAFT_ID_RE.test(v) && !fs.existsSync(resolvePath(v))) return draftDirFor(studioDir, v);
    return resolvePath(v);
  }
  return { text, list, draftDir };
}

/**
 * The one-writer guard (see the header): refuse a draft whose folded state still has a batch queued
 * or running. Pass the draft AFTER foldJournals, so a batch whose process died has already ended.
 * @param {object} draft
 * @param {string} what  the action refused, for the hint ("commit", "discard", "plan another batch")
 */
export function assertNoActiveBatches(draft, what) {
  const busy = (draft.batches ?? []).filter((b) => ACTIVE_BATCH_STATES.includes(b.state)).map((b) => `${b.id} (${b.state})`);
  if (!busy.length) return;
  throw Object.assign(new Error(`batch ${busy.join(', ')} is still pending on this draft — its images may yet be bought`), {
    statusCode: 409,
    hint: `wait for it to finish, then ${what}. A draft the web app is working on is the web app's to change: one writer per draft.`,
  });
}

/**
 * The same guard for the web app's profile draft (`cast-profile --server`, which holds no lock): a
 * save or a discard while it may still write its answer would never apply that paid LLM answer. Judged
 * by the WORKER (profileJobStatus over the job's own journal): pending while its worker is alive —
 * the child can outlive the server that queued it — or while it still waits in a live server's queue.
 * A job that FINISHED with an answer the web app has not recorded yet refuses too: recording it is the
 * web app's (it sets the person's replaced edit aside, so that a save reads the new answer — a save
 * from here would read the old edit and save that). A job whose worker is gone without an answer, or
 * that stopped on an error, refuses nothing. A journal that cannot be read refuses too: nothing then
 * says the job has stopped.
 * @param {object} draft
 * @param {string} draftDir
 * @param {string} what  the action refused, for the message and hint ("commit", "discard",
 *   "draft another profile": a standalone cast-profile would race the web job's paid answer)
 */
export async function assertNoPendingProfile(draft, draftDir, what) {
  const p = draft.profile;
  if (!p || !['queued', 'running'].includes(p.state)) return;
  const job = typeof p.jobId === 'string' && p.jobId.startsWith(`cast:${draft.id}/`) ? p.jobId.slice(`cast:${draft.id}/`.length) : null;
  const read = async () => {
    if (!job || !PROFILE_JOB_RE.test(job)) return null;
    try { return await readProfileJournal(draftDir, job); } catch { return { unreadable: true }; }
  };
  const judge = (j) => profileJobStatus(p, j, { serverAlive: (pid) => pid !== process.pid && isPidAlive(pid) });
  let journal = await read();
  let status = judge(journal);
  // A worker seen dead may have ended its journal just before it exited: read the record again.
  if (status === 'lost' || status === 'never-started') {
    journal = await read();
    status = judge(journal);
  }
  if (status === 'ended' && journal?.state === 'done') {
    throw Object.assign(new Error(`the web app drafted a profile for this draft${p.jobId ? ` (${p.jobId})` : ''} and has not recorded it yet — it must record that paid LLM answer before you ${what} from here`), {
      statusCode: 409,
      hint: `start the web app (it records the answer when it starts) or open the draft there, then ${what}. A draft the web app is working on is the web app's to change: one writer per draft.`,
    });
  }
  if (status === 'unknown') {
    throw Object.assign(new Error(`the web app's profile draft for this draft${p.jobId ? ` (${p.jobId})` : ''} has a record that cannot be read (profile/${job}.journal.json) — whether it is still being written is unknown`), {
      statusCode: 409,
      hint: `if no cast-profile is running, delete that file, then ${what}. A draft the web app is working on is the web app's to change: one writer per draft.`,
    });
  }
  if (status !== 'running' && status !== 'queued') return;
  throw Object.assign(new Error(`a profile draft is still being written for this draft in the web app${p.jobId ? ` (${p.jobId})` : ''} — its paid LLM answer must land before you ${what}`), {
    statusCode: 409,
    hint: `wait for it to finish, then ${what}. A draft the web app is working on is the web app's to change: one writer per draft.`,
  });
}

// ── batch ids ───────────────────────────────────────────────────────────────
// Standalone writers serialise on the draft's writer lock (cast-draft.js, withDraftLock). The
// request file of a new batch is still created exclusively before draft.json lists it: it is the
// work order, and a writer that died between the two leaves one behind.

/**
 * Request files a run left behind when it died between its claim and its draft.json write: the
 * manifest never listed the batch, and the process that wrote it is gone. runBatch refuses a batch
 * draft.json does not list, so such a file can never run; planning past its id keeps the draft
 * usable. A file whose writer may still be alive (or that names none) is left for the exclusive
 * create to decide.
 * @returns {Promise<object>} the draft, its seq.batch moved past any dead claims
 */
export async function skipDeadRequests(draftDir, draft) {
  const from = draft.seq?.batch ?? 0;
  let n = from;
  for (;;) {
    const bid = `b${String(n + 1).padStart(3, '0')}`;
    let req;
    try {
      req = await readRequest(draftDir, bid);
    } catch {
      break; // none (the usual case), or unreadable: the exclusive create decides
    }
    if ((draft.batches ?? []).some((b) => b.id === bid) || !Number.isInteger(req?.pid) || isPidAlive(req.pid)) break;
    n += 1;
  }
  return n === from ? draft : { ...draft, seq: { ...draft.seq, batch: n } };
}

/** The refusal of a planner whose batch id is already taken by a request file another writer owns. */
export const draftBusy = (batchId) => Object.assign(new Error(`another writer holds batch id ${batchId} on this draft (its request file exists); nothing was sent and nothing was written`), {
  statusCode: 409, hint: 'wait for it to finish, then run this again. One writer per draft.',
});

/**
 * Standalone, under the draft's writer lock: write the immutable request, record the batch in
 * draft.json. The caller runs and folds it. The request file is still created exclusively and FIRST, so a
 * planner that meets one it does not own (a dead run's leftover is skipped beforehand; a live one is
 * another writer) is refused having written nothing at all.
 */
export async function recordPlanned(draftDir, draft, { request, draftPatch }, now) {
  // The writer's pid rides in the request, for skipDeadRequests if this process dies before the
  // manifest lists the batch.
  try {
    await writeRequest(draftDir, { ...request, pid: process.pid });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    throw draftBusy(request.batchId);
  }
  // The batch carries THIS process's pid: if it dies before the journal is claimed (nothing sent
  // yet), the next fold ends the batch instead of leaving it queued forever.
  const batches = draftPatch.batches.map((b) => (b.id === request.batchId ? { ...b, pid: process.pid } : b));
  await writeDraft(draftDir, { ...draft, ...draftPatch, batches }, { now });
}

/**
 * How a cast CLI ends on an error: a refusal (statusCode, NO_KEY, ENOENT) or a typed LLM error
 * (err.reason — config, refused, truncated, empty, …) is printed as its sentence, the reason and the
 * hint; anything else keeps its stack for a bug report. Always exit 1.
 */
export function failAndExit(log, e) {
  const reason = e?.reason ? ` (reason: ${e.reason})` : '';
  if (e?.statusCode || e?.reason || e?.code === 'NO_KEY' || e?.code === 'ENOENT') log.error(`${e.message}${reason}${e.hint ? `\n${e.hint}` : ''}`);
  else log.error(e);
  process.exit(1);
}

export default {
  bad, shown, printJson, assertKnownArgs, argReader, assertNoActiveBatches, assertNoPendingProfile, skipDeadRequests, draftBusy, failAndExit,
};
