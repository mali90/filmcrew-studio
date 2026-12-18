// A local upload never uses a provider. Decode one still with a fixed codec, from a
// pipe, before taking a draft lock. A file name from the browser is never a path.
import { execFile } from 'node:child_process';
import path from 'node:path';
import { isWholeImage, sniffImage } from '../../../src/lib/image-format.js';

export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const invalid = (message, statusCode = 400) => Object.assign(new Error(message), {
  statusCode, hint: 'Choose one PNG, JPEG or WebP image. Nothing was saved.',
});
const tooLarge = () => invalid('Over 20 MiB — export a smaller copy.', 413);
const oneFile = () => invalid('Choose one image file.');
const fields = new Set(['consent', 'expectUpdatedAt', 'style', 'select', 'heroId', 'expectImageId', 'view', 'expression', 'text']);

/** Strict multipart envelope. The parser truncates at its limit (including equality),
 * so allow one extra byte and do the inclusive check ourselves. */
export async function readUpload(req) {
  if (!req.isMultipart()) throw invalid('Upload an image as multipart form data.');
  let file;
  const values = {};
  try {
    for await (const part of req.parts({
      preservePath: true,
      limits: { parts: fields.size + 2, fields: fields.size + 1, files: 2, fieldSize: 4096, fileSize: MAX_UPLOAD_BYTES + 1 },
    })) {
      const key = part.fieldname;
      if (part.type === 'file') {
        if (key !== 'file' || file || !part.filename || /[/\\\0]/.test(part.filename)) {
          part.file.resume();
          throw oneFile();
        }
        const bytes = await part.toBuffer();
        if (part.file.truncated || bytes.length > MAX_UPLOAD_BYTES) throw tooLarge();
        const format = sniffImage(bytes);
        const ext = path.extname(part.filename).toLowerCase().replace(/^\.jpeg$/, '.jpg');
        if (!format || (ext && ext !== format.ext) || (part.mimetype !== 'application/octet-stream' && part.mimetype !== format.mime)) {
          throw invalid("That file type isn't supported or doesn't match the image — use PNG, JPEG or WebP.");
        }
        if (!isWholeImage(bytes, format.ext)) throw invalid('The image is incomplete.');
        file = { bytes, ext: format.ext };
      } else {
        if (!fields.has(key) || Object.hasOwn(values, key) || part.valueTruncated || typeof part.value !== 'string') {
          throw invalid('Unknown, repeated or invalid upload field.');
        }
        values[key] = part.value;
      }
    }
  } catch (e) {
    if (e.code === 'FST_REQ_FILE_TOO_LARGE') throw tooLarge();
    if (e.statusCode) throw e;
    throw invalid('The upload could not be read.');
  }
  if (!file) throw oneFile();
  if (values.consent !== 'true') throw invalid('Confirm that you have consent to use this image.');
  if (!values.expectUpdatedAt) throw invalid('The upload needs the draft revision (expectUpdatedAt).');
  if (values.select !== undefined && !['false', 'true'].includes(values.select)) throw invalid('select must be true or false.');
  const { view, heroId, style, text, expression, expectImageId, expectUpdatedAt } = values;
  const select = values.select !== 'false';
  if (view !== undefined) {
    if (!heroId || style !== undefined || !select) throw invalid('A view upload needs the selected look and cannot change its style.');
    if (expectImageId && !/^i[0-9]{3}$/.test(expectImageId)) throw invalid('A view upload needs the selected take or an empty slot.');
  } else if (heroId !== undefined || expectImageId !== undefined || text !== undefined || expression !== undefined) {
    throw invalid('An image upload needs a view to use these fields.');
  }
  return { ...file, select, expectUpdatedAt, expectImageId: expectImageId || null, style: style === '' ? null : style, heroId,
    view: view === undefined ? null : { view, ...(text !== undefined && { text }), ...(expression !== undefined && { expression }) } };
}

const codecs = { '.jpg': 'mjpeg', '.png': 'png', '.webp': 'webp' };

/** Decode actual pixels. This rejects truncated/fabricated headers, honors orientation,
 * and measures transparency instead of assuming every RGBA file needs a copy. */
export async function prepareUpload(file, { bin, root }) {
  const { bytes, ext } = file;
  const run = (filter, output, maxBuffer) => new Promise((resolve, reject) => {
    const child = execFile(bin || 'ffmpeg', [
      '-v', 'error', '-xerror', '-threads', '1', '-max_pixels', '67108864', '-f', 'image2pipe', '-c:v', codecs[ext],
      '-protocol_whitelist', 'pipe', '-i', 'pipe:0', '-frames:v', '1', '-threads', '1', '-filter_threads', '1', '-vf', filter, ...output, 'pipe:1',
    ], { cwd: root, env: { PATH: process.env.PATH }, timeout: 30000, encoding: 'buffer', maxBuffer, windowsHide: true }, (err, stdout) => {
      if (!err) return resolve(stdout);
      if (err.code === 'ENOENT' || err.code === 'EACCES') {
        return reject(invalid('FFmpeg is required to read uploaded images. Check your FFmpeg installation.', 503));
      }
      reject(invalid('The image could not be read. Try exporting a smaller, still image.'));
    });
    child.stdin.on('error', () => {}); // A refused decoder can close its input early.
    child.stdin.end(bytes);
  });

  // Negating the alpha plane gives a non-empty bounding box only for non-opaque
  // pixels. framecrc records decoded dimensions and lets us discard the pixels here.
  const decoded = (await run('format=rgba,alphaextract,negate,bbox=min_val=0,metadata=mode=print:key=lavfi.bbox.w:file=-',
    ['-f', 'framecrc'], 65536)).toString();
  const size = /^#dimensions\s+0:\s*(\d+)x(\d+)/m.exec(decoded);
  if (!size || !/^0,\s/m.test(decoded)) throw invalid('The image could not be read.');
  const width = Number(size[1]);
  const height = Number(size[2]);
  const short = Math.min(width, height);
  if (short < 512) throw invalid(`This image is ${width}×${height} — views need at least 512 px on the short side.`);
  const original = { bytes, ext, width, height };
  const transparent = decoded.includes('lavfi.bbox.w=');
  const crop = !file.view && Math.max(width, height) * 3 > short * 4;
  // A clean-front order starts from the entire original. A portrait slot also keeps
  // its full frame. A local prepared copy never destroys the original upload.
  if (!file.select || (!crop && !transparent)) return { original };
  const filter = ['format=rgba', ...(crop ? [`crop=${short}:${short}`] : [])];
  if (transparent) filter.push('split[fg][bg];[bg]lutrgb=r=128:g=128:b=128:a=255[grey];[grey][fg]overlay=format=rgb');
  filter.push('format=rgb24');
  const prepared = await run(filter.join(','), ['-c:v', 'png', '-f', 'image2pipe'], 64 * 1024 * 1024);
  return { original, copy: { bytes: prepared, ext: '.png', width: crop ? short : width, height: crop ? short : height } };
}
