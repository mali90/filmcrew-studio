// Saving a cast-creation draft as a character (tech-design A.3 "Commit rules"): the chosen images are
// copied into the references folder as <slug>-NN, each with a one-line `.txt` sidecar, beside the
// profile and the character's studio file. File-only and free: nothing here talks to a provider.
//
// CONFIG-FREE: node builtins plus text.js, cast-refs.js, cast-prompts.js and cast-draft.js, which
// are config-free themselves. The web server imports this lazily and runs it in-process, and
// `cast-draft commit` calls the same two functions. A static path from here to config.js would
// snapshot env before the demo server points the transports at its mocks.
//
// What this file guards (A.4):
//   * #10: at most 7 references per character, counting the ones it already owns on disk.
//   * #11 PREFIX TAKEOVER. A reference belongs to a character by FILE NAME and the longest slug
//     wins (refOwner). Saving "Ann Marie" while Ann owns ann-marie-01.png would quietly hand that
//     image to the new character, and every render of either one would be conditioned on the wrong
//     face. So a new slug that claims a file another character owns today is refused (409) before
//     anything is written. That includes "Ann" beside Ann Marie's files, even though longest-match
//     keeps them hers: any roster that ever misses the longer slug (a deleted profile, a partial
//     list) would hand them to Ann. The same holds for the files about to be created: beside a
//     profile ann-01.md, a new "Ann"'s hero ann-01.png would be ann-01's, so that is refused too.
//   * #12: idempotent and crash-safe. The plan is recorded in draft.json (`committing`) before the
//     first copy, and from then on the RECORDED plan is authoritative, so a re-run after a crash
//     finishes the same commit. A target holding the same bytes is done; different bytes are a 409
//     and are never overwritten — sidecars included: the same line is done, another line is a 409.
//     Files land through a temp file and an exclusive link, so a crash never leaves half an image
//     (or half a profile) under its real name.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { slug as slugify } from './text.js';
import { refBelongsTo, refOwner } from './cast-refs.js';
import { chosenStyle, profileTemplate, sidecarLine } from './cast-prompts.js';
import { IMAGE_ID_RE, MAX_REFS, SAFE_NAME, draftImagePath, draftOwnFile, placeExclusive, readDraft, withLock, writeDraft } from './cast-draft.js';

// The name rule lives in cast-draft.js (a draft checks it as soon as a name is given); re-exported
// here because the commit is where it is final.
export { SAFE_NAME };
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
// `/cast/new` is the creator's route, so a character called "new" could never be opened.
const RESERVED_SLUGS = new Set(['new']);
/** Profiles are concatenated into every planner prompt (src/lib/engine.js), so they stay short. */
export const MAX_PROFILE_CHARS = 4000;
/** Upper bound on reads for Studio and the standalone redraft check. */
export const PROFILE_READ_MAX = 256 * 1024;

const IMAGE_EXT = /\.(png|jpe?g|webp)$/i;
/** A draft image, relative to the draft folder: the only source a commit copies from. */
const DRAFT_IMAGE_RE = /^images\/i\d{3}\.(png|jpe?g|webp)$/;
const SHA_RE = /^[0-9a-f]{64}$/;

/** An HTTP-shaped refusal: routes send {error: message, hint}; CLIs print the message and exit 1. */
function refuse(code, message, hint, extra) {
  return Object.assign(new Error(message), { status: code, statusCode: code, ...(hint ? { hint } : {}), ...extra });
}

function conflictError(conflicts) {
  return refuse(409, `cannot save: ${conflicts.map((c) => c.reason).join('; ')}`,
    conflicts.find((c) => c.hint)?.hint ?? 'existing files are never overwritten — rename the character, or move the files named here out of the way',
    { conflicts });
}

const str = (v) => (v == null ? '' : String(v));
const nowIso = (now) => (typeof now === 'string' && now ? now : new Date().toISOString());
const pad2 = (n) => String(n).padStart(2, '0');
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const refId = (file) => slugify(path.basename(file, path.extname(file)));
const oneLine = (v) => str(v).trim().replace(/\s*[\r\n]+\s*/g, ' ');

async function readIfExists(file, encoding) {
  try {
    return await fs.promises.readFile(file, encoding);
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

async function listDir(dir) {
  try {
    return await fs.promises.readdir(dir);
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return [];
    throw e;
  }
}

async function shaIfExists(file) {
  const buf = await readIfExists(file);
  return buf == null ? null : sha256(buf);
}

// ── writing without ever overwriting ────────────────────────────────────────
let tmpSeq = 0;
/** A sibling temp name that no scanner reads as an image or a profile (it ends in .tmp). */
const tmpBeside = (file) => path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${++tmpSeq}.tmp`);

/** Throws placeExclusive's ENOLINKS refusal when `dir` cannot hard-link; leaves nothing behind. */
async function assertLinkable(dir) {
  await fs.promises.mkdir(dir, { recursive: true });
  const probe = tmpBeside(path.join(dir, 'link-probe'));
  await fs.promises.writeFile(probe, '', { flag: 'wx' });
  try {
    await placeExclusive(probe, `${probe}.linked`);
  } finally {
    await fs.promises.rm(probe, { force: true }).catch(() => {});
    await fs.promises.rm(`${probe}.linked`, { force: true }).catch(() => {});
  }
}

/** Replace a small file atomically (the character file): readers see old or new, never half. */
async function writeAtomic(file, text) {
  const tmp = tmpBeside(file);
  try {
    await fs.promises.writeFile(tmp, text, { flag: 'wx' });
    await fs.promises.rename(tmp, file);
  } catch (e) {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

const differentContent = (base) => ({ file: base, status: 409, reason: `${base} already exists with different content` });

/** Copy one draft image to its reference name. Same bytes already there = done; different = 409. */
async function placeImage(draftDir, f) {
  const base = path.basename(f.to);
  const have = await shaIfExists(f.to);
  if (have === f.sha256) return 'done';
  if (have != null) throw conflictError([differentContent(base)]);
  const tmp = tmpBeside(f.to);
  try {
    try {
      // Only this draft's own file, never what a link in it points at (draftImagePath).
      await fs.promises.copyFile(await draftImagePath(draftDir, f.from), tmp, fs.constants.COPYFILE_EXCL);
    } catch (e) {
      if (e.code === 'ENOENT') throw refuse(409, `${f.from} is missing from the draft, so ${base} cannot be saved`);
      if (e.notInDraft) throw refuse(409, `${e.message}, so ${base} cannot be saved`);
      throw e;
    }
    // The recorded sha256 is what the character file promises; a draft image is never rewritten,
    // so a mismatch means something outside this feature touched it.
    if (sha256(await fs.promises.readFile(tmp)) !== f.sha256) {
      throw refuse(409, `${f.from} changed after the save was planned`, 'plan the save again');
    }
    if (await placeExclusive(tmp, f.to)) return 'copied';
    if ((await shaIfExists(f.to)) === f.sha256) return 'done';
    throw conflictError([differentContent(base)]);
  } finally {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
  }
}

/** The `.txt` beside a reference, and the one line it should hold (null: no sidecar planned). */
const sidecarPath = (f) => f.to.replace(/\.[^.]+$/, '.txt');
const sidecarText = (f) => {
  const line = oneLine(f.sidecar);
  return line ? `${line}\n` : null;
};
const differentSidecar = (base) => ({ file: base, status: 409, reason: `${base} already exists with a different description` });

/** A sidecar on disk that says something else than the plan: a description someone wrote, never replaced. */
async function sidecarConflict(f) {
  const text = sidecarText(f);
  if (text == null) return null;
  const have = await readIfExists(sidecarPath(f), 'utf8');
  return have == null || have === text ? null : differentSidecar(path.basename(sidecarPath(f)));
}

/** Place the one-line sidecar exclusively, like an image: the same text already there is done,
 *  different text is a 409. */
async function writeSidecar(f) {
  const text = sidecarText(f);
  if (text == null) return 'skipped';
  const file = sidecarPath(f);
  const clash = () => conflictError([differentSidecar(path.basename(file))]);
  const have = await readIfExists(file, 'utf8');
  if (have != null) {
    if (have === text) return 'done';
    throw clash();
  }
  const tmp = tmpBeside(file);
  try {
    await fs.promises.writeFile(tmp, text, { flag: 'wx' });
    if (await placeExclusive(tmp, file)) return 'written';
    if ((await readIfExists(file, 'utf8')) === text) return 'done';
    throw clash();
  } finally {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
  }
}

/**
 * Exclusive create of the profile (the A.3 `wx` rule), through a temp file so a crash cannot leave a
 * truncated profile that a re-run would then refuse as "different content". An existing profile
 * with the planned text, or with the bytes this commit recorded, is this commit's own earlier write.
 */
async function placeProfile(profile, recordedSha) {
  const base = path.basename(profile.to);
  const ours = (text) => text === profile.text || (!!recordedSha && sha256(text) === recordedSha);
  const clash = { file: base, status: 409, reason: `the profile ${base} already exists` };
  const have = await readIfExists(profile.to, 'utf8');
  if (have != null) {
    if (ours(have)) return 'done';
    throw conflictError([clash]);
  }
  await fs.promises.mkdir(path.dirname(profile.to), { recursive: true });
  const tmp = tmpBeside(profile.to);
  try {
    await fs.promises.writeFile(tmp, profile.text, { flag: 'wx' });
    if (await placeExclusive(tmp, profile.to)) return 'written';
    const now = await readIfExists(profile.to, 'utf8');
    if (now != null && ours(now)) return 'done';
    throw conflictError([clash]);
  } finally {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
  }
}

// ── reading the world ───────────────────────────────────────────────────────
/**
 * The reference images as [{file, id}]. The caller's list (the server's own scan) is merged with a
 * fresh scan of the folder, so a stale list can only make the checks stricter, never looser.
 * Entries may be file names or {file}/{abs}/{id} objects.
 */
async function scanRefs(refsDir, given) {
  const files = new Set();
  const ids = new Set();
  for (const entry of [...(Array.isArray(given) ? given : []), ...(await listDir(refsDir))]) {
    const name = typeof entry === 'string' ? entry : entry?.file ?? entry?.abs ?? entry?.id;
    if (typeof name !== 'string' || !name) continue;
    const base = path.basename(name);
    if (IMAGE_EXT.test(base)) files.add(base);
    else if (!path.extname(base)) ids.add(slugify(base));
  }
  const out = [...files].sort().map((file) => ({ file, id: refId(file) }));
  for (const id of ids) if (id && !out.some((r) => r.id === id)) out.push({ file: id, id });
  return out;
}

/** Every character slug in play: the caller's roster plus the profiles on disk (routes/cast.js reads it the same way). */
async function rosterOf(profilesDir, given) {
  const out = new Set();
  for (const s of Array.isArray(given) ? given : []) {
    const v = slugify(str(s));
    if (v) out.add(v);
  }
  for (const f of await listDir(profilesDir)) {
    if (!f.endsWith('.md')) continue;
    const v = slugify(f.slice(0, -3));
    if (v) out.add(v);
  }
  return [...out];
}

function firstAppendNumber(slug, existing, roster) {
  let first = 1;
  const numbered = new RegExp(`^${slug}-(\\d+)$`);
  for (const r of existing) {
    const m = numbered.exec(r.id);
    if (m && refBelongsTo(r.id, slug, roster)) first = Math.max(first, Number(m[1]) + 1);
  }
  if (!Number.isSafeInteger(first + MAX_REFS)) throw refuse(409, 'A reference number is too large to continue the sequence safely.');
  return first;
}

// elements.js sorts the raw filenames before choosing the face and subsequent
// views. All existing images must precede the new ones in selection order.
// A resumed save may already have placed some of its own files.
function appendOrderConflicts(files, slug, existing, roster, recorded = false) {
  const names = files.map((f) => path.basename(f.to));
  const last = existing.findLast((r) => IMAGE_EXT.test(r.file) && !names.includes(r.file) && refBelongsTo(r.id, slug, roster));
  let previous = last?.file;
  for (const file of names) {
    if (previous && file <= previous) {
      // A saved plan is immutable. A partial copy can already occupy -01, and
      // renaming its original source would also invalidate the draft binding.
      if (recorded) return [{
        file, status: 409,
        reason: `The interrupted save puts ${file} before ${previous} in render order. Stop all writers and archive the studio, profiles and references, including captions. Keep the original filenames and recorded plan intact.`,
        hint: 'Only set aside a verified later addition before retrying. For an original conflict, inspect a complete pre-save backup separately.',
      }];
      return [{
        file, status: 409,
        reason: `Adding ${file} before ${previous} would change the render order. Number the existing references and matching .txt files in their current order from ${slug}-01, then reopen the character.`,
        hint: 'The first reference supplies the face for renders.',
      }];
    }
    previous = file;
  }
  return [];
}

// An order for new views needs the same roster and ownership rule as the append.
// A shorter slug may own the drawing source but not the file that would come next.
export async function appendInventory({ profilesDir, refsDir }, slug) {
  const roster = await rosterOf(profilesDir, []);
  const existing = await scanRefs(refsDir, []);
  return {
    refs: existing.filter((r) => IMAGE_EXT.test(r.file) && refBelongsTo(r.id, slug, roster)),
    async assertAppendable(count, checkReservations) {
      const first = firstAppendNumber(slug, existing, roster);
      const files = Array.from({ length: count }, (_, k) => ({ to: path.join(refsDir, slug + '-' + pad2(first + k) + '.png') }));
      // A stopped save may temporarily make a longer character’s face appear
      // to be ours. Resolve that reservation before suggesting any renaming.
      await checkReservations?.(files);
      const conflicts = [...claimedTargets(files, slug, roster), ...appendOrderConflicts(files, slug, existing, roster)];
      // The eventual caption is editable. Reserve its name before charging,
      // including when a previous reference was removed without its .txt.
      for (const f of files) {
        const dest = sidecarPath(f);
        const occupied = await fs.promises.lstat(dest).catch((e) => {
          if (e.code !== 'ENOENT') throw e;
          return null;
        });
        if (occupied) conflicts.push(differentSidecar(path.basename(dest)));
      }
      if (conflicts.length) throw conflictError(conflicts);
      return files;
    },
  };
}

/**
 * Cap a profile at `max` characters (newline included), cut at a line boundary so no heading or
 * bullet is left half-written. A single enormous line falls back to a word boundary.
 */
export function capProfile(text, max = MAX_PROFILE_CHARS) {
  let body = str(text).trimEnd();
  if (body.length + 1 > max) {
    let cut = body.slice(0, max - 1);
    const nl = cut.lastIndexOf('\n');
    if (nl >= max / 2) cut = cut.slice(0, nl);
    else {
      const ws = cut.search(/\s\S*$/);
      if (ws > 0) cut = cut.slice(0, ws);
    }
    if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1); // never half an emoji
    body = cut.trimEnd();
  }
  return `${body}\n`;
}

/**
 * The profile a create-mode commit writes: profile/edited.md, else the highest-numbered
 * profile/draft-N.md ON DISK (a standalone cast-profile run writes the file before anyone folds it
 * into draft.json), else the Wren-style template. Blank files are skipped. Exported so the web studio
 * shows (and a save confirms) exactly this text: `text` is what is written, `raw` the file as it is.
 * @param {string} draftDir
 * @param {string} name
 * @param {{maxBytes?:number, skipEdited?:boolean}} [o]  maxBytes: refuse a larger file instead of
 *   reading it (a reader's limit; the commit reads without one); skipEdited: read as if edited.md were
 *   already set aside (the web studio's redraft that replaced an edit, not yet on disk)
 * @returns {Promise<{source:string, text:string, raw:string}>}
 */
export async function profileFor(draftDir, name, { maxBytes = Infinity, skipEdited = false } = {}) {
  const dir = path.join(draftDir, 'profile');
  // Only this draft's own files, never what a link in it points at (draftOwnFile): the text read here
  // becomes the character's profile, which every later plan sends to the LLM. A profile file — or the
  // whole profile folder — that links out of the draft (a shared or copied one) is refused, not skipped:
  // quietly saving the template instead would hide that the edit was never read.
  const own = async (file) => {
    let h;
    try {
      h = await fs.promises.open(await draftOwnFile(draftDir, `profile/${file}`, 'profile'), 'r');
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
      if (e.notInDraft) throw refuse(400, `${e.message} — it cannot be saved as the profile`, 'replace it with a real file inside the draft, or delete it');
      throw e;
    }
    try {
      const { size } = await h.stat();
      if (size > maxBytes) throw refuse(409, `profile/${file} is ${size} bytes — far past any profile (a save keeps ${MAX_PROFILE_CHARS} characters)`, 'shorten it, or delete it');
      return await h.readFile('utf8');
    } finally {
      await h.close();
    }
  };
  const edited = skipEdited ? null : await own('edited.md');
  if (edited?.trim()) return { source: 'profile/edited.md', text: capProfile(edited), raw: edited };
  const drafts = (await listDir(dir))
    .map((f) => /^draft-(\d+)\.md$/.exec(f))
    .filter(Boolean)
    .sort((a, b) => Number(b[1]) - Number(a[1]));
  for (const [file] of drafts) {
    const text = await own(file);
    if (text?.trim()) return { source: `profile/${file}`, text: capProfile(text), raw: text };
  }
  const template = profileTemplate(name);
  return { source: 'template', text: capProfile(template), raw: template };
}

// ── what is being saved ─────────────────────────────────────────────────────
function createIdentity(draft) {
  const name = str(draft.brief?.name).trim();
  if (!name) throw refuse(400, 'a character needs a name before it can be saved', 'name them on the Profile step');
  if (!SAFE_NAME.test(name)) throw refuse(400, 'that name cannot be a character name', 'letters/numbers/spaces, up to 64 characters — e.g. "keeper"');
  const slug = slugify(name);
  if (RESERVED_SLUGS.has(slug)) throw refuse(400, `"${name}" is a reserved name`, 'pick another name');
  if (!SLUG_RE.test(slug)) throw refuse(400, 'that name cannot be a character name', 'start it with a letter or a digit');
  return { slug, name };
}

/**
 * The slug a character NAME is saved under, or the save's own 400 (empty, SAFE_NAME, reserved) — for
 * a caller that must know before anything is paid for (the standalone cast-images).
 */
export function characterSlug(name) {
  return createIdentity({ brief: { name } }).slug;
}

/**
 * Everything about a NAME that would make a create-mode save refuse it, checked against the folders
 * as they are now: the name rule, a profile already under its slug, and a reference either way of
 * #11 (one it would claim from another character, or a <slug>-NN it would create that another
 * character owns). For the standalone cast-images, which can never rename a draft once it has paid.
 * @returns {Promise<string>} the slug; throws the save's own 400 or 409
 */
export async function assertNameFree({ name, profilesDir, refsDir }) {
  const slug = characterSlug(name);
  const roster = await rosterOf(profilesDir, []);
  const conflicts = roster.includes(slug) ? [{ file: `${slug}.md`, status: 409, reason: `a character profile ${slug}.md already exists` }] : [];
  conflicts.push(...takeovers(await scanRefs(refsDir, []), slug, roster));
  const targets = Array.from({ length: MAX_REFS }, (_, k) => ({ to: path.join(refsDir, `${slug}-${pad2(k + 1)}.png`) }));
  conflicts.push(...claimedTargets(targets, slug, roster));
  // Files that would already be this character's (bea-01.jpg, a bea-01.txt sidecar, with no Bea
  // profile): a create-mode save numbers from <slug>-01, so the hero itself would collide.
  for (const f of await listDir(refsDir)) {
    const id = refId(f);
    if ((id === slug || id.startsWith(`${slug}-`)) && refOwner(id, [...roster, slug]) === slug && !conflicts.some((c) => c.file === f)) {
      conflicts.push({ file: f, status: 409, reason: `${f} already exists — a new character ${slug} numbers its references from ${slug}-01` });
    }
  }
  if (conflicts.length) throw conflictError(conflicts);
  return slug;
}

function appendIdentity(draft) {
  const slug = str(draft.target?.slug);
  if (!SLUG_RE.test(slug)) throw refuse(400, 'this draft does not name the character it adds to', 'extend drafts carry target.slug');
  if (RESERVED_SLUGS.has(slug)) throw refuse(400, `"${slug}" is a reserved name`);
  return { slug, name: str(draft.target?.name).trim() || str(draft.brief?.name).trim() || slug };
}

/** The hero then the views, as chosen. Only images with bytes in the draft can be saved. */
function selectedImages(draft) {
  const sel = draft.selection ?? {};
  if (sel.hero == null || sel.hero === '') throw refuse(400, 'choose a look first', 'the hero is sent as the face');
  if (sel.views != null && !Array.isArray(sel.views)) throw refuse(400, 'views must be a list of image ids');
  const ids = [sel.hero, ...(sel.views ?? [])];
  if (new Set(ids).size !== ids.length) throw refuse(400, 'an image can be in the set only once');
  return ids.map((id, k) => {
    const what = k === 0 ? 'the hero' : 'a view';
    if (typeof id !== 'string' || !IMAGE_ID_RE.test(id)) throw refuse(400, `${what}: not an image id (${JSON.stringify(id)})`, 'image ids look like i003');
    const img = (draft.images ?? []).find((x) => x.id === id);
    if (!img) throw refuse(400, `${what}: there is no image ${id} in this draft`);
    const hasBytes = typeof img.file === 'string' && DRAFT_IMAGE_RE.test(img.file);
    if (!hasBytes || !(img.status === 'done' || img.role === 'upload' || img.role === 'existing')) {
      throw refuse(400, `${what}: ${id} is not finished (${img.status}) — only a done image can be saved`, 'wait for it, or remove it from the set');
    }
    return img;
  });
}

// The recorded digest wins over both a changed local file and a stale plan.
// Earlier images without provenance hashes are still hash-checked at copy time.
function checkProvenance(img, digest) {
  if (img?.provenance?.sha256 != null && img.provenance.sha256 !== digest) {
    throw refuse(409, `the image ${img.id} changed since it was added to the draft`, 'restore the original image or choose another one');
  }
}

function checkPlannedSources(draft, files) {
  for (const file of files) {
    const source = draft.images.find((img) => file.imageId ? img.id === file.imageId : img.file === file.from);
    checkProvenance(source, file.sha256);
  }
}

/** Two spellings of one folder (a symlinked tmp dir, a relative env path) are the same folder. */
function sameDir(a, b) {
  if (path.resolve(a) === path.resolve(b)) return true;
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return false;
  }
}

/** Create mode only. A new profile also claims loose images by name, even ones before its hero.
 * Only the destinations recorded by an interrupted save can already belong to this draft. */
function takeovers(existing, slug, roster, ownTargets = new Set()) {
  const out = [];
  for (const r of existing) {
    if (ownTargets.has(r.file)) continue;
    if (r.id !== slug && !r.id.startsWith(`${slug}-`)) continue;
    const owner = refOwner(r.id, roster);
    if (!owner) {
      out.push({ file: r.file, status: 409, reason: `${r.file} already exists — a character called "${slug}" would claim this unassigned reference` });
    } else if (owner !== slug) {
      out.push({ file: r.file, status: 409, reason: `${r.file} belongs to ${owner} — a character called "${slug}" would claim it, since references are linked by file name` });
    }
  }
  return out;
}

/**
 * The other direction of #11: a file about to be CREATED that another character would own once it
 * lands. With a profile ann-01.md on the roster, a new "Ann"'s hero ann-01.png reads as ann-01's
 * (the longest slug wins), so every planned name is asked against the roster as it will be.
 */
function claimedTargets(files, slug, roster) {
  const after = [...new Set([...roster, slug])];
  const out = [];
  for (const f of files) {
    const base = path.basename(f.to);
    const owner = refOwner(refId(base), after);
    if (owner !== slug) {
      out.push({ file: base, status: 409, reason: `${base} would be read as ${owner}'s reference, not ${slug}'s — references are linked by file name, and the longest name wins` });
    }
  }
  return out;
}

/** An append whose character no longer has a profile (deleted since): its views would belong to no one. */
async function appendTargetGone(slug, profilesDir) {
  if ((await rosterOf(profilesDir, [])).includes(slug)) return [];
  return [{ file: `${slug}.md`, status: 409, reason: `${slug}'s profile no longer exists — the new views would belong to no character` }];
}

function dirsOf({ draftDir, refsDir, profilesDir, charactersDir, studioDir }) {
  for (const [k, v] of Object.entries({ draftDir, refsDir, profilesDir })) {
    if (typeof v !== 'string' || !v) throw refuse(500, `a commit needs ${k}`);
  }
  const chars = charactersDir ?? (studioDir ? path.join(studioDir, 'characters') : path.join(draftDir, '..', '..', 'characters'));
  return {
    draftDir: path.resolve(draftDir),
    refsDir: path.resolve(refsDir),
    profilesDir: path.resolve(profilesDir),
    charactersDir: path.resolve(chars),
  };
}

/**
 * The plan a `committing`/`committed` draft already recorded, rebuilt from draft.json. Its targets
 * are re-validated against the folders this call was given: a recorded commit can only ever land in
 * the references and profiles folders it is resumed with.
 */
async function recordedPlan(draft, dirs, { roster, existingRefs, now } = {}) {
  const rec = draft.commit;
  if (!rec || typeof rec !== 'object' || !SLUG_RE.test(str(rec.slug)) || !['create', 'append'].includes(rec.mode) || !Array.isArray(rec.files)) {
    throw refuse(500, 'this draft is mid-save, but its recorded plan is damaged', 'draft.json was edited by hand — restore it, or discard the draft');
  }
  const { slug, mode } = rec;
  const name = str(rec.name).trim() || str(mode === 'append' ? draft.target?.name : draft.brief?.name).trim() || slug;
  // A committed draft writes nothing more, so it is reported as recorded wherever it was saved; a
  // `committing` one may only resume into the folders it started in.
  const live = draft.status !== 'committed';
  const refName = new RegExp(`^${slug}-\\d{2,}\\.(png|jpe?g|webp)$`);
  const elsewhere = () => refuse(409, 'this draft is mid-save into a different folder than the one given now', 'finish the save with the settings it was started with');
  const files = rec.files.map((f) => {
    if (!f || !DRAFT_IMAGE_RE.test(str(f.from)) || !SHA_RE.test(str(f.sha256)) || typeof f.to !== 'string' || !refName.test(path.basename(f.to))) {
      throw refuse(500, 'this draft is mid-save, but its recorded plan is damaged', 'draft.json was edited by hand — restore it, or discard the draft');
    }
    if (live && !sameDir(path.dirname(f.to), dirs.refsDir)) throw elsewhere();
    return {
      imageId: f.imageId ?? null, from: f.from, to: live ? path.join(dirs.refsDir, path.basename(f.to)) : f.to, sha256: f.sha256,
      view: f.view ?? null, sidecar: str(f.sidecar), source: f.source ?? 'generated', model: f.model ?? null,
    };
  });

  let profile = null;
  if (live && mode === 'create' && rec.profileFile) {
    if (path.basename(str(rec.profileFile)) !== `${slug}.md` || !sameDir(path.dirname(str(rec.profileFile)), dirs.profilesDir)) throw elsewhere();
    const to = path.join(dirs.profilesDir, `${slug}.md`);
    const have = await readIfExists(to, 'utf8');
    // Already written by this commit: that IS the profile. Otherwise derive it as the plan did — and
    // only resume if that is still the text whose hash was recorded: an edit since the save started
    // would otherwise be saved under the old record.
    let text = have != null && rec.profileSha256 && sha256(have) === rec.profileSha256 ? have : null;
    if (text == null) {
      text = (await profileFor(dirs.draftDir, name)).text;
      if (rec.profileSha256 && sha256(text) !== rec.profileSha256) {
        throw refuse(409, 'this draft is mid-save, but its profile changed since the save started',
          'put profile/edited.md (or the newest profile draft) back the way it was when the save began, then save again');
      }
    }
    profile = { to, text, source: 'recorded' };
  }

  const conflicts = [];
  if (live) {
    const rosterList = await rosterOf(dirs.profilesDir, roster);
    if (mode === 'create') {
      const existing = await scanRefs(dirs.refsDir, existingRefs);
      const own = new Set(files.map((f) => path.basename(f.to)));
      // A crash can leave our profile on disk before the character record. Judge extra
      // files against the roster before this create, or they look like ours already.
      conflicts.push(...takeovers(existing, slug, rosterList.filter((s) => s !== slug), own));
    } else {
      conflicts.push(...await appendTargetGone(slug, dirs.profilesDir));
    }
    conflicts.push(...claimedTargets(files, slug, rosterList));
    conflicts.push(...await inventoryConflicts({ files, slug, refsDir: dirs.refsDir, mode, recorded: true }, rosterList));
    for (const f of files) {
      const have = await shaIfExists(f.to);
      if (have != null && have !== f.sha256) conflicts.push(differentContent(path.basename(f.to)));
      const side = await sidecarConflict(f);
      if (side) conflicts.push(side);
    }
    if (profile) {
      const have = await readIfExists(profile.to, 'utf8');
      if (have != null && have !== profile.text && sha256(have) !== rec.profileSha256) {
        conflicts.push({ file: path.basename(profile.to), status: 409, reason: `the profile ${path.basename(profile.to)} already exists` });
      }
    }
  }

  return {
    slug, name, mode, draftId: draft.id, ...dirs, characterFile: path.join(dirs.charactersDir, `${slug}.json`),
    files, profile, conflicts, recorded: true, now: now ?? null,
  };
}

/**
 * Plan saving a draft as a character. Reads the folders, writes nothing. Bad input THROWS (400: the
 * name rule, the selection, the 7-reference cap); collisions with what is on disk are RETURNED as
 * `conflicts` (each a 409), and applyCommit refuses a plan that has any.
 *
 * @param {object} args
 * @param {object} args.draft          the draft (draft.json)
 * @param {string} args.draftDir       <studio>/drafts/<id>
 * @param {string} args.refsDir        the references folder (elements/references)
 * @param {string} args.profilesDir    the profiles folder
 * @param {string[]} [args.roster]     every character slug the caller knows; the profiles on disk are added
 * @param {Array} [args.existingRefs]  the reference files; a fresh scan of refsDir is always added
 * @param {string} [args.charactersDir] default <draftDir>/../../characters
 * @param {string} [args.now]
 * @returns {Promise<{slug, name, mode:'create'|'append', files:Array<{imageId, from, to, sha256, view, sidecar, source, model}>,
 *   profile:{to, text, source}|null, characterFile:string, conflicts:Array<{file, reason, status}>}>}
 */
export async function planCommit({ draft, draftDir, refsDir, profilesDir, roster = [], existingRefs, charactersDir, studioDir, now } = {}) {
  if (!draft || typeof draft !== 'object') throw refuse(500, 'planCommit needs the draft');
  const dirs = dirsOf({ draftDir, refsDir, profilesDir, charactersDir, studioDir });
  if (draft.status === 'committing' || draft.status === 'committed') {
    if (draft.commit) return recordedPlan(draft, dirs, { roster, existingRefs, now });
  }
  if (draft.status !== 'open') throw refuse(409, `this draft is ${draft.status} — it cannot be saved`, draft.status === 'discarded' ? 'start a new draft' : undefined);

  const mode = draft.kind === 'extend' ? 'append' : 'create';
  const { slug, name } = mode === 'append' ? appendIdentity(draft) : createIdentity(draft);
  const selected = selectedImages(draft);
  // An extend draft carries the character's own hero as an `existing` image: it is drawn from, and
  // is already a reference, so it is never copied again.
  const chosen = mode === 'append' ? selected.filter((img) => img.role !== 'existing') : selected;
  if (!chosen.length) throw refuse(400, `nothing new to add to ${name}`, 'choose at least one new view');

  const rosterList = await rosterOf(dirs.profilesDir, roster);
  const existing = await scanRefs(dirs.refsDir, existingRefs);

  // create: <slug>-01 is the hero (the face Kling sends), then the views in selection order.
  // append: after the highest number on disk; a gap is never filled and no existing file is touched.
  const first = mode === 'append' ? firstAppendNumber(slug, existing, rosterList) : 1;
  const descriptions = draft.selection?.descriptions ?? {};
  const files = [];
  for (const [k, img] of chosen.entries()) {
    const base = `${slug}-${pad2(first + k)}${path.extname(img.file).toLowerCase()}`;
    // Hashed from this draft's own file: a link out of the draft would publish some other local file
    // as a reference that a later render uploads.
    let bytes;
    try {
      bytes = await fs.promises.readFile(await draftImagePath(dirs.draftDir, img.file));
    } catch (e) {
      if (e.code === 'ENOENT') throw refuse(400, `the image file of ${img.id} is missing from the draft`, 'remove it from the set');
      if (e.notInDraft) throw refuse(400, `${img.id}: ${e.message} — it cannot be saved`, 'remove it from the set');
      throw e;
    }
    const digest = sha256(bytes);
    checkProvenance(img, digest);
    // A look is framed as the front view, the face; sidecars name the view so the planner can tell them apart.
    const view = img.view ?? (k === 0 && (mode === 'create' || first === 1) ? 'front' : null);
    const line = sidecarLine({ name, view, description: descriptions[img.id] });
    files.push({
      imageId: img.id, from: img.file, to: path.join(dirs.refsDir, base), sha256: digest, view,
      // A readable caption plus a stable tag: an imported character may have no studio file.
      sidecar: mode === 'append' && view ? line + ' · view: ' + view : line,
      source: img.provenance?.source ?? (img.role === 'upload' ? 'upload' : 'generated'),
      model: img.provenance?.model ?? draft.model ?? null,
    });
  }

  // Create mode needs the name to be free. Any spelling that slugs the same (Bea.md, bea.md) is the
  // same character to the roster.
  const profileClash = [];
  if (mode === 'create') {
    for (const f of await listDir(dirs.profilesDir)) {
      if (f.endsWith('.md') && slugify(f.slice(0, -3)) === slug) {
        profileClash.push({ file: f, status: 409, reason: `a character profile ${f} already exists — choose another name, or add views to that character instead` });
      }
    }
  }

  // #10: the references this character already owns on disk count against the same 7. Skipped when
  // the name is taken: that 409 is the real answer, and the other character's references are not
  // this save's to count.
  const targetIds = new Set(files.map((f) => refId(f.to)));
  const owned = existing.filter((r) => !targetIds.has(r.id) && refBelongsTo(r.id, slug, rosterList)).length;
  if (!profileClash.length && owned + files.length > MAX_REFS) {
    throw refuse(400, `that would give ${name} ${owned + files.length} reference images — a render can use at most ${MAX_REFS} per character`,
      owned ? `${name} already has ${owned}; pick fewer views` : `the hero plus at most ${MAX_REFS - 1} views`);
  }

  const conflicts = [
    ...profileClash,
    ...(mode === 'create' ? takeovers(existing, slug, rosterList) : await appendTargetGone(slug, dirs.profilesDir)),
    ...claimedTargets(files, slug, rosterList),
    ...(mode === 'append' ? appendOrderConflicts(files, slug, existing, rosterList) : []),
  ];
  const named = () => new Set(conflicts.map((c) => c.file));
  for (const f of files) {
    const base = path.basename(f.to);
    // bea-01.jpg beside a new bea-01.png: two references with one id, and the planner sees one of them.
    for (const r of existing) {
      if (r.id === refId(base) && r.file !== base && !named().has(r.file)) {
        conflicts.push({ file: r.file, status: 409, reason: `${r.file} already exists — ${base} would give a second reference the id "${r.id}"` });
      }
    }
    const have = await shaIfExists(f.to);
    if (have != null && have !== f.sha256 && !named().has(base)) conflicts.push(differentContent(base));
    const side = await sidecarConflict(f);
    if (side && !named().has(side.file)) conflicts.push(side);
  }

  let profile = null;
  if (mode === 'create') {
    const { source, text } = await profileFor(dirs.draftDir, name);
    profile = { to: path.join(dirs.profilesDir, `${slug}.md`), source, text };
  }

  return {
    slug, name, mode, draftId: draft.id, ...dirs, characterFile: path.join(dirs.charactersDir, `${slug}.json`),
    files, profile, conflicts, recorded: false, now: now ?? null,
  };
}

/**
 * The references folder as it is NOW against the planned names (a plan may be minutes old, a resume
 * days): another file with a planned reference id (bea-01.jpg beside a new bea-01.png — the planner
 * would see only one), and the 7-reference cap counting what the character owns on disk today.
 */
async function inventoryConflicts({ files, slug, refsDir, mode, recorded }, roster) {
  const existing = await scanRefs(refsDir, []);
  const targets = new Map(files.map((f) => [refId(f.to), path.basename(f.to)]));
  const out = mode === 'append' ? appendOrderConflicts(files, slug, existing, roster, recorded) : [];
  for (const r of existing) {
    const base = targets.get(r.id);
    if (base && r.file !== base) out.push({ file: r.file, status: 409, reason: `${r.file} already exists — ${base} would give a second reference the id "${r.id}"` });
  }
  const owned = existing.filter((r) => !targets.has(r.id) && refBelongsTo(r.id, slug, roster)).length;
  if (owned + files.length > MAX_REFS) {
    out.push({ file: `${slug}-*`, status: 409, reason: `${slug} would have ${owned + files.length} reference images — a render can use at most ${MAX_REFS}` });
  }
  return out;
}

/**
 * Everything planCommit checked that the folders could have changed since (the plan may be minutes
 * old): ownership both ways (#11) against the roster as it is now, the character an append adds to,
 * the reference ids and the cap, each target's content, its sidecar, and the profile.
 */
async function freshConflicts(plan) {
  const roster = await rosterOf(plan.profilesDir, []);
  const out = await inventoryConflicts(plan, roster);
  if (plan.mode === 'create') out.push(...takeovers(await scanRefs(plan.refsDir, []), plan.slug, roster));
  else out.push(...await appendTargetGone(plan.slug, plan.profilesDir));
  out.push(...claimedTargets(plan.files, plan.slug, roster));
  for (const f of plan.files) {
    const have = await shaIfExists(f.to);
    if (have != null && have !== f.sha256) out.push(differentContent(path.basename(f.to)));
    const side = await sidecarConflict(f);
    if (side) out.push(side);
  }
  if (plan.mode === 'create') {
    // The name must still be free, judged as planCommit judged it: any spelling that slugs the same
    // ("Ann Marie.md" beside ann-marie.md) is the same character to the roster, and a second profile
    // for one slug would leave the engine to pick either.
    for (const f of await listDir(plan.profilesDir)) {
      if (f.endsWith('.md') && slugify(f.slice(0, -3)) === plan.slug) {
        out.push({ file: f, status: 409, reason: `a character profile ${f} already exists — choose another name, or add views to that character instead` });
      }
    }
  }
  return out;
}

const resultOf = (commit) => JSON.parse(JSON.stringify({
  ok: true, slug: commit.slug, files: commit.files ?? [], profile: commit.profileFile ?? null, mode: commit.mode,
}));

async function characterFileLists(file, draftId) {
  try {
    const j = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    return Array.isArray(j?.draftIds) && j.draftIds.includes(draftId);
  } catch {
    return false;
  }
}

// Shared by the commit itself and the studio's changes to a character's remembered
// source, style or draft list. Take a draft lock first, never the other way round.
export async function withCastSaveLock(charactersDir, fn, { command = 'the web studio' } = {}) {
  await fs.promises.mkdir(charactersDir, { recursive: true });
  return withLock(path.join(charactersDir, '.saves.lock'), fn, { command, what: 'the cast (another save)' });
}

/**
 * Carry out a plan from planCommit, in the A.3 order: mark `committing` with the planned list →
 * copy each image (temp name, then an exclusive link) → sidecars → the profile (exclusive create,
 * create mode only) → the character file → `committed`. Idempotent: a committed draft returns the
 * same result and writes nothing, and a `committing` one resumes its RECORDED plan.
 * @param {object} plan
 * @param {{draftDir?:string, now?:string, guard?:(draft:object)=>Promise<void>, register?:(draft:object)=>Promise<void>}} [opts]
 * The service's optional guard verifies the original drawing sources under the same lock as
 * the copies, on first application and on crash recovery. Registration runs only after
 * the initial plan is durable and before the first copy. A committed replay writes nothing.
 * @returns {Promise<{ok:true, slug:string, files:object[], profile:string|null, mode:'create'|'append'}>}
 */
export async function applyCommit(plan, { draftDir, now, guard, register } = {}) {
  if (!plan || typeof plan !== 'object' || !Array.isArray(plan.files)) throw refuse(500, 'applyCommit needs a plan from planCommit');
  if (typeof (draftDir ?? plan.draftDir) !== 'string') throw refuse(500, 'applyCommit needs the draft folder');
  const dir = path.resolve(draftDir ?? plan.draftDir);
  const at = nowIso(now ?? plan.now);
  const draft = await readDraft(dir);
  if (plan.draftId && plan.draftId !== draft.id) throw refuse(500, `the plan is for draft ${plan.draftId}, not ${draft.id}`);

  if (draft.status === 'committed') {
    if (!draft.commit) throw refuse(500, 'this draft is marked saved but records no commit');
    return resultOf(draft.commit);
  }

  // One save at a time, studio-wide (a lock beside the character files): two saves of ONE character
  // would each merge its character file from the same old copy and the last rename would drop the
  // other's history; and two of DIFFERENT characters can change who owns a name ("Ann" and "Ann 01"
  // both pass their checks, and then ann-01 owns Ann's hero ann-01.png). The ownership checks below
  // run under it, against the folders as they are.
  const slug = str(draft.status === 'committing' ? draft.commit?.slug : plan.slug);
  if (!SLUG_RE.test(slug) || typeof plan.charactersDir !== 'string') throw refuse(500, 'this save names no valid character', 'plan the save again');
  return withCastSaveLock(plan.charactersDir, async () => {
    if (guard) await guard(draft);
    let p = plan;
    let current = draft;
    if (draft.status === 'committing') {
      // A save is under way or crashed: the RECORDED plan wins over whatever the caller computed, and
      // it is rebuilt here, under the lock. A plan handed in — a recorded one too — was checked before
      // this save held the folders: a character whose profile went since must not gain orphan views.
      p = await recordedPlan(draft, { draftDir: dir, refsDir: plan.refsDir, profilesDir: plan.profilesDir, charactersDir: plan.charactersDir }, { now: at });
      if (p.conflicts?.length) throw conflictError(p.conflicts);
      checkPlannedSources(draft, p.files);
    } else if (draft.status === 'open') {
      if (plan.recorded) throw refuse(409, 'the draft changed since the save was planned', 'plan the save again');
      const conflicts = p.conflicts?.length ? p.conflicts : await freshConflicts(p);
      if (conflicts.length) throw conflictError(conflicts); // nothing written, not even `committing`
      checkPlannedSources(draft, p.files);
      // Where files cannot be placed without risking an overwrite (no hard links, placeExclusive), say
      // so now: a draft marked `committing` can only be resumed, never discarded.
      await assertLinkable(p.refsDir);
      if (p.mode === 'create' && p.profile) await assertLinkable(path.dirname(p.profile.to));
      const record = {
        slug: p.slug, name: p.name, mode: p.mode,
        files: p.files.map((f) => ({
          imageId: f.imageId ?? null, from: f.from, to: f.to, sha256: f.sha256, view: f.view ?? null,
          sidecar: str(f.sidecar), source: f.source ?? 'generated', model: f.model ?? null,
        })),
        profileFile: p.profile?.to ?? null,
        profileSha256: p.profile ? sha256(p.profile.text) : null,
        startedAt: at, committedAt: null,
      };
      current = await writeDraft(dir, { ...draft, status: 'committing', commit: record, lastError: null }, { now: at });
      if (register) await register(current);
    } else {
      throw refuse(409, `this draft is ${draft.status} — it cannot be saved`);
    }

    try {
      await fs.promises.mkdir(p.refsDir, { recursive: true });
      for (const f of p.files) await placeImage(dir, f);
      for (const f of p.files) await writeSidecar(f);
      if (p.mode === 'create' && p.profile) await placeProfile(p.profile, current.commit?.profileSha256 ?? null);
      const merge = p.mode === 'append' || await characterFileLists(p.characterFile, draft.id);
      await writeCharacterMeta(p.charactersDir, characterMeta(current, p), { now: at, merge });
    } catch (e) {
      // Left `committing` on purpose: the recorded plan is what a re-run resumes.
      await writeDraft(dir, { ...current, lastError: e.message }).catch(() => {});
      throw e;
    }

    const done = await writeDraft(dir, { ...current, status: 'committed', commit: { ...current.commit, committedAt: at }, lastError: null }, { now: at });
    return resultOf(done.commit);
  }, { command: `a save of ${slug}` });
}

function characterMeta(draft, plan) {
  const promote = draft.target?.promote;
  const face = draft.images.find((img) => img.id === draft.selection?.hero);
  const existing = face?.role === 'existing';
  const source = existing ? face.provenance?.origin ?? draft.target?.heroRef : path.basename(plan.files[0].to);
  // The style picked for the next batch may have changed since the chosen look was
  // generated. An existing character explicitly chooses a style for additional views.
  const style = chosenStyle(face, draft.brief?.style ?? null);
  return {
    v: 1,
    slug: plan.slug,
    // Promoting a picture from history changes only the references and their provenance.
    // Its temporary draft is retained for the same idempotent append recovery as a batch.
    ...(!promote ? {
      name: plan.name,
      style, hero: source, imageModel: draft.model ?? null,
      brief: { description: str(draft.brief?.description), look: str(draft.brief?.look) },
    } : {}),
    refs: plan.files.map((f) => ({
      file: path.basename(f.to), view: f.view ?? null, source: f.source ?? 'generated', draftId: promote?.draftId ?? draft.id,
      imageId: promote?.imageId ?? f.imageId ?? null, sha256: f.sha256, model: f.model ?? draft.model ?? null,
    })),
    draftIds: [draft.id],
  };
}

/**
 * Write <charactersDir>/<slug>.json atomically, in the A.3 shape:
 * {v, slug, name, style, imageModel, brief:{description, look}, refs:[{file, view, source, draftId,
 * imageId, sha256, model}], draftIds, createdAt, updatedAt}.
 * With `merge` (the default) an existing file for the slug is kept and extended: refs are merged by
 * file name, draftIds are unioned, createdAt stays. Omitted fields retain their values.
 * An explicit null style means “match the image”, even if an earlier order used a preset.
 * @returns {Promise<object>} what was written
 */
export async function writeCharacterMeta(charactersDir, meta, { now, merge = true } = {}) {
  const slug = meta?.slug;
  if (typeof slug !== 'string' || !SLUG_RE.test(slug)) throw refuse(400, 'not a character id', 'lowercase letters, digits and dashes');
  const file = path.join(charactersDir, `${slug}.json`);
  const at = nowIso(now ?? meta.updatedAt);
  let prev = null;
  if (merge) {
    // Only an ABSENT file is written fresh. One that cannot be read or is not this character's is
    // the Studio history: replacing it would lose every earlier draft id and reference record.
    let j;
    try {
      j = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    } catch (e) {
      if (e.code !== 'ENOENT') throw refuse(409, `${path.basename(file)} exists but cannot be read (${e.message}) — it was not replaced`, 'repair or move that file, then save again');
    }
    if (j !== undefined) {
      if (!j || typeof j !== 'object' || j.slug !== slug) throw refuse(409, `${path.basename(file)} is not ${slug}'s character file — it was not replaced`, 'repair or move that file, then save again');
      prev = j;
    }
  }
  const pick = (next, old) => (next == null || next === '' ? old ?? next : next);
  const refs = [...(Array.isArray(prev?.refs) ? prev.refs : [])];
  for (const r of meta.refs ?? []) {
    const k = refs.findIndex((x) => x?.file === r.file);
    if (k >= 0) refs[k] = r;
    else refs.push(r);
  }
  const next = {
    ...(prev ?? {}),
    v: 1,
    slug,
    name: pick(meta.name, prev?.name) || slug,
    style: meta.style === null ? null : pick(meta.style, prev?.style) ?? null,
    hero: pick(meta.hero, prev?.hero) ?? null,
    imageModel: pick(meta.imageModel, prev?.imageModel) ?? null,
    brief: {
      description: pick(meta.brief?.description, prev?.brief?.description) ?? '',
      look: pick(meta.brief?.look, prev?.brief?.look) ?? '',
    },
    refs,
    draftIds: [...new Set([...(Array.isArray(prev?.draftIds) ? prev.draftIds : []), ...(meta.draftIds ?? [])])],
    createdAt: prev?.createdAt ?? meta.createdAt ?? at,
    updatedAt: at,
  };
  await fs.promises.mkdir(charactersDir, { recursive: true });
  await writeAtomic(file, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

export default { SAFE_NAME, MAX_PROFILE_CHARS, capProfile, profileFor, characterSlug, assertNameFree, planCommit, applyCommit, writeCharacterMeta, withCastSaveLock };
