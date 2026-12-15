// What the creator's parts say and do alike, in one place, so that none of them drifts from the others: the
// words for a request that failed, how long a free save waits before it is sent again, and how a text link
// and a card look.
import { ApiClientError } from '../../../api/client';

/** Why a request failed, without the server's advice: for a sentence that gives its own. */
export const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
/** The same with the advice: all there is to tell the person. */
export const wordsOf = (e: unknown): string => (e instanceof ApiClientError ? `${e.message} — ${e.hint}` : messageOf(e));

const RETRY_MS = [2_000, 5_000, 15_000, 30_000];
/** How long to wait before a save that got no answer is sent again, after this many (1 or more) in a row.
 *  Only for saves that are free and say "this is the value now": an order is never sent again by itself. */
export const retryDelay = (failures: number): number => RETRY_MS[Math.min(failures, RETRY_MS.length) - 1]!;

export const TEXT_LINK = 'text-label text-accent transition-colors duration-[120ms] hover:text-accent-hover';
export const CARD = 'rounded-r3 border border-line bg-surface-1 p-4';
