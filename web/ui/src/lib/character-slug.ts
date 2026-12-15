// What a save will call the files it writes, shown before it writes them (ux-spec §3.5). The names are the
// engine's to give (planCommit in src/lib/cast-commit.js, which reads the disk and so cannot enter the
// bundle): character-slug.test.ts holds this to what it really plans.
import type { CastDraft, CastImage, CastViewId } from '../../../shared/api-types';
import { slugOf } from './character-name';

export interface SavedImage {
  image: CastImage;
  /** What it shows; the chosen look is the front. Null for an image that names no view. */
  view: CastViewId | null;
  /** "bea-01.png" */
  file: string;
}

const twoDigits = (n: number) => String(n).padStart(2, '0');
/** A copy keeps its source's extension, in lower case. The address ends in the source's file name. */
const extensionOf = (image: CastImage) => /\.[a-z]+$/i.exec(image.url ?? '')?.[0].toLowerCase() ?? '';

/** The images a save of this draft copies, in send order: the chosen look as the face, then the views. */
export function savedImages(draft: Pick<CastDraft, 'images' | 'selection'>, name: string): SavedImage[] {
  const { hero, views } = draft.selection;
  if (!hero) return [];
  return [hero, ...views]
    .flatMap((id) => draft.images.find((i) => i.id === id) ?? [])
    .map((image, k) => ({
      image,
      view: image.view ?? (k === 0 ? 'front' : null),
      file: `${slugOf(name)}-${twoDigits(k + 1)}${extensionOf(image)}`,
    }));
}
