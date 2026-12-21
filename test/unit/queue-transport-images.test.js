// The image half of src/lib/queue-transport.js — how a finished image job becomes a file on disk.
//
//   resultImageFiles(result)        every image url in a result, in a fixed order, de-duplicated
//   downloadImageResult(result, destBase, label)
//                                   the FIRST image → <destBase>.<ext from the SIGNATURE>; data: urls
//                                   are decoded locally (no request); http(s) GETs carry NO auth
//                                   (Segmind's CDN rejects the key); a payload that is not PNG/JPEG/
//                                   WebP is refused and leaves NOTHING behind (temp + exclusive link)
//   isRefusedImageResult(result)    no image, or an NSFW flag
//   imageContentPolicyError(…)      the "generated image" sentence, keeping the content_policy_violation
//                                   token the web banner keys off
//   isPreSendError(err)             the transport failures that PROVE a POST never left (mirrors segmind.js)
//
// A paid image that downloads as HTML (an expired CDN link, an error page) must never be stored as
// "i003.png": the commit would copy it into elements/references and the next render would upload it.
//
// TDD (red first, leg A1-3): none of these exports exist yet.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { neutralizeDotenv } from '../helpers/env.js';
import { mkTmp } from '../helpers/tmp.js';
import { armed, pending } from '../helpers/tdd.js';

neutralizeDotenv();
process.env.LOG_LEVEL = 'error';

const qt = await armed(() => import('../../src/lib/queue-transport.js'), [
  'resultImageFiles', 'downloadImageResult', 'isRefusedImageResult', 'imageContentPolicyError', 'isPreSendError', 'isContentPolicyError',
]);
const png = await armed(() => import('../helpers/png.js'), ['solidPng']);
const P = pending(qt && png, 'A1-3: queue-transport image helpers + test/helpers/png.js');
const { resultImageFiles, downloadImageResult, isRefusedImageResult, imageContentPolicyError, isPreSendError, isContentPolicyError } = qt ?? {};

const PNG = png ? png.solidPng(3, 2, [255, 0, 0]) : Buffer.alloc(0);
// Whole (if fake) images: a JPEG ends with its EOI marker, a WebP's RIFF size covers its payload.
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), Buffer.from('JFIF\0fake-jpeg-body'), Buffer.from([0xff, 0xd9])]);
const WEBP_BODY = Buffer.from('WEBPVP8 fake-webp-body');
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([WEBP_BODY.length, 0, 0, 0]), WEBP_BODY]);
const HTML = Buffer.from('<!doctype html><html><body>Access denied</body></html>');
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42fake-video')]);

// A local CDN: records every request (path + the auth headers it was sent).
const hits = [];
const ROUTES = { '/a.png': PNG, '/b.jpg': JPEG, '/c.webp': WEBP, '/d.html': HTML, '/e.mp4': MP4, '/f.empty': Buffer.alloc(0), '/noext': PNG };
const server = http.createServer((req, res) => {
  hits.push({ path: req.url, authorization: req.headers.authorization, apiKey: req.headers['x-api-key'] });
  // Chunked: no Content-Length, so only counting the bytes can bound it.
  if (req.url === '/chunked.png') {
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.write(PNG.subarray(0, 10));
    return res.end(PNG.subarray(10));
  }
  const body = ROUTES[req.url];
  if (!body) { res.writeHead(404); return res.end('gone'); }
  res.writeHead(200, { 'content-type': 'application/octet-stream' });
  res.end(body);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const CDN = `http://127.0.0.1:${server.address().port}`;
test.after(() => new Promise((r) => server.close(r)));

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const dataUrl = (buf, mime = 'image/png') => `data:${mime};base64,${buf.toString('base64')}`;

// ── resultImageFiles ────────────────────────────────────────────────────────
test('resultImageFiles reads every documented result shape', P, () => {
  assert.deepEqual(resultImageFiles({ images: [{ url: 'u1', width: 1024 }, { url: 'u2' }] }), ['u1', 'u2'], 'fal: images[] of objects');
  assert.deepEqual(resultImageFiles({ images: ['u1', 'u2'] }), ['u1', 'u2'], 'images[] of strings');
  assert.deepEqual(resultImageFiles({ image: { url: 'u1' } }), ['u1'], 'image object');
  assert.deepEqual(resultImageFiles({ image: 'u1' }), ['u1'], 'image string');
  assert.deepEqual(resultImageFiles({ output: 'u1' }), ['u1'], 'Segmind: output string');
  assert.deepEqual(resultImageFiles({ output: ['u1', 'u2'] }), ['u1', 'u2'], 'output array of strings');
  assert.deepEqual(resultImageFiles({ output: [{ url: 'u1' }, 'u2'] }), ['u1', 'u2'], 'output array of mixed');
  assert.deepEqual(resultImageFiles({ url: 'u1' }), ['u1'], 'top-level url');
  const d = dataUrl(PNG);
  assert.deepEqual(resultImageFiles({ images: [{ url: d }] }), [d], 'data: urls count');
});

test('resultImageFiles: fixed order (images, image, output, url) and no duplicates', P, () => {
  assert.deepEqual(resultImageFiles({ url: 'd', output: 'c', image: 'b', images: [{ url: 'a' }] }), ['a', 'b', 'c', 'd']);
  assert.deepEqual(resultImageFiles({ images: [{ url: 'a' }, 'a'], image: { url: 'a' }, output: ['a'], url: 'a' }), ['a']);
});

test('resultImageFiles: nothing → []', P, () => {
  for (const r of [null, undefined, {}, { images: [] }, { images: [{}] }, { output: [] }, { video: { url: 'v.mp4' } }, 'oops']) {
    assert.deepEqual(resultImageFiles(r), [], JSON.stringify(r));
  }
});

// ── downloadImageResult ─────────────────────────────────────────────────────
test('a data: url is decoded locally — ZERO http requests — and lands with the signature\'s extension', P, async () => {
  const { dir, cleanup } = mkTmp('qt-img');
  try {
    const before = hits.length;
    const r = await downloadImageResult({ images: [{ url: dataUrl(PNG), width: 1024, height: 1024 }] }, path.join(dir, 'images', 'i001'), 'test');
    assert.equal(hits.length, before, 'no request reached the CDN');
    assert.equal(r.file, path.join(dir, 'images', 'i001.png'), 'absolute final path, extension added');
    assert.ok(path.isAbsolute(r.file));
    assert.ok(['png', '.png'].includes(r.ext));
    assert.equal(r.mime, 'image/png');
    const disk = fs.readFileSync(r.file);
    assert.deepEqual(disk, PNG);
    assert.equal(r.sha256, sha(disk), 'sha256 of the bytes on disk');
    assert.equal(r.bytes, disk.length);
    assert.equal(r.width, 1024, 'width/height from the result entry when present');
    assert.equal(r.height, 1024);
  } finally { cleanup(); }
});

test('a recovered download can reuse identical bytes without replacing the original file', P, async () => {
  const { dir, cleanup } = mkTmp('qt-img');
  try {
    const base = path.join(dir, 'i001');
    const file = base + '.png';
    fs.writeFileSync(file, PNG);
    const before = fs.lstatSync(file);
    const result = await downloadImageResult({ output: dataUrl(PNG) }, base, 'test');
    assert.equal(result.file, file);
    assert.equal(result.sha256, sha(PNG));
    assert.equal(fs.lstatSync(file).ino, before.ino);
    assert.deepEqual(fs.readdirSync(dir), ['i001.png']);
  } finally { cleanup(); }
});

test('a download never follows or replaces a link even to the same image', P, async () => {
  const { dir, cleanup } = mkTmp('qt-img');
  try {
    const base = path.join(dir, 'i001');
    fs.writeFileSync(path.join(dir, 'other.png'), PNG);
    fs.symlinkSync('other.png', base + '.png');
    await assert.rejects(downloadImageResult({ output: dataUrl(PNG) }, base, 'test'),
      (e) => e.kind === 'download' && /already exists/.test(e.message));
    assert.equal(fs.readlinkSync(base + '.png'), 'other.png');
    assert.deepEqual(fs.readdirSync(dir).sort(), ['i001.png', 'other.png']);
  } finally { cleanup(); }
});

test('PNG, JPEG and WebP over http are accepted; the extension comes from the SIGNATURE', P, async () => {
  const { dir, cleanup } = mkTmp('qt-img');
  try {
    const p = await downloadImageResult({ images: [{ url: `${CDN}/noext` }] }, path.join(dir, 'i001'), 'test');
    assert.equal(path.extname(p.file), '.png', 'an extensionless CDN url still lands as .png');
    assert.equal(p.width, 3, 'no width in the result → read from the PNG IHDR');
    assert.equal(p.height, 2);
    assert.equal(p.sha256, sha(fs.readFileSync(p.file)));

    const j = await downloadImageResult({ output: `${CDN}/b.jpg` }, path.join(dir, 'i002'), 'test');
    assert.match(j.file, /i002\.jpe?g$/);
    assert.equal(j.mime, 'image/jpeg');
    assert.equal(j.width, null, 'no size in the result and not a PNG → null, never a guess');
    assert.equal(j.height, null);

    const w = await downloadImageResult({ image: { url: `${CDN}/c.webp` } }, path.join(dir, 'i003'), 'test');
    assert.equal(path.extname(w.file), '.webp');
    assert.equal(w.mime, 'image/webp');
    assert.deepEqual(fs.readFileSync(w.file), WEBP);
  } finally { cleanup(); }
});

test('the download GET carries NO Authorization and NO x-api-key header', P, async () => {
  const { dir, cleanup } = mkTmp('qt-img');
  try {
    const before = hits.length;
    await downloadImageResult({ images: [{ url: `${CDN}/a.png` }] }, path.join(dir, 'i001'), 'test');
    const mine = hits.slice(before);
    assert.equal(mine.length, 1);
    assert.equal(mine[0].authorization, undefined);
    assert.equal(mine[0].apiKey, undefined);
  } finally { cleanup(); }
});

test('only the FIRST image url is fetched', P, async () => {
  const { dir, cleanup } = mkTmp('qt-img');
  try {
    const before = hits.length;
    const r = await downloadImageResult({ images: [{ url: `${CDN}/a.png` }, { url: `${CDN}/b.jpg` }] }, path.join(dir, 'i001'), 'test');
    assert.deepEqual(hits.slice(before).map((h) => h.path), ['/a.png']);
    assert.equal(path.extname(r.file), '.png');
  } finally { cleanup(); }
});

test('HTML, MP4, empty and missing payloads throw kind "download" and leave NOTHING in the directory', P, async () => {
  for (const [label, result] of [
    ['html', { images: [{ url: `${CDN}/d.html` }] }],
    ['mp4', { images: [{ url: `${CDN}/e.mp4` }] }],
    ['empty', { images: [{ url: `${CDN}/f.empty` }] }],
    ['404', { images: [{ url: `${CDN}/missing.png` }] }],
    ['html data url', { images: [{ url: dataUrl(HTML, 'image/png') }] }],
    ['no url at all', { images: [] }],
  ]) {
    const { dir, cleanup } = mkTmp('qt-img');
    try {
      await assert.rejects(downloadImageResult(result, path.join(dir, 'i001'), 'test'), (e) => {
        assert.equal(e.kind, 'download', `${label}: kind`);
        return true;
      }, label);
      assert.deepEqual(fs.readdirSync(dir), [], `${label}: no file and no temp file left behind`);
    } finally { cleanup(); }
  }
});

// Segmind's v2 image result shape is unverified (tech-design A.7). A bare base64 string is one
// plausible shape: it must land as an image, not fail a PAID image for good.
test('a bare base64 image (no data: prefix) is decoded locally — ZERO requests — by its signature', P, async () => {
  const { dir, cleanup } = mkTmp('qt-img');
  try {
    const before = hits.length;
    const p = await downloadImageResult({ output: PNG.toString('base64') }, path.join(dir, 'i001'), 'test');
    assert.equal(hits.length, before);
    assert.equal(path.extname(p.file), '.png');
    assert.deepEqual(fs.readFileSync(p.file), PNG);
    const j = await downloadImageResult({ output: `${JPEG.toString('base64').slice(0, 12)}\n${JPEG.toString('base64').slice(12)}` }, path.join(dir, 'i002'), 'test');
    assert.equal(j.mime, 'image/jpeg', 'line-wrapped base64 too');
  } finally { cleanup(); }
});

// A string no reader understands is not the provider's last word: the job may be paid for, and a
// reader that learns the shape could fetch it. So it is `retrievable`, and leaves nothing behind.
test('a string that is neither a url nor an image throws kind "download" with retrievable:true', P, async () => {
  for (const s of ['ftp://cdn.invalid/out.bin', 'not an image at all', HTML.toString('base64')]) {
    const { dir, cleanup } = mkTmp('qt-img');
    try {
      await assert.rejects(downloadImageResult({ output: s }, path.join(dir, 'i001'), 'test'), (e) => {
        assert.equal(e.kind, 'download');
        assert.equal(e.retrievable, true, s.slice(0, 30));
        return true;
      });
      assert.deepEqual(fs.readdirSync(dir), []);
    } finally { cleanup(); }
  }
});

test('a refused download never replaces an earlier good file at another name', P, async () => {
  const { dir, cleanup } = mkTmp('qt-img');
  try {
    await downloadImageResult({ images: [{ url: `${CDN}/a.png` }] }, path.join(dir, 'i001'), 'test');
    await assert.rejects(downloadImageResult({ images: [{ url: `${CDN}/d.html` }] }, path.join(dir, 'i002'), 'test'));
    assert.deepEqual(fs.readdirSync(dir), ['i001.png']);
  } finally { cleanup(); }
});

// ── refusal + content policy ────────────────────────────────────────────────
test('isRefusedImageResult: an empty answer where the image belongs, or any NSFW flag — never a shape it cannot read', P, () => {
  for (const r of [{ images: [] }, { output: [] }, { output: '' },
    { images: [{ url: 'u' }], has_nsfw_concepts: [false, true] },
    { images: [{ url: 'u' }], nsfw: true },
    { images: [{ url: 'u' }], is_nsfw: true },
  ]) assert.equal(isRefusedImageResult(r), true, JSON.stringify(r));
  for (const r of [
    { images: [{ url: 'u' }] },
    { images: [{ url: 'u' }], has_nsfw_concepts: [false] },
    { output: 'u', nsfw: false },
    // Unreadable is not refused: a refusal is final, and these may be paid images a reader can fetch later.
    null, 'not json', {}, { data: { file: 'u' } }, { images: [{ path: 'u' }] }, { output: null },
  ]) assert.equal(isRefusedImageResult(r), false, JSON.stringify(r));
});

test('imageContentPolicyError: "generated image" wording, the token kept, kind "refused"', P, () => {
  const raw = new Error('HTTP 422 Unprocessable Entity on http://x/rs: [{"msg":"Output image has sensitive content.","type":"content_policy_violation"}]');
  const e = imageContentPolicyError(raw, 'openai/gpt-image-2.6/sunburst/text-to-image');
  assert.equal(e.kind, 'refused');
  assert.ok(e.message.startsWith('fal openai/gpt-image-2.6/sunburst/text-to-image: the generated image was flagged by content moderation as sensitive (content_policy_violation)'), e.message);
  assert.ok(e.message.includes('Output image has sensitive content'), 'a slice of the provider message survives');
  assert.equal(isContentPolicyError(e), true, 'the shared classifier (and the web banner) still recognise it');
  const sg = imageContentPolicyError(new Error('FAILED'), 'nano-banana-3', 'Segmind');
  assert.ok(sg.message.startsWith('Segmind nano-banana-3: the generated image'));
  assert.match(sg.message, /content_policy_violation/);
});

test('imageContentPolicyError: the provider\'s sentence is kept whole behind a real request id and endpoint — and a page of an answer is not', P, () => {
  const t2i = 'openai/gpt-image-2.6/sunburst/text-to-image';
  const answer = `fal job 764cabcf-b745-4b3e-ae38-1200304cf45b on ${t2i}: HTTP 422 on the result request: [{"loc":["body","generated_image"],"msg":"Output image has sensitive content.","type":"content_policy_violation"}]`;
  assert.ok(imageContentPolicyError(new Error(answer), t2i).message.endsWith(`[${answer}]`));
  assert.ok(imageContentPolicyError(new Error(answer + '<p>'.repeat(2000)), t2i).message.length < 800, 'it goes into a journal, and onto a page');
});

// ── pre-send classification (mirrors segmind.js PRE_SEND_CODES) ─────────────
const causedBy = (code) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code }) });

test('isPreSendError: provably-unsent failures, found down the cause chain and inside AggregateErrors', P, () => {
  assert.equal(isPreSendError(causedBy('ECONNREFUSED')), true);
  assert.equal(isPreSendError(causedBy('ENOTFOUND')), true);
  assert.equal(isPreSendError(causedBy('UND_ERR_CONNECT_TIMEOUT')), true);
  const deep = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('wrapped'), { cause: Object.assign(new Error('x'), { code: 'EHOSTUNREACH' }) }) });
  assert.equal(isPreSendError(deep), true, 'two levels down');
  const agg = Object.assign(new TypeError('fetch failed'), { cause: new AggregateError([Object.assign(new Error('a'), { code: 'ECONNREFUSED' })], 'all failed') });
  assert.equal(isPreSendError(agg), true, 'inside an AggregateError');
});

test('isPreSendError: an abort, a reset or anything unknown is NOT provably unsent', P, () => {
  const abort = Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
  assert.equal(isPreSendError(abort), false, 'our own timeout may fire after the provider accepted');
  assert.equal(isPreSendError(causedBy('ECONNRESET')), false, 'a reset may come after acceptance');
  assert.equal(isPreSendError(causedBy('UND_ERR_SOCKET')), false);
  assert.equal(isPreSendError(new Error('HTTP 500')), false);
  assert.equal(isPreSendError(null), false);
  assert.equal(isPreSendError(undefined), false);
});

test('an image that arrived CUT OFF (signature only, no end) is refused — retrievable, nothing stored', P, async () => {
  for (const [label, bytes] of [['png', PNG.subarray(0, PNG.length - 12)], ['jpeg', JPEG.subarray(0, JPEG.length - 2)], ['webp', WEBP.subarray(0, WEBP.length - 4)]]) {
    const { dir, cleanup } = mkTmp('qt-img');
    try {
      await assert.rejects(downloadImageResult({ images: [{ url: dataUrl(bytes, 'image/png') }] }, path.join(dir, 'i001'), 'test'), (e) => {
        assert.equal(e.kind, 'download', label);
        assert.equal(e.retrievable, true, `${label}: the same request can be read again`);
        assert.match(e.message, /incomplete/, label);
        return true;
      });
      assert.deepEqual(fs.readdirSync(dir), [], `${label}: nothing stored`);
    } finally { cleanup(); }
  }
});

// ── a body is never buffered past what an image can weigh ───────────────────
// Up to four downloads run at once beside other paid jobs: a video (or an endless body) from a custom
// endpoint must not be held in memory. It is the provider's own answer, so it is final, not retried.
test('a body larger than an image can be is refused as it is read — declared length or not — as a FINAL download error: one GET, nothing stored', P, async () => {
  for (const route of ['/a.png', '/chunked.png']) {
    const { dir, cleanup } = mkTmp('qt-img');
    try {
      const before = hits.length;
      await assert.rejects(downloadImageResult({ images: [{ url: `${CDN}${route}` }] }, path.join(dir, 'i001'), 'test', { maxBytes: PNG.length - 1 }), (e) => {
        assert.equal(e.kind, 'download', route);
        assert.match(e.message, /larger than an image can be/, route);
        assert.ok(!e.cause && !e.retrievable, `${route}: final — asking again gets the same bytes`);
        return true;
      });
      assert.equal(hits.length - before, 1, `${route}: one GET, never retried`);
      assert.deepEqual(fs.readdirSync(dir), [], `${route}: nothing stored`);
      // At the limit it is an image like any other.
      const ok = await downloadImageResult({ images: [{ url: `${CDN}${route}` }] }, path.join(dir, 'i002'), 'test', { maxBytes: PNG.length });
      assert.deepEqual(fs.readFileSync(ok.file), PNG, route);
    } finally { cleanup(); }
  }
});

test('an INLINE result (a data: url, bare base64) larger than an image can be is refused too: final, nothing stored, ZERO requests', P, async () => {
  for (const [label, result] of [
    ['data url', { images: [{ url: dataUrl(PNG) }] }],
    ['bare base64', { output: PNG.toString('base64') }],
  ]) {
    const { dir, cleanup } = mkTmp('qt-img');
    try {
      const before = hits.length;
      await assert.rejects(downloadImageResult(result, path.join(dir, 'i001'), 'test', { maxBytes: PNG.length - 1 }), (e) => {
        assert.equal(e.kind, 'download', label);
        assert.match(e.message, /larger than an image can be/, label);
        assert.ok(!e.cause && !e.retrievable, `${label}: final`);
        return true;
      });
      assert.equal(hits.length, before, `${label}: no request`);
      assert.deepEqual(fs.readdirSync(dir), [], `${label}: nothing stored`);
      const ok = await downloadImageResult(result, path.join(dir, 'i002'), 'test', { maxBytes: PNG.length });
      assert.deepEqual(fs.readFileSync(ok.file), PNG, `${label}: at the limit it is stored`);
    } finally { cleanup(); }
  }
});

test('cancelling a stalled image body never installs its bytes even if fetch lost the abort listener', P, async (t) => {
  const { dir, cleanup } = mkTmp('qt-img');
  t.after(cleanup);
  const ctrl = new AbortController();
  let cancelled = false;
  let finish;
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(PNG);
      setTimeout(() => ctrl.abort(), 30);
      finish = setTimeout(() => controller.close(), 300);
    },
    cancel() { cancelled = true; clearTimeout(finish); },
  })));
  await assert.rejects(downloadImageResult({ output: CDN + '/a.png' }, path.join(dir, 'i001'), 'test', { signal: ctrl.signal }),
    (e) => e.kind === 'download' && /cancelled/.test(e.message));
  assert.equal(cancelled, true);
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(fs.readdirSync(dir), []);
});
