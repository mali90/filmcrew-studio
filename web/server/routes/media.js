// Range-served media (mp4 scrubbing needs 206 responses — @fastify/static provides them via
// reply.sendFile). Every path is validated through safeChild before anything touches disk.
import fs from 'node:fs';
import path from 'node:path';
import { safeChild } from '../lib/paths.js';

// A reference image as the Cast page lists it: a png/jpg/webp file name, no folder.
const REFERENCE_IMAGE = /^[^/\\]+\.(png|jpe?g|webp)$/i;
// The one kind of cast-studio file that is media: a draft's generated image (the engine's own shape).
const STUDIO_IMAGE = /^drafts\/\d{8}-\d{6}-[0-9a-f]{4}\/images\/i\d{3}\.(png|jpe?g|webp)$/;

export function registerMediaRoutes(app) {
  const { runsDir, outDir } = app.ctx;

  /**
   * True when `abs` is a file of the cast studio other than a draft's image. The studio's draft.json,
   * request files, journals, lock owner files, profile texts and character files are the server's
   * records — never media — and the studio may lie under ANY of the three roots served here (under
   * elementsRoot by default; under runsDir in the demo, whose elements live in runs-demo/; anywhere a
   * CAST_STUDIO_DIR points). So every root is checked, on the REAL path (the native realpath also
   * folds a case-insensitive disk's spelling): neither a link, nor `STUDIO/…`, nor another root's
   * route reaches them. A path that resolves to nothing is serve()'s own 404.
   */
  const studioRecord = (abs) => {
    let real;
    let studio;
    try {
      real = fs.realpathSync.native(abs);
      studio = fs.realpathSync.native(app.ctx.castStudioDir);
    } catch { return false; }
    const rel = path.relative(studio, real);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return false; // outside the studio
    return !STUDIO_IMAGE.test(rel.split(path.sep).join('/'));
  };

  const serve = (reply, base, rawRel) => {
    let abs;
    // decodeURIComponent throws URIError on a lone "%" — that's a bad path (404), not a 500
    try { abs = safeChild(base, decodeURIComponent(rawRel ?? '')); } catch { return reply.code(404).send({ error: 'not found', hint: 'bad media path' }); }
    if (studioRecord(abs)) return reply.code(404).send({ error: 'not found', hint: 'the cast studio serves only its images' });
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return reply.code(404).send({ error: 'not found', hint: 'the file is not on disk (yet)' });
    return reply.sendFile(fs.realpathSync(abs).slice(fs.realpathSync(base).length + 1), fs.realpathSync(base));
  };

  app.get('/api/media/runs/*', async (req, reply) => serve(reply, runsDir, req.params['*']));
  app.get('/api/media/out/*', async (req, reply) => serve(reply, outDir, req.params['*']));
  // reference/element images for the Cast page (ctx.elementsRoot/**, isolated in demo/tests) — and a
  // cast draft's images (serve() refuses the studio's records, on this root and the other two)
  app.get('/api/media/elements/*', async (req, reply) => serve(reply, app.ctx.elementsRoot, req.params['*']));
  // a cast draft's images when CAST_STUDIO_DIR puts the studio outside elementsRoot (the cast service
  // gives an image this URL only then): ONLY drafts/<id>/images/iNNN.<ext>, as the draft's own regular
  // file — no record of the studio, no draft folder or image that links elsewhere.
  app.get('/api/media/studio/*', async (req, reply) => {
    const notFound = () => reply.code(404).send({ error: 'not found', hint: 'the cast studio serves only its images' });
    const rel = String(req.params['*'] ?? ''); // decoded once, by Fastify
    if (!STUDIO_IMAGE.test(rel)) return notFound();
    let studio;
    let real;
    try {
      studio = fs.realpathSync.native(app.ctx.castStudioDir);
      real = fs.realpathSync.native(path.join(app.ctx.castStudioDir, ...rel.split('/')));
    } catch { return notFound(); }
    // The real file must be exactly that path inside the studio: a draft, images folder or image that
    // links anywhere else (another draft's image included) is not this draft's image.
    if (real !== path.join(studio, ...rel.split('/')) || !fs.statSync(real).isFile()) return notFound();
    return reply.sendFile(path.basename(real), path.dirname(real));
  });
  // the reference images when ELEMENTS_REFERENCES_DIR puts them outside elementsRoot (app.js): the
  // Cast page gives a reference this URL only then, so a default install's URLs are unchanged. That
  // folder is the person's own, not a media root: only what the Cast page lists from it is served — a
  // png/jpg/webp directly inside it, as a regular file of that folder (no subfolder, no other file,
  // no link out of it).
  app.get('/api/media/references/*', async (req, reply) => {
    const notFound = () => reply.code(404).send({ error: 'not found', hint: 'only reference images are served here' });
    // Fastify has decoded the path once already: it is used as it is (a name like `100%.png` is a name).
    const name = String(req.params['*'] ?? '');
    if (!REFERENCE_IMAGE.test(name)) return notFound();
    let dir;
    let real;
    try {
      dir = fs.realpathSync.native(app.ctx.refsDir);
      real = fs.realpathSync.native(path.join(app.ctx.refsDir, name));
    } catch { return notFound(); }
    // What is served is judged too: an image-named link to anything else, or to a file elsewhere, is not one.
    if (path.dirname(real) !== dir || !REFERENCE_IMAGE.test(path.basename(real)) || !fs.statSync(real).isFile()) return notFound();
    return reply.sendFile(path.basename(real), dir);
  });
}

export default { registerMediaRoutes };
