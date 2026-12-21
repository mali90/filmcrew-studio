// test/helpers/png.js — real, tiny PNGs for the image mocks and the download/commit tests.
//
// The mocks serve these bytes as "generated images", and the downloader checks signatures, so a
// broken helper would make every image test pass or fail for the wrong reason. Everything is
// verified here against INDEPENDENT references: a CRC-32 written in this file (not the helper's),
// and node:zlib's inflate for the pixel data.
//
// The helper must hand-write its crc32: `zlib.crc32` only exists from Node 22.2, and CI runs Node 20.
//
// TDD (red first, leg A1-3): test/helpers/png.js does not exist yet.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { armed, pending } from '../helpers/tdd.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const png = await armed(() => import('../helpers/png.js'), ['crc32', 'solidPng']);
const P = pending(png, 'A1-3: test/helpers/png.js');
const { crc32, solidPng } = png ?? {};

const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Reference CRC-32 (IEEE, reflected, bit by bit) — deliberately a different algorithm from a table. */
function refCrc(buf) {
  let c = 0xffffffff;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** Split a PNG into its chunks: [{type, data, crc}]. */
function chunks(buf) {
  const out = [];
  let o = 8;
  while (o < buf.length) {
    const len = buf.readUInt32BE(o);
    const type = buf.subarray(o + 4, o + 8).toString('latin1');
    const data = buf.subarray(o + 8, o + 8 + len);
    const crc = buf.readUInt32BE(o + 8 + len);
    out.push({ type, data, crc, raw: buf.subarray(o + 4, o + 8 + len) });
    o += 12 + len;
  }
  return out;
}

test('the reference CRC in this file is right (so it can judge the helper)', () => {
  assert.equal(refCrc(Buffer.from('123456789')), 0xcbf43926);
  assert.equal(refCrc(Buffer.from('IEND')), 0xae426082);
});

test('crc32: the standard check value and the IEND constant', P, () => {
  assert.equal(crc32(Buffer.from('123456789')) >>> 0, 0xcbf43926);
  assert.equal(crc32(Buffer.from('IEND')) >>> 0, 0xae426082);
  assert.equal(crc32(Buffer.alloc(0)) >>> 0, 0);
});

test('solidPng(3, 2, red): signature, IHDR 3×2 / depth 8 / colour type 2, IDAT, IEND', P, () => {
  const buf = solidPng(3, 2, [255, 0, 0]);
  assert.ok(Buffer.isBuffer(buf));
  assert.deepEqual(buf.subarray(0, 8), SIG, 'the PNG signature');
  const cs = chunks(buf);
  assert.equal(cs[0].type, 'IHDR', 'IHDR comes first');
  assert.equal(cs[0].data.length, 13);
  assert.equal(cs[0].data.readUInt32BE(0), 3, 'width');
  assert.equal(cs[0].data.readUInt32BE(4), 2, 'height');
  assert.equal(cs[0].data[8], 8, 'bit depth 8');
  assert.equal(cs[0].data[9], 2, 'colour type 2 (truecolour RGB)');
  assert.equal(cs[0].data[10], 0, 'compression 0');
  assert.equal(cs[0].data[11], 0, 'filter 0');
  assert.equal(cs[0].data[12], 0, 'no interlace');
  assert.ok(cs.some((c) => c.type === 'IDAT'), 'has IDAT');
  assert.equal(cs.at(-1).type, 'IEND', 'IEND comes last');
  assert.equal(cs.at(-1).data.length, 0);
});

test('every chunk CRC verifies against the reference CRC', P, () => {
  for (const [w, h, rgb] of [[3, 2, [255, 0, 0]], [1, 1, [0, 0, 0]], [17, 9, [12, 200, 77]]]) {
    for (const c of chunks(solidPng(w, h, rgb))) {
      assert.equal(c.crc, refCrc(c.raw), `${w}x${h} ${c.type} CRC`);
    }
  }
});

test('the IDAT inflates to h × (1 filter byte + 3w) bytes carrying the colour', P, () => {
  const buf = solidPng(3, 2, [255, 0, 0]);
  const idat = Buffer.concat(chunks(buf).filter((c) => c.type === 'IDAT').map((c) => c.data));
  const raw = zlib.inflateSync(idat);
  assert.equal(raw.length, 2 * (1 + 9));
  for (let row = 0; row < 2; row++) {
    const r = raw.subarray(row * 10, row * 10 + 10);
    assert.equal(r[0], 0, `row ${row}: filter type 0`);
    for (let px = 0; px < 3; px++) assert.deepEqual([...r.subarray(1 + px * 3, 4 + px * 3)], [255, 0, 0], `row ${row} px ${px}`);
  }
});

test('different colours give different bytes (so tests can tell images apart by hash)', P, () => {
  assert.notDeepEqual(solidPng(4, 4, [1, 2, 3]), solidPng(4, 4, [3, 2, 1]));
  assert.deepEqual(solidPng(4, 4, [1, 2, 3]), solidPng(4, 4, [1, 2, 3]), 'deterministic');
});

test('pngSize (optional export) reads the IHDR back', P, () => {
  if (typeof png.pngSize !== 'function') return; // optional by design
  assert.deepEqual(png.pngSize(solidPng(17, 9, [0, 0, 0])), { width: 17, height: 9 });
});

test('the helper never uses zlib.crc32 (Node 22.2+ only; CI runs Node 20)', P, () => {
  const src = fs.readFileSync(path.join(ROOT, 'test/helpers/png.js'), 'utf8');
  assert.ok(!/zlib\s*\.\s*crc32/.test(src), 'no zlib.crc32');
  assert.ok(!/import\s*\{[^}]*\bcrc32\b[^}]*\}\s*from\s*['"](node:)?zlib['"]/.test(src), 'no named crc32 import from zlib');
});
