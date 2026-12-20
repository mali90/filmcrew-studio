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
import { pathToFileURL } from 'node:url';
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

for (const fault of ['lost', '502', '504']) {
  test(`a paid API profile is sent once even on ${fault}, including the Studio worker`, P, async () => {
    const { draft, draftDir } = await newDraft();
    const trace = path.join(TMP, 'profile-posts-' + fault);
    const stub = path.join(TMP, 'profile-api-' + fault + '.mjs');
    fs.writeFileSync(stub, `
      import fs from 'node:fs';
      globalThis.fetch = async (_url, init) => {
        fs.appendFileSync(process.env.MOCK_POSTS, init.method + '\\n');
        if (process.env.MOCK_FAULT === 'lost') throw new TypeError('fetch failed');
        return new Response('Bad gateway', { status: Number(process.env.MOCK_FAULT) });
      };
    `);
    const worker = fault !== '502';
    if (worker) await askFor(draft, draftDir);
    const result = await runCli(SCRIPT, ['--draft', draftDir, ...(worker ? ['--server', '--job', 'p1'] : [])], {
      env: llmEnv(TMP, { LLM_TRANSPORT: 'api', ANTHROPIC_API_KEY: 'mock-key', MOCK_POSTS: trace, MOCK_FAULT: fault,
        NODE_OPTIONS: '--import=' + pathToFileURL(stub).href }),
    });
    assert.equal(result.code, 1, result.stderr);
    assert.deepEqual(fs.readFileSync(trace, 'utf8').trim().split('\n'), ['POST']);
    if (worker) assert.equal(journalOf(draftDir).state, 'failed');
    assert.deepEqual(profileDrafts(draftDir), []);
  });
}

test('an active Studio edit blocks a standalone redraft before spending, a blank edit does not', P, async () => {
  const { draftDir } = await newDraft();
  const dump = path.join(TMP, 'dump-preserve-edit');
  const file = path.join(draftDir, 'profile', 'edited.md');
  const before = '# Pip\nMy own notes\n';
  fs.writeFileSync(file, before);
  const request = () => runCli(SCRIPT, ['--draft', draftDir], { env: llmEnv(dump) });
  const result = await request();
  assert.equal(dumped(dump).length, 0);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /edited\.md/);
  assert.deepEqual(profileDrafts(draftDir), []);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  fs.writeFileSync(file, ' \n');
  assert.equal((await request()).code, 0);
  assert.equal(dumped(dump).length, 1);
});

test('a high-numbered last answer blocks both modes before any profile purchase', P, async () => {
  const dump = path.join(TMP, 'dump-max-profiles');
  for (const worker of [false, true]) {
    const { draft, draftDir } = await newDraft();
    if (worker) await askFor(draft, draftDir);
    const last = path.join(draftDir, 'profile', 'draft-999.md');
    fs.writeFileSync(last, 'Keep this');
    const result = await runCli(SCRIPT, ['--draft', draftDir, ...(worker ? ['--server', '--job', 'p1'] : [])], { env: llmEnv(dump) });
    assert.equal(dumped(dump).length, 0);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /999/);
    assert.equal(fs.readFileSync(last, 'utf8'), 'Keep this');
    assert.equal(journalOf(draftDir), null);
    assert.deepEqual(profileDrafts(draftDir), ['draft-999.md']);
  }
});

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

// ── server-driven mode (leg A2-1): `--draft <dir> --server --job p<N>` ──────
// The web server drafts a profile through this same CLI, but it cannot let the CLI hold the draft's
// writer lock for the length of an LLM call: every studio write on that draft (a PATCH, a selection,
// a batch) would answer 409 until the LLM came back. So `--server` mirrors `cast-images --batch`: no
// lock, never draft.json, only a NEW profile/draft-N.md — and the job's own journal,
// profile/p<N>.journal.json, claimed (with this worker's pid) before the LLM call, after checking that
// draft.json still asks for that job, and ended with the file it wrote. The server refuses commit and
// discard while the profile job is pending instead. Every pre-LLM refusal still runs in this mode, and
// the standalone run is unchanged (it still waits its turn on the lock, and keeps no journal).
const lockDir = (draftDir) => path.join(draftDir, '.writer.lock');
const journalOf = (draftDir, job = 'p1') => {
  const f = path.join(draftDir, 'profile', `${job}.journal.json`);
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
};
/** draft.json asking for web profile job `job` (as the server records it before it queues the job). */
async function askFor(draft, draftDir, job = 'p1', state = 'queued') {
  const n = Number(job.slice(1));
  await cd.writeDraft(draftDir, { ...draft, seq: { ...draft.seq, profile: n }, profile: { ...draft.profile, state, jobId: `cast:${draft.id}/${job}`, serverPid: process.pid, error: null } });
  return cd.readDraft(draftDir);
}
/** A writer lock held by a LIVE process (this test's own pid), as a terminal command leaves it. */
function holdLock(draftDir, command = 'cast-images') {
  fs.mkdirSync(lockDir(draftDir));
  fs.writeFileSync(path.join(lockDir(draftDir), 'owner.json'), `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), command })}\n`);
  return fs.readFileSync(path.join(lockDir(draftDir), 'owner.json'));
}

test('A2-1 (a): STANDALONE, while another command holds the writer lock → exit 1 with the lock\'s own message, ZERO LLM calls', P, async () => {
  const { draftDir } = await newDraft();
  holdLock(draftDir);
  try {
    const dump = path.join(TMP, 'dump-a21-locked');
    const { code, stderr } = await runCli(SCRIPT, ['--draft', draftDir], { env: llmEnv(dump) });
    assert.equal(code, 1);
    assert.match(stderr, /already working on draft/, 'the lock\'s own refusal, not a generic failure');
    assert.deepEqual(dumped(dump), [], 'ZERO LLM calls');
    assert.deepEqual(profileDrafts(draftDir), []);
  } finally { fs.rmSync(lockDir(draftDir), { recursive: true, force: true }); }
});

test('A2-1 (b): --server with the lock held → exit 0, writes profile/draft-1.md, the unchanged tail and the job\'s journal; the lock and draft.json are untouched', P, async () => {
  const { draft: d0, draftDir } = await newDraft();
  const draft = await askFor(d0, draftDir);
  const owner = holdLock(draftDir, 'the web studio');
  const draftBytes = fs.readFileSync(path.join(draftDir, 'draft.json'));
  try {
    const dump = path.join(TMP, 'dump-a21-server');
    const { code, stdout, stderr } = await runCli(SCRIPT, ['--draft', draftDir, '--server', '--job', 'p1'], { env: llmEnv(dump) });
    assert.equal(code, 0, stderr);
    const tail = jsonTail(stdout);
    assert.deepEqual(Object.keys(tail).sort(), [...TAIL_KEYS].sort(), 'exactly the A.3 tail — the server reads it on exit 0');
    assert.equal(tail.ok, true);
    assert.equal(tail.draftId, draft.id);
    assert.equal(tail.file, 'profile/draft-1.md', 'draft-relative, as the server records it');
    assert.ok(fs.existsSync(path.join(draftDir, 'profile', 'draft-1.md')));
    assert.equal(dumped(dump).length, 1, 'exactly one LLM call');
    assert.ok(fs.existsSync(lockDir(draftDir)), 'the lock is not taken, broken or removed');
    assert.deepEqual(fs.readFileSync(path.join(lockDir(draftDir), 'owner.json')), owner, 'the holder is unchanged');
    assert.deepEqual(fs.readFileSync(path.join(draftDir, 'draft.json')), draftBytes, 'draft.json is the server\'s alone');
    assert.ok(protocolLines(stderr).some((l) => LINE.profile.test(l) && l.endsWith(draft.id)), 'the ▶ Cast profile line still prints');
    const j = journalOf(draftDir);
    assert.equal(j.state, 'done', 'the job\'s journal is ended');
    assert.equal(j.jobId, `cast:${draft.id}/p1`);
    assert.equal(j.file, 'profile/draft-1.md', 'naming the file THIS job wrote');
    assert.ok(Number.isInteger(j.pid) && j.pid !== process.pid, 'the worker\'s own pid');
    assert.equal(j.provider, 'claude');
    assert.ok(j.startedAt && j.endedAt);
  } finally { fs.rmSync(lockDir(draftDir), { recursive: true, force: true }); }
});

test('A2-1 (c): --server keeps every pre-LLM refusal — discarded, committed, committing, nameless, an extend draft, a linked profile folder → exit 1, ZERO LLM calls', P, async () => {
  const cases = [];
  for (const status of ['discarded', 'committed', 'committing']) {
    const { draft, draftDir } = await newDraft();
    await cd.writeDraft(draftDir, { ...draft, status });
    cases.push({ what: status, draftDir, match: new RegExp(`is ${status}`) });
  }
  cases.push({ what: 'no name', draftDir: (await newDraft({ name: '' })).draftDir, match: /by name/ });
  const ext = await cd.createDraft(STUDIO, {
    kind: 'extend', brief: { name: 'Ann', description: '', look: '', style: null },
    target: { slug: 'ann', name: 'Ann', heroRef: 'ann-01.png', existingRefs: ['ann-01.png'] },
    model: 'gpt-image-2.6-sunburst@fal', now: new Date().toISOString(),
  });
  cases.push({ what: 'extend', draftDir: ext.draftDir, match: /never changes/ });
  const linked = (await newDraft()).draftDir;
  const outside = path.join(TMP, 'outside-profile-server');
  fs.mkdirSync(outside, { recursive: true });
  fs.rmSync(path.join(linked, 'profile'), { recursive: true, force: true });
  fs.symlinkSync(outside, path.join(linked, 'profile'));
  cases.push({ what: 'linked profile folder', draftDir: linked, match: /links elsewhere/ });

  for (const c of cases) {
    const bytes = fs.readFileSync(path.join(c.draftDir, 'draft.json'));
    const dump = path.join(TMP, `dump-a21-refuse-${c.what.replace(/\W+/g, '-')}`);
    const { code, stderr } = await runCli(SCRIPT, ['--draft', c.draftDir, '--server', '--job', 'p1'], { env: llmEnv(dump) });
    assert.equal(code, 1, c.what);
    assert.match(stderr, c.match, c.what);
    assert.deepEqual(dumped(dump), [], `${c.what}: ZERO LLM calls`);
    assert.deepEqual(fs.readFileSync(path.join(c.draftDir, 'draft.json')), bytes, `${c.what}: draft.json untouched`);
    if (c.what !== 'linked profile folder') assert.equal(journalOf(c.draftDir), null, `${c.what}: the job was never claimed`);
  }
  assert.deepEqual(fs.readdirSync(outside), [], 'nothing written through the link');
});

test('A2-1 (d): --server takes no value — `--server foo` and `--server=x` → exit 1 BEFORE the LLM is called', P, async () => {
  const { draft, draftDir } = await newDraft();
  await askFor(draft, draftDir);
  const dump = path.join(TMP, 'dump-a21-value');
  for (const args of [['--draft', draftDir, '--server', 'foo', '--job', 'p1'], ['--server', 'yes', '--draft', draftDir, '--job', 'p1']]) {
    const { code, stderr } = await runCli(SCRIPT, args, { env: llmEnv(dump) });
    assert.equal(code, 1, args.join(' '));
    assert.match(stderr, /--server takes no value/, `${args.join(' ')}: refused for its VALUE, not as an unknown flag`);
  }
  const eq = await runCli(SCRIPT, ['--draft', draftDir, '--server=x', '--job', 'p1'], { env: llmEnv(dump) });
  assert.equal(eq.code, 1);
  assert.match(eq.stderr, /unknown option --server=x|--server takes no value/);
  assert.deepEqual(dumped(dump), [], 'ZERO LLM calls');
  assert.deepEqual(profileDrafts(draftDir), []);
  // the control: the same flag WITHOUT a value is accepted, so the refusals above were about the value
  const ok = await runCli(SCRIPT, ['--draft', draftDir, '--server', '--job', 'p1'], { env: llmEnv(path.join(TMP, 'dump-a21-value-ok')) });
  assert.equal(ok.code, 0, ok.stderr);
});

// A web profile job holds no lock while it calls the LLM; a standalone run holds the lock — so it is
// the standalone run that must look: while the web job may still write its answer (its worker alive,
// or still in a live server's queue), a second paid answer from here would race it.
test('A2-1 (h): STANDALONE while a web profile job is pending (queued in a live server, or its worker alive) → exit 1, ZERO LLM calls; once that job is over it runs', P, async () => {
  const { draft, draftDir } = await newDraft();
  const dump = path.join(TMP, 'dump-a21-race');
  // queued in a live server's queue (this test process stands in for the server)
  await askFor(draft, draftDir, 'p1', 'queued');
  let r = await runCli(SCRIPT, ['--draft', draftDir], { env: llmEnv(dump) });
  assert.equal(r.code, 1, r.stderr);
  assert.match(r.stderr, /profile draft is still being written for this draft in the web app/);
  // the server is gone, but its worker claimed the job and is alive (this process again)
  const d2 = await cd.readDraft(draftDir);
  await cd.writeDraft(draftDir, { ...d2, profile: { ...d2.profile, state: 'running', serverPid: 2 ** 22 + 12345 } });
  fs.writeFileSync(path.join(draftDir, 'profile', 'p1.journal.json'), JSON.stringify({ v: 1, jobId: `cast:${draft.id}/p1`, pid: process.pid, state: 'running' }));
  r = await runCli(SCRIPT, ['--draft', draftDir], { env: llmEnv(dump) });
  assert.equal(r.code, 1, r.stderr);
  assert.match(r.stderr, /still being written/);
  assert.deepEqual(dumped(dump), [], 'ZERO LLM calls');
  assert.deepEqual(profileDrafts(draftDir), []);
  // that job stopped on an error: nothing is pending, so a standalone draft runs
  fs.writeFileSync(path.join(draftDir, 'profile', 'p1.journal.json'), JSON.stringify({ v: 1, jobId: `cast:${draft.id}/p1`, pid: 2 ** 22 + 12345, state: 'failed', error: 'refused' }));
  r = await runCli(SCRIPT, ['--draft', draftDir], { env: llmEnv(dump) });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(dumped(dump).length, 1);
});

// With LLM_TRANSPORT=cli the LLM call is a provider CLI this process spawns. A cancel (SIGTERM from the
// web app's queue) must stop THAT too, and this process must exit only once it has: otherwise the
// queue starts the next LLM job while the cancelled one is still working — and maybe billing — with
// nobody left to record its answer.
test('A2-1 (i): SIGTERM while the provider CLI is running → that CLI is stopped too, BEFORE cast-profile exits', P, async () => {
  const { spawn } = await import('node:child_process');
  const { draft, draftDir } = await newDraft();
  await askFor(draft, draftDir);
  const pidFile = path.join(TMP, 'provider-cli.pid');
  const provider = path.join(TMP, 'slow-provider-cli.mjs');
  fs.writeFileSync(provider, `#!/usr/bin/env node\nimport fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetTimeout(() => {}, 60000);\n`);
  fs.chmodSync(provider, 0o755);
  const child = spawn(process.execPath, [path.join(ROOT, SCRIPT), '--draft', draftDir, '--server', '--job', 'p1'], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, DOTENV_CONFIG_PATH: '/nonexistent/.env.for.tests', LOG_LEVEL: 'error', ANTHROPIC_API_KEY: '', LLM_API_KEY: '', ...llmEnv(path.join(TMP, 'dump-a21-sigterm'), { LLM_CLI_BIN: provider }) },
  });
  const exited = new Promise((resolve) => child.on('close', resolve));
  const t0 = Date.now();
  while (!fs.existsSync(pidFile) && Date.now() - t0 < 15000) await new Promise((r) => setTimeout(r, 25));
  assert.ok(fs.existsSync(pidFile), 'the provider CLI started');
  const providerPid = Number(fs.readFileSync(pidFile, 'utf8'));
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
  try {
    assert.ok(alive(providerPid));
    child.kill('SIGTERM');
    await exited;
    assert.ok(!alive(providerPid), 'the provider CLI was stopped before cast-profile exited');
    assert.deepEqual(profileDrafts(draftDir), [], 'no answer was written');
    assert.equal(journalOf(draftDir).state, 'running', 'its journal says it never finished — the server reports "may have been called"');
  } finally { if (alive(providerPid)) process.kill(providerPid, 'SIGKILL'); }
});

test('A2-1 (e): the job flag — --server without --job, a malformed job, or --job without --server → exit 1, ZERO LLM calls, nothing claimed', P, async () => {
  const { draft, draftDir } = await newDraft();
  await askFor(draft, draftDir);
  const dump = path.join(TMP, 'dump-a21-job');
  for (const [args, said] of [
    [['--draft', draftDir, '--server'], /--server needs --job/],
    [['--draft', draftDir, '--server', '--job', 'x1'], /--server needs --job/],
    [['--draft', draftDir, '--server', '--job', 'p'], /--server needs --job/],
    [['--draft', draftDir, '--server', '--job'], /--server needs --job/],
    [['--draft', draftDir, '--job', 'p1'], /--job is only for --server/],
  ]) {
    const { code, stderr } = await runCli(SCRIPT, args, { env: llmEnv(dump) });
    assert.equal(code, 1, args.join(' '));
    assert.match(stderr, said, args.join(' '));
  }
  assert.deepEqual(dumped(dump), [], 'ZERO LLM calls');
  assert.equal(journalOf(draftDir), null);
  assert.deepEqual(profileDrafts(draftDir), []);
});

// runBatch's rule for a profile: the child runs only the job draft.json still asks for (one the server
// ended, cancelled or replaced meanwhile buys no LLM call), and a job runs once (its journal exists).
test('A2-1 (f): --server runs only the job draft.json asks for, and only once — another job, an ended one, or one already claimed → exit 1, ZERO LLM calls', P, async () => {
  const dump = path.join(TMP, 'dump-a21-claim');
  const { draft: a, draftDir: aDir } = await newDraft();
  await askFor(a, aDir, 'p2'); // draft.json asks for p2, not p1
  const { draft: b, draftDir: bDir } = await newDraft();
  await askFor(b, bDir, 'p1', 'failed'); // p1 has ended (the server settled it)
  const { draft: c, draftDir: cDir } = await newDraft();
  await askFor(c, cDir, 'p1');
  fs.writeFileSync(path.join(cDir, 'profile', 'p1.journal.json'), `${JSON.stringify({ v: 1, jobId: `cast:${c.id}/p1`, pid: 1, state: 'done', file: 'profile/draft-9.md' })}\n`);
  const claimed = fs.readFileSync(path.join(cDir, 'profile', 'p1.journal.json'));
  for (const [dir, said] of [[aDir, /no longer asks for profile job p1/], [bDir, /no longer asks for profile job p1/], [cDir, /already run/]]) {
    const { code, stderr } = await runCli(SCRIPT, ['--draft', dir, '--server', '--job', 'p1'], { env: llmEnv(dump) });
    assert.equal(code, 1, stderr);
    assert.match(stderr, said);
    assert.match(stderr, /LLM was not called/);
    assert.deepEqual(profileDrafts(dir), [], 'no profile written');
  }
  assert.equal(journalOf(aDir), null, 'an unlisted job is never claimed');
  assert.equal(journalOf(bDir), null);
  assert.deepEqual(fs.readFileSync(path.join(cDir, 'profile', 'p1.journal.json')), claimed, 'a claimed job\'s journal is never replaced');
  assert.deepEqual(dumped(dump), [], 'ZERO LLM calls');
});

test('A2-1 (g): an LLM that answers nothing ends the claimed job `failed` in its journal, with the reason — no profile written', P, async () => {
  const { draft, draftDir } = await newDraft();
  await askFor(draft, draftDir);
  const dump = path.join(TMP, 'dump-a21-empty');
  const { code, stderr } = await runCli(SCRIPT, ['--draft', draftDir, '--server', '--job', 'p1'], { env: llmEnv(dump, { FAKE_LLM_PROFILE: 'empty' }) });
  assert.equal(code, 1, stderr);
  assert.equal(dumped(dump).length, 1, 'the LLM was called');
  const j = journalOf(draftDir);
  assert.equal(j.state, 'failed');
  assert.match(j.error, /empty profile/);
  assert.equal(j.reason, 'empty');
  assert.ok(j.endedAt);
  assert.deepEqual(profileDrafts(draftDir), []);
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
