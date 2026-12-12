// The one place the curated per-provider model list lives — shared by the CLI wizard, config.js
// (default resolution), llm.js (output budgets) and the web app (served via /api/setup/models).
// Plain data, NO imports: it must be importable by config.js, and config.js is imported by llm.js,
// so this can't depend on either without a cycle. Adding/refreshing a model = one edit here;
// .env.example and docs/PROVIDERS.md mirror these seeds, so update them in the same change.
//
// `default` is the id used when LLM_MODEL is blank (blank = "use the provider default"), and it is
// never repeated in `options` (the picker already shows it as its own entry). Copilot's default is
// genuinely blank — it rides the CLI's own default model.
//
// `maxTokens` is the HTTP output budget used only when LLM_MAX_TOKENS is unset. Current models think,
// and the thinking counts against that budget, so a small global number would leave the answer cut
// off or empty. `probeMaxTokens` is the setup probe's budget (it only proves key + model id). Copilot
// has neither: it is CLI-only, and the CLI sets its own budget.
export const MODELS = {
  claude: {
    default: 'claude-opus-5-5',
    maxTokens: 16000,
    probeMaxTokens: 1024,
    options: [
      { id: 'claude-fable-5-2', hint: 'most capable' },
      { id: 'claude-sonnet-5-5', hint: 'faster, half the price' },
      { id: 'claude-haiku-5-5', hint: 'fastest, cheapest' },
    ],
  },
  openai: {
    default: 'gpt-6.2-sol',
    maxTokens: 25000,
    probeMaxTokens: 1024,
    options: [
      { id: 'gpt-6.2-astra', hint: 'most capable' },
      { id: 'gpt-6.1-terra', hint: 'fast' },
      { id: 'gpt-6-luna', hint: 'fastest, cheapest' },
    ],
  },
  gemini: {
    default: 'gemini-4-neon',
    maxTokens: 32768,
    probeMaxTokens: 1024,
    options: [
      { id: 'gemini-4-carbon', hint: 'most capable' },
      { id: 'gemini-4-hydrogen', hint: 'faster, half the price' },
      { id: 'gemini-3.8-flash', hint: 'previous generation' },
    ],
  },
  // The Copilot CLI spells its ids with dots, not dashes.
  copilot: {
    default: '',
    options: [
      { id: 'claude-opus-5.5', hint: 'via Copilot' },
      { id: 'claude-sonnet-5.5', hint: 'via Copilot' },
      { id: 'gpt-6.2-sol', hint: 'via Copilot' },
      { id: 'claude-haiku-5.5', hint: 'via Copilot' },
    ],
  },
};

/** The provider's default model id when LLM_MODEL is blank. Unknown provider → Claude's default. */
export const modelDefault = (provider) => MODELS[provider]?.default ?? MODELS.claude.default;

/** The curated `{ default, options }` for a provider (empty shell for an unknown one). */
export const curatedFor = (provider) => MODELS[provider] ?? { default: '', options: [] };

export default { MODELS, modelDefault, curatedFor };
