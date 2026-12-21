// src/lib/cast-commit.js — saving a draft as a character. Config-free and file-only: the web server
// runs it in-process (lazily imported) and `cast-draft commit` calls the same functions.
//
//   planCommit({draft, draftDir, refsDir, profilesDir, roster, existingRefs}) → {mode, slug, files, profile, conflicts}
//   applyCommit(plan) → {slug, files, profile, mode}   (idempotent)
//
// Rules (tech-design A.3 "Commit rules") and the A.4 scenarios they close:
//   * name passes SAFE_NAME and is not "new"; create mode requires that no profile exists.
//   * create writes <slug>-01 (the hero) then the views in selection order; append numbers from the
//     highest existing + 1 and never touches an existing file; at most 7 references in total (#10).
//   * PREFIX TAKEOVER is refused (#11): a new slug that would change the owner of an existing
//     reference (refOwner, src/lib/cast-refs.js) — "ann-marie" taking ann's "ann-marie-01" — is a
//     conflict, and nothing is written.
//   * write order: mark `committing` → copy each file to a temp name and rename (same SHA at the
//     target = already done; different SHA = 409, never an overwrite) → `.txt` sidecars → the
//     profile with exclusive create → the character file → `committed`. Commit twice, or again after
//     a crash, and the result is the same (#12).
//   * the profile comes from edited.md, else the latest LLM draft, else the Wren-style template, and
//     is capped at 4000 characters (profiles ride every planner prompt).
//
// The studio root is the draft's grand-parent (`<studio>/drafts/<id>`); the character file lands at
// `<studio>/characters/<slug>.json`. `studioDir` is also passed explicitly below, for an
// implementation that prefers it as an argument.
//
// Written red first (leg A1-6); the later tests pin the SAFE_NAME parity with routes/cast.js and the
// config-free static import graph.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { mkTmp } from '../helpers/tmp.js';
import { armed, pending } from '../helpers/tdd.js';
import { ROOT } from '../helpers/fixtures.js';

const cc = await armed(() => import('../../src/lib/cast-commit.js'), ['planCommit', 'applyCommit', 'writeCharacterMeta']);
const cd = await armed(() => import('../../src/lib/cast-draft.js'), ['createDraft', 'readDraft', 'writeDraft']);
const cp = await armed(() => import('../../src/lib/cast-prompts.js'), ['profileTemplate']);
const png = await armed(() => import('../helpers/png.js'), ['solidPng']);
const P = pending(cc && cd && cp && png, 'A1-6: src/lib/cast-commit.js');
const { planCommit, applyCommit, writeCharacterMeta } = cc ?? {};

const NOW = '2026-12-12T10:00:00.000Z';
const MODEL = 'gpt-image-2.6-sunburst@fal';
const COLORS = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0], [0, 255, 255], [255, 0, 255], [9, 9, 9], [200, 100, 50]];
const imgBytes = (n) => png.solidPng(4, 4, COLORS[n % COLORS.length]);
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const shaFile = (f) => sha(fs.readFileSync(f));

const refuses = (fn, check) => assert.rejects(async () => fn(), check);
const status = (code) => (e) => { assert.equal(e.statusCode, code, `${e.message} → ${code}`); return true; };

/**
 * A studio on disk with a draft whose images are done, plus refs/profiles dirs.
 * `views` names the view of each extra image (i002…); i001 is the hero look.
 */
async function setup({ name = 'Bea', roster = [], refs = {}, profiles = {}, views = ['three-quarter', 'full-body'], selection, descriptions, mutate } = {}) {
  const { dir, cleanup } = mkTmp('cast-commit');
  const studio = path.join(dir, 'studio');
  const refsDir = path.join(dir, 'refs');
  const profilesDir = path.join(dir, 'profiles');
  fs.mkdirSync(refsDir, { recursive: true });
  fs.mkdirSync(profilesDir, { recursive: true });
  for (const [f, buf] of Object.entries(refs)) fs.writeFileSync(path.join(refsDir, f), buf);
  for (const [slug, text] of Object.entries(profiles)) fs.writeFileSync(path.join(profilesDir, `${slug}.md`), text);

  const { draft, draftDir } = await cd.createDraft(studio, {
    kind: 'scratch', model: MODEL, now: NOW,
    brief: { name, description: 'A night-shift baker who sings to her dough', look: 'short silver hair, round glasses', style: '3d-animated' },
  });
  fs.mkdirSync(path.join(draftDir, 'images'), { recursive: true });
  const all = [null, ...views];
  const images = all.map((view, n) => {
    const id = `i${String(n + 1).padStart(3, '0')}`;
    const bytes = imgBytes(n);
    fs.writeFileSync(path.join(draftDir, 'images', `${id}.png`), bytes);
    return {
      id, batchId: 'b001', role: view ? 'view' : 'look', view, parentId: view ? 'i001' : null, file: `images/${id}.png`,
      prompt: 'p', status: 'done', error: null,
      provenance: { source: 'generated', origin: null, model: MODEL, provider: 'fal', target: 't', requestId: `req_${n + 2}`, seed: null,
        width: 4, height: 4, sha256: sha(bytes), submits: 1, submittedAt: NOW, completedAt: NOW, estUsd: 0.0527, billedUsd: null },
    };
  });
  let d = {
    ...draft,
    seq: { ...draft.seq, image: images.length, batch: 1 },
    batches: [{ id: 'b001', kind: 'looks', jobId: `cast:${draft.id}/b001`, queueId: null, pid: null, state: 'done', model: MODEL, provider: 'fal', imageIds: images.map((x) => x.id), parentId: null, instruction: null, estUsd: 0.1, billedUsd: null, error: null, createdAt: NOW, startedAt: NOW, endedAt: NOW }],
    images,
    selection: selection ?? { hero: 'i001', views: images.slice(1).map((x) => x.id), descriptions: descriptions ?? { i002: 'Bea, three-quarter view' } },
  };
  if (mutate) d = mutate(d, { draftDir }) ?? d;
  await cd.writeDraft(draftDir, d);
  const args = { draft: d, draftDir, refsDir, profilesDir, roster, existingRefs: fs.readdirSync(refsDir), studioDir: studio };
  return { dir, cleanup, studio, refsDir, profilesDir, draftDir, draft: d, args };
}

const refsList = (refsDir) => fs.readdirSync(refsDir).sort();
const basenames = (files) => files.map((f) => path.basename(f.to));
const charFile = (studio, slug) => path.join(studio, 'characters', `${slug}.json`);

test('create cannot acquire a loose reference before planning or while waiting for the save lock', P, async (t) => {
  for (const file of ['bea-00.png', 'Bea.jpg', 'bea-spare.webp']) {
    const s = await setup();
    t.after(s.cleanup);
    const original = await planCommit(s.args);
    assert.deepEqual(original.conflicts, []);
    fs.writeFileSync(path.join(s.refsDir, file), imgBytes(6));
    const before = snapshot(s.refsDir, s.profilesDir, s.draftDir);
    await refuses(() => applyCommit(original), status(409));
    const now = await planCommit(s.args);
    assert.ok(now.conflicts.some((c) => c.file === file), file);
    await refuses(() => applyCommit(now), status(409));
    assert.deepEqual(snapshot(s.refsDir, s.profilesDir, s.draftDir), before);
  }
});

test('matching bytes at an unrecorded destination do not establish ownership', P, async (t) => {
  const s = await setup();
  t.after(s.cleanup);
  const planned = await planCommit(s.args);
  const hero = planned.files[0];
  fs.copyFileSync(path.join(s.draftDir, hero.from), hero.to);
  const before = snapshot(s.refsDir, s.profilesDir, s.draftDir);
  await refuses(() => applyCommit(planned), status(409));
  assert.ok((await planCommit(s.args)).conflicts.some((c) => c.file === 'bea-01.png'));
  assert.deepEqual(snapshot(s.refsDir, s.profilesDir, s.draftDir), before);
});

for (const placed of [false, true]) {
  test(`resuming a create rejects extra references ${placed ? 'after' : 'before'} placing the profile`, P, async (t) => {
    const s = await setup();
    t.after(s.cleanup);
    await applyCommit(await planCommit(s.args));
    const profile = path.join(s.profilesDir, 'bea.md');
    const expected = fs.readFileSync(profile);
    fs.rmSync(charFile(s.studio, 'bea'));
    if (!placed) fs.rmSync(profile);
    await rewindToCommitting(s.draftDir);
    const resume = await planCommit({ ...s.args, draft: await cd.readDraft(s.draftDir) });
    assert.deepEqual(resume.conflicts, []);
    const extra = path.join(s.refsDir, 'bea-00.png');
    fs.writeFileSync(extra, imgBytes(6));
    const before = snapshot(s.refsDir, s.profilesDir, s.draftDir);
    await refuses(() => applyCommit(resume), status(409));
    assert.deepEqual(snapshot(s.refsDir, s.profilesDir, s.draftDir), before);
    assert.equal(fs.existsSync(charFile(s.studio, 'bea')), false);
    assert.equal((await cd.readDraft(s.draftDir)).status, 'committing');
    fs.rmSync(extra);
    assert.equal((await applyCommit(resume)).ok, true);
    assert.deepEqual(fs.readFileSync(profile), expected);
  });
}

// ── create ──────────────────────────────────────────────────────────────────
test('create: the hero becomes <slug>-01, then the views in selection order; nothing conflicts', P, async () => {
  const s = await setup();
  try {
    const plan = await planCommit(s.args);
    assert.equal(plan.mode, 'create');
    assert.equal(plan.slug, 'bea');
    assert.deepEqual(plan.conflicts, []);
    assert.deepEqual(basenames(plan.files), ['bea-01.png', 'bea-02.png', 'bea-03.png']);
    for (const [k, f] of plan.files.entries()) {
      assert.equal(path.resolve(s.draftDir, f.from), path.join(s.draftDir, 'images', `i00${k + 1}.png`), 'from = the draft image');
      assert.equal(path.dirname(path.resolve(f.to)), s.refsDir, 'to = the references folder');
    }
  } finally { s.cleanup(); }
});

test('apply (create): refs + one-line sidecars + profile + character file, and the draft is committed', P, async () => {
  const s = await setup();
  try {
    const result = await applyCommit(await planCommit(s.args));
    assert.equal(result.slug, 'bea');
    assert.equal(result.mode, 'create');
    assert.deepEqual(basenames(result.files), ['bea-01.png', 'bea-02.png', 'bea-03.png']);
    assert.ok(result.profile, 'the profile is reported');

    for (const [k, f] of ['bea-01', 'bea-02', 'bea-03'].entries()) {
      const target = path.join(s.refsDir, `${f}.png`);
      assert.equal(shaFile(target), sha(imgBytes(k)), `${f}.png is byte-identical to i00${k + 1}`);
      const side = fs.readFileSync(path.join(s.refsDir, `${f}.txt`), 'utf8');
      assert.equal(side.trim().split('\n').length, 1, `${f}.txt is one line (elements.js reads only line 1)`);
      assert.match(side, /Bea/);
    }
    assert.match(fs.readFileSync(path.join(s.refsDir, 'bea-02.txt'), 'utf8'), /Bea, three-quarter view/, 'the chosen description is used');
    assert.deepEqual(refsList(s.refsDir), ['bea-01.png', 'bea-01.txt', 'bea-02.png', 'bea-02.txt', 'bea-03.png', 'bea-03.txt'], 'no temp file left');

    const profile = fs.readFileSync(path.join(s.profilesDir, 'bea.md'), 'utf8');
    assert.ok(profile.startsWith('# Bea'), 'no LLM draft yet → the Wren-style template');

    const ch = JSON.parse(fs.readFileSync(charFile(s.studio, 'bea'), 'utf8'));
    assert.equal(ch.v, 1);
    assert.equal(ch.slug, 'bea');
    assert.equal(ch.name, 'Bea');
    assert.equal(ch.style, '3d-animated');
    assert.equal(ch.imageModel, MODEL);
    assert.deepEqual(ch.brief, { description: 'A night-shift baker who sings to her dough', look: 'short silver hair, round glasses' });
    assert.deepEqual(ch.draftIds, [s.draft.id]);
    assert.deepEqual(ch.refs.map((r) => [path.basename(r.file), r.imageId, r.source, r.draftId, r.model]),
      [['bea-01.png', 'i001', 'generated', s.draft.id, MODEL], ['bea-02.png', 'i002', 'generated', s.draft.id, MODEL], ['bea-03.png', 'i003', 'generated', s.draft.id, MODEL]]);
    assert.deepEqual(ch.refs.map((r) => r.sha256), [0, 1, 2].map((k) => sha(imgBytes(k))));
    assert.deepEqual(ch.refs.slice(1).map((r) => r.view), ['three-quarter', 'full-body']);
    assert.ok(ch.createdAt && ch.updatedAt);

    const d = await cd.readDraft(s.draftDir);
    assert.equal(d.status, 'committed');
    assert.equal(d.commit.slug, 'bea');
    assert.equal(d.commit.mode, 'create');
    assert.equal(d.commit.files.length, 3);
    for (const f of d.commit.files) assert.ok(f.from && f.to && /^[0-9a-f]{64}$/.test(f.sha256), 'every file recorded with its sha256');
    assert.equal(path.basename(d.commit.profileFile), 'bea.md');
    assert.ok(d.commit.startedAt && d.commit.committedAt);
  } finally { s.cleanup(); }
});

// ── the profile source ──────────────────────────────────────────────────────
test('profile source: edited.md wins over any LLM draft', P, async () => {
  const s = await setup({ mutate: (d, { draftDir }) => {
    fs.mkdirSync(path.join(draftDir, 'profile'), { recursive: true });
    fs.writeFileSync(path.join(draftDir, 'profile', 'draft-1.md'), '# Bea\n\nLLM DRAFT ONE\n');
    fs.writeFileSync(path.join(draftDir, 'profile', 'edited.md'), '# Bea\n\nHAND EDITED\n');
    return { ...d, profile: { state: 'edited', jobId: null, drafts: [{ n: 1, file: 'profile/draft-1.md', at: NOW, provider: 'claude', model: 'x' }], file: 'profile/edited.md', error: null } };
  } });
  try {
    await applyCommit(await planCommit(s.args));
    assert.match(fs.readFileSync(path.join(s.profilesDir, 'bea.md'), 'utf8'), /HAND EDITED/);
  } finally { s.cleanup(); }
});

test('profile source: the LATEST LLM draft when nothing was edited', P, async () => {
  const s = await setup({ mutate: (d, { draftDir }) => {
    fs.mkdirSync(path.join(draftDir, 'profile'), { recursive: true });
    fs.writeFileSync(path.join(draftDir, 'profile', 'draft-1.md'), '# Bea\n\nLLM DRAFT ONE\n');
    fs.writeFileSync(path.join(draftDir, 'profile', 'draft-2.md'), '# Bea\n\nLLM DRAFT TWO\n');
    return { ...d, profile: { state: 'ready', jobId: null, drafts: [{ n: 1, file: 'profile/draft-1.md', at: NOW, provider: 'claude', model: 'x' }, { n: 2, file: 'profile/draft-2.md', at: NOW, provider: 'claude', model: 'x' }], file: 'profile/draft-2.md', error: null } };
  } });
  try {
    await applyCommit(await planCommit(s.args));
    const text = fs.readFileSync(path.join(s.profilesDir, 'bea.md'), 'utf8');
    assert.match(text, /LLM DRAFT TWO/);
    assert.doesNotMatch(text, /LLM DRAFT ONE/);
  } finally { s.cleanup(); }
});

test('profile source: the Wren-style template when there is no draft at all', P, async () => {
  const s = await setup();
  try {
    await applyCommit(await planCommit(s.args));
    assert.equal(fs.readFileSync(path.join(s.profilesDir, 'bea.md'), 'utf8').trim(), cp.profileTemplate('Bea').trim());
  } finally { s.cleanup(); }
});

test('the profile is capped at 4000 characters (it rides every planner prompt)', P, async () => {
  const s = await setup({ mutate: (d, { draftDir }) => {
    fs.mkdirSync(path.join(draftDir, 'profile'), { recursive: true });
    fs.writeFileSync(path.join(draftDir, 'profile', 'edited.md'), `# Bea\n\n${'word '.repeat(2000)}`);
    return { ...d, profile: { ...d.profile, state: 'edited', file: 'profile/edited.md' } };
  } });
  try {
    await applyCommit(await planCommit(s.args));
    const text = fs.readFileSync(path.join(s.profilesDir, 'bea.md'), 'utf8');
    assert.ok(text.length <= 4000, `${text.length} chars`);
    assert.ok(text.startsWith('# Bea'));
  } finally { s.cleanup(); }
});

// ── A.4 #12: idempotence, crash recovery, different content at the target ──
test('#12 commit twice → the same result, nothing rewritten, no extra files', P, async () => {
  const s = await setup();
  try {
    const first = await applyCommit(await planCommit(s.args));
    const listing = refsList(s.refsDir);
    const shas = listing.map((f) => shaFile(path.join(s.refsDir, f)));
    const profile = fs.readFileSync(path.join(s.profilesDir, 'bea.md'), 'utf8');

    const again = await applyCommit(await planCommit({ ...s.args, draft: await cd.readDraft(s.draftDir), existingRefs: fs.readdirSync(s.refsDir), roster: ['bea'] }));
    assert.equal(again.slug, first.slug);
    assert.equal(again.mode, first.mode);
    assert.deepEqual(basenames(again.files), basenames(first.files));
    assert.deepEqual(refsList(s.refsDir), listing);
    assert.deepEqual(listing.map((f) => shaFile(path.join(s.refsDir, f))), shas);
    assert.equal(fs.readFileSync(path.join(s.profilesDir, 'bea.md'), 'utf8'), profile);
    assert.equal((await cd.readDraft(s.draftDir)).status, 'committed');
  } finally { s.cleanup(); }
});

/** Rewind a committed draft to `committing`, as if the process died mid-commit. */
async function rewindToCommitting(draftDir) {
  const d = await cd.readDraft(draftDir);
  await cd.writeDraft(draftDir, { ...d, status: 'committing', commit: { ...d.commit, committedAt: null } });
}

test('#12 a crash after the first file was copied: the re-run finishes the same commit', P, async () => {
  const s = await setup();
  try {
    await applyCommit(await planCommit(s.args));
    const want = refsList(s.refsDir).map((f) => [f, shaFile(path.join(s.refsDir, f))]);
    const wantProfile = fs.readFileSync(path.join(s.profilesDir, 'bea.md'), 'utf8');
    // keep only bea-01.png — every later step "never happened"
    for (const f of fs.readdirSync(s.refsDir)) if (f !== 'bea-01.png') fs.rmSync(path.join(s.refsDir, f));
    fs.rmSync(path.join(s.profilesDir, 'bea.md'));
    fs.rmSync(charFile(s.studio, 'bea'));
    await rewindToCommitting(s.draftDir);

    await applyCommit(await planCommit({ ...s.args, draft: await cd.readDraft(s.draftDir), existingRefs: fs.readdirSync(s.refsDir) }));
    assert.deepEqual(refsList(s.refsDir).map((f) => [f, shaFile(path.join(s.refsDir, f))]), want);
    assert.equal(fs.readFileSync(path.join(s.profilesDir, 'bea.md'), 'utf8'), wantProfile);
    assert.ok(fs.existsSync(charFile(s.studio, 'bea')));
    assert.equal((await cd.readDraft(s.draftDir)).status, 'committed');
  } finally { s.cleanup(); }
});

test('#12 a crash after the profile was written: the re-run does not trip over its own profile', P, async () => {
  const s = await setup();
  try {
    await applyCommit(await planCommit(s.args));
    const profile = fs.readFileSync(path.join(s.profilesDir, 'bea.md'), 'utf8');
    fs.rmSync(charFile(s.studio, 'bea'));
    await rewindToCommitting(s.draftDir);

    const plan = await planCommit({ ...s.args, draft: await cd.readDraft(s.draftDir), existingRefs: fs.readdirSync(s.refsDir), roster: ['bea'] });
    assert.deepEqual(plan.conflicts, [], 'resuming its own commit is not a conflict');
    await applyCommit(plan);
    assert.equal(fs.readFileSync(path.join(s.profilesDir, 'bea.md'), 'utf8'), profile, 'the profile is untouched');
    assert.ok(fs.existsSync(charFile(s.studio, 'bea')));
    assert.equal((await cd.readDraft(s.draftDir)).status, 'committed');
  } finally { s.cleanup(); }
});

test('#12 a DIFFERENT file already at a target → conflict, 409, nothing written, no overwrite', P, async () => {
  const foreign = png.solidPng(4, 4, [1, 2, 3]);
  const s = await setup({ refs: { 'bea-02.png': foreign } });
  try {
    const plan = await planCommit(s.args);
    assert.ok(plan.conflicts.length > 0);
    assert.match(JSON.stringify(plan.conflicts), /bea-02/);
    await refuses(() => applyCommit(plan), (e) => {
      assert.equal(e.statusCode, 409);
      assert.match(e.message, /bea-02/);
      return true;
    });
    assert.deepEqual(fs.readFileSync(path.join(s.refsDir, 'bea-02.png')), foreign, 'never overwritten');
    assert.deepEqual(refsList(s.refsDir), ['bea-02.png'], 'nothing else was copied');
    assert.ok(!fs.existsSync(path.join(s.profilesDir, 'bea.md')));
    assert.equal((await cd.readDraft(s.draftDir)).status, 'open');
  } finally { s.cleanup(); }
});

test('#12 a different file appearing between plan and apply → 409 and it is NOT overwritten', P, async () => {
  const s = await setup();
  try {
    const plan = await planCommit(s.args);
    const foreign = png.solidPng(4, 4, [7, 7, 7]);
    fs.writeFileSync(path.join(s.refsDir, 'bea-03.png'), foreign);
    await refuses(() => applyCommit(plan), status(409));
    assert.deepEqual(fs.readFileSync(path.join(s.refsDir, 'bea-03.png')), foreign);
    assert.notEqual((await cd.readDraft(s.draftDir)).status, 'committed');
  } finally { s.cleanup(); }
});

// ── A.4 #11: prefix takeover ────────────────────────────────────────────────
test('#11 "Ann Marie" may not take over Ann\'s ann-marie-01 → conflict naming the file, 409, nothing written', P, async () => {
  const annMarie01 = png.solidPng(4, 4, [10, 20, 30]);
  const s = await setup({ name: 'Ann Marie', roster: ['ann'], profiles: { ann: '# Ann\n' }, refs: { 'ann-01.png': png.solidPng(4, 4, [1, 1, 1]), 'ann-marie-01.png': annMarie01 } });
  try {
    const plan = await planCommit(s.args);
    assert.equal(plan.slug, 'ann-marie');
    assert.ok(plan.conflicts.length > 0, 'the takeover is a conflict');
    assert.match(JSON.stringify(plan.conflicts), /ann-marie-01/);
    await refuses(() => applyCommit(plan), (e) => {
      assert.equal(e.statusCode, 409);
      assert.match(e.message, /ann-marie-01/);
      return true;
    });
    assert.deepEqual(refsList(s.refsDir), ['ann-01.png', 'ann-marie-01.png']);
    assert.deepEqual(fs.readFileSync(path.join(s.refsDir, 'ann-marie-01.png')), annMarie01);
    assert.ok(!fs.existsSync(path.join(s.profilesDir, 'ann-marie.md')));
    assert.ok(!fs.existsSync(charFile(s.studio, 'ann-marie')));
    assert.equal((await cd.readDraft(s.draftDir)).status, 'open', 'never even marked committing');
  } finally { s.cleanup(); }
});

// ── create-mode preconditions and the name rule ─────────────────────────────
test('create mode refuses an existing profile (409) and leaves it byte-identical', P, async () => {
  const s = await setup({ roster: ['bea'], profiles: { bea: '# Bea\n\nSOMEONE ELSE\n' } });
  try {
    const plan = await planCommit(s.args);
    assert.ok(plan.conflicts.length > 0);
    await refuses(() => applyCommit(plan), status(409));
    assert.equal(fs.readFileSync(path.join(s.profilesDir, 'bea.md'), 'utf8'), '# Bea\n\nSOMEONE ELSE\n');
    assert.deepEqual(refsList(s.refsDir), []);
  } finally { s.cleanup(); }
});

test('the name must pass SAFE_NAME and must not be "new" (400)', P, async () => {
  for (const name of ['', '   ', 'new', 'New', 'NEW', '../evil', '.hidden', 'a/b', 'x'.repeat(65)]) {
    const s = await setup({ name: 'Bea', mutate: (d) => ({ ...d, brief: { ...d.brief, name } }) });
    try {
      await refuses(() => planCommit(s.args), status(400));
      assert.deepEqual(refsList(s.refsDir), []);
    } finally { s.cleanup(); }
  }
});

// ── A.4 #10 and the selection ───────────────────────────────────────────────
test('#10 a hero plus seven views (8 references) is refused (400); a hero plus six is fine', P, async () => {
  const eight = await setup({ views: ['front', 'three-quarter', 'profile', 'full-body', 'expression', 'back', 'custom'] });
  try {
    await refuses(() => planCommit(eight.args), (e) => { assert.equal(e.statusCode, 400); assert.match(e.message, /7/); return true; });
  } finally { eight.cleanup(); }
  const seven = await setup({ views: ['front', 'three-quarter', 'profile', 'full-body', 'expression', 'back'] });
  try {
    const plan = await planCommit(seven.args);
    assert.equal(plan.files.length, 7);
  } finally { seven.cleanup(); }
});

test('the selection must name a hero and only done images', P, async () => {
  const noHero = await setup({ selection: { hero: null, views: ['i002'], descriptions: {} } });
  try { await refuses(() => planCommit(noHero.args), status(400)); } finally { noHero.cleanup(); }

  const notDone = await setup({ mutate: (d) => ({ ...d, images: d.images.map((x) => (x.id === 'i003' ? { ...x, status: 'refused', file: null } : x)) }) });
  try { await refuses(() => planCommit(notDone.args), status(400)); } finally { notDone.cleanup(); }

  const unknown = await setup({ selection: { hero: 'i001', views: ['i009'], descriptions: {} } });
  try { await refuses(() => planCommit(unknown.args), status(400)); } finally { unknown.cleanup(); }
});

// ── append (adding views to an existing character) ──────────────────────────
function asExtend(existingRefs) {
  return (d) => ({
    ...d,
    kind: 'extend',
    target: { slug: 'bea', name: 'Bea', heroRef: 'bea-01', existingRefs },
    images: d.images.map((x) => (x.id === 'i001' ? { ...x, role: 'existing', view: null, provenance: { ...x.provenance, source: 'existing' } } : x)),
  });
}

test('append: numbering continues past the highest existing number (gaps kept), existing files and the profile untouched', P, async () => {
  const bea01 = png.solidPng(4, 4, [255, 0, 0]);
  const bea03 = png.solidPng(4, 4, [0, 0, 0]);
  const s = await setup({ roster: ['bea'], profiles: { bea: 'PROFILE-ORIGINAL\n' }, refs: { 'bea-01.png': bea01, 'bea-03.png': bea03 },
    views: ['profile', 'back'], mutate: asExtend(['bea-01.png', 'bea-03.png']) });
  try {
    const plan = await planCommit(s.args);
    assert.equal(plan.mode, 'append');
    assert.deepEqual(plan.conflicts, []);
    assert.deepEqual(basenames(plan.files), ['bea-04.png', 'bea-05.png'], 'the existing hero is not copied again');
    const result = await applyCommit(plan);
    assert.equal(result.mode, 'append');
    assert.deepEqual(fs.readFileSync(path.join(s.refsDir, 'bea-01.png')), bea01, '-01 is never rewritten');
    assert.deepEqual(fs.readFileSync(path.join(s.refsDir, 'bea-03.png')), bea03);
    assert.ok(!fs.existsSync(path.join(s.refsDir, 'bea-02.png')), 'gaps are not back-filled');
    assert.equal(shaFile(path.join(s.refsDir, 'bea-04.png')), sha(imgBytes(1)));
    assert.equal(shaFile(path.join(s.refsDir, 'bea-05.png')), sha(imgBytes(2)));
    assert.equal(fs.readFileSync(path.join(s.profilesDir, 'bea.md'), 'utf8'), 'PROFILE-ORIGINAL\n', 'the profile is byte-identical');
    const ch = JSON.parse(fs.readFileSync(charFile(s.studio, 'bea'), 'utf8'));
    for (const f of ['bea-04.png', 'bea-05.png']) assert.ok(ch.refs.some((r) => path.basename(r.file) === f), `character file lists ${f}`);
    assert.ok(ch.draftIds.includes(s.draft.id));
  } finally { s.cleanup(); }
});

test('append: five existing references plus three new views is over the cap (400)', P, async () => {
  const refs = Object.fromEntries([1, 2, 3, 4, 5].map((n) => [`bea-0${n}.png`, png.solidPng(4, 4, [n, n, n])]));
  const s = await setup({ roster: ['bea'], profiles: { bea: '# Bea\n' }, refs, views: ['profile', 'back', 'expression'], mutate: asExtend(Object.keys(refs)) });
  try {
    await refuses(() => planCommit(s.args), status(400));
  } finally { s.cleanup(); }
});

test('writeCharacterMeta is exported (the A4 Studio history reuses it)', P, () => {
  assert.equal(typeof writeCharacterMeta, 'function');
});

// ── more of the A.3 rules, pinned ───────────────────────────────────────────
/** Every file under `dirs` (recursive) → its sha256 and mtime: "byte-identical afterwards", checked. */
function snapshot(...dirs) {
  const out = {};
  const walk = (d) => {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[p] = { sha: shaFile(p), mtimeMs: fs.statSync(p).mtimeMs };
    }
  };
  dirs.forEach(walk);
  return out;
}

test('#12 commit twice: the results are deep-equal and no target is even rewritten (mtimes unchanged)', P, async () => {
  const s = await setup();
  try {
    const first = await applyCommit(await planCommit(s.args));
    assert.equal(first.ok, true);
    const before = snapshot(s.refsDir, s.profilesDir, path.join(s.studio, 'characters'));
    await new Promise((r) => setTimeout(r, 20)); // a rewrite would move mtimes
    const again = await applyCommit(await planCommit({ ...s.args, draft: await cd.readDraft(s.draftDir), existingRefs: fs.readdirSync(s.refsDir), roster: ['bea'] }));
    assert.deepEqual(again, first);
    assert.deepEqual(snapshot(s.refsDir, s.profilesDir, path.join(s.studio, 'characters')), before);
  } finally { s.cleanup(); }
});

test('#11 "Ann" may not claim Ann Marie\'s ann-marie-01 either → 409 naming the file; refs, profiles and characters byte-identical', P, async () => {
  const s = await setup({ name: 'Ann', roster: ['ann-marie'], profiles: { 'ann-marie': '# Ann Marie\n' }, refs: { 'ann-marie-01.png': png.solidPng(4, 4, [10, 20, 30]) } });
  try {
    const before = snapshot(s.refsDir, s.profilesDir, path.join(s.studio, 'characters'));
    const plan = await planCommit(s.args);
    assert.equal(plan.slug, 'ann');
    assert.match(JSON.stringify(plan.conflicts), /ann-marie-01\.png/);
    await refuses(() => applyCommit(plan), (e) => {
      assert.equal(e.statusCode, 409);
      assert.match(e.message, /ann-marie-01\.png/);
      return true;
    });
    assert.deepEqual(snapshot(s.refsDir, s.profilesDir, path.join(s.studio, 'characters')), before);
    assert.equal((await cd.readDraft(s.draftDir)).status, 'open');
  } finally { s.cleanup(); }
});

test('append never takes over: Ann gains ann-04 beside Ann Marie\'s files, which stay hers and untouched', P, async () => {
  const refs = { 'ann-01.png': png.solidPng(4, 4, [1, 1, 1]), 'ann-03.png': png.solidPng(4, 4, [3, 3, 3]), 'ann-marie-01.png': png.solidPng(4, 4, [5, 5, 5]) };
  const s = await setup({ name: 'Ann', roster: ['ann', 'ann-marie'], profiles: { ann: '# Ann\n', 'ann-marie': '# Ann Marie\n' }, refs, views: ['profile'],
    mutate: (d) => ({ ...asExtend(['ann-01.png', 'ann-03.png'])(d), target: { slug: 'ann', name: 'Ann', heroRef: 'ann-01', existingRefs: ['ann-01.png', 'ann-03.png'] } }) });
  try {
    const before = snapshot(s.refsDir, s.profilesDir);
    const plan = await planCommit(s.args);
    assert.deepEqual(plan.conflicts, []);
    assert.deepEqual(basenames(plan.files), ['ann-04.png']);
    await applyCommit(plan);
    const after = snapshot(s.refsDir, s.profilesDir);
    for (const [f, v] of Object.entries(before)) assert.deepEqual(after[f], v, `${path.basename(f)} is untouched`);
    assert.equal(shaFile(path.join(s.refsDir, 'ann-04.png')), sha(imgBytes(1)));
  } finally { s.cleanup(); }
});

test('the name rule also refuses "../x" (400) and nothing is written', P, async () => {
  const s = await setup({ mutate: (d) => ({ ...d, brief: { ...d.brief, name: '../x' } }) });
  try {
    await refuses(() => planCommit(s.args), status(400));
    assert.deepEqual(refsList(s.refsDir), []);
    assert.deepEqual(fs.readdirSync(s.profilesDir), []);
  } finally { s.cleanup(); }
});

test('profile source: the highest draft-N.md ON DISK wins even when draft.json has not caught up', P, async () => {
  const s = await setup({ mutate: (d, { draftDir }) => {
    fs.mkdirSync(path.join(draftDir, 'profile'), { recursive: true });
    fs.writeFileSync(path.join(draftDir, 'profile', 'draft-1.md'), '# Bea\n\nLLM DRAFT ONE\n');
    fs.writeFileSync(path.join(draftDir, 'profile', 'draft-10.md'), '# Bea\n\nLLM DRAFT TEN\n');
    fs.writeFileSync(path.join(draftDir, 'profile', 'draft-2.md'), '# Bea\n\nLLM DRAFT TWO\n');
    return { ...d, profile: { state: 'ready', jobId: null, drafts: [{ n: 1, file: 'profile/draft-1.md', at: NOW, provider: 'claude', model: 'x' }], file: 'profile/draft-1.md', error: null } };
  } });
  try {
    const plan = await planCommit(s.args);
    assert.match(plan.profile.text, /LLM DRAFT TEN/, 'numeric order, not string order');
  } finally { s.cleanup(); }
});

test('the 4000-character cap cuts at a line boundary', P, async () => {
  const lines = Array.from({ length: 200 }, (_, k) => `- line ${String(k).padStart(3, '0')} ${'x'.repeat(20)}`);
  const s = await setup({ mutate: (d, { draftDir }) => {
    fs.mkdirSync(path.join(draftDir, 'profile'), { recursive: true });
    fs.writeFileSync(path.join(draftDir, 'profile', 'edited.md'), `# Bea\n\n${lines.join('\n')}\n`);
    return d;
  } });
  try {
    const { text } = (await planCommit(s.args)).profile;
    assert.ok(text.length <= 4000, `${text.length} chars`);
    assert.ok(text.length > 3900, 'nearly the whole budget is kept');
    const body = text.trimEnd().split('\n').slice(2);
    for (const line of body) assert.ok(lines.includes(line), `a whole line: ${JSON.stringify(line)}`);
  } finally { s.cleanup(); }
});

test('the reference keeps the extension of its source image', P, async () => {
  const s = await setup({ views: ['three-quarter'], mutate: (d, { draftDir }) => {
    fs.renameSync(path.join(draftDir, 'images', 'i002.png'), path.join(draftDir, 'images', 'i002.webp'));
    return { ...d, images: d.images.map((x) => (x.id === 'i002' ? { ...x, file: 'images/i002.webp' } : x)) };
  } });
  try {
    const result = await applyCommit(await planCommit(s.args));
    assert.deepEqual(basenames(result.files), ['bea-01.png', 'bea-02.webp']);
    assert.ok(fs.existsSync(path.join(s.refsDir, 'bea-02.webp')));
    assert.ok(fs.existsSync(path.join(s.refsDir, 'bea-02.txt')));
  } finally { s.cleanup(); }
});

// ── what changes between the plan and the apply ─────────────────────────────
test('#12 a profile appearing between plan and apply → 409, nothing written, the draft stays open', P, async () => {
  const s = await setup();
  try {
    const plan = await planCommit(s.args);
    assert.deepEqual(plan.conflicts, []);
    fs.writeFileSync(path.join(s.profilesDir, 'bea.md'), '# Bea\n\nWRITTEN BY SOMEONE ELSE\n');
    await refuses(() => applyCommit(plan), (e) => {
      assert.equal(e.statusCode, 409);
      assert.match(e.message, /bea\.md/);
      return true;
    });
    assert.equal(fs.readFileSync(path.join(s.profilesDir, 'bea.md'), 'utf8'), '# Bea\n\nWRITTEN BY SOMEONE ELSE\n', 'never overwritten');
    assert.deepEqual(refsList(s.refsDir), [], 'no reference copied');
    assert.ok(!fs.existsSync(charFile(s.studio, 'bea')));
    assert.equal((await cd.readDraft(s.draftDir)).status, 'open', 'not even marked committing');
  } finally { s.cleanup(); }
});

test('#12 a draft image changed after the save was planned → 409; it never lands under its reference name, and the save resumes once the bytes match', P, async () => {
  const s = await setup();
  try {
    const plan = await planCommit(s.args);
    const original = fs.readFileSync(path.join(s.draftDir, 'images', 'i002.png'));
    fs.writeFileSync(path.join(s.draftDir, 'images', 'i002.png'), png.solidPng(4, 4, [42, 42, 42]));
    await refuses(() => applyCommit(plan), (e) => {
      assert.equal(e.statusCode, 409);
      assert.match(e.message, /i002/);
      return true;
    });
    assert.deepEqual(refsList(s.refsDir), ['bea-01.png'], 'the file before it landed; bea-02 did not, and no temp file is left');
    assert.ok(!fs.existsSync(path.join(s.profilesDir, 'bea.md')), 'the profile comes after the images');
    const mid = await cd.readDraft(s.draftDir);
    assert.equal(mid.status, 'committing', 'the recorded plan is kept for a re-run');
    assert.match(mid.lastError, /i002/);

    // Re-run with the bytes still wrong: the recorded plan is checked again — still refused.
    const replan = async () => planCommit({ ...s.args, draft: await cd.readDraft(s.draftDir), existingRefs: fs.readdirSync(s.refsDir) });
    await refuses(async () => applyCommit(await replan()), status(409));
    assert.deepEqual(refsList(s.refsDir), ['bea-01.png']);

    // The planned bytes are back: the same commit finishes, every file the SHA it promised.
    fs.writeFileSync(path.join(s.draftDir, 'images', 'i002.png'), original);
    await applyCommit(await replan());
    assert.deepEqual(['bea-01', 'bea-02', 'bea-03'].map((f) => shaFile(path.join(s.refsDir, `${f}.png`))), [0, 1, 2].map((k) => sha(imgBytes(k))));
    assert.equal((await cd.readDraft(s.draftDir)).status, 'committed');
  } finally { s.cleanup(); }
});

test('a hand-edited mid-save record is refused — a target outside the references folder never receives a file', P, async () => {
  const s = await setup();
  try {
    await applyCommit(await planCommit(s.args));
    const committed = await cd.readDraft(s.draftDir);
    fs.rmSync(path.join(s.refsDir, 'bea-01.png')); // so a resumed save WOULD have to write it
    const elsewhere = path.join(s.dir, 'elsewhere');
    fs.mkdirSync(elsewhere);
    const cases = [
      ['a target in another folder', (f) => ({ ...f, to: path.join(elsewhere, 'bea-01.png') }), 409],
      ['a target that is not <slug>-NN', (f) => ({ ...f, to: path.join(s.refsDir, 'evil.png') }), 500],
      ['a source outside the draft', (f) => ({ ...f, from: '../../secret.png' }), 500],
      ['a sha256 that is not one', (f) => ({ ...f, sha256: 'x' }), 500],
    ];
    for (const [what, edit, code] of cases) {
      const files = committed.commit.files.map((f, k) => (k === 0 ? edit(f) : f));
      await cd.writeDraft(s.draftDir, { ...committed, status: 'committing', commit: { ...committed.commit, files, committedAt: null } });
      await refuses(async () => planCommit({ ...s.args, draft: await cd.readDraft(s.draftDir), existingRefs: fs.readdirSync(s.refsDir) }), status(code));
      assert.deepEqual(fs.readdirSync(elsewhere), [], `${what}: nothing written elsewhere`);
      assert.ok(!fs.existsSync(path.join(s.refsDir, 'bea-01.png')), `${what}: nothing written at all`);
      assert.ok(!fs.existsSync(path.join(s.refsDir, 'evil.png')), what);
    }
  } finally { s.cleanup(); }
});

test('a discarded draft cannot be saved: planCommit is 409, and a plan made while it was open is 409 too', P, async () => {
  const s = await setup();
  try {
    const plan = await planCommit(s.args);
    await cd.writeDraft(s.draftDir, { ...(await cd.readDraft(s.draftDir)), status: 'discarded' });
    await refuses(() => applyCommit(plan), (e) => {
      assert.equal(e.statusCode, 409);
      assert.match(e.message, /discarded/);
      return true;
    });
    await refuses(async () => planCommit({ ...s.args, draft: await cd.readDraft(s.draftDir) }), status(409));
    assert.deepEqual(refsList(s.refsDir), []);
    assert.deepEqual(fs.readdirSync(s.profilesDir), []);
    assert.equal((await cd.readDraft(s.draftDir)).status, 'discarded');
  } finally { s.cleanup(); }
});

test('SAFE_NAME is the same rule as web/server/routes/cast.js (src/lib may not import web/server)', P, () => {
  const src = fs.readFileSync(path.join(ROOT, 'web/server/routes/cast.js'), 'utf8');
  const m = /^const SAFE_NAME = \/(.+)\/([a-z]*);$/m.exec(src);
  assert.ok(m, 'routes/cast.js still declares SAFE_NAME as a regex literal');
  assert.equal(cc.SAFE_NAME.source, m[1]);
  assert.equal(cc.SAFE_NAME.flags, m[2]);
});

test('the STATIC import graph of cast-commit.js never reaches config.js, util.js, logger.js, queue-transport.js or dotenv', P, () => {
  const FORBIDDEN = new Set(['config.js', 'util.js', 'logger.js', 'queue-transport.js']);
  const seen = new Set();
  const visit = (file) => {
    if (seen.has(file)) return;
    assert.ok(fs.existsSync(file), `${path.relative(ROOT, file)} exists`);
    seen.add(file);
    const src = fs.readFileSync(file, 'utf8');
    const specs = [
      ...src.matchAll(/^\s*import\b[^;]*?from\s+['"]([^'"]+)['"]/gm),
      ...src.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm),
      ...src.matchAll(/^\s*export\b[^;]*?from\s+['"]([^'"]+)['"]/gm),
    ].map((x) => x[1]);
    for (const spec of specs) {
      const where = path.relative(ROOT, file);
      assert.ok(spec.startsWith('.') || spec.startsWith('node:'), `${where} imports a package: ${spec}`);
      if (!spec.startsWith('.')) continue;
      const resolved = path.resolve(path.dirname(file), spec);
      assert.ok(!FORBIDDEN.has(path.basename(resolved)), `${where} reaches ${path.basename(resolved)}`);
      assert.ok(!resolved.includes(`${path.sep}web${path.sep}`), `${where} reaches web/`);
      visit(resolved);
    }
  };
  visit(path.join(ROOT, 'src/lib/cast-commit.js'));
  assert.ok(seen.has(path.join(ROOT, 'src/lib/cast-refs.js')), 'the walker followed the imports');
});

// ── #11 forward: the names about to be created ──────────────────────────────
test('#11 a NEW file another character would own is refused: beside a profile ann-01.md, "Ann" may not create ann-01.png (409, nothing written)', P, async () => {
  const s = await setup({ name: 'Ann', profiles: { 'ann-01': '# Ann 01\n' } });
  try {
    const before = snapshot(s.refsDir, s.profilesDir, path.join(s.studio, 'characters'));
    const plan = await planCommit(s.args);
    assert.equal(plan.slug, 'ann');
    assert.equal(basenames(plan.files)[0], 'ann-01.png');
    assert.ok(plan.conflicts.some((c) => c.file === 'ann-01.png' && /ann-01's reference/.test(c.reason)), JSON.stringify(plan.conflicts));
    await refuses(() => applyCommit(plan), (e) => {
      assert.equal(e.statusCode, 409);
      assert.match(e.message, /ann-01\.png/);
      return true;
    });
    assert.deepEqual(snapshot(s.refsDir, s.profilesDir, path.join(s.studio, 'characters')), before, 'nothing written');
    assert.equal((await cd.readDraft(s.draftDir)).status, 'open', 'never even marked committing');
  } finally { s.cleanup(); }
});

// ── sidecars are never replaced ─────────────────────────────────────────────
test('#12 a sidecar already there with a DIFFERENT description → conflict, 409, nothing written, the .txt untouched', P, async () => {
  const theirs = 'Bea, as someone else described her\n';
  const s = await setup({ refs: { 'bea-02.txt': theirs } });
  try {
    const plan = await planCommit(s.args);
    assert.ok(plan.conflicts.some((c) => c.file === 'bea-02.txt'), JSON.stringify(plan.conflicts));
    await refuses(() => applyCommit(plan), status(409));
    assert.equal(fs.readFileSync(path.join(s.refsDir, 'bea-02.txt'), 'utf8'), theirs, 'never replaced');
    assert.deepEqual(refsList(s.refsDir), ['bea-02.txt'], 'nothing else was written');
    assert.equal((await cd.readDraft(s.draftDir)).status, 'open');
  } finally { s.cleanup(); }
});

test('#12 a sidecar already there with the SAME line is not a conflict — it is done', P, async () => {
  const s = await setup({ refs: { 'bea-02.txt': 'Bea, three-quarter view\n' } });
  try {
    const plan = await planCommit(s.args);
    assert.deepEqual(plan.conflicts, []);
    await applyCommit(plan);
    assert.equal(fs.readFileSync(path.join(s.refsDir, 'bea-02.txt'), 'utf8'), 'Bea, three-quarter view\n');
    assert.equal((await cd.readDraft(s.draftDir)).status, 'committed');
  } finally { s.cleanup(); }
});

test('#12 a sidecar edited between a crash and the re-run → 409 on resume, and the edit is kept', P, async () => {
  const s = await setup();
  try {
    await applyCommit(await planCommit(s.args));
    fs.rmSync(path.join(s.profilesDir, 'bea.md'));
    fs.rmSync(charFile(s.studio, 'bea'));
    fs.writeFileSync(path.join(s.refsDir, 'bea-02.txt'), 'Bea, as she really looks\n');
    await rewindToCommitting(s.draftDir);
    const plan = await planCommit({ ...s.args, draft: await cd.readDraft(s.draftDir), existingRefs: fs.readdirSync(s.refsDir) });
    assert.ok(plan.conflicts.some((c) => c.file === 'bea-02.txt'), JSON.stringify(plan.conflicts));
    await refuses(() => applyCommit(plan), status(409));
    assert.equal(fs.readFileSync(path.join(s.refsDir, 'bea-02.txt'), 'utf8'), 'Bea, as she really looks\n');
    assert.ok(!fs.existsSync(path.join(s.profilesDir, 'bea.md')), 'the save did not go on');
  } finally { s.cleanup(); }
});

// ── a resumed save writes the profile it recorded, or nothing ───────────────
test('#12 a crash before the profile, then the profile is edited: the resume is refused (409) and writes nothing; put back, it finishes', P, async () => {
  const s = await setup();
  try {
    await applyCommit(await planCommit(s.args));
    const recorded = fs.readFileSync(path.join(s.profilesDir, 'bea.md'), 'utf8');
    fs.rmSync(path.join(s.profilesDir, 'bea.md'));
    fs.rmSync(charFile(s.studio, 'bea'));
    await rewindToCommitting(s.draftDir);
    const edited = path.join(s.draftDir, 'profile', 'edited.md');
    fs.writeFileSync(edited, '# Bea\n\nCHANGED AFTER THE SAVE STARTED\n');

    const resume = async () => applyCommit(await planCommit({ ...s.args, draft: await cd.readDraft(s.draftDir), existingRefs: fs.readdirSync(s.refsDir) }));
    await refuses(resume, (e) => {
      assert.equal(e.statusCode, 409);
      assert.match(e.message, /profile changed since the save started/);
      return true;
    });
    assert.ok(!fs.existsSync(path.join(s.profilesDir, 'bea.md')), 'not the edited text under the old record');
    assert.equal((await cd.readDraft(s.draftDir)).status, 'committing');

    fs.rmSync(edited); // back to what the save recorded (the template)
    await resume();
    assert.equal(fs.readFileSync(path.join(s.profilesDir, 'bea.md'), 'utf8'), recorded);
    assert.equal((await cd.readDraft(s.draftDir)).status, 'committed');
  } finally { s.cleanup(); }
});

// ── never an overwrite, even without hard links ─────────────────────────────
// FAT/exFAT and some network mounts refuse link(). Without it a file cannot be placed both
// exclusively and whole, so the save is refused BEFORE it starts: a draft marked `committing` could
// only be resumed (never discarded), and two saves racing for one name could rename over each other.
test('#12 a save into a folder WITHOUT hard links is refused up front: nothing written, the drafts stay open', P, async () => {
  const a = await setup();
  const b = await setup();
  const refsDir = a.refsDir;
  const profilesDir = a.profilesDir;
  try {
    const plans = await Promise.all([a, b].map((s) => planCommit({ ...s.args, refsDir, profilesDir, existingRefs: [] })));
    const realLink = fs.promises.link;
    fs.promises.link = async () => { throw Object.assign(new Error('operation not supported'), { code: 'ENOTSUP' }); };
    let results;
    try {
      results = await Promise.allSettled(plans.map((p) => applyCommit(p)));
    } finally { fs.promises.link = realLink; }
    for (const r of results) {
      assert.equal(r.status, 'rejected');
      assert.equal(r.reason.code, 'ENOLINKS');
    }
    assert.deepEqual(refsList(refsDir), [], 'no reference, no sidecar, no probe or temp file');
    assert.deepEqual(fs.readdirSync(profilesDir), []);
    for (const s of [a, b]) assert.equal((await cd.readDraft(s.draftDir)).status, 'open', 'never marked committing');
  } finally { a.cleanup(); b.cleanup(); }
});

// ── the folder as it is when the save runs, not as it was when planned ───────
test('#12 a same-id reference (bea-01.jpg) appearing between plan and apply → 409, nothing written', P, async () => {
  const s = await setup();
  try {
    const plan = await planCommit(s.args);
    assert.deepEqual(plan.conflicts, []);
    fs.writeFileSync(path.join(s.refsDir, 'bea-01.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
    await refuses(() => applyCommit(plan), (e) => {
      assert.equal(e.statusCode, 409);
      assert.match(e.message, /bea-01\.jpg already exists — bea-01\.png would give a second reference the id "bea-01"/);
      return true;
    });
    assert.deepEqual(refsList(s.refsDir), ['bea-01.jpg'], 'nothing copied');
    assert.equal((await cd.readDraft(s.draftDir)).status, 'open');
  } finally { s.cleanup(); }
});

test('#10 a reference the character gained between plan and apply that breaks the 7-reference cap → 409, nothing written', P, async () => {
  const s = await setup({ views: ['three-quarter', 'profile', 'full-body', 'back', 'expression', 'three-quarter'] }); // hero + 6 = 7
  try {
    const plan = await planCommit(s.args);
    assert.equal(plan.files.length, 7);
    fs.writeFileSync(path.join(s.refsDir, 'bea-09.png'), png.solidPng(4, 4, [1, 2, 3]));
    await refuses(() => applyCommit(plan), (e) => {
      assert.equal(e.statusCode, 409);
      assert.match(e.message, /8 reference images/);
      return true;
    });
    assert.deepEqual(refsList(s.refsDir), ['bea-09.png']);
  } finally { s.cleanup(); }
});

// ── the Studio history is never replaced by a save that could not read it ──
test('writeCharacterMeta (merge) refuses a character file it cannot read, or that is another character\'s — and leaves it as it was', P, async () => {
  const { dir, cleanup } = mkTmp('cast-meta');
  try {
    const file = path.join(dir, 'bea.json');
    const meta = { slug: 'bea', name: 'Bea', refs: [{ file: 'bea-04.png' }], draftIds: ['20261212-100000-aaaa'] };
    for (const text of ['{"v":1,"slug":"bea","refs":[', '{"v":1,"slug":"ann","refs":[]}']) {
      fs.writeFileSync(file, text);
      await refuses(() => writeCharacterMeta(dir, meta, { merge: true, now: NOW }), status(409));
      assert.equal(fs.readFileSync(file, 'utf8'), text, 'the history is not replaced');
    }
    fs.rmSync(file);
    await writeCharacterMeta(dir, meta, { merge: true, now: NOW }); // absent: written fresh
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).slug, 'bea');
  } finally { cleanup(); }
});

// ── ownership is checked again when the save runs ───────────────────────────
test('#11 a profile appearing between plan and apply that would own a planned name (ann-01.md vs a new Ann\'s ann-01.png) → 409, nothing written', P, async () => {
  const s = await setup({ name: 'Ann' });
  try {
    const plan = await planCommit(s.args);
    assert.deepEqual(plan.conflicts, []);
    fs.writeFileSync(path.join(s.profilesDir, 'ann-01.md'), '# Ann 01\n');
    await refuses(() => applyCommit(plan), (e) => {
      assert.equal(e.statusCode, 409);
      assert.match(e.message, /ann-01\.png would be read as ann-01's reference/);
      return true;
    });
    assert.deepEqual(refsList(s.refsDir), [], 'nothing copied');
    assert.equal((await cd.readDraft(s.draftDir)).status, 'open');
  } finally { s.cleanup(); }
});

test('append to a character whose profile was deleted since → 409 at plan and at apply; the orphan views are never saved', P, async () => {
  const s = await setup({ roster: ['bea'], profiles: { bea: 'PROFILE\n' }, refs: { 'bea-01.png': png.solidPng(4, 4, [255, 0, 0]) }, views: ['profile'], mutate: asExtend(['bea-01.png']) });
  try {
    const plan = await planCommit(s.args);
    assert.deepEqual(plan.conflicts, []);
    fs.rmSync(path.join(s.profilesDir, 'bea.md')); // deleted while the save was being prepared
    await refuses(() => applyCommit(plan), (e) => {
      assert.equal(e.statusCode, 409);
      assert.match(e.message, /bea's profile no longer exists/);
      return true;
    });
    assert.deepEqual(refsList(s.refsDir), ['bea-01.png'], 'nothing added');
    const again = await planCommit({ ...s.args, roster: [] });
    assert.ok(again.conflicts.some((c) => /no longer exists/.test(c.reason)), 'and planning it again says so');
  } finally { s.cleanup(); }
});

// ── one save per character at a time ───────────────────────────────────────
test('two drafts adding views to ONE character at once: one is saved, the other refused (409) — and saved after it, the character file lists both', P, async () => {
  const shared = await setup({ roster: ['bea'], profiles: { bea: 'PROFILE\n' }, refs: { 'bea-01.png': png.solidPng(4, 4, [255, 0, 0]) }, views: ['profile'], mutate: asExtend(['bea-01.png']) });
  const other = await setup({ roster: ['bea'], views: ['back'], mutate: asExtend(['bea-01.png']) });
  const where = { refsDir: shared.refsDir, profilesDir: shared.profilesDir, charactersDir: path.join(shared.studio, 'characters') };
  try {
    const plans = await Promise.all([shared, other].map((s) => planCommit({ ...s.args, ...where, existingRefs: fs.readdirSync(shared.refsDir) })));
    const results = await Promise.allSettled(plans.map((p) => applyCommit(p)));
    assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
    const k = results.findIndex((r) => r.status === 'fulfilled');
    assert.equal(results[1 - k].reason.statusCode, 409);
    const loser = [shared, other][1 - k];
    assert.equal((await cd.readDraft(loser.draftDir)).status, 'open', 'the refused save wrote nothing');
    // Saved again afterwards, it numbers past the winner's file and both are in the history.
    await applyCommit(await planCommit({ ...loser.args, ...where, draft: await cd.readDraft(loser.draftDir), existingRefs: fs.readdirSync(shared.refsDir) }));
    const ch = JSON.parse(fs.readFileSync(path.join(where.charactersDir, 'bea.json'), 'utf8'));
    assert.deepEqual(ch.refs.map((r) => r.file).sort(), ['bea-02.png', 'bea-03.png']);
    assert.deepEqual([...ch.draftIds].sort(), [shared.draft.id, other.draft.id].sort());
    assert.ok(!fs.readdirSync(where.charactersDir).some((f) => f.endsWith('.lock')), 'no lock left behind');
  } finally { shared.cleanup(); other.cleanup(); }
});

// ── a save publishes this draft's own files, nothing a link points at ───────
test('a draft image that links outside the draft is never saved as a reference: refused at plan, and at apply if the link appears after planning', P, async () => {
  const s = await setup();
  try {
    const secret = path.join(s.dir, 'secret.txt');
    fs.writeFileSync(secret, 'SECRET-LOCAL-FILE');
    const plan = await planCommit(s.args); // planned while the files were the draft's own
    fs.rmSync(path.join(s.draftDir, 'images', 'i002.png'));
    fs.symlinkSync(secret, path.join(s.draftDir, 'images', 'i002.png'));
    await refuses(() => planCommit(s.args), (e) => {
      assert.equal(e.statusCode, 400);
      assert.match(e.message, /links elsewhere/);
      return true;
    });
    await refuses(() => applyCommit(plan), (e) => {
      assert.equal(e.statusCode, 409);
      assert.match(e.message, /links elsewhere/);
      return true;
    });
    for (const f of fs.readdirSync(s.refsDir)) assert.notEqual(fs.readFileSync(path.join(s.refsDir, f), 'utf8'), 'SECRET-LOCAL-FILE', `${f} is not the outside file`);
  } finally { s.cleanup(); }
});

// ── saves that would change who owns a name run one at a time ───────────────
test('#11 "Ann" and "Ann 01" saved at once: one is saved, the other refused — no reference ends up owned by the wrong character', P, async () => {
  const ann = await setup({ name: 'Ann' });
  const ann01 = await setup({ name: 'Ann 01' });
  const where = { refsDir: ann.refsDir, profilesDir: ann.profilesDir, charactersDir: path.join(ann.studio, 'characters') };
  try {
    const plans = await Promise.all([ann, ann01].map((s) => planCommit({ ...s.args, ...where, existingRefs: [] })));
    assert.deepEqual(plans.map((p) => p.conflicts), [[], []], 'each passes on its own');
    const results = await Promise.allSettled(plans.map((p) => applyCommit(p)));
    assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
    assert.equal(results.find((r) => r.status === 'rejected').reason.statusCode, 409);
    const { refOwner } = await import('../../src/lib/cast-refs.js');
    const roster = fs.readdirSync(where.profilesDir).map((f) => f.replace(/\.md$/, ''));
    const saved = plans[results.findIndex((r) => r.status === 'fulfilled')].slug;
    for (const f of fs.readdirSync(where.refsDir).filter((x) => x.endsWith('.png'))) {
      assert.equal(refOwner(f.replace(/\.png$/, ''), roster), saved, `${f} belongs to ${saved}, who saved it`);
    }
  } finally { ann.cleanup(); ann01.cleanup(); }
});

// ── the profile comes from the draft's own files ────────────────────────────
// What is read here becomes profiles/<slug>.md, which every later plan sends to the LLM. A draft
// that was copied or shared can hold links: none is followed out of the draft.
test('a profile that links outside the draft is never saved as the character profile: edited.md, an LLM draft or the whole profile folder → 400, nothing written', P, async () => {
  for (const how of ['edited.md', 'draft-1.md', 'the profile folder']) {
    const s = await setup();
    try {
      const outside = path.join(s.dir, 'outside');
      fs.mkdirSync(outside);
      for (const f of ['secret.md', 'edited.md']) fs.writeFileSync(path.join(outside, f), 'SECRET-LOCAL-FILE\n');
      const profile = path.join(s.draftDir, 'profile');
      fs.rmSync(profile, { recursive: true, force: true });
      if (how === 'the profile folder') fs.symlinkSync(outside, profile);
      else {
        fs.mkdirSync(profile);
        fs.symlinkSync(path.join(outside, 'secret.md'), path.join(profile, how));
      }
      await refuses(() => planCommit(s.args), (e) => {
        assert.equal(e.statusCode, 400, `${how}: ${e.message}`);
        assert.match(e.message, /links elsewhere/, how);
        return true;
      });
      assert.ok(!fs.existsSync(path.join(s.profilesDir, 'bea.md')), `${how}: no profile written`);
      assert.deepEqual(refsList(s.refsDir), [], `${how}: no reference copied`);
      assert.equal((await cd.readDraft(s.draftDir)).status, 'open', `${how}: the draft stays open`);
    } finally { s.cleanup(); }
  }
});

test('#12 another spelling of the name appearing as a profile between plan and apply ("Ann Marie.md" for ann-marie) → 409, no second profile, nothing written', P, async () => {
  const s = await setup({ name: 'Ann Marie' });
  try {
    const plan = await planCommit(s.args);
    assert.deepEqual(plan.conflicts, []);
    fs.writeFileSync(path.join(s.profilesDir, 'Ann Marie.md'), '# Ann Marie\n\nWRITTEN BY SOMEONE ELSE\n');
    await refuses(() => applyCommit(plan), (e) => {
      assert.equal(e.statusCode, 409);
      assert.match(e.message, /Ann Marie\.md/);
      return true;
    });
    assert.ok(!fs.existsSync(path.join(s.profilesDir, 'ann-marie.md')), 'no second profile for the same character');
    assert.deepEqual(refsList(s.refsDir), [], 'no reference copied');
    assert.equal((await cd.readDraft(s.draftDir)).status, 'open', 'not even marked committing');
  } finally { s.cleanup(); }
});

// ── a resume is checked under the save lock, like a first save ──────────────
test('a resumed save is re-checked when it runs, not when it was planned: an append whose character lost its profile in between → 409, no view added', P, async () => {
  const s = await setup({ roster: ['bea'], profiles: { bea: 'PROFILE\n' }, refs: { 'bea-01.png': png.solidPng(4, 4, [255, 0, 0]) }, views: ['profile'], mutate: asExtend(['bea-01.png']) });
  try {
    await applyCommit(await planCommit(s.args));
    // As if it crashed right after recording its plan: nothing placed yet.
    for (const f of refsList(s.refsDir)) if (f !== 'bea-01.png') fs.rmSync(path.join(s.refsDir, f));
    fs.rmSync(charFile(s.studio, 'bea'), { force: true });
    await rewindToCommitting(s.draftDir);

    const plan = await planCommit({ ...s.args, draft: await cd.readDraft(s.draftDir), existingRefs: fs.readdirSync(s.refsDir) });
    assert.equal(plan.recorded, true, 'the recorded plan');
    assert.deepEqual(plan.conflicts, [], 'fine when it was planned');
    fs.rmSync(path.join(s.profilesDir, 'bea.md')); // …and gone before it ran
    await refuses(() => applyCommit(plan), (e) => {
      assert.equal(e.statusCode, 409);
      assert.match(e.message, /no longer exists/);
      return true;
    });
    assert.deepEqual(refsList(s.refsDir), ['bea-01.png'], 'no orphan view was saved');
    assert.ok(!fs.existsSync(charFile(s.studio, 'bea')), 'no character file written');
    assert.equal((await cd.readDraft(s.draftDir)).status, 'committing', 'still resumable once the character is back');

    fs.writeFileSync(path.join(s.profilesDir, 'bea.md'), 'PROFILE\n');
    await applyCommit(plan);
    assert.equal((await cd.readDraft(s.draftDir)).status, 'committed');
  } finally { s.cleanup(); }
});

// ── extending an existing character through the web studio ───────────────────
test('append runs its source guard under the studio save lock, before the first write and again on resume', P, async () => {
  const s = await setup({ refs: { 'bea-01.png': imgBytes(0) }, profiles: { bea: '# Bea\n' }, mutate: asExtend(['bea-01.png']) });
  try {
    const plan = await planCommit(s.args);
    const blocked = async (draft) => {
      assert.ok(fs.existsSync(path.join(s.studio, 'characters/.saves.lock')), 'same lock as character deletion');
      assert.equal(draft.id, s.draft.id);
      throw Object.assign(new Error('the drawing source changed'), { statusCode: 409 });
    };
    await assert.rejects(applyCommit(plan, { guard: blocked }), /drawing source changed/);
    assert.equal((await cd.readDraft(s.draftDir)).status, 'open');
    assert.deepEqual(refsList(s.refsDir), ['bea-01.png']);
    const { draftDir } = s;
    const rec = { slug: plan.slug, name: plan.name, mode: plan.mode, files: plan.files, startedAt: NOW };
    await cd.writeDraft(draftDir, { ...s.draft, commit: rec, status: 'committing' });
    fs.copyFileSync(path.join(draftDir, plan.files[0].from), plan.files[0].to);
    await assert.rejects(applyCommit(plan, { guard: blocked }), /drawing source changed/);
    assert.equal((await cd.readDraft(draftDir)).status, 'committing');
    assert.deepEqual(refsList(s.refsDir), ['bea-01.png', 'bea-02.png']);
    await applyCommit(plan, { guard: (d) => assert.equal(d.status, 'committing') });
    assert.equal((await cd.readDraft(draftDir)).status, 'committed');
  } finally { s.cleanup(); }
});

test('append carries the selected source, an explicit Match and view tags, preserving the first reference', P, async () => {
  const refs = { 'bea-01.png': imgBytes(7), 'bea-03.png': imgBytes(0) };
  const s = await setup({ refs, profiles: { bea: '# Bea\n' }, mutate: (d) => {
    const extended = asExtend(Object.keys(refs))(d);
    extended.target.heroRef = 'bea-03.png';
    extended.images[0].provenance.origin = 'bea-03.png';
    extended.brief.style = null;
    return extended;
  } });
  try {
    await writeCharacterMeta(path.join(s.studio, 'characters'), { slug: 'bea', style: 'comic', hero: 'bea-01.png' });
    const result = await applyCommit(await planCommit(s.args));
    const meta = JSON.parse(fs.readFileSync(charFile(s.studio, 'bea')));
    assert.equal(meta.hero, 'bea-03.png');
    assert.equal(meta.style, null, 'Match my image overrides an older style');
    assert.equal(meta.imageModel, MODEL);
    assert.deepEqual(basenames(result.files), ['bea-04.png', 'bea-05.png']);
    assert.match(fs.readFileSync(path.join(s.refsDir, 'bea-04.txt'), 'utf8'), /view:\s*three-quarter\b/);
    assert.match(fs.readFileSync(path.join(s.refsDir, 'bea-05.txt'), 'utf8'), /view:\s*full-body\b/);
    for (const [file, bytes] of Object.entries(refs)) assert.deepEqual(fs.readFileSync(path.join(s.refsDir, file)), bytes);
  } finally { s.cleanup(); }
});

test('append from zero references makes the first new look the remembered front', P, async () => {
  const s = await setup({ profiles: { bea: '# Bea\n' }, mutate: (d) => ({
    ...d, kind: 'extend', target: { slug: 'bea', name: 'Bea', heroRef: null, existingRefs: [] },
  }) });
  try {
    const plan = await planCommit(s.args);
    assert.equal(plan.files[0].view, 'front');
    await applyCommit(plan);
    const meta = JSON.parse(fs.readFileSync(charFile(s.studio, 'bea')));
    assert.equal(meta.hero, 'bea-01.png');
    assert.equal(meta.refs[0].view, 'front');
  } finally { s.cleanup(); }
});

test('promoting one history image links the original source id without changing the character’s drawing choices', P, async () => {
  const origin = { draftId: '20261212-100000-aaaa', imageId: 'i011' };
  const s = await setup({ profiles: { bea: '# Bea\n' }, refs: { 'bea-01.png': imgBytes(7) }, views: [],
    mutate: (d) => ({ ...d, kind: 'extend', target: { slug: 'bea', name: 'Bea', heroRef: 'bea-01.png', existingRefs: ['bea-01.png'], promote: origin } }) });
  try {
    const prior = { slug: 'bea', name: 'Beatrice', hero: 'bea-01.png', style: 'chibi', imageModel: 'nano-banana-3@fal', brief: { description: 'a cook', look: 'a red scarf' }, draftIds: [origin.draftId] };
    await writeCharacterMeta(path.join(s.studio, 'characters'), prior);
    await applyCommit(await planCommit(s.args));
    const meta = JSON.parse(fs.readFileSync(charFile(s.studio, 'bea')));
    for (const key of ['name', 'style', 'hero', 'imageModel', 'brief']) assert.deepEqual(meta[key], prior[key], key);
    assert.equal(meta.refs[0].draftId, origin.draftId);
    assert.equal(meta.refs[0].imageId, origin.imageId);
    assert.deepEqual(meta.draftIds, [origin.draftId, s.draft.id]);
  } finally { s.cleanup(); }
});

test('create remembers the chosen look’s style even if the next batch would use a different preset', P, async () => {
  const s = await setup({ mutate: (d) => {
    d.images[0].prompt = cp.heroPrompt({ brief: d.brief, style: 'comic' });
    return d;
  } });
  try {
    await applyCommit(await planCommit(s.args));
    const meta = JSON.parse(fs.readFileSync(charFile(s.studio, 'bea')));
    assert.equal(meta.style, 'comic');
    assert.equal(meta.hero, 'bea-01.png');
  } finally { s.cleanup(); }
});

for (const names of [
  ['bea-front.jpg', 'bea-smiling.webp'], ['bea.jpg'], ['bea-01.png', 'bea-smiling.png'],
  ['bea-1.png'], ['bea-99.png'], ['bea-98.png'],
]) {
  test('append preserves render order before copying beside ' + names.join(', '), P, async () => {
    const refs = Object.fromEntries(names.map((file, i) => [file, imgBytes(i)]));
    const s = await setup({ refs, profiles: { bea: '# Bea\n' }, mutate: asExtend(names) });
    try {
      const before = snapshot(s.refsDir, s.profilesDir);
      const plan = await planCommit(s.args);
      assert.ok(plan.conflicts.some((c) => c.status === 409 && /render order/.test(c.reason)));
      await assert.rejects(applyCommit(plan), { statusCode: 409, message: /render order/ });
      assert.deepEqual(snapshot(s.refsDir, s.profilesDir), before);
      assert.equal((await cd.readDraft(s.draftDir)).status, 'open');
    } finally { s.cleanup(); }
  });
}

test('append checks the raw render order for this character alone and permits safe manual names', P, async () => {
  const owned = ['Bea Front.jpg', 'bea-09.png'];
  const foreign = ['bea-jr-front.png', 'bea-9007199254740992.png'];
  const refs = Object.fromEntries([...owned, ...foreign].map((file, i) => [file, imgBytes(i)]));
  const profiles = { bea: '# Bea\n', 'bea-jr': '# Bea Jr\n', 'bea-9007199254740992': '# Bea II\n' };
  const s = await setup({ refs, profiles, mutate: asExtend(owned) });
  try {
    const plan = await planCommit(s.args);
    assert.deepEqual(plan.conflicts, []);
    await applyCommit(plan);
    const files = refsList(s.refsDir).filter((file) => !file.endsWith('.txt') && !foreign.includes(file));
    assert.deepEqual(files, [...owned, 'bea-10.png', 'bea-11.png']);
  } finally { s.cleanup(); }
});

for (const partial of [false, true]) {
  test('recorded append with an unsafe original face stays intact ' + (partial ? 'after one copy' : 'before any copies'), P, async () => {
    const refs = { 'bea-front.jpg': imgBytes(0) };
    const s = await setup({ refs, profiles: { bea: '# Bea\n' }, mutate: asExtend(Object.keys(refs)) });
    try {
      // An early engine could record these destinations beside a manually named face.
      const { slug, name, mode, files } = await planCommit(s.args);
      assert.deepEqual(basenames(files), ['bea-01.png', 'bea-02.png']);
      const commit = { slug, name, mode, files, startedAt: NOW };
      const draft = await cd.writeDraft(s.draftDir, { ...s.draft, commit, status: 'committing' });
      if (partial) fs.copyFileSync(path.join(s.draftDir, files[0].from), files[0].to);
      const before = snapshot(s.refsDir, s.profilesDir, s.studio);
      const plan = await planCommit({ ...s.args, draft });
      assert.equal(plan.recorded, true);
      const { reason, status } = plan.conflicts[0];
      assert.equal(status, 409);
      assert.match(reason, /interrupted save.*bea-01\.png.*bea-front\.jpg.*render order/i);
      assert.match(reason, /archive.*studio.*profiles.*references.*captions/i);
      assert.doesNotMatch(reason, /Number the existing|reopen the character/);
      await assert.rejects(applyCommit(plan), { statusCode: 409, message: /recorded plan intact/ });
      assert.deepEqual(snapshot(s.refsDir, s.profilesDir, s.studio), before);
    } finally { s.cleanup(); }
  });
}

test('append rechecks render order under the save lock, including a partly placed batch', P, async () => {
  const s = await setup({ refs: { 'bea-01.png': imgBytes(0) }, profiles: { bea: '# Bea\n' }, mutate: asExtend(['bea-01.png']) });
  try {
    const plan = await planCommit(s.args);
    const late = path.join(s.refsDir, 'bea-extra.png');
    fs.writeFileSync(late, imgBytes(4));
    await assert.rejects(applyCommit(plan), { statusCode: 409, message: /render order/ });
    assert.equal((await cd.readDraft(s.draftDir)).status, 'open');
    const rec = { slug: plan.slug, name: plan.name, mode: plan.mode, files: plan.files, startedAt: NOW };
    await cd.writeDraft(s.draftDir, { ...s.draft, commit: rec, status: 'committing' });
    fs.copyFileSync(path.join(s.draftDir, plan.files[0].from), plan.files[0].to);
    const resume = () => cd.readDraft(s.draftDir).then((draft) => planCommit({ ...s.args, draft }));
    const [conflict] = (await resume()).conflicts;
    assert.match(conflict.reason, /bea-extra\.png.*render order/);
    assert.match(conflict.hint, /verified later addition/);
    await assert.rejects(applyCommit(plan), { statusCode: 409, message: /render order/ });
    assert.equal(fs.existsSync(plan.files[1].to), false);
    fs.unlinkSync(late);
    const ready = await resume();
    assert.deepEqual(ready.conflicts, []);
    await applyCommit(ready);
    assert.equal((await cd.readDraft(s.draftDir)).status, 'committed');
  } finally { s.cleanup(); }
});

test('append never rounds an unsafe numeric suffix into another occupied number', P, async () => {
  const refs = { 'bea-9007199254740992.png': imgBytes(7) };
  const s = await setup({ refs, profiles: { bea: '# Bea\n' }, mutate: asExtend(Object.keys(refs)) });
  try {
    await assert.rejects(planCommit(s.args), { statusCode: 409 });
    assert.deepEqual(fs.readFileSync(path.join(s.refsDir, Object.keys(refs)[0])), imgBytes(7));
  } finally { s.cleanup(); }
});

test('a changed image can never become the new source of truth during commit planning', P, async () => {
  for (const source of ['generated', 'upload']) {
    const s = await setup({ mutate: (draft) => {
      draft.images[0].provenance.source = source;
      if (source === 'upload') draft.images[0].role = source;
      return draft;
    } });
    try {
      fs.writeFileSync(path.join(s.draftDir, 'images/i001.png'), imgBytes(5));
      await assert.rejects(planCommit(s.args), { statusCode: 409 });
      assert.deepEqual(refsList(s.refsDir), []);
      assert.equal((await cd.readDraft(s.draftDir)).status, 'open');
    } finally { s.cleanup(); }
  }
});

test('a changed manifest digest after planning or in a recorded resume blocks the copy', P, async () => {
  for (const resuming of [false, true]) {
    const s = await setup();
    try {
      const plan = await planCommit(s.args);
      const changed = structuredClone(s.draft);
      changed.images[0].provenance.sha256 = 'c'.repeat(64);
      if (resuming) {
        changed.status = 'committing';
        changed.commit = { slug: plan.slug, name: plan.name, mode: plan.mode, files: plan.files, startedAt: NOW };
      }
      await cd.writeDraft(s.draftDir, changed);
      await assert.rejects(applyCommit(plan), { statusCode: 409 });
      assert.deepEqual(refsList(s.refsDir), []);
      assert.equal((await cd.readDraft(s.draftDir)).status, changed.status);
    } finally { s.cleanup(); }
  }
});

test('a registration callback runs after recording the plan under lock, before copies and never on replay', P, async () => {
  const s = await setup();
  try {
    let calls = 0;
    const register = async (draft) => {
      calls++;
      assert.equal(draft.status, 'committing');
      assert.ok(fs.existsSync(path.join(s.studio, 'characters/.saves.lock')));
      assert.deepEqual((await cd.readDraft(s.draftDir)).commit, draft.commit);
      assert.deepEqual(refsList(s.refsDir), []);
      throw new Error('simulated registration failure');
    };
    const plan = await planCommit(s.args);
    await assert.rejects(applyCommit(plan, { register }), /registration failure/);
    assert.equal(calls, 1);
    assert.deepEqual(refsList(s.refsDir), []);
    await applyCommit(plan, { register });
    await applyCommit(plan, { register });
    assert.equal(calls, 1);
  } finally { s.cleanup(); }
});

test('a clean front keeps Match on commit even when the next style is a preset', P, async () => {
  for (const legacy of [false, true]) {
    const s = await setup({ mutate: (draft) => {
      draft.kind = 'upload';
      draft.images[0].role = 'edit';
      draft.images[0].prompt = cp.cleanFrontPrompt({ brief: draft.brief });
      if (!legacy) draft.images[0].provenance.style = null;
      return draft;
    } });
    try {
      await applyCommit(await planCommit(s.args));
      assert.equal(JSON.parse(fs.readFileSync(charFile(s.studio, 'bea'))).style, null);
    } finally { s.cleanup(); }
  }
});

test('the browser and commit share one chosen-look style for saved, uploaded and legacy candidates', P, () => {
  const style = cp.chosenStyle;
  const preset = cp.styleById('comic');
  const prompt = cp.heroPrompt({ brief: { description: cp.styleById('anime').fragment }, style: preset });
  assert.equal(style({ role: 'look', prompt }, 'chibi'), 'comic');
  assert.equal(style({ role: 'look', prompt, provenance: { style: 'anime' } }, 'chibi'), 'anime');
  assert.equal(style({ role: 'edit', prompt, provenance: { style: null } }, 'chibi'), null);
  assert.equal(style({ role: 'edit', prompt: cp.cleanFrontPrompt() }, 'chibi'), null);
  assert.equal(style({ role: 'upload' }, 'chibi'), null);
  assert.equal(style({ role: 'existing', provenance: { style: null } }, 'chibi'), 'chibi');
});
