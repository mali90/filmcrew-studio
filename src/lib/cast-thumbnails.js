// Offline only: install explicitly reviewed A/B picks, never load config or contact a provider.
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { STYLE_PRESETS } from './cast-prompts.js';
import { sniffImage, isWholeImage, pngSize } from './image-format.js';

const runCommand = promisify(execFile);
const MODEL = /^(gpt-image-2\.6-sunburst|nano-banana-3)@(fal|segmind)$/;
const SOURCE = /^drafts\/(\d{8}-\d{6}-[a-f0-9]{4})\/images\/(i\d{3})\.(png|jpe?g|webp)$/;
const SHA256 = /^[a-f0-9]{64}$/;
const digest = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const filenames = ['index.json', ...STYLE_PRESETS.map(({ id }) => `${id}.webp`)];

async function statIfPresent(file) {
  try { return await fs.lstat(file); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

// Every component beneath the run root must be a real local file/directory, not a link.
async function readSource(root, relative) {
  let file = root;
  for (const component of relative.split('/')) {
    file = path.join(file, component);
    const stat = await fs.lstat(file);
    if (stat.isSymbolicLink()) throw new Error(`Thumbnail source symlink: ${relative}`);
  }
  const real = await fs.realpath(file);
  if (!real.startsWith(`${root}${path.sep}`)) throw new Error('Thumbnail source is outside run directory');
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 40 * 1024 * 1024) throw new Error(`Invalid thumbnail source file: ${relative}`);
    return await handle.readFile();
  } finally { await handle.close(); }
}

async function readJson(root, name) {
  try { return JSON.parse((await readSource(root, name)).toString('utf8')); }
  catch (error) { throw new Error(`Invalid ${name}: ${error.message}`); }
}

async function checkOutput(output) {
  const stat = await statIfPresent(output);
  if (!stat) return false;
  if (stat.isSymbolicLink()) throw new Error('Thumbnail output cannot be a symlink');
  if (!stat.isDirectory()) throw new Error('Thumbnail output must be a directory');
  for (const name of await fs.readdir(output)) {
    if (!filenames.includes(name) || !(await fs.lstat(path.join(output, name))).isFile()) {
      throw new Error('Thumbnail output contains unexpected files or symlinks');
    }
  }
  return true;
}

/**
 * run.json: {v:1, images:[{section:'ab', style, model, status:'done', file, sha256}]}.
 * picks.json: exactly one full model id per STYLE_PRESETS id. Other smoke sections are ignored.
 * All selected bytes are checked before encoding; all eight results are checked before replacing
 * outputDir. Only the public Wren attribution and whitelisted provenance reach index.json.
 */
export async function installThumbnails(runDir, outputDir, { exec = runCommand } = {}) {
  async function encode(command, args) {
    try { return await exec(command, args, { encoding: 'buffer', maxBuffer: 8 * 1024 * 1024, timeout: 60000 }); }
    catch { throw new Error(`Thumbnail encoding failed: ${command}. Install FFmpeg and cwebp and check the source image.`); }
  }

  if (typeof runDir !== 'string' || typeof outputDir !== 'string' || !runDir || !outputDir) {
    throw new Error('Thumbnail run and output directories are required');
  }
  const runStat = await fs.lstat(runDir);
  if (runStat.isSymbolicLink() || !runStat.isDirectory()) throw new Error('Thumbnail run must be a directory, not a symlink');
  const root = await fs.realpath(runDir);
  const manifest = await readJson(root, 'run.json');
  const picks = await readJson(root, 'picks.json');
  if (manifest?.v !== 1 || !Array.isArray(manifest.images)) throw new Error('Invalid run.json manifest');
  if (!picks || Array.isArray(picks) || typeof picks !== 'object' ||
      Object.keys(picks).length !== STYLE_PRESETS.length ||
      STYLE_PRESETS.some(({ id }) => !Object.hasOwn(picks, id) || typeof picks[id] !== 'string' || !MODEL.test(picks[id]))) {
    throw new Error('Thumbnail picks must map every style to one supported full model id');
  }

  const selected = [];
  for (const style of STYLE_PRESETS) {
    const candidates = manifest.images.filter((row) => row?.section === 'ab' && row.style === style.id && row.model === picks[style.id]);
    if (candidates.length !== 1 || candidates[0].status !== 'done') throw new Error(`Expected one done candidate for selected style ${style.id}`);
    const candidate = candidates[0];
    const sourceIds = typeof candidate.file === 'string' && candidate.file.match(SOURCE);
    if (!sourceIds || (candidate.draftId !== undefined && candidate.draftId !== sourceIds[1]) ||
        (candidate.imageId !== undefined && candidate.imageId !== sourceIds[2])) {
      throw new Error(`Invalid thumbnail source file path or ids for ${style.id}`);
    }
    if (typeof candidate.sha256 !== 'string' || !SHA256.test(candidate.sha256)) throw new Error(`Invalid source sha256 for ${style.id}`);
    const bytes = await readSource(root, candidate.file);
    if (digest(bytes) !== candidate.sha256) throw new Error(`Thumbnail source digest mismatch for ${style.id}`);
    const format = sniffImage(bytes);
    if (!format || !isWholeImage(bytes, format.ext)) throw new Error(`Invalid source image for ${style.id}`);
    selected.push({ style, model: candidate.model, sourceSha256: candidate.sha256, bytes });
  }

  const requestedOutput = path.resolve(outputDir);
  // Check the destination before resolving its parent, so an output symlink cannot be followed.
  await checkOutput(requestedOutput);
  const parent = path.dirname(requestedOutput);
  for (let ancestor = parent; ancestor !== path.dirname(ancestor); ancestor = path.dirname(ancestor)) {
    if ((await statIfPresent(ancestor))?.isSymbolicLink()) throw new Error('Thumbnail output ancestor cannot be a symlink');
  }
  await fs.mkdir(parent, { recursive: true });
  const output = path.join(await fs.realpath(parent), path.basename(requestedOutput));
  if (output === root || output.startsWith(`${root}${path.sep}`) || root.startsWith(`${output}${path.sep}`)) {
    throw new Error('Thumbnail output must be separate from the smoke run');
  }
  // Vite serves and copies everything under public, even during a build.
  // Keep the whole job beside public until only verified assets remain.
  const stage = await fs.mkdtemp(path.join(path.dirname(parent), '.cast-thumbnails-'));
  let backup;
  try {
    const index = { v: 1, character: 'Wren', images: [] };
    for (const { style, model, sourceSha256, bytes } of selected) {
      const source = path.join(stage, 'source-image');
      const resized = path.join(stage, 'resized.png');
      const file = `${style.id}.webp`;
      const target = path.join(stage, file);
      // Snapshot the verified bytes so a manifest/source change cannot alter this installation.
      await fs.writeFile(source, bytes, { flag: 'wx' });
      await encode('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', source,
        '-vf', 'scale=512:512:force_original_aspect_ratio=increase:flags=lanczos,crop=512:512,setsar=1',
        '-frames:v', '1', '-update', '1', resized]);
      // cwebp approximates -size. Always encode from the resized PNG, never
      // recompress a lossy result to get under the limit.
      let encoded;
      for (const goal of ['59000', '55500', '49000']) {
        await encode('cwebp', ['-quiet', '-q', '90', '-m', '6', '-size', goal, '-pass', '10', '-metadata', 'none', resized, '-o', target]);
        encoded = await fs.readFile(target);
        if (encoded.length <= 60000) break;
      }
      if (encoded.length > 60000 || sniffImage(encoded)?.ext !== '.webp' || !isWholeImage(encoded, '.webp')) {
        throw new Error(`Invalid or oversized encoded thumbnail for ${style.id}`);
      }
      const decoded = await encode('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', target,
        '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1']);
      const size = pngSize(decoded.stdout);
      if (size?.width !== 512 || size?.height !== 512) throw new Error(`Invalid thumbnail dimensions for ${style.id}`);
      index.images.push({ id: style.id, label: style.label, model, file, width: 512, height: 512,
        bytes: encoded.length, sha256: digest(encoded), sourceSha256 });
      await fs.rm(source);
      await fs.rm(resized);
    }
    await fs.writeFile(path.join(stage, 'index.json'), `${JSON.stringify(index, null, 2)}\n`, { flag: 'wx' });
    if (await checkOutput(output)) {
      backup = `${stage}-previous`;
      await fs.rename(output, backup);
    }
    try { await fs.rename(stage, output); }
    catch (error) { if (backup) await fs.rename(backup, output); throw error; }
    if (backup) await fs.rm(backup, { recursive: true });
    return index;
  } finally { await fs.rm(stage, { recursive: true, force: true }); }
}
