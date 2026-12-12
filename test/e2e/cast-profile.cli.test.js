// `npm run cast-profile -- --draft <dir>` end to end: the profile draft is written by the configured
// LLM through the EXISTING complete() (src/lib/llm.js) — here the fake LLM CLI (test/helpers/
// fake-llm.mjs), which answers a `# CAST PROFILE DRAFT` prompt with a canned Markdown profile.
//
//   stdout tail  {ok, draftId, file, chars, provider, model, transport}
//   stderr       ▶ Cast profile — <draftId>
//   disk         <draft>/profile/draft-<N>.md, a NEW file every run (a paid LLM answer is never
//                overwritten)
//
// The LLM is drafted from the DESCRIPTION ONLY — it never sees the images, so no image path or data
// may reach the prompt. And complete()'s typed errors (err.reason: config | refused | truncated | …)
// must SURFACE, never be swallowed into a generic failure: the reason is reported as `reason` in the
// JSON tail or as `reason: <reason>` on stderr.
//
// TDD (red first, leg A1-8): src/cli/cast-profile.js does not exist yet.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runCli, jsonTail } from '../helpers/cli.js';
import { mkTmp } from '../helpers/tmp.js';
import { ROOT } from '../helpers/fixtures.js';
import { armed, pending } from '../helpers/tdd.js';
import { BRIEF, protocolLines, LINE } from '../helpers/cast-fixtures.js';

const SCRIPT = 'src/cli/cast-profile.js';
const cd = await armed(() => import('../../src/lib/cast-draft.js'), ['createDraft']);
const cp = await armed(() => import('../../src/lib/cast-prompts.js'), ['profileStyleFooter']);
const P = pending(fs.existsSync(path.join(ROOT, SCRIPT)) && cd && cp, `A1-8: ${SCRIPT}`);
const TAIL_KEYS = ['ok', 'draftId', 'file', 'chars', 'provider', 'model', 'transport'];

const FAKE = path.join(ROOT, 'test/helpers/fake-llm.mjs');
fs.chmodSync(FAKE, 0o755);
const { dir: TMP, cleanup } = mkTmp('cast-profile-cli');
const STUDIO = path.join(TMP, 'studio');
test.after(cleanup);

const llmEnv = (dump, extra = {}) => ({
  LLM_PROVIDER: 'claude', LLM_TRANSPORT: 'cli', LLM_CLI_BIN: FAKE, LLM_MODEL: 'fake', FAKE_LLM_DUMP: dump,
  CAST_STUDIO_DIR: STUDIO, FAL_KEY: '', SEGMIND_API_KEY: '',
  // The name preflight reads these: never the repo's own profiles/ and elements/references.
  PROFILES_DIR: path.join(TMP, 'profiles'), ELEMENTS_REFERENCES_DIR: path.join(TMP, 'refs'), ...extra,
});
async function newDraft(brief = {}) {
  const { draft, draftDir } = await cd.createDraft(STUDIO, { kind: 'scratch', brief: { ...BRIEF, ...brief }, model: 'gpt-image-2.6-sunburst@fal', now: new Date().toISOString() });
  return { draft, draftDir };
}
const dumped = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')) : []);
const profileDrafts = (draftDir) => {
  const prof = path.join(draftDir, 'profile');
  return fs.existsSync(prof) ? fs.readdirSync(prof).filter((f) => /^draft-\d+\.md$/.test(f)) : [];
};

test('drafts profile/draft-1.md from the description, prints the tail and the ▶ line', P, async () => {
  const { draft, draftDir } = await newDraft();
  const draftBytes = fs.readFileSync(path.join(draftDir, 'draft.json'));
  const dump = path.join(TMP, 'dump-1');
  const { code, stdout, stderr } = await runCli(SCRIPT, ['--draft', draftDir], { env: llmEnv(dump) });
  assert.equal(code, 0, stderr);

  const tail = jsonTail(stdout);
  assert.deepEqual(Object.keys(tail).sort(), [...TAIL_KEYS].sort(), 'exactly the A.3 tail');
  assert.equal(tail.ok, true);
  assert.equal(tail.draftId, draft.id);
  assert.equal(path.resolve(draftDir, tail.file), path.join(draftDir, 'profile', 'draft-1.md'));
  assert.equal(tail.provider, 'claude');
  assert.equal(tail.model, 'fake');
  assert.equal(tail.transport, 'cli');
  const text = fs.readFileSync(path.join(draftDir, 'profile', 'draft-1.md'), 'utf8');
  assert.match(text, /fake-llm cast profile/);
  for (const h of [`# ${BRIEF.name}\n`, '## Personality & voice', '## Behaviour & running gags', '## World & style', "## Do / Don't"]) assert.ok(text.includes(h), h);
  assert.ok(text.includes(cp.profileStyleFooter(BRIEF.style)), 'the style bullet is added when the model left it out');
  assert.equal(tail.chars, text.length);
  assert.deepEqual(fs.readFileSync(path.join(draftDir, 'draft.json')), draftBytes, 'draft.json is never written by the profile CLI');

  assert.ok(protocolLines(stderr).some((l) => LINE.profile.test(l) && l.endsWith(draft.id)), '▶ Cast profile — <draftId>');

  const prompts = dumped(dump);
  assert.equal(prompts.length, 1, 'exactly one LLM call');
  assert.match(prompts[0], /# CAST PROFILE DRAFT/);
  assert.ok(prompts[0].includes(BRIEF.name) && prompts[0].includes(BRIEF.description));
  assert.ok(!/images\/i\d{3}|data:image/.test(prompts[0]), 'the LLM never sees the images');
});

test('a second run writes draft-2.md and never overwrites draft-1.md', P, async () => {
  const { draftDir } = await newDraft();
  const dump = path.join(TMP, 'dump-2');
  assert.equal((await runCli(SCRIPT, ['--draft', draftDir], { env: llmEnv(dump) })).code, 0);
  const one = fs.readFileSync(path.join(draftDir, 'profile', 'draft-1.md'));
  fs.appendFileSync(path.join(draftDir, 'profile', 'draft-1.md'), '\nMY NOTE');
  const second = await runCli(SCRIPT, ['--draft', draftDir], { env: llmEnv(dump) });
  assert.equal(second.code, 0, second.stderr);
  assert.equal(path.resolve(draftDir, jsonTail(second.stdout).file), path.join(draftDir, 'profile', 'draft-2.md'));
  assert.deepEqual(fs.readFileSync(path.join(draftDir, 'profile', 'draft-1.md')), Buffer.concat([one, Buffer.from('\nMY NOTE')]));
});

test('complete()\'s typed error SURFACES (err.reason) — exit 1, no profile file', P, async () => {
  const { draftDir } = await newDraft();
  // The API transport with no key: complete() refuses BEFORE any request, typed reason 'config'.
  const { code, stdout, stderr } = await runCli(SCRIPT, ['--draft', draftDir], {
    env: { LLM_PROVIDER: 'claude', LLM_TRANSPORT: 'api', LLM_MODEL: '', CAST_STUDIO_DIR: STUDIO },
  });
  assert.equal(code, 1);
  assert.match(stdout + stderr, /No LLM API key/, 'the provider\'s own sentence');
  const tail = jsonTail(stdout);
  assert.ok(tail?.reason === 'config' || /reason\W{0,3}config\b/i.test(stderr), 'the typed reason is reported, not swallowed');
  assert.deepEqual(profileDrafts(draftDir), []);
});

test('a blank LLM reply is an error (reason empty) — exit 1, nothing written', P, async () => {
  const { draftDir } = await newDraft();
  const draftBytes = fs.readFileSync(path.join(draftDir, 'draft.json'));
  const dump = path.join(TMP, 'dump-empty');
  const { code, stdout, stderr } = await runCli(SCRIPT, ['--draft', draftDir], { env: llmEnv(dump, { FAKE_LLM_PROFILE: 'empty' }) });
  assert.equal(code, 1);
  assert.equal(dumped(dump).length, 1, 'the LLM was asked once');
  assert.ok(jsonTail(stdout)?.reason === 'empty' || /reason\W{0,3}empty\b/i.test(stderr), 'the typed reason is reported');
  assert.deepEqual(profileDrafts(draftDir), [], 'no empty draft-N.md');
  assert.deepEqual(fs.readFileSync(path.join(draftDir, 'draft.json')), draftBytes);
});

test('a draft with no name → exit 1 BEFORE the LLM is called', P, async () => {
  const { draftDir } = await newDraft({ name: '' });
  const dump = path.join(TMP, 'dump-noname');
  const { code, stderr } = await runCli(SCRIPT, ['--draft', draftDir], { env: llmEnv(dump) });
  assert.equal(code, 1);
  assert.match(stderr, /by name/);
  assert.deepEqual(dumped(dump), [], 'no LLM call');
  assert.deepEqual(profileDrafts(draftDir), []);
});

test('bad arguments → exit 1 and the LLM is never called', P, async () => {
  const dump = path.join(TMP, 'dump-bad');
  for (const args of [[], ['--draft'], ['--draft', path.join(TMP, 'no-such-draft')]]) {
    const { code } = await runCli(SCRIPT, args, { env: llmEnv(dump) });
    assert.equal(code, 1, args.join(' '));
  }
  assert.deepEqual(dumped(dump), [], 'no LLM call was made for a bad argument');
});

test('a saved, saving or discarded draft → exit 1 BEFORE the LLM is called (a profile it can never apply is not paid for)', P, async () => {
  for (const status of ['committed', 'committing', 'discarded']) {
    const { draft, draftDir } = await newDraft();
    await cd.writeDraft(draftDir, { ...draft, status });
    const draftBytes = fs.readFileSync(path.join(draftDir, 'draft.json'));
    const dump = path.join(TMP, `dump-${status}`);
    const { code, stderr } = await runCli(SCRIPT, ['--draft', draftDir], { env: llmEnv(dump) });
    assert.equal(code, 1, status);
    assert.match(stderr, new RegExp(`is ${status}`), status);
    assert.deepEqual(dumped(dump), [], `${status}: ZERO LLM calls`);
    assert.deepEqual(profileDrafts(draftDir), [], `${status}: no profile draft written`);
    assert.deepEqual(fs.readFileSync(path.join(draftDir, 'draft.json')), draftBytes, `${status}: draft.json untouched`);
  }
});

test('an option this CLI does not read (`--draft=<dir>`, a typo) → exit 1 BEFORE the LLM is called', P, async () => {
  const { draftDir } = await newDraft();
  const dump = path.join(TMP, 'dump-unknown');
  for (const args of [[`--draft=${draftDir}`], ['--draft', draftDir, '--modle', 'x']]) {
    const { code, stderr } = await runCli(SCRIPT, args, { env: llmEnv(dump) });
    assert.equal(code, 1, args.join(' '));
    assert.match(stderr, /unknown option/, args.join(' '));
  }
  assert.deepEqual(dumped(dump), [], 'ZERO LLM calls');
  assert.deepEqual(profileDrafts(draftDir), []);
});

test('an extend draft (views for an existing character) → exit 1 BEFORE the LLM is called: its save never changes the profile', P, async () => {
  const { draftDir } = await cd.createDraft(STUDIO, {
    kind: 'extend', brief: { name: 'Ann', description: '', look: '', style: null },
    target: { slug: 'ann', name: 'Ann', heroRef: 'ann-01.png', existingRefs: ['ann-01.png'] },
    model: 'gpt-image-2.6-sunburst@fal', now: new Date().toISOString(),
  });
  const dump = path.join(TMP, 'dump-extend');
  const { code, stderr } = await runCli(SCRIPT, ['--draft', draftDir], { env: llmEnv(dump) });
  assert.equal(code, 1);
  assert.match(stderr, /never changes/);
  assert.deepEqual(dumped(dump), [], 'ZERO LLM calls');
  assert.deepEqual(profileDrafts(draftDir), []);
});

// No standalone command renames a draft, so a profile drafted under a name the save refuses could
// never be applied: the save's own name rules run before the LLM is called.
test('a name the save would refuse (reserved, or a character that already exists) → exit 1 BEFORE the LLM is called', P, async () => {
  fs.mkdirSync(path.join(TMP, 'profiles'), { recursive: true });
  fs.writeFileSync(path.join(TMP, 'profiles', 'taken.md'), '# Taken\n');
  try {
    for (const name of ['new', 'Taken']) {
      const { draftDir } = await newDraft({ name });
      const dump = path.join(TMP, `dump-name-${name}`);
      const { code, stderr } = await runCli(SCRIPT, ['--draft', draftDir], { env: llmEnv(dump) });
      assert.equal(code, 1, name);
      assert.match(stderr, /cannot be saved under its name/, name);
      assert.match(stderr, /LLM was not called/, name);
      assert.deepEqual(dumped(dump), [], `${name}: ZERO LLM calls`);
      assert.deepEqual(profileDrafts(draftDir), [], name);
    }
  } finally { fs.rmSync(path.join(TMP, 'profiles', 'taken.md'), { force: true }); }
});

test('a profile folder that links out of the draft → exit 1 BEFORE the LLM is called, and nothing is written through the link', P, async () => {
  const { draftDir } = await newDraft();
  const outside = path.join(TMP, 'outside-profile');
  fs.mkdirSync(outside, { recursive: true });
  fs.rmSync(path.join(draftDir, 'profile'), { recursive: true, force: true });
  fs.symlinkSync(outside, path.join(draftDir, 'profile'));
  const dump = path.join(TMP, 'dump-linked');
  const { code, stderr } = await runCli(SCRIPT, ['--draft', draftDir], { env: llmEnv(dump) });
  assert.equal(code, 1);
  assert.match(stderr, /links elsewhere/);
  assert.deepEqual(dumped(dump), [], 'ZERO LLM calls');
  assert.deepEqual(fs.readdirSync(outside), [], 'nothing written outside the draft');
});
