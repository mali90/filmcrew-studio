// A read-only projection of a character's actual pictures. The caller owns every
// writer lock on a destructive path and supplies the same folded drafts as a GET.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { draftImagePath, isUsable } from '../../../src/lib/cast-draft.js';
import { readBinding } from './cast-binding.js';

export const digest = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
export const belongs = (d, slug) => d.kind === 'extend'
  ? d.target?.slug === slug && (!d.commit || d.commit.slug === slug)
  : (d.status === 'committed' || d.status === 'committing') && d.commit?.slug === slug;

const damaged = () => Object.assign(new Error('This character’s Studio history changed or cannot be read. Check the files and try again.'), { statusCode: 409 });

// Destructive confirmations cover the profile, the history file and the image
// sidecars too. Never follow a link to hash a different project's files.
async function identity(file) {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile()) throw damaged();
    return [stat.dev, stat.ino, stat.birthtimeMs, digest(await fs.readFile(file))];
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw damaged();
  }
}

export async function imageHash(dir, image) {
  // Older local uploads have a file but no status. Use the same eligibility
  // as the commit engine and the draft media URLs.
  if (!isUsable(image) || image.role === 'existing') return null;
  let file;
  try { file = await draftImagePath(dir, image.file); } catch (e) {
    if (e.notInDraft || e.code === 'ENOENT') return null;
    throw damaged();
  }
  return digest(await fs.readFile(file));
}

/** Exclude empty slots, provider failures, cached originals of existing references
 * and private promotion transactions. All originals and prepared copies count. */
export async function historyScope(entries, refs) {
  const present = refs && new Set(refs.map((r) => r.sha256));
  const used = {};
  const hashes = new Map();
  const receipts = [];
  const drafts = [];
  let generated = 0;
  let uploads = 0;
  let unused = 0;
  for (const { draft, dir } of entries) {
    if (draft.target?.promote) continue;
    const pictures = new Map();
    const saved = new Set(draft.commit?.files.map((f) => f.imageId));
    const ids = [];
    for (const image of draft.images) {
      if (image.status === 'abandoned' && image.provenance?.requestId) {
        receipts.push([draft.id, image.id, image.provenance.provider, image.provenance.requestId]);
      }
      const hash = await imageHash(dir, image);
      if (!hash) continue;
      pictures.set(image.id, hash);
      if (image.provenance?.source === 'upload' || image.role === 'upload') uploads++;
      else generated++;
      if (present ? present.has(hash) : saved.has(image.id)) ids.push(image.id);
      else unused++;
    }
    hashes.set(draft.id, pictures);
    used[draft.id] = ids;
    drafts.push({ id: draft.id, images: pictures.size, references: ids.length });
  }
  const scope = { drafts, draftImages: uploads + generated, unused };
  return { hashes, scope, generated, uploads, used, receipts };
}

export async function historySnapshot(dirs, slug, entries) {
  const binding = await readBinding(dirs, slug);
  const { hashes, scope, generated, uploads, used, receipts } = await historyScope(entries, binding.refs);
  const sidecars = [];
  for (const r of binding.refs) {
    const file = path.join(dirs.refsDir, r.file);
    sidecars.push(await identity(file.slice(0, -path.extname(file).length) + '.txt'));
  }
  const version = digest(JSON.stringify([
    binding.revision, sidecars, receipts, await identity(path.join(dirs.profilesDir, slug + '.md')),
    await identity(path.join(dirs.studioDir, 'characters', slug + '.json')),
    entries.map(({ draft: d }) => [d.id, d.status, d.updatedAt, d.selection, d.brief, d.model,
      d.batches.map((b) => [b.id, b.state]), [...(hashes.get(d.id) ?? [])]]),
  ]));
  const pending = entries.find(({ draft: d }) => d.target?.promote && d.status === 'committing');
  const receipt = pending?.draft.target.promote;
  const summary = {
    version, refs: binding.refs.map((r) => r.file), generated, uploads, used, unused: scope.unused, draftImages: scope.draftImages,
    ...(receipts.length && { recoverable: receipts.length }),
    ...(receipt && { resume: { draftId: receipt.draftId, imageId: receipt.imageId } }),
  };
  return { summary, binding, hashes, pending };
}
