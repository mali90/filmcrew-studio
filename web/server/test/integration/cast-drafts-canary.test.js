// The cast creator's server code stays OFF config.js's static path (leg A2-4).
//
// config.js snapshots process.env at its first import, and web/server/dev/demo.js points the
// transports at its mocks AFTER importing app.js. So anything app.js statically reaches must never
// reach config.js (or load dotenv): the demo — and the Playwright e2e that drives it — would quietly
// talk to the real providers. Host libs that need config are imported LAZILY (routes/cast.js's
// `host()`), and the paid work runs in CLI children anyway.
//
// This walks the RELATIVE static imports from app.js (dynamic `import()` is the allowed lazy path and
// is not followed) and proves three things:
//   1. the walk is real: it reaches the new cast modules and the config-free engine they build on;
//   2. it reaches no config.js, no dotenv, and none of the engine files that import config
//      (image-gen.js, cast-cli.js, llm.js) or any CLI;
//   3. the walker itself still detects config.js (a self-check on a file known to import it), so a
//      broken walker fails here instead of passing everything.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOST_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const rel = (f) => path.relative(HOST_ROOT, f).split(path.sep).join('/');

/** Every file reachable from `entry` through RELATIVE static imports/re-exports, plus bare specifiers seen. */
function staticGraph(entry) {
  const seen = new Set();
  const bare = new Map(); // specifier → files that import it
  const missing = [];
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const src = fs.readFileSync(file, 'utf8');
    const specifiers = [
      ...src.matchAll(/^\s*import\b[^;]*?\bfrom\s+['"]([^'"]+)['"]/gm),
      ...src.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm), // side-effect imports: `import 'dotenv/config'`
      ...src.matchAll(/^\s*export\b[^;]*?\bfrom\s+['"]([^'"]+)['"]/gm),
    ].map((m) => m[1]);
    for (const spec of specifiers) {
      if (!spec.startsWith('.')) {
        if (!bare.has(spec)) bare.set(spec, []);
        bare.get(spec).push(rel(file));
        continue;
      }
      const resolved = path.resolve(path.dirname(file), spec);
      if (!fs.existsSync(resolved)) { missing.push(`${rel(file)} → ${spec}`); continue; }
      visit(resolved);
    }
  };
  visit(entry);
  return { files: [...seen].map(rel), bare, missing };
}

const APP = path.join(HOST_ROOT, 'web/server/app.js');

test('the walk from app.js is real: it reaches the cast routes, service, router and the config-free engine', () => {
  const { files, missing } = staticGraph(APP);
  assert.deepEqual(missing, [], 'every relative import resolves');
  for (const want of [
    'web/server/routes/cast-drafts.js',
    'web/server/lib/cast-service.js',
    'web/server/lib/job-router.js',
    'src/lib/cast-draft.js',
    'src/lib/cast-commit.js',
    'src/lib/image-models.js',
  ]) {
    assert.ok(files.includes(want), `app.js statically reaches ${want}`);
  }
});

test('app.js\'s static graph reaches NO config.js, no dotenv, no config-importing engine file and no CLI', () => {
  const { files, bare } = staticGraph(APP);
  const configs = files.filter((f) => path.basename(f) === 'config.js');
  assert.deepEqual(configs, [], 'config.js is statically reachable — the demo/e2e mocks would be bypassed');
  const dotenv = [...bare.keys()].filter((s) => s === 'dotenv' || s.startsWith('dotenv/'));
  assert.deepEqual(dotenv, [], `dotenv is loaded statically by ${dotenv.map((s) => bare.get(s).join(', ')).join('; ')}`);
  for (const banned of ['src/lib/image-gen.js', 'src/lib/cast-cli.js', 'src/lib/llm.js', 'src/lib/fal.js', 'src/lib/segmind.js', 'src/lib/queue-transport.js']) {
    assert.ok(!files.includes(banned), `${banned} imports config (or talks to a provider) — import it lazily, or run it in a child`);
  }
  const clis = files.filter((f) => f.startsWith('src/cli/'));
  assert.deepEqual(clis, [], 'a CLI is never imported by the server — it is spawned');
});

test('the new route module\'s own static imports are limited to node builtins and config-free modules', () => {
  const file = path.join(HOST_ROOT, 'web/server/routes/cast-drafts.js');
  const src = fs.readFileSync(file, 'utf8');
  const specs = [...src.matchAll(/^\s*import\b[^;]*?\bfrom\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]);
  for (const s of specs) {
    assert.ok(s.startsWith('node:') || s.startsWith('.'), `routes/cast-drafts.js imports the package ${s} — no new dependencies`);
  }
  const { files } = staticGraph(file);
  assert.ok(!files.some((f) => path.basename(f) === 'config.js'));
});

test('the cast enqueue sites live in lib/cast-service.js alone (no route module names a cast CLI)', () => {
  const offenders = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.name === 'node_modules' || full === path.join(HOST_ROOT, 'web/server/test')) continue;
      if (e.isDirectory()) walk(full);
      else if (/\.[mc]?js$/.test(e.name)) {
        // code only: a comment may talk ABOUT the CLIs (a header explaining the lane, say)
        const src = fs.readFileSync(full, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/ .*$/gm, '');
        if (/cast-(images|profile)\.js/.test(src) && rel(full) !== 'web/server/lib/cast-service.js') offenders.push(rel(full));
      }
    }
  };
  walk(path.join(HOST_ROOT, 'web/server'));
  assert.deepEqual(offenders, [], 'only the cast service decides when a paid image batch or an LLM profile draft is queued');
  const svc = fs.readFileSync(path.join(HOST_ROOT, 'web/server/lib/cast-service.js'), 'utf8');
  assert.match(svc, /src\/cli\/cast-images\.js/, 'the image batch site');
  assert.match(svc, /src\/cli\/cast-profile\.js/, 'the profile draft site');
});

test('SELF-CHECK: the same walker finds config.js behind src/lib/cast-cli.js and src/lib/image-gen.js', () => {
  for (const known of ['src/lib/cast-cli.js', 'src/lib/image-gen.js']) {
    const { files } = staticGraph(path.join(HOST_ROOT, known));
    assert.ok(files.includes('config.js'), `${known} imports config.js — if the walker cannot see that, it cannot see anything`);
  }
});
