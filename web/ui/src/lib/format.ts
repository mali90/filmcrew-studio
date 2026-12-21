import type { CastTotals } from '../../../shared/api-types';

// Small shared formatters — every number the UI shows goes through these (tnum class handles the
// typography; these handle the words).
export const usd = (n: number | null | undefined) =>
  n == null ? '—' : `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** A price so small that cents would misstate it: three decimals below $0.10, usd() from there. So
 *  "4 looks × ≈ $0.053" visibly adds up to its tag, and a $0.007 voice mint does not read as a cent.
 *  Keep the ledger's precision when even three decimals would turn a charge into zero. */
export const usdFine = (n: number | null | undefined) =>
  n == null || Number(n.toFixed(3)) >= 0.1
    ? usd(n)
    : `$${n.toLocaleString('en-US', { minimumFractionDigits: 3, maximumFractionDigits: n > 0 && n < 0.0005 ? 8 : 3 })}`;

export const seconds = (s: number | null | undefined) => (s == null ? 'auto' : `${s}s`);

/** What a run has spent so far. A ledger only sums to a figure when every money line HAS one: a line
 *  flagged `unpriced` billed at a rate nobody published, so the sum is a floor and says so rather
 *  than letting an unknown round down to a confident "$0.00". (estUsd null with no flag is a step
 *  that genuinely cost nothing, like a local assemble.) */
export const spendLabel = (ledger: { estUsd?: number | null; unpriced?: boolean }[]) => {
  const total = ledger.reduce((sum, e) => sum + (e.estUsd ?? 0), 0);
  if (!ledger.some((e) => e.unpriced)) return usd(total);
  return total > 0 ? `${usd(total)} + unpriced work` : 'not on file';
};

// Match the image receipt on its tile when a positive subtotal would read as $0.00.
const castUsd = (n: number) => (n > 0 && n < 0.005 ? usdFine(n) : usd(n));

/** What a cast draft has spent so far. Receipts and estimates are said apart, and images sent at a
 *  price nobody published are named beside them: the sum is then a floor, never a confident figure. */
export const castSpendLabel = (totals: CastTotals | null | undefined) => {
  if (!totals) return 'nothing yet';
  const { billedUsd, estUsd, unpriced, submits } = totals;
  const parts: string[] = [];
  if (billedUsd > 0) parts.push(`${castUsd(billedUsd)}${estUsd > 0 ? ' billed' : ''}`);
  if (estUsd > 0) parts.push(`≈ ${castUsd(estUsd)}${billedUsd > 0 ? ' est.' : ''}`);
  if (unpriced) parts.push('unpriced images');
  if (parts.length) return parts.join(' + ');
  return submits ? usd(0) : 'nothing yet'; // sent and known to be $0, or never sent at all
};

/** How much of castSpendLabel's sum stands for refused and unconfirmed images, which may or may not have been
 *  charged. The sum has it already (ledgerTotals), so it is worded as a part of it. Null when nothing is in doubt:
 *  a refused image whose receipt arrived is not. */
export const mayHaveBilledLabel = (totals: CastTotals | null | undefined) => {
  if (!totals) return null;
  const { mayHaveBilledUsd, unpriced, counts: { refused, unconfirmed } } = totals;
  const why = [refused ? `${refused} refused` : '', unconfirmed ? `${unconfirmed} unconfirmed` : ''].filter(Boolean).join(', ');
  if (!why || (!mayHaveBilledUsd && !unpriced)) return null;
  if (!mayHaveBilledUsd) return `part of that, rate not on file — ${why}`;
  return `≈ ${castUsd(mayHaveBilledUsd)} of that${unpriced ? ', unpriced images not counted' : ''} — ${why}`;
};

export const elapsed = (ms: number | null | undefined) => {
  if (ms == null) return '';
  const total = Math.floor(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m ? `${m}:${String(s).padStart(2, '0')}` : `0:${String(s).padStart(2, '0')}`;
};

export const bytes = (n: number | null | undefined) => {
  if (n == null) return '—';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB'];
  let v = n / 1024;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) { v /= 1024; u++; }
  return `${v >= 10 ? Math.round(v) : v.toFixed(1)} ${units[u]}`;
};

export const timeAgo = (iso: string | null | undefined, now = Date.now()) => {
  if (!iso) return '';
  const diff = Math.max(0, now - new Date(iso).getTime());
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return days < 7 ? `${days}d ago` : new Date(iso).toLocaleDateString();
};

export const statusLabel: Record<string, string> = {
  planning: 'Planning',
  'plan-ready': 'Plan ready',
  rendering: 'Rendering',
  attention: 'Needs attention',
  review: 'Needs review',
  complete: 'Complete',
};
