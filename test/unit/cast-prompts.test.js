// src/lib/cast-prompts.js — the words every cast image and profile draft is generated from.
//
// What is pinned here, and why:
//   * The eight style presets carry the ux-spec §4 copy VERBATIM (label, descriptor, caution) — the
//     literals below are copied from that table, so a reworded caution fails here first.
//   * Style fragments speak in CRAFT terms only. No studio, franchise, brand or artist name may
//     appear anywhere a prompt can reach: it invites refusals, likeness trouble and a look we cannot
//     promise. The denylist runs over every fragment, every UI string and every prompt in the golden
//     matrix.
//   * Every view prompt restates the identity (description + look) AND the style. Each view is drawn
//     from the hero alone, so a prompt that leaned on "as before" would drift the character.
//   * The profile prompt asks for Wren's headings, keeps hair/face/outfit OUT (the look comes from the
//     images), and never calls LLM work "free".
//
// TDD (red first, leg A1-2): src/lib/cast-prompts.js does not exist yet. The golden fixture
// (test/fixtures/cast-prompts-golden.json) is generated from the builders once they exist:
//     node test/helpers/cast-prompts-golden.js --write
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { armed, pending } from '../helpers/tdd.js';
import { BRIEF, PRESET_IDS, VIEW_IDS, VIEW_EXTRAS, goldenCases, buildFixture, readFixture } from '../helpers/cast-prompts-golden.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SRC = path.join(ROOT, 'src/lib/cast-prompts.js');

const mod = await armed(() => import('../../src/lib/cast-prompts.js'), [
  'STYLE_PRESETS', 'styleById', 'GUARDS', 'VIEWS',
  'heroPrompt', 'viewPrompt', 'viewTextOfPrompt', 'editPrompt', 'variationPrompt', 'restylePrompt', 'cleanFrontPrompt', 'sidecarLine',
  'PROFILE_SYSTEM', 'profilePrompt', 'profileStyleFooter', 'profileTemplate',
]);
const P = pending(mod, 'A1-2: src/lib/cast-prompts.js');
const {
  STYLE_PRESETS, styleById, GUARDS, VIEWS,
  heroPrompt, viewPrompt, viewTextOfPrompt, editPrompt, variationPrompt, restylePrompt, cleanFrontPrompt, sidecarLine,
  PROFILE_SYSTEM, profilePrompt, profileStyleFooter, profileTemplate,
} = mod ?? {};

// ── ux-spec §4, verbatim ────────────────────────────────────────────────────
const UX = [
  { id: '3d-animated', label: '3D animated', blurb: 'Rounded forms, soft studio light, expressive faces', caution: 'Recommended — holds together well across angles and shots.' },
  { id: 'realistic', label: 'Realistic', blurb: 'Photographic skin, light and lens', caution: "Realistic faces are the most likely to be refused — by image filters here and by Seedance's likeness checks later. Describe an original person, never a real one." },
  { id: 'chibi', label: 'Chibi', blurb: 'Big head, small body, playful proportions', caution: 'Oversized heads and tiny features can fail the face check some video models run before binding a voice — fine for narrated or silent parts.' },
  { id: 'anime', label: 'Anime', blurb: 'Clean line art, cel shading, large eyes', caution: 'Anime drifts most between angles — check the profile and three-quarter views closely before saving.' },
  { id: '2d-cartoon', label: '2D cartoon', blurb: 'Bold outlines, flat colour, simple shapes', caution: null },
  { id: 'claymation', label: 'Claymation', blurb: 'Hand-sculpted clay, stop-motion light', caution: null },
  { id: 'storybook', label: 'Storybook', blurb: 'Painterly texture, soft watercolour edges', caution: null },
  { id: 'comic', label: 'Comic', blurb: 'Inked lines, halftone shading, hard shadows', caution: null },
];
const REALISTIC_SEEDANCE = 'Your default video model is Seedance, which checks realistic faces for likeness and refuses often. Expect some renders to be blocked — a stylised look avoids most of this. Describe an original person, never a real one.';

// ── the denylist: studios, franchises, brands and artists ──────────────────
const DENY = [
  'Pixar', 'Disney', 'DreamWorks', 'Ghibli', 'Miyazaki', 'Shinkai', 'Aardman', 'Laika', 'Illumination', 'Marvel',
  'DC Comics', 'Toei', 'Sanrio', 'Nintendo', 'Herge', 'Hergé', 'Tintin', 'Moebius', 'Seuss', 'Beatrix Potter',
  'Tezuka', 'Toriyama', 'Kirby', 'Rockwell', 'Van Gogh', 'Tim Burton', 'Wes Anderson', 'Cartoon Network',
  'Hanna-Barbera', 'Looney Tunes', 'Nickelodeon', 'Spider-Verse', 'Arcane',
  // a few more that style prompts reach for by habit
  'Studio Ghibli', 'Final Fantasy', 'Pokemon', 'Pokémon', 'Sailor Moon', 'Dragon Ball', 'Wallace', 'Gromit',
  'Coraline', 'Simpsons', 'Peanuts', 'Hayao', 'Makoto', 'Akira', 'Unreal Engine', 'Octane', 'Blender', 'ArtStation',
];
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const DENY_RE = DENY.map((t) => [t, new RegExp(`(^|[^\\p{L}\\p{N}])${esc(t)}($|[^\\p{L}\\p{N}])`, 'iu')]);
function assertClean(text, where) {
  for (const [term, re] of DENY_RE) assert.ok(!re.test(text), `${where} names "${term}": ${JSON.stringify(text).slice(0, 200)}`);
}

// ── 1. Purity ───────────────────────────────────────────────────────────────
test('cast-prompts.js has zero imports and reads no env', P, () => {
  const src = fs.readFileSync(SRC, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.ok(!/\bfrom\s+['"]|\bimport\s*[({]|\brequire\s*\(/.test(src), 'no import/require of any kind');
  assert.ok(!/process\s*\.\s*env/.test(src), 'reads no env');
});

// ── 2. The eight presets ────────────────────────────────────────────────────
test('STYLE_PRESETS: eight presets, in order, with the ux-spec label, blurb and caution verbatim', P, () => {
  assert.deepEqual(STYLE_PRESETS.map((s) => s.id), PRESET_IDS);
  assert.equal(STYLE_PRESETS.length, 8);
  for (const [i, ux] of UX.entries()) {
    const s = STYLE_PRESETS[i];
    assert.equal(s.id, ux.id);
    assert.equal(s.label, ux.label, `${ux.id} label`);
    assert.equal(s.blurb, ux.blurb, `${ux.id} blurb`);
    assert.equal(s.caution, ux.caution, `${ux.id} caution`);
  }
  assert.equal(styleById('realistic').cautionSeedance, REALISTIC_SEEDANCE);
});

test('3d-animated is the only recommended preset', P, () => {
  assert.deepEqual(STYLE_PRESETS.filter((s) => s.recommended).map((s) => s.id), ['3d-animated']);
  assert.equal(styleById('3d-animated').recommended, true);
});

test('every preset has a distinct, non-empty craft fragment', P, () => {
  const frags = STYLE_PRESETS.map((s) => s.fragment);
  for (const [i, f] of frags.entries()) assert.ok(typeof f === 'string' && f.trim().length > 20, `${PRESET_IDS[i]} fragment`);
  assert.equal(new Set(frags).size, 8, 'no two presets share a fragment');
});

test('styleById returns the preset and throws on an unknown id, listing the valid ones', P, () => {
  assert.equal(styleById('anime'), STYLE_PRESETS[3]);
  for (const bad of ['', 'pixar', '3D', 'constructor', '__proto__', undefined]) {
    assert.throws(() => styleById(bad), (e) => PRESET_IDS.every((id) => e.message.includes(id)), `rejects ${String(bad)}`);
  }
});

// ── 3. Guards and views ─────────────────────────────────────────────────────
test('GUARDS: original character, one subject, plain background, no text/logos/watermarks, consistent identity', P, () => {
  assert.ok(Array.isArray(GUARDS) && GUARDS.length >= 4);
  const all = GUARDS.join(' ');
  assert.match(all, /original/i);
  assert.match(all, /real person/i);
  assert.match(all, /film|show|game/i);
  assert.match(all, /\bone\b|single/i);
  assert.match(all, /background/i);
  assert.match(all, /\btext\b/i);
  assert.match(all, /logo/i);
  assert.match(all, /watermark/i);
  assert.match(all, /consistent|same/i);
});

test('VIEWS: ordered ids with the ux-spec slot labels and a pose for each', P, () => {
  assert.deepEqual(VIEWS.map((v) => v.id), VIEW_IDS);
  const labels = Object.fromEntries(VIEWS.map((v) => [v.id, v.label]));
  assert.equal(labels.front, 'Front');
  assert.equal(labels['three-quarter'], 'Three-quarter');
  assert.equal(labels.profile, 'Profile');
  assert.equal(labels['full-body'], 'Full body');
  assert.equal(labels.expression, 'Expression');
  assert.equal(labels.back, 'Back');
  assert.ok(labels.custom, 'custom has a label');
  for (const v of VIEWS) assert.ok(typeof v.pose === 'string' && v.pose.length > 0, `${v.id} pose`);
});

// ── 4. Image prompts ────────────────────────────────────────────────────────
test('heroPrompt: identity, style fragment and every guard', P, () => {
  for (const id of PRESET_IDS) {
    const style = styleById(id);
    const p = heroPrompt({ brief: BRIEF, style });
    assert.ok(p.includes(BRIEF.description), `${id}: description`);
    assert.ok(p.includes(BRIEF.look), `${id}: look`);
    assert.ok(p.includes(style.fragment), `${id}: fragment`);
    for (const g of GUARDS) assert.ok(p.includes(g), `${id}: guard "${g}"`);
  }
});

test('EVERY view × EVERY preset restates the identity and the style, and says the reference is the same character', P, () => {
  for (const id of PRESET_IDS) {
    const style = styleById(id);
    for (const view of VIEW_IDS) {
      const p = viewPrompt({ brief: BRIEF, style, view, ...(VIEW_EXTRAS[view] ?? {}) });
      assert.ok(p.includes(BRIEF.description), `${view}/${id}: description`);
      assert.ok(p.includes(BRIEF.look), `${view}/${id}: look`);
      assert.ok(p.includes(style.fragment), `${view}/${id}: style fragment`);
      assert.match(p, /same character/i, `${view}/${id}: the reference image is the same character`);
      for (const g of GUARDS) assert.ok(p.includes(g), `${view}/${id}: guard "${g}"`);
    }
  }
});

test('views differ by pose, and the expression / custom inputs reach the prompt', P, () => {
  const style = styleById('3d-animated');
  const prompts = VIEW_IDS.map((view) => viewPrompt({ brief: BRIEF, style, view, ...(VIEW_EXTRAS[view] ?? {}) }));
  assert.equal(new Set(prompts).size, VIEW_IDS.length, 'one distinct prompt per view');
  assert.ok(viewPrompt({ brief: BRIEF, style, view: 'expression', expression: 'wide-eyed surprise' }).includes('wide-eyed surprise'));
  assert.ok(viewPrompt({ brief: BRIEF, style, view: 'custom', text: 'tying her apron' }).includes('tying her apron'));
  assert.throws(() => viewPrompt({ brief: BRIEF, style, view: 'side' }), 'an unknown view throws');
});

test('the words of a custom view can be read back out of its prompt, whatever they and the brief say; another prompt has none', P, () => {
  for (const words of ['waving', 'laughing. Head back.', 'Look: at the dough', 'ends with a stop.', 'two\nlines']) {
    for (const brief of [BRIEF, { description: 'View: from afar.\nLook: none' }, { look: 'grey bun' }, {}]) {
      assert.equal(viewTextOfPrompt(viewPrompt({ brief, style: '3d-animated', view: 'custom', text: words })), words);
    }
  }
  for (const other of [heroPrompt({ brief: BRIEF, style: '3d-animated' }), 'seeded', '', null, undefined]) assert.equal(viewTextOfPrompt(other), null);
});

test('editPrompt carries the instruction verbatim and keeps everything else the same', P, () => {
  const p = editPrompt({ instruction: '  make the apron blue  ', brief: BRIEF, style: styleById('3d-animated') });
  assert.ok(p.includes('make the apron blue'));
  assert.match(p, /everything else/i);
  const bare = editPrompt({ instruction: 'remove the glasses' });
  assert.ok(bare.includes('remove the glasses'));
  assert.ok(!/undefined|null/.test(bare), 'no placeholder leaks when brief/style are omitted');
});

test('variation and restyle keep the identity; restyle carries the NEW style', P, () => {
  const v = variationPrompt({ brief: BRIEF, style: styleById('claymation') });
  assert.ok(v.includes(BRIEF.description) && v.includes(styleById('claymation').fragment));
  const r = restylePrompt({ brief: BRIEF, style: styleById('anime') });
  assert.ok(r.includes(BRIEF.description), 'identity kept');
  assert.ok(r.includes(styleById('anime').fragment), 'the new style');
  assert.notEqual(r, v);
});

test('cleanFrontPrompt asks for a clean front view, with or without a brief', P, () => {
  assert.match(cleanFrontPrompt({ brief: BRIEF }), /front/i);
  const bare = cleanFrontPrompt({});
  assert.match(bare, /front/i);
  assert.ok(!/undefined|null/.test(bare));
});

test('brief text is trimmed and inserted verbatim; an empty look leaves no placeholder', P, () => {
  const style = styleById('comic');
  const p = heroPrompt({ brief: { name: '  Bea ', description: '  A night-shift baker  ', look: ' silver hair \n' }, style });
  assert.ok(p.includes('A night-shift baker'));
  assert.ok(!p.includes('  A night-shift baker  '), 'trimmed');
  assert.ok(p.includes('silver hair'));
  for (const look of ['', undefined, null]) {
    const q = heroPrompt({ brief: { name: 'Bea', description: 'A baker', look }, style });
    assert.ok(!/undefined|null/.test(q), `look ${JSON.stringify(look)} leaves no placeholder`);
  }
});

test('builders are deterministic and every case yields a non-empty string', P, () => {
  const a = buildFixture(mod);
  const b = buildFixture(mod);
  assert.deepEqual(a, b);
  for (const c of goldenCases()) assert.ok(typeof a[c.name] === 'string' && a[c.name].length > 0, c.name);
});

test('sidecarLine is ONE line (elements.js reads only line 1) and names the character', P, () => {
  for (const args of [
    { name: 'Bea', view: 'front' },
    { name: 'Bea', view: 'full-body', description: 'Bea, head to toe,\nsame apron\r\nand clogs' },
    { name: 'Bea', view: 'expression', description: '' },
  ]) {
    const line = sidecarLine(args);
    assert.ok(!/[\r\n]/.test(line), `no newline in ${JSON.stringify(line)}`);
    assert.ok(line.includes('Bea'));
    assert.equal(line, line.trim());
  }
  const d = sidecarLine({ name: 'Bea', view: 'full-body', description: 'head to toe,\nsame apron' });
  assert.ok(d.includes('head to toe') && d.includes('same apron'), 'both halves of the description survive');
});

// ── 5. The profile prompt ───────────────────────────────────────────────────
const WREN_HEADINGS = ['## Personality & voice', '## Behaviour & running gags', '## World & style', "## Do / Don't"];

test('profilePrompt: the fake-LLM marker, the brief, and Wren\'s five headings', P, () => {
  const p = profilePrompt({ brief: BRIEF, style: styleById('3d-animated') });
  assert.ok(p.includes('# CAST PROFILE DRAFT'), 'the marker the fake LLM (and log readers) key off');
  assert.ok(p.includes(BRIEF.name));
  assert.ok(p.includes(BRIEF.description));
  assert.ok(p.includes(`# ${BRIEF.name}`), 'the level-1 name heading');
  for (const h of WREN_HEADINGS) assert.ok(p.includes(h), h);
});

test('profilePrompt keeps the look out (hair, face, outfit) and says it is drafted from the description only', P, () => {
  const p = profilePrompt({ brief: BRIEF, style: styleById('anime') });
  assert.match(p, /hair/i);
  assert.match(p, /face/i);
  assert.match(p, /outfit/i);
  assert.match(p, /description only/i);
  assert.match(p, /images/i);
});

test('nothing in the profile path calls LLM work "free"', P, () => {
  const texts = [
    PROFILE_SYSTEM,
    profilePrompt({ brief: BRIEF, style: styleById('3d-animated') }),
    profileTemplate('Bea'),
    ...STYLE_PRESETS.map((s) => profileStyleFooter(s)),
  ];
  assert.ok(typeof PROFILE_SYSTEM === 'string' && PROFILE_SYSTEM.length > 0);
  for (const t of texts) assert.ok(!/\bfree\b/i.test(t), `"free" in: ${t.slice(0, 120)}`);
});

test('profileTemplate is the blank Wren-style fallback', P, () => {
  const t = profileTemplate('Bea');
  assert.ok(t.startsWith('# Bea'), 'starts with the name heading');
  for (const h of WREN_HEADINGS) assert.ok(t.includes(h), h);
});

test('profileStyleFooter: one Do/Don\'t consistency line per preset, distinct per style', P, () => {
  const lines = STYLE_PRESETS.map((s) => profileStyleFooter(s));
  for (const l of lines) assert.ok(typeof l === 'string' && l.trim().length > 0);
  assert.equal(new Set(lines).size, 8);
});

// ── 6. The denylist — over everything a prompt or the UI can show ───────────
test('no studio, franchise, brand or artist name in any preset string, guard or view label', P, () => {
  for (const s of STYLE_PRESETS) {
    for (const k of ['label', 'blurb', 'caution', 'cautionSeedance', 'fragment']) {
      if (s[k] != null) assertClean(String(s[k]), `${s.id}.${k}`);
    }
  }
  for (const g of GUARDS) assertClean(g, 'GUARDS');
  for (const v of VIEWS) assertClean(`${v.label} ${v.pose}`, `VIEWS.${v.id}`);
  assertClean(PROFILE_SYSTEM, 'PROFILE_SYSTEM');
});

test('no studio, franchise, brand or artist name in ANY prompt of the golden matrix', P, () => {
  const fixture = buildFixture(mod);
  for (const [name, text] of Object.entries(fixture)) assertClean(text, name);
});

test('the denylist matcher itself works (a canary for the canary)', () => {
  assert.throws(() => assertClean('in the style of pixar films', 'canary'));
  assert.throws(() => assertClean('like Studio Ghibli', 'canary'));
  assert.throws(() => assertClean('à la Hergé', 'canary'));
  assert.doesNotThrow(() => assertClean('soft rounded forms and warm studio light', 'canary'), '"studio light" is a craft term, not a studio');
});

// ── 7. The golden fixture ───────────────────────────────────────────────────
test('test/fixtures/cast-prompts-golden.json matches the builders byte for byte', P, () => {
  const fixture = readFixture();
  const actual = buildFixture(mod);
  assert.deepEqual(Object.keys(fixture).sort(), Object.keys(actual).sort(), 'the fixture covers exactly the case matrix');
  for (const [name, text] of Object.entries(actual)) {
    assert.equal(text, fixture[name], `${name} moved — regenerate ONLY for a deliberate change: node test/helpers/cast-prompts-golden.js --write`);
  }
});
