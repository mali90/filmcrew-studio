// Only the app's own pages may change anything (app.js's onRequest guard). Any web page the person
// visits can POST to a localhost port — a body-less POST with no Content-Type is a CORS "simple
// request", sent with no preflight — and queue ids are sequential, so without the guard a page could
// cancel a paid render or image batch with an id sweep, or start LLM work. A browser marks such a
// request with Sec-Fetch-Site (cross-site / same-site), or, if it is older, with a foreign Origin.
// Reads, and clients that send neither header (curl, scripts, the CLIs), are untouched.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOST_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const { buildApp } = await import('../../app.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kva-cross-site-'));
const envRoot = path.join(tmp, 'envroot');
fs.mkdirSync(envRoot, { recursive: true });
fs.writeFileSync(path.join(envRoot, '.env'), '');
const app = await buildApp({
  root: HOST_ROOT, runsDir: path.join(tmp, 'runs'), outDir: path.join(tmp, 'out'), envRoot,
  profilesDir: path.join(tmp, 'profiles'), elementsRoot: path.join(tmp, 'elements'), voicesFile: path.join(tmp, 'voices', 'voices.json'),
  childEnv: { PATH: process.env.PATH, HOME: process.env.HOME },
});
test.after(async () => { await app.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

const HOST = '127.0.0.1:5177';
const drafts = () => {
  const dir = path.join(tmp, 'elements', 'studio', 'drafts');
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
};
const BRIEF = { name: 'Pip', description: 'A lighthouse keeper', style: '3d-animated' };

test('a state-changing request a browser marks as cross-site or same-site is a 403 — before any handler, so nothing is written or cancelled', async () => {
  for (const site of ['cross-site', 'same-site']) {
    const create = await app.inject({ method: 'POST', url: '/api/cast/drafts', headers: { host: HOST, 'sec-fetch-site': site }, payload: BRIEF });
    assert.equal(create.statusCode, 403, `${site}: ${create.body}`);
    assert.match(create.json().error, /another web site/);
    assert.match(create.json().hint, /nothing was changed/);
    // The no-cors shape: a body-less POST, no Content-Type, at a guessed queue id.
    const cancel = await app.inject({ method: 'POST', url: '/api/queue/j1/cancel', headers: { host: HOST, 'sec-fetch-site': site } });
    assert.equal(cancel.statusCode, 403, `${site}: ${cancel.body}`);
    for (const method of ['PUT', 'PATCH', 'DELETE']) {
      const r = await app.inject({ method, url: '/api/cast/drafts/20260101-000000-abcd', headers: { host: HOST, 'sec-fetch-site': site } });
      assert.equal(r.statusCode, 403, `${method} ${site}`);
    }
  }
  assert.deepEqual(drafts(), [], 'no draft was created');
});

test('a browser that sends no Sec-Fetch-Site is judged by its Origin: a foreign one (or "null") is a 403', async () => {
  for (const origin of ['http://evil.example', 'http://127.0.0.1:9999', 'null']) {
    const r = await app.inject({ method: 'POST', url: '/api/cast/drafts', headers: { host: HOST, origin }, payload: BRIEF });
    assert.equal(r.statusCode, 403, `${origin}: ${r.body}`);
  }
  assert.deepEqual(drafts(), []);
});

test('the app\'s own pages (same-origin, or this server\'s own Origin), plain clients and every read still get through', async () => {
  const own = await app.inject({ method: 'POST', url: '/api/cast/drafts', headers: { host: HOST, 'sec-fetch-site': 'same-origin', origin: `http://${HOST}` }, payload: BRIEF });
  assert.equal(own.statusCode, 201, own.body);
  const older = await app.inject({ method: 'POST', url: '/api/cast/drafts', headers: { host: HOST, origin: `http://${HOST}` }, payload: { ...BRIEF, name: 'Pip Two' } });
  assert.equal(older.statusCode, 201, older.body);
  const plain = await app.inject({ method: 'POST', url: '/api/queue/j1/cancel' }); // curl: neither header
  assert.equal(plain.statusCode, 404, 'past the guard: there is simply no such job');
  const read = await app.inject({ method: 'GET', url: '/api/cast/drafts', headers: { host: HOST, 'sec-fetch-site': 'cross-site' } });
  assert.equal(read.statusCode, 200, 'a read changes nothing — CORS already keeps its answer from the other site');
  assert.equal(drafts().length, 2);
});

// The real ways the app's own pages reach this server, header for header:
//   * the Vite dev server (web/ui/vite.config.ts) proxies /api from the page on :5173 with
//     changeOrigin:false — the browser marks the request same-origin (the page's own origin), and the
//     proxy keeps the page's Host, so Host and Origin agree on :5173;
//   * the Playwright demo (web/ui/playwright.config.ts) serves the page and the API from 127.0.0.1:5178;
//     its spec setup posts to /__demo/* through Playwright's request context, which sends neither
//     Sec-Fetch-Site nor Origin;
//   * curl and scripts send neither header. (No CLI calls this server: they run as its children.)
test('the dev proxy (page on :5173, changeOrigin:false), the Playwright demo (127.0.0.1:5178) and header-less clients are all accepted', async () => {
  const n0 = drafts().length;
  const ok = async (headers, what, name) => {
    const r = await app.inject({ method: 'POST', url: '/api/cast/drafts', headers, payload: { ...BRIEF, name } });
    assert.equal(r.statusCode, 201, `${what}: ${r.body}`);
  };
  for (const host of ['localhost:5173', '127.0.0.1:5173']) {
    await ok({ host, origin: `http://${host}`, 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors' }, `Vite proxy via ${host}`, `Vite ${host.split(':')[0].replace(/\W/g, '')}`);
    await ok({ host, origin: `http://${host}` }, `Vite proxy via ${host}, a browser without Sec-Fetch-Site`, `Vite old ${host.split(':')[0].replace(/\W/g, '')}`);
  }
  await ok({ host: '127.0.0.1:5178', origin: 'http://127.0.0.1:5178', 'sec-fetch-site': 'same-origin' }, 'the Playwright demo page', 'Demo page');
  await ok({ host: '127.0.0.1:5178' }, 'Playwright\'s request context (spec setup)', 'Demo request');
  await ok({ host: '127.0.0.1:5178', 'sec-fetch-site': 'none' }, 'a request the person typed or bookmarked', 'Typed');
  await ok({}, 'curl / a script: neither header', 'Curl');
  assert.equal(drafts().length, n0 + 8, 'each one was created');
  // …and the cancel shape the queue strip sends, from the dev page: past the guard (no such job here).
  const cancel = await app.inject({ method: 'POST', url: '/api/queue/j999/cancel', headers: { host: 'localhost:5173', origin: 'http://localhost:5173', 'sec-fetch-site': 'same-origin' } });
  assert.equal(cancel.statusCode, 404, cancel.body);
  // The same dev page talking to :5177 DIRECTLY (not through the proxy) is another site to the browser.
  const direct = await app.inject({ method: 'POST', url: '/api/queue/j999/cancel', headers: { host: '127.0.0.1:5177', origin: 'http://localhost:5173', 'sec-fetch-site': 'same-site' } });
  assert.equal(direct.statusCode, 403, direct.body);
});

// DNS rebinding: a site re-points its own name at 127.0.0.1, so its page and its requests are
// same-origin WITH EACH OTHER (Sec-Fetch-Site: same-origin, Origin === Host) — yet neither is ours.
// The server is bound to 127.0.0.1, so the only names a person reaches it by are this machine's own:
// any request, a read included, addressed to another name is refused before any handler runs.
test('DNS rebinding: a request addressed to a name that is not this machine\'s (same-origin with itself) is a 403 — writes and reads; loopback names pass', async () => {
  const n0 = drafts().length;
  for (const host of ['evil.example:5177', '127.0.0.1.evil.example:5177', 'localhost.evil.example', '192.168.1.20:5177', 'not a host']) {
    const w = await app.inject({ method: 'POST', url: '/api/cast/drafts', headers: { host, origin: `http://${host}`, 'sec-fetch-site': 'same-origin' }, payload: { ...BRIEF, name: 'Rebound' } });
    assert.equal(w.statusCode, 403, `${host}: ${w.body}`);
    assert.match(w.json().error, /not addressed to this computer/);
    const cancel = await app.inject({ method: 'POST', url: '/api/queue/j1/cancel', headers: { host, 'sec-fetch-site': 'same-origin' } });
    assert.equal(cancel.statusCode, 403, `${host}: the cancel shape`);
    const read = await app.inject({ method: 'GET', url: '/api/cast/drafts', headers: { host, 'sec-fetch-site': 'same-origin' } });
    assert.equal(read.statusCode, 403, `${host}: a read is refused too`);
  }
  assert.equal(drafts().length, n0, 'nothing was created');
  for (const host of ['localhost:5177', 'LOCALHOST:5177', '127.0.0.1:5177', '[::1]:5177', 'studio.localhost:5173']) {
    const r = await app.inject({ method: 'GET', url: '/api/cast/drafts', headers: { host } });
    assert.equal(r.statusCode, 200, `${host}: ${r.body}`);
  }
});
