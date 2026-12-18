// A stopped create can leave the first numbered images before its profile.
// Exercise both views of that folder and the actual starred-cast planner.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { baseEnv } from '../helpers/env.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cast-publication-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const profiles = path.join(root, 'profiles');
const refs = path.join(root, 'references');
const studio = path.join(root, 'studio');
const frames = path.join(root, 'first');
baseEnv({
  SEGMIND_API_KEY: '', ELEMENTS_REFERENCES_DIR: refs, PROFILES_DIR: profiles, CAST_STUDIO_DIR: studio,
});
const { default: config } = await import('../../config.js');
config.elements.firstFrameDir = frames;
config.elements.lastFrameDir = path.join(root, 'last');
const { buildInventory, characterRefs, inventoryText } = await import('../../src/lib/elements.js');
const { topUpStarredElements } = await import('../../src/lib/engine.js');
const { unpublishedReferences } = await import('../../src/lib/cast-binding.js');
const id = '20261218-000000-a4bc';
const dir = path.join(studio, 'drafts', id);
for (const folder of [profiles, refs, frames, dir]) fs.mkdirSync(folder, { recursive: true });
const manifest = (status) => fs.writeFileSync(path.join(dir, 'draft.json'), JSON.stringify({
  v: 1, id, status, commit: { slug: 'bea-00', mode: 'create', files: ['bea-00-01.png', 'bea-00-02.png'].map((file) => ({ to: path.join(refs, file) })) },
}));
const topUp = (name) => {
  const spec = { spec_version: '1.0', kling: { jobs: [{ job_id: 'S1J1', shots: ['S1'] }] } };
  topUpStarredElements(spec, { backend: 'kling-o3@fal', castNames: [name], voiceClipFor: () => null });
  return spec.kling.elements.map((e) => path.basename(e.image));
};

test('the planner sees the same face as Cast before and after an interrupted longer profile is published', async () => {
  fs.writeFileSync(path.join(profiles, 'bea.md'), '# Bea');
  for (const file of ['bea-01.png', 'bea-00-01.png', 'bea-00-02.png', 'loose-01.png']) fs.writeFileSync(path.join(refs, file), file);
  fs.writeFileSync(path.join(frames, 'bea-00-01.png'), 'opening');
  manifest('committing');
  assert.deepEqual(await unpublishedReferences(studio, new Set(['bea'])), new Set(['bea-00-01', 'bea-00-02']));
  const inv = buildInventory();
  assert.deepEqual(topUp('Bea'), ['bea-01.png']);
  assert.deepEqual(inv.filter((r) => r.type === 'reference').map((r) => r.id), ['bea-01', 'loose-01']);
  assert.deepEqual(inv.filter((r) => r.type === 'first_frame').map((r) => r.id), ['bea-00-01']);
  assert.doesNotMatch(inventoryText(inv, { castNames: ['Bea'] }), /bea-00-02/);
  fs.writeFileSync(path.join(profiles, 'bea-00.md'), '# Bea 00');
  assert.deepEqual(await unpublishedReferences(studio, new Set(['bea', 'bea-00'])), new Set());
  for (const status of ['committing', 'committed']) {
    manifest(status);
    assert.deepEqual(topUp('Bea'), ['bea-01.png']);
    assert.deepEqual(topUp('Bea 00'), ['bea-00-01.png', 'bea-00-02.png']);
    assert.deepEqual(characterRefs(buildInventory(), 'Bea').map((r) => r.id), ['bea-01']);
  }
});
