// The Save step shows the file names a save will write. The engine gives them (cast-commit.js), so both
// halves are held to it here: the slug to characterSlug, and the whole list to what planCommit really plans
// for the same draft on disk.
//
// SPEC (A3-7, ux-spec §3.5): <slug>-01 is the chosen look, then the views in the order of the set; each
// keeps its source's extension; an image that names no view is the front only in the first place.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CastImage } from '../../../shared/api-types';
import { characterSlug, planCommit } from '../../../../src/lib/cast-commit.js';
import { makeCastDraft, makeCastImage } from '../test/fixtures';
import { slugOf } from './character-name';
import { savedImages } from './character-slug';

const tmp: string[] = [];
afterEach(() => { for (const dir of tmp.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

describe('slugOf', () => {
  it.each(['Bea', ' Bea ', 'Old Keeper', 'Dr. No-Name_2', 'r2.d2', '7 of 9', 'A--b', 'x.', `${'long '.repeat(12)}one`])('%j is the slug the engine saves under', (name) => {
    expect(slugOf(name)).toBe(characterSlug(name));
  });
});

describe('savedImages', () => {
  /** A draft image with a file behind it; the address is the server's, which ends in that file's name. */
  const image = (id: string, ext: string, over: Partial<CastImage> = {}) => ({
    ...makeCastImage({ id, url: `/api/media/studio/drafts/d/images/${id}.${ext}`, ...over }), file: `images/${id}.${ext}`,
  });

  it('lists the very files a save plans, in its order', async () => {
    const draft = makeCastDraft({
      brief: { name: 'Old Keeper', description: 'd', look: '', style: 'anime' },
      images: [
        image('i001', 'png'), image('i002', 'jpeg'),
        image('i003', 'png', { role: 'view', view: 'three-quarter' }), image('i004', 'webp', { role: 'view', view: 'full-body' }),
        image('i005', 'png', { role: 'view', view: 'custom' }), image('i006', 'png', { role: 'look' }),
      ],
      selection: { hero: 'i002', views: ['i004', 'i003', 'i005', 'i006'], descriptions: {} }, // not the order they were drawn in
    });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'saved-images-'));
    tmp.push(root);
    const at = (name: string) => { const dir = path.join(root, name); fs.mkdirSync(dir, { recursive: true }); return dir; };
    const draftDir = at('drafts/d');
    at('drafts/d/images');
    for (const { file } of draft.images as ReturnType<typeof image>[]) fs.writeFileSync(path.join(draftDir, file), file);
    const plan = await planCommit({ draft, draftDir, refsDir: at('refs'), profilesDir: at('profiles') });
    const planned = plan.files.map((f: { imageId: string; view: string | null; to: string }) => [f.imageId, f.view, path.basename(f.to)]);

    expect(savedImages(draft, ' Old Keeper ').map((s) => [s.image.id, s.view, s.file])).toEqual(planned);
    expect(planned).toEqual([
      ['i002', 'front', 'old-keeper-01.jpeg'], ['i004', 'full-body', 'old-keeper-02.webp'], ['i003', 'three-quarter', 'old-keeper-03.png'],
      ['i005', 'custom', 'old-keeper-04.png'], ['i006', null, 'old-keeper-05.png'],
    ]);
  });

  it('nothing is saved without a chosen look, and an image the draft does not list is not shown', () => {
    expect(savedImages(makeCastDraft({ selection: { hero: null, views: ['i001'], descriptions: {} } }), 'Bea')).toEqual([]);
    expect(savedImages(makeCastDraft({ selection: { hero: 'i001', views: ['i099'], descriptions: {} } }), 'Bea').map((s) => s.file)).toEqual(['bea-01.png']);
  });
});
