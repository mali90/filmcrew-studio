// The image models as the picker offers them, worked out from GET /api/cast/image-models: what each one
// costs where, why one cannot be picked, and which one steps in when the chosen one cannot run here.
// Every price and the Recommended flag are the server's; only the "Lowest price" claim is computed.
import type { CastDraft, CastImageModelsResponse } from '../../../../../shared/api-types';
import { IMAGE_PROVIDERS, IMAGE_PROVIDER_LABELS, imageModelLabel } from '../../../../../shared/image-models';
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

/** Only the active choice uses the draft's saved endpoint. New picks use the current settings. */
export function modelOptions({ models, custom, keys }: CastImageModelsResponse, active?: Pick<CastDraft, 'model' | 'custom'> | null, mode: 'looks' | 'edit' = 'looks'): ModelOption[] {
  const listed = models.map(({ id, model, provider, label, providerLabel, prices, editPrices, recommended, billedCost, available }) => ({
    id, model, provider, label, providerLabel, prices: mode === 'edit' ? editPrices ?? prices : prices,
    recommended, billedCost, available, reason: available ? null : noKey(providerLabel),
  }));
  const own = (custom?.models ?? []).map((m) => ({
    id: m.id, model: 'custom', provider: m.provider, label: custom!.ready ? imageModelLabel(m.id, custom) : 'Custom model',
    providerLabel: m.providerLabel, prices: m.prices, recommended: false, billedCost: false,
    available: custom!.ready && m.available,
    reason: !custom!.ready ? custom!.error ?? 'Its settings are incomplete.' : m.available ? null : noKey(m.providerLabel),
  }));
  if (!active?.custom) return [...listed, ...own];
  const saved = active.custom;
  const provider = IMAGE_PROVIDERS.find((p) => p === saved.provider && active.model === `custom@${p}`);
  if (!provider) return [...listed, ...own];
  const providerLabel = IMAGE_PROVIDER_LABELS[provider];
  const held: ModelOption = {
    id: active.model, model: 'custom', provider, label: 'Custom model', providerLabel, prices: null,
    recommended: false, billedCost: false, available: keys[provider], reason: keys[provider] ? null : noKey(providerLabel),
  };
  try { held.label = imageModelLabel(active.model, saved); }
  catch { held.available = false; held.reason = 'The saved custom model is incomplete.'; }
  return [...listed, ...own.filter((m) => m.id !== held.id), held];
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
export function replacementFor(response: CastImageModelsResponse, wantedId: string, options = modelOptions(response)): { to: ModelOption; said: string } | null {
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
