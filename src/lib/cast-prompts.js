// The words every cast image and every profile draft is generated from. Each string here is paid
// for: a look, a view, an edit or an LLM profile draft. So the builders are pinned byte for byte by
// test/fixtures/cast-prompts-golden.json (regenerate with `node test/helpers/cast-prompts-golden.js
// --write`, and only for a deliberate prompt change).
//
// ZERO IMPORTS and no env reads. web/server imports this statically, and a path from here to
// config.js would snapshot env before the demo server points the transports at its mocks.
//
// Three rules shape the text, and test/unit/cast-prompts.test.js holds each one:
//   1. Styles are described in CRAFT terms: materials, light, line, proportion, shading, texture.
//      No studio, franchise, brand or artist name appears anywhere. A name invites refusals and
//      likeness trouble, and promises a look we cannot deliver.
//   2. Every view prompt restates the identity (description + look) AND the style. A view is drawn
//      from the hero alone, never from another view, so a prompt that leaned on "as before" would
//      let the character drift a little further with every view.
//   3. The character's name never reaches an image prompt. It carries no visual information, and a
//      familiar name can pull the model toward a real person or an existing character.

// ── Styles ──────────────────────────────────────────────────────────────────
// label, blurb and caution are the ux-spec §4 copy, word for word (the UI shows them). `fragment`
// is what the image model reads.
export const STYLE_PRESETS = Object.freeze([
  Object.freeze({
    id: '3d-animated',
    label: '3D animated',
    blurb: 'Rounded forms, soft studio light, expressive faces',
    caution: 'Recommended — holds together well across angles and shots.',
    recommended: true,
    fragment: 'a polished 3D animated feature-film look: rounded, appealing forms with gently stylised proportions, large expressive eyes, smooth skin with soft subsurface glow, clean matte materials with fine detail in hair and fabric, soft studio key light with a warm rim light and gentle ambient occlusion.',
  }),
  Object.freeze({
    id: 'realistic',
    label: 'Realistic',
    blurb: 'Photographic skin, light and lens',
    caution: "Realistic faces are the most likely to be refused — by image filters here and by Seedance's likeness checks later. Describe an original person, never a real one.",
    // Shown instead of `caution` when the default render backend is a Seedance backend (ux-spec §4).
    cautionSeedance: 'Your default video model is Seedance, which checks realistic faces for likeness and refuses often. Expect some renders to be blocked — a stylised look avoids most of this. Describe an original person, never a real one.',
    recommended: false,
    fragment: 'a photorealistic portrait photograph: natural skin texture with pores and small imperfections, true-to-life proportions, real fabric and hair detail, soft window key light with a gentle fill, an 85 mm lens with shallow depth of field, accurate colour, sharp focus on the eyes.',
  }),
  Object.freeze({
    id: 'chibi',
    label: 'Chibi',
    blurb: 'Big head, small body, playful proportions',
    caution: 'Oversized heads and tiny features can fail the face check some video models run before binding a voice — fine for narrated or silent parts.',
    recommended: false,
    fragment: 'a chibi look: an oversized head on a small, rounded body about two and a half heads tall, short stubby limbs, big glossy eyes, a tiny nose and mouth, soft pastel colours, smooth simple shading with bright highlights.',
  }),
  Object.freeze({
    id: 'anime',
    label: 'Anime',
    blurb: 'Clean line art, cel shading, large eyes',
    caution: 'Anime drifts most between angles — check the profile and three-quarter views closely before saving.',
    recommended: false,
    fragment: 'an anime look: clean, confident line art with even line weight, flat cel shading with one or two crisp shadow tones, large expressive eyes with bright specular highlights, a simplified nose and mouth, hair drawn as crisp clumped shapes, vivid saturated colour.',
  }),
  Object.freeze({
    id: '2d-cartoon',
    label: '2D cartoon',
    blurb: 'Bold outlines, flat colour, simple shapes',
    caution: null,
    recommended: false,
    fragment: 'a 2D cartoon look: bold, uniform dark outlines, flat solid colour fills with no gradients, simple geometric shapes, a clear and slightly exaggerated silhouette, minimal shading, a bright limited palette.',
  }),
  Object.freeze({
    id: 'claymation',
    label: 'Claymation',
    blurb: 'Hand-sculpted clay, stop-motion light',
    caution: null,
    recommended: false,
    fragment: 'a stop-motion clay look: a hand-sculpted plasticine figure with visible thumbprints and tool marks, slightly lumpy organic surfaces, glossy bead-like eyes, lit like a miniature set by small practical lamps, soft shadows, a tactile handmade finish.',
  }),
  Object.freeze({
    id: 'storybook',
    label: 'Storybook',
    blurb: 'Painterly texture, soft watercolour edges',
    caution: null,
    recommended: false,
    fragment: "a children's picture-book illustration: painterly gouache and watercolour texture, soft bleeding edges, visible paper grain, loose hand-drawn pencil lines, a gentle muted palette, warm diffuse light.",
  }),
  Object.freeze({
    id: 'comic',
    label: 'Comic',
    blurb: 'Inked lines, halftone shading, hard shadows',
    caution: null,
    recommended: false,
    fragment: 'a printed comic-book look: confident inked contours with varied line weight, halftone dot shading, hard-edged cast shadows with solid black areas, flat bold colour, strong directional light.',
  }),
]);

/** The preset for an id. Throws on anything else (lookups never reach Object.prototype). */
export function styleById(id) {
  const style = STYLE_PRESETS.find((s) => s.id === id);
  if (!style) throw new Error(`Unknown art style "${id}" — use one of: ${STYLE_PRESETS.map((s) => s.id).join(', ')}.`);
  return style;
}

// ── Guards ──────────────────────────────────────────────────────────────────
// Every prompt drawn from a brief carries all five, word for word. They keep the image usable as a
// reference (one subject, nothing to read, a plain background) and keep it an original character.
const GUARD_ORIGINAL = 'An original character — not a real person, and not anyone from an existing film, show or game.';
const GUARD_ONE = 'One subject only, alone in the frame.';
const GUARD_BACKGROUND = 'A plain, neutral background in one soft tone.';
const GUARD_NO_TEXT = 'No text, logos, watermarks or signatures.';
const GUARD_IDENTITY = 'One consistent identity: the same face, hair, body shape, colours and outfit.';

export const GUARDS = Object.freeze([GUARD_ORIGINAL, GUARD_ONE, GUARD_BACKGROUND, GUARD_NO_TEXT, GUARD_IDENTITY]);

// ── Views ───────────────────────────────────────────────────────────────────
// In send order. `label` and `hint` are the ux-spec §6 slot copy; `pose` is what the model reads;
// `caption` is the default one-line sidecar text for a committed reference.
const FRONT_POSE = 'front view, facing the camera straight on, head and shoulders down to mid-chest, a relaxed natural expression, eyes to the camera';

export const VIEWS = Object.freeze([
  Object.freeze({ id: 'front', label: 'Front', hint: 'Sent as the face', pose: FRONT_POSE, caption: 'front view, head and shoulders' }),
  Object.freeze({ id: 'three-quarter', label: 'Three-quarter', hint: 'Head turned 45°', pose: 'three-quarter view, head and shoulders turned about 45 degrees from the camera, both eyes visible', caption: 'three-quarter view' }),
  Object.freeze({ id: 'profile', label: 'Profile', hint: 'Side on', pose: 'side profile view, head and shoulders turned 90 degrees so the face is seen exactly side on', caption: 'side profile' }),
  Object.freeze({ id: 'full-body', label: 'Full body', hint: 'Head to toe, same outfit', pose: 'full-body view, head to toe, standing in a relaxed neutral pose and facing the camera, the whole figure in frame with a little space above the head and below the feet, the same outfit with footwear that matches it', caption: 'full body, head to toe' }),
  Object.freeze({ id: 'expression', label: 'Expression', hint: 'A strong emotion, same face', pose: 'front view, head and shoulders, the same face showing a strong, clear emotion', caption: 'expression close-up' }),
  Object.freeze({ id: 'back', label: 'Back', hint: 'From behind', pose: 'back view, seen from directly behind, head to toe, standing in a relaxed neutral pose, the back of the hair and outfit consistent with the front', caption: 'back view, from behind' }),
  Object.freeze({ id: 'custom', label: 'Custom', hint: 'Your own pose or moment', pose: 'a natural pose that shows the character clearly', caption: 'custom view' }),
]);

function viewById(id) {
  const view = VIEWS.find((v) => v.id === id);
  if (!view) throw new Error(`Unknown view "${id}" — use one of: ${VIEWS.map((v) => v.id).join(', ')}.`);
  return view;
}

// ── Shared pieces ───────────────────────────────────────────────────────────
/** Brief text: trimmed, otherwise verbatim. Missing values become '' so no placeholder can leak. */
const text = (v) => (v == null ? '' : String(v).trim());
/** One line: every run of line breaks (and the spaces around it) becomes one space. */
const oneLine = (v) => text(v).replace(/\s*[\r\n]+\s*/g, ' ');
const lcFirst = (s) => s.charAt(0).toLowerCase() + s.slice(1);

/** A preset object, or a preset id. `null` only where the caller allows "match the reference". */
function resolveStyle(style, required, who) {
  if (typeof style === 'string') return styleById(style);
  if (style && typeof style.fragment === 'string') return style;
  if (required) throw new Error(`${who} needs an art style — one of: ${STYLE_PRESETS.map((s) => s.id).join(', ')}.`);
  return null;
}

/** The identity lines. Empty fields are left out, never written as an empty label. */
function identityLines(brief, { look = true } = {}) {
  const description = text(brief?.description);
  const lookText = look ? text(brief?.look) : '';
  return [
    ...(description ? [`Character: ${description}`] : []),
    ...(lookText ? [`Look: ${lookText}`] : []),
  ];
}

/** With no preset (an uploaded image's own style), the reference image sets the style. */
const styleLine = (style, label = 'Art style') => (style
  ? `${label}: ${style.fragment}`
  : `${label}: exactly the art style of the reference image.`);

const rules = (guards) => ['Rules:', ...guards.map((g) => `- ${g}`)];

// ── Image prompts ───────────────────────────────────────────────────────────
/** A first look (text to image). Framed like the Front view, because the chosen look IS the face. */
export function heroPrompt({ brief, style } = {}) {
  const s = resolveStyle(style, true, 'heroPrompt');
  return [
    'A character design image: the first look at one original character, made as a clean reference that every later view is matched to.',
    ...identityLines(brief),
    styleLine(s),
    `Framing: ${FRONT_POSE}.`,
    ...rules(GUARDS),
  ].join('\n');
}

/**
 * One reference view, drawn from the hero image. Identity and style are restated in full every time
 * (rule 2 above). `expression` feeds the Expression view and `text` the Custom view; both are trimmed
 * and inserted verbatim.
 */
export function viewPrompt({ brief, style, view, expression, text: customText } = {}) {
  const v = viewById(view);
  const s = resolveStyle(style, false, 'viewPrompt');
  let pose = v.pose;
  if (v.id === 'expression' && text(expression)) pose = `${v.pose}: ${text(expression)}`;
  if (v.id === 'custom' && text(customText)) pose = text(customText);
  return [
    'The reference image is the chosen look for this character. Draw the same character again in a new view: the same face, hair, body shape, colours and outfit, in the same art style.',
    `View: ${pose}.`,
    ...identityLines(brief),
    styleLine(s),
    ...rules(GUARDS),
  ].join('\n');
}

/** The words a custom view was asked for in, read back from its prompt (viewPrompt gives them a line of their own):
 *  the draft keeps them nowhere else. Null when the prompt is not a view's. */
export const viewTextOfPrompt = (prompt) => /^View: ([\s\S]*?)\.\n(?=Character: |Look: |Art style: )/m.exec(prompt ?? '')?.[1] ?? null;

/**
 * "Change something": the instruction, verbatim, and everything else held. The look is NOT restated:
 * it is usually what the instruction changes ("make the apron blue" against "yellow apron").
 */
export function editPrompt({ instruction, brief, style } = {}) {
  const s = resolveStyle(style, false, 'editPrompt');
  return [
    `Edit the reference image: ${text(instruction)}`,
    'Change only what that asks for. Everything else stays the same: the same character, pose, framing, background and art style.',
    ...identityLines(brief, { look: false }),
    ...(s ? [styleLine(s)] : []),
  ].join('\n');
}

/** "More like this": another take on the same design, close enough to choose between. */
export function variationPrompt({ brief, style } = {}) {
  const s = resolveStyle(style, false, 'variationPrompt');
  return [
    'The reference image shows this character. Draw another take on the same character design: close to the reference, with small changes in the details so there is a real choice between takes.',
    ...identityLines(brief),
    styleLine(s),
    `Framing: ${FRONT_POSE}.`,
    ...rules(GUARDS),
  ].join('\n');
}

/** Convert a look to the brief's NEW style; who the character is stays put. */
export function restylePrompt({ brief, style } = {}) {
  const s = resolveStyle(style, true, 'restylePrompt');
  return [
    'The reference image shows this character. Redraw the same character in a new art style: keep who they are (the face, hair, colours, outfit and expression) and change only how they are drawn.',
    ...identityLines(brief),
    styleLine(s, 'New art style'),
    'Framing: keep the pose and framing of the reference image.',
    ...rules(GUARDS),
  ].join('\n');
}

/**
 * The T2 preset "Make a clean front view" of the user's own image. Its style is the image's own, and
 * the original-character guard is left out: the person in an upload is whoever the user consented
 * for, and telling the model they are "not a real person" would only distort the face.
 */
export function cleanFrontPrompt({ brief } = {}) {
  return [
    `Redraw the character in the reference image as a clean ${FRONT_POSE}.`,
    'Keep the same character: the same face, hair, colours, outfit and art style as the reference image. Change only the pose, framing, background and light, which is soft and even.',
    ...identityLines(brief),
    ...rules([GUARD_ONE, GUARD_BACKGROUND, GUARD_NO_TEXT, GUARD_IDENTITY]),
  ].join('\n');
}

/** The style of the selected look for both the browser and the saved character.
 *  The next batch's preset is only a fallback for earlier drafts. */
export function chosenStyle(face, fallback) {
  if (face?.role === 'existing') return fallback;
  if (face?.role === 'upload') return null;
  if (face?.provenance?.style !== undefined) return face.provenance.style;
  // Older candidates only recorded the prompt. Its final style line is the
  // engine's own, even if the description happens to quote another preset.
  const prompt = face?.prompt ?? '';
  if (face?.role === 'edit' && prompt.startsWith(cleanFrontPrompt().split('\n')[0])) return null;
  const line = prompt.match(/^(?:New art style|Art style): .+$/gm)?.at(-1);
  if (!line) return fallback;
  return STYLE_PRESETS.find((preset) => line.endsWith(': ' + preset.fragment))?.id ?? null;
}

/**
 * The `.txt` sidecar beside a committed reference. ONE line, because elements.js reads only line 1
 * into the planner's inventory. A chosen description wins (named if it does not already name the
 * character); otherwise the view's default caption.
 */
export function sidecarLine({ name, view, description } = {}) {
  const who = oneLine(name);
  const desc = oneLine(description);
  const caption = desc || VIEWS.find((v) => v.id === view)?.caption || '';
  if (!who) return caption;
  if (!caption) return who;
  if (desc && namesCharacter(desc, who)) return desc;
  return desc ? `${who} — ${desc}` : `${who}, ${caption}`;
}

function namesCharacter(line, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}($|[^\\p{L}\\p{N}])`, 'u').test(line);
}

// ── The profile draft ───────────────────────────────────────────────────────
// The profile is drafted by the user's own LLM through complete() (src/lib/llm.js). It sees the
// description ONLY: never the images, and never the look, which is left out of the prompt so the
// model is not tempted to describe it. The planner reads the profile on every scene it writes
// (engine.js concatenates profiles into its prompt), and appearance there would fight the reference
// images. Over the CLI transport only `prompt` is sent, so the prompt carries every instruction and
// PROFILE_SYSTEM only reinforces it on the API transports.

const PROFILE_HEADINGS = Object.freeze(['## Personality & voice', '## Behaviour & running gags', '## World & style', "## Do / Don't"]);
const LOOK_FROM_IMAGES = 'Let the reference images carry their look: scene prompts describe setting, pose and action, never hair, face or outfit.';

export const PROFILE_SYSTEM = [
  'You write cast profiles for an AI short-film studio.',
  'A film planner reads the profile every time it writes a scene with this character, so it covers personality, voice, behaviour and the world they belong to.',
  "Never describe the character's appearance (hair, face, body, outfit or colours): reference images supply the look.",
  'Reply with plain Markdown under exactly the headings you are given. No preamble, no closing remarks, no code fences.',
].join(' ');

/** The Do / Don't bullet that keeps every shot in the chosen style, named in craft terms. */
export function profileStyleFooter(style) {
  const s = resolveStyle(style, true, 'profileStyleFooter');
  return `- Keep every shot in the art style of the reference images, ${lcFirst(s.label)} (${lcFirst(s.blurb)}); never switch or mix styles between shots.`;
}

/** The prompt for one profile draft. The literal `# CAST PROFILE DRAFT` marks it in logs and mocks. */
export function profilePrompt({ brief, style } = {}) {
  const name = oneLine(brief?.name);
  if (!name) throw new Error('profilePrompt needs a name — the profile talks about them by name.');
  const description = text(brief?.description);
  const s = resolveStyle(style, false, 'profilePrompt');
  return [
    '# CAST PROFILE DRAFT',
    '',
    `Draft the cast profile for ${name}, an original character in an AI short film. It is drafted from the description only: you never see the character's images. Their look comes from those images, so do not describe hair, face, body, outfit or colours anywhere. Write who they are, how they sound and how they behave.`,
    '',
    `Name: ${name}`,
    ...(description ? [`Description: ${description}`] : []),
    ...(s ? [`Art style of their images: ${s.label} (${lcFirst(s.blurb)})`] : []),
    '',
    'Write Markdown with exactly these headings, in this order:',
    '',
    `# ${name}`,
    'One short intro paragraph: who they are, their role, and what makes them fun to watch.',
    '',
    PROFILE_HEADINGS[0],
    'Their temperament and how they speak (pace, tone, vocabulary), plus two or three short catchphrases to use sparingly.',
    '',
    PROFILE_HEADINGS[1],
    'Four to six bullets: habits, recurring gags and good action beats a director can stage.',
    '',
    PROFILE_HEADINGS[2],
    'Where their scenes take place and the tone of their stories.',
    '',
    PROFILE_HEADINGS[3],
    `Four to six bullets that keep them in character for a scene writer. Include this one: "- ${LOOK_FROM_IMAGES}"${s ? ' End the list with this bullet, word for word:' : ''}`,
    ...(s ? [profileStyleFooter(s)] : []),
    '',
    'Rules:',
    '- Keep them original: never base them on a real person or on anyone from an existing film, show or game, and name no studio, brand or artist.',
    '- Keep it under 3,000 characters: the planner reads it with every scene.',
    '- Plain Markdown only. No preamble, no closing remarks, no code fences.',
  ].join('\n');
}

/** The blank Wren-style profile: the "Insert template" text, and what a commit writes with no draft. */
export function profileTemplate(name) {
  const who = oneLine(name) || 'Name';
  return [
    `# ${who}`,
    '',
    `_Who ${who} is, in two or three sentences: their role, their world and what makes them fun to watch._`,
    '',
    PROFILE_HEADINGS[0],
    '',
    '_Temperament, how they speak, and a catchphrase or two to use sparingly._',
    '',
    PROFILE_HEADINGS[1],
    '',
    '- _A habit, a running gag or an action beat a director can stage._',
    '',
    PROFILE_HEADINGS[2],
    '',
    '_Where their scenes take place and the tone of their stories._',
    '',
    PROFILE_HEADINGS[3],
    '',
    `- ${LOOK_FROM_IMAGES}`,
    '',
  ].join('\n');
}
