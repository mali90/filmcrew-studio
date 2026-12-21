// Drift guard for web/shared/image-models.ts, the way CreateHero.registry.test.tsx guards
// render-models.ts: every fact the creator shows about an image model must BE the registry's
// (src/lib/image-models.js, read here directly — the module the server and the engine read).
//
// SPEC (A3-1):
//   · IMAGE_PROVIDERS, IMAGE_PROVIDER_LABELS, IMAGE_MODEL_IDS, DEFAULT_IMAGE_MODEL equal the registry's
//   · normalizeImageModel / modelOf / providerOf / imageModelId / imageModelLabel / shapeFor agree with
//     it for every id and every view, and refuse what it refuses (an unknown id never becomes a sibling)
//   · the facade declares NO model data: its code (comments aside) names no model, label, provider
//     label or endpoint — a hand-kept copy would go stale with the next model
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as registry from '../../../../src/lib/image-models.js';
import { VIEWS } from '../../../../src/lib/cast-prompts.js';
import {
  DEFAULT_IMAGE_MODEL, IMAGE_MODEL_IDS, IMAGE_PROVIDERS, IMAGE_PROVIDER_LABELS,
  imageModelId, imageModelLabel, modelOf, normalizeImageModel, providerOf, shapeFor,
} from '../../../shared/image-models';

type Entry = { label: string; providers: Record<string, { t2i: string; edit: string }> };
const MODELS = registry.IMAGE_MODELS as unknown as Record<string, Entry>;
const VIEW_IDS = ['hero', ...(VIEWS as readonly { id: string }[]).map((v) => v.id)];
/** The facade's code without comments: prose may name a model, code may not. */
const codeOf = (file: string) => fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), file), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

describe('web/shared/image-models — the registry is the only model table', () => {
  it('lists exactly the registry providers, labels, ids and default', () => {
    expect(IMAGE_PROVIDERS).toEqual(registry.IMAGE_PROVIDERS);
    expect(IMAGE_PROVIDER_LABELS).toEqual(registry.IMAGE_PROVIDER_LABELS);
    expect(IMAGE_MODEL_IDS).toEqual(registry.IMAGE_MODEL_IDS);
    expect(IMAGE_MODEL_IDS.length).toBeGreaterThan(0);
    expect(DEFAULT_IMAGE_MODEL).toBe(registry.DEFAULT_IMAGE_MODEL);
  });

  it('every id resolves to the registry\'s model, provider and label, and rebuilds from its parts', () => {
    for (const id of registry.IMAGE_MODEL_IDS as string[]) {
      const expected = registry.normalizeImageModel(id);
      expect(normalizeImageModel(id)).toEqual(expected);
      expect(modelOf(id)).toBe(expected.model);
      expect(providerOf(id)).toBe(expected.provider);
      expect(imageModelId(expected.model, expected.provider)).toBe(id);
      expect(imageModelLabel(id)).toBe(MODELS[expected.model]!.label);
    }
  });

  it('an unknown or inherited id is refused, never mapped to a sibling model', () => {
    for (const bad of ['bogus@fal', 'gpt-image-2.6-sunburst', 'gpt-image-2.6-sunburst@nowhere', '__proto__@fal', 'constructor@segmind', '']) {
      expect(() => normalizeImageModel(bad), bad).toThrow(/unknown image model/i);
      expect(() => imageModelLabel(bad), bad).toThrow();
    }
  });

  it('a custom model is named after its endpoint, which only the server knows', () => {
    const custom = { family: 'gpt-image', t2i: 'studio/portrait-xl', edit: null };
    expect(imageModelLabel('custom@fal', custom)).toBe(registry.imageCapsFor('custom@fal', { custom } as never).label);
    expect(imageModelLabel('custom@fal', custom)).toContain('studio/portrait-xl');
    expect(() => imageModelLabel('custom@fal'), 'without it there is no name to show').toThrow(/IMAGE_CUSTOM_FAMILY/);
  });

  it('every view has the registry\'s shape (full body and back are portrait), and an unknown view throws', () => {
    for (const view of VIEW_IDS) expect(shapeFor(view), view).toBe(registry.shapeFor(view));
    expect(shapeFor('full-body')).toBe('portrait');
    expect(shapeFor('back')).toBe('portrait');
    expect(() => shapeFor('sideways')).toThrow();
  });

  it('the facade reads the registry and declares no model data of its own', () => {
    const code = codeOf('../../../shared/image-models.ts');
    expect(code).toMatch(/from '\.\.\/\.\.\/src\/lib\/image-models\.js'/);
    const facts = new Set<string>();
    for (const [model, entry] of Object.entries(MODELS)) {
      facts.add(model);
      facts.add(entry.label);
      for (const p of Object.values(entry.providers)) { facts.add(p.t2i); facts.add(p.edit); }
    }
    for (const label of Object.values(registry.IMAGE_PROVIDER_LABELS)) facts.add(label);
    for (const fact of facts) expect(code, `the facade hand-writes "${fact}"`).not.toContain(fact);
    expect(code, 'no price is restated in the UI: prices come from GET /api/cast/image-models and POST …/estimate').not.toMatch(/0\.0\d/);
  });
});
