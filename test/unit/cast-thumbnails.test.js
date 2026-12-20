import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFile, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { STYLE_PRESETS } from '../../src/lib/cast-prompts.js';
import { solidPng } from '../helpers/png.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const IDS = STYLE_PRESETS.map(({ id }) => id);
const MODELS = ['gpt-image-2.6-sunburst@fal', 'nano-banana-3@segmind'];
const digest = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const writeJson = (file, value) => fs.writeFile(file, `${JSON.stringify(value)}\n`);
// Dynamic import lets the pre-implementation run exercise and report each functional case.
const installThumbnails = async (...args) => (await import('../../src/lib/cast-thumbnails.js')).installThumbnails(...args);
const encodersAvailable = ['ffmpeg', 'cwebp'].every((cmd) => spawnSync(cmd, ['-version']).status === 0);

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cast-thumbnails-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const run = path.join(root, 'run');
  const output = path.join(root, 'public', 'cast-styles');
  await fs.mkdir(run);
  const images = [];
  const picks = {};
  for (const [n, id] of IDS.entries()) {
    picks[id] = MODELS[n % 2];
    for (const [m, model] of MODELS.entries()) {
      const file = `drafts/20261220-120000-${String(n * 2 + m).padStart(4, '0')}/images/i001.png`;
      const bytes = solidPng(640, 480, [n * 25, m * 100, 125]);
      await fs.mkdir(path.dirname(path.join(run, file)), { recursive: true });
      await fs.writeFile(path.join(run, file), bytes);
      images.push({ section: 'ab', style: id, model, status: 'done', file, sha256: digest(bytes), prompt: 'PRIVATE DO NOT PUBLISH', responseUrl: 'https://private.invalid/token' });
    }
  }
  // Other smoke sections never participate in candidate selection or leak to the index.
  images.push({ ...images[0], section: 'views', file: '../../private.png' });
  const manifest = { v: 1, images, apiKey: 'SECRET DO NOT PUBLISH' };
  await writeJson(path.join(run, 'run.json'), manifest);
  await writeJson(path.join(run, 'picks.json'), picks);
  return { root, run, output, manifest, picks };
}

async function unchangedOutput(f) {
  await fs.mkdir(f.output, { recursive: true });
  await fs.writeFile(path.join(f.output, 'keep.txt'), 'untouched');
}

async function rejectInstall(f, pattern) {
  await assert.rejects(installThumbnails(f.run, f.output), pattern);
  assert.equal(await fs.readFile(path.join(f.output, 'keep.txt'), 'utf8'), 'untouched');
  assert.deepEqual(await fs.readdir(path.dirname(f.output)), ['cast-styles']);
}

// Independent header reader; does not rely on the installer's image validation.
function webpSize(bytes) {
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF');
  assert.equal(bytes.toString('ascii', 8, 12), 'WEBP');
  assert.equal(bytes.readUInt32LE(4) + 8, bytes.length);
  for (let at = 12; at + 8 <= bytes.length;) {
    const kind = bytes.toString('ascii', at, at + 4);
    const size = bytes.readUInt32LE(at + 4);
    const p = at + 8;
    assert.ok(p + size <= bytes.length, 'whole WebP chunk');
    if (kind === 'VP8X') return [bytes.readUIntLE(p + 4, 3) + 1, bytes.readUIntLE(p + 7, 3) + 1];
    if (kind === 'VP8 ') {
      assert.equal(bytes.toString('hex', p + 3, p + 6), '9d012a');
      return [bytes.readUInt16LE(p + 6) & 0x3fff, bytes.readUInt16LE(p + 8) & 0x3fff];
    }
    if (kind === 'VP8L') {
      assert.equal(bytes[p], 0x2f);
      const bits = bytes.readUInt32LE(p + 1);
      return [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
    }
    at = p + size + (size % 2);
  }
  assert.fail('WebP has an image header');
}

async function checkAssets(dir, index) {
  assert.equal(index.v, 1);
  assert.equal(index.character, 'Wren');
  assert.deepEqual(index.images.map(({ id }) => id), IDS);
  assert.deepEqual((await fs.readdir(dir)).sort(), ['index.json', ...IDS.map((id) => `${id}.webp`)].sort());
  for (const row of index.images) {
    assert.equal(row.file, `${row.id}.webp`);
    assert.equal(row.label, STYLE_PRESETS.find(({ id }) => id === row.id).label);
    assert.match(row.model, /^(gpt-image-2\.6-sunburst|nano-banana-3)@(fal|segmind)$/);
    const bytes = await fs.readFile(path.join(dir, row.file));
    assert.ok(bytes.length > 0 && bytes.length <= 60000, `${row.id}: size budget`);
    assert.deepEqual(webpSize(bytes), [512, 512]);
    assert.equal(row.width, 512);
    assert.equal(row.height, 512);
    assert.equal(row.bytes, bytes.length);
    assert.equal(row.sha256, digest(bytes));
    assert.match(row.sourceSha256, /^[a-f0-9]{64}$/);
  }
}

test('offline thumbnails: explicit picks install exactly eight public square assets and can be reinstalled', { skip: !encodersAvailable && 'FFmpeg and cwebp required for real encoding' }, async (t) => {
  const f = await fixture(t);
  const index = await installThumbnails(f.run, f.output);
  await checkAssets(f.output, index);
  assert.deepEqual(index, JSON.parse(await fs.readFile(path.join(f.output, 'index.json'), 'utf8')));
  for (const row of index.images) assert.equal(row.model, f.picks[row.id]);
  assert.doesNotMatch(JSON.stringify(index), /PRIVATE|SECRET|https:|token|drafts\/|\/Users\/|\/tmp\//);
  assert.deepEqual(await installThumbnails(f.run, f.output), index);
  assert.deepEqual(await fs.readdir(path.dirname(f.output)), ['cast-styles']);
});

const badCases = [
  ['missing picks', async (f) => fs.rm(path.join(f.run, 'picks.json')), /picks|ENOENT/],
  ['incomplete picks', async (f) => { delete f.picks.comic; await writeJson(path.join(f.run, 'picks.json'), f.picks); }, /picks|style/i],
  ['extra picks', async (f) => { f.picks.unknown = MODELS[0]; await writeJson(path.join(f.run, 'picks.json'), f.picks); }, /picks|style/i],
  ['model alias', async (f) => { f.picks.comic = 'nano-banana-3'; await writeJson(path.join(f.run, 'picks.json'), f.picks); }, /model|pick/i],
  ['unsupported model', async (f) => { f.picks.comic = 'gpt-image-2.6-flare@fal'; await writeJson(path.join(f.run, 'picks.json'), f.picks); }, /model|pick/i],
  ['non-string model', async (f) => { f.picks.comic = [MODELS[1]]; await writeJson(path.join(f.run, 'picks.json'), f.picks); }, /model|pick/i],
  ['bad manifest version', async (f) => { f.manifest.v = 2; }, /manifest|run\.json/i],
  ['malformed manifest', async (f) => { f.manifest.images = null; }, /manifest|run\.json/i],
  ['missing selected model', async (f) => { f.manifest.images[0].model = MODELS[1]; }, /candidate|selected|duplicate/i],
  ['unfinished selected image', async (f) => { f.manifest.images[0].status = 'failed'; }, /candidate|done|selected/i],
  ['ambiguous selected image', async (f) => { f.manifest.images.push({ ...f.manifest.images[0] }); }, /candidate|duplicate|ambiguous/i],
  ['bad digest', async (f) => { f.manifest.images[0].sha256 = '0'.repeat(64); }, /digest|sha256/i],
  ['invalid digest syntax', async (f) => { f.manifest.images[0].sha256 = 'AB'.repeat(32); }, /digest|sha256/i],
  ['mismatched draft id', async (f) => { f.manifest.images[0].draftId = '20261220-120000-ffff'; }, /id|path/i],
  ['mismatched image id', async (f) => { f.manifest.images[0].imageId = 'i002'; }, /id|path/i],
  ['outside path', async (f) => { f.manifest.images[0].file = '../outside.png'; }, /path|file/i],
  ['absolute path', async (f) => { f.manifest.images[0].file = path.join(f.run, f.manifest.images[0].file); }, /path|file/i],
  ['missing source', async (f) => fs.rm(path.join(f.run, f.manifest.images[0].file)), /ENOENT|source|file/i],
  ['symlink source', async (f) => { const file = path.join(f.run, f.manifest.images[0].file); await fs.rename(file, `${file}.original`); await fs.symlink(`${file}.original`, file); }, /symlink/i],
  ['symlink ancestor', async (f) => { const dir = path.dirname(path.join(f.run, f.manifest.images[0].file)); await fs.rename(dir, `${dir}-original`); await fs.symlink(`${dir}-original`, dir); }, /symlink/i],
  ['symlink metadata', async (f) => { const file = path.join(f.run, 'picks.json'); await fs.rename(file, `${file}.original`); await fs.symlink(`${file}.original`, file); }, /symlink/i],
];
for (const [name, mutate, pattern] of badCases) {
  test(`offline thumbnails: rejects ${name} without changing output`, async (t) => {
    const f = await fixture(t);
    await unchangedOutput(f);
    await mutate(f);
    await writeJson(path.join(f.run, 'run.json'), f.manifest);
    await rejectInstall(f, pattern);
  });
}

test('offline thumbnails: refuses an output symlink without touching its target', async (t) => {
  const f = await fixture(t);
  const target = path.join(f.root, 'target');
  await fs.mkdir(target);
  await fs.mkdir(path.dirname(f.output));
  await fs.symlink(target, f.output);
  await assert.rejects(installThumbnails(f.run, f.output), /symlink/i);
  assert.deepEqual(await fs.readdir(target), []);
});

test('offline thumbnails: refuses unrelated output files', async (t) => {
  const f = await fixture(t);
  await unchangedOutput(f);
  await rejectInstall(f, /output|unexpected|unrelated/i);
});

test('offline thumbnails: refuses an output ancestor symlink before making directories', async (t) => {
  const f = await fixture(t);
  const target = path.join(f.root, 'target');
  await fs.mkdir(target);
  await fs.symlink(target, path.join(f.root, 'linked'));
  await assert.rejects(installThumbnails(f.run, path.join(f.root, 'linked', 'nested', 'cast-styles')), /symlink/i);
  assert.deepEqual(await fs.readdir(target), []);
});

test('offline thumbnails: encoding failure cleans staging and preserves the previous install', async (t) => {
  const f = await fixture(t);
  // A valid directory shape is enough to test transactional preservation on encoder failure.
  await fs.mkdir(f.output, { recursive: true });
  for (const file of ['index.json', ...IDS.map((id) => `${id}.webp`)]) await fs.writeFile(path.join(f.output, file), 'old');
  const exec = async () => { throw new Error('Simulated encoder failure'); };
  await assert.rejects(installThumbnails(f.run, f.output, { exec }), /ffmpeg|encoding/i);
  assert.equal(await fs.readFile(path.join(f.output, 'index.json'), 'utf8'), 'old');
  assert.deepEqual(await fs.readdir(path.dirname(f.output)), ['cast-styles']);
});

test('offline thumbnails: invalid image bytes never install', { skip: !encodersAvailable && 'FFmpeg and cwebp required for real encoding' }, async (t) => {
  const f = await fixture(t);
  const row = f.manifest.images[14];
  const bytes = Buffer.from('not an image');
  await fs.writeFile(path.join(f.run, row.file), bytes);
  row.sha256 = digest(bytes);
  f.picks.comic = row.model;
  await writeJson(path.join(f.run, 'run.json'), f.manifest);
  await writeJson(path.join(f.run, 'picks.json'), f.picks);
  await assert.rejects(installThumbnails(f.run, f.output), /image|ffmpeg|encoding/i);
  await assert.rejects(fs.stat(f.output), { code: 'ENOENT' });
});

test('offline thumbnails: retry a cwebp target overshoot with a smaller target', { skip: !encodersAvailable }, async (t) => {
  const f = await fixture(t);
  // -size is approximate. Reproduce a 60,290-byte first result regardless of codec version.
  const real = promisify(execFile);
  let tooLarge = 0;
  const exec = async (command, args, options) => {
    if (command === 'cwebp' && args[args.indexOf('-size') + 1] === '59000') {
      tooLarge++;
      return fs.writeFile(args.at(-1), Buffer.alloc(60290));
    }
    return real(command, args, options);
  };
  await checkAssets(f.output, await installThumbnails(f.run, f.output, { exec }));
  assert.equal(tooLarge, IDS.length);
});

test('offline thumbnails: a successful encoder with invalid output is rejected', async (t) => {
  const f = await fixture(t);
  const exec = (command, args) => fs.writeFile(args.at(-1), command === 'ffmpeg' ? 'resize' : 'invalid');
  await assert.rejects(installThumbnails(f.run, f.output, { exec }), /invalid.*encoded/i);
  await assert.rejects(fs.stat(f.output), { code: 'ENOENT' });
  assert.deepEqual(await fs.readdir(path.dirname(f.output)), []);
});

test('public cast-style assets match every preset and the thumbnail budget', async () => {
  const dir = path.join(ROOT, 'web/ui/public/cast-styles');
  const index = JSON.parse(await fs.readFile(path.join(dir, 'index.json'), 'utf8'));
  await checkAssets(dir, index);
});

test('offline thumbnails: interrupted encoding never exposes a source or intermediate in public', async (t) => {
  const f = await fixture(t);
  let argv;
  const exec = async (command, args) => {
    argv = args;
    throw new Error('Interrupted');
  };
  await assert.rejects(installThumbnails(f.run, f.output, { exec }), /ffmpeg/i);
  assert.ok(argv?.includes('-i'));
  for (const file of [argv[argv.indexOf('-i') + 1], argv.at(-1)]) {
    assert.equal(file.startsWith(path.dirname(f.output) + path.sep), false, file);
    await assert.rejects(fs.stat(file), { code: 'ENOENT' });
  }
});
