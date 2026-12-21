// A cast-creation draft on disk, and the one function that turns a click into a priced, immutable
// work order (tech-design A.3). Layout under the studio root:
//
//   drafts/<draftId>/draft.json                 the manifest — written by ONE process (the server,
//                                               or a standalone CLI), always atomically
//   drafts/<draftId>/batches/bNNN.request.json  the work order: exclusive-create, never rewritten
//   drafts/<draftId>/batches/bNNN.journal.json  the child's per-image outcomes (child-written)
//   drafts/<draftId>/images/iNNN.<ext>          the paid images
//   drafts/<draftId>/profile/                   LLM profile drafts and the user's edit
//
// CONFIG-FREE: node builtins and the pure cast modules only. web/server imports this (lazily today),
// and a static path from here to config.js would snapshot env before the demo server points the
// transports at its mocks. So no util.js/logger.js/queue-transport.js either — this file does its
// own atomic writes.
//
// The money rules this file holds:
//   * planBatch is PURE. The price quoted and the work paid for come from the same request
//     document, which never carries image data (inputs are draft-relative paths; image-gen uploads
//     them at run time).
//   * Every cap is enforced BEFORE anything is queued; refusals carry statusCode/status + hint.
//   * Folding a journal is idempotent: a batch's ledger row is appended once, ever.
//   * A view that was paid for joins the set a save copies (`selection.views`) when it arrives, in the fold
//     that first sees it done, and never again (joinArrivals): what the person makes of the set afterwards
//     stands.
//   * ledgerTotals is DERIVED FROM THE IMAGES, not by summing ledger rows, so a retrieve that later
//     learns a billed figure can never count the same image twice (estimate + bill).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_IMAGE_MODEL, imageCapsFor, normalizeImageModel, shapeFor } from './image-models.js';
import { INPUT_ARG, buildImageArgs, targetFor } from './image-args.js';
import {
  STYLE_PRESETS, VIEWS, cleanFrontPrompt, editPrompt, heroPrompt, restylePrompt, styleById, variationPrompt, viewPrompt, viewTextOfPrompt,
} from './cast-prompts.js';
import { estimateImageItems, isUsd as money, sumUsd } from './image-pricing.js';

// ── ids and caps ────────────────────────────────────────────────────────────
// Ids reach file paths and job ids (`cast:<draftId>/<batchId>`), so they are plain fixed-shape
// tokens: no '.', '/', '\\', '%' or ':' can ever appear in one.
export const DRAFT_ID_RE = /^\d{8}-\d{6}-[0-9a-f]{4}$/;
export const BATCH_ID_RE = /^b\d{3}$/;
export const IMAGE_ID_RE = /^i\d{3}$/;
/** A draft image's file, relative to the draft folder — the only shape a journal may report. */
const IMAGE_FILE_RE = /^images\/i\d{3}\.(png|jpe?g|webp)$/;

/** A render can use at most 7 references per character (Kling's per-job cap; routes/cast.js). */
export const MAX_REFS = 7;
export const MAX_DRAFT_IMAGES = 64;
/** Queued + running batches per draft: enough to keep the lane busy, never a runaway click loop. */
export const MAX_PENDING_BATCHES = 2;
export const LIMITS = Object.freeze({
  name: 64, description: 2000, look: 1000, instruction: 500, viewText: 200, sidecar: 200, looks: 8, more: 4,
});

// The name rule: mirrors web/server/routes/cast.js:13 (a parity test pins it; src/lib never imports
// web/server). Checked here only when a name is given (it is optional until save); cast-commit.js
// re-exports it.
export const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

export const DRAFT_KINDS = Object.freeze(['scratch', 'upload', 'extend']);
export const BATCH_KINDS = Object.freeze(['looks', 'more', 'edit', 'restyle', 'views', 'retrieve']);
/** Batch states whose work may still be pending or paid for: a commit, a discard or a second writer waits. */
export const ACTIVE_BATCH_STATES = Object.freeze(['queued', 'running']);
const ACTIVE_STATES = new Set(ACTIVE_BATCH_STATES);
export const TERMINAL_BATCH_STATES = Object.freeze(['done', 'partial', 'failed', 'cancelled', 'interrupted']);
const TERMINAL = new Set(TERMINAL_BATCH_STATES);
const BATCH_STATES = new Set([...ACTIVE_STATES, ...TERMINAL]);
const IMAGE_STATUSES = new Set(['pending', 'submitted', 'done', 'failed', 'refused', 'abandoned', 'not-sent']);
const VIEW_IDS = VIEWS.map((v) => v.id);
const EDIT_PRESETS = Object.freeze(['clean-front']);

/** An HTTP-shaped refusal: routes send {error: message, hint}; CLIs print the message and exit 1. */
function refuse(code, message, hint) {
  return Object.assign(new Error(message), { status: code, statusCode: code, ...(hint ? { hint } : {}) });
}

/** Run a pure builder whose plain Error means "bad input" and surface it as a 400. */
function as400(fn, hint) {
  try {
    return fn();
  } catch (e) {
    if (e?.statusCode) throw e;
    throw refuse(400, e?.message ?? String(e), hint);
  }
}

const pad3 = (n) => String(n).padStart(3, '0');
const nowIso = (now) => (typeof now === 'string' && now ? now : new Date().toISOString());
const str = (v) => (v == null ? '' : String(v));

/** drafts/<id> under the studio root — only for a well-formed id, so a URL can never walk out. */
export function draftDirFor(studioDir, id) {
  if (typeof id !== 'string' || !DRAFT_ID_RE.test(id)) throw refuse(400, `not a draft id: ${JSON.stringify(id)}`, 'draft ids look like 20261212-100000-a3f9');
  return path.join(studioDir, 'drafts', id);
}

function newDraftId(now) {
  const parsed = new Date(now);
  const t = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  const p = (n) => String(n).padStart(2, '0');
  const stamp = `${t.getUTCFullYear()}${p(t.getUTCMonth() + 1)}${p(t.getUTCDate())}-${p(t.getUTCHours())}${p(t.getUTCMinutes())}${p(t.getUTCSeconds())}`;
  return `${stamp}-${crypto.randomBytes(2).toString('hex')}`;
}

// ── atomic files ────────────────────────────────────────────────────────────
let tmpSeq = 0;

/**
 * Replace `file` via a sibling temp file + rename: a reader (the server, the UI's next poll) sees the
 * old bytes or the new ones, never half a manifest. The temp name carries pid AND a counter because
 * one process may have several writes of the same file in flight (interleaved async folds).
 */
async function writeJsonAtomic(file, value) {
  const text = `${JSON.stringify(value, null, 2)}\n`; // throws (circular, BigInt) before any file is touched
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${++tmpSeq}.tmp`);
  try {
    await fs.promises.writeFile(tmp, text, { flag: 'wx' });
    await fs.promises.rename(tmp, file);
  } catch (e) {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

async function readJson(file) {
  return JSON.parse(await fs.promises.readFile(file, 'utf8'));
}

// Filesystems that cannot hard-link (FAT/exFAT, some network mounts).
const NO_LINK = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EMLINK']);

/**
 * Put the finished temp file `tmp` at `target` only if nothing is there — the one primitive behind
 * every "never twice, never over" file here (request files, journal claims, a commit's references).
 * A hard link is atomic AND exclusive: a reader sees no file or the whole file, and a second writer
 * gets EEXIST. A filesystem without hard links is REFUSED (code ENOLINKS) rather than given a
 * weaker fallback: a check-then-rename can overwrite, and an exclusive create is not atomic, so a
 * crash could leave a half file that blocks a batch id or a reference name for good.
 * @returns {Promise<boolean>} false when `target` already exists
 */
export async function placeExclusive(tmp, target) {
  try {
    await fs.promises.link(tmp, target);
    return true;
  } catch (e) {
    if (e.code === 'EEXIST') return false;
    if (!NO_LINK.has(e.code)) throw e;
    throw Object.assign(new Error(`cannot create ${path.basename(target)} safely: ${path.dirname(target)} is on a filesystem without hard links (${e.code}), which this needs to never overwrite a file — nothing was written`), {
      status: 500, statusCode: 500, code: 'ENOLINKS',
      hint: 'keep the cast studio and elements/references on a disk with hard links (APFS, ext4, NTFS — not FAT/exFAT)',
    });
  }
}

/** Create `file` holding `text` only if it does not exist yet (placeExclusive); false when it does. */
export async function writeExclusive(file, text) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${++tmpSeq}.tmp`);
  await fs.promises.writeFile(tmp, text, { flag: 'wx' });
  try {
    return await placeExclusive(tmp, file);
  } finally {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
  }
}

/**
 * The real path of a file in one of a draft's own folders (`images/iNNN.ext`, `profile/edited.md`),
 * or a refusal (`notInDraft`; ENOENT when it is missing). The name is checked elsewhere, but readers
 * follow links: a file — or its whole folder — that links out of the draft (a shared or copied one)
 * would upload, or save as a cast reference or profile, some other local file. So it must be a
 * regular file in this draft's own `folder`.
 */
export async function draftOwnFile(draftDir, rel, folder) {
  const [real, root] = await Promise.all([fs.promises.realpath(path.join(draftDir, ...String(rel).split('/'))), fs.promises.realpath(draftDir)]);
  if (path.dirname(real) !== path.join(root, folder) || !(await fs.promises.stat(real)).isFile()) {
    throw Object.assign(new Error(`${rel} is not a file in this draft's own ${folder} folder (it links elsewhere)`), { notInDraft: true });
  }
  return real;
}

/** draftOwnFile for a draft image (`images/iNNN.ext`). */
export const draftImagePath = (draftDir, rel) => draftOwnFile(draftDir, rel, 'images');

// ── the writer lock ─────────────────────────────────────────────────────────
// draft.json is replaced whole (atomic rename) but has no compare-and-swap, so two processes that
// read it and write it back lose one another's change: a stale "open" written over a discard, a
// discard written over a batch that is being paid for. Every standalone command that rewrites a draft
// (or a character's references) therefore holds this lock across its read → check → write. The web
// server takes the same lock around each of its own short read → check → write sections (and orders
// its writes in-process as well), but never across a child's run: `cast-images --batch` and
// `cast-profile --server`, which it spawns, never write draft.json and take no lock.
const LOCK_NAME = '.writer.lock';

/** The refusal of a lock someone holds: who, since when, whether they still run, and the way out. */
async function lockRefusal(lockDir, what) {
  let owner = null;
  try { owner = JSON.parse(await fs.promises.readFile(path.join(lockDir, 'owner.json'), 'utf8')); } catch { /* being written, or left empty by a crash */ }
  const alive = Number.isInteger(owner?.pid) ? isPidAlive(owner.pid) : null;
  if (alive === null) {
    // Its owner file is not written yet (a command that is starting right now) or was lost: whether
    // anyone holds it is unknown, so the advice is to try again — deleting it could let two in.
    return refuse(409, `a cast command may be starting on ${what} — its lock (${lockDir}) does not name an owner yet. Nothing was sent or changed.`,
      `run this again in a moment; only if it keeps saying this and no cast command is running, delete ${lockDir}`);
  }
  const who = `${owner.command ?? 'a cast command'} (pid ${owner.pid}, since ${owner.startedAt}) ${alive ? 'is still running' : 'is no longer running'}`;
  return refuse(409, `a cast command is already working on ${what} — ${who}. Nothing was sent or changed. If no cast command is running, delete ${lockDir} and run this again.`,
    alive ? 'wait for it to finish, then run this again' : `no cast command holds it any more: delete ${lockDir}, then run this again`);
}

/**
 * Run `fn` holding the lock `lockDir`: an exclusive mkdir (atomic on every filesystem, hard links or
 * not) with an owner file inside {pid, startedAt, command}. Held by someone else → a 409 at once,
 * no waiting. Released in `finally`, and on a forced process exit too.
 *
 * WHY a leftover lock is never taken over: every break-then-acquire scheme (owner dead → remove →
 * mkdir) has a window in which two processes each believe they removed the stale lock and acquired a
 * fresh one, and then both write. A lock left by a crash is reported instead — with whether its
 * owner still runs and the exact path to delete — and the person deletes it.
 * @param {string} lockDir
 * @param {() => Promise<T>} fn
 * @param {{command?:string, what?:string}} [o]  command: who holds it (shown to the next caller)
 * @returns {Promise<T>}
 * @template T
 */
export async function withLock(lockDir, fn, { command = 'a cast command', what = 'this draft' } = {}) {
  try {
    await fs.promises.mkdir(lockDir);
  } catch (e) {
    if (e.code === 'EEXIST') throw await lockRefusal(lockDir, what);
    throw e;
  }
  // A forced exit (a second Ctrl-C) skips `finally`; 'exit' listeners still run, synchronously.
  const release = () => { try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch { /* best effort */ } };
  process.once('exit', release);
  try {
    await fs.promises.writeFile(path.join(lockDir, 'owner.json'), `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), command })}\n`);
    return await fn();
  } finally {
    process.removeListener('exit', release);
    await fs.promises.rm(lockDir, { recursive: true, force: true }).catch(() => {});
  }
}

/** withLock on a draft's own lock (`<draftDir>/.writer.lock`). */
export function withDraftLock(draftDir, fn, { command } = {}) {
  return withLock(path.join(draftDir, LOCK_NAME), fn, { command, what: `draft ${path.basename(path.resolve(draftDir))}` });
}

// ── the draft manifest ──────────────────────────────────────────────────────
function validateTarget(target) {
  if (!target || typeof target !== 'object') throw refuse(400, 'an extend draft needs the character it extends', 'pass target: {slug, name, heroRef, existingRefs}');
  if (typeof target.slug !== 'string' || !SLUG_RE.test(target.slug)) throw refuse(400, 'not a character id', 'lowercase letters, digits and dashes');
  const refs = target.existingRefs ?? [];
  if (!Array.isArray(refs) || !refs.every((r) => typeof r === 'string' && r && !/[/\\]/.test(r))) {
    throw refuse(400, 'existingRefs must be reference file names', 'e.g. ["ann-01.png"]');
  }
  return {
    slug: target.slug,
    name: str(target.name).trim() || target.slug,
    heroRef: typeof target.heroRef === 'string' && target.heroRef ? target.heroRef : null,
    existingRefs: [...refs],
    // The web studio binds each source to its original bytes. Older CLI drafts carry neither
    // field and keep their original manifest shape.
    ...(typeof target.revision === 'string' && /^[a-f0-9]{64}$/.test(target.revision) ? { revision: target.revision } : {}),
    ...(typeof target.remembered === 'boolean' ? { remembered: target.remembered } : {}),
  };
}

/** Validate a brief + model into the v1 manifest. Pure; throws 400s before anything touches disk. */
function newDraftObject(init, id, now) {
  const kind = init.kind ?? 'scratch';
  if (!DRAFT_KINDS.includes(kind)) throw refuse(400, `unknown draft kind "${kind}"`, `one of: ${DRAFT_KINDS.join(', ')}`);
  // Accept the brief nested (as the CLIs and tests pass it) or flat (as the route body arrives).
  const src = init.brief && typeof init.brief === 'object' ? init.brief : init;

  const name = str(src.name).trim();
  if (name && !SAFE_NAME.test(name)) throw refuse(400, 'that name cannot be a character name', 'letters/numbers/spaces, up to 64 characters — e.g. "keeper"');

  const description = str(src.description).trim();
  // A scratch draft is drawn from its words alone; an upload has its image, an extend its character.
  if (kind === 'scratch' && !description) throw refuse(400, 'describe the character first', 'who they are, in a sentence or two');
  if (description.length > LIMITS.description) throw refuse(400, `the description is ${description.length} characters — the limit is ${LIMITS.description}`, 'shorten it; the look has its own field');
  const look = str(src.look).trim();
  if (look.length > LIMITS.look) throw refuse(400, `the look is ${look.length} characters — the limit is ${LIMITS.look}`, 'keep it to what a camera would see');

  // Scratch drafts always have a style (the recommended preset when none was picked); an upload may
  // keep its own ("Match my image" = null), and an extend draft inherits whatever the character has.
  let style = src.style == null || src.style === '' ? null : src.style;
  if (style == null && kind === 'scratch') style = STYLE_PRESETS.find((s) => s.recommended)?.id ?? STYLE_PRESETS[0].id;
  if (style != null) as400(() => styleById(style), `one of: ${STYLE_PRESETS.map((s) => s.id).join(', ')}`);

  const { id: model, provider, model: base } = as400(() => normalizeImageModel(init.model ?? DEFAULT_IMAGE_MODEL));
  let custom = null;
  if (base === 'custom') {
    const c = init.custom ?? {};
    // Snapshot the endpoints into the draft: an env change later must not silently re-point a draft
    // whose looks were made (and priced) on a different endpoint.
    custom = {
      provider,
      family: str(c.family).trim(),
      t2i: str(c.t2i).trim(),
      edit: str(c.edit).trim() || null,
    };
    as400(() => imageCapsFor(model, { custom }));
  }

  return {
    v: 1, id, kind, status: 'open', createdAt: now, updatedAt: now,
    brief: { name, description, look, style },
    target: kind === 'extend' ? validateTarget(init.target) : null,
    model, custom,
    seq: { image: 0, batch: 0, profile: 0 },
    batches: [], images: [],
    selection: { hero: null, views: [], descriptions: {} },
    profile: { state: 'none', jobId: null, drafts: [], file: null, error: null },
    ledger: [], commit: null, lastError: null,
  };
}

/**
 * Create drafts/<id>/{batches,images,profile} and draft.json v1.
 * @param {string} studioDir
 * @param {{kind?, brief?:{name,description,look,style}, name?, description?, look?, style?, model?, custom?, target?, now?, id?}} init
 * @param {{now?:string, id?:string}} [opts]
 * @returns {Promise<{draft:object, draftDir:string}>}
 */
export async function createDraft(studioDir, init = {}, opts = {}) {
  const now = nowIso(opts.now ?? init.now);
  const fixedId = opts.id ?? init.id;
  if (fixedId != null) draftDirFor(studioDir, fixedId); // validates
  const draft = newDraftObject(init, fixedId ?? 'pending', now); // every 400 before any write

  const root = path.join(studioDir, 'drafts');
  await fs.promises.mkdir(root, { recursive: true });
  let id = fixedId;
  let draftDir;
  for (let attempt = 0; ; attempt += 1) {
    id = fixedId ?? newDraftId(now);
    draftDir = path.join(root, id);
    try {
      await fs.promises.mkdir(draftDir); // exclusive: two creates in the same second never share a folder
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (fixedId != null || attempt >= 20) throw refuse(409, `draft ${id} already exists`, 'create it again for a fresh id');
    }
  }
  try {
    for (const sub of ['batches', 'images', 'profile']) await fs.promises.mkdir(path.join(draftDir, sub));
    draft.id = id;
    await writeJsonAtomic(path.join(draftDir, 'draft.json'), draft);
  } catch (e) {
    await fs.promises.rm(draftDir, { recursive: true, force: true }).catch(() => {}); // empty and ours
    throw e;
  }
  return { draft, draftDir };
}

function assertDraft(draft) {
  if (!draft || typeof draft !== 'object' || draft.v !== 1 || !DRAFT_ID_RE.test(String(draft.id))) {
    throw refuse(500, 'not a v1 cast draft', 'draft.json is damaged or from a newer version');
  }
}

/**
 * A local upload may be on disk when a crash prevents its manifest update.
 * Never reuse that id for another file, even if it has a different extension
 * or is a dangling link. The caller scans under the draft lock for a write.
 */
export async function occupiedImageIds(draftDir) {
  const folder = path.join(draftDir, 'images');
  for (const dir of [draftDir, folder]) {
    const stat = await fs.promises.lstat(dir).catch(() => null);
    if (!stat?.isDirectory()) throw refuse(409, 'The draft image folder is missing, inaccessible or links elsewhere.');
  }
  const ids = new Set();
  for (const name of await fs.promises.readdir(folder)) {
    const match = /^(i[0-9]{3})\./i.exec(name);
    if (match) ids.add(match[1].toLowerCase());
  }
  return ids;
}

/** Read drafts/<id>/draft.json (404-shaped when missing). */
export async function readDraft(draftDir) {
  let draft;
  try {
    draft = await readJson(path.join(draftDir, 'draft.json'));
  } catch (e) {
    if (e.code === 'ENOENT') throw Object.assign(refuse(404, 'no such draft', 'GET /api/cast/drafts lists them'), { code: 'ENOENT' });
    throw e;
  }
  assertDraft(draft);
  return draft;
}

/**
 * Atomically replace draft.json. `updatedAt` is bumped only when `opts.now` is given, so a caller
 * that folds and writes back an unchanged draft does not invent a change.
 * @returns {Promise<object>} the draft as written
 */
export async function writeDraft(draftDir, draft, opts = {}) {
  assertDraft(draft);
  // The one-writer rule is per FILE: writing a draft into another draft's folder would clobber it.
  if (path.basename(path.resolve(draftDir)) !== draft.id) throw refuse(500, `draft ${draft.id} does not live in ${path.basename(draftDir)}`);
  const next = opts.now ? { ...draft, updatedAt: nowIso(opts.now) } : draft;
  await writeJsonAtomic(path.join(draftDir, 'draft.json'), next);
  return next;
}

/** Every readable draft under the studio, newest first: [{id, status, kind, name, images, active, updatedAt}]. */
export async function listDrafts(studioDir) {
  const root = path.join(studioDir, 'drafts');
  let names;
  try {
    names = await fs.promises.readdir(root);
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  const out = [];
  for (const id of names.filter((n) => DRAFT_ID_RE.test(n))) {
    let d;
    // Folded, as `show` does: a batch whose process died is not reported as still active.
    try { d = await foldJournals(await readDraft(path.join(root, id)), path.join(root, id)); } catch { continue; } // not a draft (yet)
    out.push({
      id: d.id, status: d.status, kind: d.kind, name: d.brief?.name ?? '',
      images: (d.images ?? []).length,
      active: (d.batches ?? []).filter((b) => ACTIVE_STATES.has(b.state)).length,
      updatedAt: d.updatedAt,
    });
  }
  return out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)) || b.id.localeCompare(a.id));
}

// ── images: who may be drawn from, and in which shape ───────────────────────
const hasFile = (img) => typeof img?.file === 'string' && IMAGE_FILE_RE.test(img.file);
/** It was made, and its picture is in the draft. */
const isFinished = (img) => hasFile(img) && img.status === 'done';
/** A parent must have bytes on disk: a finished image, or one the user brought (upload/existing). */
export const isUsable = (img) => isFinished(img) || (hasFile(img) && (img.role === 'upload' || img.role === 'existing'));

function usableImage(draft, id, what) {
  if (typeof id !== 'string' || !IMAGE_ID_RE.test(id)) throw refuse(400, `${what}: not an image id (${JSON.stringify(id)})`, 'image ids look like i003');
  const img = (draft.images ?? []).find((x) => x.id === id);
  if (!img) throw refuse(400, `${what}: there is no image ${id} in this draft`);
  if (!isUsable(img)) throw refuse(400, `${what}: ${id} is not finished (${img.status}) — only a done image can be drawn from`, 'wait for it, or pick another image');
  return img;
}

/** An edit keeps its parent's framing: a full-body view stays portrait, a face stays square. */
function shapeOfImage(img) {
  if (img.view) {
    try { return shapeFor(img.view); } catch { /* fall through to the pixels */ }
  }
  const w = img.provenance?.width;
  const h = img.provenance?.height;
  return w > 0 && h > 0 && h / w >= 1.25 ? 'portrait' : 'square';
}

/** An extended character's references on disk: they count toward the same 7. */
const existingRefs = (draft) => (draft.kind === 'extend' ? (draft.target?.existingRefs ?? []).length : 0);

/**
 * How many references a set comes to (A.4 #10): the images `ids` name, plus an extended character's
 * existing references. An `existing` image (the extended character's own hero, copied into the draft)
 * is already among those, so it is not counted twice.
 */
const refCount = (draft, ids) => ids.filter((id) => (draft.images ?? []).find((x) => x.id === id)?.role !== 'existing').length + existingRefs(draft);

/** The 7-reference cap: the set `ids`, plus `extra` images not yet made. */
function capRefs(draft, ids, extra = 0) {
  const existing = existingRefs(draft);
  const total = refCount(draft, ids) + extra;
  if (total > MAX_REFS) {
    throw refuse(400, `that would make ${total} reference images — a render can use at most ${MAX_REFS} per character`,
      existing ? `${draft.target?.name ?? 'this character'} already has ${existing}; pick fewer views` : `the hero plus at most ${MAX_REFS - 1} views`);
  }
}

// The place a drawing will occupy. A new take may replace one from another look, but never
// a locked reference or another custom view just because they share the word "custom".
const sameView = (a, b) => a?.role !== 'existing' && a?.view === b.view
  && (b.view !== 'custom' || viewTextOfPrompt(a.prompt) === viewTextOfPrompt(b.prompt));

/** Count the actual set and any views already on their way to it before quoting or submitting.
 * Another take of a selected or pending view uses the same place. The CLI may also order views
 * of a look outside the set: those cannot join this selection when they arrive. */
function capViewOrder(draft, hero, specs) {
  capRefs(draft, [hero.id], specs.length);
  if (draft.selection?.hero !== hero.id) return specs.length;
  const selected = draft.selection.views ?? [];
  const places = selected.map((id) => draft.images.find((i) => i.id === id));
  const pending = new Set(draft.batches.filter((b) => ACTIVE_STATES.has(b.state)).flatMap((b) => b.imageIds));
  const coming = draft.images.filter((i) => i.role === 'view' && i.parentId === hero.id && pending.has(i.id)
    && ['pending', 'submitted', 'abandoned'].includes(i.status));
  for (const item of [...coming, ...specs]) {
    if (!places.some((place) => sameView(place, item))) places.push(item);
  }
  capRefs(draft, [hero.id, ...selected], places.length - selected.length);
  return places.length + (hero.role === 'existing' ? 0 : 1);
}

// ── planBatch ───────────────────────────────────────────────────────────────
function wholeCount(v, max, what) {
  if (!Number.isInteger(v) || v < 1 || v > max) throw refuse(400, `${what} must be a whole number from 1 to ${max} (got ${JSON.stringify(v ?? null)})`);
  return v;
}

function boundedText(v, max, what, { required = false } = {}) {
  if (v != null && typeof v !== 'string') throw refuse(400, `${what} must be text`);
  const t = str(v).trim();
  if (required && !t) throw refuse(400, `${what} is empty`);
  if (t.length > max) throw refuse(400, `${what} is ${t.length} characters — the limit is ${max}`);
  return t;
}

function styleOf(draft, { required, what }) {
  const id = draft.brief?.style;
  if (id == null || id === '') {
    if (required) throw refuse(400, `${what} needs an art style`, 'choose a style on the Describe step');
    return null;
  }
  return as400(() => styleById(id));
}

/**
 * The image specs (one per image) for a non-retrieve batch body. Each: {mode, prompt, shape, inputs,
 * role, view, parentId}. Inputs are draft-relative paths — never image data.
 */
function specsFor(draft, body) {
  const brief = draft.brief ?? {};
  switch (body.kind) {
    case 'looks': {
      const count = wholeCount(body.count, LIMITS.looks, 'looks');
      if (!str(brief.description).trim() && !str(brief.look).trim()) throw refuse(400, 'describe the character first', 'looks are drawn from the description alone');
      const style = styleOf(draft, { required: true, what: 'a new look' });
      const prompt = as400(() => heroPrompt({ brief, style }));
      return { parentId: null, specs: Array.from({ length: count }, () => ({ mode: 't2i', prompt, shape: shapeFor('hero'), inputs: [], role: 'look', view: null, parentId: null })) };
    }
    case 'views': {
      const hero = usableImage(draft, body.heroId, 'views');
      const views = body.views;
      if (!Array.isArray(views) || !views.length) throw refuse(400, 'pick at least one view', `one of: ${VIEW_IDS.join(', ')}`);
      const style = styleOf(draft, { required: false });
      const specs = views.map((v, k) => {
        const view = v && typeof v === 'object' ? v.view : undefined;
        if (!VIEW_IDS.includes(view)) throw refuse(400, `view ${k + 1}: unknown view ${JSON.stringify(view ?? null)}`, `one of: ${VIEW_IDS.join(', ')}`);
        const expression = boundedText(v.expression, LIMITS.viewText, `view ${k + 1}: the expression`);
        const text = boundedText(v.text, LIMITS.viewText, `view ${k + 1}: the custom view text`, { required: view === 'custom' });
        // Every view is drawn from the HERO, never from another view: each derived view drifts a little,
        // and chaining them would compound it.
        return {
          mode: 'edit', prompt: as400(() => viewPrompt({ brief, style, view, expression, text })), shape: shapeFor(view),
          inputs: [hero.file], role: 'view', view, parentId: hero.id,
        };
      });
      const newReferences = capViewOrder(draft, hero, specs);
      return { parentId: hero.id, specs, newReferences };
    }
    case 'edit': {
      const parent = usableImage(draft, body.imageId, 'edit');
      const style = styleOf(draft, { required: false });
      if (body.preset != null) {
        if (!EDIT_PRESETS.includes(body.preset)) throw refuse(400, `unknown edit preset ${JSON.stringify(body.preset)}`, `one of: ${EDIT_PRESETS.join(', ')}`);
        // "Make a clean front view" of an upload: a hero candidate, so square and view-less.
        return { parentId: parent.id, instruction: null, specs: [{ mode: 'edit', prompt: as400(() => cleanFrontPrompt({ brief })), shape: 'square', inputs: [parent.file], role: 'edit', view: null, parentId: parent.id }] };
      }
      const instruction = boundedText(body.instruction, LIMITS.instruction, 'the change', { required: true });
      return {
        parentId: parent.id, instruction,
        specs: [{ mode: 'edit', prompt: as400(() => editPrompt({ instruction, brief, style })), shape: shapeOfImage(parent), inputs: [parent.file], role: 'edit', view: parent.view ?? null, parentId: parent.id }],
      };
    }
    case 'more': {
      const parent = usableImage(draft, body.imageId, 'more like this');
      const count = wholeCount(body.count, LIMITS.more, 'variations');
      const style = styleOf(draft, { required: false });
      const prompt = as400(() => variationPrompt({ brief, style }));
      return { parentId: parent.id, specs: Array.from({ length: count }, () => ({ mode: 'edit', prompt, shape: shapeOfImage(parent), inputs: [parent.file], role: 'variation', view: parent.view ?? null, parentId: parent.id })) };
    }
    case 'restyle': {
      const parent = usableImage(draft, body.imageId, 'restyle');
      const style = styleOf(draft, { required: true, what: 'a restyle' });
      return { parentId: parent.id, specs: [{ mode: 'edit', prompt: as400(() => restylePrompt({ brief, style })), shape: shapeOfImage(parent), inputs: [parent.file], role: 'edit', view: parent.view ?? null, parentId: parent.id }] };
    }
    default:
      throw refuse(400, `unknown batch kind ${JSON.stringify(body.kind ?? null)}`, `one of: ${BATCH_KINDS.join(', ')}`);
  }
}

// A local view upload needs the same identity, prompt and capacity checks without a provider.
export { specsFor as imageSpecsFor };

/** JSON with every object's keys in one order, so two equal plans always hash alike. */
export function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
}

/** The paid work recorded in draft.json, including every item and its exact arguments.
 * The writer adds its pid later. Neither that nor the creation time affects the order. */
export function requestSha256({ pid, createdAt, ...order }) {
  return crypto.createHash('sha256').update(canonicalJson(order)).digest('hex');
}

function newBatch(draft, { id, kind, model, provider, imageIds, parentId = null, instruction = null, estUsd, now }) {
  return {
    id, kind, jobId: `cast:${draft.id}/${id}`, queueId: null, pid: null, state: 'queued',
    model, provider, imageIds, parentId, instruction, estUsd, billedUsd: null, error: null,
    createdAt: now, startedAt: null, endedAt: null,
  };
}

/** "Check again": GETs only, for accepted jobs whose result was never fetched. Buys nothing. */
function planRetrieve(draft, body, { caps, batchId, seq, now }) {
  const images = draft.images ?? [];
  const busy = new Set((draft.batches ?? []).filter((b) => b.kind === 'retrieve' && ACTIVE_STATES.has(b.state)).flatMap((b) => b.imageIds ?? []));
  const retrievable = (x) => x.status === 'abandoned' && !!x.provenance?.requestId;
  const asked = body.imageIds ?? (body.imageId != null ? [body.imageId] : null);

  let picks;
  if (asked != null) {
    if (!Array.isArray(asked) || !asked.length) throw refuse(400, 'imageIds must be a non-empty list');
    picks = [...new Set(asked)].map((id) => {
      if (typeof id !== 'string' || !IMAGE_ID_RE.test(id)) throw refuse(400, `not an image id (${JSON.stringify(id)})`);
      const img = images.find((x) => x.id === id);
      if (!img) throw refuse(400, `there is no image ${id} in this draft`);
      // An ambiguous submit has no request id: nobody knows which job to ask about, so a "check"
      // could only be a resubmit — which is exactly what is never done.
      if (!retrievable(img)) throw refuse(400, `nothing to check for ${id} — no request id to ask the provider about`, img.status === 'done' ? `${id} is already done` : 'only an accepted image whose result was never fetched can be checked');
      if (busy.has(id)) throw refuse(409, `${id} is already being checked`);
      return img;
    });
  } else {
    picks = images.filter((x) => retrievable(x) && !busy.has(x.id));
    if (!picks.length) throw refuse(400, 'nothing to check — no request id', 'only an accepted image whose result was never fetched can be checked');
  }
  // One provider per batch: the request names one provider, and its GETs go to that provider.
  const provider = picks[0].provenance?.provider ?? caps?.provider ?? null;
  if (asked != null && picks.some((x) => (x.provenance?.provider ?? provider) !== provider)) throw refuse(400, 'check images from one provider at a time');
  // A bare check takes the first image's provider; the others are NAMED (`skipped`), never dropped
  // in silence — they are accepted jobs too, checked by naming them.
  const skipped = picks.filter((x) => (x.provenance?.provider ?? provider) !== provider).map((x) => x.id);
  picks = picks.filter((x) => (x.provenance?.provider ?? provider) === provider);
  const model = picks[0].provenance?.model ?? draft.model;
  let family = caps?.id === model ? caps.family : null;
  if (!family) {
    try { family = imageCapsFor(model, { custom: draft.custom ?? undefined }).family; } catch { family = null; }
  }

  const items = picks.map((x) => ({
    imageId: x.id, mode: 'retrieve',
    requestId: x.provenance.requestId, statusUrl: x.provenance.statusUrl ?? null, responseUrl: x.provenance.responseUrl ?? null,
    target: x.provenance.target ?? null, model: x.provenance.model ?? model, provider: x.provenance.provider ?? provider,
    estUsd: 0, role: x.role, view: x.view ?? null, parentId: x.parentId ?? null,
  }));
  const request = { v: 1, draftId: draft.id, batchId, kind: 'retrieve', model, provider, family, items, estUsd: 0, createdAt: now };
  const batch = newBatch(draft, { id: batchId, kind: 'retrieve', model, provider, imageIds: picks.map((x) => x.id), estUsd: 0, now });
  return {
    request,
    draftPatch: { seq, batches: [...(draft.batches ?? []), batch], images: [...images] },
    estUsd: 0,
    ...(skipped.length ? { skipped } : {}),
  };
}

/**
 * Turn a batch body into the immutable work order and the draft patch that records it.
 * PURE: no I/O and no mutation. The caller writes the request (writeRequest) and the patched draft.
 * @param {object} draft
 * @param {{kind:string, count?, heroId?, views?, imageId?, imageIds?, instruction?, preset?}} body
 * @param {{caps?:object, prices?:object, now?:string, occupied?:Set<string>}} [opts]  caps = imageCapsFor(draft.model, {custom: draft.custom})
 * @returns {{request:object, draftPatch:{seq, batches, images}, estUsd:number|null, unknownPrice?:true, skipped?:string[]}}
 *   skipped (a bare retrieve): accepted images left out because they are on another provider
 */
export function planBatch(draft, body, { caps, prices, now, occupied } = {}) {
  assertDraft(draft);
  const kind = body?.kind;
  if (!BATCH_KINDS.includes(kind)) throw refuse(400, `unknown batch kind ${JSON.stringify(kind ?? null)}`, `one of: ${BATCH_KINDS.join(', ')}`);
  // A retrieve recovers images that were already paid for, so it is the one thing a saved or
  // discarded draft still takes; nothing at all runs while a commit is copying files.
  if (kind === 'retrieve' ? draft.status === 'committing' : draft.status !== 'open') {
    throw refuse(409, `this draft is ${draft.status} — it takes no new work`, draft.status === 'committed' ? 'start a new draft from the character page' : undefined);
  }
  const active = (draft.batches ?? []).filter((b) => ACTIVE_STATES.has(b.state)).length;
  if (active >= MAX_PENDING_BATCHES) throw refuse(409, `${active} batches are already queued or running for this draft`, 'wait for one to finish, or cancel it');

  const at = nowIso(now);
  const seq = { image: 0, batch: 0, profile: 0, ...draft.seq };
  if (seq.batch + 1 > 999) throw refuse(409, 'this draft has run out of batch ids', 'start a new draft');
  const batchId = `b${pad3(seq.batch + 1)}`;
  const nextSeq = { ...seq, batch: seq.batch + 1 };

  if (kind === 'retrieve') return planRetrieve(draft, body, { caps, batchId, seq: nextSeq, now: at });

  const c = caps ?? as400(() => imageCapsFor(draft.model, { custom: draft.custom ?? undefined }));
  // The request must execute (and be priced as) the model the draft shows, never another one.
  if (c.id !== draft.model) throw refuse(500, `caps are for ${c.id}, but the draft uses ${draft.model}`);

  const { specs, parentId = null, instruction = null } = specsFor(draft, body);
  const images = draft.images ?? [];
  if (images.length + specs.length > MAX_DRAFT_IMAGES) {
    throw refuse(409, `a draft holds at most ${MAX_DRAFT_IMAGES} images — this one has ${images.length}, and the batch adds ${specs.length}`, 'save the character, or start a new draft');
  }
  const taken = new Set(occupied);
  for (const image of images) taken.add(image.id);
  let number = seq.image;
  const nextId = () => {
    while (number < 999) {
      const id = 'i' + pad3(++number);
      if (!taken.has(id)) return id;
    }
    throw refuse(409, 'this draft has run out of image ids', 'start a new draft');
  };

  const est = estimateImageItems(prices, c.id, specs);
  const items = specs.map((s, k) => {
    const target = as400(() => targetFor(c, s.mode), s.mode === 'edit' ? 'views, edits and restyles need an edit endpoint' : undefined);
    // No imageUrls and no seed: the request file holds no image data, and image-gen adds the
    // references (uploaded from `inputs`) when it runs the item.
    const args = as400(() => buildImageArgs(c, { mode: s.mode, prompt: s.prompt, shape: s.shape }));
    // A path is not the identity of a paid input. Freeze the approved bytes with
    // the order. Old drafts may predate digests and retain their v1 wire shape.
    const inputSha256 = s.inputs.map((file) => images.find((img) => img.id === s.parentId && img.file === file)?.provenance?.sha256 ?? null);
    return {
      imageId: nextId(), mode: s.mode, target, args, inputs: [...s.inputs], inputArg: INPUT_ARG,
      ...(inputSha256.some(Boolean) && { inputSha256 }),
      shape: s.shape, estUsd: est.perImage[k], role: s.role, view: s.view, parentId: s.parentId,
    };
  });

  const request = {
    v: 1, draftId: draft.id, batchId, kind, model: c.id, provider: c.provider, family: c.family,
    items, estUsd: est.totalUsd, createdAt: at,
  };
  const batch = newBatch(draft, { id: batchId, kind, model: c.id, provider: c.provider, imageIds: items.map((i) => i.imageId), parentId, instruction, estUsd: est.totalUsd, now: at });
  batch.requestSha256 = requestSha256(request);
  const newImages = items.map((item, k) => ({
    id: item.imageId, batchId, role: item.role, view: item.view, parentId: item.parentId, file: null, prompt: specs[k].prompt,
    status: 'pending',
    provenance: {
      source: 'generated', origin: null, model: c.id, provider: c.provider, target: item.target,
      style: kind === 'edit' && body.preset === 'clean-front' ? null : draft.brief?.style || null,
      requestId: null, statusUrl: null, responseUrl: null, seed: null, width: null, height: null, sha256: null,
      submits: 0, submittedAt: null, completedAt: null, estUsd: item.estUsd, billedUsd: null,
    },
    error: null,
  }));

  return {
    request,
    draftPatch: { seq: { ...nextSeq, image: number }, batches: [...(draft.batches ?? []), batch], images: [...images, ...newImages] },
    estUsd: est.totalUsd,
    ...(est.unknownPrice ? { unknownPrice: true } : {}),
  };
}

// ── the request file and the journals ───────────────────────────────────────
function batchFile(draftDir, bid, suffix) {
  if (typeof bid !== 'string' || !BATCH_ID_RE.test(bid)) throw refuse(400, `not a batch id: ${JSON.stringify(bid)}`, 'batch ids look like b001');
  return path.join(draftDir, 'batches', `${bid}.${suffix}.json`);
}

/**
 * Write batches/<bid>.request.json with EXCLUSIVE create. The request is the quote the user clicked
 * on; a second write of the same batch id (a double click, a retried route) must fail, not reprice.
 * It lands whole (writeExclusive), so a crash mid-write never leaves a half request that no reader
 * can parse and no planner can get past. An existing file throws with code EEXIST.
 */
export async function writeRequest(draftDir, request) {
  const file = batchFile(draftDir, request?.batchId, 'request');
  const text = `${JSON.stringify(request, null, 2)}\n`;
  const dir = path.dirname(file);
  await fs.promises.mkdir(dir, { recursive: true });
  // The draft's OWN batches folder, not a link out of it (a copied or shared draft): the request —
  // its prompt included — would be written somewhere else, and into another draft it would take
  // that draft's next batch id. Checked before anything is written.
  if (!(await fs.promises.lstat(dir)).isDirectory()) {
    throw refuse(409, 'the draft\'s batches folder links elsewhere — nothing was written', 'replace batches/ with a real folder inside the draft');
  }
  if (!(await writeExclusive(file, text))) {
    throw Object.assign(new Error(`EEXIST: ${path.basename(file)} already exists`), { code: 'EEXIST' });
  }
  return file;
}

export async function readRequest(draftDir, bid) {
  return readJson(batchFile(draftDir, bid, 'request'));
}

/** The child's journal for a batch, or null when it has not written one yet. */
export async function readJournal(draftDir, bid) {
  try {
    return await readJson(batchFile(draftDir, bid, 'journal'));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

/** Atomically replace a batch journal (the child calls this once per state change). */
export async function writeJournal(draftDir, bid, journal) {
  const file = batchFile(draftDir, bid, 'journal');
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  await writeJsonAtomic(file, journal);
  return file;
}

// ── a web profile job's journal ─────────────────────────────────────────────
// The web app drafts a profile with `cast-profile --server --job p<N>`, which holds no lock and never
// writes draft.json. Its own record of the job is profile/p<N>.journal.json, written by that child
// alone: claimed (exclusive create, with the WORKER's pid) after its pre-LLM checks and before the LLM
// is called, then ended once with the file it wrote or the error it stopped on. It is what says the
// job is still running (its pid, not the pid of the server that queued it — a child can outlive its
// server) and which profile/draft-N.md is ITS answer (never "the newest file in the folder", which a
// terminal's own run may have written).

/** The job part of a web profile job id (`cast:<draftId>/p<N>`). */
export const PROFILE_JOB_RE = /^p\d{1,6}$/;
/** A journal is a few hundred bytes; anything past this is not one (and is never read whole). */
const PROFILE_JOURNAL_MAX = 64 * 1024;

function profileJournalFile(draftDir, job) {
  if (typeof job !== 'string' || !PROFILE_JOB_RE.test(job)) throw refuse(400, `not a profile job: ${JSON.stringify(job)}`, 'profile jobs look like p1');
  return path.join(draftDir, 'profile', `${job}.journal.json`);
}

/**
 * Claim a profile job: create its journal only if none exists (placeExclusive). False when one does —
 * the job already ran, or another worker holds it.
 */
export async function claimProfileJournal(draftDir, job, entry) {
  return writeExclusive(profileJournalFile(draftDir, job), `${JSON.stringify(entry, null, 2)}\n`);
}

/** Replace a claimed profile job's journal atomically (its end). */
export async function writeProfileJournal(draftDir, job, entry) {
  const file = profileJournalFile(draftDir, job);
  await writeJsonAtomic(file, entry);
  return file;
}

/**
 * A profile job's journal, or null when the job never claimed one. Only the draft's own regular file
 * (draftOwnFile — a link out of the draft is no record of this job) of a journal's size; anything
 * else throws, and callers treat it as a record that cannot be read.
 */
export async function readProfileJournal(draftDir, job) {
  const file = profileJournalFile(draftDir, job);
  let real;
  try {
    real = await draftOwnFile(draftDir, path.relative(draftDir, file).split(path.sep).join('/'), 'profile');
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
    throw e;
  }
  const h = await fs.promises.open(real, 'r');
  try {
    const { size } = await h.stat();
    if (size > PROFILE_JOURNAL_MAX) throw new Error(`${path.basename(file)} is ${size} bytes — not a profile job's journal`);
    const j = JSON.parse(await h.readFile('utf8'));
    if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error(`${path.basename(file)} is not a journal`);
    return j;
  } finally {
    await h.close();
  }
}

/** A profile journal's ending states: the child wrote its answer, or stopped after claiming. */
export const PROFILE_JOURNAL_ENDS = Object.freeze(['done', 'failed']);

/**
 * Where a PENDING web profile job stands, judged by its worker. `journal` is readProfileJournal's
 * answer (undefined/null: none):
 *   'ended'         the journal says done or failed — its answer (or its error) is on disk
 *   'running'       its worker is alive: the journal's own pid once claimed, else the pid the server
 *                   recorded when the child started (it may be in its pre-LLM checks) — it may still
 *                   write its answer, so nobody else may settle it
 *   'lost'          claimed, and its worker is gone: the LLM may have been called, nobody will record it
 *   'queued'        never started, and the server that queued it is alive: still in that server's queue
 *   'never-started' never claimed, no worker, no live queue: the LLM was not called (the claim comes first)
 *   'unknown'       the journal exists but cannot be read ({unreadable:true}) and no worker pid says the
 *                   job is alive: whether it is still drafting is unknown — treat it as pending
 * @param {object} profile  draft.profile ({pid?, serverPid?})
 * @param {object|null|undefined} journal
 * @param {{workerAlive?:(pid:number)=>boolean, serverAlive?:(pid:number)=>boolean}} [o]
 */
export function profileJobStatus(profile, journal, { workerAlive = isPidAlive, serverAlive = isPidAlive } = {}) {
  const live = (pid, check) => Number.isInteger(pid) && pid > 0 && check(pid);
  if (journal?.unreadable) return live(profile?.pid, workerAlive) ? 'running' : 'unknown';
  if (journal) {
    if (PROFILE_JOURNAL_ENDS.includes(journal.state)) return 'ended';
    return live(journal.pid, workerAlive) ? 'running' : 'lost';
  }
  if (live(profile?.pid, workerAlive)) return 'running';
  return live(profile?.serverPid, serverAlive) ? 'queued' : 'never-started';
}

// ── selection ───────────────────────────────────────────────────────────────
/**
 * Validate the hero + views (+ one-line sidecar descriptions) a commit will save. Pure; returns the
 * next `selection`. The 7-reference cap counts an extended character's existing references (A.4 #10).
 */
export function setSelection(draft, { hero = null, views = [], descriptions } = {}) {
  assertDraft(draft);
  if (!Array.isArray(views)) throw refuse(400, 'views must be a list of image ids');
  if (hero == null && views.length) throw refuse(400, 'choose a look first', 'the hero is sent as the face');
  const ids = hero == null ? [] : [hero, ...views];
  ids.forEach((id, k) => usableImage(draft, id, k === 0 ? 'the hero' : 'a view'));
  if (new Set(ids).size !== ids.length) throw refuse(400, 'an image can be in the set only once');
  capRefs(draft, ids);

  let next = descriptions === undefined ? { ...(draft.selection?.descriptions ?? {}) } : descriptions;
  if (next == null || typeof next !== 'object' || Array.isArray(next)) throw refuse(400, 'descriptions must map image ids to text');
  const out = {};
  for (const [id, text] of Object.entries(next)) {
    if (!IMAGE_ID_RE.test(id) || !(draft.images ?? []).some((x) => x.id === id)) throw refuse(400, `descriptions: there is no image ${id} in this draft`);
    // One line: elements.js reads only line 1 of a reference's .txt into the planner's inventory.
    const line = boundedText(text, LIMITS.sidecar, `the description of ${id}`).replace(/\s*[\r\n]+\s*/g, ' ');
    if (line) out[id] = line;
  }
  next = out;
  return { hero: hero ?? null, views: [...views], descriptions: next };
}

// ── folding journals into the manifest ──────────────────────────────────────
/** True when a process with this pid exists (EPERM: it exists, it just is not ours). */
export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

const PROVENANCE_FIELDS = ['requestId', 'statusUrl', 'responseUrl', 'submits', 'submittedAt', 'completedAt', 'sha256', 'width', 'height', 'seed', 'billedUsd'];
const OUTCOMES = new Set(['done', 'failed', 'refused', 'abandoned']);
// Dollar figures (`money` = image-pricing's isUsd) are summed exactly by image-pricing's sumUsd.

/** Copy one journal entry onto the image (mutates the folded copy only). */
function foldImage(img, je, { retrieve }) {
  const prov = (img.provenance ??= {});
  if (retrieve) {
    // A retrieve is GETs only: it can settle the outcome, but it never adds a submit, and its
    // "still pending" entries must not overwrite the image's `abandoned` (which a later check needs).
    if (!OUTCOMES.has(je.status)) return;
    img.status = je.status;
    if ('error' in je) img.error = je.error ?? null;
  } else {
    if (IMAGE_STATUSES.has(je.status)) img.status = je.status;
    if ('error' in je) img.error = je.error ?? null;
  }
  if ('file' in je && (je.file === null || (typeof je.file === 'string' && IMAGE_FILE_RE.test(je.file)))) img.file = je.file;
  for (const k of PROVENANCE_FIELDS) {
    if (je[k] === undefined) continue;
    if (retrieve && (k === 'submits' || k === 'submittedAt')) continue;
    if (retrieve && je[k] === null && ['requestId', 'statusUrl', 'responseUrl'].includes(k)) continue;
    // A check that learned no new amount keeps the bill already known: erasing it would drop a
    // charge from ledgerTotals.
    if (retrieve && k === 'billedUsd' && !money(je[k])) continue;
    prov[k] = je[k];
  }
}

/**
 * A batch that ENDED has no image left in limbo: never sent → not-sent; accepted by the provider →
 * abandoned (a retrieve can fetch it by its request id). An image journalled as `submitted` with NO
 * request id was mid-POST when its process ended: the provider may have queued it, and there is no
 * id to ask about, so it ends exactly like an ambiguous submit — `failed`, kind `ambiguous`, its one
 * submit counted as possibly billed, never resent.
 */
function settleImage(img, batchState) {
  const how = batchState === 'interrupted' ? 'stopped (its process exited)' : 'ended';
  if (img.status === 'pending') {
    img.status = 'not-sent';
    img.error = null;
  } else if (img.status === 'submitted' && img.provenance?.requestId) {
    img.status = 'abandoned';
    img.error ??= {
      kind: 'ambiguous',
      message: `The batch ${how} after the provider accepted this image — it may still finish and be billed. "Check again" fetches it without a new charge.`,
    };
  } else if (img.status === 'submitted') {
    img.status = 'failed';
    const prov = img.provenance ?? {};
    const who = { fal: 'fal', segmind: 'Segmind' }[prov.provider] ?? 'provider';
    const at = prov.submittedAt ? ` Look in the ${who} dashboard for a request made at ${prov.submittedAt}.` : '';
    img.error ??= {
      kind: 'ambiguous',
      message: `The batch ${how} while this image was being submitted — it MAY have been queued and billed. It is not resent, and with no request id there is nothing to check.${at}`,
    };
    // `submitted` means the POST went out: it is never counted as free.
    if (img.provenance && !(Number(img.provenance.submits) > 0)) img.provenance.submits = 1;
  }
}

/** A journal entry that already says how its image ended (a `not-sent` too: it was never sent). */
const settledEntry = (je) => OUTCOMES.has(je?.status) || je?.status === 'not-sent';
/** Whether a batch's evidence (a tail's outcome, recorded by the server) settles this image: an end
 *  its journal does not have — `not-sent` only for a generation (a check sends nothing anyway). */
const fromEvidence = (e, je, retrieve) => !!e && typeof e === 'object' && !settledEntry(je)
  && (OUTCOMES.has(e.status) || (!retrieve && e.status === 'not-sent'));

const isUnconfirmed = (img) => img.status === 'abandoned' || (img.status === 'failed' && img.error?.kind === 'ambiguous');
/** Every submit that may have created a job: done, refused, ambiguous and abandoned alike. */
const wasSent = (img) => (Number(img.provenance?.submits) || 0) > 0 && img.status !== 'not-sent';

function batchNote(batch, imgs) {
  const count = (pred) => imgs.filter(pred).length;
  const parts = [];
  const done = count((x) => x.status === 'done');
  const refused = count((x) => x.status === 'refused');
  const unconfirmed = count((x) => wasSent(x) && isUnconfirmed(x));
  const failed = count((x) => x.status === 'failed' && !isUnconfirmed(x));
  const notSent = count((x) => x.status === 'not-sent');
  if (done) parts.push(`${done} done`);
  if (refused) parts.push(`${refused} refused (may still be billed)`);
  if (unconfirmed) parts.push(`${unconfirmed} unconfirmed (may have been billed)`);
  if (failed) parts.push(`${failed} failed`);
  if (notSent) parts.push(`${notSent} not sent (no charge)`);
  const lead = batch.state === 'interrupted' ? 'interrupted' : batch.state === 'cancelled' ? 'cancelled' : '';
  return [lead, parts.join(', ')].filter(Boolean).join(': ');
}

/** The ONE ledger row of a batch that ended. Its figures cover every image that was sent. */
function ledgerRow(draft, batch) {
  const imgs = (batch.imageIds ?? []).map((id) => draft.images.find((x) => x.id === id)).filter(Boolean);
  const base = { ts: batch.endedAt, batchId: batch.id, action: batch.kind, provider: batch.provider, model: batch.model };
  if (batch.kind === 'retrieve') {
    // The images were already counted (and priced) by the batch that submitted them.
    const got = imgs.filter((x) => x.status === 'done').length;
    return { ...base, images: 0, submits: 0, estUsd: 0, billedUsd: null, billedSource: 'none', note: `checked ${imgs.length}, fetched ${got} — GETs only, no new charge` };
  }
  const sent = imgs.filter(wasSent);
  const estimates = sent.map((x) => x.provenance?.estUsd).filter(money);
  const bills = sent.map((x) => x.provenance?.billedUsd).filter(money);
  const unpriced = sent.some((x) => !money(x.provenance?.estUsd) && !money(x.provenance?.billedUsd));
  // The estimate of just the images WITHOUT a receipt: a row's bill covers only the images that
  // reported one, so a ledger summed row by row counts this beside it (ledgerTotals).
  const unbilled = sent.filter((x) => !money(x.provenance?.billedUsd)).map((x) => x.provenance?.estUsd).filter(money);
  return {
    ...base,
    images: sent.length,
    submits: sent.reduce((s, x) => s + (Number(x.provenance?.submits) || 0), 0),
    // Unknown is null, never 0: a custom model's row must not read "$0.00".
    estUsd: !sent.length ? 0 : estimates.length ? sumUsd(estimates) : null,
    billedUsd: bills.length ? sumUsd(bills) : null,
    billedSource: bills.length ? 'provider' : 'none',
    ...(bills.length && unbilled.length ? { estUnbilledUsd: sumUsd(unbilled) } : {}),
    ...(unpriced ? { unpriced: true } : {}),
    note: batchNote(batch, imgs),
  };
}

/** A view's place in send order (VIEWS); what shows no known view comes behind them all. */
const sendRank = (img) => (VIEW_IDS.includes(img?.view) ? VIEW_IDS.indexOf(img.view) : VIEW_IDS.length);

/**
 * The views that arrived in this fold — not finished in the draft it was `given`, finished in the folded
 * `draft` (the one changed here) — join the set a save copies: they are paid for, and what is not in the
 * set is not saved, so none of them may wait for a page to be open. A view drawn from the chosen look takes
 * the place of an earlier take of it, or of one drawn from another look. One that a newer take has
 * overtaken stays beside the set, and so does one the 7-reference cap has no room for.
 *
 * It joins ONCE, with no note of it anywhere: the fold is a pure function of draft.json and the journals,
 * so every read shows the same set, and every writer writes the folded draft whole — image and set together,
 * after which that image has arrived already. What the person decides then, a view taken out or an older
 * take put back, is never undone here. Hence `given` against `draft`, and not step by step: within one
 * fold, an image a check fetched goes through its first batch's journal ("abandoned") again.
 */
function joinArrivals(given, draft) {
  const hero = draft.selection?.hero;
  if (draft.status !== 'open' || !hero) return;
  const place = (id) => draft.images.findIndex((x) => x.id === id); // in the order they were asked for
  const imageOf = (id) => draft.images[place(id)];
  for (const [k, img] of draft.images.entries()) { // oldest first, so of two takes the newer has the last word
    if (img.role !== 'view' || img.parentId !== hero || !isFinished(img) || isFinished(given.images?.[k])) continue;
    const views = draft.selection.views ?? [];
    const takes = views.filter((id) => sameView(imageOf(id), img));
    if (takes.some((id) => place(id) >= k && imageOf(id).parentId === hero)) continue;
    const next = takes.length ? views.map((id) => id === takes[0] ? img.id : id) : [...views, img.id];
    next.sort((a, b) => sendRank(imageOf(a)) - sendRank(imageOf(b)));
    if (refCount(draft, [hero, ...next]) <= MAX_REFS) draft.selection = { ...draft.selection, views: next };
  }
}

/**
 * Fold every batch journal into a NEW draft (the input is not mutated). A journal that is not
 * terminal and whose pid is dead makes its batch `interrupted`: done images are kept, accepted ones
 * become `abandoned` (they may bill), ones caught mid-POST an ambiguous `failed` (they may bill too),
 * pending ones `not-sent` (they cannot). A queued batch with NO journal whose recorded owner
 * (`batch.pid`) is dead never started — the journal is claimed before any request — so it is
 * `interrupted` with every image not-sent. A batch that ended gets its one ledger row; folding again
 * never adds a second. Views that arrived join an open draft's set (joinArrivals); nothing else here
 * touches the selection.
 * @param {object} draft
 * @param {string} draftDir
 * @param {{isAlive?:(pid:number)=>boolean, now?:string}} [opts]
 */
export async function foldJournals(draft, draftDir, { isAlive = isPidAlive, now } = {}) {
  assertDraft(draft);
  const next = structuredClone(draft);
  next.batches ??= [];
  next.images ??= [];
  next.ledger ??= [];
  const pidOf = (journal, batch) => (Number.isInteger(journal?.pid) ? journal.pid : Number.isInteger(batch.pid) ? batch.pid : null);
  const stateOf = (journal, batch) => (journal ? (BATCH_STATES.has(journal.state) ? journal.state : 'running') : batch.state);
  for (const batch of next.batches) {
    let journal;
    let ownerDead = false;
    try {
      journal = await readJournal(draftDir, batch.id);
      // The owner may write its last entries between that read and the liveness check. Once it is
      // seen dead its journal is final, so it is read once more before anything is settled from it.
      const owner = pidOf(journal, batch);
      if (!TERMINAL.has(stateOf(journal, batch)) && owner != null && !isAlive(owner)) {
        ownerDead = true;
        journal = await readJournal(draftDir, batch.id);
      }
    } catch (e) {
      next.lastError = `batch ${batch.id}: its journal could not be read — ${e.message}`;
      continue;
    }
    const retrieve = batch.kind === 'retrieve';
    const imgs = (batch.imageIds ?? []).map((id) => next.images.find((x) => x.id === id)).filter(Boolean);

    if (journal && (journal.batchId == null || journal.batchId === batch.id)) {
      const pid = pidOf(journal, batch);
      let state = stateOf(journal, batch);
      // A batch whose last journal write failed reported its outcomes in its stdout tail instead, and
      // the server recorded them on the batch (`evidence`, validated there): its end state stands in
      // for the journal's unfinished one.
      const ev = batch.evidence && typeof batch.evidence === 'object' ? batch.evidence : null;
      if (!TERMINAL.has(state) && ownerDead) state = TERMINAL.has(ev?.state) ? ev.state : 'interrupted';
      // Once recorded as ended, a batch stays ended: its unfinished journal names a pid the OS may
      // since have reused, and must not bring it back to life (commit and discard would wait on it).
      if (!TERMINAL.has(state) && TERMINAL.has(batch.state)) state = batch.state;
      batch.pid = pid;
      batch.state = state;
      if (journal.startedAt) batch.startedAt = journal.startedAt;
      // Once ended, the end time is fixed: a re-fold of an interrupted batch keeps the first one.
      batch.endedAt = journal.endedAt ?? batch.endedAt ?? (TERMINAL.has(state) ? nowIso(now) : null);
      if (journal.error !== undefined) batch.error = journal.error ?? null;
      if (state === 'interrupted' && !batch.error) batch.error = 'The batch stopped before it finished (its process exited). Finished images are kept; images that were with the provider may still be billed.';
      for (const img of imgs) {
        const je = journal.images?.[img.id];
        if (je && typeof je === 'object') foldImage(img, je, { retrieve });
        // …and an image its journal left without an outcome takes the evidence's: a paid, downloaded
        // image is never shown abandoned because one write failed, nor one provably never sent (a
        // cancel between the pre-POST write and the POST: `not-sent`, 0 submits) as possibly billed.
        // An outcome the journal holds wins.
        const e = ev?.images?.[img.id];
        if (fromEvidence(e, je, retrieve)) foldImage(img, e, { retrieve });
      }
      const outcomeOf = (id) => {
        const je = journal.images?.[id];
        const e = ev?.images?.[id];
        return fromEvidence(e, je, retrieve) ? e : je;
      };
      const bills = (batch.imageIds ?? []).map((id) => outcomeOf(id)?.billedUsd).filter(money);
      batch.billedUsd = bills.length ? sumUsd(bills) : money(journal.billedUsd) ? journal.billedUsd : null;
    } else if (!journal && ownerDead && ACTIVE_STATES.has(batch.state)) {
      batch.state = 'interrupted';
      batch.endedAt ??= nowIso(now);
      batch.error ??= 'The batch\'s process exited before it sent anything — nothing was sent (no charge).';
    }

    // Queued with no journal and no (dead) owner on record, or still running: left alone.
    if (!TERMINAL.has(batch.state)) continue;
    if (!retrieve) for (const img of imgs) settleImage(img, batch.state);
    batch.endedAt ??= nowIso(now);
    if (!next.ledger.some((r) => r.batchId === batch.id && !r.llm)) next.ledger.push(ledgerRow(next, batch));
  }
  // What has arrived stays: an image's end is written once. One that a check fetched would otherwise be
  // "abandoned" again, as its first batch's journal has it, whenever the check's own journal cannot be read
  // — and arrive a second time once it can.
  for (const [k, had] of (draft.images ?? []).entries()) if (isFinished(had) && !isFinished(next.images[k])) next.images[k] = structuredClone(had);
  // A paid batch's row is derived from its images, and a later retrieve changes them (an image
  // fetched, a bill learned) while its own row records no charge. Each paid row is therefore
  // refreshed from the images as they now stand, so a ledger summed row by row says what the images
  // say. Never a new row and never a second submit: the row is the same batch, re-read.
  for (const [k, row] of next.ledger.entries()) {
    if (!row || row.llm) continue;
    const batch = next.batches.find((b) => b.id === row.batchId);
    if (!batch || batch.kind === 'retrieve' || !TERMINAL.has(batch.state)) continue;
    const { estUnbilledUsd: _e, unpriced: _u, ...kept } = row; // optional keys ledgerRow may no longer set
    next.ledger[k] = { ...kept, ...ledgerRow(next, batch) };
  }
  joinArrivals(draft, next);
  return next;
}

// ── totals and the client view ──────────────────────────────────────────────
/**
 * What a draft has cost, split honestly: what providers BILLED, what we ESTIMATE for submits with no
 * billed figure, and how much of that estimate sits on refused or unconfirmed images (it may or may
 * not have been charged). Not-sent images cost 0; an unknown price sets `unpriced` and adds no number.
 * The LLM profile draft is never part of these image totals.
 *
 * Derived from the images when the draft has them (one figure per image, so a retrieve can never
 * double count); a bare `{ledger}` is summed row by row (a row with a billed figure counts it, plus the
 * estimate of its images that reported none; the rest count their estimate).
 */
export function ledgerTotals(draft) {
  const counts = { refused: 0, unconfirmed: 0 };
  const billed = [];
  const estimated = [];
  const atRisk = [];
  let unpriced = false;
  let submits = 0;

  if (Array.isArray(draft?.images)) {
    for (const img of draft.images) {
      if (!wasSent(img)) continue;
      submits += Number(img.provenance.submits) || 0;
      const risky = img.status === 'refused' || isUnconfirmed(img);
      if (img.status === 'refused') counts.refused += 1;
      else if (isUnconfirmed(img)) counts.unconfirmed += 1;
      if (money(img.provenance.billedUsd)) billed.push(img.provenance.billedUsd);
      else if (money(img.provenance.estUsd)) {
        estimated.push(img.provenance.estUsd);
        if (risky) atRisk.push(img.provenance.estUsd);
      } else unpriced = true;
    }
  } else {
    for (const row of draft?.ledger ?? []) {
      if (!row || row.llm) continue;
      submits += Number(row.submits) || 0;
      if (money(row.billedUsd)) {
        billed.push(row.billedUsd);
        if (money(row.estUnbilledUsd)) estimated.push(row.estUnbilledUsd); // the images with no receipt
      } else if (money(row.estUsd)) estimated.push(row.estUsd);
      else if ((Number(row.submits) || 0) > 0) unpriced = true;
      if (row.unpriced) unpriced = true;
    }
  }
  return {
    billedUsd: sumUsd(billed),
    estUsd: sumUsd(estimated),
    mayHaveBilledUsd: sumUsd(atRisk),
    unpriced,
    submits,
    counts,
  };
}

/** A path for the client: draft-relative stays as it is; anything absolute becomes its file name. */
const clientPath = (p) => (typeof p === 'string' && path.isAbsolute(p) ? path.basename(p) : p);

/**
 * The client-safe view of a draft: every image gets `url` (urlFor receives the image's absolute path
 * and decides how it is served) or null when it has no bytes; `totals` is ledgerTotals. No absolute
 * path leaves the server. The draft is not mutated.
 * @param {object} draft
 * @param {string} draftDir
 * @param {(absPath:string) => string|null} urlFor
 */
export function draftView(draft, draftDir, urlFor) {
  assertDraft(draft);
  const view = structuredClone(draft);
  view.images = (view.images ?? []).map((img) => ({
    ...img,
    url: isUsable(img) && typeof urlFor === 'function' ? urlFor(path.join(draftDir, ...img.file.split('/'))) ?? null : null,
  }));
  if (view.commit) {
    view.commit.files = (view.commit.files ?? []).map((f) => ({ ...f, from: clientPath(f.from), to: clientPath(f.to) }));
    if ('profileFile' in view.commit) view.commit.profileFile = clientPath(view.commit.profileFile);
  }
  if (view.profile) {
    view.profile.file = clientPath(view.profile.file);
    view.profile.drafts = (view.profile.drafts ?? []).map((p) => ({ ...p, file: clientPath(p.file) }));
  }
  view.totals = ledgerTotals(draft);
  return view;
}

export default {
  DRAFT_ID_RE, BATCH_ID_RE, IMAGE_ID_RE, MAX_REFS, MAX_DRAFT_IMAGES, MAX_PENDING_BATCHES, LIMITS,
  DRAFT_KINDS, BATCH_KINDS, ACTIVE_BATCH_STATES, TERMINAL_BATCH_STATES, SAFE_NAME,
  draftDirFor, createDraft, readDraft, writeDraft, listDrafts, planBatch, writeRequest, readRequest, withLock, withDraftLock, draftImagePath, draftOwnFile,
  readJournal, writeJournal, setSelection, isPidAlive, foldJournals, ledgerTotals, draftView,
  PROFILE_JOB_RE, PROFILE_JOURNAL_ENDS, claimProfileJournal, writeProfileJournal, readProfileJournal, profileJobStatus,
};
