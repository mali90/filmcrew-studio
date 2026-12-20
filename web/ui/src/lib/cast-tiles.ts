// What became of every look a draft asked for, worked out from the draft alone (ux-spec §3.7, §5.3, §5.4):
// one state per image, the batch it came with, what it cost, and the words for each. The screens only
// render this, so the grid, the history and the announcements cannot tell three different stories.
//
// The line that matters most runs between `failed` and `unknown`. A failed image was certainly not made,
// so it may be bought again. An unknown one may exist, and may have been billed: it is never offered as
// a failure, only as something to look up (the engine's own isUnconfirmed, src/lib/cast-draft.js).
import type { CastBatch, CastBatchBody, CastDraft, CastImage, CastImageRole } from '../../../shared/api-types';
import { STYLE_PRESETS, chosenStyle, VIEWS } from '../../../shared/cast-styles';
import { IMAGE_PROVIDER_LABELS, imageModelLabel, providerOf, type CustomImageModel } from '../../../shared/image-models';
import { castSpendLabel, usd, usdFine } from './format';

// ── Images and batches ────────────────────────────────────────────────────────────────────────

const LOOK_ROLES: ReadonlySet<CastImageRole> = new Set<CastImageRole>(['look', 'variation', 'edit', 'upload']);

/** Every candidate for the face, in the order they were asked for. Its place here is an image's number
 *  ("Look 3") on every screen, so one that was refused keeps its number. */
export const looksOf = (draft: Pick<CastDraft, 'images'>): CastImage[] => draft.images.filter((i) => LOOK_ROLES.has(i.role));

/** The batches the looks came in, oldest first. Views and checks are batches too, and are not counted. */
const lookBatchIds = (looks: CastImage[]): string[] => [...new Set(looks.flatMap((i) => (i.batchId ? [i.batchId] : [])))];

/** "Look 3, batch 2": its number among all the looks, and the batch of looks it came with. */
export function lookName(draft: Pick<CastDraft, 'images'>, image: CastImage): string {
  const looks = looksOf(draft);
  const batch = lookBatchIds(looks).indexOf(image.batchId ?? '') + 1;
  return `Look ${looks.findIndex((i) => i.id === image.id) + 1}${batch ? `, batch ${batch}` : ''}`;
}

/** Work the provider may still be doing (or is about to do) for a batch. */
export const isPendingBatch = (batch: Pick<CastBatch, 'state'>): boolean => batch.state === 'queued' || batch.state === 'running';

/** One that can be looked at, chosen and drawn from: it arrived, and the server has an address for it. */
export const isUsableLook = (image: CastImage): boolean => image.status === 'done' && !!image.url;

// ── One image ─────────────────────────────────────────────────────────────────────────────────

export type TileState = 'queued' | 'drawing' | 'done' | 'refused' | 'failed' | 'unknown' | 'cancelled' | 'stopped';

/** `batch` is the one the image was ordered in; undefined when the draft does not list it. */
export function tileStateOf(image: Pick<CastImage, 'status' | 'error'>, batch: Pick<CastBatch, 'state'> | undefined): TileState {
  switch (image.status) {
    case 'done': return 'done';
    case 'refused': return 'refused';
    case 'not-sent': return batch?.state === 'cancelled' ? 'cancelled' : 'stopped';
    case 'failed': return image.error?.kind === 'ambiguous' ? 'unknown' : 'failed';
    case 'abandoned': return 'unknown';
    default: // pending or submitted: what that means depends on whether anyone is still working on it
      return batch?.state === 'queued' ? 'queued' : batch?.state === 'running' ? 'drawing' : 'unknown';
  }
}

/** Can its result still be fetched? Only a request the provider answered with an id can be asked about. */
export const canCheck = (image: Pick<CastImage, 'status' | 'provenance'>): boolean => image.status === 'abandoned' && !!image.provenance?.requestId;

/** Did a check get to ask the provider, and come to an end? One that brought nothing ends as `failed`, and so
 *  does one that never began (it has no start); one that was called off or cut short has no answer to tell. */
const cameBack = ({ state, startedAt }: CastBatch): boolean => !!startedAt && (state === 'done' || state === 'partial' || state === 'failed');

/** The free checks ("Check again") that asked about an image: is one under way, has one come back? */
export function checksOn(draft: Pick<CastDraft, 'batches'>, imageId: string): { checking: boolean; answered: boolean } {
  const asked = draft.batches.filter((b) => b.kind === 'retrieve' && b.imageIds.includes(imageId));
  return { checking: asked.some(isPendingBatch), answered: asked.some(cameBack) };
}

const isUsd = (n: number | null | undefined): n is number => typeof n === 'number' && Number.isFinite(n);
/** Did a request leave that may have created the image? The rule the draft's totals go by (ledgerTotals). */
const wasSent = (image: CastImage): boolean => (image.provenance?.submits ?? 0) > 0 && image.status !== 'not-sent';
/** Does it count towards a bill: sent — or still to be, while its batch is under way. */
const isCharged = (image: CastImage, batch: CastBatch | undefined): boolean =>
  wasSent(image) || ((image.status === 'pending' || image.status === 'submitted') && !!batch && isPendingBatch(batch));

/** "$0.05 billed", "≈ $0.053", or "unpriced" when nobody published a rate. Null for one that cost nothing. */
export function tileCost(image: CastImage, batch: CastBatch | undefined): string | null {
  const { billedUsd, estUsd } = image.provenance ?? {};
  // a receipt under half a cent must not read as "$0.00 billed"
  if (isUsd(billedUsd)) return `${billedUsd > 0 && billedUsd < 0.005 ? usdFine(billedUsd) : usd(billedUsd)} billed`;
  if (!isCharged(image, batch)) return null;
  return isUsd(estUsd) ? `≈ ${usdFine(estUsd)}` : 'unpriced';
}

/** The order that asks for one more of the same: a NEW purchase, for an image that certainly failed. Null
 *  when this page cannot make one. */
export function retryBody(image: CastImage, batch: CastBatch | undefined, style?: string | null): CastBatchBody | null {
  if (batch?.kind === 'looks') return { kind: 'looks', count: 1 };
  if (batch?.kind === 'more' && image.parentId) return { kind: 'more', imageId: image.parentId, count: 1 };
  if (batch?.kind === 'edit' && image.parentId && batch.instruction) return { kind: 'edit', imageId: image.parentId, instruction: batch.instruction };
  // A clean front is the engine's only instruction-less edit. Check both source ids and
  // the batch before presenting a new paid request, including on drafts from disk.
  if (image.role === 'edit' && !image.view && image.parentId && image.parentId === batch?.parentId && image.batchId === batch.id) {
    if (batch.kind === 'edit' && batch.instruction === null) return { kind: 'edit', imageId: image.parentId, preset: 'clean-front' };
    if (batch.kind === 'restyle' && style) return { kind: 'restyle', imageId: image.parentId };
  }
  return null;
}

/** "GPT Image 2.6 Sunburst" and "fal.ai". A custom model goes by its endpoint (`custom`), and what this build cannot
 *  name is shown as it is: a name is never a reason to lose the page. */
export function modelNames(id: string, custom?: CustomImageModel | null): { model: string; provider: string | null } {
  const attempt = (name: () => string) => { try { return name(); } catch { return null; } };
  return { model: attempt(() => imageModelLabel(id, custom)) ?? id, provider: attempt(() => IMAGE_PROVIDER_LABELS[providerOf(id)]) };
}

/** Who a draft's model is. Its batches run on the endpoint it took from the settings when the model was picked, whatever
 *  they say by now; only a model that is not the draft's yet would take `settings`. */
export const draftModelNames = (id: string, draft: Pick<CastDraft, 'model' | 'custom'> | null, settings: CustomImageModel | null | undefined) =>
  modelNames(id, draft?.model === id ? draft.custom : settings);

/** …and who an image was asked of. A custom model goes by the endpoint that image was sent to: the draft may be on
 *  another one by now, or on a listed model. */
export function makerOf({ provenance }: CastImage, batch: CastBatch | undefined): ReturnType<typeof modelNames> {
  const id = provenance?.model ?? batch?.model ?? 'The image model';
  const names = modelNames(id);
  return id.startsWith('custom@') && provenance?.target ? { ...names, model: `Custom model (${provenance.target})` } : names;
}

// ── The words for an image that did not simply arrive (ux-spec §5.4) ──────────────────────────

/** One line, short enough for a tile, with no full stop: it is put in the middle of a sentence. */
const inShort = (text: string, max = 140): string => {
  const line = text.replace(/\s+/g, ' ').trim().replace(/[.\s]+$/, '');
  return line.length > max ? `${line.slice(0, max).trimEnd()}…` : line;
};

/** A full stop, unless the words were cut off. */
const stopped = (text: string): string => (text.endsWith('…') ? text : `${text}.`);

/** The engine names the endpoint first — with the job and how it ended, once there is one — and that the request was
 *  rejected: a tile says all of that itself, and a request id beside an endpoint would fill it. */
const bare = (message: string): string => message.replace(/^(fal|Segmind) (job \S+ on \S+( ended)?( [A-Z_]+:)?|\S+:) /, '').replace(/^the request was rejected(?: as invalid)? \((HTTP \d{3})\)/, '$1');

/** The sentence in a provider's answer that came as JSON, under "msg"; null without one. */
function sentenceIn(answer: string): string | null {
  const [, msg, closed] = /"msg"\s*:\s*"([^"]+)("?)/.exec(answer) ?? [];
  return msg ? `${msg}${closed ? '' : '…'}` : null; // not closed: the engine cut it off there
}

/**
 * Why a provider refused an image, in the provider's words — or null when it gave none a person could
 * read. The engine's message is a sentence of its own with the start of the answer in [brackets] at the end (400
 * characters, or fewer where the message was cut): the job or the HTTP status comes first, then the words.
 */
export function refusalReason(message: string | null | undefined): string | null {
  if (!message) return null;
  const detail = (/\[(.*?)\]?$/s.exec(message)?.[1] ?? message).replace(/^(.*\bHTTP \d{3}\b|(fal|Segmind) job \S+ on )[^:]*:\s*/, '');
  const said = sentenceIn(detail) ?? detail.replace(/\bcontent_policy_violation\b[\s:—-]*/gi, '');
  return said.trim() && !/[{}[\]"]/.test(said) ? inShort(said, 80) : null;
}

/** What a refused image's tile says. Nobody says whether a refusal is charged, so neither does this. */
export function refusalCopy(image: CastImage, model: string, provider: string): string {
  const reason = refusalReason(image.error?.message);
  return `${stopped(`${model} on ${provider} refused this image${reason ? ` — reason: ${reason}` : ''}`)} It may still bill — the provider doesn't say.`;
}

/** What a failed image's tile says. "Rejected" is only for a request the provider turned down; one it took
 *  and could not finish may be on the bill, and one that never left is not. */
export function failureCopy(image: CastImage, provider: string): string {
  const message = image.error?.message ?? 'no reason given';
  const why = inShort((wasSent(image) && sentenceIn(message)) || bare(message));
  if (wasSent(image)) return `${provider} could not finish this image — ${stopped(why)} It may still have been billed. We never retry on our own.`;
  if (/^not (sent|queued)\b/i.test(why)) return `${stopped(why)} Nothing was billed. We never retry on our own.`;
  return `${provider} rejected this request — ${stopped(why)} We never retry on our own.`;
}

/** What the tile of an image nobody can be sure of says. `answered`: a check came back, and it was not there. */
export function unknownCopy(provider: string, { canCheck: checkable, answered }: { canCheck: boolean; answered: boolean }): string[] {
  return [
    `Outcome unknown — ${provider} may have accepted this request, so it may have been billed.${checkable ? ' Check again fetches the result; it never sends a new request.' : ''}`,
    ...(!checkable || answered ? [`Still no answer from ${provider}. Check again later — or redraw, which is a new paid request.`] : []),
    ...(checkable ? [] : [`It came back without a request id, so look for it in your ${provider} dashboard.`]),
  ];
}

/** What the tile of an image that was never sent says. */
export function unsentCopy(image: CastImage, batch: CastBatch | undefined): string {
  if (batch?.state !== 'cancelled' && image.error) return image.error.message;
  return `${batch?.state === 'cancelled' ? 'Cancelled' : 'Stopped'} before sending — nothing billed.`;
}

// ── The looks, batch by batch ─────────────────────────────────────────────────────────────────

export interface LookTile {
  id: string;
  image: CastImage;
  batch: CastBatch | undefined;
  number: number;
  /** "Look 3". */
  name: string;
  /** "Look 3, 3D animated, batch 2": the whole of it, for someone who cannot see the picture. */
  label: string;
  style: string | null;
  state: TileState;
  /** It arrived and can be shown: what makes it a choice. */
  usable: boolean;
  cost: string | null;
  canCheck: boolean;
  /** A check for it is under way. */
  checking: boolean;
  /** One has come back, and there is still no answer. */
  checked: boolean;
  /** Who was asked for it. */
  model: string;
  provider: string;
  retry: CastBatchBody | null;
}

export interface LookBatch {
  id: string;
  /** Its place among the batches of looks, or zero for an upload without a batch. */
  number: number;
  /** What was asked for: "4 looks", "More like look 3 · 4 images". */
  title: string;
  /** What its tiles come to: "≈ $0.21", "$0.15 billed + ≈ $0.05 est.", "nothing billed". */
  cost: string;
  /** Undefined when the draft lists images of a batch it does not list. */
  batch: CastBatch | undefined;
  pending: boolean;
  tiles: LookTile[];
}

export const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

function titleOf(batch: CastBatch | undefined, count: number, parent: number): string {
  const images = plural(count, 'image');
  if (batch?.kind === 'more') return `More like look ${parent} · ${images}`;
  if (batch?.kind === 'edit') return `Change to look ${parent} · ${images}`;
  if (batch?.kind === 'restyle') return `Look ${parent} in another style · ${images}`;
  return plural(count, 'look');
}

/** The sum of a batch's tiles, worded as the rail words the draft's total. */
export function costOf(images: CastImage[], batch: CastBatch | undefined): string {
  const totals = { billedUsd: 0, estUsd: 0, mayHaveBilledUsd: 0, unpriced: false, submits: 0, counts: { refused: 0, unconfirmed: 0 } };
  for (const image of images) {
    const { billedUsd, estUsd } = image.provenance ?? {};
    if (!isUsd(billedUsd) && !isCharged(image, batch)) continue;
    totals.submits += 1;
    if (isUsd(billedUsd)) totals.billedUsd += billedUsd;
    else if (isUsd(estUsd)) totals.estUsd += estUsd;
    else totals.unpriced = true;
  }
  return totals.submits ? castSpendLabel(totals) : 'nothing billed';
}

/** Every batch of looks, oldest first. */
export function lookBatches(draft: Pick<CastDraft, 'images' | 'batches' | 'brief'>): LookBatch[] {
  const looks = looksOf(draft);
  const numberOf = (id: string | null | undefined) => looks.findIndex((i) => i.id === id) + 1;
  // Uploads have no order or batch id. Give each a row in arrival order, keeping the numbers
  // of the paid batches the same as in the rail and the rest of the creator.
  const paid = lookBatchIds(looks);
  const rows = new Set(looks.map((i) => i.batchId ?? i.id));
  return [...rows].map((id) => {
    const batchNumber = paid.indexOf(id) + 1;
    const batch = draft.batches.find((b) => b.id === id);
    const images = looks.filter((i) => (i.batchId ?? i.id) === id);
    const local = images[0]!.provenance?.originalId ? 'Prepared image'
      : looks.some((i) => i.provenance?.originalId === id) ? 'Your original' : 'Your image';
    const tiles = images.map((image): LookTile => {
      const number = numberOf(image.id);
      const preset = chosenStyle(image, image.prompt ? null : draft.brief.style);
      const style = STYLE_PRESETS.find((s) => s.id === preset);
      const state = tileStateOf(image, batch);
      const { model, provider } = makerOf(image, batch);
      const { checking, answered } = checksOn(draft, image.id);
      return {
        id: image.id, image, batch, number, state, model,
        name: `Look ${number}`,
        label: [`Look ${number}`, style?.label, batchNumber ? `batch ${batchNumber}` : local.toLowerCase()].filter(Boolean).join(', '),
        style: style?.label ?? null,
        usable: isUsableLook(image),
        cost: tileCost(image, batch),
        canCheck: canCheck(image),
        checking,
        checked: state === 'unknown' && answered,
        provider: provider ?? 'the provider',
        retry: state === 'failed' ? retryBody(image, batch, draft.brief.style) : null,
      };
    });
    return {
      id, batch, tiles,
      number: batchNumber,
      title: batchNumber ? titleOf(batch, images.length, numberOf(batch?.parentId)) : local,
      cost: costOf(images, batch),
      pending: !!batch && isPendingBatch(batch),
    };
  });
}

interface Stated { state: TileState }

/** Nothing of it ever left, because the person called it off. There is nothing to come back to. */
export const isCalledOff = ({ batch, tiles }: { batch?: CastBatch; tiles: Stated[] }): boolean => batch?.state === 'cancelled' && tiles.every((t) => t.state === 'cancelled');

/** The batches the page opens with: what is still being drawn, and the last one that came to something. The
 *  others are history. */
export function currentBatchIds(batches: LookBatch[]): string[] {
  const last = batches.filter((b) => !b.pending && !isCalledOff(b)).pop();
  return batches.filter((b) => b.pending || b === last).map((b) => b.id);
}

export const countOf = (tiles: Stated[], state: TileState): number => tiles.filter((t) => t.state === state).length;

/** "1 refused · 1 failed": what is missing from a batch, and why. Null when everything arrived. */
export function shortfall(tiles: Stated[], separator = ' · '): string | null {
  const words: [TileState, string][] = [['refused', 'refused'], ['failed', 'failed'], ['unknown', 'outcome unknown'], ['cancelled', 'never sent'], ['stopped', 'never sent']];
  return words.flatMap(([state, word]) => (countOf(tiles, state) ? [`${countOf(tiles, state)} ${word}`] : [])).join(separator) || null;
}

// ── What to say aloud (ux-spec §8) ────────────────────────────────────────────────────────────

/** A batch as far as it is spoken of: the looks' and the views' alike. */
interface NewsBatch { id: string; batch: CastBatch | undefined; pending: boolean; noun: 'look' | 'view'; tiles: (Stated & { id: string; name: string })[] }

function newsBatches(draft: CastDraft): NewsBatch[] {
  const views = draft.batches.filter((b) => b.kind === 'views').map((batch): NewsBatch => ({
    id: batch.id, batch, pending: isPendingBatch(batch), noun: 'view',
    tiles: draft.images.filter((i) => i.batchId === batch.id).map((image) => (
      { id: image.id, name: `${VIEWS.find((v) => v.id === image.view)?.label ?? 'Extra'} view`, state: tileStateOf(image, batch) })),
  }));
  return [...lookBatches(draft).filter((b) => b.number > 0).map((b): NewsBatch => ({ ...b, noun: 'look' })), ...views];
}

function settledNews(now: NewsBatch): string {
  if (isCalledOff(now)) return 'Cancelled before sending — nothing billed.';
  const { tiles } = now;
  const done = countOf(tiles, 'done');
  const unknown = tiles.filter((t) => t.state === 'unknown');
  const missing = shortfall(tiles.filter((t) => t.state !== 'unknown'), ', ');
  return [
    `${done} of ${plural(tiles.length, now.noun)} ready${missing ? ` — ${missing}` : ''}.`,
    ...unknown.map((t) => `${t.name}'s outcome is unknown — it may have been billed.`),
    ...(done && now.noun === 'look' ? ['Pick one to continue.'] : []),
  ].join(' ');
}

/** A profile draft asked for, and how it ended. */
function profileNews(before: CastDraft | null, after: CastDraft): string[] {
  const isPending = (d: CastDraft | null) => d?.profile.state === 'queued' || d?.profile.state === 'running';
  if (isPending(after)) return isPending(before) ? [] : ['The profile is being drafted.'];
  if (!isPending(before)) return [];
  return [after.profile.error ? 'The profile was not drafted.' : 'The profile is drafted.'];
}

/**
 * What changed between two reads of a draft (`before` null: it was just opened). `said` must be heard: an
 * order taken, a batch or a profile draft ended. An `arrival` is one of many, and the next one says as much.
 */
export function newsOf(before: CastDraft | null, after: CastDraft): { said: string | null; arrival: string | null } {
  const was = new Map((before ? newsBatches(before) : []).map((b) => [b.id, b]));
  const said = profileNews(before, after);
  let arrival: string | null = null;
  for (const now of newsBatches(after)) {
    const old = was.get(now.id);
    const ended = !now.pending && (old ? old.pending : !!before);
    if (ended) said.push(settledNews(now));
    else if (!old && now.pending) said.push(`Generating ${plural(now.tiles.length, now.noun)}.`);
    else if (old) {
      const wasDone = new Set(old.tiles.filter((t) => t.state === 'done').map((t) => t.id));
      const came = now.tiles.filter((t) => t.state === 'done' && !wasDone.has(t.id)).pop();
      if (came) arrival = `${came.name} ready — ${countOf(now.tiles, 'done')} of ${now.tiles.length}.`;
    }
  }
  return { said: said.join(' ') || null, arrival };
}
