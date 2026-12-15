// The first batch on /cast/new, where no draft existed when its price was shown: re-quote on the
// draft just created, and buy ONLY when that quote is the price the button showed. Otherwise nothing
// is bought and the new estimate comes back for the button to show first.
import type { CastBatchBody, CastEstimate, CastOrderResult } from '../../../../../shared/api-types';
import { api } from '../../../api/client';
import { newClientToken } from '../../../lib/client-token';
import { isUnpriced, sendOrder, unansweredKey, type Clicked } from './orders';

/** The price the button showed when it was clicked (`unknown` = it said "rate not on file"). */
export interface ShownPrice { usd: number | null; unknown: boolean }

export type QuotedOrder =
  | { priceChanged: false; estimate: CastEstimate; result: CastOrderResult }
  | { priceChanged: true; estimate: CastEstimate };

/** The page added its figure up from per-image prices, so it may carry float dust; rates have four decimals. */
const SAME_USD = 1e-6;

const isShownPrice = (shown: ShownPrice, estimate: CastEstimate): boolean => {
  if (shown.unknown || isUnpriced(estimate)) return shown.unknown && isUnpriced(estimate);
  return shown.usd != null && Math.abs(shown.usd - estimate.estUsd!) < SAME_USD;
};

/** Throws what the server said when it will not price or take the order (see orders.ts isRefusal). */
export async function placeQuotedOrder({ draftId, body, shown, onSend }: {
  draftId: string;
  body: CastBatchBody;
  shown: ShownPrice;
  /** Called with the order as it leaves. An error before that is only about the price: nothing can have been bought. */
  onSend?: (click: Clicked) => void;
}): Promise<QuotedOrder> {
  const estimate = await api.estimateCastBatch(draftId, body);
  if (!isShownPrice(shown, estimate)) return { priceChanged: true, estimate };
  const click = { body, quote: estimate.quote, token: unansweredKey(draftId, estimate.quote) ?? newClientToken() };
  onSend?.(click);
  return { priceChanged: false, estimate, result: await sendOrder(draftId, click) };
}
