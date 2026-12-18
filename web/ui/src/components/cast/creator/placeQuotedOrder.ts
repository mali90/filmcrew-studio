// The first batch on /cast/new, where no draft existed when its price was shown: re-quote on the
// draft just created. Both the draft and its quote must still describe the purchase the button showed.
import type { CastBatchBody, CastDraft, CastEstimate, CastOrderResult } from '../../../../../shared/api-types';
import { providerOf, type CustomImageModel } from '../../../../../shared/image-models';
import { api } from '../../../api/client';
import { newClientToken } from '../../../lib/client-token';
import { inDoubt, isUnpriced, sendOrder, type Clicked, type ShownPrice } from './orders';

/** The model, endpoints and price shown on the button. Only the model id goes into the draft request. */
export interface FirstOffer { model: string; custom?: CustomImageModel | null; shown: ShownPrice }

export type QuotedOrder =
  | { changed: null; estimate: CastEstimate; result: CastOrderResult }
  | { changed: 'price' | 'order'; estimate: CastEstimate };

/** The page added its figure up from per-image prices, so it may carry float dust; rates have four decimals. */
const SAME_USD = 1e-6;

const isShownPrice = (shown: ShownPrice, estimate: CastEstimate): boolean => {
  if (shown.unknown || isUnpriced(estimate)) return shown.unknown && isUnpriced(estimate);
  return shown.usd != null && Math.abs(shown.usd - estimate.estUsd!) < SAME_USD;
};

/** Throws what the server said when it will not price or take the order (see orders.ts isRefusal). */
export async function placeQuotedOrder({ draft, body, order, onSend }: {
  draft: CastDraft;
  body: CastBatchBody;
  order: FirstOffer;
  /** Called with the order as it leaves. An error before that is only about the price: nothing can have been bought. */
  onSend?: (click: Clicked) => void;
}): Promise<QuotedOrder> {
  const { model, custom, shown } = order;
  const { id: draftId, custom: held } = draft;
  const estimate = await api.estimateCastBatch(draftId, body);
  // The server took a snapshot at creation, possibly after a settings change. Two unknown prices
  // do not establish that the endpoint is the same. The revision binds the quote to that snapshot.
  const provider = providerOf(model);
  const sameTarget = model.startsWith('custom@')
    ? custom && held && held.provider === provider && held.family === custom.family && held.t2i === custom.t2i && held.edit === custom.edit
    : !custom && !held;
  if (!sameTarget || draft.model !== model || estimate.model !== model || estimate.provider !== provider || estimate.updatedAt !== draft.updatedAt) {
    return { changed: 'order', estimate };
  }
  if (!isShownPrice(shown, estimate)) return { changed: 'price', estimate };
  // The draft can be open elsewhere even before this tab has navigated to it. Its own button checks
  // what became of other orders before sending anything. Never buy on top of one here.
  const { same, revision, others } = inDoubt(draftId, estimate.quote, draft.batches);
  if (others.length) return { changed: 'order', estimate };
  const click = { body, shown, quote: estimate.quote, expectUpdatedAt: revision ?? estimate.updatedAt, token: same ?? newClientToken() };
  onSend?.(click);
  return { changed: null, estimate, result: await sendOrder(draftId, click) };
}
