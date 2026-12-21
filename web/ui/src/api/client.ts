// Typed same-origin API client. Every non-2xx response throws ApiClientError carrying the
// server's {error, hint} body — surfaces verbatim in the UI's error states.
import type {
  ApproveBody, CastBatchBody, CastCancelResult, CastCommitExpect, CastCommitResult, CastDeleteResult, CastDraft, CastDraftRow,
  CastDraftStatus, CastEstimate, CastHistory, CastImage, CastImageModelsResponse, CastOrderBody, CastOrderResult, CastProfileBody, CastProfileDraftResult, CastProfileExpect, CastProfileSaved, CastProfileView, CastSelectionBody,
  CharactersResponse, CliStatus, CreateRunBody, DoctorReport, EnvironmentsResponse, Estimate, EstimateParams,
  CreateCastDraftBody, ExtendCastDraftBody, UploadCastImageOptions, InstallCliEvent, ModelsResponse, PatchCastDraftBody, PromptView, PromptsResponse, ReferencesList, RerenderJobBody, RerenderJobResult,
  RunDetail, RunSummary, SetPromptBody, SetupStatus, UpscaleProvider, VoicesList,
} from '../../../shared/api-types';

const BASE = '/api';

export class ApiClientError extends Error {
  hint: string;
  status: number;
  constructor(status: number, error: string, hint: string) {
    super(error);
    this.status = status;
    this.hint = hint;
  }
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    headers: init?.body && !(init.body instanceof FormData) ? { 'content-type': 'application/json' } : undefined,
    ...init,
  });
  const body = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) throw new ApiClientError(res.status, body?.error ?? `HTTP ${res.status}`, body?.hint ?? 'try again');
  return body as T;
}

const get = <T,>(p: string) => req<T>(p);
const post = <T,>(p: string, body?: unknown) => req<T>(p, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) });
const put = <T,>(p: string, body: unknown, how?: Outlives) => req<T>(p, { method: 'PUT', body: JSON.stringify(body), ...how });
const del = <T,>(p: string) => req<T>(p, { method: 'DELETE' });

/** `keepalive`: the request gets through although the page that sends it is being left (64 KiB at most). */
type Outlives = { keepalive?: boolean };

// A cast draft's own routes. The id comes from the page's URL, so it is encoded: one that is not a
// draft id must reach that route (and its refusal), never resolve to a different one.
const draftPath = (id: string, rest = '') => `/cast/drafts/${encodeURIComponent(id)}${rest}`;

/** Include recoverable only after a separate decision to give up those requests. */
export type HistoryConfirmation = Pick<CastHistory, 'draftImages' | 'version' | 'recoverable'>;
const isCount = (n: number) => Number.isSafeInteger(n) && n >= 0;
const validConfirmation = ({ draftImages, version, recoverable = 0 }: HistoryConfirmation) =>
  typeof version === 'string' && /^[a-f0-9]{64}$/.test(version) && isCount(draftImages) && isCount(recoverable);

// A missing count is safe only when no draft has a receipt for Check again.
// Count the images once, even if a later retrieval batch also lists their IDs.
function matchesReceipts({ drafts, recoverable = 0 }: CastHistory) {
  let count = 0;
  for (const draft of drafts) {
    if (!Array.isArray(draft?.images) || !Array.isArray(draft.batches)) return false;
    for (const image of draft.images) {
      if (!image || typeof image !== 'object') return false;
      if (image.status === 'abandoned' && image.provenance?.requestId) count++;
    }
  }
  return count === recoverable;
}

export const api = {
  health: () => get<{ ok: boolean; bootId: string; setupComplete: boolean }>('/health'),
  quitApp: () => post<{ ok: boolean }>('/app/quit'),
  restartApp: () => post<{ ok: boolean }>('/app/restart'),
  setupStatus: () => get<SetupStatus>('/setup/status'),
  validateLlm: (body: { provider: string; transport: string; model?: string; apiKey?: string }) =>
    post<{ ok: boolean; reason?: string }>('/setup/validate-llm', body),
  validateFal: (apiKey: string) => post<{ ok: boolean; reason?: string }>('/setup/validate-fal', { apiKey }),
  validateSegmind: (apiKey: string, backend?: string) => post<{ ok: boolean; reason?: string; warning?: string }>('/setup/validate-segmind', { apiKey, backend }),

  envRead: () => get<{ source: string; rows: { key: string; value: string; secret: boolean; set: boolean }[] }>('/settings/env'),
  envPreview: (updates: Record<string, string>) => post<{ rows: { key: string; from: string; to: string }[]; overwritingReal: boolean }>('/settings/env/preview', { updates }),
  envWrite: (updates: Record<string, string>) => post<{ written: string[] }>('/settings/env', { updates }),
  // `resolution` is the DEFAULT backend's effective tier (read off the knob that backend's model
  // actually uses); `resolutions` carries every model's, keyed by model id, for per-model pickers.
  defaults: () => get<{ backend: string; aspect: string; resolution: string; resolutions: Record<string, string>; seedanceResolution: string; imageModel?: string | null }>('/settings/defaults'),
  /** `resolution` is written to the knob of `d.backend`'s model (or the saved default backend's). */
  saveDefaults: (d: { backend?: string; aspect?: string; resolution?: string; seedanceResolution?: string; imageModel?: string }) => post<{ written: string[] }>('/settings/defaults', d),
  doctor: () => post<DoctorReport>('/doctor'),
  storage: () => get<{ runs: { bytes: number; count: number }; out: { bytes: number; count: number } }>('/storage'),

  cliStatus: (provider: string) => get<CliStatus>(`/setup/cli-status?provider=${encodeURIComponent(provider)}`),
  cliStatusAll: () => get<{ providers: CliStatus[] }>('/setup/cli-status'),
  models: (provider: string) => get<ModelsResponse>(`/setup/models?provider=${encodeURIComponent(provider)}`),
  /** Install a provider's CLI, streaming npm's output. Calls onEvent per NDJSON line; resolves the
   *  terminal done/error event. (Bypasses req() — the response is a stream, not a single JSON body.) */
  installCli: async (provider: string, onEvent: (e: InstallCliEvent) => void): Promise<InstallCliEvent> => {
    const res = await fetch(`${BASE}/setup/install-cli`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider }),
    });
    if (!res.ok || !res.body) {
      const b = await res.json().catch(() => null);
      throw new ApiClientError(res.status, b?.error ?? 'install failed', b?.hint ?? 'try again');
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let last: InstallCliEvent | null = null;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const e = JSON.parse(line) as InstallCliEvent;
        onEvent(e);
        if (e.type === 'done' || e.type === 'error') last = e;
      }
    }
    if (!last) throw new ApiClientError(500, 'install ended without a result', 'check the server log');
    return last;
  },

  runs: () => get<{ runs: RunSummary[] }>('/runs'),
  run: (id: string) => get<{ run: RunDetail }>(`/runs/${id}`),
  createRun: (body: CreateRunBody) => post<{ runId: string }>('/runs', body),
  deleteRun: (id: string) => del<{ deleted: boolean; bytes: number }>(`/runs/${id}`),
  spec: (id: string, file?: string) => get<unknown>(`/runs/${id}/spec${file ? `?file=${encodeURIComponent(file)}` : ''}`),
  log: (id: string, cursor = 0) => get<{ lines: { cursor: number; line: string }[]; nextCursor: number }>(`/runs/${id}/log?cursor=${cursor}`),
  /** The prompt one job will be sent — or, with `take`, the immutable text a past take sent. */
  prompt: (id: string, q: { job: string; take?: string }) =>
    get<PromptView>(`/runs/${id}/prompt?job=${encodeURIComponent(q.job)}${q.take ? `&take=${encodeURIComponent(q.take)}` : ''}`),
  prompts: (id: string) => get<PromptsResponse>(`/runs/${id}/prompts`),
  /** Save one job's prompt. Free: a local file write — nothing is submitted and nothing is billed.
   *  Over budget the server refuses with the byte numbers rather than truncating silently. */
  putPrompt: (id: string, body: SetPromptBody) =>
    req<PromptView>(`/runs/${id}/prompt`, { method: 'PUT', body: JSON.stringify(body) }),
  /** Discard one job's edit and go back to the agents' text. Also free, and also local. */
  deletePrompt: (id: string, job: string) =>
    del<PromptView>(`/runs/${id}/prompt?job=${encodeURIComponent(job)}`),
  estimate: (id: string, q: EstimateParams) =>
    get<Estimate>(`/runs/${id}/estimate?mode=${q.mode}${q.jobId ? `&jobId=${q.jobId}` : ''}${q.cascade ? '&cascade=1' : ''}${q.cut ? `&cut=${q.cut}` : ''}${q.provider ? `&provider=${q.provider}` : ''}`),

  render: (id: string, mode: 'probe' | 'full') => post<{ takeId: string; estUsd: number | null }>(`/runs/${id}/render`, { mode }),
  revise: (id: string, body: { feedback: string; scope?: string }) => post<{ revisionId: string }>(`/runs/${id}/revise`, body),
  /** Paid. `boundaries` says which ends to pin (default `auto` — mirror the joins the cut has). */
  rerenderJob: (id: string, body: RerenderJobBody) =>
    post<RerenderJobResult>(`/runs/${id}/rerender-job`, body),
  assemble: (id: string, composition?: Record<string, string>) => post<unknown>(`/runs/${id}/assemble`, { composition }),
  /** `provider` names who runs the paid Topaz tail (ApproveBar's pick) — only sent with upscale. */
  approve: (id: string, upscale: boolean, cut?: string, provider?: UpscaleProvider) =>
    post<{ final: string | null }>(`/runs/${id}/approve`, { upscale, ...(cut ? { cut } : {}), ...(provider ? { provider } : {}) } satisfies ApproveBody),
  /** Reopen a delivered run so it can be changed again. Free, and nothing is lost: it moves one
   *  timestamp in the manifest — the delivered file stays on disk and stays downloadable. */
  reopen: (id: string) => post<{ reopenedAt: string; final: string }>(`/runs/${id}/reopen`),
  cancel: (id: string) => post<{ cancelled: 'queued' | 'active' | 'stale' | false }>(`/runs/${id}/cancel`),
  /** Cancel ONE job through the queue's own route — for work that is not a run, whose id the run route would not know.
   *  A cast creator job goes by its run id (`cast:<draft>/<job>`), which names it for good. A voice mint shares its own
   *  with every other mint of that character, and queue numbers (j<N>) start over with the server: it takes both. */
  cancelQueued: (job: string, runId?: string) =>
    post<{ cancelled: unknown; jobId: string; runId: string }>(`/queue/${encodeURIComponent(job)}/cancel`, runId === undefined ? undefined : { runId }),
  dismissError: (id: string) => post<{ dismissed: boolean }>(`/runs/${id}/dismiss-error`),
  replan: (id: string) => post<{ queued: unknown }>(`/runs/${id}/plan`),
  reviseForContentPolicy: (id: string) => post<{ revisionId: string }>(`/runs/${id}/revise-content-policy`),
  reveal: (id: string) => post<{ revealed: boolean; path?: string }>(`/runs/${id}/reveal`),

  references: () => get<ReferencesList>('/cast/references'),
  deleteReference: (id: string) => del<{ deleted: string }>(`/cast/references/${id}`),
  voices: () => get<VoicesList>('/cast/voices'),
  profiles: () => get<{ profiles: { name: string; content: string }[] }>('/cast/profiles'),
  characters: () => get<CharactersResponse>('/cast/characters'),
  createProfile: (body: { name: string; description?: string }) => post<{ slug: string }>('/cast/profiles', body),
  updateProfile: (slug: string, body: { name?: string; description: string }) =>
    req<{ slug: string }>(`/cast/profiles/${slug}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteProfile: async (slug: string, deleteRefs = false, history?: HistoryConfirmation) => {
    const query = new URLSearchParams();
    if (deleteRefs) query.set('deleteRefs', '1');
    if (history !== undefined) {
      if (!history || !validConfirmation(history)) throw new Error('Check Studio history before deleting this character.');
      query.set('draftImages', String(history.draftImages));
      query.set('historyVersion', history.version);
      if (history.recoverable) query.set('abandonRequests', String(history.recoverable));
    }
    return del<{ deleted: string; refsDeleted: number }>(`/cast/profiles/${encodeURIComponent(slug)}${query.size ? `?${query}` : ''}`);
  },
  castHistory: async (slug: string) => {
    const history = await get<CastHistory>(`/cast/profiles/${encodeURIComponent(slug)}/history`);
    if (!Array.isArray(history?.drafts) || !validConfirmation(history) || !matchesReceipts(history)
      || !Array.isArray(history.refs) || !history.refs.every((r) => typeof r === 'string' && r.length > 0)
      || new Set(history.refs).size !== history.refs.length
      || ![history.generated, history.uploads, history.unused].every(isCount)
      || history.generated + history.uploads !== history.draftImages || !history.used) {
      throw new Error('Studio history was incomplete. Try reading it again.');
    }
    return history;
  },
  addCastReference: (slug: string, source: { draftId: string; imageId: string; version: string }) =>
    post<CastCommitResult>(`/cast/profiles/${encodeURIComponent(slug)}/references`, source),
  environments: () => get<EnvironmentsResponse>('/environments'),
  createEnvironment: (body: { name: string; description?: string }) => post<{ slug: string }>('/environments', body),
  updateEnvironment: (slug: string, body: { description: string }) =>
    req<{ slug: string }>(`/environments/${slug}`, { method: 'PUT', body: JSON.stringify(body) }),
  deleteEnvironment: (slug: string) => del<{ deleted: string }>(`/environments/${slug}`),

  // ── The cast creator (web/server/routes/cast-drafts.js) ──
  castImageModels: () => get<CastImageModelsResponse>('/cast/image-models'),
  castDrafts: (status?: CastDraftStatus) => get<{ drafts: CastDraftRow[] }>(`/cast/drafts${status ? `?status=${status}` : ''}`),
  createCastDraft: (body: CreateCastDraftBody | ExtendCastDraftBody) => post<{ draft: CastDraft }>('/cast/drafts', body),
  uploadCastImage: async (id: string, file: File, options: UploadCastImageOptions) => {
    const { consent, expectUpdatedAt, view, heroId, select, style } = options;
    const form = new FormData();
    form.append('consent', String(consent));
    form.append('expectUpdatedAt', expectUpdatedAt);
    if (view) for (const [key, value] of Object.entries(view)) if (value != null) form.append(key, value);
    if (heroId) form.append('heroId', heroId);
    if (view) form.append('expectImageId', options.expectImageId ?? '');
    if (select != null) form.append('select', String(select));
    if (style !== undefined) form.append('style', style ?? '');
    form.append('file', file);
    const result = await req<{ draft: CastDraft; image: CastImage }>(draftPath(id, '/uploads'), { method: 'POST', body: form });
    if (result?.draft?.id !== id || !result.draft.updatedAt || !result.image?.id
      || !result.draft.images?.some((i) => i.id === result.image.id)) {
      throw new Error('The upload response was incomplete. Check the draft before trying again.');
    }
    return result;
  },
  castDraft: async (id: string) => {
    const result = await get<{ draft: CastDraft }>(draftPath(id));
    // An unreadable success is no answer at all. In particular, never count it as
    // evidence that an outstanding paid request did not reach the draft.
    const draft = result?.draft;
    if (draft?.id !== id || !draft.updatedAt || !draft.brief || !Array.isArray(draft.batches) || !Array.isArray(draft.images)) {
      throw new Error('The draft response was incomplete. Try reading it again.');
    }
    return result;
  },
  patchCastDraft: (id: string, body: PatchCastDraftBody, how?: Outlives) =>
    req<{ draft: CastDraft }>(draftPath(id), { method: 'PATCH', body: JSON.stringify(body), ...how }),
  /** Hard delete. `images` is the count the person confirmed: a stale page is a 409, nothing deleted. */
  deleteCastDraft: (id: string, images: number, done: number, updatedAt: string, profileVersion?: string) => {
    const version = profileVersion ? `&profileVersion=${encodeURIComponent(profileVersion)}` : '';
    return del<CastDeleteResult>(draftPath(id, `?images=${images}&done=${done}&updatedAt=${encodeURIComponent(updatedAt)}${version}`));
  },
  /** Prices a batch; spends nothing and writes nothing. */
  estimateCastBatch: (id: string, body: CastBatchBody) => post<CastEstimate>(draftPath(id, '/estimate'), body),
  /** PAID. The estimate's body plus the quote it returned and one clientToken per click. A plan that
   *  changed since is a 409 and buys nothing; a token already seen answers with the order it placed. */
  orderCastBatch: (id: string, body: CastOrderBody) => post<CastOrderResult>(draftPath(id, '/batches'), body),
  /** Never buys more — but images already with the provider may still bill. */
  cancelCastBatch: (id: string, bid: string) => post<CastCancelResult>(draftPath(id, `/batches/${bid}/cancel`)),
  /** "Check again": GETs only at the provider — never a new submission. */
  retrieveCastBatch: (id: string, bid: string) => post<CastOrderResult>(draftPath(id, `/batches/${bid}/retrieve`)),
  setCastSelection: (id: string, body: CastSelectionBody) => put<{ draft: CastDraft }>(draftPath(id, '/selection'), body),
  castProfile: async (id: string) => {
    const profile = await get<CastProfileView>(draftPath(id, '/profile'));
    // A truncated 200 is a failed read. Both revisions are needed before editing or
    // saving. A commit being resumed can still have its recorded hash without a file.
    const revision = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
    if (!profile || typeof profile.state !== 'string' || !profile.state
      || !(profile.file === null || typeof profile.file === 'string')
      || typeof profile.source !== 'string' || !profile.source
      || !(typeof profile.text === 'string' || profile.source === 'recorded' && profile.text === null)
      || profile.chars !== (profile.text?.length ?? 0) || typeof profile.capped !== 'boolean'
      || !revision(profile.rev)
      || !(revision(profile.textRev) || profile.textRev === null && ['template', 'recorded'].includes(profile.source))) {
      throw new Error('The profile response was incomplete. Try reading it again.');
    }
    return profile;
  },
  /** One LLM call (no image spend); the same clientToken again never calls it twice. */
  draftCastProfile: (id: string, clientToken: string, expect: CastProfileExpect) => post<CastProfileDraftResult>(draftPath(id, '/profile'), { clientToken, expect }),
  /** Replaces the whole text. `expect` is the revision of the one it was based on: a 409, when the draft holds another. */
  saveCastProfile: (id: string, body: CastProfileBody, how?: Outlives) => put<CastProfileSaved>(draftPath(id, '/profile'), body, how),
  /** The save. `expect` is everything the person reviewed: anything that moved since is a 409. */
  commitCastDraft: (id: string, expect: CastCommitExpect) => post<CastCommitResult>(draftPath(id, '/commit'), { expect }),
  discardCastDraft: (id: string) => post<{ draft: CastDraft }>(draftPath(id, '/discard')),

  assignReference: (id: string, character: string | null) =>
    post<{ id: string }>(`/cast/references/${id}/assign`, character ? { character } : {}),
  assignVoice: (key: string, character: string | null) =>
    post<{ key: string }>(`/cast/voices/${key}/assign`, character ? { character } : {}),
  uploadReference: async (file: File, character?: string) => {
    const form = new FormData();
    if (character) form.append('character', character); // field must precede the file part
    form.append('file', file);
    const res = await fetch(`${BASE}/cast/references`, { method: 'POST', body: form });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new ApiClientError(res.status, body?.error ?? 'upload failed', body?.hint ?? 'try again');
    return body as { added: string };
  },
  /** Save a voice clip to the character WITHOUT minting (free — minting is the paid step). */
  stageVoice: async (character: string, clip: File) => {
    const form = new FormData();
    form.append('character', character);
    form.append('clip', clip);
    const res = await fetch(`${BASE}/cast/voices/stage`, { method: 'POST', body: form });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new ApiClientError(res.status, body?.error ?? 'stage failed', body?.hint ?? 'try again');
    return body as { key: string; clipName: string; minted: boolean };
  },
  /** Mint from the character's already-staged clip (paid). */
  mintStagedVoice: (name: string) => post<{ estUsd: number }>('/cast/voices', { name }),
  mintVoice: async (name: string, clip: File) => {
    const form = new FormData();
    form.append('name', name);
    form.append('clip', clip);
    const res = await fetch(`${BASE}/cast/voices`, { method: 'POST', body: form });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new ApiClientError(res.status, body?.error ?? 'mint failed', body?.hint ?? 'try again');
    return body as { estUsd: number };
  },
};

export type Api = typeof api;
