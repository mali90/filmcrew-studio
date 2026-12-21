// Shared fixtures for the cast image specs (cast-image-gen, cast-images-money, cast-image-uploads):
// a planned batch on disk, the protocol-line reader, and the mock request filters.
//
// Every src/lib import here is LAZY: the specs set env (mock base urls, fake keys) before config.js
// is first imported, and a missing module must fail through the spec's own armed() call.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const BRIEF = Object.freeze({
  name: 'Bea',
  description: 'A night-shift baker who sings to her dough',
  look: 'short silver hair, round glasses',
  style: '3d-animated',
});

/** A.3's per-image rows, as a fixture (the real table is web/server/lib/prices.json, leg A2). */
export const PRICES = Object.freeze({
  'gpt-image-2.6-sunburst@fal': { perImageUsd: { square: 0.0527, portrait: 0.0412 }, perInputImageUsd: null },
  'gpt-image-2.6-sunburst@segmind': { perImageUsd: { square: 0.0555, portrait: 0.0433 }, perInputImageUsd: null },
  'nano-banana-3@fal': { perImageUsd: { square: 0.0414, portrait: 0.0414 }, perInputImageUsd: null },
  'nano-banana-3@segmind': { perImageUsd: { square: 0.0392, portrait: 0.0392 }, perInputImageUsd: null },
});

const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const isPng = (buf) => Buffer.isBuffer(buf) && buf.length > 8 && buf.subarray(0, 8).equals(SIG);

/**
 * Create a draft under `studio`, optionally with a done hero (i001, on disk, no batch), plan `body`
 * against it, write draft.json and the immutable request file. Returns what runBatch needs.
 * @param {string} studio
 * @param {{model:string, body:object, prices?:object, custom?:object, hero?:boolean, hashHero?:boolean, heroRgb?:number[]}} o
 */
export async function makeBatch(studio, { model, body, prices = {}, custom, hero = false, hashHero = false, heroRgb = [200, 180, 40] }) {
  const cd = await import('../../src/lib/cast-draft.js');
  const im = await import('../../src/lib/image-models.js');
  const { solidPng } = await import('./png.js');
  const now = new Date().toISOString();
  const { draft, draftDir } = await cd.createDraft(studio, { kind: 'scratch', brief: { ...BRIEF }, model, custom, now });
  let d = draft;
  let heroBytes = null;
  if (hero) {
    heroBytes = solidPng(8, 8, heroRgb);
    fs.mkdirSync(path.join(draftDir, 'images'), { recursive: true });
    fs.writeFileSync(path.join(draftDir, 'images', 'i001.png'), heroBytes);
    d = {
      ...d,
      seq: { ...d.seq, image: 1 },
      images: [{
        id: 'i001', batchId: null, role: 'look', view: null, parentId: null, file: 'images/i001.png', prompt: 'hero', status: 'done', error: null,
        provenance: { source: 'generated', origin: null, model, provider: model.split('@')[1], target: 't', requestId: 'req_hero', seed: null, width: 8, height: 8, sha256: null, submits: 1, submittedAt: now, completedAt: now, estUsd: null, billedUsd: null },
      }],
    };
  }
  if (heroBytes && hashHero) d.images[0].provenance.sha256 = crypto.createHash('sha256').update(heroBytes).digest('hex');
  const caps = im.imageCapsFor(model, { custom: d.custom ?? custom });
  const { request, draftPatch } = await cd.planBatch(d, body, { caps, prices, now });
  d = { ...d, ...draftPatch };
  await cd.writeDraft(draftDir, d);
  await cd.writeRequest(draftDir, request);
  return { draft: d, draftDir, request, heroBytes };
}

/** Plan another batch on an existing draft (re-reads draft.json; writes it and the request file). */
export async function planMore(draftDir, body, { prices = {}, fold = true } = {}) {
  const cd = await import('../../src/lib/cast-draft.js');
  const im = await import('../../src/lib/image-models.js');
  let d = await cd.readDraft(draftDir);
  if (fold) d = await cd.foldJournals(d, draftDir, { isAlive: () => false });
  const caps = im.imageCapsFor(d.model, { custom: d.custom ?? undefined });
  const { request, draftPatch } = await cd.planBatch(d, body, { caps, prices, now: new Date().toISOString() });
  d = { ...d, ...draftPatch };
  await cd.writeDraft(draftDir, d);
  await cd.writeRequest(draftDir, request);
  return { draft: d, request };
}

/** Fold every journal into draft.json and write it back (what the server — or a standalone CLI — does). */
export async function foldAndWrite(draftDir) {
  const cd = await import('../../src/lib/cast-draft.js');
  const d = await cd.foldJournals(await cd.readDraft(draftDir), draftDir, { isAlive: () => false });
  await cd.writeDraft(draftDir, d);
  return d;
}

export const readJournal = (draftDir, bid) => JSON.parse(fs.readFileSync(path.join(draftDir, 'batches', `${bid}.journal.json`), 'utf8'));

// ── protocol lines (stderr / the runBatch `log` callback) ───────────────────
const ANSI = /\x1b\[[0-9;]*m/g;
const PREFIX = /^\[[^\]]*\]\s+(?:DBG|INF|WRN|ERR)\s+/;
/** Normalise protocol lines exactly as web/server/lib/job-manager.js parseSentinel does. */
export function protocolLines(input) {
  const raw = Array.isArray(input) ? input.flatMap((l) => String(l).split('\n')) : String(input ?? '').split('\n');
  return raw.map((l) => l.replace(ANSI, '').replace(PREFIX, '').trim()).filter(Boolean);
}

export const LINE = {
  header: /^▶ Cast batch (b\d{3,}) — (\d+) × (.+) \(([a-z]+)\)$/,
  submitted: /^◇ cast (b\d{3,})\/(i\d{3,}) submitted (\S+)$/,
  done: /^◆ cast (b\d{3,})\/(i\d{3,}) done (images\/i\d{3,}\.(?:png|jpe?g|webp))$/,
  ended: /^✕ cast (b\d{3,})\/(i\d{3,}) (refused|failed): (.+)$/,
  profile: /^▶ Cast profile — (\S+)$/,
};

/** The most images that were between "submitted" and done/refused/failed at the same time. */
export function maxInFlight(lines) {
  let now = 0;
  let max = 0;
  for (const l of protocolLines(lines)) {
    if (LINE.submitted.test(l)) max = Math.max(max, ++now);
    else if (LINE.done.test(l) || LINE.ended.test(l)) now -= 1;
  }
  return max;
}

// ── mock request filters ────────────────────────────────────────────────────
export const falPosts = (fal, endpoint) => fal.requests.filter((r) => r.method === 'POST' && r.path === `/${endpoint}`);
export const sgPosts = (sg, slug) => sg.requests.filter((r) => r.method === 'POST' && r.path === `/v2/${slug}`);
export const allPosts = (mock) => mock.requests.filter((r) => r.method === 'POST');
