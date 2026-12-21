// Typed facade over the image-model registry (src/lib/image-models.js) for the browser bundle — the
// same arrangement as render-models.ts: the registry is plain ESM with ZERO imports and no env reads,
// so importing it drags neither config.js nor node builtins into the bundle. This file adds types and
// lookups and holds no data of its own (web/ui/src/lib/image-models.registry.test.ts reads both).
//
// Prices are NOT here, and must not be: the UI learns what an image costs only from the server
// (GET /api/cast/image-models for the list, POST …/estimate for an order), so there is never a second
// rate that could disagree with the one the person is charged by.
import {
  DEFAULT_IMAGE_MODEL as REGISTRY_DEFAULT,
  IMAGE_MODEL_IDS as REGISTRY_IDS,
  IMAGE_PROVIDERS as REGISTRY_PROVIDERS,
  IMAGE_PROVIDER_LABELS as REGISTRY_PROVIDER_LABELS,
  imageCapsFor as registryCapsFor,
  normalizeImageModel as registryNormalize,
  shapeFor as registryShapeFor,
} from '../../src/lib/image-models.js';
import type { ImageShape } from './api-types';

export type ImageProvider = 'fal' | 'segmind';
/** The endpoint behind a custom model, as GET /api/cast/image-models reports it (`custom`). */
export interface CustomImageModel { family: string | null; t2i: string | null; edit: string | null }

// The registry is untyped JS; describe here only what the UI actually reads.
const capsFor = registryCapsFor as unknown as (id: string, opts: { custom?: CustomImageModel | null }) => { label: string };

/** Image providers, in the order the UI offers them. */
export const IMAGE_PROVIDERS = REGISTRY_PROVIDERS as ImageProvider[];
/** How each provider is named in copy. */
export const IMAGE_PROVIDER_LABELS = REGISTRY_PROVIDER_LABELS as Record<ImageProvider, string>;
/** Every runnable `<model>@<provider>` id, in registry order. */
export const IMAGE_MODEL_IDS = REGISTRY_IDS as string[];
/** The registry's own default — the server may name another (an .env override, or the only key set). */
export const DEFAULT_IMAGE_MODEL: string = REGISTRY_DEFAULT;

/** Validate an id, or throw with the accepted list: an unknown id never becomes a sibling model. */
export const normalizeImageModel = registryNormalize as (id: string) => { id: string; model: string; provider: ImageProvider };
/** The bare model id behind a compound `<model>@<provider>` id. */
export const modelOf = (id: string): string => normalizeImageModel(id).model;
/** The provider a compound id names. */
export const providerOf = (id: string): ImageProvider => normalizeImageModel(id).provider;
/** The compound id for a (model, provider) pair; throws when that model does not run there. Unlike
 *  backendIdFor it never falls back to another provider: that is another price, so it is the
 *  caller's decision to make and to say. */
export const imageModelId = (model: string, provider: string): string => normalizeImageModel(`${model}@${provider}`).id;

/**
 * Display name of the model behind an id. A custom model is named after its endpoint, which lives in
 * the person's .env and not in the registry: pass the server's `custom` for one, or this throws (as it
 * does for an unknown id).
 */
export const imageModelLabel = (id: string, custom?: CustomImageModel | null): string => capsFor(id, { custom }).label;

/** The output shape of a view. Throws on an unknown view: a wrong shape is a paid image, wrongly framed. */
export const shapeFor = registryShapeFor as (view: string) => ImageShape;
