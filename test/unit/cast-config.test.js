// config.js gains two blocks for cast creation (tech-design A.2):
//   images: { model, concurrency, timeoutMs, custom:{family,t2i,edit} }
//   cast:   { studioDir }
// and .gitignore gains `elements/studio/` — the studio holds PAID images and must never be
// committable (this is a public repo; see the proprietary-assets block it sits next to).
//
// config.js never throws (it is imported by every entry point, the doctor included): an unreadable
// number stays NaN and the USE site clamps it (runBatch clamps concurrency to 1–4).
//
// TDD (red first, leg A1-1): neither block exists yet.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { neutralizeDotenv } from '../helpers/env.js';
import { ROOT } from '../helpers/fixtures.js';

// config.js runs `import 'dotenv/config'` — never let a developer's real .env reach this process.
neutralizeDotenv();
const { buildConfig } = await import('../../config.js');

test('defaults: images {model blank = auto by key, concurrency 4, timeout 10 min, custom blanks}', () => {
  const c = buildConfig({});
  assert.deepStrictEqual(c.images, {
    model: '',
    concurrency: 4,
    timeoutMs: 600000,
    custom: { family: '', t2i: '', edit: '' },
  });
});

test('defaults: cast.studioDir is ./elements/studio', () => {
  assert.deepStrictEqual(buildConfig({}).cast, { studioDir: './elements/studio' });
});

test('every knob is read from the env map passed in', () => {
  const c = buildConfig({
    IMAGE_MODEL: 'nano-banana-3@segmind',
    CAST_IMAGE_CONCURRENCY: '2',
    CAST_IMAGE_TIMEOUT_MS: '90000',
    IMAGE_CUSTOM_FAMILY: 'gpt-image',
    IMAGE_CUSTOM_T2I: 'acme/img/text-to-image',
    IMAGE_CUSTOM_EDIT: 'acme/img/edit',
    CAST_STUDIO_DIR: '/tmp/somewhere/studio',
  });
  assert.equal(c.images.model, 'nano-banana-3@segmind');
  assert.equal(c.images.concurrency, 2);
  assert.equal(c.images.timeoutMs, 90000);
  assert.deepStrictEqual(c.images.custom, { family: 'gpt-image', t2i: 'acme/img/text-to-image', edit: 'acme/img/edit' });
  assert.equal(c.cast.studioDir, '/tmp/somewhere/studio');
});

test('config never throws on an unreadable number — the use site clamps it', () => {
  let c;
  assert.doesNotThrow(() => { c = buildConfig({ CAST_IMAGE_CONCURRENCY: 'lots', CAST_IMAGE_TIMEOUT_MS: 'soon' }); });
  assert.ok(Number.isNaN(c.images.concurrency));
  assert.ok(Number.isNaN(c.images.timeoutMs));
  // …and nothing here validates the model id either: an unknown IMAGE_MODEL is refused where it is
  // used (normalizeImageModel), with the accepted list, rather than crashing every CLI at import.
  assert.doesNotThrow(() => buildConfig({ IMAGE_MODEL: 'not-a-model' }));
});

test('the image/cast blocks leave every existing block untouched', () => {
  const c = buildConfig({});
  for (const k of ['llm', 'engine', 'render', 'fal', 'segmind', 'elements', 'voices', 'video', 'stitch', 'upscale', 'paths']) {
    assert.ok(c[k] && typeof c[k] === 'object', `${k} still present`);
  }
  assert.equal(c.elements.referencesDir, './elements/references', 'the studio is NOT under the references the engine scans');
});

test('.gitignore ignores elements/studio/ (paid images never become committable)', () => {
  const lines = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8').split(/\r?\n/).map((l) => l.trim());
  assert.ok(lines.includes('elements/studio/'), 'a line that is exactly `elements/studio/`');
});

test('git itself treats a studio draft as ignored (the allow-list negations do not reopen it)', { skip: spawnSync('git', ['--version']).status !== 0 ? 'git not available' : false }, () => {
  for (const p of ['elements/studio/drafts/d-x/draft.json', 'elements/studio/drafts/d-x/images/i001.png', 'elements/studio/characters/wren.json']) {
    const r = spawnSync('git', ['check-ignore', '-q', '--no-index', p], { cwd: ROOT });
    assert.equal(r.status, 0, `${p} is ignored`);
  }
});

// A save copies generated images and their sidecars into elements/references/. The bundled Wren
// sample is the one cast that ships (CONTRIBUTING.md), so its allow-list names exactly its four
// images: a generated wren-05.png, a sidecar, or a "Wren Jr" must stay out of a public repo.
test('git keeps only the bundled Wren images committable — a saved wren-05, a sidecar or a wren-jr ref stays ignored', { skip: spawnSync('git', ['--version']).status !== 0 ? 'git not available' : false }, () => {
  const ignored = (p) => spawnSync('git', ['check-ignore', '-q', '--no-index', p], { cwd: ROOT }).status === 0;
  for (const n of [1, 2, 3, 4]) assert.equal(ignored(`elements/references/wren-0${n}.png`), false, `the bundled wren-0${n}.png ships`);
  for (const p of ['wren-05.png', 'wren-05.txt', 'wren-01.txt', 'wren-01.jpg', 'wren-jr-01.png', 'wren-jr-01.txt', 'wren-10.png']) {
    assert.equal(ignored(`elements/references/${p}`), true, `${p} is ignored`);
  }
});

test('the npm package ships exactly the four bundled Wren images — no glob that would pick up a saved wren-05.png', () => {
  const files = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).files;
  const refs = files.filter((f) => f.startsWith('elements/'));
  assert.deepEqual(refs, ['elements/references/wren-01.png', 'elements/references/wren-02.png', 'elements/references/wren-03.png', 'elements/references/wren-04.png']);
  for (const f of files) assert.ok(!/elements|references|studio/.test(f) || !/[*?[]/.test(f), `${f}: no wildcard over references`);
});
