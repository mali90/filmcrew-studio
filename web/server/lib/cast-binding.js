// Only the draft service saves the manifest. These helpers place verified
// local copies and update character preferences while it holds the locks.
import crypto from 'node:crypto';
import path from 'node:path';
import { MAX_DRAFT_IMAGES, occupiedImageIds, writeExclusive } from '../../../src/lib/cast-draft.js';
import { writeCharacterMeta } from '../../../src/lib/cast-commit.js';

export { assertBinding, characterMeta, readBinding } from '../../../src/lib/cast-binding.js';

const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const fail = (status, message) => Object.assign(new Error(message), { status, statusCode: status });
const changed = () => fail(409, 'The drawing source or draft folder changed. Reopen the draft and check the pictures.');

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

/** Write one validated local image exclusively while the service holds the draft's writer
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

export async function cacheReferences(dir, draft, binding) {
  let current = draft;
  let hero = null;
  for (const ref of binding.refs) {
    const bytes = await ref.read();
    if (sha(bytes) !== ref.sha256) throw changed();
    const copy = await addLocalImage(dir, current, {
      bytes, ext: path.extname(ref.file).toLowerCase(), role: 'existing', origin: ref.file, view: ref.view,
    });
    current = copy.draft;
    if (ref.file === binding.target.heroRef) hero = copy.image.id;
  }
  return { ...current, selection: { ...current.selection, hero } };
}

/** The service calls this under the same studio-wide lock as appending and deleting. */
export async function rememberBinding(dirs, draft) {
  if (draft.kind !== 'extend' || draft.target.promote) return;
  const hero = draft.images.find((img) => img.id === draft.selection.hero);
  const { slug, name } = draft.target;
  return writeCharacterMeta(path.join(dirs.studioDir, 'characters'), {
    slug, name, style: draft.brief.style, imageModel: draft.model, brief: draft.brief,
    hero: hero?.role === 'existing' ? hero.provenance.origin : null,
    draftIds: [draft.id],
  });
}
