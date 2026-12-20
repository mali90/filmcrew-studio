// Only the draft service saves the manifest. These helpers place verified
// local copies and update character preferences while it holds the locks.
import crypto from 'node:crypto';
import path from 'node:path';
import { addLocalImage } from '../../../src/lib/cast-binding.js';
import { writeCharacterMeta } from '../../../src/lib/cast-commit.js';

export { addLocalImage };
export { assertBinding, characterMeta, readBinding } from '../../../src/lib/cast-binding.js';

const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const fail = (status, message) => Object.assign(new Error(message), { status, statusCode: status });
const changed = () => fail(409, 'The drawing source or draft folder changed. Reopen the draft and check the pictures.');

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
