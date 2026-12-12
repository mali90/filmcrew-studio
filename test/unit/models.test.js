// The shared model catalog + the config.js default-resolution fix (blank LLM_MODEL must resolve to the
// SELECTED provider's default, not always Claude's). The catalog also carries each provider's output
// budget: current models think, and thinking counts against that budget, so llm.js needs a per-provider
// default instead of one global number.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { neutralizeDotenv, withEnv } from '../helpers/env.js';

neutralizeDotenv();
const { MODELS, modelDefault, curatedFor } = await import('../../src/lib/models.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('modelDefault resolves per provider; unknown → Claude default', () => {
  assert.equal(modelDefault('claude'), 'claude-opus-5-5');
  assert.equal(modelDefault('openai'), 'gpt-6.2-sol');
  assert.equal(modelDefault('gemini'), 'gemini-4-neon');
  assert.equal(modelDefault('copilot'), ''); // Copilot rides its CLI's own default
  assert.equal(modelDefault('bogus'), 'claude-opus-5-5');
});

test('curatedFor returns default + options (empty shell for an unknown provider)', () => {
  const c = curatedFor('openai');
  assert.equal(c.default, 'gpt-6.2-sol');
  assert.ok(c.options.some((o) => o.id === 'gpt-6-luna'));
  // No budget on the unknown shell: llm.js owns the fallback, so this stays the plain empty shape.
  assert.deepEqual(curatedFor('bogus'), { default: '', options: [] });
});

test('the catalog is exactly the B.1 list — ids, hints and budgets (Copilot ids use dots)', () => {
  assert.deepEqual(MODELS, {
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
        // $1.50 / $7.50 per M tokens against Neon's $3 / $15 — priced, never "free" (see below).
        { id: 'gemini-4-hydrogen', hint: 'faster, half the price' },
        // Not "cheapest": Google lists it at $0.75 / $3.75 only through 2026-12-31, then at Hydrogen's
        // $1.50 / $7.50 — a price claim that would be wrong within weeks of shipping.
        { id: 'gemini-3.8-flash', hint: 'previous generation' },
      ],
    },
    copilot: {
      default: '',
      options: [
        { id: 'claude-opus-5.5', hint: 'via Copilot' },
        { id: 'claude-sonnet-5.5', hint: 'via Copilot' },
        { id: 'gpt-6.2-sol', hint: 'via Copilot' },
        { id: 'claude-haiku-5.5', hint: 'via Copilot' },
      ],
    },
  });
});

// The hints are shown next to a model the user is about to bill planning to. Every planning call bills
// LLM usage, so no hint may call a model "free" — not even by naming a vendor's free tier.
test('no catalog hint says "free"', () => {
  for (const [provider, c] of Object.entries(MODELS)) {
    for (const { id, hint } of c.options) assert.doesNotMatch(hint, /\bfree\b/i, `${provider}/${id}: "${hint}"`);
  }
});

test('no provider repeats its default among its own options (the picker\'s sentinel already shows it)', () => {
  for (const [provider, c] of Object.entries(MODELS)) {
    const ids = c.options.map((o) => o.id);
    assert.ok(!ids.includes(c.default), `${provider}: default "${c.default}" is listed again in options`);
    assert.equal(new Set(ids).size, ids.length, `${provider}: an option id is listed twice`);
  }
});

test('per-provider output budgets: maxTokens + probeMaxTokens for the HTTP providers, none for CLI-only Copilot', () => {
  const want = { claude: 16000, openai: 25000, gemini: 32768 };
  for (const [provider, maxTokens] of Object.entries(want)) {
    assert.equal(curatedFor(provider).maxTokens, maxTokens, `${provider} maxTokens`);
    assert.equal(curatedFor(provider).probeMaxTokens, 1024, `${provider} probeMaxTokens`);
  }
  assert.ok(!('maxTokens' in MODELS.copilot), 'copilot is CLI-only — it has no HTTP output budget');
  assert.ok(!('probeMaxTokens' in MODELS.copilot), 'copilot is CLI-only — it has no HTTP probe budget');
});

test('models.js has ZERO imports (config.js imports it, and llm.js imports both)', () => {
  const raw = read('src/lib/models.js');
  // strip comments first so prose like "imports config" can never trip the canary
  const src = raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
  assert.ok(!/^\s*import\s/m.test(src), 'no static import statements');
  assert.ok(!/^\s*export\s[^;]*\bfrom\s*['"]/m.test(src), 'no re-export-from (that is an import too)');
  assert.ok(!/\bimport\s*\(/.test(src), 'no dynamic import()');
  assert.ok(!/\brequire\s*\(/.test(src), 'no require()');
  assert.ok(!/process\s*\.\s*env/.test(src), 'config-free: the catalog never reads env');
  // The old header claimed the seeds tracked an init.js MODEL_DEFAULT that never existed.
  assert.ok(!raw.includes('MODEL_DEFAULT'), 'the header no longer cites the nonexistent MODEL_DEFAULT');
});

test('config.llm.model resolves the provider default when LLM_MODEL is blank', async () => {
  await withEnv({ LLM_PROVIDER: 'openai', LLM_MODEL: '' }, async () => {
    const cfg = (await import('../../config.js?models-openai-default')).default;
    assert.equal(cfg.llm.model, 'gpt-6.2-sol');
  });
});

test('config.llm.model honors an explicit LLM_MODEL over the default', async () => {
  await withEnv({ LLM_PROVIDER: 'openai', LLM_MODEL: 'gpt-6-luna' }, async () => {
    const cfg = (await import('../../config.js?models-openai-explicit')).default;
    assert.equal(cfg.llm.model, 'gpt-6-luna');
  });
});
