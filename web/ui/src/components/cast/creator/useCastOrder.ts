// The ONE hook every paid button on a draft uses (the first click on /cast/new has no draft to quote yet:
// first-batch.ts): quote (the server's own estimate) → button → order with that quote. A click buys
// exactly what the button showed at the price it showed, at most once:
//   · only the free estimate leaves before a click, and while a price is being read (or read again)
//     there is none to show — Button waits, so nothing can be bought at an outdated figure;
//   · one click is one order with one token, and the second half of a double click is no click, whichever
//     button it lands on (orders.ts). Nothing is ever re-sent by itself: after an answer that settles
//     nothing, retry() repeats the very same click, key and all, which cannot buy twice — whatever any
//     other button has ordered, or settled, meanwhile;
//   · an order nobody answered for is answered once the draft holds a batch with its key. The page then says
//     so instead of offering to repeat it, and the next click is an order of its own.
import { useRef, useState, useSyncExternalStore } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { CastBatch, CastBatchBody, CastEstimate, CastOrderResult } from '../../../../../shared/api-types';
import { api, type ApiClientError } from '../../../api/client';
import { newClientToken } from '../../../lib/client-token';
import { messageOf } from './common';
import { hasLanded, holdOrders, isHeld, isRefusal, isUnpriced, sendOrder, unansweredKey, watchHolds, type Clicked } from './orders';

/** What the last order had to tell the person. `kind` picks the copy; `message` is the server's words. */
export interface CastOrderNotice {
  /** 409: the plan changed since the price was shown — nothing was bought; the new price is loading. (The same
   *  behind the first-paid question, where nothing was even sent: PaidOrder.) */
  kind: 'price-changed'
    /** Any other 4xx: refused, nothing was bought. */
    | 'rejected'
    /** Network error, 5xx or no answer: it MAY have been accepted. retry() re-sends the same order. */
    | 'unconfirmed'
    /** An unconfirmed order HAD been accepted: the draft holds it, or this click repeated it and bought
     *  nothing more. */
    | 'already-placed';
  message: string;
  hint?: string;
  /** 'unconfirmed' only: the click nobody answered for, which is what retry() repeats. */
  click?: Clicked;
}

export interface UseCastOrderInput {
  draftId: string | undefined;
  /** The batch to price and buy; null = nothing to order (no request). */
  body: CastBatchBody | null;
  /** Price only while the button is on screen — nothing is priced in the background. */
  enabled: boolean;
  /** The draft's updatedAt: a changed draft is a new plan, so it is a new quote. */
  updatedAt?: string;
  /** The batches the draft on screen holds: they say which orders have landed. */
  batches?: readonly CastBatch[];
  /** What the click that led here came to (first-batch.ts): said until this button has something to say. */
  landing?: CastOrderNotice | null;
}

export interface UseCastOrder {
  /** Button's costUsd: null while the price is loading or being re-read (the button waits). */
  costUsd: number | null;
  costUnknown: boolean;
  perImage: (number | null)[];
  /** The estimate behind the price on the button; undefined whenever there is no current one. */
  estimate: CastEstimate | undefined;
  /** Why there is no price: the server will not price this body (a 400, or the 409 of a third pending
   *  batch), or it could not be asked. Never a price. */
  refusal: string | null;
  /** The click. Resolves to the placed batch, or to null when nothing was confirmed (see `notice`). */
  order: () => Promise<CastOrderResult | null>;
  /** Re-send the SAME click (same clientToken) after an unconfirmed answer. */
  retry: () => Promise<CastOrderResult | null>;
  /** An order is out — or a paid click was made on this draft so lately that the next could be its second half. */
  ordering: boolean;
  notice: CastOrderNotice | null;
}

/** How soon to ask for a price again when the question got no answer (asking is free). */
const REASK_MS = 5_000;

const rejected = (e: ApiClientError): CastOrderNotice => ({ kind: 'rejected', message: e.message, hint: e.hint });
const priceChanged = (e: ApiClientError): CastOrderNotice => (
  { kind: 'price-changed', message: 'The order changed since the price was shown — nothing was bought.', hint: e.message });
const unconfirmed = (e: unknown, click: Clicked): CastOrderNotice => ({
  kind: 'unconfirmed',
  message: `No clear answer came back (${messageOf(e)}) — the order may have been accepted.`,
  hint: 'Retry sends the same order again: if the first one arrived, nothing is bought twice.',
  click,
});
/** What an order sent without this hook (first-batch.ts) has to say about the error it ended in. */
export const noticeOf = (e: unknown, click: Clicked): CastOrderNotice => (!isRefusal(e) ? unconfirmed(e, click) : e.status === 409 ? priceChanged(e) : rejected(e));
const ALREADY_PLACED: CastOrderNotice = {
  kind: 'already-placed', message: 'Your earlier order had gone through after all — this click bought nothing more.',
};
const wentThrough = ({ body }: Clicked): CastOrderNotice => ({
  kind: 'already-placed', message: `Your order had gone through after all — ${body.kind === 'views' ? 'its views are on the Views' : 'its looks are on the Look'} step.`,
});

export function useCastOrder({ draftId, body, enabled, updatedAt, batches = [], landing = null }: UseCastOrderInput): UseCastOrder {
  const qc = useQueryClient();
  const asking = enabled && !!draftId && !!body;
  // React Query hashes the body by value, whatever order its keys are in.
  const priceKey = ['cast-draft-estimate', draftId, body, updatedAt];
  const priceQ = useQuery({
    queryKey: priceKey,
    queryFn: () => api.estimateCastBatch(draftId!, body!),
    enabled: asking,
    staleTime: 0, // a button that comes back asks again: the price list may have moved meanwhile
    retry: (failures, e) => !isRefusal(e) && failures < 1, // a refusal is an answer
    refetchInterval: (q) => (q.state.error && !isRefusal(q.state.error) ? REASK_MS : false),
  });
  // `idle` and not just "has data": while a price is read again, the old one is no longer the price.
  const estimate = asking && priceQ.isSuccess && priceQ.fetchStatus === 'idle' ? priceQ.data : undefined;

  const held = useSyncExternalStore(watchHolds, () => isHeld(draftId));
  const [ordering, setOrdering] = useState(false);
  const [last, setNotice] = useState(landing);
  const notice = last?.click && hasLanded(batches, last.click.token) ? wentThrough(last.click) : last;
  const busy = useRef(false); // the guard itself: `ordering` is only seen by the next render

  /** `isRepeat`: the person meant a new order, but it is one nobody has answered for yet. */
  const send = async (clicked: Clicked, isRepeat: boolean): Promise<CastOrderResult | null> => {
    if (busy.current || !draftId || isHeld(draftId)) return null;
    busy.current = true;
    holdOrders(draftId, Date.now());
    setOrdering(true);
    setNotice(null);
    try {
      const result = await sendOrder(draftId, clicked);
      if (result.duplicate && isRepeat) setNotice(ALREADY_PLACED);
      return result;
    } catch (e) {
      if (!isRefusal(e)) {
        setNotice(unconfirmed(e, clicked));
      } else if (e.status !== 409) {
        setNotice(rejected(e));
      } else {
        // Every price on this draft is in doubt now. Reading them again starts before the notice is
        // shown and ends before the button opens, so the old figure is never on offer again.
        const repriced = qc.invalidateQueries({ queryKey: ['cast-draft-estimate', draftId] });
        setNotice(priceChanged(e));
        await repriced;
        // A 409 is also how a busy draft answers (a terminal command holds it). The same quote again
        // is the same order: nothing about it changed, so only the server's own words are true.
        if (qc.getQueryData<CastEstimate>(priceKey)?.quote === clicked.quote) setNotice(rejected(e));
      }
      return null;
    } finally {
      // Whatever came back, read the draft again: an order nobody confirmed shows up there if it
      // landed, and a refusal may mean this page was showing an older draft.
      void qc.invalidateQueries({ queryKey: ['cast-draft', draftId] });
      void qc.invalidateQueries({ queryKey: ['cast-drafts'] });
      busy.current = false;
      setOrdering(false);
    }
  };

  return {
    costUsd: estimate && !isUnpriced(estimate) ? estimate.estUsd : null,
    costUnknown: !!estimate && isUnpriced(estimate),
    perImage: estimate?.perImage ?? [],
    estimate,
    refusal: !asking || !priceQ.error ? null
      : isRefusal(priceQ.error) ? priceQ.error.message
        : `The price could not be read (${messageOf(priceQ.error)}) — asking again.`,
    // Only what is on the button right now can be bought: no current price, no order.
    order: async () => {
      if (!draftId || !estimate || !body) return null;
      const earlier = unansweredKey(draftId, estimate.quote, batches);
      return send({ body, quote: estimate.quote, token: earlier ?? newClientToken() }, !!earlier);
    },
    retry: async () => (last?.click ? send(last.click, false) : null),
    ordering: ordering || held,
    notice,
  };
}
