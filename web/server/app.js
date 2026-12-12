// buildApp — the Fastify factory. Every dependency (dirs, child env, spawner, liveness probe) is
// injectable so tests drive the whole server through fastify.inject against tmp dirs, and the
// demo server swaps in the mock-fal/fake-LLM environment. Real work always happens in spawned CLI
// children (the host config.js freezes process.env at import — children re-read .env fresh).
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyMultipart from '@fastify/multipart';
import { createEventBus } from './lib/events.js';
import { createJobManager } from './lib/job-manager.js';
import { createJobRouter } from './lib/job-router.js';
import { createRunService } from './lib/run-service.js';
import { createCastService } from './lib/cast-service.js';
import { registerRunRoutes } from './routes/runs.js';
import { registerActionRoutes } from './routes/actions.js';
import { registerMediaRoutes } from './routes/media.js';
import { registerEventRoutes } from './routes/events.js';
import { registerSetupRoutes } from './routes/setup.js';
import { registerCastRoutes } from './routes/cast.js';
import { registerCastDraftRoutes } from './routes/cast-drafts.js';
import { registerEnvironmentsRoutes } from './routes/environments.js';

export async function buildApp({
  root,                       // host repo root (src/cli lives here; children cwd)
  runsDir, outDir,
  envRoot,                    // where .env lives (defaults to root; the demo isolates it)
  profilesDir,                // character profiles (PROFILES_DIR, else <root>/profiles; demo/tests isolate)
  environmentsDir,            // world/mood/style bibles (defaults to <root>/environments; demo/tests isolate)
  elementsRoot,               // reference images + media serving root (defaults to <root>/elements; references
                              // follow ELEMENTS_REFERENCES_DIR unless this is given)
  voicesFile,                 // voices.json (defaults to <root>/voices/voices.json)
  castStudioDir,              // the cast creator's drafts + character files (defaults to <elementsRoot>/studio)
  childEnv = { PATH: process.env.PATH, HOME: process.env.HOME },
  spawnCli, isAlive,          // injectable for tests
  imagePrices,                // the cast creator's per-image price table (defaults to prices.json's; tests swap it)
  lifecycle,                  // { quit(), restart() } — provided by server.js; absent in tests/inject
  uiDist,                     // serve the built SPA from here when provided
  logger = false,
} = {}) {
  if (!root) throw new Error('buildApp needs the host repo root');
  runsDir = path.resolve(runsDir ?? path.join(root, 'runs'));
  outDir = path.resolve(outDir ?? path.join(root, 'out'));
  envRoot = path.resolve(envRoot ?? root);
  // Precedence: explicit param (demo/tests) → ENVIRONMENTS_DIR in the server's own env → the
  // project's .env at envRoot (the documented override — read as DATA like the Settings page
  // does; the server still never loads .env into its process) → <root>/environments. All
  // root-anchored, like RUNS_DIR/OUT_DIR in server.js.
  // parse with dotenv ITSELF (a root dependency) — children read .env through dotenv, so the exact
  // same grammar (quotes, comments, `export` prefixes, last-assignment-wins) must decide what the API
  // sees. Importing dotenv's main module does NOT load .env into this process (only the
  // `dotenv/config` entrypoint auto-runs) — the server still treats .env as data.
  const fromDotenv = async (key) => {
    try {
      const dotenvMod = await import(pathToFileURL(path.join(root, 'node_modules', 'dotenv', 'lib', 'main.js')).href);
      const dotenvParse = dotenvMod.parse ?? dotenvMod.default?.parse;
      return dotenvParse(fs.readFileSync(path.join(envRoot, '.env'), 'utf8'))[key] || null;
    } catch { return null; } // no .env — fall through to the default
  };
  if (environmentsDir == null && !process.env.ENVIRONMENTS_DIR) {
    const configured = await fromDotenv('ENVIRONMENTS_DIR');
    if (configured) environmentsDir = path.resolve(root, configured);
  }
  environmentsDir = path.resolve(environmentsDir
    ?? (process.env.ENVIRONMENTS_DIR ? path.resolve(root, process.env.ENVIRONMENTS_DIR) : path.join(root, 'environments')));
  const elementsIsolated = elementsRoot != null;
  elementsRoot = path.resolve(elementsRoot ?? path.join(root, 'elements'));
  voicesFile = path.resolve(voicesFile ?? path.join(root, 'voices', 'voices.json'));
  // The cast studio, by the same precedence as ENVIRONMENTS_DIR — explicit param → CAST_STUDIO_DIR in
  // the server's own env → in the project's .env → <elementsRoot>/studio (config.js's own default,
  // root-anchored), so the web app and the terminal commands share one studio. An explicit
  // elementsRoot (the demo, the cast specs) is an isolated install: its studio is <elementsRoot>/studio
  // whatever the env says, or the demo would open a developer's real drafts. Draft images under
  // elementsRoot are served by the existing /api/media/elements/* route; a studio set outside it has
  // them served by /api/media/studio/* (routes/media.js), its draft images only.
  if (castStudioDir == null && !elementsIsolated) {
    const configured = process.env.CAST_STUDIO_DIR || await fromDotenv('CAST_STUDIO_DIR');
    if (configured) castStudioDir = path.resolve(root, configured);
  }
  castStudioDir = path.resolve(castStudioDir ?? path.join(elementsRoot, 'studio'));
  // The profiles and the reference images, by that same precedence — explicit param → PROFILES_DIR /
  // ELEMENTS_REFERENCES_DIR in the server's own env → in the project's .env → <root>/profiles and
  // <elementsRoot>/references (what this server has always used, and config.js's own defaults) —
  // resolved ONCE and handed to the Cast page's routes, the cast creator and every child alike. Left
  // to the children alone, an .env override would have a character saved in the web app land where
  // no render reads it, and its name checked against a roster the renders never see. An explicit
  // elementsRoot is an isolated install: its references are <elementsRoot>/references, as before.
  if (profilesDir == null) {
    const configured = process.env.PROFILES_DIR || await fromDotenv('PROFILES_DIR');
    if (configured) profilesDir = path.resolve(root, configured);
  }
  profilesDir = path.resolve(profilesDir ?? path.join(root, 'profiles'));
  let refsDir = null;
  if (!elementsIsolated) {
    const configured = process.env.ELEMENTS_REFERENCES_DIR || await fromDotenv('ELEMENTS_REFERENCES_DIR');
    if (configured) refsDir = path.resolve(root, configured);
  }
  refsDir = path.resolve(refsDir ?? path.join(elementsRoot, 'references'));
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  // isolated env root (demo/e2e): children must read THAT .env, not the repo's
  if (envRoot !== path.resolve(root)) childEnv = { ...childEnv, DOTENV_CONFIG_PATH: path.join(envRoot, '.env') };
  // The cast roots: engine/mint children must see the SAME profiles/refs/voices the API serves.
  // PROFILES_DIR and ELEMENTS_REFERENCES_DIR are ALWAYS pinned, for ENVIRONMENTS_DIR's reason below
  // (an explicit child env var wins over .env, so API and children stay on the same folders).
  childEnv = { ...childEnv, PROFILES_DIR: profilesDir, ELEMENTS_REFERENCES_DIR: refsDir };
  // ENVIRONMENTS_DIR is ALWAYS pinned (not just when isolated): the server process never loads
  // .env, so an .env override would otherwise steer engine children to a different dir than the
  // one the API lists/validates and every "Set in" run would fail as unknown. An explicit child
  // env var wins over .env (dotenv never overwrites) — API and children stay on the same dir.
  childEnv = { ...childEnv, ENVIRONMENTS_DIR: environmentsDir };
  if (voicesFile !== path.resolve(root, 'voices', 'voices.json')) childEnv = { ...childEnv, VOICES_DIR: path.dirname(voicesFile) };
  // CAST_STUDIO_DIR is ALWAYS pinned, for ENVIRONMENTS_DIR's reason: the server never loads .env, so
  // the children must be told the studio this server resolved above (from that same .env when it
  // sets one) — never left to find another one than the server plans, prices and folds: a request
  // file they could not find, or worse, another draft's. An explicit child env var wins over .env.
  childEnv = { ...childEnv, CAST_STUDIO_DIR: castStudioDir };

  // The JSON body ceiling, stated rather than inherited. Fastify's own default is 1 MiB, and with
  // the Seedance prompt clamp shipped OFF that default became the LAST limit on a prompt edit — one
  // nobody is told the number for, hit as a generic 413. 8 MiB is far past any screenplay; the error
  // handler below quotes it the way the editor's over-budget 400 quotes its bytes. Uploaded FILES
  // ride @fastify/multipart's own (much larger) limit, not this one.
  const BODY_LIMIT_BYTES = 8 * 1024 ** 2;
  const app = Fastify({ logger, bodyLimit: BODY_LIMIT_BYTES });

  // Only this app's own pages may change anything. Any web page the person visits can send a POST to
  // a localhost port — a body-less one with no Content-Type is a CORS "simple request", sent with no
  // preflight, its answer merely unread — and queue ids are sequential (j1, j2, …): a page could
  // cancel a paid render or image batch, or start LLM work. So every state-changing request a browser
  // marks as coming from another site (Sec-Fetch-Site), or that names a foreign Origin (a browser
  // without Sec-Fetch-Site), is refused before any handler runs. curl, scripts and the CLIs send
  // neither header and are unaffected; the Vite dev proxy keeps the page's own origin (changeOrigin
  // false), so the dev UI is same-origin too.
  //
  // First of all, the name the request was sent to must be this machine's own (localhost, a
  // *.localhost name, 127.x.x.x, [::1]) — the only names that reach a server bound to 127.0.0.1 in
  // the first place. "same-origin" only says the page and the request share an origin, not that the
  // origin is ours: a site whose DNS name is re-pointed at 127.0.0.1 (DNS rebinding) would be
  // same-origin with itself, and could start paid work or read the studio. Any request — reads too —
  // to another name is refused. A request with no Host at all is no browser's.
  const READ_ONLY = new Set(['GET', 'HEAD', 'OPTIONS']);
  const LOOPBACK_NAME = (h) => h === 'localhost' || h.endsWith('.localhost') || /^127(\.\d{1,3}){3}$/.test(h) || h === '[::1]';
  app.addHook('onRequest', async (req, reply) => {
    const host = req.headers.host;
    if (host !== undefined) {
      let name = '';
      try { name = new URL(`http://${host}`).hostname.toLowerCase(); } catch { /* not a host at all */ }
      if (!LOOPBACK_NAME(name)) {
        return reply.code(403).send({ error: 'refused: this request was not addressed to this computer (localhost)', hint: 'open Filmcrew Studio at http://localhost or http://127.0.0.1 — nothing was changed, sent or read' });
      }
    }
    if (READ_ONLY.has(req.method)) return;
    const site = req.headers['sec-fetch-site'];
    let foreign;
    if (site !== undefined) foreign = site !== 'same-origin' && site !== 'none';
    else if (req.headers.origin !== undefined) {
      try { foreign = new URL(req.headers.origin).host !== req.headers.host; } catch { foreign = true; }
    }
    if (foreign) {
      return reply.code(403).send({ error: 'refused: this request came from another web site', hint: 'only Filmcrew Studio\'s own pages can change things here — nothing was changed or sent' });
    }
  });

  const bus = createEventBus();
  // Late-bound: the manager streams events into the services, and each service needs the manager.
  // The router sends `cast:<draft>/<job>` ids to the cast service and everything else to the run
  // service, exactly as before (a ':' can never be in a run id).
  let svc;
  let castSvc;
  const mgr = createJobManager({ spawnCli, onEvent: createJobRouter({ runs: () => svc, cast: () => castSvc }) });
  svc = createRunService({ root, runsDir, outDir, envRoot, voicesFile, childEnv, mgr, bus, isAlive });
  castSvc = createCastService({
    root, studioDir: castStudioDir, profilesDir, refsDir, elementsRoot,
    envRoot, childEnv, mgr, bus, isAlive, ...(imagePrices ? { prices: imagePrices } : {}),
  });

  app.decorate('ctx', { root, runsDir, outDir, envRoot, profilesDir, environmentsDir, elementsRoot, refsDir, voicesFile, castStudioDir, childEnv, svc, castSvc, mgr, bus, lifecycle });

  // App lifecycle — quit stops the server (children get SIGTERM + 5s grace via close hooks);
  // restart respawns the same process and the UI reconnects. Only real servers wire `lifecycle`.
  const lifecycleRoute = (kind) => async (req, reply) => {
    const fn = lifecycle?.[kind];
    if (!fn) return reply.code(501).send({ error: `${kind} is not available here`, hint: 'run the real server (npm run web)' });
    reply.send({ ok: true, [kind]: true });
    setTimeout(() => fn(), 150); // let the response flush first
  };
  app.post('/api/app/quit', lifecycleRoute('quit'));
  app.post('/api/app/restart', lifecycleRoute('restart'));

  // {error, hint} everywhere — mirrors the doctor's label+hint style.
  app.setErrorHandler((err, req, reply) => {
    // The transport's own ceiling, worded like every other refusal here: with the number in it, and
    // saying nothing was kept. Fastify's stock message names neither.
    // A route may state a smaller ceiling of its own (the cast drafts do): quote the one that refused.
    if (err.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      const limit = req.routeOptions?.bodyLimit ?? BODY_LIMIT_BYTES;
      const global = limit === BODY_LIMIT_BYTES;
      return reply.code(413).send({
        error: `the request body is over ${global ? 'this server\'s' : 'this route\'s'} ${limit}-byte limit`,
        hint: global
          ? 'nothing was saved — shorten it (a prompt this long is past anything a provider will read anyway)'
          : 'nothing was saved or sent — shorten it',
      });
    }
    const status = err.statusCode ?? 500;
    if (status >= 500) app.log?.error?.(err);
    reply.code(status).send({ error: err.message, hint: err.hint ?? (status >= 500 ? 'see the server log' : 'check the request and try again') });
  });

  await app.register(fastifyStatic, { root: runsDir, serve: false });
  await app.register(fastifyMultipart, { limits: { fileSize: 2 * 1024 ** 3 } });

  // bootId lets the restart flow tell the NEW process from the dying one (the corpse still
  // answers health checks for a beat) — the UI only reloads when it sees a different id.
  const bootId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  app.get('/api/health', async () => ({ ok: true, version: 1, bootId, setupComplete: fs.existsSync(path.join(envRoot, '.env')) }));

  registerSetupRoutes(app);
  registerRunRoutes(app);
  registerActionRoutes(app);
  registerMediaRoutes(app);
  registerEventRoutes(app);
  await registerCastRoutes(app);
  registerCastDraftRoutes(app);
  await registerEnvironmentsRoutes(app);

  // Production: serve the built SPA on the same origin; client routes fall back to index.html.
  if (uiDist && fs.existsSync(path.join(uiDist, 'index.html'))) {
    await app.register(fastifyStatic, { root: uiDist, prefix: '/', decorateReply: false, index: 'index.html' });
    app.setNotFoundHandler((req, reply) => {
      if (req.method === 'GET' && !req.url.startsWith('/api/')) return reply.type('text/html').sendFile('index.html', uiDist);
      return reply.code(404).send({ error: 'not found', hint: 'unknown API route' });
    });
  } else {
    app.setNotFoundHandler((req, reply) => reply.code(404).send({ error: 'not found', hint: req.url.startsWith('/api/') ? 'unknown API route' : 'the UI is not built — run: npm --prefix web/ui run build (or use the Vite dev server)' }));
  }

  app.addHook('onClose', async () => { mgr.shutdown(); });
  svc.recover();
  // Before the first request: a batch whose child died (or that was still queued when the server
  // stopped) is settled on disk, so nobody sees it pending. It never throws, and sends nothing.
  try { await castSvc.recover(); } catch (e) { app.log?.error?.(e); }
  return app;
}

export default { buildApp };
