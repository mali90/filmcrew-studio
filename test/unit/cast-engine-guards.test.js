// Leg-wide guards for the cast-creation engine (leg A1). Cheap, structural, and each one closes a
// door that has cost money or a leak before:
//
//   * every new file parses on THIS node (CI runs Node 20 and 22 — `node --check` catches syntax
//     newer than the runtime before a CLI crashes mid-batch);
//   * cast-draft.js and cast-commit.js are CONFIG-FREE, walked transitively: web/server imports them
//     lazily today, but a static path to config.js would snapshot env before the demo server sets its
//     mock base urls (the wizard e2e hang of 2026-11);
//   * the root runtime dependency stays `dotenv` alone;
//   * the npm scripts exist;
//   * fal.js and queue-transport.js only GAIN exports — the render path's surface is unchanged.
//
// TDD (red first, leg A1): none of the new files exist yet.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { neutralizeDotenv } from '../helpers/env.js';
import { ROOT } from '../helpers/fixtures.js';

neutralizeDotenv();

const NEW_FILES = [
  'src/lib/image-models.js',
  'src/lib/image-args.js',
  'src/lib/image-pricing.js',
  'src/lib/cast-prompts.js',
  'src/lib/cast-draft.js',
  'src/lib/cast-commit.js',
  'src/lib/cast-binding.js',
  'src/lib/image-gen.js',
  'src/lib/cast-cli.js',
  'src/cli/cast-images.js',
  'src/cli/cast-profile.js',
  'src/cli/cast-draft.js',
  'test/helpers/png.js',
  'test/helpers/cast-prompts-golden.js',
];

test('every new A1 file exists and passes `node --check`', () => {
  for (const rel of NEW_FILES) {
    const abs = path.join(ROOT, rel);
    assert.ok(fs.existsSync(abs), `${rel} exists`);
    const r = spawnSync(process.execPath, ['--check', abs], { encoding: 'utf8' });
    assert.equal(r.status, 0, `${rel} parses: ${r.stderr}`);
  }
});

/** Walk a module's STATIC relative imports (the runs-caps canary's walker); returns every file seen. */
function staticGraph(entry) {
  const seen = new Set();
  const visit = (file) => {
    if (seen.has(file) || !fs.existsSync(file)) return;
    seen.add(file);
    const src = fs.readFileSync(file, 'utf8');
    const specifiers = [
      ...src.matchAll(/^\s*import\b[^;]*?from\s+['"]([^'"]+)['"]/gm),
      ...src.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm),
      ...src.matchAll(/^\s*export\b[^;]*?from\s+['"]([^'"]+)['"]/gm),
    ].map((m) => m[1]);
    for (const spec of specifiers) {
      assert.ok(!/^dotenv/.test(spec), `${path.relative(ROOT, file)} must not load dotenv`);
      if (!spec.startsWith('.')) continue; // node: builtins carry no repo config
      const resolved = path.resolve(path.dirname(file), spec);
      assert.notEqual(path.basename(resolved), 'config.js', `${path.relative(ROOT, file)} statically imports config.js`);
      visit(resolved);
    }
  };
  visit(entry);
  return seen;
}

for (const rel of ['src/lib/cast-draft.js', 'src/lib/cast-commit.js', 'src/lib/cast-binding.js']) {
  test(`${rel}: the STATIC import graph never reaches config.js or dotenv`, () => {
    const abs = path.join(ROOT, rel);
    assert.ok(fs.existsSync(abs), `${rel} exists`);
    const seen = staticGraph(abs);
    assert.ok(seen.size >= 1, 'the walker read the module');
    // image-gen.js is the one cast module that imports config (it talks to providers); a config-free
    // module reaching it would be exactly the leak this guards.
    for (const f of seen) assert.notEqual(path.basename(f), 'image-gen.js', `${rel} reaches image-gen.js`);
  });
}

test('the root runtime dependency is still dotenv alone (no new packages)', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies ?? {}), ['dotenv']);
  assert.equal(pkg.devDependencies, undefined, 'no dev dependencies appeared either');
});

test('package.json scripts: cast-images, cast-profile, cast-draft', () => {
  const { scripts } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(scripts['cast-images'], 'node src/cli/cast-images.js');
  assert.equal(scripts['cast-profile'], 'node src/cli/cast-profile.js');
  assert.equal(scripts['cast-draft'], 'node src/cli/cast-draft.js');
});

test('fal.js keeps every existing export and adds submitFalOnce/awaitFalJob', async () => {
  const fal = await import('../../src/lib/fal.js');
  for (const k of ['fileToDataUri', 'uploadToStorage', 'toFalInput', 'toFalInputAs', 'falRef', 'mintVoice', 'generateKling', 'generateSeedance', 'topazUpscale', 'topazArgs', 'paidClipOf', 'validateFal', 'isValidationError', 'isTransientFalError', 'isContentPolicyError']) {
    assert.equal(typeof fal.default[k], 'function', `default.${k} is still there`);
  }
  for (const k of ['submitFalOnce', 'awaitFalJob']) {
    assert.equal(typeof fal[k], 'function', `named export ${k}`);
    assert.equal(fal.default[k], fal[k], `default.${k} is the same function`);
  }
});

test('queue-transport.js keeps every existing export and adds the image helpers', async () => {
  const qt = await import('../../src/lib/queue-transport.js');
  for (const k of ['mimeFor', 'fileToDataUri', 'resultFileUrls', 'downloadResultFiles', 'paidClipOf', 'isValidationError', 'isTransientError', 'isContentPolicyError', 'contentPolicyError']) {
    assert.equal(typeof qt.default[k], 'function', `default.${k} is still there`);
  }
  assert.equal(qt.default.LAST_FRAME_FILE, 'last_frame.png');
  for (const k of ['resultImageFiles', 'downloadImageResult', 'isRefusedImageResult', 'imageContentPolicyError', 'isPreSendError']) {
    assert.equal(typeof qt[k], 'function', `named export ${k}`);
    assert.equal(qt.default[k], qt[k], `default.${k} is the same function`);
  }
});
