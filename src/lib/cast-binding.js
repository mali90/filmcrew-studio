// Character-bound work uses the same on-disk ownership rule as an append. No provider,
// process environment or URL enters the snapshot. The caller owns the manifest and locks.
import crypto from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  DRAFT_ID_RE, LIMITS, MAX_DRAFT_IMAGES, MAX_REFS, occupiedImageIds, writeExclusive, SAFE_NAME, draftDirFor, draftImagePath, imageSpecsFor, isUsable, readDraft,
} from './cast-draft.js';
import { appendInventory, characterSlug } from './cast-commit.js';
import { refOwner } from './cast-refs.js';
import { slug as slugify } from './text.js';
import { STYLE_PRESETS, VIEWS } from './cast-prompts.js';

const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const fail = (status, message) => Object.assign(new Error(message), { status, statusCode: status });
const changed = () => fail(409, 'The character or its drawing sources changed. Reopen the character and check the references.');
const viewIds = new Set(VIEWS.map((v) => v.id));

// An interrupted write can leave complete images without a manifest entry.
// Never reuse an occupied id, including a different format or a dangling link.
// The directory scan selects a candidate. Only the exclusive link claims it.
async function placeLocalImage(dir, draft, ext, bytes) {
  const taken = await occupiedImageIds(dir);
  for (const image of draft.images) taken.add(image.id);
  for (let n = draft.seq.image + 1; n <= 999; n++) {
    const id = 'i' + String(n).padStart(3, '0');
    if (taken.has(id)) continue;
    const file = 'images/' + id + ext;
    if (await writeExclusive(path.join(dir, file), bytes)) return { n, id, file };
  }
  throw fail(409, 'This draft has run out of image ids.');
}

/** Write one validated local image exclusively while the caller holds the draft's writer
 * lock. The caller decides the selection and saves the whole manifest in one revision. */
export async function addLocalImage(dir, draft, {
  bytes, ext, width = null, height = null, origin = null, view = null, parentId = null, prompt = null, role = 'upload',
}) {
  if (draft.status !== 'open' || draft.images.length >= MAX_DRAFT_IMAGES || draft.seq.image >= 999) {
    throw fail(409, 'This draft cannot take any more images.');
  }
  if (!/^\.(png|jpe?g|webp)$/.test(ext) || !Buffer.isBuffer(bytes) || !bytes.length) throw fail(400, 'Use PNG, JPEG or WebP.');
  const { n, id, file } = await placeLocalImage(dir, draft, ext, bytes);
  const image = {
    id, batchId: null, role, view, parentId, file, prompt, status: 'done', error: null,
    provenance: {
      source: role === 'existing' ? 'existing' : 'upload', origin, model: null, provider: null, style: null,
      target: null, requestId: null, statusUrl: null, responseUrl: null, seed: null, width, height,
      sha256: sha(bytes), submits: 0, submittedAt: null, completedAt: new Date().toISOString(), estUsd: null, billedUsd: null,
    },
  };
  return { image, draft: { ...draft, images: [...draft.images, image], seq: { ...draft.seq, image: n } } };
}

// A link must never turn into someone else's local file on the next paid submission.
async function regular(file, { optional = false, missing = 409 } = {}) {
  try {
    if (!(await fs.lstat(file)).isFile()) throw changed();
    return await fs.readFile(file);
  } catch (e) {
    if (e.code === 'ENOENT' && optional) return null;
    if (e.code === 'ENOENT' && missing === 404) throw fail(404, 'No such character.');
    throw changed();
  }
}

export async function characterMeta(studioDir, slug) {
  const bytes = await regular(path.join(studioDir, 'characters', slug + '.json'), { optional: true });
  if (bytes === null) return null;
  let meta;
  try { meta = JSON.parse(bytes.toString('utf8')); } catch { /* malformed */ }
  if (meta?.slug !== slug || !Array.isArray(meta.draftIds)) throw fail(409, 'This character’s Studio history needs repair before adding new views.');
  return meta;
}

async function referenceView(file, hash, meta) {
  const tagged = Array.isArray(meta?.refs) && meta.refs.find((r) => r?.file === path.basename(file) && (!r.sha256 || r.sha256 === hash));
  if (viewIds.has(tagged?.view)) return tagged.view;
  const sidecar = await regular(file.slice(0, -path.extname(file).length) + '.txt', { optional: true });
  const tag = sidecar?.toString('utf8').match(/\bview:\s*([a-z-]+)\b/gi)?.at(-1)?.split(':')[1].trim().toLowerCase();
  return viewIds.has(tag) ? tag : null;
}

const revisionOf = (refs) => sha(JSON.stringify(refs.map((r) => [r.file, r.sha256])));

/** Read the character as it exists now. A remembered source is a preference; a source
 *  specified by the caller is a requirement. No fallbacks across ownership boundaries. */
export async function readBinding(dirs, slug, heroRef) {
  if (typeof slug !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug) || slug === 'new') throw fail(400, 'Not a character id.');
  const profile = await regular(path.join(dirs.profilesDir, slug + '.md'), { missing: 404 });
  const meta = await characterMeta(dirs.studioDir, slug);
  const inventory = await appendInventory(dirs, slug);
  const refs = [];
  // At most one reference buffer lives here at a time. Cache only the same bytes later.
  for (const { file, id } of inventory.refs) {
    const source = path.join(dirs.refsDir, file);
    const read = () => regular(source);
    const sha256 = sha(await read());
    refs.push({ file, id, sha256, read, view: await referenceView(source, sha256, meta) });
  }
  const wanted = heroRef ?? meta?.hero;
  const hero = wanted && refs.find((r) => r.file === wanted || r.id === wanted);
  if (heroRef != null && !hero) throw fail(409, 'Choose a drawing source from this character’s own references.');
  const face = hero || refs.find((r) => r.id === slug + '-01') || refs[0];
  const text = profile.toString('utf8');
  const heading = text.match(/^#\s+(.+)$/m)?.[1]?.trim();
  const name = heading && SAFE_NAME.test(heading) ? heading : slug;
  const excerpt = text.split('\n').map((line) => line.trim()).find((line) => line && !line.startsWith('#')) ?? '';
  // Opening a session registers its id with null defaults. A null style only
  // means Match after an actual choice has also recorded an image model.
  const model = typeof meta?.imageModel === 'string' && meta.imageModel ? meta.imageModel : null;
  const remembered = !!meta && ((meta.style === null && !!model) || STYLE_PRESETS.some((style) => style.id === meta.style));
  const fallback = refs.length ? null : STYLE_PRESETS.find((s) => s.recommended)?.id ?? STYLE_PRESETS[0].id;
  const style = remembered && (meta.style || refs.length) ? meta.style : fallback;
  const target = { slug, name, existingRefs: refs.map((r) => r.file), heroRef: face?.file ?? null, remembered, revision: revisionOf(refs) };
  const description = refs.length && typeof meta?.brief?.description === 'string' ? meta.brief.description : excerpt;
  const look = typeof meta?.brief?.look === 'string' ? meta.brief.look : '';
  return {
    target, refs, model, draftIds: meta?.draftIds ?? [], assertAppendable: inventory.assertAppendable,
    brief: { name, description: description.slice(0, LIMITS.description), look: look.slice(0, LIMITS.look), style },
    // History operations include the profile. A harmless profile edit must not strand an
    // in-progress append, which never writes the character's profile.
    revision: sha(JSON.stringify([slug, sha(profile), target.revision])),
  };
}

async function checkImage(dir, image) {
  if (!isUsable(image)) throw changed();
  const replaced = () => fail(409, `The draft image ${image.id} changed or is missing. Check the pictures before continuing.`);
  let bytes;
  try { bytes = await regular(await draftImagePath(dir, image.file)); } catch { throw replaced(); }
  if (image.provenance?.sha256 != null && sha(bytes) !== image.provenance.sha256) throw replaced();
}

/** Recheck at quote, purchase and commit, under the service's locks for every write.
 *  A resume may see the registered new copies on disk. The engine checks their hashes
 *  itself, so leave only those exact file names out of the original source snapshot. */
export async function assertBinding(dirs, dir, draft, body) {
  if (body?.kind === 'retrieve' || draft.status === 'committed') return;
  const { target, images, selection } = draft;
  const lookup = (id) => images.find((i) => i.id === id);
  const ids = new Set([selection.hero, ...selection.views, body?.heroId, body?.imageId].filter(Boolean));
  if (draft.kind !== 'extend') {
    // Edits and variations may refer to a different take than the current hero.
    // Invalid requests remain the planner's 400. A changed file is a conflict.
    for (const id of ids) {
      const image = lookup(id);
      if (isUsable(image) || id === selection.hero || selection.views.includes(id)) await checkImage(dir, image);
    }
    return;
  }
  if (body && target?.promote) throw changed();
  let current;
  try { current = await readBinding(dirs, target.slug); } catch { throw changed(); }
  // Identical file names and bytes may belong to a newly recreated character.
  // A history promotion is authorized by its registered source session.
  if (!current.draftIds.includes(target.promote?.draftId ?? draft.id)) throw changed();
  const partial = new Set(draft.status === 'committing' ? draft.commit.files.map((f) => path.basename(f.to)) : []);
  const refs = current.refs.filter((ref) => !partial.has(ref.file));
  if (revisionOf(refs) !== target.revision || refs.length !== target.existingRefs.length
    || refs.some((r, i) => r.file !== target.existingRefs[i])) throw changed();

  const hero = lookup(selection.hero);
  if (!target.promote) {
    if (images.filter((i) => i.role === 'existing').length !== refs.length) throw changed();
    for (const ref of refs) {
      const copy = images.find((i) => i.role === 'existing' && i.provenance?.origin === ref.file);
      if (copy?.provenance?.sha256 !== ref.sha256) throw changed();
      await checkImage(dir, copy);
    }
    if (refs.length && (hero?.role !== 'existing' || target.heroRef !== hero.provenance?.origin)) throw changed();
  }
  if (body?.kind === 'views' && body.heroId !== selection.hero) throw changed();
  if (body && refs.length >= MAX_REFS) throw fail(409, 'This character already has seven references.');
  if (body && refs.length && body.kind !== 'views') throw fail(400, 'Choose an existing reference to draw views from.');
  if (body) {
    // A set of alternative first looks needs one face. Selected and pending matching views
    // reuse places exactly as the planner counts them, including distinct custom prompts.
    await current.assertAppendable(projectedCount(draft, body), (files) =>
      assertNoReservation(dirs.studioDir, target.slug, [...target.existingRefs, ...files]));
  }
  for (const id of ids) {
    const image = lookup(id);
    if (image?.role === 'existing' && id !== selection.hero) throw changed();
    if (image?.role !== 'existing') await checkImage(dir, image);
  }
}

const projectedCount = (draft, body) => body.kind === 'views' ? imageSpecsFor(draft, body).newReferences : 1;

function referenceIds(refs) {
  if (!Array.isArray(refs)) return [];
  return refs.map((ref) => {
    const file = typeof ref === 'string' ? ref : ref?.to;
    return typeof file === 'string' ? slugify(path.basename(file, path.extname(file))) : '';
  }).filter(Boolean);
}

const committing = (draft, id) => draft?.v === 1 && draft.id === id && draft.status === 'committing'
  && typeof draft.commit?.slug === 'string' && !!draft.commit.slug;

// A crash can precede character registration. Inspect real manifests only,
// without taking a draft lock while a writer may hold the studio save lock.
async function* committingDrafts(studioDir, except = new Set()) {
  const names = await fs.readdir(path.join(studioDir, 'drafts')).catch((e) => {
    if (e.code === 'ENOENT') return [];
    throw e;
  });
  for (const id of names) {
    if (!DRAFT_ID_RE.test(id) || except.has(id)) continue;
    const dir = draftDirFor(studioDir, id);
    let draft;
    try {
      if (!(await fs.lstat(dir)).isDirectory() || !(await fs.lstat(path.join(dir, 'draft.json'))).isFile()) continue;
      draft = await readDraft(dir);
    } catch { continue; } // A missing or unreadable draft cannot claim a different character's references.
    if (committing(draft, id)) yield draft;
  }
}

// Until its profile has landed, a create's first copies can appear unowned
// or even belong to another profile with a shorter matching name. Only new
// characters use -01 … -07, so most inventories need no manifest reads.
export function mayBeUnpublished(refs, roster) {
  return refs.some(({ id }) => /-0[1-7]$/.test(id) && !roster.has(id.slice(0, -3)));
}

function reserveUnpublished(pending, roster, commit) {
  if (commit.mode === 'create' && !roster.has(commit.slug)) {
    for (const id of referenceIds(commit.files)) pending.add(id);
  }
}

export async function unpublishedReferences(studioDir, roster) {
  const pending = new Set();
  for await (const { commit } of committingDrafts(studioDir)) reserveUnpublished(pending, roster, commit);
  return pending;
}

// The render inventory is synchronous. Apply the same publication rule to
// its snapshot, reading manifests only, never drafts' image folders.
export function unpublishedReferencesSync(studioDir, roster) {
  const pending = new Set();
  let names;
  try { names = readdirSync(path.join(studioDir, 'drafts')); } catch (e) {
    if (e.code === 'ENOENT') return pending;
    throw e;
  }
  for (const id of names) {
    if (!DRAFT_ID_RE.test(id)) continue;
    const dir = draftDirFor(studioDir, id);
    const file = path.join(dir, 'draft.json');
    let draft;
    try {
      if (!lstatSync(dir).isDirectory() || !lstatSync(file).isFile()) continue;
      draft = JSON.parse(readFileSync(file, 'utf8'));
    } catch { continue; } // As in committingDrafts, a damaged file cannot claim a stranger's references.
    if (committing(draft, id)) reserveUnpublished(pending, roster, draft.commit);
  }
  return pending;
}

/**
 * Check for a recorded save that still owns its planned reference names.
 * The caller holds the cast save lock when making a write decision. Never
 * acquire draft locks here: each writer takes its own draft lock first.
 * `claiming` checks a new profile's effect on reserved files. Pass the proposed
 * reference ids or plan.files for the reverse check (null slug for unassigned).
 */
export async function interruptedSave(studioDir, slug, except = new Set(), reopening = false, claiming = false, refs = []) {
  const destinations = referenceIds(refs);
  for await (const draft of committingDrafts(studioDir, except)) {
    const id = draft.id;
    const incumbent = draft.commit.slug;
    if (incumbent === slug) {
      // The generator can resume an ordinary append. An initial create or a
      // promotion is recovered only through its own draft or Studio history.
      if (reopening && draft.kind === 'extend' && !draft.target?.promote) continue;
      return id;
    }
    // A profile may be missing until the very last step of a stopped create.
    // Check both directions using the same longest-match ownership as the roster.
    const reserved = referenceIds(draft.commit.files);
    const roster = [incumbent, slug];
    if (claiming && slug && reserved.some((ref) => refOwner(ref, roster) === slug)) return id;
    if (destinations.some((ref) => reserved.includes(ref)
      || (draft.commit.mode === 'create' && refOwner(ref, roster) === incumbent))) return id;
  }
  return null;
}

async function assertNoReservation(studioDir, slug, files, claiming = false, resume = null) {
  const stopped = await interruptedSave(studioDir, slug, new Set(resume ? [resume] : []), false, claiming, files);
  if (stopped) throw fail(409, `Finish saving the references in draft ${stopped} before changing ${slug}.`);
}

// The standalone CLI cannot rename an unsavable character later. Check the
// same seven potential ids as assertNameFree, even before creating its draft.
export async function assertNewReferencesFree(studioDir, slug) {
  const ids = Array.from({ length: MAX_REFS }, (_, i) => slug + '-' + String(i + 1).padStart(2, '0'));
  await assertNoReservation(studioDir, slug, ids, true);
}

export async function assertCliBinding(dirs, dir, draft, body, plan) {
  if (draft.status === 'committed' || body?.kind === 'retrieve') return;
  if (draft.target?.promote) throw fail(409, 'Finish adding this reference from Studio history.');
  const append = draft.kind === 'extend';
  if (plan) {
    const resume = draft.status === 'committing' && draft.commit?.slug === plan.slug ? draft.id : null;
    const sources = draft.target?.existingRefs ?? [];
    await assertNoReservation(dirs.studioDir, plan.slug, [...sources, ...plan.files], !append, resume);
  } else if (!append) {
    await assertNewReferencesFree(dirs.studioDir, characterSlug(draft.brief.name));
  }
  // The CLI still supports extension drafts that predate Studio registration.
  // They must nevertheless respect destinations already reserved on disk.
  if (append && draft.target?.revision === undefined) {
    if (body) {
      const firstLook = body.kind === 'views' && !draft.target.existingRefs?.length;
      const inventory = firstLook ? await readBinding(dirs, draft.target.slug) : await appendInventory(dirs, draft.target.slug);
      if (firstLook) {
        if (inventory.refs.length || body.heroId !== draft.selection.hero) throw changed();
        for (const id of [body.heroId, ...draft.selection.views]) await checkImage(dir, draft.images.find((i) => i.id === id));
      }
      await inventory.assertAppendable(projectedCount(draft, body), (files) =>
        assertNoReservation(dirs.studioDir, draft.target.slug, [...inventory.refs.map((r) => r.file), ...files]));
    }
    return;
  }
  await assertBinding(dirs, dir, draft, body);
}
