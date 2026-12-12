// Typed facade over the planner-model catalog (src/lib/models.js) for the browser bundle — the same
// arrangement as render-models.ts: the catalog is plain ESM with ZERO imports and no env reads, so
// importing it drags neither config.js nor node builtins into the bundle, and the UI never restates
// one of its numbers. The model LIST still comes from /api/setup/models (it merges the live list).
import { MODELS } from '../../src/lib/models.js';

const CATALOG = MODELS as Record<string, { probeMaxTokens?: number }>;

/** The output-token ceiling of one "Validate" key check for a provider; null when it has no HTTP
 *  check (Copilot is CLI-only, and a CLI sets its own budget). */
export function probeMaxTokensFor(provider: string): number | null {
  return Object.hasOwn(CATALOG, provider) ? CATALOG[provider].probeMaxTokens ?? null : null;
}

/** What validating an LLM API key costs, said before the click: it is a real, billed request. */
export function llmKeyCheckNote(providerName: string, provider: string): string {
  const cap = probeMaxTokensFor(provider);
  return `Validate sends one short request to ${providerName}${cap ? ` (up to ${cap.toLocaleString('en-US')} output tokens)` : ''}, billed at its rates.`;
}
