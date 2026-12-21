// A whole web server on tmp dirs for the cast-drafts integration specs (leg A2): the real app, the
// real job manager and the REAL `cast-images` / `cast-profile` children, pointed at the suite's mock
// fal and Segmind servers and the fake LLM. Nothing here can reach a real provider: every key is a
// fake, every base URL is a mock, and dotenv is pointed at an isolated .env.
//
// Money claims are proven by COUNTING THE REQUESTS THE MOCKS RECEIVED (imagePosts, mockRequests),
// never by reading log text. Disk claims are proven by bytes (draft.json) and listings (the studio).
//
// web/server/test/run.js skips any directory named `helpers`, so this file is never run as a spec.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const HOST_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
export const DRAFT_ID_RE = /^\d{8}-\d{6}-[0-9a-f]{4}$/;
export const TERMINAL = ['done', 'partial', 'failed', 'cancelled', 'interrupted'];
export const FAKE_LLM = path.join(HOST_ROOT, 'test/helpers/fake-llm.mjs');
fs.chmodSync(FAKE_LLM, 0o755);

const cd = () => import(path.join(HOST_ROOT, 'src/lib/cast-draft.js'));
const png = () => import(path.join(HOST_ROOT, 'test/helpers/png.js'));

/** Every Segmind image slug in the registry — a POST to /v2/<one of these> is a paid image submit. */
async function segmindImageSlugs() {
  const { IMAGE_MODELS } = await import(path.join(HOST_ROOT, 'src/lib/image-models.js'));
  return new Set(Object.values(IMAGE_MODELS).flatMap((m) => {
    const s = m.providers?.segmind;
    return s ? [s.t2i, s.edit].filter(Boolean) : [];
  }));
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A pid that existed and is gone now (a child that already exited). */
export const deadPid = () => spawnSync(process.execPath, ['-e', '0']).pid;

/** True when a process with this pid exists. */
export function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/** Run a project CLI to completion as a plain child: {code, stdout, stderr}. */
export function runCli(relScript, args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(HOST_ROOT, relScript), ...args], { cwd: HOST_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

/** Poll `fn` until it returns a truthy value; fail naming `what` after `timeoutMs`. */
export async function waitFor(fn, { timeoutMs = 30000, intervalMs = 50, what = 'a condition' } = {}) {
  const t0 = Date.now();
  let last;
  for (;;) {
    last = await fn();
    if (last) return last;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await sleep(intervalMs);
  }
}

/** Sorted relative paths of every file and folder under `dir` (missing dir → []). */
export function tree(dir) {
  const out = [];
  const walk = (d, rel) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      out.push(e.isDirectory() ? `${r}/` : r);
      if (e.isDirectory()) walk(path.join(d, e.name), r);
    }
  };
  walk(dir, '');
  return out.sort();
}

let tokenSeq = 0;
/** A fresh clientToken (the batch route's double-submit key: /^[A-Za-z0-9_-]{8,64}$/). */
export const token = () => `tok-${process.pid}-${++tokenSeq}-${Math.random().toString(36).slice(2, 8)}`;
/** A quote in the right shape that no plan ever hashes to: an order sent with it is refused as unquoted. */
export const NO_QUOTE = '0'.repeat(64);
/** A profile rev in the right shape that no profile hashes to (a save body for a route that refuses first). */
export const NO_REV = 'f'.repeat(64);

/**
 * Boot the app. Options:
 *   falKey        put FAL_KEY in the child env (default true)
 *   segmindKey    put SEGMIND_API_KEY in the child env (default false)
 *   envText       the isolated .env's content
 *   childEnv      extra child env
 *   mocks         start the fal + Segmind mocks (default true)
 *   beforeBoot    async (dirs) => {} — lay drafts on disk BEFORE buildApp (startup recovery specs)
 *   imagePrices   the per-image price table the cast service quotes and orders with (a spec that
 *                 moves a price between a quote and an order passes a mutable copy)
 *
 * Every child the manager starts goes through ONE spawner here, so a spec can steer children:
 *   overlay       a mutable object merged into every child's env at spawn time (e.g.
 *                 FAKE_LLM_SLEEP_MS to hold a profile job open) — set it, then reset it
 *   setSpawnHook  (fn) — fn(script, args, opts, realSpawn) may return a child (replacing the real
 *                 CLI), throw (a spawn failure), or return undefined (the real CLI runs)
 *   children      every child started, as {script, args, child}
 */
export async function bootCastStudio({
  name = 'cast', falKey = true, segmindKey = false, envText = '', childEnv: extra = {}, isAlive, mocks = true, beforeBoot, imagePrices,
} = {}) {
  const { buildApp } = await import(path.join(HOST_ROOT, 'web/server/app.js'));
  let fal = null;
  let sg = null;
  if (mocks) {
    const { startFalServer } = await import(path.join(HOST_ROOT, 'test/helpers/fal-server.js'));
    const { startSegmindServer } = await import(path.join(HOST_ROOT, 'test/helpers/segmind-server.js'));
    fal = await startFalServer();
    sg = await startSegmindServer();
  }
  const SG_SLUGS = await segmindImageSlugs();

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `kva-${name}-`));
  const dirs = {
    tmp,
    runs: path.join(tmp, 'runs'),
    out: path.join(tmp, 'out'),
    profiles: path.join(tmp, 'profiles'),
    elements: path.join(tmp, 'elements'),
    refs: path.join(tmp, 'elements', 'references'),
    studio: path.join(tmp, 'elements', 'studio'), // buildApp's default castStudioDir: <elementsRoot>/studio
    voicesFile: path.join(tmp, 'voices', 'voices.json'),
    envRoot: path.join(tmp, 'envroot'),
    dumps: path.join(tmp, 'llm-dumps'),
  };
  for (const d of [dirs.profiles, dirs.refs, dirs.envRoot, dirs.dumps]) fs.mkdirSync(d, { recursive: true });
  const envFile = path.join(dirs.envRoot, '.env');
  fs.writeFileSync(envFile, envText);

  const childEnv = {
    PATH: process.env.PATH, HOME: process.env.HOME,
    LLM_PROVIDER: 'claude', LLM_TRANSPORT: 'cli', LLM_CLI_BIN: FAKE_LLM, LLM_MODEL: 'fake',
    FAKE_LLM_DUMP: dirs.dumps,
    ...(fal ? {
      FAL_BASE_URL: fal.baseUrl, FAL_UPLOAD_MODE: 'data-uri', FAL_MAX_RETRIES: '1', FAL_RETRY_BACKOFF_MS: '1',
      FAL_STORAGE_INITIATE_URL: `${fal.baseUrl}/storage/upload/initiate`,
    } : {}),
    ...(sg ? { SEGMIND_BASE_URL: sg.baseUrl, SEGMIND_UPLOAD_MODE: 'data-uri', SEGMIND_MAX_RETRIES: '1', SEGMIND_RETRY_BACKOFF_MS: '1' } : {}),
    ...(falKey ? { FAL_KEY: 'fal-test' } : {}),
    ...(segmindKey ? { SEGMIND_API_KEY: 'sk-test' } : {}),
    CAST_IMAGE_TIMEOUT_MS: '20000', CAST_IMAGE_CONCURRENCY: '4',
    ...extra,
  };

  const overlay = {};
  const children = [];
  let hook = null;
  const realSpawn = (script, args, { env, cwd } = {}) =>
    spawn(process.execPath, [script, ...args], { cwd, env: { ...env, ...overlay }, stdio: ['ignore', 'pipe', 'pipe'] });
  const spawnCli = (script, args, opts) => {
    const child = (hook && hook(script, args, opts, realSpawn)) || realSpawn(script, args, opts);
    children.push({ script, args, child });
    return child;
  };

  if (beforeBoot) await beforeBoot(dirs);
  const app = await buildApp({
    root: HOST_ROOT, runsDir: dirs.runs, outDir: dirs.out, envRoot: dirs.envRoot, profilesDir: dirs.profiles,
    elementsRoot: dirs.elements, voicesFile: dirs.voicesFile, childEnv, spawnCli, isAlive, imagePrices,
  });

  const inject = (method, url, payload, headers) => app.inject({ method, url, ...(payload !== undefined ? { payload } : {}), ...(headers ? { headers } : {}) });
  const api = {
    get: (url) => inject('GET', url),
    post: (url, body) => inject('POST', url, body ?? {}),
    put: (url, body) => inject('PUT', url, body ?? {}),
    patch: (url, body) => inject('PATCH', url, body ?? {}),
    del: (url) => inject('DELETE', url),
    raw: inject,
  };

  /**
   * POST …/batches the way the UI orders: quote the body first (POST …/estimate, without its
   * clientToken) and order with that quote. A body the estimate refuses is ordered with a
   * well-formed quote of NOTHING, so what a spec sees is the order route's own refusal. A `quote` the
   * spec puts in the body is sent as it is (a stale one, say).
   */
  async function order(id, body) {
    let quote = body?.quote;
    if (quote === undefined && body && typeof body === 'object' && !Array.isArray(body)) {
      const { clientToken: _t, ...quoted } = body;
      const est = await api.post(`/api/cast/drafts/${id}/estimate`, quoted);
      quote = est.statusCode === 200 ? est.json().quote : NO_QUOTE;
    }
    return api.post(`/api/cast/drafts/${id}/batches`, quote === undefined ? body : { ...body, quote });
  }

  const draftDir = (id) => path.join(dirs.studio, 'drafts', id);
  const draftJson = (id) => JSON.parse(fs.readFileSync(path.join(draftDir(id), 'draft.json'), 'utf8'));
  const draftBytes = (id) => fs.readFileSync(path.join(draftDir(id), 'draft.json'));
  const view = async (id) => {
    const res = await api.get(`/api/cast/drafts/${id}`);
    if (res.statusCode !== 200) throw new Error(`GET draft ${id}: ${res.statusCode} ${res.body}`);
    return res.json().draft;
  };

  /**
   * The body of a save as the page builds it: the name, the hero and views the draft stores (in
   * order), their descriptions, and the `rev` of the profile GET …/profile shows — what the person
   * reviewed. `over` replaces fields of `expect` (a stale view list, a stale profile rev).
   */
  async function expectFor(id, over = {}) {
    const v = await view(id);
    const p = await api.get(`/api/cast/drafts/${id}/profile`);
    if (p.statusCode !== 200) throw new Error(`GET profile ${id}: ${p.statusCode} ${p.body}`);
    const hero = v.selection?.hero ?? 'i001';
    const views = v.selection?.views ?? [];
    const all = v.selection?.descriptions ?? {};
    const descriptions = Object.fromEntries([hero, ...views].filter((x) => all[x]).map((x) => [x, all[x]]));
    return { expect: { name: v.brief?.name ?? '', style: v.brief?.style ?? null, hero, views, descriptions, profile: p.json().rev, ...over } };
  }
  /** POST …/profile as the page does: one fresh clientToken per click (pass one to repeat a click). */
  const draftProfile = (id, clientToken = token()) => api.post(`/api/cast/drafts/${id}/profile`, { clientToken });
  /** POST …/commit with expectFor's body. */
  const commit = async (id, over) => api.post(`/api/cast/drafts/${id}/commit`, await expectFor(id, over));

  /** POST /api/cast/drafts; asserts 201 and returns the draft view. */
  async function newDraft(body = {}) {
    const res = await api.post('/api/cast/drafts', { name: 'Bea', description: 'A night-shift baker who sings to her dough', style: '3d-animated', ...body });
    if (res.statusCode !== 201) throw new Error(`create draft: ${res.statusCode} ${res.body}`);
    return res.json().draft;
  }

  /**
   * Put images straight onto a draft, as if earlier batches had made them: real PNG bytes in
   * images/ and rows in draft.json. Only while the server is idle on this draft (it is draft.json's
   * one writer). Each spec: {status:'done'|'abandoned'|..., role?, view?, requestId?, provider?, w?, h?}.
   */
  async function seedImages(id, specs) {
    const { readDraft, writeDraft } = await cd();
    const { solidPng } = await png();
    const dir = draftDir(id);
    const d = await readDraft(dir);
    const [model, provider] = d.model.split('@');
    let n = d.seq?.image ?? 0;
    const images = [...d.images];
    const made = [];
    for (const s of (typeof specs === 'number' ? Array.from({ length: specs }, () => ({})) : specs)) {
      n += 1;
      const imageId = `i${String(n).padStart(3, '0')}`;
      const file = `images/${imageId}.png`;
      const w = s.w ?? 16;
      const h = s.h ?? 16;
      const status = s.status ?? 'done';
      if (status === 'done') fs.writeFileSync(path.join(dir, 'images', `${imageId}.png`), solidPng(w, h, [(n * 37) % 256, (n * 91) % 256, (n * 53) % 256]));
      const at = new Date().toISOString();
      images.push({
        id: imageId, batchId: null, role: s.role ?? 'look', view: s.view ?? null, parentId: null,
        file: status === 'done' ? file : null, prompt: 'seeded', status, error: null,
        provenance: {
          source: 'generated', origin: null, model: `${model}@${s.provider ?? provider}`, provider: s.provider ?? provider,
          target: s.target ?? 't', requestId: s.requestId ?? (status === 'done' ? `req_seed_${n}` : null),
          statusUrl: s.statusUrl ?? null, responseUrl: s.responseUrl ?? null, seed: null, width: w, height: h, sha256: null,
          submits: 1, submittedAt: at, completedAt: status === 'done' ? at : null, estUsd: s.estUsd ?? 0.0527, billedUsd: null,
        },
      });
      made.push(imageId);
    }
    await writeDraft(dir, { ...d, images, seq: { ...d.seq, image: n } });
    return made;
  }

  /** Hold <draft>/.writer.lock as a terminal command does (owner = a LIVE pid). Returns release(). */
  function holdLock(id, { pid = process.pid, command = 'cast-images' } = {}) {
    const lock = path.join(draftDir(id), '.writer.lock');
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, 'owner.json'), `${JSON.stringify({ pid, startedAt: new Date().toISOString(), command })}\n`);
    return { lock, release: () => fs.rmSync(lock, { recursive: true, force: true }) };
  }

  /** The batch as the server VIEWS it (folded on read). */
  const batchOf = async (id, bid) => (await view(id)).batches.find((b) => b.id === bid);
  /** Wait until the batch is in one of `states` in the VIEW and on DISK (the server persisted it). */
  async function waitBatch(id, bid, states = TERMINAL, { timeoutMs = 45000 } = {}) {
    await waitFor(async () => states.includes((await batchOf(id, bid))?.state), { timeoutMs, what: `${id}/${bid} → ${states.join('|')} (view)` });
    await waitFor(() => states.includes(draftJson(id).batches.find((b) => b.id === bid)?.state), { timeoutMs, what: `${id}/${bid} → ${states.join('|')} (draft.json)` });
    return batchOf(id, bid);
  }
  /** Every job the manager still knows, active or queued. */
  const queueIds = () => {
    const q = app.ctx.mgr.snapshot();
    return [...q.active, ...q.queued];
  };
  /** Wait until the manager has no job for this draft (active or queued). */
  const waitIdle = (id, timeoutMs = 45000) => waitFor(() => !queueIds().some((j) => String(j.runId).startsWith(`cast:${id}/`)), { timeoutMs, what: `no queued/active job for ${id}` });

  // ── what left the process ────────────────────────────────────────────────
  const sgImagePosts = () => (sg ? sg.requests.filter((r) => r.method === 'POST' && r.path.startsWith('/v2/') && SG_SLUGS.has(r.path.slice(4))).length : 0);
  /** Paid image submits that reached EITHER mock (a POST is what a provider would bill). */
  const imagePosts = () => (fal ? fal.imagePosts() : 0) + sgImagePosts();
  /** Every request of any kind that reached either mock. */
  const mockRequests = () => (fal ? fal.requests.length : 0) + (sg ? sg.requests.length : 0);
  /** LLM prompts the fake LLM received. */
  const llmCalls = () => (fs.existsSync(dirs.dumps) ? fs.readdirSync(dirs.dumps).length : 0);

  // ── SSE over a real socket ────────────────────────────────────────────────
  let port = null;
  const openStreams = new Set();
  async function listen() {
    if (port == null) {
      await app.listen({ port: 0, host: '127.0.0.1' });
      port = app.server.address().port;
    }
    return port;
  }
  /** Open an SSE stream; resolves once the response head arrives. {status, events, next(pred), close()} */
  async function sse(url) {
    await listen();
    return new Promise((resolve, reject) => {
      const events = [];
      const waiters = [];
      const req = http.get({ host: '127.0.0.1', port, path: url, headers: { accept: 'text/event-stream' } }, (res) => {
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          buf += chunk;
          let k;
          while ((k = buf.indexOf('\n\n')) !== -1) {
            const block = buf.slice(0, k);
            buf = buf.slice(k + 2);
            const data = block.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6)).join('\n');
            if (!data) continue;
            let evt;
            try { evt = JSON.parse(data); } catch { continue; }
            events.push(evt);
            for (const w of [...waiters]) if (w.pred(evt)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(evt); }
          }
        });
        const stream = {
          status: res.statusCode,
          headers: res.headers,
          events,
          next(pred = () => true, timeoutMs = 10000) {
            const hit = events.find(pred);
            if (hit) return Promise.resolve(hit);
            return new Promise((ok, fail) => {
              const w = { pred, resolve: (e) => { clearTimeout(t); ok(e); } };
              const t = setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); fail(new Error(`no SSE event matched within ${timeoutMs} ms on ${url}; got ${JSON.stringify(events.map((e) => e.type))}`)); }, timeoutMs);
              waiters.push(w);
            });
          },
          close() { req.destroy(); openStreams.delete(stream); },
        };
        openStreams.add(stream);
        resolve(stream);
      });
      req.on('error', reject);
    });
  }

  async function close() {
    for (const s of [...openStreams]) s.close();
    await app.close();
    if (fal) await fal.close();
    if (sg) await sg.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  return {
    app, api, fal, sg, dirs, envFile, childEnv, overlay, children, setSpawnHook: (fn) => { hook = fn; },
    order, expectFor, commit, draftProfile, draftDir, draftJson, draftBytes, view, newDraft, seedImages, holdLock, batchOf, waitBatch, waitIdle, queueIds,
    imagePosts, mockRequests, llmCalls, listen, sse, close,
  };
}
