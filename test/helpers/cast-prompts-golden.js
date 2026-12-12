// The case matrix that freezes what src/lib/cast-prompts.js sends to the image models and the LLM.
//
// Why this exists: every image a user pays for is generated from one of these strings, and the
// character's consistency across views depends on the identity and style being restated the same
// way every time. A moved word changes what is drawn — so the builders' output is pinned byte for
// byte, exactly like test/fixtures/prompt-golden.json pins the render prompts.
//
// The brief below is an ORIGINAL sample character written for this fixture. Nothing under profiles/,
// elements/references/, voices/ or elements/studio/ may ever be referenced here.
//
// Regenerate the fixture (deliberate prompt changes only — never to "fix" a red gate):
//     node test/helpers/cast-prompts-golden.js --write
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT } from './fixtures.js';

export const FIXTURE_PATH = path.join(ROOT, 'test/fixtures/cast-prompts-golden.json');

export const BRIEF = Object.freeze({
  name: 'Bea',
  description: 'A night-shift baker who sings to her dough and names every loaf',
  look: 'short silver hair, round glasses, flour-dusted yellow apron',
});

export const PRESET_IDS = Object.freeze(['3d-animated', 'realistic', 'chibi', 'anime', '2d-cartoon', 'claymation', 'storybook', 'comic']);
export const VIEW_IDS = Object.freeze(['front', 'three-quarter', 'profile', 'full-body', 'expression', 'back', 'custom']);

/** Extra inputs two of the views take (ux-spec 3.3): an expression, and free text for a custom slot. */
export const VIEW_EXTRAS = Object.freeze({
  expression: { expression: 'laughing so hard she cries' },
  custom: { text: 'holding a fresh loaf up to the camera' },
});

/**
 * Every case as pure DATA (no closures), so the writer and the test build identical inputs.
 * `style` is a preset id, resolved through styleById by runCase.
 * @returns {{name:string, builder:string, style?:string, args:object}[]}
 */
export function goldenCases() {
  const cases = [];
  for (const style of PRESET_IDS) cases.push({ name: `hero/${style}`, builder: 'heroPrompt', style, args: { brief: BRIEF } });
  for (const style of ['3d-animated', 'anime']) {
    for (const view of VIEW_IDS) {
      cases.push({ name: `view/${view}/${style}`, builder: 'viewPrompt', style, args: { brief: BRIEF, view, ...(VIEW_EXTRAS[view] ?? {}) } });
    }
  }
  cases.push(
    { name: 'edit/with-brief', builder: 'editPrompt', style: '3d-animated', args: { instruction: 'make the apron blue', brief: BRIEF } },
    { name: 'edit/bare', builder: 'editPrompt', args: { instruction: 'remove the glasses' } },
    { name: 'variation/3d-animated', builder: 'variationPrompt', style: '3d-animated', args: { brief: BRIEF } },
    { name: 'restyle/anime', builder: 'restylePrompt', style: 'anime', args: { brief: BRIEF } },
    { name: 'clean-front/with-brief', builder: 'cleanFrontPrompt', args: { brief: BRIEF } },
    { name: 'clean-front/bare', builder: 'cleanFrontPrompt', args: {} },
    { name: 'sidecar/hero', builder: 'sidecarLine', args: { name: 'Bea', view: 'front' } },
    { name: 'sidecar/described', builder: 'sidecarLine', args: { name: 'Bea', view: 'full-body', description: 'Bea, head to toe,\nsame apron' } },
    { name: 'profile-prompt/3d-animated', builder: 'profilePrompt', style: '3d-animated', args: { brief: BRIEF } },
    { name: 'profile-template', builder: 'profileTemplate', args: { name: 'Bea' } },
  );
  for (const style of PRESET_IDS) cases.push({ name: `profile-footer/${style}`, builder: 'profileStyleFooter', style, args: {} });
  return cases;
}

/** Run one case against the cast-prompts module; always returns the builder's string. */
export function runCase(c, mod) {
  const style = c.style ? mod.styleById(c.style) : undefined;
  if (c.builder === 'profileStyleFooter') return mod.profileStyleFooter(style);
  if (c.builder === 'profileTemplate') return mod.profileTemplate(c.args.name);
  return mod[c.builder](style ? { ...c.args, style } : { ...c.args });
}

/** Build the whole fixture object (case name → string). */
export function buildFixture(mod) {
  const out = {};
  for (const c of goldenCases()) out[c.name] = runCase(c, mod);
  return out;
}

/** Read the checked-in fixture. Throws a pointed message when it is missing. */
export function readFixture() {
  if (!fs.existsSync(FIXTURE_PATH)) {
    throw new Error(`missing ${path.relative(ROOT, FIXTURE_PATH)} — generate it with: node test/helpers/cast-prompts-golden.js --write`);
  }
  return JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));
}

// ── `--write` regeneration hook (the TEST never writes) ─────────────────────────────────────────
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv.includes('--write')) {
    console.error('usage: node test/helpers/cast-prompts-golden.js --write   # regenerate test/fixtures/cast-prompts-golden.json');
    process.exit(2);
  }
  const mod = await import('../../src/lib/cast-prompts.js');
  const fixture = buildFixture(mod);
  fs.mkdirSync(path.dirname(FIXTURE_PATH), { recursive: true });
  fs.writeFileSync(FIXTURE_PATH, `${JSON.stringify(fixture, null, 2)}\n`);
  console.error(`wrote ${path.relative(ROOT, FIXTURE_PATH)} — ${Object.keys(fixture).length} case(s)`);
}
