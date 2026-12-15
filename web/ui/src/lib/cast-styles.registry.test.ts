// Drift guard for web/shared/cast-styles.ts: the style tiles, the view slots and the blank profile
// are the engine's (src/lib/cast-prompts.js — the words every image and profile is generated from),
// never a copy in TypeScript.
//
// SPEC (A3-1):
//   · eight presets, each {id, label, blurb, caution, cautionSeedance?, recommended} equal to the engine's
//   · exactly '3d-animated' is recommended — the marker is data, so a later comparison can move it
//   · DEFAULT_VIEWS = front, three-quarter, profile, full-body (the first four in send order: Kling uses
//     only four per character, the front as the face); EXTRA_VIEWS = the rest
//   · profileTemplate is the engine's text under Wren's headings, with no "Appearance" or "Wardrobe"
//     section (the look comes from the reference images)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as engine from '../../../../src/lib/cast-prompts.js';
import { DEFAULT_VIEWS, EXTRA_VIEWS, STYLE_PRESETS, VIEWS, profileTemplate, styleById, styleOfPrompt } from '../../../shared/cast-styles';

type EnginePreset = { id: string; label: string; blurb: string; caution: string | null; cautionSeedance?: string; recommended: boolean };
const PRESETS = engine.STYLE_PRESETS as readonly EnginePreset[];
const ENGINE_VIEWS = engine.VIEWS as readonly { id: string; label: string; hint: string }[];
const codeOf = (file: string) => fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), file), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

describe('web/shared/cast-styles — the engine is the only style table', () => {
  it('the eight presets are the engine\'s, field for field', () => {
    expect(STYLE_PRESETS).toHaveLength(8);
    expect(STYLE_PRESETS.map((s) => s.id)).toEqual(PRESETS.map((s) => s.id));
    for (const p of PRESETS) {
      const s = styleById(p.id);
      expect(s).toMatchObject({ id: p.id, label: p.label, blurb: p.blurb, caution: p.caution, recommended: p.recommended });
      expect(s.cautionSeedance ?? null).toBe(p.cautionSeedance ?? null);
    }
    expect(() => styleById('watercolour')).toThrow(/unknown art style/i);
  });

  it('exactly one style is recommended, and it is 3D animated', () => {
    expect(STYLE_PRESETS.filter((s) => s.recommended).map((s) => s.id)).toEqual(['3d-animated']);
  });

  it('the views are the engine\'s, the default four in send order, the rest extra', () => {
    expect(VIEWS.map(({ id, label, hint }) => ({ id, label, hint })))
      .toEqual(ENGINE_VIEWS.map(({ id, label, hint }) => ({ id, label, hint })));
    expect(DEFAULT_VIEWS).toEqual(['front', 'three-quarter', 'profile', 'full-body']);
    expect(DEFAULT_VIEWS).toEqual(ENGINE_VIEWS.slice(0, 4).map((v) => v.id));
    expect(EXTRA_VIEWS).toEqual(ENGINE_VIEWS.slice(4).map((v) => v.id));
  });

  it('the blank profile is the engine\'s template under Wren\'s headings, with no appearance section', () => {
    for (const name of ['Bea', '']) expect(profileTemplate(name)).toBe(engine.profileTemplate(name));
    const text = profileTemplate('Bea');
    expect(text).toMatch(/^# Bea$/m);
    for (const heading of ['## Personality & voice', '## Behaviour & running gags', '## World & style', "## Do / Don't"]) {
      expect(text).toContain(heading);
    }
    expect(text).not.toMatch(/appearance|wardrobe/i);
  });

  it('the style of every prompt the engine writes can be read back out of it', () => {
    const brief = { description: 'A night-shift baker', look: 'silver hair' };
    for (const p of PRESETS) {
      const style = engine.styleById(p.id);
      for (const prompt of [
        engine.heroPrompt({ brief, style }), engine.variationPrompt({ brief, style }), engine.restylePrompt({ brief, style }),
        engine.viewPrompt({ brief, style, view: 'profile' }), engine.editPrompt({ brief, style, instruction: 'add a hat' }),
      ]) expect(styleOfPrompt(prompt)?.id, prompt.slice(0, 60)).toBe(p.id);
    }
    expect(styleOfPrompt(engine.editPrompt({ brief, instruction: 'make it look like 3D animated' }))).toBeNull();
  });

  it('the facade restates no style or view copy', () => {
    const code = codeOf('../../../shared/cast-styles.ts');
    expect(code).toMatch(/from '\.\.\/\.\.\/src\/lib\/cast-prompts\.js'/);
    for (const p of PRESETS) {
      for (const text of [p.label, p.blurb, p.caution, p.cautionSeedance]) {
        if (text) expect(code, `the facade hand-writes "${text.slice(0, 40)}"`).not.toContain(text);
      }
    }
    for (const v of ENGINE_VIEWS) expect(code).not.toContain(`'${v.hint}'`);
  });
});
