// The one place a paid cast order leaves the browser, for the two ways there are to place one: the
// button that priced it (useCastOrder) and the first batch, whose draft the click itself creates
// (placeQuotedOrder). What must never happen is buying the same order twice, so the double-submit keys and
// the double-click window are kept here and not in a component: both have to outlive the button that was
// clicked, and the keys a reload, too.
import type { CastBatch, CastBatchBody, CastEstimate, CastOrderResult } from '../../../../../shared/api-types';
import { api, ApiClientError } from '../../../api/client';
import { readUnanswered, writeUnanswered, type Unanswered } from './creator-storage';

/** An order as it was clicked: what it buys, the quote it was shown at, and the key of that click. Sent again
 *  it is the same order, whatever else was ordered meanwhile: the server places one order per key. */
export interface Clicked { body: CastBatchBody; quote: string; token: string }

/**
 * Orders sent and not yet answered for certain, per draft: clientToken → quote. The quote is the server's own
 * fingerprint of everything an order buys (draft, kind, prompt, images, model, price), so one quote is
 * one purchase — asking for it again is the same order and carries the same token, whichever button
 * or page sends it, while a changed brief or count is a different purchase with a token of its own.
 * The browser keeps them (creator-storage); the map stands in where it will not.
 */
const unanswered = new Map<string, Unanswered>();
const unansweredOn = (draftId: string): Unanswered => ({ ...unanswered.get(draftId), ...readUnanswered(draftId) });
const keep = (draftId: string, orders: Unanswered) => { unanswered.set(draftId, orders); writeUnanswered(draftId, orders); };

type Placed = readonly Pick<CastBatch, 'clientToken'>[];
/** Did the order of this click land? The draft names the click behind each of its batches. */
export const hasLanded = (batches: Placed, token: string): boolean => batches.some((b) => b.clientToken === token);

/** The key of an earlier send of this order that nobody has answered for: a click on it now is that order
 *  again. One that the draft holds by now is answered, and dropped here: a click after that is a new order. */
export function unansweredKey(draftId: string, quote: string, batches: Placed = []): string | undefined {
  const open = Object.fromEntries(Object.entries(unansweredOn(draftId)).filter(([token]) => !hasLanded(batches, token)));
  keep(draftId, open);
  return Object.keys(open).find((token) => open[token] === quote);
}

/** The second click of a double click lands within this long of the first. The studio is on this
 *  machine and answers sooner than that, so waiting for the answer alone would let it buy again. */
export const DOUBLE_CLICK_MS = 500;

/**
 * Drafts a paid click was made on a moment ago, and until when (ms) none of their buttons buys again. Per
 * draft and not per button, because the first click can put ANOTHER paid button under the pointer: an order
 * on Describe opens the Look step, and a new batch moves what is below it.
 */
const heldUntil = new Map<string, number>();
const watchers = new Set<() => void>();
const tellWatchers = () => { for (const tell of watchers) tell(); };

/** Call with the moment of the click: on /cast/new the draft is only there some time after it. */
export function holdOrders(draftId: string, clickedAt: number): void {
  const until = clickedAt + DOUBLE_CLICK_MS;
  if (until <= Date.now()) return;
  heldUntil.set(draftId, until);
  tellWatchers();
  setTimeout(() => {
    if (heldUntil.get(draftId) === until) heldUntil.delete(draftId); // else: held anew since
    tellWatchers();
  }, until - Date.now());
}
export const isHeld = (draftId: string | undefined): boolean => !!draftId && Date.now() < (heldUntil.get(draftId) ?? 0);
export const watchHolds = (tell: () => void) => { watchers.add(tell); return () => { watchers.delete(tell); }; };

/** The server said no, so nothing was bought. Anything else that went wrong — no connection, a 5xx, an
 *  answer cut short — may have happened after it took the order. */
export const isRefusal = (e: unknown): e is ApiClientError => e instanceof ApiClientError && e.status >= 400 && e.status < 500;

/** No rate on file. A missing total counts too: it must never reach a button as $0 or as "loading". */
export const isUnpriced = (estimate: CastEstimate): boolean => estimate.unknownPrice === true || estimate.estUsd == null;

/** PAID: one POST …/batches, for one click. Never repeats itself; throws what the server (or the lack
 *  of an answer) said. */
export async function sendOrder(draftId: string, { body, quote, token }: Clicked): Promise<CastOrderResult> {
  const isRepeat = token in unansweredOn(draftId);
  const remember = () => keep(draftId, { ...unansweredOn(draftId), [token]: quote });
  const forget = () => { const { [token]: _answered, ...others } = unansweredOn(draftId); keep(draftId, others); };
  remember();
  try {
    const result = await api.orderCastBatch(draftId, { ...body, quote, clientToken: token });
    if (!result?.batch) throw new Error('the answer was cut off');
    forget();
    return result;
  } catch (e) {
    // A refusal settles the send it answers, not an earlier one: a repeat can be turned away at the
    // door (a terminal command is holding the draft) before anyone looks whether the first arrived.
    if (isRefusal(e) && !isRepeat) forget(); else remember();
    throw e;
  }
}
