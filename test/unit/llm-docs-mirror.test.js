// The planner-model catalog lives in src/lib/models.js; .env.example and docs/PROVIDERS.md mirror its
// seeds by hand (the catalog's header says so). This pins that mirror, so the next model refresh
// cannot leave the docs recommending ids the picker no longer offers — and pins the new LLM knobs'
// documentation, because the defaults they describe changed meaning (temperature is now sent only
// when set; the output budget is per provider; the HTTP deadline is 290 s, capped at 295 s, and a
// request that hits it is not retried).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
// models.js has zero imports, so a static import cannot drag config.js (or a real .env) in.
const { MODELS } = await import('../../src/lib/models.js');

const envExample = read('.env.example');
const providersDoc = read('docs/PROVIDERS.md');

test('.env.example and docs/PROVIDERS.md name every provider default from the catalog', () => {
  const defaults = Object.values(MODELS).map((c) => c.default).filter(Boolean);
  assert.ok(defaults.length >= 3, 'claude, openai and gemini each have a default');
  for (const id of defaults) {
    assert.ok(envExample.includes(id), `.env.example names the ${id} default`);
    assert.ok(providersDoc.includes(id), `docs/PROVIDERS.md names the ${id} default`);
  }
});

test('docs/PROVIDERS.md names the curated Claude and Gemini alternatives and the Copilot dotted ids', () => {
  for (const { id } of MODELS.claude.options) assert.ok(providersDoc.includes(id), `docs/PROVIDERS.md names ${id}`);
  assert.ok(providersDoc.includes('claude-sonnet-5.5'), 'the Copilot example uses a dotted CLI id');
  for (const { id } of MODELS.gemini.options) assert.ok(providersDoc.includes(id), `docs/PROVIDERS.md names ${id}`);
  assert.match(providersDoc, /^LLM_MODEL=gemini-4-hydrogen\b/m, 'the lowest-cost recipe pins the lower-priced current Gemini id');
});

test('neither file still recommends a retired planner id', () => {
  // Ids the previous catalog/docs recommended. Users who still type them into "Custom…" keep working
  // (every API accepts the parameters being absent) — the docs just stop recommending them.
  const retired = ['claude-opus-4-8', 'claude-sonnet-4-6', 'claude-sonnet-4.5', 'gpt-5.1', 'gpt-5-mini', 'gemini-2.5-pro', 'gemini-2.5-flash'];
  for (const id of retired) {
    assert.ok(!envExample.includes(id), `.env.example still recommends retired id ${id}`);
    assert.ok(!providersDoc.includes(id), `docs/PROVIDERS.md still recommends retired id ${id}`);
  }
});

test('.env.example: LLM_MODEL ships blank (= provider default); provider/transport seed unchanged', () => {
  // web/server/test/integration/setup-validate.test.js depends on the fresh-install seed staying
  // claude over the CLI with every key blank.
  assert.match(envExample, /^LLM_PROVIDER=claude[ \t]*$/m);
  assert.match(envExample, /^LLM_TRANSPORT=cli[ \t]*$/m);
  assert.match(envExample, /^LLM_MODEL=[ \t]*(#.*)?$/m, 'LLM_MODEL= is blank so the provider default applies');
});

test('.env.example documents LLM_MAX_TOKENS, LLM_TEMPERATURE and LLM_TIMEOUT_MS — commented out, never set', () => {
  assert.match(envExample, /^#[ \t]*LLM_MAX_TOKENS=/m, 'LLM_MAX_TOKENS is documented, commented out');
  assert.match(envExample, /^#[ \t]*LLM_TEMPERATURE=/m, 'LLM_TEMPERATURE is documented, commented out');
  assert.match(envExample, /^#[ \t]*LLM_TIMEOUT_MS=290000\b/m, 'LLM_TIMEOUT_MS is documented with its 290 s default');
  // Current Claude and GPT-6 models answer HTTP 400 to a temperature; a seeded value would break them.
  assert.ok(!/^LLM_TEMPERATURE=/m.test(envExample), 'temperature is never set by default');
  assert.ok(!/^LLM_MAX_TOKENS=/m.test(envExample), 'the budget is never pinned by default (per-provider default applies)');
  // The example ships LLM_TRANSPORT=cli, where none of the three is passed on: the file must not let
  // a reader take LLM_MAX_TOKENS for a spending cap on a CLI planner.
  assert.match(envExample, /^LLM_TRANSPORT=cli$/m, 'precondition: the example selects the CLI transport');
  assert.match(envExample, /apply to LLM_TRANSPORT=api ONLY/, 'the knobs are scoped to the API transport');
  assert.match(envExample, /does\s+#?\s*NOT cap what a CLI planner spends/, 'says the cap does not bind a CLI');
  // The per-provider budget defaults are stated next to the knob, so a user raising it knows the base.
  for (const n of ['16000', '25000', '32768']) assert.ok(envExample.includes(n), `.env.example states the ${n} budget default`);
});

// The deadline moved from 600 s to 290 s (capped at 295 s) because Node's fetch stops waiting at
// 300 s; every place that states it must say the same, and none may still promise 600 s.
// (The constants themselves are pinned in llm-adapters.test.js; this file stays free of llm.js, whose
// config.js import would read a real .env.)
test('.env.example, docs/PROVIDERS.md and the CHANGELOG agree on the LLM deadline: 290 s default, 295 s cap, no retry', () => {
  const changelog = read('CHANGELOG.md');
  const entry = changelog.slice(changelog.indexOf('## 1.5.1'), changelog.indexOf('## 1.5.0'));
  assert.ok(entry.startsWith('## 1.5.1 — 2026-12-12'), 'the 1.5.1 entry is dated 2026-12-12');
  for (const [name, text] of [['.env.example', envExample], ['docs/PROVIDERS.md', providersDoc], ['CHANGELOG 1.5.1', entry]]) {
    assert.match(text, /\b290000\b|\b290 s\b/, `${name} states the 290 s default`);
    assert.match(text, /\b295000\b|\b295 s\b/, `${name} states the 295 s cap`);
    assert.match(text, /300 s/, `${name} says why (Node's fetch gives up at 300 s)`);
    assert.match(text, /not retried/i, `${name} says a request that runs out of time is not retried`);
    assert.doesNotMatch(text, /\b600000\b|\b600 s\b/, `${name} no longer promises 600 s`);
  }
  // the CHANGELOG names the new typed reasons
  for (const reason of ['timeout', 'interrupted', 'malformed', 'unreachable', 'context', 'stopped', 'config']) assert.match(entry, new RegExp(`\`${reason}\``), `names err.reason ${reason}`);
});
