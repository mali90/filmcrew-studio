// The one place a paid cast order leaves the browser, for the two ways there are to place one: the
// button that priced it (useCastOrder) and the first batch, whose draft the click itself creates
// (placeQuotedOrder). What must never happen is buying the same order twice, so the double-submit keys and
// the double-click window are kept here and not in a component: both have to outlive the button that was
// clicked, and the keys a reload, too.
import type { CastBatch, CastBatchBody, CastDraft, CastEstimate, CastOrderResult } from '../../../../../shared/api-types';
import { api, ApiClientError } from '../../../api/client';
import { readUnanswered, writeUnanswered, type Unanswered } from './creator-storage';

/** The price on a paid button (`unknown` = it says "rate not on file"). */
export interface ShownPrice { usd: number | null; unknown: boolean }

/** An order as it was clicked: what it buys, its price, the quote and revision shown, and the key of that click.
 *  Sent again it is the same order, whatever else was ordered meanwhile: the server places one order per key. */
export interface Clicked { body: CastBatchBody; shown: ShownPrice; quote: string; expectUpdatedAt: string; token: string }

/**
 * Orders sent and not yet answered for certain, per draft: clientToken → quote and revision. The quote is the server's own
 * fingerprint of everything an order buys (draft, kind, prompt, images, model, price), so asking for the same
 * quote again is the same order and carries the same token, whichever button or page sends it. Another quote is
 * another purchase (a changed brief or count) — or the same one, after it landed: the quote of a view moves once
 * that view was ordered. So that one is not placed before it is known what became of these (lookUp).
 * The browser keeps them (creator-storage); the map stands in where it will not.
 */
const unanswered = new Map<string, Unanswered>();
const unansweredOn = (draftId: string): Unanswered => ({ ...unanswered.get(draftId), ...readUnanswered(draftId) });
const keep = (draftId: string, orders: Unanswered) => { unanswered.set(draftId, orders); writeUnanswered(draftId, orders); };
/** Drops the orders that are answered, and gives what is left. */
function settle(draftId: string, isAnswered: (token: string) => boolean): Unanswered {
  const open = Object.fromEntries(Object.entries(unansweredOn(draftId)).filter(([token]) => !isAnswered(token)));
  keep(draftId, open);
  return open;
}

type Placed = readonly Pick<CastBatch, 'clientToken'>[];
/** Did the order of this click land? The draft names the click behind each of its batches. */
export const hasLanded = (batches: Placed, token: string): boolean => batches.some((b) => b.clientToken === token);

/** What is in doubt on a draft when an order is clicked at `quote`: `same` is the key of an earlier send of this
 *  very order, and a click on it now is that order again; `others` are the keys of different ones. One that the draft
 *  holds by now (as far as it is on screen) is answered, and dropped here: a click after that is a new order.
 *  An explicit Retry always has its own key, even after a lookup settled it. Another key for the very same
 *  quote is then a DIFFERENT order, and needs checking like any other. */
export function inDoubt(draftId: string, quote: string, batches: Placed = [], retryToken?: string): { same: string | undefined; revision?: string; others: string[] } {
  const open = settle(draftId, (token) => hasLanded(batches, token));
  const same = retryToken ?? Object.entries(open).find(([, order]) =>
    (typeof order === 'string' ? order : order.quote) === quote)?.[0];
  const match = same ? open[same] : null;
  const revision = match && typeof match !== 'string' && match.quote === quote ? match.expectUpdatedAt : undefined;
  return { same, revision, others: Object.keys(open).filter((token) => token !== same) };
}

/**
 * What became of orders nobody answered for: the batch one of them bought, if any, and the draft it is on. Looking is
 * free, and it settles all of them: the server works on a draft one thing at a time, so it reads it only after any
 * order it was still placing, and one that is not there by then never arrived. Throws when the draft cannot be
 * read: nothing is known then, and they stay in doubt.
 */
export async function lookUp(draftId: string, tokens: readonly string[]): Promise<{ draft: CastDraft; landed: CastBatch | undefined }> {
  const { draft } = await api.castDraft(draftId);
  const landed = draft.batches.find((b) => tokens.includes(b.clientToken ?? ''));
  settle(draftId, (token) => tokens.includes(token));
  return { draft, landed };
}

/** The second click of a double click lands within this long of the first. The studio is on this
 *  machine and answers sooner than that, so waiting for the answer alone would let it buy again. */
export const DOUBLE_CLICK_MS = 500;

/**
 * The hold lasts through every lookup and the order's answer, and at least through the double-click
 * window. Per draft, not per button: the person can leave the step and come back to a fresh button
 * while the first one is still checking an earlier order.
 */
const inFlight = new Set<string>();
const heldUntil = new Map<string, number>();
const watchers = new Set<() => void>();
const tellWatchers = () => { for (const tell of watchers) tell(); };

/** Call with the moment of the click: on /cast/new the draft is only there some time after it.
 *  Release in finally, even if the button has unmounted. A competing click takes no hold. */
export function holdOrders(draftId: string, clickedAt: number): (() => void) | null {
  if (inFlight.has(draftId)) return null;
  inFlight.add(draftId);
  const until = clickedAt + DOUBLE_CLICK_MS;
  if (until > Date.now()) {
    heldUntil.set(draftId, until);
    setTimeout(() => {
      if (heldUntil.get(draftId) === until) heldUntil.delete(draftId); // else: held anew since
      tellWatchers();
    }, until - Date.now());
  }
  tellWatchers();
  return () => { inFlight.delete(draftId); tellWatchers(); };
}
export const isHeld = (draftId: string | undefined): boolean => !!draftId && (inFlight.has(draftId) || Date.now() < (heldUntil.get(draftId) ?? 0));
export const watchHolds = (tell: () => void) => { watchers.add(tell); return () => { watchers.delete(tell); }; };

/** The server said no, so nothing was bought. Anything else that went wrong — no connection, a 5xx, an
 *  answer cut short — may have happened after it took the order. */
export const isRefusal = (e: unknown): e is ApiClientError => e instanceof ApiClientError && e.status >= 400 && e.status < 500;

/** No rate on file. A missing total counts too: it must never reach a button as $0 or as "loading". */
export const isUnpriced = (estimate: CastEstimate): boolean => estimate.unknownPrice === true || estimate.estUsd == null;

/** …and as a button shows it; no estimate, no price. */
export const priceOf = (estimate: CastEstimate | undefined): ShownPrice => (
  { usd: estimate && !isUnpriced(estimate) ? estimate.estUsd : null, unknown: !!estimate && isUnpriced(estimate) });

/** A refusal of the second send is no answer about the first. In particular, do not treat
 *  its "nothing was sent" as a refusal of the purchase until the draft confirms that. */
export class RepeatRefusal extends Error {
  constructor(readonly refusal: ApiClientError) { super(`retry refused, HTTP ${refusal.status}`); }
}

/** PAID: one POST …/batches, for one click. Never repeats itself; throws what the server (or the lack
 *  of an answer) said. */
export async function sendOrder(draftId: string, { body, quote, expectUpdatedAt, token }: Clicked, retry = false): Promise<CastOrderResult> {
  const isRepeat = retry || token in unansweredOn(draftId);
  const remember = () => keep(draftId, { ...unansweredOn(draftId), [token]: { quote, expectUpdatedAt } });
  const forget = () => { settle(draftId, (t) => t === token); };
  remember();
  try {
    const result = await api.orderCastBatch(draftId, { ...body, quote, expectUpdatedAt, clientToken: token });
    if (!result?.batch) throw new Error('the answer was cut off');
    forget();
    return result;
  } catch (e) {
    // A refusal settles the send it answers, not an earlier one: a repeat can be turned away at the
    // door (a terminal command is holding the draft) before anyone looks whether the first arrived.
    if (isRefusal(e) && !isRepeat) forget(); else remember();
    if (isRefusal(e) && isRepeat) throw new RepeatRefusal(e);
    throw e;
  }
}
