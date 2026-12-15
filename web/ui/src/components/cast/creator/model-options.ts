// The image models as the picker offers them, worked out from GET /api/cast/image-models: what each one
// costs where, why one cannot be picked, and which one steps in when the chosen one cannot run here.
// Every price and the Recommended flag are the server's; only the "Lowest price" claim is computed.
import type { CastImageModelsResponse } from '../../../../../shared/api-types';
import { imageModelLabel } from '../../../../../shared/image-models';
import { usdFine } from '../../../lib/format';

/** One model on one provider. */
export interface ModelOption {
  id: string;
  model: string;
  provider: string;
  label: string;
  providerLabel: string;
  prices: { square: number | null; portrait: number | null } | null;
  recommended: boolean;
  billedCost: boolean;
  available: boolean;
  /** Why it cannot be picked; null when it can. */
  reason: string | null;
}

const noKey = (providerLabel: string) => `No ${providerLabel} key — add one in Settings.`;

/** Every model the server lists — the person's own endpoint too, when their settings name one. */
export function modelOptions({ models, custom }: CastImageModelsResponse): ModelOption[] {
  const listed = models.map(({ id, model, provider, label, providerLabel, prices, recommended, billedCost, available }) => (
    { id, model, provider, label, providerLabel, prices, recommended, billedCost, available, reason: available ? null : noKey(providerLabel) }));
  const own = (custom?.models ?? []).map((m) => ({
    id: m.id, model: 'custom', provider: m.provider, label: custom!.ready ? imageModelLabel(m.id, custom) : 'Custom model',
    providerLabel: m.providerLabel, prices: m.prices, recommended: false, billedCost: false,
    available: custom!.ready && m.available,
    reason: !custom!.ready ? custom!.error ?? 'Its settings are incomplete.' : m.available ? null : noKey(m.providerLabel),
  }));
  return [...listed, ...own];
}

/**
 * The option that is cheaper than every other one that can be picked: less per square image (what a look
 * is) and no more per portrait. Nobody, when a badge would lie — two that print the same price, or fewer
 * than two with a price. An unpriced one is left out, never read as zero.
 */
export function lowestPriceId(options: ModelOption[]): string | null {
  const priced = options.flatMap(({ id, available, prices }) => (available && prices?.square != null && prices.portrait != null
    ? [{ id, square: prices.square, portrait: prices.portrait }] : []));
  if (priced.length < 2) return null;
  const same = (x: number, y: number) => usdFine(x) === usdFine(y); // as the rows print them
  return priced.find((a) => priced.every((b) => a === b
    || (a.square < b.square && !same(a.square, b.square) && (a.portrait <= b.portrait || same(a.portrait, b.portrait)))))?.id ?? null;
}

/**
 * What to switch to when the wanted model cannot run on this install, and the sentence that says so: the
 * same model at the other provider first, else the server's default, else whatever can run. Null when the
 * wanted one runs, or nothing does. (Somebody's own endpoint is one provider's: it is never tried at the other.)
 */
export function replacementFor(response: CastImageModelsResponse, wantedId: string): { to: ModelOption; said: string } | null {
  const options = modelOptions(response);
  const wanted = options.find((o) => o.id === wantedId);
  if (wanted?.available) return null;
  const usable = options.filter((o) => o.available);
  const elsewhere = wanted && wanted.model !== 'custom' ? usable.find((o) => o.model === wanted.model) : undefined;
  if (wanted && elsewhere) {
    return { to: elsewhere, said: `${wanted.label} needs a ${wanted.providerLabel} key — switched to ${elsewhere.label} on ${elsewhere.providerLabel}.` };
  }
  const to = usable.find((o) => o.id === response.default) ?? usable.find((o) => o.recommended) ?? usable[0];
  return to ? { to, said: `${wanted?.label ?? wantedId} isn't available right now — switched to ${to.label} on ${to.providerLabel}. Earlier looks are unaffected.` } : null;
}
