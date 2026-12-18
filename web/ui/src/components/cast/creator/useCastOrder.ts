// The ONE hook every paid button on a draft uses (the first click on /cast/new has no draft to quote yet:
// first-batch.ts): quote (the server's own estimate) → button → order with that quote. A click buys
// exactly what the button showed at the price it showed, at most once:
//   · only the free estimate leaves before a click, and while a price is being read (or read again)
//     there is none to show — Button waits, so nothing can be bought at an outdated figure;
//   · nor is there one while the server prices another revision of the draft than the one on screen (another tab
//     changed the words or the model, or ordered these views): this page reads the draft again first;
//   · one click is one order with one token, and the second half of a double click is no click, whichever
//     button it lands on (orders.ts). Nothing is ever re-sent by itself: after an answer that settles
//     nothing, retry() repeats the very same click, key and all, which cannot buy twice — whatever any
//     other button has ordered, or settled, meanwhile;
//   · an order nobody answered for is answered once the draft holds a batch with its key. The page then says
//     so instead of offering to repeat it, and the next click is an order of its own;
//   · until then, a click on anything else first looks what became of it (orders.ts lookUp): one that had landed is
//     said, and nothing is bought on top of it unseen; only one that never arrived makes way for the new order.
import { useEffect, useState, useSyncExternalStore } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { CastBatch, CastBatchBody, CastBatchKind, CastEstimate, CastOrderResult } from '../../../../../shared/api-types';
import { api, type ApiClientError } from '../../../api/client';
import { newClientToken } from '../../../lib/client-token';
import { messageOf } from './common';
import { hasLanded, holdOrders, inDoubt, isHeld, isRefusal, lookUp, priceOf, RepeatRefusal, sendOrder, watchHolds, type Clicked } from './orders';

/** What the last order had to tell the person. `kind` picks the copy; `message` is the server's words. */
export interface CastOrderNotice {
  /** 409: the plan changed since the price was shown — nothing was bought; the new price is loading. (The same
   *  behind the first-paid question, where nothing was even sent: PaidOrder.) */
  kind: 'price-changed'
    /** Any other 4xx: refused, nothing was bought. Nor was it when an earlier order could not be looked up. */
    | 'rejected'
    /** Network error, 5xx or no answer: it MAY have been accepted. retry() re-sends the same order. */
    | 'unconfirmed'
    /** An unconfirmed order HAD been accepted: the draft holds it, or this click repeated it and bought
     *  nothing more. A click on something else that found it there bought nothing either. */
    | 'already-placed';
  message: string;
  hint?: string;
  /** The click nobody answered for, also kept if the check before Retry could not be made. */
  click?: Clicked;
}

export interface UseCastOrderInput {
  draftId: string | undefined;
  /** The batch to price and buy; null = nothing to order (no request). */
  body: CastBatchBody | null;
  /** Price only while the button is on screen — nothing is priced in the background. */
  enabled: boolean;
  /** The updatedAt of the draft on screen: only a price quoted on that revision is one, and a new one is a new quote. */
  updatedAt: string;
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

/** How soon to ask for a price again when the question got no answer, or one this page is behind (asking is free). */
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
const whereIts = (kind: CastBatchKind) => (kind === 'views' ? 'its views are on the Views step' : 'its looks are on the Look step');
const wentThrough = ({ body }: Clicked): CastOrderNotice => ({ kind: 'already-placed', message: `Your order had gone through after all — ${whereIts(body.kind)}.` });
const earlierWentThrough = ({ kind }: CastBatch): CastOrderNotice => ({
  kind: 'already-placed',
  message: `Your earlier order had gone through after all — ${whereIts(kind)}. Nothing more was bought: click again if you want this one, too.`,
});
const NO_NEW_ORDER = 'No new order was sent. An earlier order may already have gone through.';
const notLookedUp = (e: unknown): CastOrderNotice => ({
  kind: 'rejected', message: NO_NEW_ORDER, hint: `Couldn’t check the draft (${messageOf(e)}). Try again in a moment.`,
});
const STILL_MOVING: CastOrderNotice = {
  kind: 'rejected', message: NO_NEW_ORDER, hint: 'More orders are arriving. Check the draft and try again.',
};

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
    refetchInterval: ({ state: { data, error } }) => ((error ? !isRefusal(error) : !!data && data.updatedAt !== updatedAt) ? REASK_MS : false),
  });
  // `idle` and not just "has data": while a price is read again, the old one is no longer the price.
  const answer = asking && priceQ.isSuccess && priceQ.fetchStatus === 'idle' ? priceQ.data : undefined;
  // Priced on another revision, it is for words, a model or views that are not on screen. The draft is read again (once
  // per answer), and the revision that brings has a key, so a price, of its own.
  const isBehind = !!answer && answer.updatedAt !== updatedAt;
  useEffect(() => { if (isBehind) void qc.invalidateQueries({ queryKey: ['cast-draft', draftId] }); }, [isBehind, priceQ.dataUpdatedAt]);
  const estimate = isBehind ? undefined : answer;
  const shown = priceOf(estimate);

  const held = useSyncExternalStore(watchHolds, () => isHeld(draftId));
  const [last, setNotice] = useState(landing);
  const notice = last?.click && hasLanded(batches, last.click.token) ? wentThrough(last.click) : last;

  /** A new order waits until it is known what became of earlier ones. What there is to say instead of placing it,
   *  or null when none of them ever arrived. */
  const lookFirst = async (id: string, tokens: string[]): Promise<CastOrderNotice | null> => {
    try {
      const { draft, landed } = await lookUp(id, tokens);
      if (!landed) return null;
      qc.setQueryData(['cast-draft', id], { draft });
      return earlierWentThrough(landed);
    } catch (e) { return notLookedUp(e); }
  };

  /** A new click may turn out to be a repeat. Retry already has its token. Both must settle all OTHER
   *  unanswered orders before sending this one. */
  const send = async (order: Omit<Clicked, 'token'> & { token?: string }): Promise<CastOrderResult | null> => {
    if (!draftId || isHeld(draftId)) return null;
    const release = holdOrders(draftId, Date.now());
    if (!release) return null;
    let clicked: Clicked | undefined;
    let checked = false;
    setNotice(null);
    try {
      // Another tab can send an order during a lookup. Re-read the shared keys after each answer,
      // keeping any repeat's own key. If they keep moving, stop rather than chase them forever.
      let open = inDoubt(draftId, order.quote, batches, order.token);
      // A repeat after a reload may come from a renamed draft. The quote still
      // matches, but the original revision must also travel with its key.
      const original = (token: string): Clicked => ({
        ...order, token, expectUpdatedAt: order.token ? order.expectUpdatedAt : open.revision ?? order.expectUpdatedAt,
      });
      for (let reads = 0; open.others.length; reads += 1) {
        const instead = reads < 3 ? await lookFirst(draftId, open.others) : STILL_MOVING;
        if (instead) {
          // A same-quote button can be repeating an earlier click too. Keep that click's
          // exact price, request and revision while another key cannot be checked.
          const click = open.same && (notice?.click?.token === open.same ? notice.click : original(open.same));
          setNotice(instead.kind === 'rejected' && click ? { ...instead, click } : instead);
          return null;
        }
        open = inDoubt(draftId, order.quote, batches, open.same);
      }
      clicked = original(open.same ?? newClientToken());
      const result = await sendOrder(draftId, clicked, !!open.same);
      if (result.duplicate && open.same && !order.token) setNotice(ALREADY_PLACED);
      return result;
    } catch (error) {
      const e = error instanceof RepeatRefusal ? error.refusal : error;
      if (!clicked) {
        setNotice(notLookedUp(e));
      } else if (!isRefusal(e)) {
        setNotice(unconfirmed(e, clicked));
      } else {
        // Every price on this draft is in doubt after a 409. Start reading them again before
        // showing any notice, and finish before opening the button.
        const repriced = e.status === 409 ? qc.invalidateQueries({ queryKey: ['cast-draft-estimate', draftId] }) : null;
        if (error instanceof RepeatRefusal) {
          // The server can refuse a repeat before it sees the token. A failed read still
          // leaves the first order in doubt, with the very same Retry button.
          const result = await lookUp(draftId, [clicked.token]).catch(() => null);
          if (result) {
            checked = true;
            qc.setQueryData(['cast-draft', draftId], { draft: result.draft });
          }
          if (!result || result.landed) {
            setNotice(result ? wentThrough(clicked) : unconfirmed(error, clicked));
            await repriced;
            return null;
          }
        }
        if (!repriced) setNotice(rejected(e));
        else {
          setNotice(priceChanged(e));
          await repriced;
          // A busy draft can answer 409 too. If the revision AND quote held, the order didn't change.
          const fresh = qc.getQueryData<CastEstimate>(priceKey);
          if (fresh?.quote === clicked.quote && fresh.updatedAt === clicked.expectUpdatedAt) setNotice(rejected(e));
        }
      }
      return null;
    } finally {
      // Whatever came back, read the draft again: an order nobody confirmed shows up there if it
      // landed, and a refusal may mean this page was showing an older draft.
      if (!checked) void qc.invalidateQueries({ queryKey: ['cast-draft', draftId] });
      void qc.invalidateQueries({ queryKey: ['cast-drafts'] });
      release();
    }
  };

  return {
    costUsd: shown.usd,
    costUnknown: shown.unknown,
    perImage: estimate?.perImage ?? [],
    estimate,
    refusal: !asking || !priceQ.error ? null
      : isRefusal(priceQ.error) ? priceQ.error.message
        : `The price could not be read (${messageOf(priceQ.error)}) — asking again.`,
    // Only what is on the button right now can be bought: no current price, no order.
    order: async () => (estimate && body ? send({ body, shown, quote: estimate.quote, expectUpdatedAt: estimate.updatedAt }) : null),
    retry: async () => (notice?.click ? send(notice.click) : null),
    ordering: held,
    notice,
  };
}
