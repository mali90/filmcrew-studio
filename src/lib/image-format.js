// Signature and completeness checks shared by the downloader and local uploads.
// Keep these config-free so the web server never loads a provider through this module.
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** The image type of a payload, by its magic bytes alone — never by url, extension or content-type. */
export function sniffImage(buf) {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIG)) return { ext: '.png', mime: 'image/png' };
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { ext: '.jpg', mime: 'image/jpeg' };
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return { ext: '.webp', mime: 'image/webp' };
  return null;
}

/**
 * Whether the payload is a WHOLE image, not just its first bytes: a PNG's IEND chunk, a JPEG's EOI
 * marker (each within the last KiB — some encoders pad after it), a WebP's RIFF size all present. A
 * cut-off download would otherwise be stored as `done`, and saved as a reference no renderer reads.
 */
export function isWholeImage(buf, ext) {
  const tail = Math.max(0, buf.length - 1024);
  if (ext === '.png') return buf.indexOf(PNG_END, tail) >= 0;
  if (ext === '.jpg') return buf.indexOf(JPEG_END, Math.max(3, tail)) >= 0;
  return buf.length >= 12 && buf.readUInt32LE(4) + 8 <= buf.length;
}
const PNG_END = Buffer.from([0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]); // "IEND" + its CRC
const JPEG_END = Buffer.from([0xff, 0xd9]);

/** Width/height from a PNG's IHDR, or null. */
export function pngSize(buf) {
  if (buf.length < 24 || buf.toString('latin1', 12, 16) !== 'IHDR') return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}
