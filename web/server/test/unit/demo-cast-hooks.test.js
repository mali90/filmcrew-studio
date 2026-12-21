// Two read-only hooks the cast-create e2e needs to prove what it claims (web/ui/e2e/cast-create.spec.ts):
//   · "views are drawn from the chosen look" — only the bytes on the wire can say that: what the mock
//     received must be the chosen look itself, not a URL or an id the server wrote down about it
//   · "the profile draft is exactly one LLM call" — the fake LLM is a CLI, so no HTTP mock counts it
//
// SPEC (A3 — demo hooks; keep them minimal and config-free):
//   · demo-submits.js `imageSubmitInputs(r)`: the base64 payloads of every data: image in an image
//     submit's `image_urls`, in order ([] for text-to-image; [] for anything that is not an image
//     submit, or a body that is not JSON). Pure — the module keeps its one import (demo-harness.test.js).
//   · demo-submits.js `llmCallCounts(prompts)`: {total, profile} — a prompt containing
//     '# CAST PROFILE DRAFT' is a profile draft.
//   · demo.js GET /__demo/image-requests → {fal:[{path, inputs:[sha256 hex]}], segmind:[…]}, one row per
//     image submit, chosen by the SAME isImageSubmit predicate as /__demo/image-submits
//   · demo.js GET /__demo/llm-calls → {total, profile}: the prompts the fake LLM dumped
//     (FAKE_LLM_DUMP in childEnv, a folder under runs-demo emptied at boot)
// Both are GETs: reading them can never look like a submit, and neither touches a mock's opts.
//
// TDD (red first): neither helper nor route exists.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const SRC = fs.readFileSync(path.join(ROOT, 'web/server/dev/demo.js'), 'utf8');
/** Does demo.js's source say this? (a boolean: a failed match would print the whole file) */
const inDemo = (re) => re.test(SRC);
const submits = await import('../../dev/demo-submits.js');
const { IMAGE_MODELS } = await import(path.join(ROOT, 'src/lib/image-models.js'));

const { fal, segmind } = IMAGE_MODELS['gpt-image-2.6-sunburst'].providers;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString('base64');
const POST = (p, body) => ({ method: 'POST', path: p, body: typeof body === 'string' ? body : JSON.stringify(body) });

test('imageSubmitInputs: the images an edit or a view was drawn from, as the mock received them', () => {
  const edit = POST(`/${fal.edit}`, { prompt: 'a view', image_urls: [`data:image/png;base64,${PNG}`, `data:image/jpeg;base64,${JPG}`] });
  assert.deepEqual(submits.imageSubmitInputs(edit), [PNG, JPG], 'fal, in order');
  const onSegmind = POST(`/v2/${segmind.edit}`, { prompt: 'a view', image_urls: [`data:image/png;base64,${PNG}`] });
  assert.deepEqual(submits.imageSubmitInputs(onSegmind), [PNG], 'Segmind takes the same field');
});

test('imageSubmitInputs: nothing for a text-to-image submit, a render, a GET, or a body it cannot read', () => {
  assert.deepEqual(submits.imageSubmitInputs(POST(`/${fal.t2i}`, { prompt: 'a look' })), []);
  assert.deepEqual(submits.imageSubmitInputs(POST('/submit', { image_urls: [`data:image/png;base64,${PNG}`] })), [], 'a render is not an image submit');
  assert.deepEqual(submits.imageSubmitInputs({ method: 'GET', path: `/${fal.edit}`, body: '' }), []);
  assert.deepEqual(submits.imageSubmitInputs(POST(`/${fal.edit}`, 'not json')), []);
  assert.deepEqual(submits.imageSubmitInputs(POST(`/${fal.edit}`, { image_urls: ['https://example.com/look.png'] })), [], 'only bytes that were sent count');
});

test('llmCallCounts: every prompt is a call, and a profile draft is named by its marker', () => {
  assert.deepEqual(submits.llmCallCounts([]), { total: 0, profile: 0 });
  assert.deepEqual(submits.llmCallCounts(['# SHOWRUNNER\n…', '# CAST PROFILE DRAFT\n\nName: Bea', '# STORYBOARD\n…']), { total: 3, profile: 1 });
});

test('/__demo/image-requests is a GET that hashes what the mocks received (cast-create.spec.ts reads it)', () => {
  assert.ok(inDemo(/import \{[^}]*\bimageSubmitInputs\b[^}]*\} from '\.\/demo-submits\.js'/), 'the helper comes from the shared module');
  assert.ok(inDemo(/app\.get\('\/__demo\/image-requests'/), 'a GET — reading it must never look like a submit');
  assert.ok(!/app\.(post|put)\('\/__demo\/image-requests'/.test(SRC));
  assert.ok(inDemo(/imageSubmitInputs\(/), 'the route reports what the helper found');
  assert.ok(inDemo(/createHash\('sha256'\)/), 'as sha256, so a spec compares bytes, never text');
});

test('/__demo/llm-calls counts the prompts the fake LLM received, in a folder of its own', () => {
  assert.ok(inDemo(/\bFAKE_LLM_DUMP:/), 'every child writes its prompts out (the mock LLM is a CLI — nothing else counts its calls)');
  assert.ok(inDemo(/FAKE_LLM_DUMP:[^\n]*(RUNS_DIR|runs-demo)/), 'under runs-demo, like everything the demo writes');
  assert.ok(inDemo(/app\.get\('\/__demo\/llm-calls'[\s\S]{0,400}llmCallCounts\(/), 'a GET that counts them');
  assert.ok(!/app\.(post|put)\('\/__demo\/llm-calls'/.test(SRC));
});
