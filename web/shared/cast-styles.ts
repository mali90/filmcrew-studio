// Typed facade over the cast creator's prompt presets (src/lib/cast-prompts.js) for the browser bundle
// — the same arrangement as render-models.ts: plain ESM with ZERO imports and no env reads. The style
// tiles, the view slots and the blank profile are the words the engine generates from, read here and
// never restated (web/ui/src/lib/cast-styles.registry.test.ts reads both).
import {
  STYLE_PRESETS as ENGINE_PRESETS,
  VIEWS as ENGINE_VIEWS,
  chosenStyle as engineChosenStyle,
  profileTemplate as engineProfileTemplate,
  styleById as engineStyleById,
  viewTextOfPrompt as engineViewTextOfPrompt,
} from '../../src/lib/cast-prompts.js';
import type { CastImage, CastViewId } from './api-types';

// The engine is untyped JS; describe here only the fields the UI reads (the prompt fragments a preset
// and a view also carry are for the image model, not for the page).
export interface StylePreset {
  id: string;
  label: string;
  blurb: string;
  caution: string | null;
  /** Shown instead of `caution` when the default render backend is a Seedance backend. */
  cautionSeedance?: string;
  /** Data, so the side-by-side comparison can move the "Recommended" marker without a UI change. */
  recommended: boolean;
}
export interface ViewInfo { id: CastViewId; label: string; hint: string }

/** Every art style, in the order the picker shows them. */
export const STYLE_PRESETS = ENGINE_PRESETS as unknown as StylePreset[];
/** The preset for an id. Throws on anything else. */
export const styleById = engineStyleById as (id: string) => StylePreset;

/** The style recorded when this picture is saved as the character's face. */
export const chosenStyle = engineChosenStyle as (face: CastImage | undefined, fallback: string | null) => string | null;

/** The style an image was asked for in, read back from its prompt (each one carries its preset's own
 *  fragment, word for word): a draft keeps only the style its NEXT images get. Null when it names none. */
export const styleOfPrompt = (prompt: string): StylePreset | null =>
  STYLE_PRESETS.find((_, i) => prompt.includes((ENGINE_PRESETS as unknown as { fragment: string }[])[i]!.fragment)) ?? null;

/** The words a custom view was asked for in, read back from its prompt. Null when it is not a view's. */
export const viewTextOfPrompt = engineViewTextOfPrompt as (prompt: string) => string | null;

/** Every view, in send order. */
export const VIEWS = ENGINE_VIEWS as unknown as ViewInfo[];

/** How many references of one character Kling sends: the front as the face, then up to three more. */
const KLING_VIEWS = 4;
/** The views a new character starts with — exactly the ones every model can use, in send order. */
export const DEFAULT_VIEWS: CastViewId[] = VIEWS.slice(0, KLING_VIEWS).map((v) => v.id);
/** The views a person can add beyond those. */
export const EXTRA_VIEWS: CastViewId[] = VIEWS.slice(KLING_VIEWS).map((v) => v.id);

/** The blank profile ("Insert template") — the same text a save writes when nothing was drafted. */
export const profileTemplate = engineProfileTemplate as (name: string) => string;
