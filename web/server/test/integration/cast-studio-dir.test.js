// Where the cast studio is (app.js), and that no spec ever runs against a developer's real one.
//
// The web app and the terminal commands must share ONE studio: CAST_STUDIO_DIR is honoured by the
// same precedence as ENVIRONMENTS_DIR — explicit param → the server's own env → the project's .env →
// <root>/elements/studio (config.js's default) — and pinned into every child's env. An explicit
// elementsRoot (the demo, the cast specs) is an isolated install: its studio is <elementsRoot>/studio
// whatever the env says, or the demo would open a developer's real, paid drafts.
//
// buildApp awaits castSvc.recover(), which folds every draft and WRITES what moved (and takes each
// draft's writer lock). So every spec that boots the app must hand it an isolated studio — the
// GUARD below fails any buildApp() call in web/server/test that does not.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOST_ROOT = path.resolve(HERE, '../../../..');
const { buildApp } = await import('../../app.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kva-studio-dir-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

let n = 0;
/** Boot on the host repo with nothing isolated but runs/out and an .env of our own; return what it resolved. */
async function resolved({ envText = '', ...extra } = {}) {
  const root = path.join(tmp, `boot-${++n}`);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, '.env'), envText);
  const app = await buildApp({
    root: HOST_ROOT, runsDir: path.join(root, 'runs'), outDir: path.join(root, 'out'), envRoot: root,
    childEnv: { PATH: process.env.PATH, HOME: process.env.HOME },
    ...extra, // CAST_STUDIO_DIR (process env or .env) points each boot at a tmp studio
  });
  try {
    return { studio: app.ctx.castStudioDir, child: app.ctx.childEnv.CAST_STUDIO_DIR };
  } finally { await app.close(); }
}

async function withEnv(value, fn) {
  const before = process.env.CAST_STUDIO_DIR;
  if (value === undefined) delete process.env.CAST_STUDIO_DIR;
  else process.env.CAST_STUDIO_DIR = value;
  try { return await fn(); } finally {
    if (before === undefined) delete process.env.CAST_STUDIO_DIR;
    else process.env.CAST_STUDIO_DIR = before;
  }
}

test('CAST_STUDIO_DIR in the server\'s own env is the studio — and the children are pinned to it', async () => {
  const want = path.join(tmp, 'from-env');
  const got = await withEnv(want, () => resolved());
  assert.equal(got.studio, want);
  assert.equal(got.child, want, 'the children use the studio this server plans and folds');
});

test('CAST_STUDIO_DIR in the project .env is the studio when the server\'s env has none (read as data, dotenv\'s grammar)', async () => {
  const want = path.join(tmp, 'from-dotenv');
  const got = await withEnv(undefined, () => resolved({ envText: `# terminal and web share one studio\nCAST_STUDIO_DIR="${want}" # mine\n` }));
  assert.equal(got.studio, want);
  assert.equal(got.child, want);
});

test('a relative CAST_STUDIO_DIR is anchored at the project root, as config.js anchors it', async () => {
  const rel = path.relative(HOST_ROOT, path.join(tmp, 'relative-studio'));
  const got = await withEnv(rel, () => resolved());
  assert.equal(got.studio, path.join(tmp, 'relative-studio'));
});

test('precedence: explicit param → the server\'s env → .env; an explicit elementsRoot isolates the studio whatever the env says', async () => {
  const env = path.join(tmp, 'env-wins');
  const file = path.join(tmp, 'file-loses');
  assert.equal((await withEnv(env, () => resolved({ envText: `CAST_STUDIO_DIR=${file}\n` }))).studio, env, 'the server\'s env over .env');
  const param = path.join(tmp, 'param-wins');
  assert.equal((await withEnv(env, () => resolved({ castStudioDir: param, envText: `CAST_STUDIO_DIR=${file}\n` }))).studio, param, 'the param over both');
  const elements = path.join(tmp, 'isolated-elements');
  const isolated = await withEnv(env, () => resolved({ elementsRoot: elements, envText: `CAST_STUDIO_DIR=${file}\n` }));
  assert.equal(isolated.studio, path.join(elements, 'studio'), 'the demo never opens the env\'s studio');
  assert.equal(isolated.child, path.join(elements, 'studio'));
});

// ── PROFILES_DIR and ELEMENTS_REFERENCES_DIR ────────────────────────────────
// The children (renders, the cast CLIs) honour PROFILES_DIR / ELEMENTS_REFERENCES_DIR from .env; the
// server used to check names and save characters under the repository defaults regardless. Both are
// resolved ONCE now, by CAST_STUDIO_DIR's precedence, and the same folders reach the Cast page's
// routes, the cast creator and every child. Without the variables nothing changes.
async function withEnvVars(vars, fn) {
  const before = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}
const NO_DIR_VARS = { PROFILES_DIR: undefined, ELEMENTS_REFERENCES_DIR: undefined, CAST_STUDIO_DIR: undefined };

test('PROFILES_DIR / ELEMENTS_REFERENCES_DIR in the project .env: a character saved in the web studio lands where the renders read — the same folders for the server, the Cast page and every child', async () => {
  const root = path.join(tmp, 'dirs-from-env');
  const profiles = path.join(root, 'my-profiles');
  const refs = path.join(root, 'my-refs');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, '.env'), `PROFILES_DIR=${profiles}\nELEMENTS_REFERENCES_DIR="${refs}"\n`);
  const app = await withEnvVars(NO_DIR_VARS, () => buildApp({
    root: HOST_ROOT, runsDir: path.join(root, 'runs'), outDir: path.join(root, 'out'), envRoot: root,
    castStudioDir: path.join(root, 'studio'), childEnv: { PATH: process.env.PATH, HOME: process.env.HOME },
  }));
  const inject = (method, url, payload) => app.inject({ method, url, ...(payload !== undefined ? { payload } : {}) });
  try {
    assert.equal(app.ctx.profilesDir, profiles);
    assert.equal(app.ctx.refsDir, refs);
    assert.equal(app.ctx.childEnv.PROFILES_DIR, profiles, 'the children are pinned to the folders the server uses');
    assert.equal(app.ctx.childEnv.ELEMENTS_REFERENCES_DIR, refs);

    // A save from the web studio, end to end (free: local file writes only).
    const created = await inject('POST', '/api/cast/drafts', { name: 'Envy', description: 'A lighthouse keeper', style: '3d-animated' });
    assert.equal(created.statusCode, 201, created.body);
    const id = created.json().draft.id;
    const cd = await import(path.join(HOST_ROOT, 'src/lib/cast-draft.js'));
    const { solidPng } = await import(path.join(HOST_ROOT, 'test/helpers/png.js'));
    const dir = path.join(root, 'studio', 'drafts', id);
    const d = await cd.readDraft(dir);
    fs.writeFileSync(path.join(dir, 'images', 'i001.png'), solidPng(8, 8, [9, 9, 9]));
    const at = new Date().toISOString();
    await cd.writeDraft(dir, {
      ...d, seq: { ...d.seq, image: 1 },
      images: [{ id: 'i001', batchId: null, role: 'look', view: null, parentId: null, file: 'images/i001.png', prompt: 'seeded', status: 'done', error: null,
        provenance: { source: 'generated', origin: null, model: d.model, provider: 'fal', target: 't', requestId: 'r1', statusUrl: null, responseUrl: null, seed: null, width: 8, height: 8, sha256: null, submits: 1, submittedAt: at, completedAt: at, estUsd: 0.05, billedUsd: null } }],
    });
    assert.equal((await inject('PUT', `/api/cast/drafts/${id}/selection`, { hero: 'i001', views: [] })).statusCode, 200);
    const rev = (await inject('GET', `/api/cast/drafts/${id}/profile`)).json().rev;
    const saved = await inject('POST', `/api/cast/drafts/${id}/commit`, { expect: { name: 'Envy', style: d.brief.style, hero: 'i001', views: [], descriptions: {}, profile: rev } });
    assert.equal(saved.statusCode, 201, saved.body);
    assert.ok(fs.existsSync(path.join(profiles, 'envy.md')), 'the profile is in PROFILES_DIR');
    assert.ok(fs.existsSync(path.join(refs, 'envy-01.png')), 'the reference is in ELEMENTS_REFERENCES_DIR');
    assert.ok(!fs.existsSync(path.join(HOST_ROOT, 'profiles', 'envy.md')), 'never the repository default');

    // The Cast page sees it there, and serves its reference image.
    const chars = (await inject('GET', '/api/cast/characters')).json().characters;
    const envy = chars.find((c) => c.slug === 'envy');
    assert.ok(envy, 'the Cast page lists the saved character');
    const refsList = (await inject('GET', '/api/cast/references')).json().references;
    const ref = refsList.find((r) => r.id === 'envy-01');
    assert.ok(ref, 'and its reference');
    const img = await inject('GET', ref.url);
    assert.equal(img.statusCode, 200, `${ref.url} → ${img.statusCode}`);
    const media = new URL(ref.url, 'http://localhost');
    assert.equal(media.pathname, '/api/media/references/envy-01.png', 'a references folder outside elements/ has its own media URL');
    assert.ok(media.searchParams.get('v'), 'external references also refresh when replaced');
    assert.deepEqual((await inject('GET', media.pathname)).rawPayload, img.rawPayload, 'the original bare URL still works');
    // That folder is the person's own: only the reference images the Cast page lists are served from it.
    fs.writeFileSync(path.join(refs, 'notes.pdf'), 'SECRET pdf');
    fs.writeFileSync(path.join(refs, 'secret.txt'), 'SECRET text');
    fs.mkdirSync(path.join(refs, 'sub'), { recursive: true });
    fs.copyFileSync(path.join(refs, 'envy-01.png'), path.join(refs, 'sub', 'deep.png'));
    fs.writeFileSync(path.join(root, 'outside.png'), 'SECRET outside');
    fs.symlinkSync(path.join(root, 'outside.png'), path.join(refs, 'link.png'));
    // an image-NAMED link to a non-image in the same folder is not an image either
    fs.symlinkSync(path.join(refs, 'secret.txt'), path.join(refs, 'masked.png'));
    for (const url of ['/api/media/references/notes.pdf', '/api/media/references/secret.txt', '/api/media/references/envy-01.txt',
      '/api/media/references/sub/deep.png', '/api/media/references/sub%2fdeep.png', '/api/media/references/link.png', '/api/media/references/masked.png',
      '/api/media/references/..%2fmy-profiles%2fenvy.md', '/api/media/references/%2e%2e/outside.png', '/api/media/references/']) {
      const r = await inject('GET', url);
      assert.equal(r.statusCode, 404, `${url} → ${r.statusCode}`);
      assert.doesNotMatch(r.body, /SECRET/, url);
    }
    // A name is used as the server decoded it, once: `100%.png` is served, not refused as a bad escape.
    fs.copyFileSync(path.join(refs, 'envy-01.png'), path.join(refs, '100%.png'));
    const pct = await inject('GET', `/api/media/references/${encodeURIComponent('100%.png')}`);
    assert.equal(pct.statusCode, 200, pct.body);
    assert.deepEqual(pct.rawPayload, fs.readFileSync(path.join(refs, 'envy-01.png')));
    // …and a new draft under the same name is refused against THAT roster.
    const taken = await inject('POST', '/api/cast/drafts', { name: 'Envy', description: 'again', style: '3d-animated' });
    assert.equal(taken.statusCode, 409, taken.body);
  } finally { await app.close(); }
});

test('precedence for PROFILES_DIR / ELEMENTS_REFERENCES_DIR: explicit param → the server\'s env → .env → the defaults; an explicit elementsRoot isolates the references; no variables → exactly the old folders', async () => {
  const root = path.join(tmp, 'dirs-precedence');
  fs.mkdirSync(root, { recursive: true });
  const boot = async (vars, extra = {}, envText = '') => {
    fs.writeFileSync(path.join(root, '.env'), envText);
    const app = await withEnvVars({ ...NO_DIR_VARS, ...vars }, () => buildApp({
      root: HOST_ROOT, runsDir: path.join(root, 'runs'), outDir: path.join(root, 'out'), envRoot: root,
      castStudioDir: path.join(root, 'studio'), childEnv: { PATH: process.env.PATH, HOME: process.env.HOME }, ...extra,
    }));
    try { return { profiles: app.ctx.profilesDir, refs: app.ctx.refsDir, child: [app.ctx.childEnv.PROFILES_DIR, app.ctx.childEnv.ELEMENTS_REFERENCES_DIR] }; } finally { await app.close(); }
  };
  const file = `PROFILES_DIR=${path.join(root, 'file-p')}\nELEMENTS_REFERENCES_DIR=${path.join(root, 'file-r')}\n`;
  const none = await boot({});
  assert.deepEqual([none.profiles, none.refs], [path.join(HOST_ROOT, 'profiles'), path.join(HOST_ROOT, 'elements', 'references')], 'no variables: the folders this server always used');
  assert.deepEqual(none.child, [none.profiles, none.refs], '…and the children are told the same');
  const fromFile = await boot({}, {}, file);
  assert.deepEqual([fromFile.profiles, fromFile.refs], [path.join(root, 'file-p'), path.join(root, 'file-r')]);
  const fromEnv = await boot({ PROFILES_DIR: path.join(root, 'env-p'), ELEMENTS_REFERENCES_DIR: path.join(root, 'env-r') }, {}, file);
  assert.deepEqual([fromEnv.profiles, fromEnv.refs], [path.join(root, 'env-p'), path.join(root, 'env-r')], 'the server\'s env over .env');
  assert.deepEqual(fromEnv.child, [fromEnv.profiles, fromEnv.refs]);
  const rel = await boot({ PROFILES_DIR: path.relative(HOST_ROOT, path.join(root, 'rel-p')) });
  assert.equal(rel.profiles, path.join(root, 'rel-p'), 'a relative folder is anchored at the project root, as config.js anchors it');
  const isolated = await boot({ ELEMENTS_REFERENCES_DIR: path.join(root, 'env-r') }, { profilesDir: path.join(root, 'param-p'), elementsRoot: path.join(root, 'iso') }, file);
  assert.deepEqual([isolated.profiles, isolated.refs], [path.join(root, 'param-p'), path.join(root, 'iso', 'references')], 'explicit params (the demo, the specs) win over both');
  assert.deepEqual(isolated.child, [isolated.profiles, isolated.refs]);
});

// ── its records are never media, whichever root they sit under ─────────────
// /api/media serves three roots (runs, out, elements), and the studio can sit under any of them: under
// elementsRoot by default, under runsDir in the shipped demo (its elements live in runs-demo/), under
// any root a CAST_STUDIO_DIR points into. Only a draft's images are media; draft.json, request files,
// journals, profile texts and character files are refused by EVERY root's route.
test('the studio\'s records are refused on all three media roots — a studio inside runsDir (the demo layout) and one inside outDir; its images are still served', async () => {
  const { solidPng } = await import(path.join(HOST_ROOT, 'test/helpers/png.js'));
  const id = '20261212-100000-abcd';
  const lay = (studio) => {
    const d = path.join(studio, 'drafts', id);
    for (const sub of ['images', 'batches', 'profile']) fs.mkdirSync(path.join(d, sub), { recursive: true });
    fs.writeFileSync(path.join(d, 'draft.json'), '{"secret":"draft"}');
    fs.writeFileSync(path.join(d, 'images', 'i001.png'), solidPng(4, 4, [1, 2, 3]));
    fs.writeFileSync(path.join(d, 'batches', 'b001.request.json'), '{"secret":"request"}');
    fs.writeFileSync(path.join(d, 'batches', 'b001.journal.json'), '{"secret":"journal"}');
    fs.writeFileSync(path.join(d, 'profile', 'edited.md'), 'secret profile');
    fs.mkdirSync(path.join(studio, 'characters'), { recursive: true });
    fs.writeFileSync(path.join(studio, 'characters', 'zz.json'), '{"secret":"character"}');
  };
  const records = ['draft.json', 'batches/b001.request.json', 'batches/b001.journal.json', 'profile/edited.md'];
  for (const layout of ['studio in runsDir', 'studio in outDir']) {
    const root = path.join(tmp, `media-${layout.replace(/\W+/g, '-')}`);
    const runsDir = path.join(root, 'runs');
    const outDir = path.join(root, 'out');
    const inRuns = layout === 'studio in runsDir';
    const elementsRoot = inRuns ? path.join(runsDir, 'cast', 'elements') : path.join(root, 'elements');
    const castStudioDir = inRuns ? path.join(elementsRoot, 'studio') : path.join(outDir, 'studio');
    lay(castStudioDir);
    const app = await buildApp({
      root: HOST_ROOT, runsDir, outDir, envRoot: root, profilesDir: path.join(root, 'profiles'), elementsRoot, castStudioDir,
      childEnv: { PATH: process.env.PATH, HOME: process.env.HOME },
    });
    try {
      // The studio as each root's route spells it.
      const via = inRuns
        ? ['/api/media/runs/cast/elements/studio', '/api/media/elements/studio']
        : ['/api/media/out/studio'];
      for (const base of via) {
        const img = await app.inject({ method: 'GET', url: `${base}/drafts/${id}/images/i001.png` });
        assert.equal(img.statusCode, 200, `${layout}: ${base} still serves a draft image`);
        for (const rec of [...records.map((r) => `drafts/${id}/${r}`), 'characters/zz.json']) {
          const res = await app.inject({ method: 'GET', url: `${base}/${rec}` });
          assert.equal(res.statusCode, 404, `${layout}: ${base}/${rec} → ${res.statusCode}`);
          assert.doesNotMatch(res.body, /secret/, `${layout}: ${base}/${rec} leaks nothing`);
        }
      }
    } finally { await app.close(); }
  }
});

// A studio set outside elementsRoot (CAST_STUDIO_DIR) still holds paid images the person must SEE to
// choose a hero and views: they are served by /api/media/studio/* — a draft's own images only.
test('a studio outside elementsRoot: draft images get /api/media/studio/* URLs that serve them (the view and the list); its records, and anything linked out of a draft, are not served', async () => {
  const { solidPng } = await import(path.join(HOST_ROOT, 'test/helpers/png.js'));
  const cd = await import(path.join(HOST_ROOT, 'src/lib/cast-draft.js'));
  const root = path.join(tmp, 'studio-elsewhere');
  const studio = path.join(root, 'my-studio');
  fs.mkdirSync(root, { recursive: true });
  const app = await buildApp({
    root: HOST_ROOT, runsDir: path.join(root, 'runs'), outDir: path.join(root, 'out'), envRoot: root,
    profilesDir: path.join(root, 'profiles'), elementsRoot: path.join(root, 'elements'), castStudioDir: studio,
    childEnv: { PATH: process.env.PATH, HOME: process.env.HOME },
  });
  const get = (url) => app.inject({ method: 'GET', url });
  try {
    const created = await app.inject({ method: 'POST', url: '/api/cast/drafts', payload: { name: 'Far', description: 'A keeper far away', style: '3d-animated' } });
    assert.equal(created.statusCode, 201, created.body);
    const id = created.json().draft.id;
    const dir = path.join(studio, 'drafts', id);
    const d = await cd.readDraft(dir);
    const png = solidPng(6, 6, [1, 2, 3]);
    fs.writeFileSync(path.join(dir, 'images', 'i001.png'), png);
    fs.writeFileSync(path.join(root, 'outside.png'), 'SECRET outside');
    fs.symlinkSync(path.join(root, 'outside.png'), path.join(dir, 'images', 'i002.png'));
    const at = new Date().toISOString();
    const row = (imgId) => ({ id: imgId, batchId: null, role: 'look', view: null, parentId: null, file: `images/${imgId}.png`, prompt: 'seeded', status: 'done', error: null,
      provenance: { source: 'generated', origin: null, model: d.model, provider: 'fal', target: 't', requestId: 'r', statusUrl: null, responseUrl: null, seed: null, width: 6, height: 6, sha256: null, submits: 1, submittedAt: at, completedAt: at, estUsd: 0.05, billedUsd: null } });
    await cd.writeDraft(dir, { ...d, seq: { ...d.seq, image: 2 }, images: [row('i001'), row('i002')] });

    const v = (await get(`/api/cast/drafts/${id}`)).json().draft;
    const url = v.images.find((x) => x.id === 'i001').url;
    assert.equal(url, `/api/media/studio/drafts/${id}/images/i001.png`);
    assert.equal(v.images.find((x) => x.id === 'i002').url, null, 'an image that links out of the draft gets no URL');
    const img = await get(url);
    assert.equal(img.statusCode, 200, img.body);
    assert.deepEqual(img.rawPayload, png);
    assert.equal((await get('/api/cast/drafts')).json().drafts.find((x) => x.id === id).cover, url, 'the draft list shows it too');
    fs.writeFileSync(path.join(dir, 'batches', 'b001.request.json'), '{"secret":"request"}');
    for (const bad of [`drafts/${id}/draft.json`, `drafts/${id}/batches/b001.request.json`, `drafts/${id}/images/i002.png`,
      `drafts/${id}/images/i003.png`, `drafts/${id}/images/../draft.json`, `drafts/${id}%2fdraft.json`, 'characters/x.json', '']) {
      const r = await get(`/api/media/studio/${bad}`);
      assert.equal(r.statusCode, 404, `${bad} → ${r.statusCode}`);
      assert.doesNotMatch(r.body, /SECRET|secret/, bad);
    }
  } finally { await app.close(); }
});

// ── the guard ───────────────────────────────────────────────────────────────
// Spelled in two halves so this file's own source holds no call for the scan to find.
const CALL = ['buildApp', '({'].join('');
/** Every call of buildApp on an object literal in a source text, as its argument text and line. */
function buildAppCalls(src) {
  const out = [];
  let i = 0;
  while ((i = src.indexOf(CALL, i)) !== -1) {
    let depth = 0;
    let j = i + CALL.length - 1;
    for (; j < src.length; j += 1) {
      if (src[j] === '{') depth += 1;
      else if (src[j] === '}' && --depth === 0) break;
    }
    out.push({ text: src.slice(i, j + 1), line: src.slice(0, i).split('\n').length });
    i = j;
  }
  return out;
}

test('GUARD: every buildApp() call in web/server/test isolates the cast studio — startup recovery WRITES to it, and a developer\'s real elements/studio holds paid drafts', () => {
  const files = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory() && e.name !== 'fixtures') walk(p);
      else if (e.isFile() && e.name.endsWith('.js')) files.push(p);
    }
  };
  walk(path.resolve(HERE, '..'));
  const calls = files.flatMap((f) => buildAppCalls(fs.readFileSync(f, 'utf8')).map((c) => ({ ...c, file: path.relative(HOST_ROOT, f) })));
  assert.ok(calls.length >= 30, `the scan finds the specs' boots (${calls.length})`);
  const open = calls.filter((c) => !/\b(castStudioDir|elementsRoot|CAST_STUDIO_DIR)\b/.test(c.text)).map((c) => `${c.file}:${c.line}`);
  assert.deepEqual(open, [], 'pass castStudioDir (a tmp folder) or an isolated elementsRoot to each of these');
  // …and the scanner sees an unisolated call for what it is (a self-check, so a broken scan fails here).
  assert.equal(buildAppCalls(`await ${CALL} root: HOST_ROOT, runsDir, outDir: { a: 1 } });`).filter((c) => !/castStudioDir|elementsRoot/.test(c.text)).length, 1);
});
