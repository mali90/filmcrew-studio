// The cast creator's server side (tech-design A.2 "Server — new"): every cast draft the web studio
// reads or changes goes through this one service, and the routes (routes/cast-drafts.js) are thin
// shims over it. The engine (src/lib/cast-draft.js, cast-commit.js) owns the file formats and the
// money rules; this file owns WHEN they run, and in what order.
//
// LOAD ORDER. app.js imports this statically, so it may only reach config-free modules: the draft
// and commit engine, the image-model registry, the prompt presets and the server's own estimator.
// image-gen.js, cast-cli.js and llm.js import config.js, which snapshots env at first import — the
// demo server points the transports at its mocks AFTER importing app.js, so a static path to any of
// them would quietly send the demo (and the Playwright e2e) to the real providers. Paid work never
// runs in this process anyway: it runs in CLI children.
//
// ONE WRITER PER draft.json, in two layers:
//   * in-process, a per-draft promise chain (withDraft). EVERY operation on a draft runs in it,
//     reads included, so a read never sees half of a write's read → check → write, and two writes
//     from this server can never lose one another;
//   * across processes, the draft's writer lock (cast-draft.js withDraftLock) — the same one the
//     terminal commands hold. Each write is a SHORT section inside the chain, never held across a
//     child's run. A lock someone else holds is their 409, verbatim, and nothing is written; a lock
//     is never broken or taken over (a person deletes a leftover one, with the path the 409 names).
// Reads never take the lock: a UI poll must not 409 a terminal command, and a GET never writes.
//
// What is shown is always FOLDED: draft.json, plus every batch journal a child wrote since
// (foldJournals), plus reconcile() — a pending job that nobody is running any more is ended here,
// honestly ("nothing was sent", "may have been billed"), never left pending forever. The fold is
// persisted by the next write section on that draft, or by recover() at startup.
//
// THE SET (selection) is the draft's, not a page's: a view that arrives joins it in the fold, once
// (cast-draft.js joinArrivals), and only the folded draft is ever written, so the image and the set it
// joined land on disk together — whichever section writes next. Everything else about the set is the
// person's word (select). A page sends the whole set back, so it says which one it worked from
// (`expect`): one that moved meanwhile — a view arrived, another tab chose another look — is a 409, never
// overwritten unseen.
//
// PAID BATCHES (enqueueBatch, retrieve). Nothing is bought without an explicit route call, and the
// order a child executes is built in ONE section (mutex + lock): re-read and fold the draft, answer a
// repeated clientToken with the batch it already bought, plan (planBatch re-checks every cap), check
// the plan is the one QUOTED (quoteOf: the fingerprint POST …/estimate returned — another tab may
// have changed the model, the brief, the images, or the price list since, or ordered the same
// views), check the provider key, write the immutable request file FIRST (exclusive), then list the
// batch `queued` in draft.json, then queue `cast-images --batch`. runBatch refuses — before any
// request — a batch that draft.json does not list as queued, so a cancel recorded here always wins
// over a late child. The child writes only its journal and images; this service folds them in when
// the job ends.
//
// THE PROFILE DRAFT (enqueueProfile) costs one LLM call and no image spend — never "free". Every
// refusal that would make the answer unusable (not open, an extend draft, no name, a name the save
// would refuse, one already being drafted) is checked in one section BEFORE it is queued on the
// `plan` lane. Its child (`cast-profile --server --job p<N>`) takes no lock and writes only its own
// journal (profile/p<N>.journal.json, claimed before the LLM call, naming the worker's pid) and one
// profile/draft-N.md: the server records the answer the journal names (or, failing that, the child's
// own tail) — never "the newest file in the folder" — judges a lost job by the worker's pid, never the
// queuing server's, and refuses a save, a discard or a delete while it is pending — the paid answer
// would be thrown away. GET …/profile shows the text a save would write, and its revision; an edit of it
// (PUT) replaces the whole text, so like a selection it names the one it was based on (`expect`).
//
// THE SAVE (commit) runs in-process in one section: fold, refuse pending work, answer an earlier save
// with its recorded result, check the person still sees what is being saved (the name, the style, hero and
// views in order, their descriptions), persist the fold (so a replaced edit is set aside first), plan
// (planCommit: #10 cap, #11 prefix takeover, existing bytes), check the profile it would write is the
// revision the person read, and only then applyCommit — which records the plan before the first copy, so
// a crash resumes the same save and never overwrites a file (#12).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ACTIVE_BATCH_STATES, BATCH_ID_RE, BATCH_KINDS, DRAFT_ID_RE, IMAGE_ID_RE, LIMITS, MAX_DRAFT_IMAGES, MAX_REFS, PROFILE_JOB_RE, SAFE_NAME,
  canonicalJson, createDraft, draftDirFor, draftImagePath, draftOwnFile, draftView, foldJournals, imageSpecsFor, isPidAlive, ledgerTotals,
  occupiedImageIds, planBatch, profileJobStatus, readDraft, readProfileJournal, setSelection, withDraftLock, withLock, writeDraft, writeRequest,
} from '../../../src/lib/cast-draft.js';
import { PROFILE_READ_MAX, appendInventory, applyCommit, assertNameFree, characterSlug, planCommit, profileFor, withCastSaveLock, writeCharacterMeta } from '../../../src/lib/cast-commit.js';
import {
  IMAGE_MODELS, IMAGE_MODEL_IDS, IMAGE_PROVIDERS, IMAGE_PROVIDER_LABELS, defaultImageModel, imageCapsFor, normalizeImageModel,
} from '../../../src/lib/image-models.js';
import { STYLE_PRESETS, VIEWS, styleById, viewTextOfPrompt } from '../../../src/lib/cast-prompts.js';
import { interruptedSave, unpublishedReferences } from '../../../src/lib/cast-binding.js';
import { addLocalImage, assertBinding, cacheReferences, characterMeta, readBinding, rememberBinding } from './cast-binding.js';
import { belongs, digest, historyScope, historySnapshot, imageHash } from './cast-history.js';
import { prepareUpload } from './cast-upload.js';
import { IMAGE_PRICES, readEnvVar } from './estimator.js';
import { estimateImageItems, isUsd } from '../../../src/lib/image-pricing.js';

const DRAFT_STATUSES = Object.freeze(['open', 'committing', 'committed', 'discarded']);
const ACTIVE = new Set(ACTIVE_BATCH_STATES);
/** Profile states in which an LLM call may still be under way (its answer would land later). */
const PROFILE_PENDING = new Set(['queued', 'running']);
/** A draft image's file, relative to the draft folder (the engine's own shape). */
const IMAGE_FILE_RE = /^images\/i\d{3}\.(png|jpe?g|webp)$/;
/** A batch POST's double-submit key: one per click, so a repeated request is the same order. */
export const CLIENT_TOKEN_RE = /^[A-Za-z0-9_-]{8,64}$/;
/** A quote's fingerprint (quoteOf): the sha256 of the plan the person was shown, in hex. */
export const QUOTE_RE = /^[0-9a-f]{64}$/;
/** The image outcomes a tail may report as evidence (cast-draft's foldJournals takes the same), and
 *  `not-sent` — a generation's image provably never sent — for a batch that is not a check. */
const EVIDENCE_OUTCOMES = new Set(['done', 'failed', 'refused', 'abandoned']);
/** What a terminal command sees when the studio holds the draft's lock. */
const LOCK_COMMAND = 'the web studio';
/** A deleted draft's folder on its way out (renamed first, then removed): never a draft id. */
const TOMBSTONE_RE = /^\.\d{8}-\d{6}-[0-9a-f]{4}\.deleted-\d+-\d+$/;
/** A character's studio history taken out of the way by a delete that has not happened yet. */
const STAGED_HISTORY_RE = /^\.([a-z0-9][a-z0-9-]{0,63})\.json\.deleting-\d+-\d+$/;
/** A draft taken out of the way by a character delete that has not happened yet (its rollback copy). */
const DELETING_RE = /^\.(\d{8}-\d{6}-[0-9a-f]{4})\.deleting-([a-z0-9][a-z0-9-]{0,63})-(\d+)-\d+$/;
/**
 * The queue kind each batch rides under (the QueueStrip's label). `more` is more looks; a restyle is
 * an edit of one image; a retrieve is its own kind, because a check is GETs only — never a generation.
 */
export const BATCH_QUEUE_KINDS = Object.freeze({
  looks: 'cast-looks', more: 'cast-looks', views: 'cast-views', edit: 'cast-edit', restyle: 'cast-edit', retrieve: 'cast-retrieve',
});
/** The end of a batch that was cancelled before its child claimed the journal (nothing can have left). */
const CANCELLED_UNSENT = 'Cancelled before sending — nothing was sent (no charge).';
/** …and of one with a journal that no process runs any more (its images are settled by the fold). */
const CANCELLED_STRANDED = 'Cancelled — no process was running it any more. Finished images are kept; images that were with the provider may still be billed.';

// ── the profile draft ───────────────────────────────────────────────────────
// A profile draft's job is `cast:<draftId>/p<N>` (N is draft.json's seq.profile; PROFILE_JOB_RE).
/** The only file a profile child may report: a new draft in the draft's own profile folder. */
const PROFILE_DRAFT_RE = /^profile\/draft-(\d+)\.md$/;
const PROFILE_EDITED = 'profile/edited.md';
/** The person's own edit (PUT …/profile); a save caps the profile at 4000 (cast-commit MAX_PROFILE_CHARS). */
const PROFILE_EDIT_MAX = 6000;
/** What a profile draft costs, said the same way everywhere: one LLM call, never "free". */
const PROFILE_NOTE = 'Uses your LLM, no image spend';
const PROFILE_ROW_NOTE = 'LLM profile draft — LLM cost, no image spend';
const PROFILE_LOST = 'The profile draft stopped before it finished — the server stopped or lost the job, so your LLM may already have been called for it. Draft it again if you need one (uses your LLM, no image spend).';
const PROFILE_NEVER_STARTED = 'The profile draft never started — it was still queued when the server stopped or lost it. The LLM was not called. Draft it again if you need one (uses your LLM, no image spend).';
const PROFILE_CANCELLED_UNSENT = 'Cancelled before it started — the LLM was not called.';
const PROFILE_CANCELLED_RUNNING = 'Cancelled while it was being drafted — your LLM may already have been called for it. No profile draft was recorded.';

// Reading a child's refusal out of its stderr tail (src/lib/logger.js prints `[ts] ERR message`).
const ANSI = /\x1b\[[0-9;]*m/g;
const LOG_LINE = /^\[[^\]]*\]\s+(DBG|INF|WRN|ERR)\s+/;
const oneLine = (s, max = 600) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * The refusal a child printed before it exited: its last ERR line (plus the hint line under it, never
 * a stack frame), or its last line when nothing was logged as an error. '' when it printed nothing.
 */
function refusalOf(logTail) {
  const lines = (Array.isArray(logTail) ? logTail : []).map((l) => String(l).replace(ANSI, '').trim()).filter(Boolean);
  if (!lines.length) return '';
  let k = lines.length - 1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (LOG_LINE.exec(lines[i])?.[1] === 'ERR') { k = i; break; }
  }
  const said = [lines[k].replace(LOG_LINE, '')];
  const next = lines[k + 1];
  if (next && !LOG_LINE.test(next) && !/^at\s/.test(next)) said.push(next);
  return oneLine(said.join(' — '));
}

/** A short label a child reported (its LLM provider or model), or null — never a path or a paragraph. */
const labelOf = (v) => (typeof v === 'string' && v.trim() && v.trim().length <= 120 ? v.trim() : null);

/**
 * End a PENDING profile draft on a draft object (mutated in place): `found` are the new
 * profile/draft-N.md files its job produced ({n, file, at, provider, model}), recorded in
 * profile.drafts with one LLM ledger row each — a row ledgerTotals never sums into the image spend.
 * With a new file the profile is `ready` on it; without one it is `failed` with `error`, and keeps
 * the drafts and the file it had. Idempotent per file.
 *
 * "Draft again" over the person's own edit (the profile's file was profile/edited.md when the job was
 * asked for): a new draft REPLACES the text, as the page says — and since a save reads edited.md
 * before any LLM draft, the edit is marked to be set aside (`setAsideEdit`, carried out by save():
 * renamed, never deleted), so what is shown is what is saved. Without a new draft the edit stays the
 * profile: `edited`, with the failure in `error` — not `failed` while the edit is what a save uses.
 */
function landProfile(draft, { found = [], error = null, at }) {
  const { serverPid: _queuedBy, pid: _worker, reviewedEditRev: _reviewed, ...p } = draft.profile ?? {};
  const overEdit = p.file === PROFILE_EDITED;
  const drafts = Array.isArray(p.drafts) ? [...p.drafts] : [];
  const ledger = Array.isArray(draft.ledger) ? [...draft.ledger] : [];
  const added = [];
  for (const f of found) {
    if (drafts.some((x) => x?.file === f.file)) continue;
    drafts.push(f);
    added.push(f);
    // One row per answer the LLM gave: it was called, and that cost is the person's LLM provider's.
    if (!ledger.some((r) => r?.llm && r.file === f.file)) {
      ledger.push({
        ts: f.at ?? at, batchId: null, action: 'profile', provider: f.provider ?? null, model: f.model ?? null, images: 0, submits: 0,
        estUsd: null, billedUsd: null, billedSource: 'none', llm: true, file: f.file, note: PROFILE_ROW_NOTE,
      });
    }
  }
  drafts.sort((a, b) => (Number(a?.n) || 0) - (Number(b?.n) || 0));
  draft.ledger = ledger;
  draft.profile = {
    ...p,
    drafts,
    jobId: null,
    state: added.length ? 'ready' : overEdit ? 'edited' : 'failed',
    file: added.length ? added.at(-1).file : (p.file ?? null),
    error: added.length ? null : error,
    ...(added.length && overEdit ? { setAsideEdit: true } : {}),
  };
  return draft;
}

/**
 * The client's account of a save: the reference file NAMES (never where they live), the profile's
 * name, and the mode. Built from the commit record alone, so a repeat answers with the same body.
 */
function savedResult({ slug, files, profile, mode }) {
  return {
    slug,
    files: (Array.isArray(files) ? files : []).map((f) => ({
      file: path.basename(String(f?.to ?? '')), imageId: f?.imageId ?? null, view: f?.view ?? null, sha256: f?.sha256 ?? null,
    })),
    profile: typeof profile === 'string' && profile ? path.basename(profile) : null,
    mode,
  };
}

// ── refusals ────────────────────────────────────────────────────────────────
// {error, hint} on the wire (app.js's error handler); the engine's own refusals carry statusCode too.
const httpError = (statusCode, message, hint) => Object.assign(new Error(message), { statusCode, ...(hint ? { hint } : {}) });
const bad = (message, hint) => httpError(400, message, hint);
const conflict = (message, hint) => httpError(409, message, hint);
const notFound = () => httpError(404, 'no such draft', 'GET /api/cast/drafts lists them');

/** Run a pure engine builder whose plain Error means "bad input", as a 400. */
function as400(fn, hint) {
  try {
    return fn();
  } catch (e) {
    if (e?.statusCode) throw e;
    throw bad(e?.message ?? String(e), hint);
  }
}

// ── strict bodies ───────────────────────────────────────────────────────────
// An option the server does not read is REFUSED, never ignored: a field silently dropped from a paid
// body ("count": "4", "style" on a restyle, a "model" on a batch) still gets the click billed — for
// something other than what was asked. Every check here runs before anything is written or sent.
const isPlain = (v) => v != null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const TYPES = {
  string: (v) => typeof v === 'string',
  integer: (v) => Number.isInteger(v),
  object: isPlain,
  array: (v) => Array.isArray(v),
  null: (v) => v === null,
};
const TYPE_NAMES = { string: 'text', integer: 'a whole number', object: 'an object', array: 'a list', null: 'null' };

/**
 * Check `body` against `spec` ({field: 'string' | 'string|null' | 'integer!' …}; a trailing `!` makes
 * the field required). Unknown fields and wrong types are a 400 that names the field.
 */
function checkFields(body, spec, what) {
  if (!isPlain(body)) throw bad(`${what} must be a JSON object`, 'nothing was written or sent');
  const allowed = Object.keys(spec);
  for (const k of Object.keys(body)) {
    if (!allowed.includes(k)) {
      throw bad(`${what}: unknown field "${k}"`, `it takes ${allowed.map((a) => `"${a}"`).join(', ')} — nothing was written or sent`);
    }
  }
  for (const [k, rule] of Object.entries(spec)) {
    const required = rule.endsWith('!');
    const types = rule.replace(/!$/, '').split('|');
    if (body[k] === undefined) {
      if (required) throw bad(`${what}: "${k}" is required`, 'nothing was written or sent');
      continue;
    }
    if (!types.some((t) => TYPES[t](body[k]))) {
      throw bad(`${what}: "${k}" must be ${types.map((t) => TYPE_NAMES[t]).join(' or ')} (got ${JSON.stringify(body[k])?.slice(0, 40)})`, 'nothing was written or sent');
    }
  }
  return body;
}

/** The images a draft already lists of the view `planned` would draw: from the same look and, a custom view being
 *  whatever its words say, in the same words. */
function takesOf(draft, planned) {
  const words = (img) => (img.view === 'custom' ? viewTextOfPrompt(img.prompt) : null);
  return (draft.images ?? [])
    .filter((img) => img.role === 'view' && img.view === planned.view && img.parentId === planned.parentId && words(img) === words(planned))
    .map((img) => img.id);
}

/**
 * The fingerprint of EVERYTHING an order would buy, from planBatch's own plan: the provider, the
 * model and its family, the batch kind, and per slot the endpoint, the exact provider arguments (the
 * prompt and the shape's size included — a brief edited in another tab is a different purchase), the
 * source images, the per-image price, then the total and the unknown-price flag. A retrieve's slots
 * are the receipts it would ask about. POST …/estimate returns it; POST …/batches must send it back,
 * and the order is refused when the plan it would place NOW hashes differently — a model switched in
 * another tab, a changed count or view list, a price row that moved. The ids a batch and its new
 * images will get are left out on purpose: another order landing in between moves them without
 * changing what this one buys.
 *
 * Unless it is for the same view. Four more looks are four more looks, but a view is ordered for what
 * the draft has of it: none yet, or takes the person has seen and wants another beside. So a views
 * order's slots also name those takes (takesOf), and one ordered since the price was shown makes this
 * another purchase: a page that has not heard of it is refused, and cannot buy the view twice. They
 * are named by id, whatever became of them: an image that only moves on (pending to done) is no news.
 * @param {object} draft  the folded draft the plan was made on
 * @param {{request:object, draftPatch:{images:object[]}, estUsd:number|null, unknownPrice?:true, skipped?:string[]}} plan
 * @returns {string} 64 hex characters
 */
export function quoteOf(draft, plan) {
  const r = plan.request;
  const planned = (it) => plan.draftPatch.images.find((img) => img.id === it.imageId);
  const items = (r.items ?? []).map((it, slot) => (it.mode === 'retrieve'
    ? {
      slot, imageId: it.imageId, mode: it.mode, provider: it.provider, model: it.model, target: it.target,
      requestId: it.requestId, statusUrl: it.statusUrl, responseUrl: it.responseUrl, estUsd: it.estUsd,
    }
    : {
      slot, mode: it.mode, target: it.target, args: it.args, inputs: it.inputs, inputArg: it.inputArg, shape: it.shape,
      ...(it.inputSha256 ? { inputSha256: it.inputSha256 } : {}),
      role: it.role, view: it.view, parentId: it.parentId, estUsd: it.estUsd,
      ...(r.kind === 'views' ? { takes: takesOf(draft, planned(it)) } : {}),
    }));
  return crypto.createHash('sha256').update(canonicalJson({
    v: 2, draftId: draft.id, kind: r.kind, provider: r.provider, model: r.model, family: r.family, items,
    estUsd: plan.estUsd, unknownPrice: plan.unknownPrice === true, skipped: plan.skipped ?? [],
  })).digest('hex');
}

/** A route that takes no body: nothing, or an empty object — anything else is a mistake. */
function noBody(body, what) {
  if (body == null) return;
  checkFields(body, {}, what);
}

/**
 * The one validator for an image batch body — the paid POST …/batches (`order: true`) and the free
 * POST …/estimate (`order: false`) alike, so a quote and an order can never accept different things.
 *   looks    {kind, count}
 *   more     {kind, imageId, count}
 *   edit     {kind, imageId, instruction} XOR {kind, imageId, preset}
 *   restyle  {kind, imageId}
 *   views    {kind, heroId, views:[{view, expression only for 'expression', text only for 'custom'}]}
 *   retrieve {kind, imageIds?}
 * An order also REQUIRES clientToken (CLIENT_TOKEN_RE) and the `quote` its estimate returned
 * (QUOTE_RE — see quoteOf), and an estimate refuses both: a quote is not an order. Every kind needs
 * the quote, a retrieve included: it buys nothing, but one rule for this route leaves nothing to get
 * wrong (the body-less "Check again" route, which can only ever send GETs, takes none). A model or
 * provider on the body is refused — a batch always runs on the draft's own model, so the model
 * quoted on the page is the model paid for (change it with a PATCH of the draft).
 * Ranges (counts, lengths, known views, image state) are planBatch's to judge: it is the authority,
 * and it runs before anything is written or sent.
 * @param {unknown} body
 * @param {{order?:boolean}} [o]
 */
export function validateBatchBody(body, { order = false } = {}) {
  const what = order ? 'a batch' : 'an estimate';
  if (!isPlain(body)) throw bad(`${what} must be a JSON object`, 'e.g. {"kind":"looks","count":4} — nothing was written or sent');
  for (const k of ['model', 'provider']) {
    if (Object.hasOwn(body, k)) {
      throw bad(`${what} takes no ${k} — a batch always runs on the draft's own model, so the price shown is the price paid`, 'change the draft\'s model first (PATCH /api/cast/drafts/:id {"model": …}) — nothing was written or sent');
    }
  }
  for (const k of ['clientToken', 'quote', 'expectUpdatedAt']) {
    if (!order && Object.hasOwn(body, k)) {
      throw bad(`an estimate takes no ${k} — a quote is not an order`, `send the same body without it to POST …/estimate, or with it to POST …/batches`);
    }
  }
  const { kind } = body;
  if (typeof kind !== 'string' || !BATCH_KINDS.includes(kind)) {
    throw bad(`unknown batch kind ${JSON.stringify(kind ?? null)}`, `one of: ${BATCH_KINDS.join(', ')}`);
  }
  const shapes = {
    looks: { count: 'integer!' },
    more: { imageId: 'string!', count: 'integer!' },
    edit: { imageId: 'string!', instruction: 'string', preset: 'string' },
    restyle: { imageId: 'string!' },
    views: { heroId: 'string!', views: 'array!' },
    retrieve: { imageIds: 'array' },
  };
  checkFields(body, { kind: 'string!', ...shapes[kind], ...(order ? { clientToken: 'string!', quote: 'string!', expectUpdatedAt: 'string' } : {}) }, `${what} (${kind})`);
  if (order && !CLIENT_TOKEN_RE.test(body.clientToken)) {
    throw bad('clientToken must be 8–64 letters, digits, "-" or "_"', 'one fresh token per click: the same token again is the same order, never a second one');
  }
  if (order && !QUOTE_RE.test(body.quote)) {
    throw bad('quote must be the fingerprint POST …/estimate returned for this body', 'get an estimate for the same body, show its price, and send its quote with the order — nothing was written or sent');
  }
  for (const k of ['imageId', 'heroId']) {
    if (body[k] !== undefined && !IMAGE_ID_RE.test(body[k])) throw bad(`${k}: not an image id (${JSON.stringify(body[k]).slice(0, 40)})`, 'image ids look like i003');
  }
  if (kind === 'edit') {
    const hasInstruction = body.instruction !== undefined;
    if (hasInstruction === (body.preset !== undefined)) {
      throw bad(hasInstruction
        ? 'an edit takes an instruction OR a preset, not both — one of them would be dropped and the image still paid for'
        : 'an edit needs an instruction (what to change) or a preset', 'nothing was written or sent');
    }
  }
  if (kind === 'views') {
    if (!body.views.length) throw bad('pick at least one view', 'nothing was written or sent');
    body.views.forEach((v, k) => {
      checkFields(v, { view: 'string!', expression: 'string', text: 'string' }, `view ${k + 1}`);
      // The expression and the custom text each shape only their own view; on any other view they
      // would be dropped from the prompt yet look as if they had been asked for.
      if (v.expression !== undefined && v.view !== 'expression') throw bad(`view ${k + 1}: an expression is only for the "expression" view`, 'nothing was written or sent');
      if (v.text !== undefined && v.view !== 'custom') throw bad(`view ${k + 1}: text is only for the "custom" view`, 'nothing was written or sent');
    });
  }
  if (kind === 'retrieve' && body.imageIds !== undefined) {
    if (!body.imageIds.length) throw bad('imageIds must be a non-empty list', 'or leave it out to check every accepted image');
    for (const id of body.imageIds) {
      if (typeof id !== 'string' || !IMAGE_ID_RE.test(id)) throw bad(`imageIds: not an image id (${JSON.stringify(id)?.slice(0, 40)})`, 'image ids look like i003');
    }
  }
  return body;
}

// ── the service ─────────────────────────────────────────────────────────────
/**
 * @param {object} deps
 * @param {string} deps.root          host repo root
 * @param {string} deps.studioDir     the cast studio (drafts/, characters/)
 * @param {string} deps.profilesDir   character profiles (a save's name must be free here)
 * @param {string} deps.refsDir       reference images (and here)
 * @param {string} deps.elementsRoot  what /api/media/elements/* serves — a draft image gets a URL only inside it
 * @param {string} [deps.envRoot]     where .env lives (read as data, the child's way)
 * @param {object} deps.childEnv      the env every child gets (it outranks .env, as dotenv does)
 * @param {object} deps.mgr           the job manager (its queue is one of the two records of a pending job)
 * @param {object} deps.bus           the event bus
 * @param {(pid:number)=>boolean} [deps.isAlive]
 * @param {object} [deps.prices]      the per-image price table (IMAGE_PRICES; injectable for tests) —
 *                                    read per call, by the quote and the order alike
 * @param {(line:string)=>void} [deps.log]
 */
export function createCastService({
  root, studioDir, profilesDir, refsDir, elementsRoot, envRoot, childEnv, mgr, bus,
  isAlive = isPidAlive, prices = IMAGE_PRICES, log = (line) => console.error(`[cast] ${line}`),
}) {
  const draftsRoot = path.join(studioDir, 'drafts');
  const charactersDir = path.join(studioDir, 'characters');
  const dirs = { profilesDir, refsDir, studioDir };
  const nowIso = () => new Date().toISOString();

  // The settings the next CHILD will run with: dotenv's grammar over <envRoot>/.env, with childEnv
  // ahead of it (dotenv never overwrites a set variable). Read per call: Settings may have just
  // written the file, and the server process never loads it.
  const envGet = (key) => String(readEnvVar(envRoot ?? root, key, childEnv) ?? '').trim();
  /** Which providers have a key — presence only; a key's value never leaves this function. */
  const keys = () => ({
    fal: !!(envGet('FAL_KEY') || envGet('FAL_API_KEY')),
    segmind: !!envGet('SEGMIND_API_KEY'),
  });
  /** IMAGE_CUSTOM_* as a child will read them (custom@<provider> takes its endpoints from here). */
  const customEnv = () => ({ family: envGet('IMAGE_CUSTOM_FAMILY'), t2i: envGet('IMAGE_CUSTOM_T2I'), edit: envGet('IMAGE_CUSTOM_EDIT') });

  // ── the per-draft mutex ──────────────────────────────────────────────────
  const chains = new Map(); // draftId → the tail of its chain (never rejects)
  /** Run `fn` after every earlier operation on this draft has finished — reads included. */
  function withDraft(id, fn) {
    const prev = chains.get(id) ?? Promise.resolve();
    const run = prev.then(fn);
    const tail = run.then(() => {}, () => {});
    chains.set(id, tail);
    tail.then(() => { if (chains.get(id) === tail) chains.delete(id); });
    return run;
  }

  // ── pending jobs ─────────────────────────────────────────────────────────
  // A job is pending while the manager holds it (queued or active) — and, for a job this service
  // queued, until its end event is HANDLED. The manager drops a job the moment its child exits and
  // only then reports the end; without the second record, a read in between would take a batch that
  // just finished (or a profile whose answer is about to be recorded) for one that died.
  // The enqueue sites add the job id here (before draft.json lists the job); an end handler deletes
  // it FIRST, inside the draft's mutex, so that its own fold judges the job as ended.
  const inFlight = new Set();
  /** runId → pid of a child this server started, until its end is handled (see alive()). */
  const ownPids = new Map();
  /** runIds whose child the manager started, until their end is handled (a profile child that never
   *  started cannot have called the LLM). */
  const startedJobs = new Set();
  /** runIds this service asked the manager to cancel: their end is `cancelled`, not `failed`. */
  const cancelRequested = new Set();
  function knownJobs() {
    const q = mgr?.snapshot?.() ?? { active: [], queued: [] };
    return new Set([...inFlight, ...[...(q.active ?? []), ...(q.queued ?? [])].map((j) => j?.runId).filter(Boolean)]);
  }
  /** Every job still pending for one draft (`cast:<id>/…`). */
  const pendingJobsFor = (id) => [...knownJobs()].filter((j) => j.startsWith(`cast:${id}/`));
  /** A profile draft job still pending for one draft, whatever draft.json says. */
  const profileJobFor = (id) => pendingJobsFor(id).find((j) => PROFILE_JOB_RE.test(j.slice(`cast:${id}/`.length))) ?? null;
  /**
   * Liveness as a fold must judge it: a child of ours counts as running until its end is handled. The
   * child may be gone a moment before that; reading its unfinished journal then would show the batch
   * "interrupted" for an instant before the end handler records how it really ended.
   */
  const alive = (pid) => [...ownPids.values()].includes(pid) || isAlive(pid);

  // ── what a job event established, until it is on disk ───────────────────
  // Facts a job event knows and the journal does not: the child's pid and queue slot, the end of a
  // batch that never claimed a journal (refused, never started, cancelled first), and a tail's
  // journalError. Each is normally written at once, in the event's own short write section. When a
  // terminal command holds the draft's lock it waits here instead — applied to every view, written by
  // the next write section on that draft — never written under someone else's lock, never lost.
  const facts = new Map(); // draftId → Map<batchId, {pid?, queueId?, end?:{state,error,at}, report?}>
  // …and the profile draft's, the same way: its child started, or how its job ended.
  const profileFacts = new Map(); // draftId → {jobId, running?:true, end?:{found, error, at}}
  function factOf(draftId, bid) {
    if (!facts.has(draftId)) facts.set(draftId, new Map());
    const byBatch = facts.get(draftId);
    if (!byBatch.has(bid)) byBatch.set(bid, {});
    return byBatch.get(bid);
  }
  /** Every fact held for a draft is on disk now (or about something that is no longer there). */
  const forgetFacts = (draftId) => { facts.delete(draftId); profileFacts.delete(draftId); };

  /** draft.json with the facts still waiting applied — BEFORE the fold, so an end settles its images. */
  function withFacts(raw) {
    const byBatch = facts.get(raw.id);
    const pf = profileFacts.get(raw.id);
    if (!byBatch?.size && !pf) return raw;
    const d = structuredClone(raw);
    for (const b of d.batches ?? []) {
      const f = byBatch?.get(b?.id);
      if (!f) continue;
      if (Number.isInteger(f.pid)) b.pid = f.pid;
      if (f.queueId) b.queueId = f.queueId;
      if (f.evidence && !b.evidence) b.evidence = f.evidence;
      // An end applies only to a batch still pending: once draft.json says it ended, that stands.
      if (f.end && ACTIVE.has(b.state)) Object.assign(b, { state: f.end.state, error: f.end.error, endedAt: f.end.at });
    }
    // …and only to the profile job it is about, while that job is still pending.
    if (pf && d.profile?.jobId === pf.jobId && PROFILE_PENDING.has(d.profile.state)) {
      if (pf.end) landProfile(d, pf.end);
      else if (pf.running) d.profile = { ...d.profile, state: 'running', ...(Number.isInteger(pf.pid) ? { pid: pf.pid } : {}) };
    }
    return d;
  }

  /** …and what only a tail said, AFTER it: the journal decides outcomes; a report is only surfaced. */
  function withReports(draft) {
    const byBatch = facts.get(draft.id);
    if (!byBatch?.size) return draft;
    for (const b of draft.batches ?? []) {
      const report = byBatch.get(b?.id)?.report;
      if (report) {
        b.error = report;
        draft.lastError = report;
      }
    }
    return draft;
  }

  // ── paths ────────────────────────────────────────────────────────────────
  /** drafts/<id> for a well-formed id — a 400 for anything else, before the mutex or the disk. */
  const dirOf = (id) => draftDirFor(studioDir, id);

  /**
   * The draft's folder must be a real folder in the studio. A link out of it (a shared or copied
   * draft) would have this server read and write some other folder's draft.json — and its lock.
   */
  async function assertFolder(dir) {
    let st;
    try {
      st = await fs.promises.lstat(dir);
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') throw notFound();
      throw e;
    }
    if (!st.isDirectory()) {
      throw conflict(`draft ${path.basename(dir)} is not a folder inside the cast studio (it links elsewhere) — the studio never reads or writes through it`,
        'replace the link with the real draft folder, or remove it');
    }
  }

  /** Run `fn` holding the draft's writer lock (a short section, inside the mutex). */
  async function writeSection(dir, fn) {
    try {
      return await withDraftLock(dir, fn, { command: LOCK_COMMAND });
    } catch (e) {
      // The folder went between the check and the lock's mkdir (deleted from a terminal): no draft.
      if (e?.code === 'ENOENT' && !e.statusCode) {
        const still = await fs.promises.lstat(dir).catch(() => null);
        if (!still) throw notFound();
      }
      throw e;
    }
  }

  // ── folding ──────────────────────────────────────────────────────────────
  /**
   * Whether a batch's journal exists: 'present'; 'absent' only when the disk SAYS so (no such file, or
   * no batches folder to hold one); 'unknown' for anything else (a folder it cannot read, an I/O
   * error). Only 'absent' supports "it never started, nothing was sent (no charge)": the journal is
   * claimed before the first request, but a journal nobody can see may still say images were bought.
   */
  const journalState = (dir, bid) => fs.promises.lstat(path.join(dir, 'batches', `${bid}.journal.json`))
    .then(() => 'present', (e) => (e.code === 'ENOENT' || e.code === 'ENOTDIR' ? 'absent' : 'unknown'));
  /** The pid that wrote a batch's request file (the server that queued it), or null. */
  async function requestWriter(dir, bid) {
    try {
      const req = JSON.parse(await fs.promises.readFile(path.join(dir, 'batches', `${bid}.request.json`), 'utf8'));
      return Number.isInteger(req?.pid) ? req.pid : null;
    } catch {
      return null;
    }
  }

  /**
   * End what no one is running any more — on a FOLDED draft (mutated in place; refolded when it
   * ends a batch, so the batch gets its images settled and its one ledger row).
   *
   * A queued or running batch whose job is pending nowhere (not in the manager, not being handled)
   * and that no live process holds, and that has no journal: its child never claimed it, and the
   * journal is claimed before any request is sent — so nothing was sent and it costs nothing. That is
   * the batch that was still queued when the server stopped. One WITH a journal is the fold's to
   * judge (by the pid the journal names); one whose child or whose queuing server (the request's pid)
   * is still alive belongs to that process, and is never ended or killed from here.
   *
   * A pending profile draft whose job is gone the same way is settled from ITS journal (the child's
   * own record, profile/p<N>.journal.json): ended → its answer (or its error) is recorded; claimed and
   * its worker gone → it stopped, and the LLM may have been called; never claimed and no worker → it
   * never started, and the LLM was not called (the claim comes before the call). A worker that is
   * still alive — the child can outlive the server that queued it — keeps it pending: it may yet
   * write its answer. Never "the newest draft-N.md in the folder": a terminal's own run writes those.
   */
  async function reconcile(draft, dir) {
    const known = knownJobs();
    let refold = false;
    for (const b of draft.batches ?? []) {
      if (!ACTIVE.has(b?.state) || typeof b.id !== 'string' || !BATCH_ID_RE.test(b.id)) continue;
      // The job id is derived, never read from draft.json: a hand-edited jobId must not make a lost
      // batch look queued (or point this service at someone else's job).
      if (known.has(`cast:${draft.id}/${b.id}`)) continue;
      if (Number.isInteger(b.pid) && alive(b.pid)) continue;
      if ((await journalState(dir, b.id)) !== 'absent') continue; // a journal (or one nobody can see) is the fold's
      const writer = await requestWriter(dir, b.id);
      if (writer != null && writer !== process.pid && isAlive(writer)) continue; // another live server's queue
      b.state = 'interrupted';
      b.error = 'The batch never started — it was still queued when the server stopped or lost it. Nothing was sent (no charge).';
      refold = true;
    }
    await reconcileProfile(draft, dir, known);
    return refold ? foldJournals(draft, dir, { isAlive: alive }) : draft;
  }

  /**
   * A profile job's journal, or a stand-in for one that cannot be read: `unreadable` — never a
   * recorded failure, since nothing then says whether its worker is still drafting.
   */
  async function profileJournalOf(dir, job) {
    try {
      return await readProfileJournal(dir, job);
    } catch (e) {
      return { unreadable: true, error: `profile/${job}.journal.json cannot be read (${oneLine(e?.message ?? e, 200)})` };
    }
  }

  /**
   * How a profile job ENDED by its journal: the file it names when it is the draft's own regular
   * profile/draft-N.md (and not recorded yet), else its error. `fallback` is the error when the
   * journal names no usable answer.
   */
  async function journalEnd(dir, journal, recorded, { at, fallback, tail = null }) {
    const named = journal?.state === 'done' ? journal : tail;
    const m = PROFILE_DRAFT_RE.exec(typeof named?.file === 'string' ? named.file : '');
    if (m && !recorded.some((x) => x?.file === named.file) && await draftOwnFile(dir, named.file, 'profile').then(() => true, () => false)) {
      return {
        found: [{ n: Number(m[1]), file: named.file, at: (journal?.state === 'done' && journal.endedAt) || at, provider: labelOf(named.provider) ?? labelOf(tail?.provider), model: labelOf(named.model) ?? labelOf(tail?.model) }],
        error: null, at,
      };
    }
    return { found: [], error: fallback, at };
  }

  async function reconcileProfile(draft, dir, known) {
    const p = draft.profile;
    // Derived as the enqueue site builds it, never read from draft.json: a hand-edited jobId naming
    // some other live job must not keep a lost profile draft pending (it blocks a save and a discard).
    const job = `p${Number(draft.seq?.profile) || 0}`;
    if (!p || !PROFILE_PENDING.has(p.state) || known.has(`cast:${draft.id}/${job}`)) return;
    // The worker's own pid (the journal's, else the one recorded when it started) is what says it may
    // still write; the queuing server (`serverPid`) only matters before it ever started.
    const judge = (j) => profileJobStatus(p, j, { workerAlive: alive, serverAlive: (pid) => pid !== process.pid && isAlive(pid) });
    let journal = PROFILE_JOB_RE.test(job) ? await profileJournalOf(dir, job) : null;
    let status = judge(journal);
    // Gone, or claimed and gone: read the record AGAIN now that the worker is known to be dead — it may
    // have ended its journal (or claimed it) and exited between the first read and the pid check, and
    // its answer must not be settled as lost (foldJournals reads a batch's journal again the same way).
    if (status === 'lost' || status === 'never-started') {
      journal = PROFILE_JOB_RE.test(job) ? await profileJournalOf(dir, job) : null;
      status = judge(journal);
    }
    if (status === 'running' || status === 'queued') return;
    if (status === 'unknown') {
      // Its record cannot be read, and no worker pid says it stopped: it may still be drafting a paid
      // answer. It stays pending — a save, a discard or a delete waits — and says why, and the way out.
      draft.profile = { ...p, error: `${journal.error} — whether that profile draft is still being written is unknown, so it stays pending. If no cast-profile is running, delete that file (in drafts/${draft.id}) and the draft is free again.` };
      return;
    }
    const at = nowIso();
    if (status === 'never-started') { landProfile(draft, { found: [], error: PROFILE_NEVER_STARTED, at }); return; }
    const said = journal?.state === 'failed' && journal.error ? `cast-profile stopped: ${scrub(oneLine(journal.error), dir)} — your LLM may have been called for it. Draft it again if you need one (uses your LLM, no image spend).` : PROFILE_LOST;
    landProfile(draft, await journalEnd(dir, status === 'ended' ? journal : null, p.drafts ?? [], { at, fallback: said }));
  }

  /** draft.json as written, and as it stands once every journal and every lost job is accounted for. */
  async function loadFolded(dir) {
    let raw;
    try {
      raw = await readDraft(dir);
    } catch (e) {
      if (e instanceof SyntaxError) {
        throw httpError(500, `draft ${path.basename(dir)}: its draft.json cannot be read (${e.message})`, 'it was damaged or edited by hand — restore it from a backup, or delete the draft folder');
      }
      throw e;
    }
    // A folder copied under another id still names its old draft (and its request files do too):
    // served or written under this id, it would be two drafts sharing one set of paid batches.
    if (raw.id !== path.basename(dir)) {
      throw conflict(`drafts/${path.basename(dir)} holds draft ${raw.id} (a copied folder?) — the studio leaves it alone`, 'move it back under its own id, or delete the copy');
    }
    const folded = withReports(await reconcile(await foldJournals(withFacts(raw), dir, { isAlive: alive }), dir));
    // Check both a live completion and a journal recovered after a restart. A local
    // editor can change the file while the worker runs, or while a fold waits for
    // the writer lock. Only the exact edit reviewed at purchase may be set aside.
    if (PROFILE_PENDING.has(raw.profile?.state) && folded.profile.state === 'ready' && raw.profile.reviewedEditRev !== undefined) {
      const current = await profileFor(dir, '', { maxBytes: PROFILE_READ_MAX }).catch(() => null);
      if (!current || (current.source === PROFILE_EDITED && textRev(current) !== raw.profile.reviewedEditRev)) {
        const p = folded.profile;
        delete p.setAsideEdit;
        p.error = `The local profile changed or could not be checked. Your LLM answer is saved in ${p.file}.`;
        if (current) {
          p.file = PROFILE_EDITED;
          p.state = 'edited';
        }
      }
    }
    return { raw, draft: folded };
  }

  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  /** The revision of a profile text: the sha256 a save records for the profile it writes. */
  const sha256 = (text) => crypto.createHash('sha256').update(String(text)).digest('hex');

  /**
   * writeDraft — and the facts held for this draft are on disk now. Every caller writes a draft it
   * read with loadFolded in the same turn of the draft's mutex, so every fact held was applied to it.
   * A redraft that landed over the person's edit (landProfile's `setAsideEdit`) has the edit set
   * aside FIRST: draft.json never says `ready` on an LLM draft while a save would read edited.md.
   */
  async function save(dir, draft, opts) {
    let next = draft;
    if (draft.profile?.setAsideEdit) {
      await setAsideEdit(dir, draft.profile.file);
      const { setAsideEdit: _done, ...profile } = draft.profile;
      next = { ...draft, profile };
    }
    // updatedAt is the draft's revision (a page shows no price quoted on another one), so a change never stamps
    // the time of the one before it, or earlier: two can share a millisecond, and the clock can step back.
    const last = Date.parse(draft.updatedAt);
    if (opts?.now && Date.parse(opts.now) <= last) opts = { ...opts, now: new Date(last + 1).toISOString() };
    const written = await writeDraft(dir, next, opts);
    forgetFacts(draft.id);
    return written;
  }

  /**
   * "Draft again" replaced the person's edit: profile/edited.md is renamed to
   * profile/edited-before-draft-<N>.md — kept beside the drafts, never deleted or overwritten — so the
   * save reads the new draft the page shows. Nothing to move (already moved, never written) is fine;
   * a profile folder that links out of the draft is left alone (a save refuses that link itself).
   */
  async function setAsideEdit(dir, landedFile) {
    const folder = path.join(dir, 'profile');
    const st = await fs.promises.lstat(folder).catch(() => null);
    if (!st?.isDirectory()) return;
    const from = path.join(folder, 'edited.md');
    if (!(await fs.promises.lstat(from).catch(() => null))) return;
    const n = PROFILE_DRAFT_RE.exec(String(landedFile ?? ''))?.[1] ?? '0';
    let to = path.join(folder, `edited-before-draft-${n}.md`);
    for (let k = 2; await fs.promises.lstat(to).then(() => true, () => false); k += 1) to = path.join(folder, `edited-before-draft-${n}-${k}.md`);
    await fs.promises.rename(from, to);
  }

  // ── the client view ──────────────────────────────────────────────────────
  /**
   * Media URLs for a draft's images, worked out BEFORE draftView (whose urlFor is synchronous). An
   * image gets one only when its file is a regular file in the draft's own images/ folder
   * (draftImagePath — a link out of the draft would serve some other local file). Inside elementsRoot
   * it is served by the existing /api/media/elements/* route, as it always was; a studio set elsewhere
   * (CAST_STUDIO_DIR) has its draft images served by /api/media/studio/* — paid images must always be
   * seen to be chosen.
   */
  async function mediaUrls(dir, draft) {
    const urls = new Map();
    const base = await fs.promises.realpath(elementsRoot).catch(() => null);
    const studio = await fs.promises.realpath(studioDir).catch(() => null);
    const url = (prefix, rel) => `/api/media/${prefix}/${rel.split(path.sep).map(encodeURIComponent).join('/')}`;
    for (const img of draft.images ?? []) {
      if (typeof img?.file !== 'string' || !IMAGE_FILE_RE.test(img.file)) continue;
      const abs = path.join(dir, ...img.file.split('/'));
      let real;
      try { real = await draftImagePath(dir, img.file); } catch { continue; }
      const within = (root, p) => {
        const r = root ? path.relative(root, p) : '';
        return r && !r.startsWith('..') && !path.isAbsolute(r) ? r : null;
      };
      const viaElements = within(base, real) && within(elementsRoot, abs);
      if (viaElements) { urls.set(abs, url('elements', viaElements)); continue; }
      const viaStudio = within(studio, real);
      if (viaStudio) urls.set(abs, url('studio', viaStudio));
    }
    return urls;
  }

  /**
   * The client view. draftView makes the file fields draft-relative; the error TEXTS are said through
   * clientText here — a fold records an fs error verbatim (`its journal could not be read — EACCES …
   * open '/Users/…'`), and a child's journal may carry one too.
   */
  async function viewOf(dir, draft) {
    const [urls, inventory] = await Promise.all([mediaUrls(dir, draft), visibleProfileInventory(dir)]);
    const view = draftView(draft, dir, (abs) => urls.get(abs) ?? null);
    Object.assign(view, inventory);
    if (view.target && view.status === 'open') {
      const reason = restartReason(view);
      if (reason) view.target.restartReason = reason;
    }
    const said = (v) => {
      if (typeof v === 'string') return clientText(v);
      if (isPlain(v) && typeof v.message === 'string') return { ...v, message: clientText(v.message) };
      return v;
    };
    if ('lastError' in view) view.lastError = said(view.lastError);
    for (const x of [...(view.batches ?? []), ...(view.images ?? [])]) if (x && 'error' in x) x.error = said(x.error);
    for (const b of view.batches ?? []) if (b) delete b.evidence; // a record for the fold; its outcomes are in images
    if (view.profile) {
      delete view.profile.setAsideEdit; // a note to save(), not part of the profile
      delete view.profile.reviewedEditRev;
      delete view.profile.jobs; // the double-click record (enqueueProfile), not part of the profile
      if ('error' in view.profile) view.profile.error = said(view.profile.error);
    }
    return view;
  }

  /** Jobs that are still pending on a folded draft: its active batches, and a profile draft in flight. */
  const activeCount = (draft) => (draft.batches ?? []).filter((b) => ACTIVE.has(b?.state)).length
    + (PROFILE_PENDING.has(draft.profile?.state) ? 1 : 0);

  /** Tell the draft's own stream (and the global one) that it changed. The UI refetches; nothing
   *  in an event is load-bearing beyond "this draft moved". */
  function announce(draft, type = 'draft', extra = {}) {
    const status = { draftId: draft.id, status: draft.status, active: activeCount(draft), updatedAt: draft.updatedAt };
    bus.emit(`cast:${draft.id}`, { type, ...status, ...extra });
    const slug = draft.target?.slug ?? draft.commit?.slug;
    bus.emit('*', { type: 'cast-status', ...status, ...(slug && { slug }) });
  }

  // ── writes ───────────────────────────────────────────────────────────────
  /**
   * The one write path for a draft: in the mutex, under the writer lock, against the FOLDED draft.
   * `op(draft)` checks and returns the next draft, or undefined for "nothing to change". A change is
   * written with updatedAt bumped; a fold that moved on (a finished batch, a lost job) is written as
   * it is, so the next reader starts from it. Returns the client view.
   */
  function mutate(id, op, rollback) {
    const dir = dirOf(id);
    return withDraft(id, async () => {
      await assertFolder(dir);
      const { changed, written } = await writeSection(dir, async () => {
        const { raw, draft } = await loadFolded(dir);
        try {
          const next = await op(draft);
          if (next) return { changed: true, written: await save(dir, next, { now: nowIso() }) };
        } catch (err) {
          // Roll back newly placed files while still holding this writer lock.
          // A failure serving the response after a successful save never gets here.
          if (rollback) await rollback();
          throw err;
        }
        if (!same(raw, draft)) return { changed: true, written: await save(dir, draft) };
        return { changed: false, written: draft };
      });
      if (changed) announce(written);
      return { draft: await viewOf(dir, written) };
    });
  }

  /**
   * Fold a draft and write the result if anything moved — and only then take the lock. Used at
   * startup; a draft a terminal command holds is skipped (its 409), never written under its lock.
   */
  function settle(id) {
    const dir = dirOf(id);
    return withDraft(id, async () => {
      await assertFolder(dir);
      const first = await loadFolded(dir);
      if (same(first.raw, first.draft)) return first.draft;
      const written = await writeSection(dir, async () => {
        const { raw, draft } = await loadFolded(dir);
        return same(raw, draft) ? draft : save(dir, draft);
      });
      announce(written);
      return written;
    });
  }

  const assertOpen = (draft, what) => {
    if (draft.target?.promote) throw conflict('Finish adding this reference in Studio history.');
    if (draft.status === 'open') return;
    throw conflict(`this draft is ${draft.status} — it can no longer be ${what}`,
      draft.status === 'committed' ? 'it was saved as a character: start a new draft from the Cast page' : 'start a new draft');
  };

  /**
   * Nothing may be pending: an active batch may still be buying images, and a profile draft's paid
   * LLM answer would be thrown away. Checked on the folded draft AND against the queue.
   */
  function assertIdle(draft, what) {
    const busy = (draft.batches ?? []).filter((b) => ACTIVE.has(b?.state)).map((b) => `${b.id} (${b.state})`);
    if (busy.length) {
      throw conflict(`batch ${busy.join(', ')} is still pending on this draft — its images may yet be bought`, `cancel it, or wait for it to finish, then ${what}`);
    }
    if (PROFILE_PENDING.has(draft.profile?.state)) {
      throw conflict('a profile draft is still being written for this draft — its LLM answer would be thrown away', `wait for it to finish, then ${what}`);
    }
    const jobs = pendingJobsFor(draft.id);
    if (jobs.length) throw conflict(`a job for this draft is still in the queue (${jobs.join(', ')})`, `cancel it, or wait for it to finish, then ${what}`);
  }

  // ── the model choice ─────────────────────────────────────────────────────
  /**
   * The model a draft will run on, validated: `value` when the client names one, else IMAGE_MODEL as
   * a child would read it, else the default for the keys on file. custom@* takes its endpoints from
   * IMAGE_CUSTOM_* NOW, snapshotted into the draft — a later .env change must not re-point a draft
   * whose images were made (and priced) on another endpoint.
   * @returns {{model:string, custom:object|null}}
   */
  function chooseModel(value) {
    let id = value;
    let fromEnv = false;
    if (id === undefined) {
      const env = envGet('IMAGE_MODEL');
      if (env) {
        id = env;
        fromEnv = true;
      } else {
        const k = keys();
        id = defaultImageModel({ hasFal: k.fal, hasSegmind: k.segmind });
      }
    }
    let n;
    try {
      n = normalizeImageModel(id);
    } catch (e) {
      // A bad configured default is named as such: silently falling back would run a model nobody chose.
      throw bad(fromEnv ? `IMAGE_MODEL in your settings is not an image model — ${e.message}` : e.message,
        fromEnv ? 'fix it in Settings, or pick a model for this draft' : 'pick one of the listed models');
    }
    let custom = null;
    if (n.model === 'custom') {
      const c = customEnv();
      custom = { provider: n.provider, family: c.family, t2i: c.t2i, edit: c.edit || null };
      as400(() => imageCapsFor(n.id, { custom }), 'set IMAGE_CUSTOM_FAMILY and IMAGE_CUSTOM_T2I in Settings, or pick a listed model');
    }
    return { model: n.id, custom };
  }

  /** The caps a draft's batches run with (a draft's own snapshot of a custom model included). */
  function capsOf(draft, kind) {
    try {
      return imageCapsFor(draft.model, { custom: draft.custom ?? undefined });
    } catch (e) {
      if (kind === 'retrieve') return undefined; // GETs only: the receipts name their own provider
      throw bad(`this draft's model cannot be used: ${e.message}`, 'pick another model for the draft');
    }
  }

  const slugOrNull = (name) => {
    try { return characterSlug(name); } catch { return null; }
  };

  // ── paid batches ─────────────────────────────────────────────────────────
  /** A batch id from a URL, checked against the engine's own shape before anything is opened. */
  function checkBatchId(bid) {
    if (typeof bid !== 'string' || !BATCH_ID_RE.test(bid)) throw bad(`not a batch id: ${JSON.stringify(String(bid)).slice(0, 40)}`, 'batch ids look like b001');
    return bid;
  }
  function batchIn(draft, bid) {
    const b = (draft.batches ?? []).find((x) => x?.id === bid);
    if (!b) throw httpError(404, `this draft has no batch ${bid}`, 'GET the draft to see its batches');
    return b;
  }

  /** No absolute path leaves the server: a child's words name the draft by id, not by where it lives. */
  const scrub = (text, dir) => String(text ?? '').split(dir).join(`drafts/${path.basename(dir)}`)
    .split(studioDir).join('<studio>').split(`${root}${path.sep}`).join('');

  /**
   * …nor in a refusal. The engine's lock refusals give a terminal the FULL path of the lock to delete
   * (and an fs error names its file); on the wire each place is said relative to the project folder,
   * or as `<studio>/…` (`<profiles>`, `<references>`, `<elements>`) when it lives elsewhere — still
   * enough for a person to find a leftover lock. Longest first, realpaths too (macOS tmp is /private/var).
   */
  function clientText(text) {
    const s = String(text ?? '');
    if (!s.includes(path.sep)) return s;
    const realOr = (p) => { try { return fs.realpathSync(p); } catch { return p; } };
    const roots = [...new Set([path.resolve(root), realOr(root)])];
    const labelOf = (abs, name) => {
      for (const r of roots) {
        const rel = path.relative(r, abs);
        if (!rel) return '.';
        if (!rel.startsWith('..') && !path.isAbsolute(rel)) return rel;
      }
      return name;
    };
    const places = [[studioDir, '<studio>'], [refsDir, '<references>'], [profilesDir, '<profiles>'], [elementsRoot, '<elements>'], [root, '.']]
      .filter(([dir]) => typeof dir === 'string' && dir)
      .flatMap(([dir, name]) => [...new Set([path.resolve(dir), realOr(dir)])].map((abs) => [abs, labelOf(abs, name)]))
      .sort((a, b) => b[0].length - a[0].length);
    return places.reduce((out, [abs, label]) => out.split(abs).join(label), s);
  }
  /** An error a method throws, re-worded by clientText (message and hint) before a route sends it. */
  function forClient(e) {
    if (e instanceof Error) {
      e.message = clientText(e.message);
      if (typeof e.hint === 'string') e.hint = clientText(e.hint);
    }
    return e;
  }

  /**
   * The key the CHILD will need for this request, read as it will read it (childEnv, then .env). A
   * batch that cannot run is refused here — before a request file exists, so nothing is written and
   * nothing is sent — rather than queued to fail.
   */
  function assertKeyFor(request) {
    const k = keys();
    const label = IMAGE_PROVIDER_LABELS[request.provider] ?? request.provider;
    const hint = 'add the key in Settings (or your .env), or switch this draft to a model on a provider you have a key for';
    if (request.provider === 'fal') {
      if (!k.fal) throw bad(`FAL_KEY not set — ${request.model} runs on ${label}. Nothing was sent.`, hint);
      return;
    }
    if (request.provider !== 'segmind') throw bad(`unknown provider ${JSON.stringify(request.provider)} — nothing was sent`, 'pick one of the listed models');
    if (!k.segmind) throw bad(`SEGMIND_API_KEY not set — ${request.model} runs on ${label}. Nothing was sent.`, hint);
    // config.js's own default: Segmind uploads a reference through fal's CDN whenever a fal key is set.
    const uploads = (request.items ?? []).some((it) => (it.inputs ?? []).length > 0);
    const mode = envGet('SEGMIND_UPLOAD_MODE') || (k.fal ? 'fal-storage' : 'data-uri');
    if (uploads && mode === 'fal-storage' && !k.fal) {
      throw bad('FAL_KEY not set — SEGMIND_UPLOAD_MODE=fal-storage uploads the reference image through fal. Nothing was sent.', 'set FAL_KEY, or SEGMIND_UPLOAD_MODE=data-uri');
    }
  }

  /**
   * Request files draft.json never listed: their writer died between the request and the manifest.
   * Every writer of a request file holds this draft's writer lock while it plans (this server and
   * the standalone CLI alike), and this section holds it now — so none of them belongs to a live
   * writer, whatever pid it names. runBatch refuses a batch draft.json does not list, so such a file
   * can never run; planning past its id keeps the draft usable. It is left as it is, as a record.
   */
  async function skipUnlisted(dir, draft) {
    const listed = new Set((draft.batches ?? []).map((b) => b?.id));
    const from = Number(draft.seq?.batch) || 0;
    let n = from;
    while (n < 999) {
      const bid = `b${String(n + 1).padStart(3, '0')}`;
      if (listed.has(bid)) break;
      const there = await fs.promises.lstat(path.join(dir, 'batches', `${bid}.request.json`)).then(() => true, () => false);
      if (!there) break;
      n += 1;
    }
    return n === from ? draft : { ...draft, seq: { ...draft.seq, batch: n } };
  }

  /**
   * One section (mutex + lock) over a FOLDED draft for a paid order. `fn(draft)` plans and queues;
   * a refusal anywhere in it leaves draft.json, the studio and the queue exactly as they were.
   */
  function orderSection(id, dir, fn) {
    return withDraft(id, async () => {
      await assertFolder(dir);
      return writeSection(dir, async () => fn((await loadFolded(dir)).draft));
    });
  }

  /**
   * Plan, price, write and queue one batch on a folded draft (inside orderSection). The order of the
   * writes is the money rule: the request file FIRST and exclusively (the quote IS the work order), then
   * draft.json listing the batch `queued` (what runBatch requires before it sends anything), then the
   * queue. The batch stays `queued` until its child's journal says otherwise.
   */
  async function placeOrder(dir, folded, order, { clientToken = null, quote } = {}) {
    const draft = await skipUnlisted(dir, folded);
    const now = nowIso();
    // planBatch re-checks everything a request may not pass: an open draft, two pending batches,
    // 64 images, 7 references, a finished parent, the counts and lengths. Pure: nothing written yet.
    const occupied = order.kind === 'retrieve' ? undefined : await occupiedImageIds(dir);
    const plan = planBatch(draft, order, { caps: capsOf(draft, order.kind), prices, now, occupied });
    const { request } = plan;
    // …and the plan must be the one the person was quoted, in full: here, before the request file,
    // before draft.json, before the queue. A body that is the same click, but a draft another tab
    // moved to another model (or provider, price, brief, image), is a different purchase.
    if (quote !== undefined && quoteOf(draft, plan) !== quote) {
      throw conflict('this is no longer the order that was quoted — the draft (its model, description, style or images), the order or the price list changed since the price was shown. Nothing was sent and nothing was written.',
        'get a new estimate for it (POST …/estimate), check the price, and order again with that quote');
    }
    assertKeyFor(request);
    const remember = draft.kind === 'extend' && order.kind !== 'retrieve';
    const target = remember ? { ...draft.target, remembered: true } : draft.target;
    const bid = request.batchId;
    const jobId = `cast:${draft.id}/${bid}`;
    try {
      // The writer's pid rides in the request: a request whose writer is a LIVE other server is that
      // server's queue (reconcile), never ended from here.
      await writeRequest(dir, { ...request, pid: process.pid });
    } catch (e) {
      if (e?.code !== 'EEXIST') throw e;
      throw conflict(`batch id ${bid} is already taken on this draft (its request file exists) — nothing was sent and nothing was written`, 'reload the draft and try again; one writer per draft');
    }
    const batches = plan.draftPatch.batches.map((b) => (b.id === bid && clientToken ? { ...b, clientToken } : b));
    inFlight.add(jobId); // pending from before draft.json lists it, so no read in between ends it
    let written;
    try {
      written = await save(dir, { ...draft, ...plan.draftPatch, ...(remember && { target }), batches }, { now });
    } catch (e) {
      inFlight.delete(jobId); // the request file stays an unlisted orphan: it can never run
      throw e;
    }
    const kind = BATCH_QUEUE_KINDS[order.kind];
    let queued;
    let savingPreferences = remember;
    try {
      // Keep the character's previous preferences until both the immutable
      // request and queued manifest are durable. A failure still precedes
      // enqueue and takes the same terminal, never-sent path as a queue error.
      if (remember) await rememberBinding(dirs, written);
      savingPreferences = false;
      queued = mgr.enqueue({
        runId: jobId, lane: 'cast', kind, script: path.join(root, 'src/cli/cast-images.js'),
        args: ['--draft', dir, '--batch', bid], env: { ...childEnv }, cwd: root,
      });
    } catch (e) {
      inFlight.delete(jobId);
      const error = `The image job could not be queued (${oneLine(e?.message ?? e, 200)}) — nothing was sent (no charge).`;
      if (savingPreferences) written = { ...written, target: draft.target };
      const ended = { ...written, batches: written.batches.map((b) => (b.id === bid ? { ...b, state: 'failed', error, endedAt: nowIso() } : b)) };
      announce(await save(dir, await foldJournals(ended, dir, { isAlive: alive }), { now: nowIso() }));
      throw httpError(500, error, 'see the server log');
    }
    announce(written);
    jobStatus(draft.id, bid, jobId, kind, 'queued');
    return {
      batch: written.batches.find((b) => b.id === bid),
      queued: { id: queued.id, position: queued.position },
      estUsd: plan.estUsd,
      ...(plan.unknownPrice ? { unknownPrice: true } : {}),
      ...(plan.skipped ? { skipped: plan.skipped } : {}),
    };
  }

  /** A job's end, on the global stream (the queue strip) and on the draft's own. */
  function jobStatus(draftId, batchId, runId, kind, state, message) {
    const said = message ? { message: clientText(message) } : {};
    bus.emit('*', { type: 'job-status', jobId: runId, draftId, batchId, kind: kind ?? null, state, ...said });
    bus.emit(`cast:${draftId}`, { type: 'batch', draftId, batchId, state, ...said });
  }

  /**
   * Write what a job event established (see `facts`) in a short write section of its own. Any refusal
   * — a terminal command holding the lock, above all — leaves it in memory, applied to every view.
   * @returns {Promise<object|null>} the draft as it now reads, written or not
   */
  async function persist(id, { touch = false } = {}) {
    const dir = dirOf(id);
    try {
      await assertFolder(dir);
      const written = await writeSection(dir, async () => {
        const { raw, draft } = await loadFolded(dir);
        if (!same(raw, draft)) return save(dir, draft, touch ? { now: nowIso() } : undefined);
        forgetFacts(id);
        return draft;
      });
      announce(written);
      return written;
    } catch (e) {
      log(`draft ${id}: a job update waits in memory for the next write — ${e?.message ?? e}`);
      try {
        await assertFolder(dir);
        return (await loadFolded(dir)).draft;
      } catch (gone) {
        // The draft folder is gone (deleted from a terminal): there is nothing left to write them to.
        if (gone?.statusCode === 404) forgetFacts(id);
        return null;
      }
    }
  }

  /** Why a job that ended WITHOUT a journal ended. No journal means no request: it is claimed first. */
  function unsentEnd(evt, dir) {
    const said = scrub(refusalOf(evt.logTail), dir);
    if (/nothing was (sent|fetched) \(no charge\)/i.test(said)) return said;
    if (said) return `cast-images refused the batch before sending anything: ${said}${/nothing was (sent|fetched)/i.test(said) ? '' : ' — nothing was sent'} (no charge).`;
    const why = evt.type === 'done' ? 'ended without recording its batch' : `could not run (${scrub(oneLine(evt.message ?? 'no reason given', 300), dir)})`;
    return `The image job ${why} — nothing was sent (no charge).`;
  }

  /**
   * 'start': the child's pid and the queue slot. NEVER the state: runBatch runs only a batch that
   * draft.json lists as `queued`, and the child reads that after this event. The view says `running`
   * once the child's journal does (it is claimed only after that check).
   */
  async function batchStarted(draftId, bid, runId, evt) {
    const f = factOf(draftId, bid);
    if (Number.isInteger(evt.pid)) f.pid = evt.pid;
    if (typeof evt.jobIdRef === 'string') f.queueId = evt.jobIdRef;
    await persist(draftId);
    jobStatus(draftId, bid, runId, evt.kind, 'running');
  }

  /**
   * A protocol line: nothing is read or written (the child owns its journal); the draft's stream is
   * told. No fold per line — a batch of 8 prints some 24, each queued in the draft's mutex ahead of
   * the person's own requests; the UI refetches the draft on any event anyway.
   */
  function batchProgress(draftId, bid, evt) {
    if (evt.batchId !== bid) return; // a line about another batch is not this job's to report
    const base = { draftId, batchId: bid };
    if (evt.type === 'cast-image') bus.emit(`cast:${draftId}`, { type: 'image', ...base, imageId: evt.imageId, state: evt.state });
    else bus.emit(`cast:${draftId}`, { type: 'batch', ...base, state: 'running' });
  }

  /**
   * 'done' / 'error': the JOURNAL is the authority — folded, never the tail's account of the images.
   * With no journal the child sent nothing (the journal is claimed before the first request): the
   * batch is `cancelled` when this service asked for that, otherwise `failed` with the child's own
   * refusal — and the fold then settles its images `not-sent` and records a ledger row of 0. A tail
   * that says the journal could not be written is surfaced on the batch and the draft, never dropped.
   */
  async function batchEnded(draftId, bid, runId, evt) {
    // The manager dropped the job before it reported the end: from here on it is pending nowhere.
    inFlight.delete(runId);
    ownPids.delete(runId);
    startedJobs.delete(runId);
    const askedToCancel = cancelRequested.delete(runId);
    const dir = dirOf(draftId);
    const journal = await journalState(dir, bid);
    // A cancelled child's tail counts as much as a finished one's: cast-images stops on SIGTERM and
    // still prints what it bought (the manager passes it on), and when its journal could not be
    // written that tail is the only full record.
    const tail = (evt.type === 'done' || evt.cancelled) && evt.result && typeof evt.result === 'object' ? evt.result : null;
    if (journal === 'absent') {
      factOf(draftId, bid).end = askedToCancel
        ? { state: 'cancelled', error: CANCELLED_UNSENT, at: nowIso() }
        : { state: 'failed', error: unsentEnd(evt, dir), at: nowIso() };
    } else if (journal === 'unknown') {
      // Its journal cannot be seen: whether anything was sent is unknown, so it is not ended here
      // ("nothing was sent" could be false) — it stays pending, saying why, until the journal can be
      // read (the next fold settles it from there). A tail's outcomes are still kept as evidence.
      factOf(draftId, bid).report = `The image job ended, but its journal (batches/${bid}.journal.json) cannot be read — whether its images were sent and billed is unknown, so the batch stays pending until that file can be read. Check the draft folder's permissions.`;
      if (tail) {
        const evidence = await evidenceOf(dir, draftId, bid, tail);
        if (evidence) factOf(draftId, bid).evidence = evidence;
      }
    } else if (tail) {
      const problem = tail.journalError ?? tail.manifestError ?? (tail.ok === false ? 'the image job reported a problem with its own record (ok:false) — its journal is what is shown' : null);
      if (problem) factOf(draftId, bid).report = scrub(oneLine(problem), dir);
      // Its journal could not be written to the end: the tail is the only full record of what was
      // paid for. Its outcomes are kept as evidence on the batch, for the images the journal left
      // unsettled (foldJournals) — never over an outcome the journal holds.
      if (tail.journalError || tail.ok === false) {
        const evidence = await evidenceOf(dir, draftId, bid, tail);
        if (evidence) factOf(draftId, bid).evidence = evidence;
      }
    }
    const draft = await persist(draftId, { touch: true });
    const b = draft?.batches?.find((x) => x?.id === bid);
    jobStatus(draftId, bid, runId, evt.kind, b?.state ?? (evt.type === 'done' ? 'done' : 'failed'), b?.error ?? undefined);
  }

  /**
   * The outcomes a tail reports, as evidence for foldJournals — each one checked, since a tail is a
   * child's word: an image of THIS batch, an outcome state, a `done` file that is the draft's own
   * regular images/<id>.<ext>, a short request id and its receipt URLs, its submit count, a dollar
   * figure, a one-line error. Null when none.
   */
  async function evidenceOf(dir, draftId, bid, tail) {
    let batch;
    try { batch = (await readDraft(dir)).batches?.find((b) => b?.id === bid); } catch { return null; }
    const ids = new Set(Array.isArray(batch?.imageIds) ? batch.imageIds : []);
    const images = {};
    for (const x of Array.isArray(tail.images) ? tail.images : []) {
      if (!x || typeof x !== 'object' || !ids.has(x.imageId)) continue;
      if (!EVIDENCE_OUTCOMES.has(x.status) && !(x.status === 'not-sent' && batch.kind !== 'retrieve')) continue;
      const e = { status: x.status };
      if (x.status === 'done') {
        const ok = typeof x.file === 'string' && new RegExp(`^images/${x.imageId}\\.(png|jpe?g|webp)$`).test(x.file)
          && await draftImagePath(dir, x.file).then(() => true, () => false);
        if (!ok) continue; // a done image with no file of its own is no evidence of anything
        e.file = x.file;
        e.error = null;
      }
      if (typeof x.requestId === 'string' && x.requestId && x.requestId.length <= 200) e.requestId = x.requestId;
      // The receipt "Check again" asks with (its URLs need not be the endpoint's own): an accepted,
      // paid image stays retrievable. A retrieve still sends the key only to the provider's origin.
      for (const k of ['statusUrl', 'responseUrl']) {
        if (typeof x[k] === 'string' && x[k].length <= 2000 && /^https?:\/\/\S+$/i.test(x[k])) e[k] = x[k];
      }
      if (isUsd(x.billedUsd)) e.billedUsd = x.billedUsd;
      // What it may have cost: the journal's last word can be a stale "submitted" (1) for a request
      // the provider provably never took (0) — counted as possibly billed it would overstate the spend.
      if (Number.isInteger(x.submits) && x.submits >= 0 && x.submits <= 10) e.submits = x.submits;
      if (x.status !== 'done' && x.error && typeof x.error === 'object' && typeof x.error.message === 'string') {
        e.error = { kind: typeof x.error.kind === 'string' ? x.error.kind.slice(0, 40) : 'unknown', message: scrub(oneLine(x.error.message), dir) };
      }
      images[x.imageId] = e;
    }
    if (!Object.keys(images).length) return null;
    // The end state only when every image of the batch has a checked outcome — and then derived from
    // those, never taken from the tail's word; otherwise the fold says it stopped (`interrupted`).
    const all = [...ids].every((i) => images[i]);
    const done = [...ids].filter((i) => images[i]?.status === 'done').length;
    const state = !all ? null : tail.state === 'cancelled' ? 'cancelled' : done === ids.size ? 'done' : done ? 'partial' : 'failed';
    return { state, images, at: nowIso(), source: 'tail' };
  }

  /** `cast:<draftId>/<job>` → {draftId, job}, or null. */
  function parseJob(runId) {
    if (typeof runId !== 'string' || !runId.startsWith('cast:')) return null;
    const [draftId, job, ...rest] = runId.slice(5).split('/');
    return !rest.length && DRAFT_ID_RE.test(draftId ?? '') && typeof job === 'string' ? { draftId, job } : null;
  }

  /** A live process this service did not start that holds the batch: its child's, or its queuing server's. */
  const foreignOwner = (batch, writer) => [batch.pid, writer].find((p) => Number.isInteger(p) && p > 0 && p !== process.pid && isAlive(p)) ?? null;

  /**
   * Cancel one batch. The draft's lock is taken FIRST: while a terminal command holds it nothing is
   * cancelled at all (a cancel that could not be recorded would leave a queued batch with no job).
   *   queued in the manager → removed before it ever started, and recorded `cancelled` before this
   *                           returns — so a late child for it refuses before any request
   *   running               → SIGTERM only; the CLI sends nothing new, leaves accepted images
   *                           `abandoned` (retrievable), and the end event folds its journal
   *   unknown to the manager → with a live process this server did not start, a 409 naming it (it
   *                           is never killed from here); otherwise ended here, folded as it stands
   *   already ended         → {cancelled:false, state}: nothing changes
   */
  function cancelBatch(id, bid, body) {
    const dir = dirOf(id);
    checkBatchId(bid);
    noBody(body, 'a cancel');
    return withDraft(id, async () => {
      await assertFolder(dir);
      const out = await writeSection(dir, async () => {
        const { draft } = await loadFolded(dir);
        const batch = batchIn(draft, bid);
        if (!ACTIVE.has(batch.state)) return { cancelled: false, state: batch.state };
        const runId = `cast:${id}/${bid}`;
        cancelRequested.add(runId);
        const how = mgr.cancel(runId);
        if (how === 'active') return { cancelled: true, state: batch.state };
        let hasJournal = false;
        if (how !== 'queued') {
          cancelRequested.delete(runId); // no end event will come for a job the manager does not hold
          // It has just ended, and its end is queued behind this section: that handler records it.
          if (inFlight.has(runId)) return { cancelled: false, state: batch.state };
          const owner = foreignOwner(batch, await requestWriter(dir, bid));
          if (owner) {
            throw conflict(`batch ${bid} is held by another process (pid ${owner}) that this server did not start — it is never stopped from here`,
              `stop pid ${owner} yourself if it is yours, or wait for it to finish`);
          }
          const journal = await journalState(dir, bid);
          if (journal === 'unknown') {
            throw conflict(`batch ${bid}'s journal cannot be read — whether it sent anything is unknown, so it is not ended from here; nothing was cancelled`,
              'check the draft folder\'s permissions, then cancel again');
          }
          hasJournal = journal === 'present';
        }
        factOf(id, bid).end = { state: 'cancelled', error: hasJournal ? CANCELLED_STRANDED : CANCELLED_UNSENT, at: nowIso() };
        const written = await save(dir, (await loadFolded(dir)).draft, { now: nowIso() });
        return { cancelled: true, state: written.batches.find((b) => b.id === bid)?.state ?? 'cancelled', written };
      });
      const { written, ...answer } = out;
      if (written) announce(written);
      return answer;
    });
  }

  // ── the profile draft ────────────────────────────────────────────────────
  /** An extend draft never changes its character's profile (an append save reads none). */
  const assertNotExtend = (draft, what) => {
    if (draft.kind !== 'extend') return;
    throw conflict(`this draft adds images to ${draft.target?.name ?? 'an existing character'}, whose profile it never changes — ${what}`,
      'edit the character\'s profile on its page instead');
  };

  /** A profile draft still pending on a folded draft, or in the queue: one at a time per draft. */
  function assertNoProfileJob(draft, what) {
    if (PROFILE_PENDING.has(draft.profile?.state) || profileJobFor(draft.id)) {
      throw conflict(`a profile draft is already being written for this draft — ${what}`, 'wait for it to finish (it uses your LLM, no image spend)');
    }
  }

  /**
   * The draft's profile folder — a REAL folder inside the draft (lstat, never followed), created
   * when missing and `create` is set. A link out of the draft would have a profile written into, or
   * read from, some other folder. Returns its path, or null when it is missing and not created.
   */
  async function profileFolder(dir, { create = false } = {}) {
    const folder = path.join(dir, 'profile');
    let st = await fs.promises.lstat(folder).catch((e) => (e.code === 'ENOENT' ? null : Promise.reject(e)));
    if (!st && create) {
      await fs.promises.mkdir(folder).catch((e) => { if (e.code !== 'EEXIST') throw e; });
      st = await fs.promises.lstat(folder);
    }
    if (st && !st.isDirectory()) {
      throw conflict(`this draft's profile folder links elsewhere (or is not a folder) — the studio never reads or writes a profile through it`,
        'replace profile/ with a real folder inside the draft');
    }
    return st ? folder : null;
  }

  // Neither a standalone answer nor a manual edit has to touch draft.json. Bind
  // discard to both. Only numbered answers are evidence of an LLM draft.
  async function profileInventoryOf(dir) {
    const folder = await profileFolder(dir);
    if (!folder) return {};
    const files = [];
    let hasProfileDraft = false;
    for (const file of (await fs.promises.readdir(folder)).sort()) {
      const edited = `profile/${file}` === PROFILE_EDITED;
      if (!edited && !PROFILE_DRAFT_RE.test(`profile/${file}`)) continue;
      const st = await fs.promises.lstat(path.join(folder, file), { bigint: true });
      if (!st.isFile()) continue;
      const entry = [file, String(st.ino), String(st.size), String(st.mtimeNs), String(st.ctimeNs)];
      if (!edited) hasProfileDraft = true;
      else if (st.size <= PROFILE_READ_MAX) {
        // An editor may preserve the size and timestamps. Hash the actual text
        // with the same bounded, link-safe reader used for profile confirmation.
        const edit = await profileFor(dir, '', { maxBytes: PROFILE_READ_MAX });
        if (edit.source !== PROFILE_EDITED) continue; // blank text is no edit
        entry.push(textRev(edit));
      }
      files.push(entry);
    }
    return files.length ? { profileVersion: sha256(JSON.stringify(files)), hasProfileDraft } : {};
  }

  // A damaged profile folder must not hide the draft's images. Deletion always checks
  // the real inventory again under the writer lock and refuses an unreadable folder.
  const visibleProfileInventory = (dir) => profileInventoryOf(dir).catch(() => ({}));

  let tmpSeq = 0;
  /**
   * Replace `file` with `text` through a sibling temp file: exclusive create (never through a link
   * planted at the temp name), then rename — which replaces a link at `file` itself and never writes
   * through it. A reader sees the old text or the new, never half.
   */
  async function replaceFile(file, text) {
    const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${++tmpSeq}.tmp`);
    try {
      await fs.promises.writeFile(tmp, text, { flag: 'wx' });
      await fs.promises.rename(tmp, file);
    } catch (e) {
      await fs.promises.rm(tmp, { force: true }).catch(() => {});
      throw e;
    }
  }

  /** The profile a save would write now, as GET …/profile shows it: a redraft that replaced the person's edit and
   *  is not on disk yet is read as the save will read it. (Check profileFolder first.) */
  const shownProfile = (dir, draft) => profileFor(dir, String(draft.brief?.name ?? '').trim(),
    { maxBytes: PROFILE_READ_MAX, skipEdited: draft.profile?.setAsideEdit === true });
  /** The revision of a profile text as an edit names it: the sha256 of all of it (`rev` is of the 4000 characters a
   *  save keeps), and null for the template, which is no text of the draft's own and follows the name. */
  const textRev = ({ source, raw }) => (source === 'template' ? null : sha256(raw));
  /** The person's own text as its file has it, blank included; null without one, or when a redraft replaced it. */
  const ownText = (dir, draft) => (draft.profile?.setAsideEdit ? null
    : draftOwnFile(dir, PROFILE_EDITED, 'profile').then((file) => fs.promises.readFile(file, 'utf8')).catch(() => null));

  /** A profile job's state, on the global stream (the queue strip) and on the draft's own. */
  function profileStatus(draftId, runId, state, extra = {}) {
    const said = extra.message ? { message: clientText(extra.message) } : {};
    bus.emit('*', { type: 'job-status', jobId: runId, draftId, batchId: null, kind: 'cast-profile', state, ...said });
    bus.emit(`cast:${draftId}`, { type: 'profile', draftId, state: extra.profileState ?? state, ...said });
  }

  /** 'start': the LLM call is under way — `running`, with the WORKER's pid, written in a short section of its own. */
  async function profileStarted(draftId, runId, evt) {
    const f = profileFacts.get(draftId);
    profileFacts.set(draftId, { ...(f?.jobId === runId ? f : {}), jobId: runId, running: true, ...(Number.isInteger(evt?.pid) ? { pid: evt.pid } : {}) });
    await persist(draftId);
    profileStatus(draftId, runId, 'running');
  }

  /**
   * Why a profile job ended WITHOUT a new profile draft — and whether the LLM can have been called.
   * Its journal decides that: the child claims it before the LLM call, so a job that never claimed
   * one (never started, or refused in its own pre-LLM checks) did not call the LLM; one that did may
   * have, whatever it printed.
   */
  function profileFailure(evt, { started, askedToCancel, claimed, journal, dir }) {
    const mayHave = ' — your LLM may have been called for it. Draft it again if you need one (uses your LLM, no image spend).';
    if (askedToCancel) return claimed ? PROFILE_CANCELLED_RUNNING : PROFILE_CANCELLED_UNSENT;
    if (!started) return `The profile job could not run (${scrub(oneLine(evt.message ?? 'no reason given', 300), dir)}) — the LLM was not called.`;
    const said = evt.type === 'done' ? '' : scrub(refusalOf(evt.logTail), dir);
    if (!claimed) {
      const why = said || (evt.type === 'done' ? 'it ended without reporting a profile draft' : scrub(oneLine(evt.message ?? 'no reason given', 300), dir));
      return `cast-profile refused before calling the LLM: ${why}${/LLM was not called/i.test(why) ? '' : ' — the LLM was not called.'}`;
    }
    if (journal?.state === 'failed' && journal.error) return `cast-profile stopped: ${scrub(oneLine(journal.error), dir)}${mayHave}`;
    if (journal?.unreadable) return `The profile job ended, but ${journal.error}${mayHave}`;
    if (said) return `cast-profile stopped: ${said}${mayHave}`;
    if (evt.type === 'done') return `The profile job ended without reporting a profile draft${mayHave}`;
    return `The profile job stopped (${scrub(oneLine(evt.message ?? 'no reason given', 300), dir)})${mayHave}`;
  }

  /**
   * 'done' / 'error': the job's JOURNAL names its answer (profile/draft-N.md, checked to be the
   * draft's own regular file); the tail — this very child's own words — stands in when the journal
   * could not be ended. Never "the newest file in the folder": a terminal's run, or an earlier job,
   * wrote those. The end is a fact applied to every view and written in a short section — or held in
   * memory while a terminal command holds the lock — and never left pending.
   */
  async function profileEnded(draftId, runId, evt) {
    const started = startedJobs.has(runId);
    const askedToCancel = cancelRequested.delete(runId);
    const dir = dirOf(draftId);
    const job = runId.slice(`cast:${draftId}/`.length);
    const at = nowIso();
    let end;
    try {
      await assertFolder(dir);
      // As written, unfolded: what is recorded already (the reconcile in a fold would end this very
      // job as "lost" — it is not pending anywhere but here).
      const recorded = (await readDraft(dir)).profile?.drafts ?? [];
      const journal = await profileJournalOf(dir, job);
      const tail = evt.type === 'done' && evt.result && typeof evt.result === 'object' && evt.result.ok !== false
        && (evt.result.draftId == null || evt.result.draftId === draftId) ? evt.result : null;
      // A tail counts only for a job that claimed its journal: one that never did wrote no answer.
      end = await journalEnd(dir, journal, recorded, {
        at, tail: journal ? tail : null,
        fallback: profileFailure(evt, { started, askedToCancel, claimed: !!journal, journal, dir }),
      });
    } finally {
      // From here on the job is pending nowhere: the fact below (or, failing that, a fold) ends it.
      inFlight.delete(runId);
      ownPids.delete(runId);
      startedJobs.delete(runId);
    }
    profileFacts.set(draftId, { jobId: runId, end });
    const draft = await persist(draftId, { touch: true });
    const p = draft?.profile;
    const state = end.found.length ? 'done' : askedToCancel ? 'cancelled' : 'failed';
    profileStatus(draftId, runId, state, { profileState: p?.state ?? (end.found.length ? 'ready' : 'failed'), message: end.error ?? undefined });
  }

  /**
   * Cancel a profile draft job (the queue's cancel). Queued: removed before it starts — the LLM was
   * never called — and recorded before this returns. Running: SIGTERM; the LLM may already have been
   * called, and a draft the child got to write is still recorded by its end.
   */
  function cancelProfile(id, runId) {
    const dir = dirOf(id);
    return withDraft(id, async () => {
      await assertFolder(dir);
      const out = await writeSection(dir, async () => {
        const { draft } = await loadFolded(dir);
        const p = draft.profile ?? {};
        if (p.jobId !== runId || !PROFILE_PENDING.has(p.state)) return { cancelled: false, state: p.state ?? 'none' };
        cancelRequested.add(runId);
        const how = mgr.cancel(runId);
        if (how === 'active') return { cancelled: true, state: p.state };
        if (how !== 'queued') {
          // Not in the manager: its end is already queued behind this section, which records it.
          cancelRequested.delete(runId);
          return { cancelled: false, state: p.state };
        }
        profileFacts.set(id, { jobId: runId, end: { found: [], error: PROFILE_CANCELLED_UNSENT, at: nowIso() } });
        const written = await save(dir, (await loadFolded(dir)).draft, { now: nowIso() });
        return { cancelled: true, state: written.profile?.state ?? 'failed', written };
      });
      const { written, ...answer } = out;
      if (written) announce(written);
      return answer;
    });
  }

  // ── deleting a character's saved drafts ──────────────────────────────────

  /**
   * Whether the character a saved draft was saved as still has its profile — the thing the Cast page
   * deletes it by. Anything but a plain "no such file" (a slug that is not one, an unreadable folder)
   * counts as still there: when in doubt, the draft stays with its character.
   */
  async function characterRemains(draft) {
    const slug = draft.target?.slug ?? draft.commit?.slug;
    if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug)) return true;
    try {
      await fs.promises.lstat(path.join(profilesDir, `${slug}.md`));
      return true;
    } catch (e) {
      return e?.code !== 'ENOENT';
    }
  }

  // Session reopening needs registration order. Lock acquisition needs sorted ids.
  const registeredIds = (ids) => [...new Set(ids.filter((id) => typeof id === 'string' && DRAFT_ID_RE.test(id)))];

  /**
   * The draft ids characters/<slug>.json lists (well-formed ones only — never a path), sorted; [] when
   * there is no such file (a character made by hand). A file that cannot be read, is not JSON, or is
   * not this character's history is a 409: which drafts go with the character is then unknown, and a
   * delete that took it for "no history" would orphan the drafts it lists.
   */
  async function listedIn(charFile, slug) {
    const unknown = (why) => conflict(`characters/${slug}.json ${why} — so which drafts go with ${slug} is unknown, and nothing is deleted while it is`,
      'restore that file (or fix its permissions); if it is not this character\'s history, move it out of the studio');
    let text;
    try {
      if (!(await fs.promises.lstat(charFile)).isFile()) throw unknown('is not a plain file');
      text = await fs.promises.readFile(charFile, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') return [];
      throw unknown(`cannot be read (${e.code ?? e.message})`);
    }
    let j;
    try { j = JSON.parse(text); } catch (e) { throw unknown(`is not valid JSON (${oneLine(e.message, 120)})`); }
    if (!j || typeof j !== 'object' || j.slug !== slug || !Array.isArray(j.draftIds)) throw unknown('is not this character\'s history (no slug or draftIds of its own)');
    return registeredIds(j.draftIds).sort();
  }

  /** The drafts a character was saved from, as its history lists them: real folders, saved as `slug`. */
  async function savedDraftsOf(slug) {
    const charFile = path.join(studioDir, 'characters', `${slug}.json`);
    const listed = await listedIn(charFile, slug);
    const candidates = [];
    for (const draftId of listed) {
      const dir = dirOf(draftId);
      const st = await fs.promises.lstat(dir).catch(() => null);
      if (!st?.isDirectory()) continue; // gone, or a link out of the studio: never followed
      try {
        const d = await readDraft(dir);
        if (d.id === draftId && belongs(d, slug)) candidates.push(draftId);
      } catch { /* unreadable: not provably this character's — left alone */ }
    }
    return { charFile, listed, candidates: candidates.sort() };
  }

  /**
   * Whether a saved draft still goes with a character: one whose profile exists AND whose studio
   * history lists THIS draft. A character of the same name created later (its predecessor deleted
   * with its drafts kept) does not own it — its own delete would never take it, so it is deletable on
   * its own. A history that cannot be read is listedIn's 409: when in doubt, nothing is deleted.
   */
  async function historyHolds(draft) {
    if (!(await characterRemains(draft))) return false;
    const slug = draft.target?.slug ?? draft.commit?.slug;
    if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug)) return true;
    return (await listedIn(path.join(studioDir, 'characters', `${slug}.json`), slug)).includes(draft.id);
  }

  /**
   * Run `fn(held)` holding EVERY draft in `ids` — its mutex and its writer lock, taken in id order
   * (so two of these never wait on each other) — with each one's folded draft. A lock someone else
   * holds is their 409 and nothing runs; a folder that went away (or became a link) meanwhile is
   * skipped, never followed.
   */
  function holdDrafts(ids, fn, held = []) {
    if (!ids.length) return fn(held);
    const [id, ...rest] = ids;
    const dir = dirOf(id);
    return withDraft(id, async () => {
      const st = await fs.promises.lstat(dir).catch(() => null);
      if (!st?.isDirectory()) return holdDrafts(rest, fn, held);
      return writeSection(dir, async () => holdDrafts(rest, fn, [...held, { id, dir, draft: (await loadFolded(dir)).draft }]));
    });
  }

  // History reads never hold a writer lock. For Add/Delete, the same calculation
  // is repeated with the known sessions locked in id order, then the save lock.
  async function readSessions(slug) {
    const { candidates } = await savedDraftsOf(slug);
    const sessions = [];
    for (const id of candidates) {
      const dir = dirOf(id);
      const draft = await withDraft(id, async () => {
        await assertFolder(dir);
        return (await loadFolded(dir)).draft;
      });
      if (belongs(draft, slug)) sessions.push({ id, dir, draft });
    }
    return sessions;
  }

  // Match Studio history by content: filenames can be reused after unlinking.
  // Only read the current references if an open session has a finished view.
  async function waitingViews(slug, filenames) {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug)) return 0;
    const meta = await characterMeta(studioDir, slug);
    if (!meta) return 0;
    let present;
    let n = 0;
    for (const id of registeredIds(meta.draftIds)) {
      const dir = dirOf(id);
      await withDraft(id, async () => {
        await assertFolder(dir);
        const raw = await readDraft(dir);
        if (raw.id !== id || raw.status !== 'open' || raw.kind !== 'extend' || raw.target?.promote || !belongs(raw, slug)) return;
        const { draft } = await loadFolded(dir);
        for (const image of draft.images) {
          if (image.role !== 'view' || image.status !== 'done' || !image.file) continue;
          if (!present) {
            const { refs } = await readBinding(dirs, slug);
            present = new Set(refs.filter((ref) => filenames.has(ref.file)).map((ref) => ref.sha256));
          }
          const hash = await imageHash(dir, image);
          if (hash && !present.has(hash)) n++;
        }
      }).catch(() => {}); // a missing or damaged session must not hide the rest of the cast
    }
    return n;
  }

  // If the process stopped between writing a promotion plan and registering
  // it, make that exact transaction discoverable again. This never copies a
  // reference or commits anything. Only an explicit Add can finish the save.
  async function recoverPromotion(draft) {
    const { id, target } = draft;
    const receipt = target?.promote;
    if (draft.status !== 'committing' || !receipt || draft.kind !== 'extend') return;
    const { slug } = target;
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug) || !DRAFT_ID_RE.test(receipt.draftId)
      || receipt.draftId === id || !IMAGE_ID_RE.test(receipt.imageId)) return;
    const file = path.join(charactersDir, slug + '.json');
    if ((await listedIn(file, slug)).includes(id)) return;
    await holdDrafts([id, receipt.draftId].sort(), async (held) => {
      const source = held.find((entry) => entry.id === receipt.draftId);
      const plan = held.find((entry) => entry.id === id);
      if (!source || !plan || !belongs(source.draft, slug) || source.draft.target?.promote
        || plan.draft.status !== 'committing' || !same(plan.draft.target, target)
        || plan.draft.commit?.mode !== 'append' || plan.draft.commit.slug !== slug
        || plan.draft.commit.files.length !== 1 || plan.draft.commit.files[0].sha256 !== receipt.sha256) return;
      await withCastSaveLock(charactersDir, async () => {
        const listed = await listedIn(file, slug);
        if (!listed.includes(source.id) || listed.includes(id)) return;
        const image = source.draft.images.find((i) => i.id === receipt.imageId);
        if (!image || await imageHash(source.dir, image) !== receipt.sha256) return;
        await assertBinding(dirs, plan.dir, plan.draft);
        await writeCharacterMeta(charactersDir, { slug, draftIds: [id] });
      });
    });
  }

  // Check reserved names under the same save lock as the impending write.
  // Even an unowned reference can collide with a profile yet to be placed.
  async function checkManualEdit(slug, { allow = null, reopening = false, claiming = false, refs = [] } = {}) {
    if (slug && /^[a-z0-9][a-z0-9-]{0,63}$/.test(slug)) {
      await listedIn(path.join(charactersDir, slug + '.json'), slug);
    } else if (!refs.length) return;
    if (await interruptedSave(studioDir, slug, new Set([allow]), reopening, claiming, refs)) {
      throw conflict('Finish saving this character’s references before changing them.');
    }
  }

  function changedCharacter(slug, deleted = false) {
    bus.emit('*', { type: 'cast-changed', ...(slug && { slug }), ...(deleted && { deleted: true }) });
  }

  // A promotion is an append with a single immutable input. Its private draft
  // stores the ordinary commit journal so interrupted writes resume through the
  // engine, without altering the source draft, its payment history or selection.
  async function addReference(slug, body) {
    checkFields(body, { draftId: 'string!', imageId: 'string!', version: 'string!' }, 'a picture from Studio history');
    const { draftId, imageId, version } = body;
    if (!DRAFT_ID_RE.test(draftId) || !IMAGE_ID_RE.test(imageId) || !QUOTE_RE.test(version)) throw bad('Choose a picture from the current Studio history.');
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug)) throw bad('Not a character id.');
    const stale = () => conflict('The character or its history changed. Check the references and choose the picture again.');
    return withDraft('character:' + slug, async () => {
      const { candidates } = await savedDraftsOf(slug);
      return holdDrafts(candidates, async (held) => {
        const source = held.find((row) => row.id === draftId && !row.draft.target?.promote && belongs(row.draft, slug));
        if (!source) throw stale();
        const image = source.draft.images.find((i) => i.id === imageId);
        const { binding, summary, hashes, pending } = await historySnapshot(dirs, slug, held);
        const hash = hashes.get(draftId)?.get(imageId);
        if (!hash || (image.provenance?.sha256 && hash !== image.provenance.sha256)) throw stale();
        const receipt = pending?.draft.target.promote;
        if (receipt) {
          if (receipt.draftId !== draftId || receipt.imageId !== imageId || receipt.sha256 !== hash
            || (version !== receipt.version && version !== summary.version)) throw stale();
        } else {
          if (version !== summary.version || summary.used[draftId].includes(imageId)) throw stale();
          if (binding.refs.length >= MAX_REFS) throw conflict('At the 7-image limit — unlink one first.');
          if (held.some((row) => row.draft.status === 'committing')) throw conflict('Finish the earlier save before adding another reference.');
        }

        let registered = false;
        const finish = async (dir, draft) => {
          const plan = await planCommit({ ...dirs, draft, draftDir: dir, now: nowIso() });
          if (plan.conflicts.length) throw conflict(plan.conflicts.map((c) => c.reason).join(', '), plan.conflicts.find((c) => c.hint)?.hint);
          const result = await applyCommit(plan, { draftDir: dir, guard: async (fresh) => {
            await assertBinding(dirs, dir, fresh);
            // Even when a source image is replaced with a file of exactly the
            // same length, neither a stale confirmation nor a stale copy wins.
            const current = await historySnapshot(dirs, slug, held);
            if (current.summary.version !== summary.version) throw stale();
            await checkManualEdit(slug, { allow: fresh.id, refs: [...fresh.target.existingRefs, ...plan.files] });
          }, register: async (committing) => {
            // Only a durable, resumable plan belongs in Studio history. No
            // reference can be placed before the recovery id is registered.
            await writeCharacterMeta(charactersDir, { slug, draftIds: [committing.id] });
            registered = true;
          } });
          return savedResult({ ...result, files: result.files.map((f) => ({ ...f, imageId })) });
        };
        try {
          if (pending) return await finish(pending.dir, pending.draft);
          const original = await fs.promises.readFile(await draftImagePath(source.dir, image.file));
          if (digest(original) !== hash) throw stale();
          const { draft, draftDir } = await createDraft(studioDir, {
            kind: 'extend', target: binding.target, brief: binding.brief,
            model: source.draft.model, custom: source.draft.custom,
          });
          return await withDraft(draft.id, async () => {
            try {
              return await writeSection(draftDir, async () => {
                const fresh = (await loadFolded(draftDir)).draft;
                const copy = await addLocalImage(draftDir, fresh, {
                  bytes: original, ext: path.extname(image.file), view: image.view, prompt: image.prompt,
                  role: image.role, origin: draftId + '/' + imageId,
                });
                copy.image.provenance.source = image.provenance?.source ?? 'generated';
                copy.image.provenance.model = image.provenance?.model ?? null;
                const description = source.draft.selection.descriptions?.[imageId];
                const written = await save(draftDir, {
                  ...copy.draft, target: { ...fresh.target, promote: { draftId, imageId, version, sha256: hash } },
                  selection: { hero: copy.image.id, views: [], descriptions: description ? { [copy.image.id]: description } : {} },
                }, { now: nowIso() });
                return finish(draftDir, written);
              });
            } finally {
              // Only an unregistered private working copy is disposable. A
              // recorded commit must survive a crash or a lost HTTP response.
              if (!registered) await fs.promises.rm(draftDir, { recursive: true, force: true });
            }
          });
        } finally {
          changedCharacter(slug); // also reveal a partially written append in other tabs
        }
      });
    });
  }

  // A cropped or transparent upload keeps both the original and the
  // prepared copy. Offer a fresh session before that last place traps it.
  function restartReason(draft) {
    const left = Math.min(MAX_DRAFT_IMAGES - draft.images.length, 999 - draft.seq.image);
    if (left <= 0) return 'full';
    if (left === 1) return 'one-left';
    return draft.seq.batch >= 999 ? 'orders' : null;
  }

  /** Reopening a character (also in a second tab) returns the same work. The
   * character lock serializes registration across processes. Never wait there
   * on an existing draft's mutex — its writer may be taking that same lock. */
  async function openExtension({ target: slug, heroRef, replace, expectUpdatedAt }) {
    const initial = await readBinding(dirs, slug, heroRef);
    if ((replace !== undefined || expectUpdatedAt !== undefined)
      && (!DRAFT_ID_RE.test(replace) || !expectUpdatedAt || !initial.draftIds.includes(replace))) {
      throw bad('Starting a new session needs the current draft and its revision.');
    }
    return withDraft(`character:${slug}`, async () => {
      // Only explicit replacement takes an existing draft's lock, and does
      // so before taking the save lock. Old work stays in Studio history.
      const register = (previous) => withCastSaveLock(charactersDir, async () => {
        const binding = await readBinding(dirs, slug, heroRef);
        await checkManualEdit(slug, { reopening: true, refs: binding.target.existingRefs });
        if (binding.revision !== initial.revision) throw conflict('The character changed. Reopen it to check its references.');
        // A partial copy can restore the exact source set of an older open
        // session. Finishing the recorded plan always takes precedence.
        let open;
        // History is in registration order. A fresh session supersedes a
        // full one even when the two draft ids share a timestamp.
        for (const other of registeredIds(binding.draftIds).reverse()) {
          const dir = dirOf(other);
          const d = await assertFolder(dir).then(() => readDraft(dir)).catch(() => null);
          if (d?.id !== other || d.kind !== 'extend' || d.target?.slug !== slug || d.target.promote) continue;
          if (d.status === 'committing') return other; // finish the exact save that was interrupted
          if (d.status !== 'open' || d.target.revision !== binding.target.revision) continue;
          open ??= d;
        }
        if (replace) {
          if (!previous || previous.id !== replace || !binding.draftIds.includes(replace)
            || previous.target?.slug !== slug || previous.target?.revision !== binding.target.revision
            || previous.updatedAt !== expectUpdatedAt || !restartReason(previous)) {
            throw conflict('This session changed or still has room for more work. Reopen it before starting another.');
          }
          assertOpen(previous, 'replaced');
          assertIdle(previous, 'start a new session');
          // A retry after a lost response returns the already created successor.
          if (open?.id === replace) open = null;
        }
        if (open) {
          if (heroRef && binding.target.heroRef !== open.target.heroRef) throw conflict('This character already has a draft. Choose a drawing source there.');
          return open.id;
        }
        if (binding.refs.length >= MAX_REFS) throw conflict(`At the ${MAX_REFS}-image limit — unlink one first.`);
        let chosen;
        let unavailableModel;
        try { chosen = chooseModel(binding.model ?? undefined); } catch (e) {
          if (!binding.model || e.statusCode !== 400) throw e;
          // Only new sessions may choose a replacement. Existing sessions
          // keep their own custom endpoints even when Settings changes.
          chosen = chooseModel();
          unavailableModel = binding.model;
        }
        const { draftDir, draft } = await createDraft(studioDir, { kind: 'extend', ...chosen, target: binding.target, brief: binding.brief });
        let registered = false;
        try {
          await withDraft(draft.id, () => writeSection(draftDir, async () => {
            const { draft: fresh } = await loadFolded(draftDir);
            const cached = await cacheReferences(draftDir, fresh, binding);
            if (unavailableModel) cached.target.unavailableModel = unavailableModel;
            const written = await save(draftDir, cached, { now: nowIso() });
            await writeCharacterMeta(charactersDir, { slug, name: binding.target.name, draftIds: [draft.id] });
            registered = true;
            announce(written);
          }));
        } finally {
          if (!registered) await fs.promises.rm(draftDir, { recursive: true, force: true });
        }
        return draft.id;
      });
      const id = replace ? await holdDrafts([replace], ([row]) => register(row?.draft)) : await register();
      return api.get(id);
    });
  }

  // ── the methods ──────────────────────────────────────────────────────────
  const api = {
    // Serialize manual changes with append and deletion. The callback sees
    // fresh ownership and may refuse an interrupted save before any mutation.
    async changeCharacter(edit) {
      const result = await withCastSaveLock(charactersDir, () => edit(checkManualEdit));
      changedCharacter(result?.slug);
      return result;
    },
    waitingViews,
    unpublishedReferences: (roster) => unpublishedReferences(studioDir, roster),
    addReference,
    async history(slug) {
      if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug)) throw bad('Not a character id.');
      const entries = await readSessions(slug);
      const { summary } = await historySnapshot(dirs, slug, entries);
      const drafts = [];
      for (const { dir, draft } of entries) {
        if (!draft.target?.promote) drafts.push(await viewOf(dir, draft));
      }
      return { drafts, ...summary };
    },
    /** Job ids this service answers for: `cast:<draftId>/<job>` (a ':' is never in a run id). */
    owns: (runId) => typeof runId === 'string' && /^cast:/.test(runId),

    /**
     * Every job-manager event for a cast job (via lib/job-router.js). Each is handled in the draft's
     * mutex, in the order the manager reported them, and never throws: what a failed handler did not
     * record is rebuilt from the journals (or, for a profile draft, its files) on the next read. Log
     * lines are not kept (the journal is the record); the rest are batchStarted / batchProgress /
     * batchEnded, and profileStarted / profileEnded, above.
     * @returns {Promise<void>|undefined}
     */
    onEvent(runId, evt) {
      try {
        const job = parseJob(runId);
        if (!job || !evt || typeof evt !== 'object' || evt.type === 'log') return undefined;
        const batch = BATCH_ID_RE.test(job.job);
        if (!batch && !PROFILE_JOB_RE.test(job.job)) return undefined;
        // At once, not in the queue below: from this moment the child is ours (see alive()).
        if (evt.type === 'start') {
          startedJobs.add(runId);
          if (Number.isInteger(evt.pid)) ownPids.set(runId, evt.pid);
        }
        const handle = batch ? {
          start: () => batchStarted(job.draftId, job.job, runId, evt),
          done: () => batchEnded(job.draftId, job.job, runId, evt),
          error: () => batchEnded(job.draftId, job.job, runId, evt),
          'cast-batch': () => batchProgress(job.draftId, job.job, evt),
          'cast-image': () => batchProgress(job.draftId, job.job, evt),
        }[evt.type] : {
          start: () => profileStarted(job.draftId, runId, evt),
          done: () => profileEnded(job.draftId, runId, evt),
          error: () => profileEnded(job.draftId, runId, evt),
          // `▶ Cast profile — <draftId>`: the child got past its checks and is calling the LLM.
          'cast-profile': async () => { if (evt.draftId === job.draftId) bus.emit(`cast:${job.draftId}`, { type: 'profile', draftId: job.draftId, state: 'running' }); },
        }[evt.type];
        if (!handle) return undefined;
        return withDraft(job.draftId, handle).then(undefined, (e) => log(`${runId}: its ${evt.type} event was not recorded — ${e?.message ?? e}`));
      } catch (e) {
        log(`${runId}: its ${evt?.type} event was not recorded — ${e?.message ?? e}`);
        return undefined;
      }
    },

    /**
     * POST …/batches — the paid order (202), or the batch a repeated clientToken already bought (200,
     * duplicate:true, nothing queued). The body is validated strictly before anything else; then ONE
     * section re-reads the folded draft and runs placeOrder. A missing key is a 400 with nothing
     * written; a third pending batch, a 65th image or a cap is planBatch's refusal, with nothing written.
     */
    enqueueBatch(id, body) {
      const dir = dirOf(id);
      validateBatchBody(body, { order: true });
      const { clientToken, quote, expectUpdatedAt, ...order } = body;
      return orderSection(id, dir, async (draft) => {
        // One token, one order — however often it is sent, and however long after.
        const dup = (draft.batches ?? []).find((b) => b?.clientToken === clientToken);
        if (dup) return { duplicate: true, batch: dup, estUsd: dup.estUsd ?? null };
        // A rename can leave the quote identical. Check the revision the person confirmed
        // under the same lock as the order, but only after honoring a replay of a lost answer.
        if (expectUpdatedAt !== undefined && expectUpdatedAt !== draft.updatedAt) {
          throw conflict('the draft changed after this order was priced. Nothing was sent and nothing was written.',
            'read the draft again and check the new estimate');
        }
        if (draft.kind !== 'extend' || order.kind === 'retrieve') {
          await assertBinding(dirs, dir, draft, order);
          return placeOrder(dir, draft, order, { clientToken, quote });
        }
        return withCastSaveLock(charactersDir, async () => {
          await checkManualEdit(draft.target.slug);
          await assertBinding(dirs, dir, draft, order);
          return placeOrder(dir, draft, order, { clientToken, quote });
        });
      });
    },

    /**
     * POST …/batches/:bid/retrieve — "Check again": a retrieve batch (GETs only, $0) for that batch's
     * images the provider accepted and nobody fetched (abandoned, with a request id). An ambiguous
     * submit has no request id, so there is nothing to ask about — and it is never resent. No token:
     * the engine refuses to check an image another pending retrieve is already checking. No quote
     * either: a retrieve is priced at $0 by construction (its request holds receipts, not endpoints
     * and arguments, and cast-images sends it as GETs only), so there is no price that could move.
     */
    retrieve(id, bid, body) {
      const dir = dirOf(id);
      checkBatchId(bid);
      noBody(body, '"Check again"');
      return orderSection(id, dir, (draft) => {
        const batch = batchIn(draft, bid);
        const imageIds = (batch.imageIds ?? []).filter((imgId) => {
          const img = (draft.images ?? []).find((x) => x?.id === imgId);
          return img?.status === 'abandoned' && !!img.provenance?.requestId;
        });
        if (!imageIds.length) {
          throw bad(`nothing to check in batch ${bid} — none of its images is waiting at the provider with a request id`,
            'only an image the provider accepted and nobody fetched can be checked; one whose submit may or may not have arrived has no request id and is never resent');
        }
        return placeOrder(dir, draft, { kind: 'retrieve', imageIds });
      });
    },

    cancelBatch,

    /** POST /api/queue/:queueId/cancel for a cast job: the batch route's cancel, or a profile draft's. */
    cancelJob(runId) {
      const job = parseJob(runId);
      if (job && BATCH_ID_RE.test(job.job)) return cancelBatch(job.draftId, job.job);
      if (job && PROFILE_JOB_RE.test(job.job)) return cancelProfile(job.draftId, runId);
      throw httpError(404, 'not a cast job', 'cast jobs look like cast:<draft id>/b001 (an image batch) or cast:<draft id>/p1 (a profile draft)');
    },

    /** drafts/<id> for a well-formed id, or the 400 (routes check an id before opening a stream). */
    assertId: (id) => dirOf(id),

    /**
     * The image models, where they run, what an image costs, and which ones this install can run.
     * Keys are reported as presence only. `default` is IMAGE_MODEL when it names a model, otherwise
     * the default for the keys on file (`defaultSource` says which).
     */
    imageModels() {
      const k = keys();
      const models = IMAGE_MODEL_IDS.map((id) => {
        const caps = imageCapsFor(id);
        // The same per-image rule every quote uses: an unpriced shape is null, never 0.
        const shapes = [{ shape: 'square' }, { shape: 'portrait' }];
        const { perImage } = estimateImageItems(prices, id, shapes);
        const { perImage: edits } = estimateImageItems(prices, id, shapes.map((s) => ({ ...s, inputs: ['reference'] })));
        return {
          id, model: caps.model, provider: caps.provider, label: caps.label, providerLabel: caps.providerLabel, family: caps.family,
          recommended: IMAGE_MODELS[caps.model]?.recommended === true,
          billedCost: caps.billedCost === true,
          maxRefs: caps.maxRefs ?? null,
          prices: perImage.every((v) => v == null) ? null : { square: perImage[0], portrait: perImage[1] },
          ...(edits.some((v, i) => v !== perImage[i]) && { editPrices: { square: edits[0], portrait: edits[1] } }),
          available: !!k[caps.provider],
        };
      });
      const env = envGet('IMAGE_MODEL');
      let configured = null;
      let defaultError = null;
      if (env) {
        try { configured = normalizeImageModel(env).id; } catch (e) { defaultError = `IMAGE_MODEL in your settings is not an image model — ${e.message}`; }
      }
      const c = customEnv();
      let custom = null;
      if (c.family || c.t2i || c.edit) {
        let error = null;
        try { imageCapsFor(`custom@${IMAGE_PROVIDERS[0]}`, { custom: c }); } catch (e) { error = e.message; }
        custom = {
          family: c.family || null, t2i: c.t2i || null, edit: c.edit || null, ready: !error, error,
          // Always quoted as unknown: nobody has verified what that endpoint costs.
          models: IMAGE_PROVIDERS.map((p) => ({ id: `custom@${p}`, provider: p, providerLabel: IMAGE_PROVIDER_LABELS[p], prices: null, available: !!k[p] })),
        };
      }
      return {
        models,
        default: configured ?? defaultImageModel({ hasFal: k.fal, hasSegmind: k.segmind }),
        defaultSource: configured ? 'env' : 'auto',
        ...(defaultError ? { defaultError } : {}),
        keys: k,
        custom,
      };
    },

    /**
     * Drafts worth coming back to — at least one image, a job still pending, or a profile drafted or
     * written — newest first.
     * Every one is folded (never written) here, like a GET of each.
     */
    async list({ status } = {}) {
      if (status !== undefined && (typeof status !== 'string' || !DRAFT_STATUSES.includes(status))) {
        throw bad(`unknown draft status ${JSON.stringify(status)}`, `one of: ${DRAFT_STATUSES.join(', ')}`);
      }
      let names;
      try {
        names = await fs.promises.readdir(draftsRoot);
      } catch (e) {
        if (e.code === 'ENOENT') return { drafts: [] };
        throw e;
      }
      const rows = [];
      for (const id of names.filter((n) => DRAFT_ID_RE.test(n))) {
        const dir = dirOf(id);
        let draft;
        let urls;
        let inventory;
        try {
          ({ draft, urls, inventory } = await withDraft(id, async () => {
            await assertFolder(dir);
            const { draft: d } = await loadFolded(dir);
            return { draft: d, urls: await mediaUrls(dir, d), inventory: await visibleProfileInventory(dir) };
          }));
        } catch { continue; } // not a draft (yet), damaged, or a link: never listed
        if (draft.target?.promote) continue;
        const images = draft.images ?? [];
        const active = activeCount(draft);
        // A profile the person paid an LLM for (or wrote) is work to come back to, images or not.
        const profiled = (draft.profile?.drafts ?? []).length > 0 || draft.profile?.state === 'edited';
        if (!images.length && !active && !profiled) {
          // A terminal answer is real work without a Studio job. Ignore blank files and
          // the generated template, using the same safe, bounded reader as GET /profile.
          const answer = inventory.profileVersion && await shownProfile(dir, draft).catch(() => null);
          if (!answer || answer.source === 'template') continue;
        }
        if (status && draft.status !== status) continue;
        const done = images.filter((x) => x.status === 'done');
        const cover = [draft.selection?.hero, ...done.map((x) => x.id)]
          .map((imgId) => images.find((x) => x.id === imgId))
          .map((img) => (img?.file ? urls.get(path.join(dir, ...img.file.split('/'))) : null))
          .find(Boolean) ?? null;
        rows.push({
          id: draft.id, kind: draft.kind, ...(draft.target && { target: draft.target }), status: draft.status, name: draft.brief?.name ?? '', style: draft.brief?.style ?? null,
          model: draft.model, images: images.length, done: done.length, active, profile: draft.profile?.state ?? 'none',
          ...inventory,
          cover, totals: ledgerTotals(draft), createdAt: draft.createdAt, updatedAt: draft.updatedAt,
        });
      }
      rows.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)) || b.id.localeCompare(a.id));
      return { drafts: rows };
    },

    /** One draft, folded — never written, never locked. */
    get(id) {
      const dir = dirOf(id);
      return withDraft(id, async () => {
        await assertFolder(dir);
        const { draft } = await loadFolded(dir);
        if (draft.target?.promote) throw notFound();
        return { draft: await viewOf(dir, draft) };
      });
    },

    /**
     * A new draft from a brief (201). Free: nothing is generated until a batch is asked for. A name,
     * when given, must be one the save would accept now (the name rule, "new" reserved, no profile
     * under that slug, no reference either way of a prefix takeover) — checked before anything is
     * written, so a person never pays for looks under a name they can never save.
     */
    async create(body) {
      const b = body ?? {};
      if (isPlain(b) && b.kind === 'extend') {
        checkFields(b, { kind: 'string!', target: 'string!', heroRef: 'string', replace: 'string', expectUpdatedAt: 'string' }, 'an existing character');
        return openExtension(b);
      }
      checkFields(b, { kind: 'string', name: 'string', description: 'string', look: 'string', style: 'string|null', model: 'string' }, 'a new draft');
      const kind = b.kind ?? 'scratch';
      const name = (b.name ?? '').trim();
      if (name && !SAFE_NAME.test(name)) throw bad('that name cannot be a character name', 'letters/numbers/spaces, up to 64 characters — e.g. "keeper"');
      const { model, custom } = chooseModel(b.model);
      if (name) await assertNameFree({ name, profilesDir, refsDir });
      // createDraft validates the whole brief (kind, description, look, style, model) before it creates
      // a single folder: a refusal leaves the studio exactly as it was.
      const { draft, draftDir } = await createDraft(studioDir, {
        kind, name, description: b.description ?? '', look: b.look ?? '', style: b.style, model, ...(custom ? { custom } : {}),
      });
      announce(draft);
      return { draft: await viewOf(draftDir, draft) };
    },

    /** The complete local change — original, optional prepared copy and selection — is
     * published as one revision against the draft whose slot the person opened. */
    async upload(id, input) {
      const dir = dirOf(id);
      if (input.view) validateBatchBody({ kind: 'views', heroId: input.heroId, views: [input.view] });
      if (input.style != null) as400(() => styleById(input.style));
      const { original, copy } = await prepareUpload(input, { root, bin: envGet('FFMPEG_BIN') });
      let uploaded;
      const placed = [];
      const result = await mutate(id, async (draft) => {
        assertOpen(draft, 'changed');
        if (draft.updatedAt !== input.expectUpdatedAt) throw conflict('The draft changed while this image was being chosen. Check the current pictures and choose again.');
        await assertBinding(dirs, dir, draft);
        if (draft.images.length + (copy ? 2 : 1) > MAX_DRAFT_IMAGES) throw conflict(`This draft holds at most ${MAX_DRAFT_IMAGES} images.`);
        let next = draft;
        let fields = {};
        let replace;
        if (input.view) {
          if (draft.selection.hero !== input.heroId) throw conflict('The chosen look changed. Review the current look first.');
          // The paid planner's view rules (including pending pictures and capacity),
          // without needing a model endpoint, a provider key or a paid request.
          const [spec] = imageSpecsFor(draft, { kind: 'views', heroId: input.heroId, views: [input.view] }).specs;
          fields = { role: 'view', view: spec.view, parentId: input.heroId, prompt: spec.prompt };
          replace = draft.selection.views.find((imageId) => {
            const image = draft.images.find((i) => i.id === imageId);
            return image?.view === spec.view && (spec.view !== 'custom' || viewTextOfPrompt(image.prompt) === viewTextOfPrompt(spec.prompt));
          });
          // Journal arrivals can move the selection before the job's end
          // event bumps updatedAt. Compare the exact take the picker showed.
          if ((replace ?? null) !== input.expectImageId) throw conflict('This view changed. Check the current take and choose again.');
        } else {
          if (draft.target?.existingRefs?.length) throw conflict('Choose an existing drawing source on this character instead.');
          assertNoProfileJob(draft, 'wait for the profile before changing the look');
          next = { ...draft, kind: draft.kind === 'scratch' ? 'upload' : draft.kind,
            brief: { ...draft.brief, style: input.style === undefined ? draft.brief.style : input.style } };
        }
        let added = await addLocalImage(dir, next, { ...original, ...fields });
        placed.push(added.image.file);
        if (copy) {
          const source = added.image.id;
          added = await addLocalImage(dir, added.draft, { ...copy, ...fields });
          placed.push(added.image.file);
          added.image.provenance.originalId = source;
        }
        const { image } = added;
        next = added.draft;
        uploaded = image.id;
        if (!input.select) return next;
        const selection = { ...draft.selection };
        if (!input.view) {
          // A newly uploaded look has no matching views yet. The previous
          // takes stay with their own look and can be chosen again there.
          selection.hero = image.id;
          selection.views = [];
        } else if (replace) selection.views = selection.views.map((v) => v === replace ? image.id : v);
        else {
          const rank = (id) => {
            const view = next.images.find((x) => x.id === id)?.view;
            const k = VIEWS.findIndex((v) => v.id === view);
            return k < 0 ? VIEWS.length : k;
          };
          selection.views = [...selection.views, image.id].sort((a, b) => rank(a) - rank(b));
        }
        return { ...next, selection: setSelection(next, selection) };
      }, async () => {
        for (const file of placed) await fs.promises.rm(path.join(dir, file), { force: true });
      });
      return { ...result, image: result.draft.images.find((i) => i.id === uploaded) };
    },

    /**
     * Change the brief, the art style or the model of an OPEN draft. Free. For every field it edits
     * the page names the value it started from (expect) and, if an answer was lost, the one it may
     * already have written (pending). Check them together under the writer lock, before writing any
     * of the fields. Older callers that omit expect can still make an unconditional edit.
     */
    async patch(id, body) {
      dirOf(id);
      const fields = { brief: 'object', style: 'string|null', model: 'string' };
      const text = { name: 'string', description: 'string', look: 'string' };
      checkFields(body, { ...fields, expect: 'object', pending: 'object' }, 'a draft edit');
      if (body.brief !== undefined) checkFields(body.brief, text, 'brief');
      const brief = body.brief ?? {};
      if (!Object.keys(brief).length && body.style === undefined && body.model === undefined) {
        throw bad('nothing to change', 'send brief {name, description, look}, style or model');
      }
      if (body.pending && !body.expect) throw bad('pending needs the values this edit started from (expect)');
      const flatten = ({ brief, style, model }) => ({ ...brief, style, model });
      const changes = flatten(body);
      const guard = (key) => {
        if (!body[key]) return {};
        const part = checkFields(body[key], fields, key);
        if (part.brief !== undefined) checkFields(part.brief, text, `${key}.brief`);
        const values = flatten(part);
        for (const field of [...Object.keys(text), 'style', 'model']) {
          if (values[field] !== undefined && changes[field] === undefined) throw bad(`${key}: this edit does not change ${field}`);
          if (key === 'expect' && values[field] === undefined && changes[field] !== undefined) throw bad(`expect: give the previous ${field}`);
        }
        return values;
      };
      const expect = guard('expect');
      const pending = guard('pending');
      // Everything that needs no draft is checked before the mutex and the lock.
      const name = brief.name === undefined ? undefined : brief.name.trim();
      if (name && !SAFE_NAME.test(name)) throw bad('that name cannot be a character name', 'letters/numbers/spaces, up to 64 characters — e.g. "keeper"');
      if (name) characterSlug(name); // the save's own 400s ("new" is reserved) — before any disk read
      const description = brief.description === undefined ? undefined : brief.description.trim();
      if (description !== undefined && description.length > LIMITS.description) {
        throw bad(`the description is ${description.length} characters — the limit is ${LIMITS.description}`, 'shorten it; the look has its own field');
      }
      const look = brief.look === undefined ? undefined : brief.look.trim();
      if (look !== undefined && look.length > LIMITS.look) {
        throw bad(`the look is ${look.length} characters — the limit is ${LIMITS.look}`, 'keep it to what a camera would see');
      }
      if (typeof body.style === 'string') as400(() => styleById(body.style), `one of: ${STYLE_PRESETS.map((s) => s.id).join(', ')}`);
      const modelId = body.model === undefined ? null : as400(() => normalizeImageModel(body.model)).id;

      return mutate(id, async (draft) => {
        assertOpen(draft, 'edited');
        if (draft.kind === 'extend' && name !== undefined && name !== draft.brief.name) {
          throw conflict('A bound draft cannot rename its character. Edit the profile on the character page.');
        }
        if (body.expect) {
          const stored = { ...draft.brief, model: draft.model };
          // The server trims words before saving them. A replay of those words is already done,
          // even if the original PATCH ended with an extra space.
          const value = (v) => typeof v === 'string' ? v.trim() : v;
          const changed = Object.keys(changes).filter((f) => changes[f] !== undefined && value(changes[f]) !== stored[f]);
          for (const field of changed) {
            if (stored[field] !== value(expect[field]) && stored[field] !== value(pending[field])) {
              throw conflict(`the ${field} changed since this page showed it — nothing was written`,
                'read the current draft and check the change before editing it again');
            }
          }
          if (!changed.length) return; // no new revision or quotes for a save that had landed
        }
        // A profile draft in flight was written from the name, description and style as they were: an
        // edit now would have that paid answer land on a character it no longer describes (and, over
        // the person's own edit, set that edit aside for it). The model is no input of it.
        if (name !== undefined || description !== undefined || look !== undefined || body.style !== undefined) {
          assertNoProfileJob(draft, 'it is written from the name, description and style as they are now; change them once it has landed');
        }
        const next = { ...draft, brief: { ...draft.brief } };
        if (name !== undefined) {
          // A name the save would refuse is refused now (a rename, too) — not after the looks are paid for.
          if (name && characterSlug(name) !== slugOrNull(draft.brief?.name)) await assertNameFree({ name, profilesDir, refsDir });
          next.brief.name = name;
        }
        if (description !== undefined) {
          if (draft.kind === 'scratch' && !description) throw bad('describe the character first', 'who they are, in a sentence or two');
          next.brief.description = description;
        }
        if (look !== undefined) next.brief.look = look;
        if (body.style !== undefined) {
          if (body.style === null && draft.kind === 'scratch') throw bad('a character drawn from words needs an art style', `one of: ${STYLE_PRESETS.map((s) => s.id).join(', ')}`);
          next.brief.style = body.style;
        }
        // In particular, a replay of a custom pick must keep the snapshot it already saved. The
        // endpoint in Settings may have changed or gone since, even as another field still needs saving.
        if (modelId && (!body.expect || modelId !== draft.model)) {
          const model = chooseModel(modelId);
          next.model = model.model;
          next.custom = model.custom;
          if (next.target?.unavailableModel) {
            next.target = { ...next.target };
            delete next.target.unavailableModel;
          }
        }
        return next;
      });
    },

    /**
     * What a batch body would cost on this draft, by the same planBatch (and the same price table)
     * that writes the request file a child executes — so the quote IS the order's figure. An unknown
     * price is null with unknownPrice, never 0. `quote` fingerprints the whole plan (quoteOf): the
     * order sends it back and is refused if the plan changed in between. `updatedAt` is the revision it
     * priced: every change a plan reads moves it (save()), so a page that shows another revision shows no
     * price until it has read this one. Spends nothing, writes nothing.
     */
    estimate(id, body) {
      const dir = dirOf(id);
      validateBatchBody(body, { order: false });
      return withDraft(id, async () => {
        await assertFolder(dir);
        const { draft } = await loadFolded(dir);
        await assertBinding(dirs, dir, draft, body);
        const occupied = body.kind === 'retrieve' ? undefined : await occupiedImageIds(dir);
        const plan = planBatch(draft, body, { caps: capsOf(draft, body.kind), prices, occupied });
        return {
          estUsd: plan.estUsd,
          perImage: plan.request.items.map((it) => it.estUsd ?? null),
          ...(plan.unknownPrice ? { unknownPrice: true } : {}),
          model: plan.request.model,
          provider: plan.request.provider,
          ...(plan.skipped ? { skipped: plan.skipped } : {}),
          quote: quoteOf(draft, plan),
          // the revision it was priced on: a page that shows another one is behind, and shows no price
          updatedAt: draft.updatedAt,
        };
      });
    },

    /**
     * PUT …/selection {hero, views, descriptions?, expect?:{hero, views}} — the hero and the views a save
     * will copy (+ one-line descriptions; left out, they stay as they are). Free. It replaces the whole
     * set, so `expect` names the one it was worked out from: when the draft holds another hero or other
     * views (in order) by now, it is a 409 and nothing is written. Without `expect` the set is replaced as
     * it is.
     */
    select(id, body) {
      const dir = dirOf(id);
      checkFields(body, { hero: 'string|null!', views: 'array!', descriptions: 'object', expect: 'object' }, 'a selection');
      if (!body.views.every((v) => typeof v === 'string')) throw bad('views must be a list of image ids', 'e.g. ["i004", "i005"]');
      const { expect } = body;
      if (expect !== undefined) {
        checkFields(expect, { hero: 'string|null!', views: 'array!' }, 'expect');
        if (![...(expect.hero === null ? [] : [expect.hero]), ...expect.views].every((v) => typeof v === 'string' && IMAGE_ID_RE.test(v))) {
          throw bad('expect must be the hero and the views (image ids, in order) this change was worked out from', 'e.g. {"hero": "i003", "views": ["i004", "i005"]} — nothing was written');
        }
      }
      return mutate(id, async (draft) => {
        assertOpen(draft, 'changed');
        // Before the new set is judged: against a draft that moved, its refusals would be about something else.
        const { hero = null, views = [] } = draft.selection ?? {};
        if (expect && (hero !== expect.hero || !same(views, expect.views))) {
          throw conflict('the chosen look or the set of views changed since this page showed it — nothing was changed',
            `the draft now holds ${hero ? `${[hero, ...views].join(', ')} (the look first)` : 'no chosen look'}: reload it, and make the change again`);
        }
        const next = { ...draft, selection: setSelection(draft, { hero: body.hero, views: body.views, descriptions: body.descriptions }) };
        if (draft.kind === 'extend') {
          const source = draft.images.find((i) => i.id === body.hero);
          next.target = { ...draft.target, heroRef: source?.role === 'existing' ? source.provenance.origin : null };
          await assertBinding(dirs, dir, next);
        }
        return next;
      });
    },

    /**
     * POST …/profile {clientToken, expect?} — draft the profile with the person's LLM (202): one LLM call, no
     * image spend. The same clientToken again is the same request (200 {duplicate:true}): never a
     * second LLM call, however long after.
     * Every refusal that would make the answer unusable runs first, in ONE section (mutex + lock), so
     * nothing is queued and the LLM is never called for it: not open, an extend draft (409); no name
     * (400); a profile draft already pending (409); a name the save would refuse now (the save's own
     * 400 / 409); a profile folder that links out of the draft (409). Then draft.json records the job
     * (`queued`, before the queue can start it) and `cast-profile --server` is queued on the plan lane.
     */
    enqueueProfile(id, body) {
      const dir = dirOf(id);
      checkFields(body ?? {}, { clientToken: 'string!', expect: 'object' }, 'a profile draft');
      if (body.expect) {
        checkFields(body.expect, { updatedAt: 'string!', textRev: 'string|null!' }, 'the reviewed brief and profile');
        if (!body.expect.updatedAt || (body.expect.textRev !== null && !/^[0-9a-f]{64}$/.test(body.expect.textRev))) {
          throw bad('send the reviewed updatedAt and profile textRev (null for the template)', 'nothing was queued');
        }
      }
      const token = body.clientToken;
      if (!CLIENT_TOKEN_RE.test(token)) {
        throw bad('clientToken must be 8–64 letters, digits, "-" or "_"', 'one fresh token per click: the same token again is the same profile draft, never a second LLM call');
      }
      return withDraft(id, async () => {
        await assertFolder(dir);
        const out = await writeSection(dir, async () => {
          const { draft } = await loadFolded(dir);
          // One token, one LLM call — however often it is sent, and however long after (a client that
          // lost the 202 and retries after the job ended must not pay again). "Draft again" is a new click,
          // with a new token.
          const dup = (Array.isArray(draft.profile?.jobs) ? draft.profile.jobs : []).find((j) => j?.clientToken === token);
          if (dup) return { duplicate: true, written: draft, jobId: dup.jobId };
          const notCalled = 'nothing was queued and the LLM was not called';
          assertOpen(draft, 'given a profile draft');
          assertNotExtend(draft, notCalled);
          const name = String(draft.brief?.name ?? '').trim();
          if (!name) throw bad(`name the character first — the profile talks about them by name; ${notCalled}`, 'PATCH the draft with brief.name');
          assertNoProfileJob(draft, notCalled);
          try {
            await assertNameFree({ name, profilesDir, refsDir });
          } catch (e) {
            if (!e?.statusCode) throw e;
            throw httpError(e.statusCode, `this draft could not be saved under its name (${JSON.stringify(name)}): ${e.message} — ${notCalled}`,
              'rename the character first, then draft the profile');
          }
          await profileFolder(dir); // the child writes into it: never through a link out of the draft
          // Check after clientToken replay, while holding the same writer lock as the job.
          // A local edit to the profile file can leave the draft revision unchanged.
          const reviewed = await shownProfile(dir, draft);
          const rev = textRev(reviewed);
          if (body.expect && (draft.updatedAt !== body.expect.updatedAt || rev !== body.expect.textRev)) {
            throw conflict(`the brief or profile changed since you reviewed it — ${notCalled}`, 'read both again before drafting a new profile');
          }
          const n = (Number(draft.seq?.profile) || 0) + 1;
          const jobId = `cast:${draft.id}/p${n}`;
          const next = {
            ...draft,
            seq: { ...draft.seq, profile: n },
            // serverPid: whose queue the job is in (reconcile leaves another live server's job alone).
            // pid: the worker's, recorded when it starts (its journal names it too, once claimed).
            profile: {
              ...(draft.profile ?? {}), state: 'queued', jobId, serverPid: process.pid, pid: null, error: null,
              file: reviewed.source === 'template' ? null : reviewed.source,
              reviewedEditRev: reviewed.source === PROFILE_EDITED ? rev : null,
              // every profile job this draft was asked for, by the click that asked (see `dup` above)
              jobs: [...(Array.isArray(draft.profile?.jobs) ? draft.profile.jobs : []), { jobId, clientToken: token, at: nowIso() }],
            },
          };
          inFlight.add(jobId); // pending from before draft.json lists it, so no read in between ends it
          let written;
          try {
            written = await save(dir, next, { now: nowIso() });
          } catch (e) {
            inFlight.delete(jobId);
            throw e;
          }
          let queued;
          try {
            queued = mgr.enqueue({
              runId: jobId, lane: 'plan', kind: 'cast-profile', script: path.join(root, 'src/cli/cast-profile.js'),
              args: ['--draft', dir, '--server', '--job', `p${n}`], env: { ...childEnv }, cwd: root,
            });
          } catch (e) {
            inFlight.delete(jobId);
            const error = `The profile job could not be queued (${oneLine(e?.message ?? e, 200)}) — the LLM was not called.`;
            announce(await save(dir, landProfile(structuredClone(written), { error, at: nowIso() }), { now: nowIso() }));
            throw httpError(500, error, 'see the server log');
          }
          return { written, queued, jobId };
        });
        if (out.duplicate) return { duplicate: true, jobId: out.jobId, queued: null, profile: (await viewOf(dir, out.written)).profile, note: PROFILE_NOTE };
        announce(out.written);
        profileStatus(id, out.jobId, 'queued');
        return { queued: { id: out.queued.id, position: out.queued.position }, profile: (await viewOf(dir, out.written)).profile, note: PROFILE_NOTE };
      });
    },

    /**
     * GET …/profile — the profile a save would write NOW, to review and to edit: the same reader as
     * the save (cast-commit's profileFor — profile/edited.md, else the newest profile/draft-N.md on
     * disk, else the template), through the draft's own files only (a profile folder or file that links
     * out of the draft is refused, and nothing outside it is read), with a size limit. A redraft that
     * replaced the person's edit and is not on disk yet is read as the save will read it (the edit set
     * aside first). Reads only: no lock, nothing written.
     *   {state, file}   the profile as the draft view records it
     *   source          what a save reads now — the view's `file`, unless files changed outside the studio;
     *                   'recorded' for a save that stopped half way (it resumes with the profile it recorded)
     *   text            that file as it is (the template's text for 'template')
     *   rev             the sha256 of the text a save writes (capped at 4000): POST …/commit confirms it
     *   capped          true when a save keeps less than `text`
     *   textRev         the revision of `text` itself, null for the template: what an edit of it expects (PUT)
     */
    readProfile(id) {
      const dir = dirOf(id);
      return withDraft(id, async () => {
        await assertFolder(dir);
        const { draft } = await loadFolded(dir);
        assertNotExtend(draft, 'it has no profile of its own to show');
        await profileFolder(dir); // a link out of the draft: refused, never read through
        const p = draft.profile ?? {};
        // A save that stopped half way resumes its RECORDED plan, whose profile is the one it recorded
        // (cast-commit's recordedPlan): the text already written at the destination, or the draft's own
        // source while it still hashes the same. Its rev is that record's — the one a resume accepts —
        // whatever the draft's files say now.
        const rec = draft.status === 'committing' ? draft.commit : null;
        if (rec && /^[0-9a-f]{64}$/.test(String(rec.profileSha256 ?? ''))) {
          const name = String(rec.name ?? draft.brief?.name ?? '').trim();
          const readCapped = async (file) => {
            const h = await fs.promises.open(file, 'r').catch(() => null);
            if (!h) return null;
            try { return (await h.stat()).size > PROFILE_READ_MAX ? null : await h.readFile('utf8'); } finally { await h.close(); }
          };
          const slugOk = typeof rec.slug === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(rec.slug);
          let text = slugOk ? await readCapped(path.join(profilesDir, `${rec.slug}.md`)) : null;
          if (text != null && sha256(text) !== rec.profileSha256) text = null;
          if (text == null) {
            const r = await profileFor(dir, name, { maxBytes: PROFILE_READ_MAX }).catch(() => null);
            if (r && sha256(r.text) === rec.profileSha256) text = r.raw;
          }
          return { state: p.state ?? 'none', file: p.file ?? null, source: 'recorded', text, chars: text?.length ?? 0, rev: rec.profileSha256, capped: false, textRev: null };
        }
        const r = await shownProfile(dir, draft);
        return {
          state: p.state ?? 'none', file: p.file ?? null,
          source: r.source, text: r.raw, chars: r.raw.length, rev: sha256(r.text), capped: r.text.trimEnd() !== r.raw.trimEnd(), textRev: textRev(r),
        };
      });
    },

    /**
     * PUT …/profile {markdown ≤ 6000, expect?, pending?} — the person's own text, saved as profile/edited.md
     * (which a save reads before any LLM draft). Free: a local file write. Refused while a profile draft is
     * pending (its answer would land over this edit in the person's view), on a draft that is not open, and
     * when profile/ is not a real folder inside the draft. Blank text is no edit: the newest LLM draft
     * (if any) is what a save would use, and the profile says so.
     * It replaces the whole text, so `expect` names the one it was based on: the `textRev` GET …/profile or
     * the last PUT gave (null: the template, no text of its own). When the draft holds another text by now —
     * another tab's, a new LLM draft — it is a 409 and nothing is written. Unless the draft holds this very
     * text (a save whose answer was lost, sent again), or `pending`: the text of this page's last save that
     * got no answer, which may have landed. Without `expect` the text is replaced as it is.
     * {draft, textRev}: textRev is the revision of the text the draft holds now — the next edit's `expect`.
     */
    saveProfile(id, body) {
      const dir = dirOf(id);
      checkFields(body, { markdown: 'string!', expect: 'string|null', pending: 'string' }, 'a profile edit');
      for (const text of [body.markdown, body.pending ?? '']) {
        if (text.length > PROFILE_EDIT_MAX) {
          throw bad(`the profile is ${text.length} characters — the limit is ${PROFILE_EDIT_MAX}`, 'shorten it (a save keeps the first 4000: profiles ride along in every planner prompt) — nothing was written');
        }
      }
      if (typeof body.expect === 'string' && !/^[0-9a-f]{64}$/.test(body.expect)) {
        throw bad('expect must be the textRev GET …/profile gave for the text this edit replaces (null for the template)', 'nothing was written');
      }
      let after = null;
      return mutate(id, async (draft) => {
        assertOpen(draft, 'edited');
        assertNotExtend(draft, 'nothing was written');
        assertNoProfileJob(draft, 'nothing was written');
        const folder = await profileFolder(dir, { create: true });
        if (body.expect !== undefined && textRev(await shownProfile(dir, draft)) !== body.expect) {
          const own = await ownText(dir, draft);
          if (own === null || (own !== body.markdown && own !== body.pending)) {
            throw conflict('the profile changed since this page showed it (in another tab, or a new draft landed) — nothing was written',
              'read it again (GET …/profile), and edit that one');
          }
        }
        // A redraft that landed over an earlier edit and is not on disk yet: that edit is set aside
        // first, as save() would have — kept, never overwritten by this one.
        const { setAsideEdit: setAside, ...p } = draft.profile ?? {};
        if (setAside) await setAsideEdit(dir, p.file);
        await replaceFile(path.join(folder, 'edited.md'), body.markdown);
        const drafts = Array.isArray(p.drafts) ? p.drafts : [];
        const blank = !body.markdown.trim();
        const next = {
          ...draft,
          profile: {
            ...p,
            state: blank ? (drafts.length ? 'ready' : 'none') : 'edited',
            file: blank ? (drafts.at(-1)?.file ?? null) : PROFILE_EDITED,
            error: null,
          },
        };
        after = textRev(await shownProfile(dir, next));
        return next;
      }).then((out) => ({ ...out, textRev: after }));
    },

    /**
     * POST …/commit {expect:{name, style, hero, views, descriptions, profile}} — save the draft as a character
     * (create mode). Free: local file writes only. ONE section (mutex + lock):
     *   1. fold and reconcile;  2. already saved → 200 with the recorded result (nothing written);
     *   3. 409 while a batch or a profile draft is pending;
     *   4. `expect` must be everything of the save the person reviewed, as the draft stores it now: the
     *      character's name (it names every file), the art style (kept for new views), the hero and the
     *      views IN ORDER (each becomes a numbered reference file), and the one-line descriptions of
     *      those images (their sidecars) — else a 409 says what changed (another tab can change any of them);
     *   5. the fold is persisted FIRST — a redraft that replaced the person's edit sets the edit aside
     *      here — so the plan reads the profile the page shows, never an edit that was replaced;
     *   6. planCommit (the 7-reference cap, the name, #11 prefix takeover both ways, files already
     *      there); then the profile it would write must be the one reviewed (expect.profile is the
     *      `rev` GET …/profile returned) — else a 409; a conflict is a 409 naming the files. NOTHING
     *      of the save is written before these pass;
     *   7. applyCommit (the studio-wide save lock; it records the plan as `committing` before the
     *      first copy, so a crash resumes it, and never overwrites).
     * A filesystem without hard links is applyCommit's own ENOLINKS refusal, surfaced as it is.
     * 201 {slug, files:[{file, imageId, view, sha256}], profile, mode} — file names, never paths.
     */
    commit(id, body) {
      const dir = dirOf(id);
      checkFields(body, { expect: 'object!' }, 'a save');
      checkFields(body.expect, { name: 'string!', style: 'string|null!', hero: 'string!', views: 'array!', descriptions: 'object!', profile: 'string|null!' }, 'expect');
      const { name: wantName, style, hero, views: wantViews, descriptions: wantDescriptions, profile: wantProfile } = body.expect;
      if (!IMAGE_ID_RE.test(hero)) throw bad(`expect.hero: not an image id (${JSON.stringify(hero).slice(0, 40)})`, 'image ids look like i003');
      if (wantViews.length > MAX_REFS - 1 || !wantViews.every((v) => typeof v === 'string' && IMAGE_ID_RE.test(v))) {
        throw bad(`expect.views must be the view image ids in order (at most ${MAX_REFS - 1})`, 'e.g. ["i004", "i005"] — nothing was written');
      }
      if (!Object.entries(wantDescriptions).every(([k, v]) => IMAGE_ID_RE.test(k) && typeof v === 'string')) {
        throw bad('expect.descriptions must map the saved image ids to the one-line descriptions shown', 'e.g. {"i001": "front, smiling"} — {} when none; nothing was written');
      }
      if (wantProfile !== null && !/^[0-9a-f]{64}$/.test(wantProfile)) throw bad('expect.profile must be the rev GET …/profile returned for the profile you reviewed', 'nothing was written');
      return withDraft(id, async () => {
        await assertFolder(dir);
        let applying = false;
        try {
          const out = await writeSection(dir, async () => {
            const { raw, draft: folded } = await loadFolded(dir);
            if (folded.target?.promote) throw conflict('Finish adding this reference in Studio history.');
            // Already saved: the recorded result, whatever runs on the draft now — this path writes
            // nothing, and a saved draft still takes "Check again" on its paid images, which must not
            // turn a repeated save into a 409.
            if (folded.status === 'committed') {
              const c = folded.commit;
              if (!c || typeof c !== 'object') throw httpError(500, 'this draft is marked saved but records no save', 'draft.json was edited by hand');
              return { status: 200, body: savedResult({ slug: c.slug, files: c.files, profile: c.profileFile, mode: c.mode }) };
            }
            assertIdle(folded, 'save it');
            if ((folded.kind === 'extend') !== (wantProfile === null)) {
              throw bad('expect.profile is null only when adding to an existing character.');
            }
            await assertBinding(dirs, dir, folded);
            const name = String(folded.brief?.name ?? '').trim();
            if (name !== wantName.trim()) {
              throw conflict('the character\'s name changed since this page showed it — nothing was saved',
                `this draft now saves as ${JSON.stringify(name)}: reload it, check the name, and save again`);
            }
            if ((folded.brief?.style ?? null) !== style) {
              throw conflict('the art style changed since this page showed it — nothing was saved', 'reload the draft, check the style, and save again');
            }
            const sel = folded.selection ?? {};
            const views = Array.isArray(sel.views) ? sel.views : [];
            if (sel.hero !== hero || !same(views, wantViews)) {
              throw conflict('the selection changed since this page showed it — nothing was saved',
                `this draft now saves ${sel.hero ? `${[sel.hero, ...views].join(', ')} (the hero first, in this order)` : 'no hero'}: reload it, check the set, and save again`);
            }
            // The sidecar line each saved image gets: the descriptions of the saved images, nothing else.
            const stored = Object.fromEntries([sel.hero, ...views].filter((x) => typeof sel.descriptions?.[x] === 'string' && sel.descriptions[x])
              .map((x) => [x, sel.descriptions[x]]));
            if (canonicalJson(stored) !== canonicalJson(wantDescriptions)) {
              throw conflict('the image descriptions changed since this page showed them — nothing was saved', 'reload the draft, check the descriptions, and save again');
            }
            // applyCommit reads draft.json and records into it, and planCommit reads the profile from
            // disk: the fold lands first — with a replaced edit set aside — so both see what was shown.
            let draft = folded;
            if (!same(raw, folded)) draft = await save(dir, folded);
            else forgetFacts(id);
            // The roster is every profile on disk: planCommit reads profilesDir itself (and rescans
            // the references), so nothing the server cached can loosen a check.
            const plan = await planCommit({ draft, draftDir: dir, refsDir, profilesDir, studioDir, now: nowIso() });
            if (plan.profile && sha256(plan.profile.text) !== wantProfile) {
              throw conflict('the profile changed since this page showed it — nothing was saved',
                'reload the profile (GET …/profile), read it again, and save with its rev');
            }
            if (plan.conflicts.length) {
              throw conflict(`cannot save ${plan.name}: ${plan.conflicts.map((c) => c.reason).join('; ')} — nothing was written`,
                plan.mode === 'append'
                  ? plan.conflicts.find((c) => c.hint)?.hint ?? 'Check the existing references and their captions before trying again.'
                  : 'existing files are never overwritten — rename the character, or move the files named here out of the way');
            }
            applying = true;
            return { status: 201, body: savedResult(await applyCommit(plan, { draftDir: dir, guard: async (d) => {
              await checkManualEdit(plan.slug, { allow: d.id, claiming: !d.target, refs: [...(d.target?.existingRefs ?? []), ...plan.files] });
              await assertBinding(dirs, dir, d);
            } })) };
          });
          return out;
        } finally {
          // A save that ran (or stopped half way, left `committing` to be resumed) changed the draft.
          if (applying) await readDraft(dir).then(announce, () => {});
        }
      });
    },

    /**
     * The studio half of deleting a character (DELETE /api/cast/profiles/:slug in routes/cast.js).
     * The drafts it was SAVED from are those listed in characters/<slug>.json that are real draft
     * folders saved or bound to THIS slug, including open sessions — never an unbound open draft,
     * another character's, a link, or anything an id that is not a draft id would point at.
     *
     * Those drafts hold PAID images — the saved references are copies; the looks and views never
     * chosen exist only there. So they go with the character ONLY when the request confirms how many
     * images that is (`draftImages`, the count characterDrafts gave the person): another number is a
     * 409 that names the scope and deletes NOTHING. Without it, the character goes (its profile, and
     * when asked its references, and its studio file) and its drafts STAY — no longer any character's,
     * each one deletable on its own (remove()). A character made by hand has no drafts either way.
     *
     * A cascade HOLDS every such draft (mutex + writer lock, in id order) while it is checked and
     * while it goes: a lock a terminal command holds, a batch or a profile draft still pending, or a
     * save not finished is a 409 and NOTHING is deleted. The rest runs under the studio-wide save lock
     * (applyCommit's own, beside the character files), so no save of another character runs while
     * this one's references are judged by the roster — a save copies its references before it writes
     * its profile, and in between they would count as this character's. In that lock, in this order:
     *   0. any draft still mid-save AS THIS SLUG anywhere in the studio (a save that stopped before
     *      it wrote the character file lists nothing) is a 409 — resumed, it would bring the character
     *      back; and for a cascade, the history is read again (a save that finished meanwhile added a
     *      draft none of the checks held);
     *   1. (cascade) each draft is renamed to a `.deleting-<slug>` tombstone — one that cannot be is a
     *      409, the others are put back, and nothing is deleted;
     *   2. `removeProfile()` — the route's own deletion of the profile and, when asked, its
     *      references; if it throws, the drafts are put back (a draft whose profile went anyway is
     *      then deletable on its own: see remove());
     *   3. the character file — and only now, the delete having happened, each tombstone is renamed
     *      `.deleted`. Recovery treats the two apart (recover()): a `.deleting-<slug>` tombstone whose
     *      character still has its profile is a delete that never happened, and is PUT BACK; only a
     *      `.deleted` one, or one whose character is gone, is removed.
     * The tombstones are removed after the locks are released.
     * @param {string} slug
     * @param {() => Promise<void>} removeProfile
     * @param {{draftImages?:unknown, historyVersion?:unknown, abandonRequests?:unknown}} [o]  the ?draftImages=<n> query value, as received
     * @returns {Promise<{draftsDeleted:number, draftImages:number, draftsKept:number}>}
     */
    async deleteCharacter(slug, removeProfile, { draftImages, historyVersion, abandonRequests } = {}) {
      if (abandonRequests !== undefined && (typeof abandonRequests !== 'string' || !/^[1-9][0-9]*$/.test(abandonRequests))) {
        throw bad('Confirm the number of recoverable requests before deleting them.');
      }
      if (historyVersion !== undefined && (draftImages === undefined || typeof historyVersion !== 'string' || !QUOTE_RE.test(historyVersion))) {
        throw bad('Confirm both the count and the current Studio history version.');
      }
      if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug)) throw bad('not a character id', 'lowercase letters, digits and dashes');
      if (draftImages !== undefined && (typeof draftImages !== 'string' || !/^\d{1,5}$/.test(draftImages))) {
        throw bad('draftImages must be the number of draft images the person was shown', `GET /api/cast/profiles/${slug}/drafts says how many — nothing was deleted`);
      }
      const { charFile, listed, candidates } = await savedDraftsOf(slug);
      // Only a confirmed count deletes the drafts; without one they stay (see above).
      const cascade = draftImages !== undefined;

      const tombs = await holdDrafts(cascade ? candidates : [], async (held) => {
        // Re-read under the locks: only a draft STILL saved as this slug goes.
        const targets = held.filter((h) => belongs(h.draft, slug));
        for (const { draft } of targets) {
          if (draft.status === 'committing') {
            throw conflict(`draft ${draft.id} is still being saved as ${slug} — nothing was deleted`, 'finish that save first (save it again from its page), then delete the character');
          }
          assertIdle(draft, `delete ${slug}`);
        }
        // The scope, counted under the locks, against the count the person confirmed.
        const { scope, receipts } = await historyScope(targets);
        // A paid receipt can be the only thing left in a session. Counting
        // downloaded images alone cannot authorize throwing that receipt away.
        if ((receipts.length || abandonRequests !== undefined)
          && (!historyVersion || Number(abandonRequests) !== receipts.length)) {
          throw conflict('Studio history has changed or contains recoverable requests. Check again for results or explicitly give up recovery before deleting. Nothing was deleted.');
        }
        if (cascade && Number(draftImages) !== scope.draftImages) {
          throw conflict(`deleting ${slug} with its drafts deletes the ${scope.drafts.length} draft${scope.drafts.length === 1 ? '' : 's'} it was saved from — ${scope.draftImages} paid image${scope.draftImages === 1 ? '' : 's'}, ${scope.unused} of them never used as a reference — not the ${draftImages} confirmed; nothing was deleted`,
            `show the person that scope, then confirm it: DELETE /api/cast/profiles/${slug}?draftImages=${scope.draftImages} (or leave draftImages out to keep the drafts)`);
        }
        const charactersDir = path.dirname(charFile);
        await fs.promises.mkdir(charactersDir, { recursive: true });
        return withLock(path.join(charactersDir, '.saves.lock'), async () => {
          // The history is read again UNDER the save lock: a save that finished between the first
          // read and this lock (an append from a terminal, say) listed a draft none of the checks
          // above held — deleting the character now would orphan it, unchecked. Nothing is deleted.
          // (Kept drafts need no such check: none of them goes.)
          const now = await listedIn(charFile, slug);
          if (cascade && !same(now, listed)) {
            const added = now.filter((x) => !listed.includes(x));
            throw conflict(`${slug} changed while it was being deleted — a save ${added.length ? `added draft ${added.join(', ')}` : 'changed its history'} — nothing was deleted`,
              'reload the Cast page, check what the character holds now, and delete it again');
          }
          if (historyVersion !== undefined) {
            const { summary } = await historySnapshot(dirs, slug, targets);
            if (summary.version !== historyVersion || summary.draftImages !== Number(draftImages)) {
              throw conflict('The character or Studio history changed. Nothing was deleted. Review it and confirm again.');
            }
          }
          // A save of this slug that stopped before writing the character file is listed nowhere —
          // and resumed later, it would bring the character back. Every save holds this lock while it
          // runs, so a draft `committing` here is one that stopped.
          // An incomplete longer name may have placed its images before
          // publishing its profile. The current roster alone cannot authorize
          // removal of those images by a shorter owner.
          const { refs } = await appendInventory(dirs, slug);
          const stopped = await interruptedSave(studioDir, slug, new Set(targets.map((t) => t.id)), false, false, refs.map((r) => r.id));
          if (stopped) {
            throw conflict(`draft ${stopped} is mid-save as ${slug} or has reserved one of its references — nothing was deleted`,
              `finish that save first (save draft ${stopped} again), then delete the character`);
          }
          const moved = [];
          // Back where they were, newest first; each draft's writer lock is still held (it moved with
          // the folder and comes back with it). One that cannot go back is said loudly: recovery puts
          // a `.deleting-` tombstone back while the character still has its profile.
          const putBack = async () => {
            for (const t of moved.reverse()) {
              await fs.promises.rename(t.tomb, t.dir).catch((e) => log(`draft ${t.id}: could NOT be put back after a failed delete of ${slug} (${e.message}) — the server puts it back at its next start`));
            }
          };
          const stamp = `${process.pid}-${Date.now()}`;
          for (const { id, dir } of targets) {
            const tomb = path.join(draftsRoot, `.${id}.deleting-${slug}-${stamp}`);
            try {
              await fs.promises.rename(dir, tomb);
              moved.push({ id, dir, tomb });
            } catch (e) {
              await putBack();
              throw conflict(`draft ${id} could not be removed with ${slug} (${e.message}) — nothing was deleted`, 'check that folder\'s permissions, then delete the character again');
            }
          }
          // The studio history is taken out of the way BEFORE the profile goes, as part of the same
          // delete: a process that stops between the two must not leave a history behind a character
          // that is gone (a new character of that name would inherit its drafts). Recovery puts it back
          // while the profile still exists, and removes it once the profile is gone.
          const staged = path.join(charactersDir, `.${slug}.json.deleting-${stamp}`);
          const hasHistory = await fs.promises.lstat(charFile).then(() => true, () => false);
          if (hasHistory) {
            try {
              await fs.promises.rename(charFile, staged);
            } catch (e) {
              await putBack();
              throw conflict(`${slug}'s studio history could not be moved out of the way (${e.message}) — nothing was deleted`, 'check the characters folder\'s permissions, then delete the character again');
            }
          }
          const unstage = () => (hasHistory ? fs.promises.rename(staged, charFile).catch((e) => log(`${slug}: its studio history could NOT be put back after a failed delete (${e.message}) — the server puts it back at its next start`)) : null);
          try {
            await removeProfile();
          } catch (e) {
            await unstage();
            await putBack();
            throw e;
          }
          // The studio history goes with the character (every draft it lists that was still saved
          // as this slug is gone with it).
          if (hasHistory) await fs.promises.rm(staged, { force: true });
          // Done: from here the tombstones are disposable. One that cannot be renamed stays
          // `.deleting-`, and recovery removes it too (its character has no profile any more).
          const gone = [];
          for (const t of moved) {
            const done = path.join(draftsRoot, `.${t.id}.deleted-${stamp}`);
            gone.push({ ...t, tomb: await fs.promises.rename(t.tomb, done).then(() => done, () => t.tomb) });
          }
          return { gone, scope };
        }, { command: LOCK_COMMAND, what: 'the cast studio\'s character saves' });
      });

      const kept = cascade ? 0 : candidates.length;
      for (const { id, tomb } of tombs.gone) {
        forgetFacts(id);
        await fs.promises.rm(tomb, { recursive: true, force: true }).catch((e) => log(`draft ${id}: deleted, but its folder could not be removed (${e.message}) — recovery removes it next start`));
        const status = { draftId: id, status: 'deleted', active: 0, updatedAt: nowIso() };
        bus.emit(`cast:${id}`, { type: 'draft', ...status });
        bus.emit('*', { type: 'cast-status', ...status });
      }
      changedCharacter(slug, true);
      return { draftsDeleted: tombs.gone.length, draftImages: tombs.scope.draftImages, draftsKept: kept };
    },

    /**
     * What deleting a character would delete in the studio — the drafts it was saved from and the paid
     * images they hold (`unused`: never a reference) — for the confirmation DELETE …?draftImages=<n>
     * needs. Read only, as listed now; the delete counts again under its locks.
     * @returns {Promise<{slug:string, drafts:{id:string, images:number, references:number}[], draftImages:number, unused:number}>}
     */
    async characterDrafts(slug) {
      if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug)) throw bad('not a character id', 'lowercase letters, digits and dashes');
      const { scope } = await historyScope(await readSessions(slug));
      return { slug, ...scope };
    },

    /**
     * Soft: the draft is kept, and takes no new work (a retrieve of what was already paid for still
     * runs). Refused while anything is pending — that work would carry on into a discarded draft.
     */
    discard(id, body) {
      dirOf(id);
      noBody(body, 'a discard');
      return mutate(id, async (draft) => {
        if (draft.kind === 'extend' && await historyHolds(draft)) throw conflict('This draft belongs to the character’s Studio history.');
        if (draft.status === 'discarded') return undefined;
        if (draft.status !== 'open') {
          throw conflict(`this draft is ${draft.status} — it cannot be discarded`,
            draft.status === 'committed' ? 'a saved draft goes with its character: delete the character on the Cast page' : 'run the save again to finish it first');
        }
        assertIdle(draft, 'discard it');
        return { ...draft, status: 'discarded' };
      });
    },

    /**
     * Hard delete: the folder and every paid image in it. `images` must be the image count the person
     * was shown, so a stale page cannot delete images it never listed. Refused while work is pending,
     * and for a draft that is (being) saved — that one goes with its character — unless no character
     * holds it any more (historyHolds: its profile deleted, by hand or with the drafts kept, or a new
     * character of that name whose history does not list it): no route would ever remove that one,
     * and its paid images would be stuck. The folder
     * is renamed to a tombstone INSIDE the lock and only then removed: a removal that fails half way
     * never leaves something that reads as a draft with missing images.
     * @param {string} id
     * @param {{images:unknown, done:unknown, updatedAt:unknown, profileVersion?:unknown}} o Counts and revisions the person confirmed
     */
    remove(id, { images, done, updatedAt, profileVersion } = {}) {
      const dir = dirOf(id);
      if (typeof images !== 'string' || !/^\d{1,4}$/.test(images)) {
        throw bad('say how many images you are deleting: ?images=<n>', 'the count the draft shows — a stale page must not delete images it never listed');
      }
      const n = Number(images);
      return withDraft(id, async () => {
        await assertFolder(dir);
        const tomb = path.join(draftsRoot, `.${id}.deleted-${process.pid}-${Date.now()}`);
        await writeSection(dir, async () => {
          const { draft } = await loadFolded(dir);
          if (draft.status === 'committing' || ((draft.status === 'committed' || draft.kind === 'extend') && await historyHolds(draft))) {
            throw conflict(`this draft is ${draft.status} — a saved draft goes with its character`, 'delete the character on the Cast page to remove it');
          }
          assertIdle(draft, 'delete it');
          const count = (draft.images ?? []).length;
          if (count !== n) throw conflict(`this draft has ${count} image${count === 1 ? '' : 's'}, not ${n} — nothing was deleted`, 'reload it, check what will go, and confirm again');
          // Retrieval fills an existing slot. Its paid picture was not in an earlier confirmation,
          // even when the number of slots has not changed.
          if (typeof done !== 'string' || !/^\d{1,4}$/.test(done)) {
            throw bad('confirm the finished pictures too, with ?images=<n>&done=<m>', 'check the draft again before deleting it');
          }
          const finished = draft.images.filter((x) => x.status === 'done').length;
          if (finished !== Number(done)) {
            throw conflict(`this draft now has ${finished} finished picture${finished === 1 ? '' : 's'} — nothing was deleted`, 'check what will go and confirm again');
          }
          // Another tab can edit a profile or finish a paid redraft without ever adding an image.
          if (typeof updatedAt !== 'string' || !updatedAt) {
            throw bad('confirm the draft revision with updatedAt', 'check the draft again before deleting it');
          }
          if (draft.updatedAt !== updatedAt || profileVersion !== (await profileInventoryOf(dir)).profileVersion) {
            throw conflict('this draft changed since you reviewed it — nothing was deleted', 'check the draft and confirm again');
          }
          await fs.promises.rename(dir, tomb);
        });
        forgetFacts(id);
        await fs.promises.rm(tomb, { recursive: true, force: true }).catch((e) => log(`draft ${id}: deleted, but its folder could not be removed (${e.message}) — recovery removes it next start`));
        const status = { draftId: id, status: 'deleted', active: 0, updatedAt: nowIso() };
        bus.emit(`cast:${id}`, { type: 'draft', ...status });
        bus.emit('*', { type: 'cast-status', ...status });
        return { deleted: id, images: n };
      });
    },

    /**
     * At startup: fold every draft and persist what moved — batches whose child died mid-run, jobs the
     * server lost when it stopped — so a person never sees a pending job nobody is running. Drafts are
     * done ONE AT A TIME (each write section adds a process 'exit' listener). A draft a terminal
     * command holds is skipped and logged, never written under its lock; a damaged one is logged.
     * Sends nothing, and never throws.
     */
    async recover() {
      let names = [];
      const list = async () => {
        try {
          names = await fs.promises.readdir(draftsRoot);
          return true;
        } catch (e) {
          if (e.code !== 'ENOENT') log(`recovery could not list ${draftsRoot}: ${e.message}`);
          return false;
        }
      };
      if (!(await list())) return;
      // A character delete that stopped half way first (deleteCharacter): under the studio-wide save
      // lock — a delete under way holds it, and its rollback copies are its own — each `.deleting-`
      // tombstone is PUT BACK while its character still has its profile (the delete never happened),
      // and removed once the profile is gone (it did). The lock held by another live process: left
      // alone, for that process (or the next start) to finish.
      const charactersDir = path.join(studioDir, 'characters');
      const pending = names.filter((n) => DELETING_RE.test(n));
      // …and the studio history such a delete took out of the way (`.<slug>.json.deleting-…`).
      const histories = (await fs.promises.readdir(charactersDir).catch(() => [])).filter((n) => STAGED_HISTORY_RE.test(n));
      if (pending.length || histories.length) {
        try {
          await fs.promises.mkdir(charactersDir, { recursive: true });
          await withLock(path.join(charactersDir, '.saves.lock'), async () => {
            for (const name of histories) {
              const [, slug] = STAGED_HISTORY_RE.exec(name);
              const staged = path.join(charactersDir, name);
              try {
                if (!(await characterRemains({ commit: { slug } }))) { await fs.promises.rm(staged, { force: true }); continue; }
                const home = path.join(charactersDir, `${slug}.json`);
                if (await fs.promises.lstat(home).then(() => true, () => false)) {
                  log(`${slug}: a stopped delete left ${name}, but ${slug}.json exists too — both are left as they are`);
                  continue;
                }
                await fs.promises.rename(staged, home);
                log(`${slug}: its studio history is put back — the delete stopped before it happened`);
              } catch (e) {
                log(`${slug}: a stopped delete's history could not be settled (${e.message}) — left as ${name}`);
              }
            }
            for (const name of pending) {
              const [, id, slug, pid] = DELETING_RE.exec(name);
              const tomb = path.join(draftsRoot, name);
              try {
                const happened = !(await characterRemains({ commit: { slug } }));
                if (happened) { await fs.promises.rm(tomb, { recursive: true, force: true }); continue; }
                const home = dirOf(id);
                if (await fs.promises.lstat(home).then(() => true, () => false)) {
                  log(`draft ${id}: a stopped delete of ${slug} left ${name}, but drafts/${id} exists too — both are left as they are`);
                  continue;
                }
                // The draft's writer lock moved with it, held by the delete that stopped. Inside a
                // tombstone nobody else could take it; if its owner is that very process and it is
                // dead, it is provably stale — the draft comes back usable. Any other lock stays.
                const lock = path.join(tomb, '.writer.lock');
                const owner = await fs.promises.readFile(path.join(lock, 'owner.json'), 'utf8').then(JSON.parse, () => null);
                if (owner && owner.pid === Number(pid) && !isAlive(owner.pid)) await fs.promises.rm(lock, { recursive: true, force: true });
                await fs.promises.rename(tomb, home);
                log(`draft ${id}: put back — the delete of ${slug} stopped before it happened`);
              } catch (e) {
                log(`draft ${id}: a stopped delete of ${slug} could not be settled (${e.message}) — left as ${name}`);
              }
            }
          }, { command: LOCK_COMMAND, what: 'the cast studio\'s character saves' });
        } catch (e) {
          log(`recovery left a character delete's ${pending.length} draft(s) and ${histories.length} history file(s) as they are — ${e.message}`);
        }
        if (!(await list())) return;
      }
      for (const name of names) {
        try {
          if (TOMBSTONE_RE.test(name)) await fs.promises.rm(path.join(draftsRoot, name), { recursive: true, force: true });
          else if (DRAFT_ID_RE.test(name)) await recoverPromotion(await settle(name));
        } catch (e) {
          log(`draft ${name}: not recovered — ${e.message}`);
        }
      }
    },
  };

  // Every method a route calls (the cast-draft routes, the queue cancel, a character delete) refuses
  // without an absolute path. onEvent and recover never throw to a client; owns never throws.
  for (const name of Object.keys(api)) {
    const fn = api[name];
    if (typeof fn !== 'function' || name === 'owns' || name === 'onEvent' || name === 'recover') continue;
    api[name] = (...args) => {
      let out;
      try { out = fn(...args); } catch (e) { throw forClient(e); }
      return typeof out?.then === 'function' ? out.then(undefined, (e) => { throw forClient(e); }) : out;
    };
  }
  return api;
}

export default { createCastService, validateBatchBody, CLIENT_TOKEN_RE, BATCH_QUEUE_KINDS };
