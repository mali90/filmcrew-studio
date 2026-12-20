// RunDetail builders per status — the MSW handlers and component tests share these so every test
// documents exactly which state it renders.
import type {
  CastBatch, CastBatchBody, CastDraft, CastDraftRow, CastEstimate, CastImage, CastImageModelsResponse, CastProfileView, CastTotals,
  ProductionSpec, PromptView, RunDetail, RunStatus,
} from '../../../shared/api-types';
// The engine itself, so a fixture can never disagree with the server: the same totals reducer the
// draft view uses, the same shape rule, the same template. Test-only (the bundle never imports these).
import { ledgerTotals } from '../../../../src/lib/cast-draft.js';
import { shapeFor } from '../../../../src/lib/image-models.js';
import { profileTemplate } from '../../../../src/lib/cast-prompts.js';

export const SPEC: ProductionSpec = {
  spec_version: '1.0',
  project: {
    title: 'Ocean Lighthouse',
    logline: 'On the last night, an old keeper tends the lamp one final time.',
    duration_target_s: 13,
    aspect_ratio: '9:16',
    hook: 'A lone beam sweeps the black sea.',
    payoff: 'The lamp goes dark; the keeper closes the door.',
    cast: ['the lighthouse keeper'],
  },
  shots: [
    { shot_id: 'S1', beat: 'hook', duration_s: 5, kling: { content_prompt: 'A lighthouse beam sweeps across a black, storm-flecked sea.', shot_size: 'extreme_wide', perspective: 'distant eye level', camera_move: 'slow push in' } },
    { shot_id: 'S2', beat: 'turn', duration_s: 4, kling: { content_prompt: 'Inside the warm lamp room, the keeper polishes the great lens.', shot_size: 'medium_close_up', perspective: 'low angle', camera_move: 'static' } },
    { shot_id: 'S3', beat: 'payoff', duration_s: 4, kling: { content_prompt: 'At first light the lamp goes dark; the keeper closes the door.', shot_size: 'wide', perspective: 'eye level', camera_move: 'hold' } },
  ],
  audio: { voice: { lines: [{ shot_id: 'S1', text: 'Forty years I kept this light.', speaker: 'keeper' }] } },
  kling: {
    aspect_ratio: '9:16', resolution: '1080p', generate_audio: true,
    elements: [{ id: 'subject', role: 'subject', image: 'elements/references/wren-01.png' }],
    jobs: [
      { job_id: 'K1', shots: ['S1', 'S2'], elements: ['subject'] },
      { job_id: 'K2', shots: ['S3'], elements: ['subject'] },
    ],
  },
  qc: { status: 'pass', checks: [{ check: 'hook + payoff present', passed: true }] },
};

const baseManifest = {
  v: 1,
  idea: 'a lighthouse keeper at dusk',
  backend: 'kling' as const,
  aspect: '9:16' as const,
  durationS: null,
  createdAt: '2026-07-04T10:00:00.000Z',
  revisions: [],
  takes: [],
  cuts: [],
  costLedger: [],
  approved: null,
  lastError: null,
  activeJob: null,
};

export function makeRun(status: RunStatus, over: Partial<RunDetail> = {}): RunDetail {
  const planned = status !== 'planning';
  const rendered = ['review', 'complete'].includes(status);
  const base: RunDetail = {
    id: 'web-20260704100000-ab12',
    source: 'web',
    manifest: { ...baseManifest, takes: rendered ? [{ id: 't1', mode: 'full', revision: null, createdAt: baseManifest.createdAt, estUsd: 4.2 }] : [], cuts: rendered ? [{ id: 'c1', take: 't1', master: '/abs/out/ocean.mp4', createdAt: baseManifest.createdAt }] : [] },
    idea: baseManifest.idea,
    backend: 'kling',
    aspect: '9:16',
    durationS: null,
    createdAt: baseManifest.createdAt,
    title: planned ? 'Ocean Lighthouse' : null,
    planned,
    agents: { done: planned ? 8 : 3, total: 8, qcCycles: planned ? 1 : 0 },
    latestRender: rendered
      ? {
          dir: '/abs/runs/x/renders/t1', backend: 'kling',
          jobs: [
            { jobId: 'K1', clip: '/abs/clip1.mp4', clipExists: true, clipUrl: '/api/media/runs/x/renders/t1/K1/clip.mp4', error: null },
            { jobId: 'K2', clip: '/abs/clip2.mp4', clipExists: true, clipUrl: '/api/media/runs/x/renders/t1/K2/clip.mp4', error: null },
          ],
          master: '/abs/out/ocean.mp4', masterExists: true, masterUrl: '/api/media/out/ocean.mp4',
          cover: '/abs/cover.png', coverUrl: '/api/media/runs/x/renders/t1/cover.png',
        }
      : status === 'rendering'
        ? {
            dir: '/abs/runs/x/renders/t1', backend: 'kling',
            jobs: [
              { jobId: 'K1', clip: null, clipExists: false, clipUrl: null, error: null },
              { jobId: 'K2', clip: null, clipExists: false, clipUrl: null, error: null },
            ],
            master: null, masterExists: false, masterUrl: null, cover: null, coverUrl: null,
          }
        : null,
    // One entry per clip in `latestRender.jobs`: an intact single-take chain (K2 opened on K1's
    // closing frame and that K1 is still the one in the cut).
    continuity: rendered
      ? [
          { jobId: 'K1', index: 0, take: 't1', continuesFromPrev: false, confidence: 'recorded', from: null, reason: 'no-prev' },
          { jobId: 'K2', index: 1, take: 't1', continuesFromPrev: true, confidence: 'recorded', from: { take: 't1', job: 'K1' }, reason: 'source-matches' },
        ]
      : null,
    coverUrl: rendered ? '/api/media/runs/x/renders/t1/cover.png' : null,
    finalUrl: status === 'complete' ? '/api/media/out/ocean-final.mp4' : null,
    finalFsPath: status === 'complete' ? '/abs/out/ocean-final.mp4' : null,
    status,
    phase: status === 'complete' ? 'deliver' : status === 'review' ? 'review' : status === 'rendering' ? 'render' : 'plan',
    error: status === 'attention' ? { ts: baseManifest.createdAt, action: 'render', message: 'fal job failed: boom', logTail: ['ERR boom'] } : null,
    spec: planned ? SPEC : null,
    // The fixture's backend has per-kind reference caps, so nothing competes with a boundary pin.
    voiceRefs: null,
    queue: null,
    logCursor: 0,
  };
  if (status === 'complete' && base.manifest) base.manifest.approved = { cut: 'c1', final: '/abs/out/ocean-final.mp4', upscaled: true, at: baseManifest.createdAt };
  return { ...base, ...over };
}

export const SETUP_COMPLETE = {
  envSource: '.env' as const,
  llm: { provider: 'claude', transport: 'cli', model: null, hasKey: true },
  fal: { hasKey: true },
  segmind: { hasKey: false },
  renderProvider: 'fal' as const,
  defaults: {
    backend: 'kling' as const,
    aspect: '9:16' as const,
    // kling (the fixture's default backend) has no ladder: the server reports null for it, exactly
    // as GET /settings/defaults now answers — a tier here would resurrect the decorative knob
    resolution: null,
    resolutions: { 'kling-o3': null, 'seedance-2.0': '480p', 'seedance-2.5': '720p' },
    seedanceResolution: '480p',
  },
  complete: true,
};

export const ESTIMATE = {
  perJob: [{ jobId: 'K1', seconds: 9, usd: 2.88 }, { jobId: 'K2', seconds: 4, usd: 1.28 }],
  totalUsd: 4.16,
  currency: 'USD' as const,
  label: 'estimate' as const,
};

// ── Prompt preview (WS2-P3) ─────────────────────────────────────────────────────────────────────
// The default run renders on Kling, whose budget is per shot segment — so the default view carries
// one metered segment per shot, exactly as the server composes it. Every number here comes from the
// API in real life; the UI never recounts bytes.
const utf8 = (s: string) => new TextEncoder().encode(s).length;

/** One job's plan prompt, shaped like the server's `PromptView`. */
export function promptView(jobId: string, over: Partial<PromptView> = {}): PromptView {
  const shots = SPEC.kling.jobs.find((j) => j.job_id === jobId)?.shots ?? [];
  // The AUTHORED body per shot — what the editor edits. The composed segment wraps it in the lead
  // reference and the framing the system owns, which is why the two are not the same string.
  const bodies = shots.map((shotId) => SPEC.shots.find((s) => s.shot_id === shotId)?.kling?.content_prompt ?? 'a shot');
  const segments = shots.map((shotId) => {
    const shot = SPEC.shots.find((s) => s.shot_id === shotId);
    const prompt = `@Element1 ${shot?.kling?.content_prompt ?? 'a shot'}`;
    return {
      shotId,
      prompt,
      duration: shot?.duration_s ?? null,
      speaker: null,
      bytes: utf8(prompt),
      maxBytes: 500,
      pinBytes: 64,
    };
  });
  const prompt = segments.map((s) => s.prompt).join('\n\n');
  return {
    jobId,
    backend: 'kling-o3@fal',
    endpointLabel: 'fal.ai Kling O3',
    shots,
    source: 'plan',
    take: null,
    sentAt: null,
    stale: false,
    fingerprint: 'abc123',
    availableTakes: [],
    prompt,
    segments,
    shotPrompts: null,
    refs: [{ ref: '@Element1', character: 'the lighthouse keeper' }],
    bytes: utf8(prompt),
    maxBytes: 500 * segments.length,
    segmentMaxBytes: 500,
    pinBytes: 64 * segments.length,
    draft: bodies.join('\n\n'),
    draftSegments: bodies,
    ...over,
  };
}

/** The same job as a past take remembers it: verbatim, with no budget on record. */
export function sentPromptView(jobId: string, take: string, over: Partial<PromptView> = {}): PromptView {
  const prompt = `@Element1 the words take ${take} really sent for ${jobId}.`;
  return {
    ...promptView(jobId),
    source: 'take',
    take,
    sentAt: '2026-07-04T09:00:00.000Z',
    fingerprint: null,
    prompt,
    segments: [{ shotId: null, prompt, duration: null, speaker: null, bytes: utf8(prompt), maxBytes: null, pinBytes: null }],
    bytes: utf8(prompt),
    maxBytes: null,
    segmentMaxBytes: null,
    pinBytes: null,
    // A past take is a record, not a draft — the server sends no editable body for one.
    draft: undefined,
    draftSegments: undefined,
    ...over,
  };
}

// ── Cast creator (leg A3) ───────────────────────────────────────────────────────────────────────
// Shapes copied from real answers of web/server/routes/cast-drafts.js (the cast-studio test
// harness), figures included: ≈ $0.0527 per square Sunburst image on fal.ai, ≈ $0.0412 per portrait.
export const CAST_DRAFT_ID = '20261212-100000-abcd';
/** When everything on the cast fixtures happened: the revision of a draft nobody has changed since. */
export const CAST_AT = '2026-12-12T10:00:00.000Z';
/** The revision estimates are priced on: that, until a spec whose draft moves on says where to read it (priceAt, test/cast.ts). */
export const pricing = { at: () => CAST_AT };
const SUNBURST = 'gpt-image-2.6-sunburst@fal';

const castModel = (model: string, label: string, provider: 'fal' | 'segmind', prices: { square: number; portrait: number }, over: Partial<CastImageModelsResponse['models'][number]> = {}) => ({
  id: `${model}@${provider}`, model, provider, label, providerLabel: provider === 'fal' ? 'fal.ai' : 'Segmind',
  family: model.startsWith('nano') ? 'nano-banana' : 'gpt-image', recommended: model === 'gpt-image-2.6-sunburst',
  billedCost: provider === 'segmind' || model.startsWith('nano'), maxRefs: 16, prices, available: provider === 'fal', ...over,
});

/** GET /api/cast/image-models on an install with a fal key only. */
export const CAST_IMAGE_MODELS: CastImageModelsResponse = {
  models: [
    castModel('gpt-image-2.6-sunburst', 'GPT Image 2.6 Sunburst', 'fal', { square: 0.0527, portrait: 0.0412 }),
    castModel('gpt-image-2.6-sunburst', 'GPT Image 2.6 Sunburst', 'segmind', { square: 0.0555, portrait: 0.0434 }),
    castModel('gpt-image-2.6-flare', 'GPT Image 2.6 Flare', 'fal', { square: 0.0527, portrait: 0.0412 }),
    castModel('gpt-image-2.6-flare', 'GPT Image 2.6 Flare', 'segmind', { square: 0.0555, portrait: 0.0434 }),
    castModel('nano-banana-3', 'Nano Banana 3', 'fal', { square: 0.0414, portrait: 0.0414 }, { maxRefs: 14, editPrices: { square: 0.0512, portrait: 0.0512 } }),
    castModel('nano-banana-3', 'Nano Banana 3', 'segmind', { square: 0.0393, portrait: 0.0393 }, { maxRefs: 14 }),
  ],
  default: SUNBURST,
  defaultSource: 'auto',
  keys: { fal: true, segmind: false },
  custom: null,
};

/** One draft image — a finished look by default. Its url is the server's (never built in the UI). */
export function makeCastImage(over: Partial<CastImage> = {}): CastImage {
  const id = over.id ?? 'i001';
  const status = over.status ?? 'done';
  const sent = status !== 'pending' && status !== 'not-sent';
  return {
    id, batchId: 'b001', role: 'look', view: null, parentId: null, status,
    url: status === 'done' ? `/api/media/elements/studio/drafts/${CAST_DRAFT_ID}/images/${id}.png` : null,
    provenance: {
      source: 'generated', model: SUNBURST, provider: 'fal',
      requestId: sent ? `req_${id}` : null, submits: sent ? 1 : 0, width: 1024, height: 1024,
      estUsd: 0.0527, billedUsd: null,
    },
    error: null,
    ...over,
  };
}

export function makeCastBatch(over: Partial<CastBatch> = {}): CastBatch {
  const id = over.id ?? 'b001';
  const ended = !['queued', 'running'].includes(over.state ?? 'done');
  return {
    id, kind: 'looks', jobId: `cast:${CAST_DRAFT_ID}/${id}`, queueId: 'j1', state: 'done', model: SUNBURST, provider: 'fal',
    imageIds: ['i001', 'i002'], parentId: null, instruction: null, estUsd: 0.1054, billedUsd: null, error: null,
    createdAt: CAST_AT, startedAt: over.state === 'queued' ? null : CAST_AT, endedAt: ended ? CAST_AT : null,
    ...over,
  };
}

/** An open scratch draft of Bea: two finished looks, nothing chosen yet. `totals` follow the images. */
export function makeCastDraft(over: Partial<CastDraft> = {}): CastDraft {
  const images = over.images ?? [makeCastImage({ id: 'i001' }), makeCastImage({ id: 'i002' })];
  return {
    v: 1, id: CAST_DRAFT_ID, kind: 'scratch', status: 'open', createdAt: CAST_AT, updatedAt: CAST_AT,
    brief: { name: 'Bea', description: 'A night-shift baker who sings to her dough', look: '', style: '3d-animated' },
    model: SUNBURST,
    custom: null,
    batches: [makeCastBatch()],
    images,
    selection: { hero: null, views: [], descriptions: {} },
    profile: { state: 'none', jobId: null, drafts: [], file: null, error: null },
    commit: null,
    lastError: null,
    totals: ledgerTotals({ images }) as CastTotals,
    ...over,
  };
}

/** One row of GET /api/cast/drafts. */
export function makeCastDraftRow(over: Partial<CastDraftRow> = {}): CastDraftRow {
  const draft = makeCastDraft();
  return {
    id: draft.id, kind: draft.kind, status: draft.status, name: draft.brief.name, style: draft.brief.style, model: draft.model,
    images: draft.images.length, done: draft.images.length, active: 0, profile: 'none', cover: draft.images[0]!.url,
    totals: draft.totals, createdAt: draft.createdAt, updatedAt: draft.updatedAt,
    ...over,
  };
}

/** A 64-hex fingerprint of (draft, body), standing in for the server's quoteOf: the same body always
 *  quotes the same, any change to it quotes differently — so a test can prove which body was priced. */
export function castQuote(draftId: string, body: unknown): string {
  const text = JSON.stringify([draftId, body], (_k, v) => (v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))) : v));
  let out = '';
  for (let salt = 0; out.length < 64; salt += 1) {
    let h = 0x811c9dc5 ^ salt;
    for (let i = 0; i < text.length; i += 1) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    out += h.toString(16).padStart(8, '0');
  }
  return out.slice(0, 64);
}

/** What POST …/estimate answers for a body on a Sunburst-on-fal draft (per-image, by each view's shape). */
export function makeCastEstimate(body: CastBatchBody, over: Partial<CastEstimate> = {}, draftId = CAST_DRAFT_ID): CastEstimate {
  const price = (shape: string) => (shape === 'portrait' ? 0.0412 : 0.0527);
  const perImage = body.kind === 'looks' || body.kind === 'more' ? Array.from({ length: body.count }, () => price('square'))
    : body.kind === 'views' ? body.views.map((v) => price(shapeFor(v.view)))
      : body.kind === 'retrieve' ? [] : [price('square')];
  return {
    estUsd: Number(perImage.reduce<number>((sum, p) => sum + p, 0).toFixed(6)),
    perImage, model: SUNBURST, provider: 'fal', quote: castQuote(draftId, body), updatedAt: pricing.at(), ...over,
  };
}

/** The revision of a profile text, standing in for the server's textRev: another text, another revision. */
export const textRevOf = (text: string) => castQuote('profile text', text);

/** GET …/profile for a draft nobody drafted or wrote a profile for: the engine's template. */
export function makeCastProfile(over: Partial<CastProfileView> = {}): CastProfileView {
  const text = over.text ?? (profileTemplate('Bea') as string);
  const textRev = (over.source ?? 'template') === 'template' ? null : textRevOf(text);
  return { state: 'none', file: null, source: 'template', text, chars: text?.length ?? 0, rev: 'e'.repeat(64), capped: false, textRev, ...over };
}
