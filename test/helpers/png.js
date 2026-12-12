// Real, tiny PNGs for the image mocks and the download/commit tests. The downloader checks
// signatures and the commit hashes bytes, so these must be genuine PNGs (valid chunk CRCs, inflatable
// IDAT), not a magic number glued to junk — otherwise a test would pass for the wrong reason.
//
// crc32 is hand-written on purpose: node:zlib only gained a crc32 in Node 22.2, and CI runs Node 20.
// (test/unit/png-helper.test.js greps this file to keep it that way.)
import zlib from 'node:zlib';

// CRC-32 (IEEE 802.3, reflected, polynomial 0xEDB88320) lookup table, built once.
const TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** CRC-32 of a Buffer (or string), as an unsigned 32-bit number. */
export function crc32(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** One PNG chunk: length, type, data, and the CRC over type + data. */
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

/**
 * A w×h image of one colour: 8-bit truecolour RGB, no interlace, every row filter type 0.
 * Deterministic, so two calls with the same arguments give identical bytes (and the same sha256).
 * @param {number} w
 * @param {number} h
 * @param {number[]} [rgb] [r, g, b], each 0-255
 * @returns {Buffer}
 */
export function solidPng(w, h, [r, g, b] = [0, 0, 0]) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: truecolour RGB
  ihdr[10] = 0; // compression: deflate
  ihdr[11] = 0; // filter method 0
  ihdr[12] = 0; // no interlace
  const stride = 1 + 3 * w;
  const raw = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    const o = y * stride; // raw[o] stays 0: filter type None
    for (let x = 0; x < w; x++) {
      raw[o + 1 + 3 * x] = r;
      raw[o + 2 + 3 * x] = g;
      raw[o + 3 + 3 * x] = b;
    }
  }
  return Buffer.concat([SIGNATURE, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/** Width and height read back from a PNG's IHDR (null when the bytes are not a PNG). */
export function pngSize(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24 || !buf.subarray(0, 8).equals(SIGNATURE)) return null;
  if (buf.subarray(12, 16).toString('latin1') !== 'IHDR') return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

export default { crc32, solidPng, pngSize };
