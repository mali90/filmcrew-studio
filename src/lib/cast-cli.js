// Plumbing shared by the three cast CLIs (cast-images, cast-draft, cast-profile): reading flags,
// finding the --draft folder, showing paths and refusals, and the one-writer guard. It imports
// config (for resolvePath), so it is for the CLIs only — never for the config-free cast-draft.js /
// cast-commit.js, nor for the web server.
//
// ONE WRITER PER draft.json. Standalone CLIs serialise on the draft's writer lock (cast-draft.js,
// withDraftLock), held across read → check → write. The web server serialises its own writes
// in-process, which another process cannot see; so a standalone write also refuses any draft that
// still has a batch queued or running (assertNoActiveBatches). A draft open in the web app is the web
// app's to change.
import fs from 'node:fs';
import path from 'node:path';
import { resolvePath } from '../../config.js';
import { ACTIVE_BATCH_STATES, DRAFT_ID_RE, draftDirFor, isPidAlive, readRequest } from './cast-draft.js';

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
  bad, shown, printJson, assertKnownArgs, argReader, assertNoActiveBatches, skipDeadRequests, draftBusy, failAndExit,
};
