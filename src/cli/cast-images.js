#!/usr/bin/env node
// AI cast creation: character images on fal or Segmind. ONE provider request per image, up to 4 in
// flight, and every image's outcome journalled on its own (src/lib/image-gen.js).
//
//   web mode    npm run cast-images -- --draft <dir> --batch b002
//               Runs the request file the web server wrote, exactly as written. It never writes
//               draft.json: the server is that file's one writer, and it folds the journal in itself.
//   standalone  npm run cast-images -- --new --name Bea --description "…" [--look "…"] [--style 3d-animated] [--model …] [--count 4]
//               npm run cast-images -- --draft <dir> --looks [--count 4]   (e.g. a draft from `cast-draft new`)
//               npm run cast-images -- --draft <dir> --views three-quarter,profile,full-body --hero i003
//               npm run cast-images -- --draft <dir> --edit i003 --instruction "make the apron blue"
//               npm run cast-images -- --draft <dir> --more i003 [--count 4]
//               npm run cast-images -- --draft <dir> --restyle i003 [--style claymation]
//               npm run cast-images -- --draft <dir> --retrieve [i003,i004]
//               There is no server here, so the CLI plans the batch, runs it, and folds the journal
//               into draft.json itself. `--draft` takes a folder or a bare draft id.
//               ONE WRITER: a standalone run rewrites draft.json, so it holds the draft's writer
//               lock for its whole run (a second run, a commit or a discard from another terminal is
//               refused), and refuses a draft that still has a batch queued or running — never run
//               it on a draft the web app is working on (src/lib/cast-cli.js). Web mode (--batch)
//               never writes draft.json and takes no lock.
//
// Money. Every image is a paid request. The standalone CLI has no price table (the web server's lives
// in web/server), so its estimates are UNKNOWN — printed as "no rate on file", never as $0 — and a
// cost the provider reports is recorded as billed. Exit 1 happens only BEFORE any request: bad
// arguments, an unknown model or style, a missing key (and then no draft is created either). Once a
// batch has started the exit is 0 even if every image failed: the outcomes are in the tail and the
// journal, and the job manager reads the tail only on exit 0. If the journal's last write fails, the
// tail still prints, with ok:false and journalError; if a standalone run cannot fold it back into
// draft.json, with ok:false and manifestError.
//
// Cancel. The first SIGTERM (the job manager's cancel) or SIGINT sends nothing new, stops polling the
// accepted images (left `abandoned`, for "Check again"), waits for a submit already in flight so its
// outcome is journalled, and still prints the tail (exit 0). A second signal exits at once: the
// journal records every POST before it leaves, so even then nothing is folded as "not sent" that may
// have been.
//
// stdout: the JSON tail {ok, draftId, batchId, state, images:[{imageId,status,file,requestId,estUsd,
// billedUsd,error}], submits, estUsd, billedUsd, journal}. stderr: logs, plus the protocol lines
// (▶ Cast batch … / ◇ / ◆ / ✕), which print at any LOG_LEVEL — they are the job manager's feed.
import fs from 'node:fs';
import path from 'node:path';
import config, { resolvePath } from '../../config.js';
import log from '../lib/logger.js';
import { parseArgs } from '../lib/args.js';
import {
  LIMITS, createDraft, foldJournals, isPidAlive, occupiedImageIds, planBatch, readDraft, readJournal,
  setSelection, withDraftLock, writeDraft, writeRequest,
} from '../lib/cast-draft.js';
import { IMAGE_PROVIDER_LABELS, defaultImageModel, imageCapsFor, normalizeImageModel } from '../lib/image-models.js';
import { STYLE_PRESETS, styleById } from '../lib/cast-prompts.js';
import { assertNameFree, withCastSaveLock } from '../lib/cast-commit.js';
import { assertCliBinding, assertNewReferencesFree } from '../lib/cast-binding.js';
import { assertImageKeys, hasFalKey, hasSegmindKey, runBatch } from '../lib/image-gen.js';
import {
  argReader, assertKnownArgs, assertNoActiveBatches, bad, draftBusy, failAndExit, printJson, shown, skipDeadRequests,
} from '../lib/cast-cli.js';

const USAGE = [
  'Usage:',
  '  npm run cast-images -- --new --name <name> --description "<who they are>" [--look "<what a camera sees>"] [--style <id>] [--model <model@provider>] [--count 1-8]',
  '  npm run cast-images -- --draft <dir|id> --looks [--count 1-8]',
  '  npm run cast-images -- --draft <dir|id> --views three-quarter,profile,full-body --hero i003',
  '  npm run cast-images -- --draft <dir|id> --edit i003 --instruction "<the change>"   (or --preset clean-front)',
  '  npm run cast-images -- --draft <dir|id> --more i003 [--count 1-4]',
  '  npm run cast-images -- --draft <dir|id> --restyle i003 [--style <id>]',
  '  npm run cast-images -- --draft <dir|id> --retrieve [i003,i004]',
  '  npm run cast-images -- --draft <dir> --batch b001   (runs a batch the web app planned)',
  `Styles: ${STYLE_PRESETS.map((s) => s.id).join(', ')}`,
].join('\n');

/** The follow-up actions on an existing draft; exactly one per run. */
const ACTIONS = ['looks', 'views', 'edit', 'more', 'restyle', 'retrieve'];
const BRIEF_FLAGS = ['name', 'description', 'look'];
const ACTION_FLAGS = ['hero', 'expression', 'text', 'instruction', 'preset'];
/** The flags each follow-up reads. Any other is refused: an explicit value is never ignored on a
 *  paid command (`--views … --count 1` would otherwise buy every view listed). */
const READS = { looks: ['count'], views: ['hero', 'expression', 'text'], edit: ['instruction', 'preset'], more: ['count'], restyle: [], retrieve: [] };
/** Every flag this CLI reads; anything else is refused before any work (assertKnownArgs). */
const KNOWN = [...ACTIONS, ...BRIEF_FLAGS, ...ACTION_FLAGS, 'new', 'draft', 'batch', 'model', 'style', 'count'];
// No price table here: every estimate is unknown (null) — never 0 — until a provider reports a cost.
const PRICES = Object.freeze({});

const args = parseArgs();
const { text, list, draftDir: draftDirArg } = argReader(args, USAGE);
const STUDIO_DIR = resolvePath(config.cast.studioDir);
const PROFILES_DIR = resolvePath(config.engine.profilesDir);
const REFS_DIR = resolvePath(config.elements.referencesDir);
const iso = () => new Date().toISOString();

/** The cancel every batch run here listens to (see the header). */
const cancel = new AbortController();
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    if (cancel.signal.aborted) process.exit(sig === 'SIGINT' ? 130 : 143);
    log.warn(`${sig}: cancelling — nothing new is sent, accepted images are left for "Check again", and a submit already in flight is waited for. Send it again to stop at once.`);
    cancel.abort();
  });
}

function count(dflt, max) {
  if (args.count === undefined) return dflt;
  const n = Number(args.count);
  if (args.count === true || !Number.isInteger(n) || n < 1 || n > max) {
    throw bad(`--count must be a whole number from 1 to ${max} (got ${args.count === true ? 'nothing' : JSON.stringify(args.count)})`);
  }
  return n;
}

function checkStyle(id) {
  try {
    return styleById(id).id;
  } catch (e) {
    throw bad(e.message);
  }
}

/**
 * A name a save will accept (cast-commit's own rules: the name rule, a free profile slug, no
 * reference clash either way), checked before anything is paid for: no standalone command can
 * rename a draft later, so images bought under a name the save refuses could never be saved.
 */
async function savableName(name, draftId) {
  try {
    const slug = await assertNameFree({ name: String(name ?? ''), profilesDir: PROFILES_DIR, refsDir: REFS_DIR });
    if (!draftId) await assertNewReferencesFree(STUDIO_DIR, slug);
    return String(name).trim();
  } catch (e) {
    const what = draftId ? `draft ${draftId} cannot be saved under its name (${JSON.stringify(name ?? '')})` : `--name ${JSON.stringify(name)} cannot be saved`;
    throw Object.assign(bad(`${what}: ${e.message} — nothing was sent`, draftId ? 'start a draft under a free name (free): npm run cast-draft -- new --name <name> --description "…"' : e.hint), { statusCode: e.statusCode ?? 400 });
  }
}

// ── models and keys ─────────────────────────────────────────────────────────
/** --model, then the draft's own model, then IMAGE_MODEL, then the default for the keys you have. */
function resolveModel(draftModel) {
  const picked = text('model') || draftModel || config.images.model || defaultImageModel({ hasFal: hasFalKey(), hasSegmind: hasSegmindKey() });
  try {
    return normalizeImageModel(picked).id;
  } catch (e) {
    throw bad(e.message); // names every accepted id
  }
}

/** custom@<provider> takes its endpoints from IMAGE_CUSTOM_*; the draft keeps a snapshot of them. */
const customFor = (id) => (id.startsWith('custom@') ? { provider: id.split('@')[1], ...config.images.custom } : null);

function capsFor(id, custom) {
  try {
    return imageCapsFor(id, { custom: custom ?? undefined });
  } catch (e) {
    throw bad(e.message);
  }
}

/**
 * Every key a request needs, checked BEFORE a draft is created or a request is written — the same
 * rule (and wording) runBatch applies again right before it sends. A keyless run leaves nothing behind.
 */
function assertKeysFor(request) {
  assertImageKeys({
    provider: request.provider,
    model: request.model,
    uploads: request.items.some((it) => (it.inputs ?? []).length > 0),
    suggestModel: true, // every registry model runs on both providers: the other key is a one-flag fix
  });
}

// ── running a planned batch ─────────────────────────────────────────────────
function announce(request, caps) {
  const n = request.items.length;
  const where = `${caps.label} on ${IMAGE_PROVIDER_LABELS[request.provider] ?? request.provider}`;
  const price = typeof request.estUsd === 'number'
    ? `≈ $${request.estUsd.toFixed(4)}`
    : 'no rate on file here, so no estimate (a cost the provider reports is recorded as billed)';
  if (request.kind === 'retrieve') {
    log.info(`Checking ${n} image(s) already accepted by ${where} — GETs only, no new charge.`);
  } else {
    log.info(`${n} paid image request(s), one per image, on ${where} — ${price}.`);
  }
}

function summarize(result, request) {
  const done = result.images.filter((x) => x.status === 'done').length;
  const provider = IMAGE_PROVIDER_LABELS[request.provider] ?? request.provider;
  const head = `Batch ${result.batchId} ${result.state}: ${done} of ${result.images.length} image(s) done`;
  if (request.kind === 'retrieve') {
    log.info(`${head} — GETs only, no new charge.`);
    return;
  }
  // `submits` counts every POST that reached the provider or may have (an ambiguous one): each may bill.
  log.info(`${head}; ${result.submits} submit(s) that may bill.`);
  if (typeof result.billedUsd === 'number') log.info(`Billed, as reported by ${provider}: $${result.billedUsd}.`);
  else if (result.submits) log.info(`${provider} reported no cost for these images, and there is no rate on file here — check your ${provider} dashboard for the charge.`);
}

/**
 * A batch that never got going (runBatch refused it before any request) is recorded as ended, so its
 * images read `not-sent` and it does not count as pending forever. One that did start is just folded.
 */
async function settleUnrun(draftDir, batchId, err) {
  try {
    let d = await readDraft(draftDir);
    if (!(await readJournal(draftDir, batchId))) {
      const at = iso();
      d = { ...d, batches: d.batches.map((b) => (b.id === batchId ? { ...b, state: 'failed', error: `Not run: ${err.message}`, endedAt: at } : b)) };
    }
    await writeDraft(draftDir, await foldJournals(d, draftDir, { isAlive: isPidAlive }), { now: iso() });
  } catch (e) {
    log.warn(`could not record batch ${batchId} in draft.json (${e.message})`);
  }
}

/**
 * Standalone, under the draft's writer lock: write the immutable request, record the batch in
 * draft.json, run it, fold it back in. The request file is still created exclusively and FIRST, so a
 * planner that meets one it does not own (a dead run's leftover is skipped beforehand; a live one is
 * another writer) is refused having written nothing at all.
 */
async function recordPlanned(draftDir, draft, { request, draftPatch }, now) {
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

async function runPlanned(draftDir, draft, plan, caps, now, body) {
  const { request } = plan;
  const record = async () => {
    const dirs = { refsDir: REFS_DIR, profilesDir: PROFILES_DIR, studioDir: STUDIO_DIR };
    await assertCliBinding(dirs, draftDir, draft, body);
    await recordPlanned(draftDir, draft, plan, now);
  };
  // The same lock as a character delete or append covers only the recheck and
  // durable order. Release it before a provider call, just as the server does.
  if (request.kind !== 'retrieve') {
    await withCastSaveLock(path.join(STUDIO_DIR, 'characters'), record, { command: 'cast-images' });
  } else await record();
  let result;
  try {
    announce(request, caps);
    result = await runBatch(draftDir, request.batchId, { signal: cancel.signal });
  } catch (e) {
    await settleUnrun(draftDir, request.batchId, e);
    throw e;
  }
  // The journal is final now; folding it is what the server would do in web mode. The images may be
  // paid for, so a manifest that cannot be updated still gets the tail (exit 0), with the error in it.
  try {
    const folded = await foldJournals(await readDraft(draftDir), draftDir, { isAlive: isPidAlive });
    await writeDraft(draftDir, folded, { now: iso() });
  } catch (e) {
    const manifestError = `batch ${request.batchId} ran, but draft.json could not be updated (${e.message}). The outcomes below and ${result.journal} are the full record; the next run on this draft folds them in. Do not run this batch again.`;
    log.error(manifestError);
    result = { ...result, ok: false, manifestError };
  }
  summarize(result, request);
  return result;
}

// ── the three modes ─────────────────────────────────────────────────────────
async function standaloneNew() {
  // `--new false` would read as "new" (a value, not a flag): refused, like --looks with a value.
  if (args.new !== true) throw bad('--new takes no value', USAGE);
  const extra = [...ACTIONS, ...ACTION_FLAGS, 'draft', 'batch'].filter((k) => args[k] !== undefined);
  if (extra.length) throw bad(`--new starts a new draft with its first looks; --${extra[0]} belongs to a run on an existing --draft`, USAGE);
  // Required here, though a web draft may stay nameless until its save: no standalone command can
  // name a draft later, and the profile and the save both need one — the images would be stranded.
  if (text('name') === undefined) throw bad('--name is required: a character is saved, and its profile drafted, under its name — name it before its first paid image', USAGE);
  const name = await savableName(text('name'));
  const description = text('description', { required: true });
  const look = text('look') ?? '';
  const style = text('style') === undefined ? null : checkStyle(text('style')); // null → the recommended preset
  const n = count(4, LIMITS.looks);
  const model = resolveModel(null);
  const custom = customFor(model);
  const caps = capsFor(model, custom);
  // Before anything is written: a keyless run leaves no draft behind. (Looks upload nothing.)
  assertImageKeys({ provider: caps.provider, model: caps.id, suggestModel: true });

  const now = iso();
  const { draft, draftDir } = await createDraft(STUDIO_DIR, { kind: 'scratch', brief: { name, description, look, style }, model, custom, now });
  // The draft's id is printed below, so another terminal could reach for it: held from here on.
  return withDraftLock(draftDir, async () => {
    let planned;
    try {
      planned = planBatch(draft, { kind: 'looks', count: n }, { caps, prices: PRICES, now });
    } catch (e) {
      // Nothing was planned or paid for, so the empty draft is ours to remove.
      await fs.promises.rm(draftDir, { recursive: true, force: true }).catch(() => {});
      throw e;
    }
    log.info(`New draft ${draft.id} in ${shown(draftDir)}`);
    return runPlanned(draftDir, draft, planned, caps, now);
  }, { command: 'cast-images --new' });
}

function bodyFor(action) {
  switch (action) {
    case 'looks':
      if (args.looks !== true) throw bad('--looks takes no value; the number of looks is --count', USAGE);
      return { kind: 'looks', count: count(4, LIMITS.looks) };
    case 'views': {
      const heroId = text('hero', { required: true });
      const expression = text('expression');
      const custom = text('text');
      // Each modifier belongs to one view: without it in --views, it would never reach a prompt.
      if (expression !== undefined && !list('views').includes('expression')) throw bad('--expression is for the "expression" view — add it to --views', USAGE);
      if (custom !== undefined && !list('views').includes('custom')) throw bad('--text is for the "custom" view — add it to --views', USAGE);
      return {
        kind: 'views',
        heroId,
        views: list('views').map((view) => ({
          view,
          ...(view === 'expression' && expression !== undefined ? { expression } : {}),
          ...(view === 'custom' && custom !== undefined ? { text: custom } : {}),
        })),
      };
    }
    case 'edit':
      // Two different edits: one would be dropped from the prompt while the image is still paid for.
      if (args.preset !== undefined && args.instruction !== undefined) throw bad('--preset and --instruction are two different edits — run them one at a time', USAGE);
      return args.preset !== undefined
        ? { kind: 'edit', imageId: text('edit'), preset: text('preset') }
        : { kind: 'edit', imageId: text('edit'), instruction: text('instruction', { required: true }) };
    case 'more':
      return { kind: 'more', imageId: text('more'), count: count(4, LIMITS.more) };
    case 'restyle':
      return { kind: 'restyle', imageId: text('restyle') };
    default: // retrieve: every accepted-but-unfetched image, or the ones named
      return args.retrieve === true ? { kind: 'retrieve' } : { kind: 'retrieve', imageIds: list('retrieve') };
  }
}

async function standaloneFollowUp(draftDir) {
  const given = ACTIONS.filter((k) => args[k] !== undefined);
  if (given.length !== 1) {
    throw bad(given.length ? `one action per run — got ${given.map((k) => `--${k}`).join(', ')}` : 'say what to make on this draft', USAGE);
  }
  const brief = ['new', ...BRIEF_FLAGS].filter((k) => args[k] !== undefined);
  if (brief.length) throw bad(`--${brief[0]} belongs to --new; a run on an existing --draft keeps its brief`, USAGE);
  const stray = ['count', ...ACTION_FLAGS].find((k) => args[k] !== undefined && !READS[given[0]].includes(k));
  if (stray) throw bad(`--${stray} does not apply to --${given[0]}`, USAGE);
  // A retrieve checks each image on the provider and model that made it, so --model/--style could
  // only rewrite what the draft says about itself (a saved draft included) — refused, like any
  // option a run would otherwise ignore.
  if (given[0] === 'retrieve') {
    const fixed = ['model', 'style'].find((k) => args[k] !== undefined);
    if (fixed) throw bad(`--${fixed} does not apply to --retrieve: it checks images on the model that made them`, USAGE);
  }
  // The WHOLE run holds the draft's writer lock — from the first read to the final fold — so no
  // discard, commit or other run can rewrite draft.json in between and lose a paid batch, or reopen
  // a draft under it. A cancel finishes the run normally, so the lock is released in its `finally`.
  return withDraftLock(draftDir, () => followUpLocked(draftDir, given[0]), { command: 'cast-images' });
}

async function followUpLocked(draftDir, action) {
  const now = iso();
  // Fold first: the image a follow-up is drawn from must be `done` in draft.json, and a batch whose
  // process died must not count as pending.
  let draft = await foldJournals(await readDraft(draftDir), draftDir, { isAlive: isPidAlive, now });
  // One writer per draft.json: work the web app still has pending means hands off.
  assertNoActiveBatches(draft, 'plan another batch');
  draft = await skipDeadRequests(draftDir, draft);
  // --model and --style re-point the draft before planning, as the web app's PATCH does.
  const model = resolveModel(draft.model);
  if (model !== draft.model) draft = { ...draft, model, custom: customFor(model) };
  if (args.style !== undefined) draft = { ...draft, brief: { ...draft.brief, style: checkStyle(text('style')) } };
  const caps = capsFor(draft.model, draft.custom);

  const body = bodyFor(action);
  // A character without references has no selection command in the CLI. Bind
  // its first explicit --hero to the order, never replace another choice.
  // Both land in the same manifest write after validation under the save lock.
  if (body.kind === 'views' && draft.kind === 'extend' && !draft.target?.existingRefs?.length && !draft.selection.hero) {
    const look = draft.images.find((i) => i.id === body.heroId);
    if (draft.selection.views.length || draft.target.heroRef || !['look', 'variation', 'edit', 'upload'].includes(look?.role)) {
      throw bad('Choose a finished look from this character’s draft with --hero.');
    }
    draft = { ...draft, selection: setSelection(draft, { hero: body.heroId }) };
  }
  const occupied = body.kind === 'retrieve' ? undefined : await occupiedImageIds(draftDir);
  const planned = planBatch(draft, body, { caps, prices: PRICES, now, occupied }); // pure: nothing written yet
  if (planned.skipped?.length) {
    log.warn(`Not checked in this run (another provider): ${planned.skipped.join(', ')} — check them with --retrieve ${planned.skipped.join(',')}`);
  }
  // A draft with no savable name (e.g. `cast-draft new` without --name) can never be profiled or
  // saved from here, so it buys nothing more; a retrieve buys nothing and still runs.
  // (An extend draft adds to a character that already has its name.)
  if (planned.request.kind !== 'retrieve' && draft.kind !== 'extend') await savableName(draft.brief?.name, draft.id);
  assertKeysFor(planned.request);
  return runPlanned(draftDir, draft, planned, caps, now, body);
}

/** Web mode: run the server's request file. draft.json is never touched here. */
async function webMode(draftDir) {
  const extra = [...ACTIONS, ...BRIEF_FLAGS, ...ACTION_FLAGS, 'new', 'model', 'style', 'count'].filter((k) => args[k] !== undefined);
  if (extra.length) throw bad(`--batch runs a batch exactly as it was planned; --${extra[0]} cannot change it`);
  return runBatch(draftDir, text('batch'), { signal: cancel.signal });
}

function finish(r) {
  printJson({
    ok: r.ok, draftId: r.draftId, batchId: r.batchId, state: r.state,
    images: r.images.map((x) => ({
      imageId: x.imageId, status: x.status, file: x.file, requestId: x.requestId, statusUrl: x.statusUrl, responseUrl: x.responseUrl,
      submits: x.submits, estUsd: x.estUsd, billedUsd: x.billedUsd, error: x.error,
    })),
    submits: r.submits, estUsd: r.estUsd, billedUsd: r.billedUsd, journal: r.journal,
    ...(r.journalError ? { journalError: r.journalError } : {}),
    ...(r.manifestError ? { manifestError: r.manifestError } : {}),
  });
}

async function main() {
  assertKnownArgs(args, KNOWN, USAGE);
  if (args.new !== undefined) return finish(await standaloneNew());
  if (args.draft === undefined) throw bad('nothing to do', USAGE);
  const draftDir = draftDirArg(STUDIO_DIR);
  if (args.batch !== undefined) return finish(await webMode(draftDir));
  return finish(await standaloneFollowUp(draftDir));
}

// Once the tail is written (and the lock released), exit: everything paid for is journalled, and a
// request left running after a cancel (a stalled reference upload, a GET nobody waits for) must not
// hold the job manager's process open.
main().then(() => process.stdout.write('', () => process.exit(0)), (e) => failAndExit(log, e));
