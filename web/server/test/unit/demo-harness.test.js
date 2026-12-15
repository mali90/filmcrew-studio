// The zero-spend demo harness (web/server/dev/demo.js) is what Playwright e2e drives and what a
// human uses to walk the app for free. The moment a Segmind backend is selectable in the UI, the
// demo has to be able to render it — otherwise "try Seedance 2.5 on Segmind" in the demo reaches for
// api.segmind.com with a fake key and hangs, or worse, a real key and bills.
//
// demo.js starts servers on import, so it is asserted at the SOURCE level (the same technique as the
// environments-route leak canary). These are structural facts, not prose:
//   * it boots the segmind mock alongside the fal mock
//   * childEnv points the render child at BOTH mocks, including the 2.5 endpoint and the Topaz slug
//   * /__demo/segmind-opts mirrors /__demo/fal-opts so e2e can flip failure modes
//   * /__demo/health reports the segmind base url
//   * SIGINT/SIGTERM close it (a leaked listener wedges the next `npm run demo` on EADDRINUSE)
//
// TDD (red first): demo.js knows nothing about Segmind.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const SRC = fs.readFileSync(path.join(ROOT, 'web/server/dev/demo.js'), 'utf8');
// The submit predicates live in a pure module of their own (leg A2), so they are asserted by
// BEHAVIOUR below; demo.js is still asserted at the source level for how it wires them.
const SUBMITS_SRC = fs.readFileSync(path.join(ROOT, 'web/server/dev/demo-submits.js'), 'utf8');
const { isImageSubmit, isRenderSubmit, imageSubmitInputs, llmCallCounts, imageOptsPatch, IMAGE_KNOBS } = await import('../../dev/demo-submits.js');
const { IMAGE_MODELS } = await import(path.join(ROOT, 'src/lib/image-models.js'));
const { INPUT_ARG } = await import(path.join(ROOT, 'src/lib/image-args.js'));
const { profilePrompt } = await import(path.join(ROOT, 'src/lib/cast-prompts.js'));
const { solidPng } = await import(path.join(ROOT, 'test/helpers/png.js'));

test('the demo boots the Segmind mock next to the fal mock', () => {
  assert.match(SRC, /test\/helpers\/segmind-server\.js/, 'it imports the same mock the suite uses');
  assert.match(SRC, /startSegmindServer\(/);
  // real ffmpeg clips for BOTH mocks, or a Segmind render produces bytes the player cannot show
  assert.match(SRC, /startSegmindServer\(\{[^}]*videoBytes/s, 'the segmind mock serves the same tiny mp4');
});

test('childEnv points the render child at the mocks — every Segmind knob included', () => {
  for (const key of [
    'SEGMIND_BASE_URL', 'SEGMIND_API_KEY', 'SEGMIND_UPLOAD_MODE',
    'SEGMIND_SEEDANCE25_SLUG', 'SEGMIND_SEEDANCE20_SLUG', 'SEGMIND_TOPAZ_SLUG',
    'FAL_SEEDANCE25_ENDPOINT',
  ]) {
    assert.match(SRC, new RegExp(`\\b${key}\\b`), `childEnv must set ${key}`);
  }
  // data-uri: the demo has no fal storage for Segmind refs, and this is the keyless path anyway
  assert.match(SRC, /SEGMIND_UPLOAD_MODE:\s*'data-uri'/);
  // the mock's base url, never the real host
  assert.ok(!/api\.segmind\.com/.test(SRC), 'the demo must never name the real Segmind host');
});

test('/__demo/segmind-opts mirrors /__demo/fal-opts, and health reports the mock', () => {
  assert.match(SRC, /'\/__demo\/segmind-opts'/, 'e2e flips segmind failure modes the same way it flips fal\'s');
  assert.match(SRC, /segmind\.opts/, 'it assigns onto the mock\'s mutable opts object');
  assert.match(SRC, /__demo\/health[\s\S]{0,260}segmind/, 'health names the segmind mock so a walkthrough can verify it');
});

test('both mocks are closed on SIGINT and SIGTERM (a leaked listener wedges the next demo run)', () => {
  for (const sig of ['SIGINT', 'SIGTERM']) {
    const block = SRC.match(new RegExp(`process\\.on\\('${sig}'[\\s\\S]{0,220}?\\}\\);`));
    assert.ok(block, `${sig} handler exists`);
    assert.match(block[0], /segmind\.close\(\)/, `${sig} closes the segmind mock`);
    assert.match(block[0], /fal\.close\(\)/, `${sig} still closes the fal mock`);
  }
});

// `/__demo/submits` can only say HOW MANY renders left the process. Proving that a "Fix this take"
// re-render really re-sent the seed its clip rendered from needs the request itself, so the harness
// also exposes the last render body per mock. Two structural properties matter and both are money
// ones: it is a GET (the spend filter counts POSTs, so an e2e reading it cannot inflate the number
// a zero-spend assertion is watching), and it shares ONE definition of "render submit" with the
// counter — two filters would eventually count different requests than they report.
test('/__demo/last-submit exposes the last render body without disturbing the spend count', () => {
  assert.match(SRC, /app\.get\('\/__demo\/last-submit'/, 'a GET: reading a body must never look like a submit');
  assert.ok(!/app\.post\('\/__demo\/last-submit'/.test(SRC), 'a POST here would be counted as a render submit');
  for (const mock of ['fal', 'segmind']) {
    assert.match(SRC, new RegExp(`__demo/last-submit[\\s\\S]{0,200}${mock}\\.requests`), `it reads the ${mock} mock's log`);
  }
  // one predicate, both readers — a body the count ignores (or vice versa) is a silent disagreement.
  // It is defined once, in dev/demo-submits.js, and demo.js only imports it: a second local definition
  // would let one reader drift from the other.
  assert.equal(SUBMITS_SRC.match(/export const isRenderSubmit = \(r\) =>/g)?.length, 1, 'the submit predicate is named once');
  assert.match(SRC, /import \{[^}]*\bisRenderSubmit\b[^}]*\} from '\.\/demo-submits\.js'/, 'demo.js takes it from the shared module');
  assert.ok(!/\b(const|let|var|function)\s+isRenderSubmit\b/.test(SRC), 'demo.js never defines a predicate of its own');
  assert.match(SRC, /renderSubmits = \(requests\) => requests\.filter\(isRenderSubmit\)/, 'the counter uses it');
  assert.match(SRC, /lastSubmit = \(requests\)[\s\S]{0,160}filter\(isRenderSubmit\)/, 'and so does the body reader');
  assert.match(SRC, /'\/__demo\/submits'[^\n]*renderSubmits\(fal\.requests\)[^\n]*renderSubmits\(segmind\.requests\)/,
    '/__demo/submits counts both mocks with it');
});

// ── cast images in the demo (leg A2) ────────────────────────────────────────
// The demo's spend counter was written for renders: today's rule counts every Segmind `/v2/<slug>`
// POST, and a cast image on Segmind is exactly that shape — so a look generated in the demo would read
// as a RENDER submit and break every "no render was sent" e2e assertion. Image submits get their own
// predicate, built from the image registry (never a hand-kept list of endpoints that drifts), their own
// counter, and their own failure-mode switch; the render predicate EXCLUDES them. Both live in
// dev/demo-submits.js, a pure module, so they are checked here by what they answer.

/** Today's render rule WITHOUT the image exclusion — only used to prove a check below is not vacuous. */
const rawRenderRule = (r) => r.method === 'POST' && (/(submit|probe)$/.test(r.path) || r.path.startsWith('/v2/'));
const POST = (p) => ({ method: 'POST', path: p });
const GET = (p) => ({ method: 'GET', path: p });

/** Every image submit path the registry implies: '/<fal endpoint>' and '/v2/<Segmind slug>'. */
const registryImagePaths = () => Object.values(IMAGE_MODELS).flatMap(({ providers }) => [
  ...[providers.fal?.t2i, providers.fal?.edit].filter(Boolean).map((e) => ({ provider: 'fal', path: `/${e}` })),
  ...[providers.segmind?.t2i, providers.segmind?.edit].filter(Boolean).map((s) => ({ provider: 'segmind', path: `/v2/${s}` })),
]);

/** The render endpoints and slugs the demo's childEnv actually points the render child at. */
const configuredRenderPaths = () => [...SRC.matchAll(/\b(FAL_\w+_ENDPOINT|SEGMIND_\w+_SLUG):\s*'([^']+)'/g)]
  .filter(([, key]) => key !== 'FAL_CREATE_VOICE_ENDPOINT') // a voice mint, not a render
  .map(([, key, value]) => (key.startsWith('SEGMIND_') ? `/v2/${value}` : `/${value}`));

test('a cast image POST is an image submit and NEVER a render submit, on either mock', () => {
  // The Segmind one is the case the exclusion exists for: it has the render shape exactly.
  const segmindImage = POST('/v2/gpt-image-2.6-sunburst');
  assert.equal(IMAGE_MODELS['gpt-image-2.6-sunburst'].providers.segmind.t2i, 'gpt-image-2.6-sunburst', 'a real registry slug');
  assert.ok(rawRenderRule(segmindImage), 'precondition: without the exclusion this POST WOULD count as a render');
  assert.equal(isImageSubmit(segmindImage), true);
  assert.equal(isRenderSubmit(segmindImage), false, 'a Segmind look must not move the render counter');

  const falImage = POST(`/${IMAGE_MODELS['gpt-image-2.6-sunburst'].providers.fal.t2i}`);
  assert.equal(isImageSubmit(falImage), true);
  assert.equal(isRenderSubmit(falImage), false, 'a fal look must not move the render counter');
  const falEdit = POST(`/${IMAGE_MODELS['nano-banana-3'].providers.fal.edit}`);
  assert.equal(isImageSubmit(falEdit), true, 'edit endpoints are image submits too (views, edits, restyles)');
  assert.equal(isRenderSubmit(falEdit), false);
});

test('every registry endpoint and slug is an image submit and not a render submit (built from IMAGE_MODELS)', () => {
  const paths = registryImagePaths();
  for (const provider of ['fal', 'segmind']) {
    assert.ok(paths.some((p) => p.provider === provider), `the registry has ${provider} image paths to check`);
  }
  for (const { provider, path: p } of paths) {
    assert.equal(isImageSubmit(POST(p)), true, `${provider} POST ${p} is an image submit`);
    assert.equal(isRenderSubmit(POST(p)), false, `${provider} POST ${p} is not a render submit`);
  }
  // …and the ones the exclusion is load-bearing for are really there (every Segmind slug), so this
  // test fails the moment `!isImageSubmit(r)` is dropped from the render predicate.
  assert.ok(paths.filter((p) => p.provider === 'segmind').every((p) => rawRenderRule(POST(p.path))));
});

test('renders still count: fal Kling, Seedance and probes, Segmind Seedance and Topaz', () => {
  const literal = ['/submit', '/seedance-submit', '/seedance25-submit', '/seedance-probe', '/seedance25-probe',
    '/v2/seedance-2.5', '/v2/seedance-2.0', '/v2/topaz-video-upscale'];
  const configured = configuredRenderPaths();
  for (const p of ['/submit', '/seedance-probe', '/v2/seedance-2.5', '/v2/topaz-video-upscale']) {
    assert.ok(configured.includes(p), `the demo still points the render child at ${p}`);
  }
  for (const p of new Set([...literal, ...configured])) {
    assert.equal(isRenderSubmit(POST(p)), true, `POST ${p} is a render submit`);
    assert.equal(isImageSubmit(POST(p)), false, `POST ${p} is not an image submit`);
  }
  // Not renders, not images: what a voice mint and the storage handshake post.
  for (const p of ['/create-voice', '/storage/upload/initiate']) {
    assert.equal(isRenderSubmit(POST(p)), false, `POST ${p} is not a render`);
    assert.equal(isImageSubmit(POST(p)), false, `POST ${p} is not an image`);
  }
});

test('GETs are neither — polls, results and downloads bill nothing', () => {
  const gets = [...registryImagePaths().map((p) => p.path), '/submit', '/seedance-probe',
    '/v2/seedance-2.5', '/v2/requests/1/status', '/v2/requests/1', '/requests/req_101/status'];
  for (const p of gets) {
    assert.equal(isImageSubmit(GET(p)), false, `GET ${p} is not an image submit`);
    assert.equal(isRenderSubmit(GET(p)), false, `GET ${p} is not a render submit`);
  }
});

test('the predicates are built from the registry, and the module stays safe on the demo\'s static chain', () => {
  // ONE import, the zero-import registry: anything reaching config.js would snapshot env before
  // demo.js points the transports at the mocks.
  const imports = [...SUBMITS_SRC.matchAll(/^\s*import\s[\s\S]*?from\s+'([^']+)'/gm)].map((m) => m[1]);
  assert.deepEqual(imports, ['../../../src/lib/image-models.js']);
  assert.ok(!/\bimport\(|\brequire\(|process\.env/.test(SUBMITS_SRC), 'no dynamic import, require or env read');
  assert.match(SUBMITS_SRC, /IMAGE_MODELS/, 'the fal endpoints and Segmind slugs come from IMAGE_MODELS');
  assert.equal(SUBMITS_SRC.match(/export const isImageSubmit = \(r\) =>/g)?.length, 1, 'the image predicate is named once');
  // never a literal image endpoint or slug that would go stale with the next model — in either file
  for (const { path: p } of registryImagePaths()) {
    const id = p.replace(/^\/(v2\/)?/, '');
    for (const [name, src] of [['demo-submits.js', SUBMITS_SRC], ['demo.js', SRC]]) {
      assert.ok(!src.includes(`'${id}'`) && !src.includes(`"${id}"`), `${name} hand-writes the image path "${id}"`);
    }
  }
  // the render predicate is today's rule with the image exclusion in front of it
  const render = SUBMITS_SRC.match(/export const isRenderSubmit = \(r\) =>[^\n]*(?:\n\s+[^\n]*)*?;/);
  assert.ok(render, 'isRenderSubmit is defined');
  assert.match(render[0], /!\s*isImageSubmit\(r\)/, 'a cast image is never counted as a render');
});

test('/__demo/image-submits is a GET that counts both mocks with the one image predicate', () => {
  assert.match(SRC, /import \{[^}]*\bisImageSubmit\b[^}]*\} from '\.\/demo-submits\.js'/, 'demo.js takes it from the shared module');
  assert.ok(!/\b(const|let|var|function)\s+isImageSubmit\b/.test(SRC), 'demo.js never defines a predicate of its own');
  assert.match(SRC, /app\.get\('\/__demo\/image-submits'/, 'a GET — reading the count must never look like a submit');
  assert.ok(!/app\.post\('\/__demo\/image-submits'/.test(SRC));
  for (const mock of ['fal', 'segmind']) {
    assert.match(SRC, new RegExp(`__demo/image-submits[\\s\\S]{0,240}${mock}\\.requests\\.filter\\(isImageSubmit\\)`),
      `it counts the ${mock} mock's log with isImageSubmit`);
  }
});

// ── what was sent, not only how often (leg A3) ─────────────────────────────
// The counters say that three views were bought; only the request says what they were drawn FROM, and
// only the LLM's own end says how often it was asked. demo-cast-hooks.test.js pins the two routes; here
// the helpers are held to the registry, to the real argument name and to real picture bytes.
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

test('an edit hands back exactly the pictures it was sent, on every image endpoint; a look from words hands back none', () => {
  const look = solidPng(8, 8, [200, 30, 60]);
  const other = solidPng(8, 8, [10, 120, 240]);
  const uri = (png) => `data:image/png;base64,${png.toString('base64')}`;
  for (const { provider, path: p } of registryImagePaths()) {
    const send = (args) => ({ ...POST(p), body: JSON.stringify({ prompt: 'a view', ...args }) });
    // INPUT_ARG is what the engine really puts them under: a renamed argument must fail here, not read as "no pictures"
    const hashes = imageSubmitInputs(send({ [INPUT_ARG]: [uri(look), uri(other)] })).map((b64) => sha256(Buffer.from(b64, 'base64')));
    assert.deepEqual(hashes, [sha256(look), sha256(other)], `${provider} ${p}: the bytes, in the order sent`);
    assert.deepEqual(imageSubmitInputs(send({})), [], `${provider} ${p}: text to image was drawn from no picture`);
  }
});

test('pictures are read off image submits alone — never a GET, a render, a voice mint or an unknown path', () => {
  const body = JSON.stringify({ [INPUT_ARG]: [`data:image/png;base64,${solidPng(2, 2).toString('base64')}`] });
  for (const { path: p } of registryImagePaths()) assert.deepEqual(imageSubmitInputs({ ...GET(p), body }), [], `GET ${p}`);
  for (const p of [...configuredRenderPaths(), '/create-voice', '/storage/upload/initiate', '/v2/requests/1', '/elsewhere']) {
    assert.deepEqual(imageSubmitInputs({ ...POST(p), body }), [], `POST ${p}`);
  }
});

test('the prompt the engine really sends for a profile is counted as a profile draft, and any other as a call', () => {
  const prompt = profilePrompt({ brief: { name: 'Bea', description: 'A night-shift baker' }, style: '3d-animated' });
  assert.deepEqual(llmCallCounts([prompt, 'an agent prompt about a cast profile']), { total: 2, profile: 1 });
  assert.deepEqual(llmCallCounts(['', '\n']), { total: 0, profile: 0 }, 'the setup check asks the command for its version, with no prompt: no LLM was called');
});

test('/__demo/image-opts checks the whole body first, then assigns onto both mocks\' opts', () => {
  assert.match(SRC, /app\.post\('\/__demo\/image-opts'/, 'a POST, like the other opts switches');
  const handler = SRC.match(/app\.post\('\/__demo\/image-opts'[\s\S]*?\n\}\);/);
  assert.ok(handler, 'the handler is found');
  const at = (re) => handler[0].search(re);
  assert.ok(at(/imageOptsPatch\(req\.body\)/) > 0, 'the body goes through the image-knob check');
  for (const mock of ['fal', 'segmind']) {
    const assign = at(new RegExp(`Object\\.assign\\(${mock}\\.opts, patch\\.${mock}\\)`));
    assert.ok(assign > 0, `it assigns the checked patch onto ${mock}.opts`);
    assert.ok(assign > at(/imageOptsPatch\(req\.body\)/), `…only after the check, so a refused body touches neither mock`);
  }
  assert.ok(!/Object\.assign\(\w+\.opts, req\.body/.test(handler[0]), 'never the raw body');
});

test('image opts: only image knobs for fal or segmind; anything else is a 400 and nothing is assigned', () => {
  assert.deepEqual(imageOptsPatch({ fal: { imageRefusal: 'nsfw', imageRefusalTimes: 1 }, segmind: { imageShape: 'images' } }),
    { fal: { imageRefusal: 'nsfw', imageRefusalTimes: 1 }, segmind: { imageShape: 'images' } });
  assert.deepEqual(imageOptsPatch({ segmind: { imageNoCost: true } }), { fal: {}, segmind: { imageNoCost: true } });
  assert.deepEqual(imageOptsPatch(undefined), { fal: {}, segmind: {} }, 'an empty POST changes nothing');
  assert.deepEqual(imageOptsPatch({}), { fal: {}, segmind: {} });

  const refused = (body, why) => assert.throws(() => imageOptsPatch(body), (e) => e.statusCode === 400 && typeof e.message === 'string', why);
  // a render knob, alone or next to an image one: the WHOLE body is refused, never half-applied
  refused({ fal: { validationFail: true } }, 'a render failure mode is not armed through image-opts');
  refused({ fal: { imageRefusal: 'nsfw', authFail: true } }, 'one bad key refuses the lot');
  refused({ segmind: { insufficientCredits: true } });
  refused({ runway: { imageShape: 'images' } }, 'an unknown mock');
  refused({ fal: { imageRefusal: 'nsfw' }, extra: 1 }, 'an unknown top-level key');
  refused([], 'an array body');
  refused('imageRefusal', 'a string body');
  refused({ fal: null }, 'a null mock entry');
  refused({ fal: ['imageRefusal'] }, 'an array mock entry');
  refused(JSON.parse('{"fal":{"__proto__":{"imageRefusal":"nsfw"}}}'), 'a prototype key never reaches a mock');
  refused(JSON.parse('{"__proto__":{"fal":{}}}'), 'nor a top-level one');
  // the two knobs that would make a mock treat a path as an image the demo's counters cannot see
  refused({ fal: { imagePaths: ['submit'] } }, 'imagePaths would split the mock from the counters');
  refused({ segmind: { imageSlugs: ['seedance-2.5'] } }, 'imageSlugs would split the mock from the counters');
});

// A knob is accepted only by the mock that READS it: a misspelt one, or one the other mock has no use
// for, would be assigned and never read — and a failure-mode spec would pass against an unarmed mock.
test('image opts: a misspelt knob, or one that mock never reads, is a 400 and nothing is assigned', () => {
  const refused = (body, why) => assert.throws(() => imageOptsPatch(body), (e) => e.statusCode === 400 && /reads no image knob/.test(e.message), why);
  refused({ fal: { imageRefusl: 'nsfw' } }, 'a typo of imageRefusal');
  refused({ fal: { imageSubmit500: 1 } }, 'a typo of imageSubmit5xx');
  refused({ segmind: { imageSubmit5xx: 1 } }, 'a fal knob sent to Segmind, which never reads it');
  refused({ segmind: { imageRefusal: 'nsfw' } }, 'nor this one');
  refused({ fal: { imageNoCost: true } }, 'a Segmind knob sent to fal');
  refused({ fal: { imageRefusal: 'nsfw' }, segmind: { imageCost: 0.1 } }, 'one unread knob refuses the lot');
  for (const mock of ['fal', 'segmind']) {
    for (const knob of IMAGE_KNOBS[mock]) assert.deepEqual(imageOptsPatch({ [mock]: { [knob]: 1 } })[mock], { [knob]: 1 }, `${mock}.${knob} is accepted`);
  }
});

test('IMAGE_KNOBS is exactly what each mock reads (opts.image…, fire(\'image…\')) minus the two widening knobs — the list cannot drift from the mocks', () => {
  for (const [mock, file] of [['fal', 'test/helpers/fal-server.js'], ['segmind', 'test/helpers/segmind-server.js']]) {
    const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
    const read = new Set([...src.matchAll(/\bopts\.(image[A-Za-z0-9]*)|\bfire\('(image[A-Za-z0-9]*)'\)/g)].map((m) => m[1] ?? m[2]));
    for (const w of ['imagePaths', 'imageSlugs']) read.delete(w);
    assert.ok(read.size > 0, `${file}: the scan finds the knobs`);
    assert.deepEqual([...IMAGE_KNOBS[mock]].sort(), [...read].sort(), `${mock}: IMAGE_KNOBS matches ${file}`);
  }
});

test('the demo\'s studio is isolated: it follows the runs-demo elementsRoot, never the repo\'s', () => {
  assert.match(SRC, /elementsRoot:\s*path\.join\(ROOT, 'runs-demo'/, 'elementsRoot is under runs-demo');
  assert.ok(!/elements\/studio/.test(SRC), 'demo.js never names the real studio');
  assert.ok(!/\bcastStudioDir\s*:/.test(SRC), 'the studio comes from buildApp\'s default (<elementsRoot>/studio)');
});
