// The raw-HTTP LLM adapters' request builders and response readers — pure functions, pinned here per
// provider so a current-generation model and the wire agree without a single network call.
//
// Why each rule exists (vendor facts, 2026-12-11):
//   - Current Anthropic models answer HTTP 400 to `temperature`/`top_p`/`top_k`; GPT-6.x wants it
//     omitted; Gemini 4 ignores it (400 if out of range). So temperature rides the wire ONLY when a
//     caller set a real number — an explicit 0 included.
//   - Every current model thinks, and thinking counts against the output budget, so the budget is
//     per provider (models.js) unless LLM_MAX_TOKENS says otherwise; OpenAI's field is
//     `max_completion_tokens` (`max_tokens` is deprecated there).
//   - Replies can open with thinking blocks/parts, and can stop on a refusal, a block or the budget.
//     The reader keeps only answer text and turns each stop into a typed error (`err.reason`), so
//     the engine never parses half a JSON plan as if it were whole.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { neutralizeDotenv } from '../helpers/env.js';

// llm.js imports config.js, which reads .env at import — neutralize it before the dynamic import.
neutralizeDotenv();
process.env.LOG_LEVEL = 'error';
const config = (await import('../../config.js')).default; // the SAME instance llm.js holds
const { buildApiRequest, readApiCompletion, resolveLlmTimeoutMs, DEFAULT_LLM_TIMEOUT_MS, MAX_LLM_TIMEOUT_MS, isValidMaxTokens } = await import('../../src/lib/llm.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const HTTP = ['claude', 'openai', 'gemini'];
const MODEL = { claude: 'claude-opus-5-5', openai: 'gpt-6.2-sol', gemini: 'gemini-4-neon' };
const DEFAULT_BUDGET = { claude: 16000, openai: 25000, gemini: 32768 };
// A fake key with URL-special characters, so the Gemini encoding is exercised. Never printed below.
const KEY = 'fake-key/with+specials=';

const req = (provider, extra = {}) => buildApiRequest(provider, { model: MODEL[provider], system: 'SYS', prompt: 'PROMPT', apiKey: KEY, ...extra });
/** Where each provider keeps the two knobs this file is about. */
const budgetOf = (provider, body) => ({ claude: body.max_tokens, openai: body.max_completion_tokens, gemini: body.generationConfig?.maxOutputTokens })[provider];
const samplingHost = (provider, body) => (provider === 'gemini' ? body.generationConfig ?? {} : body);

/** Assert `fn` throws the typed error `{reason, provider}` (and return it for message checks). */
function throwsTyped(fn, reason, provider) {
  let caught;
  assert.throws(fn, (e) => {
    caught = e;
    assert.ok(e instanceof Error, 'a real Error');
    assert.equal(e.reason, reason, `err.reason (message: ${e.message})`);
    assert.equal(e.provider, provider, 'err.provider');
    return true;
  });
  return caught;
}

// ── buildApiRequest: url, headers, body ─────────────────────────────────────
test('claude: Messages API url, headers and body (no temperature unless set)', () => {
  const r = req('claude');
  assert.equal(r.url, 'https://api.anthropic.com/v1/messages');
  assert.deepEqual(r.headers, { 'x-api-key': KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' });
  assert.deepEqual(r.body, {
    model: 'claude-opus-5-5',
    max_tokens: 16000,
    system: 'SYS',
    messages: [{ role: 'user', content: 'PROMPT' }],
  });
});

test('openai: Chat Completions url, Bearer auth, max_completion_tokens (never max_tokens)', () => {
  const r = req('openai');
  assert.equal(r.url, 'https://api.openai.com/v1/chat/completions');
  assert.deepEqual(r.headers, { Authorization: `Bearer ${KEY}`, 'content-type': 'application/json' });
  assert.deepEqual(r.body, {
    model: 'gpt-6.2-sol',
    messages: [{ role: 'system', content: 'SYS' }, { role: 'user', content: 'PROMPT' }],
    max_completion_tokens: 25000,
  });
});

test('gemini: generateContent url carries the encoded model and the key ONLY in the query', () => {
  const r = req('gemini');
  const u = new URL(r.url);
  assert.equal(u.origin, 'https://generativelanguage.googleapis.com');
  assert.equal(u.pathname, '/v1beta/models/gemini-4-neon:generateContent');
  // assert.ok + a key-free message: a failing equality would print the (fake) key into CI logs
  assert.ok(u.searchParams.get('key') === KEY, 'the API key rides the ?key= query parameter, URL-encoded');
  assert.ok(r.url.includes(`key=${encodeURIComponent(KEY)}`), 'the key is percent-encoded in the URL');
  assert.ok(!JSON.stringify(r.headers).includes(KEY), 'the key is not repeated in a header');
  assert.ok(!JSON.stringify(r.body).includes(KEY), 'the key is never in the body');
  assert.deepEqual(r.headers, { 'content-type': 'application/json' });
  assert.deepEqual(r.body, {
    systemInstruction: { parts: [{ text: 'SYS' }] },
    contents: [{ role: 'user', parts: [{ text: 'PROMPT' }] }],
    generationConfig: { maxOutputTokens: 32768 },
  });
  const odd = buildApiRequest('gemini', { model: 'tuned/model x', prompt: 'p', apiKey: KEY });
  assert.ok(new URL(odd.url).pathname.endsWith(`/models/${encodeURIComponent('tuned/model x')}:generateContent`), 'the model id is URL-encoded in the path');
});

test('no system prompt → no system field / message / instruction', () => {
  for (const system of [undefined, '']) {
    assert.ok(!('system' in buildApiRequest('claude', { model: MODEL.claude, system, prompt: 'P', apiKey: KEY }).body), 'claude');
    assert.deepEqual(buildApiRequest('openai', { model: MODEL.openai, system, prompt: 'P', apiKey: KEY }).body.messages, [{ role: 'user', content: 'P' }], 'openai');
    assert.ok(!('systemInstruction' in buildApiRequest('gemini', { model: MODEL.gemini, system, prompt: 'P', apiKey: KEY }).body), 'gemini');
  }
});

test('the body is plain JSON data (the caller JSON.stringify()s it; nothing is lost in transit)', () => {
  for (const provider of HTTP) {
    const { body } = req(provider, { temperature: 0.2, maxTokens: 5000 });
    assert.deepEqual(JSON.parse(JSON.stringify(body)), body, provider);
  }
});

// ── temperature only when explicit ──────────────────────────────────────────
test('temperature is ABSENT (not undefined, not null) for null / undefined / NaN / ±Infinity / a string — every provider', () => {
  for (const provider of HTTP) {
    for (const temperature of [null, undefined, NaN, Infinity, -Infinity, '0.7']) {
      const host = samplingHost(provider, req(provider, { temperature }).body);
      assert.ok(!('temperature' in host), `${provider}: no temperature key for ${temperature}`);
    }
  }
});

test('an explicit temperature IS sent — including 0', () => {
  for (const provider of HTTP) {
    for (const temperature of [0.2, 0]) {
      const host = samplingHost(provider, req(provider, { temperature }).body);
      assert.equal(host.temperature, temperature, `${provider}: temperature ${temperature} rides the wire`);
    }
  }
});

// ── output budget ───────────────────────────────────────────────────────────
test('budget: the provider default from models.js when none (or no usable number) is given', () => {
  for (const provider of HTTP) {
    // 1024.5: every provider requires an integer, so a fraction is as unusable as no number at all
    for (const maxTokens of [undefined, null, NaN, 0, -1, Infinity, '5000', 1024.5, 2 ** 53]) {
      assert.equal(budgetOf(provider, req(provider, { maxTokens }).body), DEFAULT_BUDGET[provider], `${provider} maxTokens=${maxTokens}`);
    }
  }
});

test('budget: an explicit positive whole number wins', () => {
  for (const provider of HTTP) assert.equal(budgetOf(provider, req(provider, { maxTokens: 5000 }).body), 5000, provider);
});

test('isValidMaxTokens: a positive safe integer, nothing else (the rule complete() and the wizard share)', () => {
  for (const v of [1, 1024, 5000, 64000, Number.MAX_SAFE_INTEGER]) assert.equal(isValidMaxTokens(v), true, String(v));
  for (const v of [0, -1, 1024.5, 0.5, NaN, Infinity, 2 ** 53, '5000', null, undefined]) assert.equal(isValidMaxTokens(v), false, String(v));
});

// Older ids typed into "Custom…" keep working: the id rides through untouched, and every parameter the
// builder leaves out is optional on each API. (An older model whose output limit is below the default
// budget gets llm.js's "set LLM_MAX_TOKENS" hint — see test/integration/llm-complete.test.js.)
test('an id outside the catalog (an older or custom model) passes through untouched, with the provider budget', () => {
  const older = { claude: 'claude-sonnet-4-6', openai: 'gpt-5.1', gemini: 'gemini-2.5-pro' };
  for (const provider of HTTP) {
    const r = buildApiRequest(provider, { model: older[provider], prompt: 'p', apiKey: KEY });
    if (provider === 'gemini') assert.ok(new URL(r.url).pathname.endsWith(`/models/${older.gemini}:generateContent`), 'gemini: the id is in the path');
    else assert.equal(r.body.model, older[provider], `${provider}: the id is sent as typed`);
    assert.equal(budgetOf(provider, r.body), DEFAULT_BUDGET[provider], `${provider}: the provider budget`);
    assert.ok(!('temperature' in samplingHost(provider, r.body)), `${provider}: no temperature`);
  }
});

test('each call builds a fresh body (no shared object a caller could mutate into the next request)', () => {
  for (const provider of HTTP) {
    const a = req(provider, { temperature: 0.2 });
    samplingHost(provider, a.body).temperature = 99;
    const b = req(provider);
    assert.ok(!('temperature' in samplingHost(provider, b.body)), `${provider}: mutation did not leak`);
  }
});

test('openai never sends the deprecated max_tokens, whatever the budget', () => {
  for (const maxTokens of [undefined, 5000]) {
    const { body } = req('openai', { maxTokens, temperature: 0.2 });
    assert.ok(!('max_tokens' in body), 'no max_tokens');
    assert.ok('max_completion_tokens' in body, 'max_completion_tokens instead');
  }
});

test('providers without an HTTP adapter throw (copilot is CLI-only; unknown is unknown)', () => {
  assert.equal(typeof buildApiRequest, 'function', 'buildApiRequest is exported'); // else the throws below are vacuous
  assert.throws(() => buildApiRequest('copilot', { model: 'gpt-6.2-sol', prompt: 'p', apiKey: KEY }), /copilot/i, 'names the provider');
  assert.throws(() => buildApiRequest('bogus', { model: 'x', prompt: 'p', apiKey: KEY }), /bogus/, 'names the provider');
});

test('buildApiRequest is pure: config.llm and process.env do not leak into it', () => {
  const saved = { temperature: config.llm.temperature, maxTokens: config.llm.maxTokens };
  const savedEnv = { t: process.env.LLM_TEMPERATURE, m: process.env.LLM_MAX_TOKENS };
  try {
    config.llm.temperature = 0.9;
    config.llm.maxTokens = 7777;
    process.env.LLM_TEMPERATURE = '0.9';
    process.env.LLM_MAX_TOKENS = '7777';
    const { body } = req('claude');
    assert.ok(!('temperature' in body), 'the configured temperature is the CALLER\'s to pass, not the builder\'s to read');
    assert.equal(body.max_tokens, 16000, 'the configured budget is the CALLER\'s to pass');
  } finally {
    Object.assign(config.llm, saved);
    if (savedEnv.t === undefined) delete process.env.LLM_TEMPERATURE; else process.env.LLM_TEMPERATURE = savedEnv.t;
    if (savedEnv.m === undefined) delete process.env.LLM_MAX_TOKENS; else process.env.LLM_MAX_TOKENS = savedEnv.m;
  }
});

// ── readApiCompletion: claude ───────────────────────────────────────────────
test('claude reader keeps only text blocks (thinking + redacted_thinking skipped), joined and trimmed', () => {
  const json = {
    content: [
      { type: 'thinking', thinking: 'Let me plan the shots…', signature: 'sig' },
      { type: 'redacted_thinking', data: 'opaque' },
      { type: 'text', text: '  {"spec_version":' },
      { type: 'text', text: '1}  ' },
    ],
    stop_reason: 'end_turn',
  };
  assert.equal(readApiCompletion('claude', json, { maxTokens: 16000 }), '{"spec_version":1}');
});

test('claude stop_reason refusal → refused (even with partial text)', () => {
  throwsTyped(() => readApiCompletion('claude', { content: [], stop_reason: 'refusal' }, { maxTokens: 16000 }), 'refused', 'claude');
  throwsTyped(() => readApiCompletion('claude', { content: [{ type: 'text', text: 'I can' }], stop_reason: 'refusal' }, { maxTokens: 16000 }), 'refused', 'claude');
});

test('claude stop_reason max_tokens → truncated, naming LLM_MAX_TOKENS and the budget used', () => {
  const e = throwsTyped(() => readApiCompletion('claude', {
    content: [{ type: 'thinking', thinking: '…' }, { type: 'text', text: '{"spec_version":1, "shots": [' }],
    stop_reason: 'max_tokens',
  }, { maxTokens: 16000 }), 'truncated', 'claude');
  assert.match(e.message, /LLM_MAX_TOKENS/);
  assert.match(e.message, /\b16000\b/);
  const e2 = throwsTyped(() => readApiCompletion('claude', { content: [], stop_reason: 'max_tokens' }, { maxTokens: 5000 }), 'truncated', 'claude');
  assert.match(e2.message, /\b5000\b/, 'the budget actually used, not the default');
});

test('truncated without an explicit budget names the provider default (never "undefined"/"null")', () => {
  const e = throwsTyped(() => readApiCompletion('claude', { content: [], stop_reason: 'max_tokens' }), 'truncated', 'claude');
  assert.match(e.message, /\b16000\b/);
  assert.doesNotMatch(e.message, /undefined|null|NaN/);
});

// The input plus the reply outgrew the model's window. It is a stop, not an answer (the text is cut
// off), and the fix is a shorter INPUT — so the message must not send the user to LLM_MAX_TOKENS.
test('claude stop_reason model_context_window_exceeded → context, telling the user to shorten the input', () => {
  const e = throwsTyped(() => readApiCompletion('claude', {
    content: [{ type: 'thinking', thinking: '…' }, { type: 'text', text: '{"spec_version":1, "shots": [' }],
    stop_reason: 'model_context_window_exceeded',
  }, { maxTokens: 16000 }), 'context', 'claude');
  assert.match(e.message, /context window/);
  assert.match(e.message, /shorten the input/);
  assert.match(e.message, /brief/);
  assert.match(e.message, /raising LLM_MAX_TOKENS will not help/, 'never "raise LLM_MAX_TOKENS" as the fix');
  throwsTyped(() => readApiCompletion('claude', { content: [], stop_reason: 'model_context_window_exceeded' }, { maxTokens: 16000 }), 'context', 'claude');
  // the setup probe only proves key + model id: any parsable 2xx passes
  assert.equal(readApiCompletion('claude', { content: [], stop_reason: 'model_context_window_exceeded' }, { maxTokens: 1024, probe: true }), '');
});

test('claude empty text → empty, keeping the engine-log wording', () => {
  for (const json of [{ content: [{ type: 'text', text: '   ' }], stop_reason: 'end_turn' }, { content: [{ type: 'thinking', thinking: 'x' }], stop_reason: 'end_turn' }, { content: [], stop_reason: 'end_turn' }]) {
    const e = throwsTyped(() => readApiCompletion('claude', json, { maxTokens: 16000 }), 'empty', 'claude');
    assert.match(e.message, /claude returned an empty completion/);
  }
});

// A blank answer in a real completion gets the planner's one re-ask (the model may answer next time);
// a reply that is not a completion at all cannot be fixed by one, so it is `malformed`, not `empty`.
test('planning: a reply without the provider\'s completion shape and with no answer → malformed (not empty)', () => {
  const notCompletions = [
    ['claude', { stop_reason: 'end_turn' }], ['claude', {}], ['claude', { content: [{ type: 'text', value: 'ok' }], stop_reason: 'end_turn' }],
    ['openai', {}], ['openai', { choices: [] }], ['openai', { choices: [{ message: { role: 'assistant', text: 'ok' }, finish_reason: 'stop' }] }],
    ['gemini', {}], ['gemini', { candidates: [] }], ['gemini', { candidates: [{ content: { parts: [{ value: 'ok' }] }, finishReason: 'STOP' }] }],
    ['gemini', { error: { code: 503, message: 'gateway' } }],
  ];
  for (const [provider, json] of notCompletions) {
    const e = throwsTyped(() => readApiCompletion(provider, json, { maxTokens: DEFAULT_BUDGET[provider] }), 'malformed', provider);
    assert.match(e.message, /not a completion this app recognises/);
  }
  // a typed stop is still that stop, even without the full envelope
  throwsTyped(() => readApiCompletion('claude', { stop_reason: 'refusal' }, { maxTokens: 16000 }), 'refused', 'claude');
  throwsTyped(() => readApiCompletion('claude', { stop_reason: 'max_tokens' }, { maxTokens: 16000 }), 'truncated', 'claude');
});

// ── readApiCompletion: openai ───────────────────────────────────────────────
test('openai reader returns message.content, trimmed', () => {
  assert.equal(readApiCompletion('openai', { choices: [{ message: { role: 'assistant', content: '  ok \n' }, finish_reason: 'stop' }] }, { maxTokens: 25000 }), 'ok');
});

test('openai message.refusal → refused', () => {
  throwsTyped(() => readApiCompletion('openai', {
    choices: [{ message: { role: 'assistant', content: null, refusal: 'I can\'t help with that.' }, finish_reason: 'stop' }],
  }, { maxTokens: 25000 }), 'refused', 'openai');
});

test('openai finish_reason length → truncated (naming LLM_MAX_TOKENS + budget); content_filter → blocked', () => {
  const e = throwsTyped(() => readApiCompletion('openai', { choices: [{ message: { content: '' }, finish_reason: 'length' }] }, { maxTokens: 25000 }), 'truncated', 'openai');
  assert.match(e.message, /LLM_MAX_TOKENS/);
  assert.match(e.message, /\b25000\b/);
  throwsTyped(() => readApiCompletion('openai', { choices: [{ message: { content: '{"partial":' }, finish_reason: 'length' }] }, { maxTokens: 25000 }), 'truncated', 'openai');
  throwsTyped(() => readApiCompletion('openai', { choices: [{ message: { content: '' }, finish_reason: 'content_filter' }] }, { maxTokens: 25000 }), 'blocked', 'openai');
});

test('openai empty content → empty', () => {
  for (const json of [{ choices: [{ message: { content: '' }, finish_reason: 'stop' }] }, { choices: [{ message: { role: 'assistant', content: null }, finish_reason: 'stop' }] }]) {
    const e = throwsTyped(() => readApiCompletion('openai', json, { maxTokens: 25000 }), 'empty', 'openai');
    assert.match(e.message, /openai returned an empty completion/);
  }
});

// "length" is the output budget OR the context window, and the two need opposite fixes. The usage
// figure tells them apart: fewer completion tokens (reasoning included) than the budget that was sent
// means the window ran out first.
test('openai finish_reason "length": at the budget → truncated; below it → context; no usage → truncated, naming both fixes', () => {
  const reply = (usage) => ({ choices: [{ message: { content: '{"spec_version":"1.0","pro' }, finish_reason: 'length' }], ...(usage ? { usage } : {}) });
  const atBudget = throwsTyped(() => readApiCompletion('openai', reply({ completion_tokens: 25000 }), { maxTokens: 25000 }), 'truncated', 'openai');
  assert.match(atBudget.message, /raise LLM_MAX_TOKENS$/, 'unambiguous: only the one fix');
  const below = throwsTyped(() => readApiCompletion('openai', reply({ prompt_tokens: 990000, completion_tokens: 1200 }), { maxTokens: 25000 }), 'context', 'openai');
  assert.match(below.message, /context window/);
  assert.match(below.message, /1200 of the 25000 output tokens/);
  assert.match(below.message, /shorten the input/);
  assert.match(below.message, /raising LLM_MAX_TOKENS will not help/);
  const unknown = throwsTyped(() => readApiCompletion('openai', reply(null), { maxTokens: 25000 }), 'truncated', 'openai');
  assert.match(unknown.message, /raise LLM_MAX_TOKENS/);
  assert.match(unknown.message, /context window ran out instead: then shorten the input/);
  // an explicit budget is the one compared against
  throwsTyped(() => readApiCompletion('openai', reply({ completion_tokens: 4000 }), { maxTokens: 4000 }), 'truncated', 'openai');
  throwsTyped(() => readApiCompletion('openai', reply({ completion_tokens: 3999 }), { maxTokens: 4000 }), 'context', 'openai');
  // the probe passes on either (a thinking model may spend the whole probe budget)
  assert.equal(readApiCompletion('openai', { choices: [{ message: { content: null }, finish_reason: 'length' }], usage: { completion_tokens: 1024 } }, { maxTokens: 1024, probe: true }), '');
});

// ── readApiCompletion: gemini ───────────────────────────────────────────────
test('gemini reader skips thought parts and joins the rest', () => {
  const json = {
    candidates: [{
      content: { role: 'model', parts: [{ text: 'Thinking about pacing…', thought: true }, { text: '{"a":' }, { text: '1}' }] },
      finishReason: 'STOP',
    }],
  };
  assert.equal(readApiCompletion('gemini', json, { maxTokens: 32768 }), '{"a":1}');
});

test('gemini finishReason MAX_TOKENS → truncated (naming LLM_MAX_TOKENS + budget)', () => {
  const e = throwsTyped(() => readApiCompletion('gemini', {
    candidates: [{ content: { parts: [{ text: 'hmm', thought: true }, { text: '{"a":' }] }, finishReason: 'MAX_TOKENS' }],
  }, { maxTokens: 32768 }), 'truncated', 'gemini');
  assert.match(e.message, /LLM_MAX_TOKENS/);
  assert.match(e.message, /\b32768\b/);
});

test('gemini SAFETY finish and promptFeedback.blockReason → blocked', () => {
  throwsTyped(() => readApiCompletion('gemini', { candidates: [{ content: { parts: [] }, finishReason: 'SAFETY' }] }, { maxTokens: 32768 }), 'blocked', 'gemini');
  throwsTyped(() => readApiCompletion('gemini', { promptFeedback: { blockReason: 'SAFETY' } }, { maxTokens: 32768 }), 'blocked', 'gemini');
  throwsTyped(() => readApiCompletion('gemini', { promptFeedback: { blockReason: 'OTHER' }, candidates: [] }, { maxTokens: 32768 }), 'blocked', 'gemini');
});

// BLOCK_REASON_UNSPECIFIED is the enum's default, not a block: beside a finished candidate the answer stands.
test('gemini promptFeedback BLOCK_REASON_UNSPECIFIED is not a block — the candidate decides', () => {
  const answered = { promptFeedback: { blockReason: 'BLOCK_REASON_UNSPECIFIED' }, candidates: [{ content: { parts: [{ text: '{"a":1}' }] }, finishReason: 'STOP' }] };
  assert.equal(readApiCompletion('gemini', answered, { maxTokens: 32768 }), '{"a":1}');
  assert.equal(readApiCompletion('gemini', answered, { maxTokens: 1024, probe: true }), '{"a":1}');
  // …and with no candidate at all it is not a recognisable reply either (nothing says why)
  throwsTyped(() => readApiCompletion('gemini', { promptFeedback: { blockReason: 'BLOCK_REASON_UNSPECIFIED' } }, { maxTokens: 32768 }), 'malformed', 'gemini');
  // a real block reason still blocks, whatever the candidate says
  throwsTyped(() => readApiCompletion('gemini', { promptFeedback: { blockReason: 'SAFETY' }, candidates: [{ content: { parts: [{ text: 'x' }] }, finishReason: 'STOP' }] }, { maxTokens: 32768 }), 'blocked', 'gemini');
});

test('gemini empty text → empty', () => {
  for (const json of [
    { candidates: [{ content: { parts: [{ text: 'only thoughts', thought: true }] }, finishReason: 'STOP' }] },
    { candidates: [{ content: { parts: [{ text: '  ' }] }, finishReason: 'STOP' }] },
    { candidates: [{ content: { role: 'model' }, finishReason: 'STOP' }] },
  ]) {
    const e = throwsTyped(() => readApiCompletion('gemini', json, { maxTokens: 32768 }), 'empty', 'gemini');
    assert.match(e.message, /gemini returned an empty completion/);
  }
});

test('gemini: every "withheld" finish reason (the siblings of SAFETY, and LANGUAGE) → blocked, naming the reason', () => {
  // LANGUAGE: generation stopped for an unsupported language — partial text is not an answer, and a
  // re-ask of the same prompt stops the same way
  // …and the IMAGE_ variants: the model picker lists image-capable models too, and text beside a
  // blocked image is not an answer either
  for (const finishReason of ['PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'RECITATION', 'LANGUAGE', 'IMAGE_SAFETY', 'IMAGE_PROHIBITED_CONTENT', 'IMAGE_RECITATION']) {
    const e = throwsTyped(() => readApiCompletion('gemini', {
      candidates: [{ content: { parts: [{ text: '{"partial":' }] }, finishReason }],
    }, { maxTokens: 32768 }), 'blocked', 'gemini');
    assert.match(e.message, new RegExp(finishReason), `${finishReason} is named in the message`);
  }
});

// ── an end the provider did not mark as a finished answer ───────────────────
// These requests send no tools, so a tool-call end is the provider saying the reply failed: with no
// text the planner used to call it "empty" and buy a second identical request; with text before it,
// it handed on an answer the provider had marked as broken.
test('a tool-call end → stopped, naming the provider\'s reason, with or without text before it', () => {
  const cases = [
    ['gemini', (text) => ({ candidates: [{ content: { parts: text ? [{ text }] : [] }, finishReason: 'UNEXPECTED_TOOL_CALL' }] }), /finishReason "UNEXPECTED_TOOL_CALL"/],
    ['gemini', (text) => ({ candidates: [{ content: { parts: text ? [{ text }] : [] }, finishReason: 'MALFORMED_FUNCTION_CALL' }] }), /finishReason "MALFORMED_FUNCTION_CALL"/],
    ['gemini', (text) => ({ candidates: [{ ...(text ? { content: { parts: [{ text }] } } : {}), finishReason: 'TOO_MANY_TOOL_CALLS' }] }), /finishReason "TOO_MANY_TOOL_CALLS"/],
    ['openai', (text) => ({ choices: [{ message: { content: text || null }, finish_reason: 'tool_calls' }] }), /finish_reason "tool_calls"/],
    ['openai', (text) => ({ choices: [{ message: { content: text || null }, finish_reason: 'function_call' }] }), /finish_reason "function_call"/],
    ['claude', (text) => ({ content: text ? [{ type: 'text', text }] : [], stop_reason: 'tool_use' }), /stop_reason "tool_use"/],
    ['claude', (text) => ({ content: text ? [{ type: 'text', text }] : [], stop_reason: 'pause_turn' }), /stop_reason "pause_turn"/],
  ];
  for (const [provider, reply, named] of cases) {
    const bare = throwsTyped(() => readApiCompletion(provider, reply(''), { maxTokens: DEFAULT_BUDGET[provider] }), 'stopped', provider);
    assert.match(bare.message, named);
    assert.match(bare.message, /sent no answer/);
    const partial = throwsTyped(() => readApiCompletion(provider, reply('{"spec_version":"1.0"}'), { maxTokens: DEFAULT_BUDGET[provider] }), 'stopped', provider);
    assert.match(partial.message, named);
    assert.match(partial.message, /not a finished answer/);
  }
});

// Only the ends a provider lists for a FINISHED answer count as one. Any other reason is a stop, with
// or without text before it: providers keep adding abnormal ends (tool calls, image blocks) far more
// often than a new way to say "done", and text beside one would be handed on as if it were whole.
test('an end reason that is not a normal end → stopped, naming it — with text before it or without', () => {
  const replies = {
    gemini: (text, reason) => ({ candidates: [{ content: { parts: text ? [{ text }] : [] }, finishReason: reason }] }),
    openai: (text, reason) => ({ choices: [{ message: { content: text }, finish_reason: reason }] }),
    claude: (text, reason) => ({ content: text ? [{ type: 'text', text }] : [], stop_reason: reason }),
  };
  for (const [provider, reason] of [['gemini', 'OTHER'], ['gemini', 'NO_IMAGE'], ['gemini', 'IMAGE_OTHER'], ['openai', 'some_new_reason'], ['claude', 'some_new_reason']]) {
    for (const text of ['', '{"a":1}']) {
      const e = throwsTyped(() => readApiCompletion(provider, replies[provider](text, reason), { maxTokens: DEFAULT_BUDGET[provider] }), 'stopped', provider);
      assert.match(e.message, new RegExp(`"${reason}"`), `${provider}: the reason is named`);
    }
  }
  // the normal ends, and a reply that names no end at all, stand
  assert.equal(readApiCompletion('gemini', replies.gemini('{"a":1}', 'STOP'), { maxTokens: 32768 }), '{"a":1}');
  assert.equal(readApiCompletion('gemini', replies.gemini('{"a":1}', 'FINISH_REASON_UNSPECIFIED'), { maxTokens: 32768 }), '{"a":1}');
  assert.equal(readApiCompletion('gemini', { candidates: [{ content: { parts: [{ text: '{"a":1}' }] } }] }, { maxTokens: 32768 }), '{"a":1}');
  assert.equal(readApiCompletion('openai', replies.openai('{"a":1}', 'stop'), { maxTokens: 25000 }), '{"a":1}');
  assert.equal(readApiCompletion('openai', replies.openai('{"a":1}', null), { maxTokens: 25000 }), '{"a":1}');
  assert.equal(readApiCompletion('claude', replies.claude('{"a":1}', 'end_turn'), { maxTokens: 16000 }), '{"a":1}');
  assert.equal(readApiCompletion('claude', replies.claude('{"a":1}', 'stop_sequence'), { maxTokens: 16000 }), '{"a":1}');
  assert.equal(readApiCompletion('claude', { content: [{ type: 'text', text: '{"a":1}' }] }, { maxTokens: 16000 }), '{"a":1}');
  // …and with no text they are a blank answer (one re-ask), not a stop
  throwsTyped(() => readApiCompletion('gemini', replies.gemini('', 'FINISH_REASON_UNSPECIFIED'), { maxTokens: 32768 }), 'empty', 'gemini');
  throwsTyped(() => readApiCompletion('gemini', { candidates: [{ content: { parts: [] } }] }, { maxTokens: 32768 }), 'empty', 'gemini');
  throwsTyped(() => readApiCompletion('openai', replies.openai('', null), { maxTokens: 25000 }), 'empty', 'openai');
  throwsTyped(() => readApiCompletion('claude', replies.claude('', 'stop_sequence'), { maxTokens: 16000 }), 'empty', 'claude');
  throwsTyped(() => readApiCompletion('claude', { content: [] }, { maxTokens: 16000 }), 'empty', 'claude');
});

// ── stop precedence + non-text content ──────────────────────────────────────
// A reply can carry more than one signal; the most specific one wins, so the user is told the real
// reason (a refusal is not "raise LLM_MAX_TOKENS", a blocked prompt is not "empty").
test('precedence: a refusal or a block outranks a budget stop and any partial text', () => {
  throwsTyped(() => readApiCompletion('openai', {
    choices: [{ message: { content: 'I', refusal: 'I can\'t help with that.' }, finish_reason: 'length' }],
  }, { maxTokens: 25000 }), 'refused', 'openai');
  throwsTyped(() => readApiCompletion('gemini', {
    promptFeedback: { blockReason: 'PROHIBITED_CONTENT' },
    candidates: [{ content: { parts: [{ text: '{"a":1}' }] }, finishReason: 'MAX_TOKENS' }],
  }, { maxTokens: 32768 }), 'blocked', 'gemini');
  throwsTyped(() => readApiCompletion('gemini', {
    candidates: [{ content: { parts: [{ text: '{"a":' }] }, finishReason: 'SAFETY' }],
  }, { maxTokens: 32768 }), 'blocked', 'gemini');
});

test('only string answer text is read: non-text blocks / parts and non-string content are skipped', () => {
  // claude: a text block whose text is not a string contributes nothing; a tool_use block is not text
  assert.equal(readApiCompletion('claude', {
    content: [{ type: 'text', text: { nested: true } }, { type: 'tool_use', id: 't', name: 'x', input: {} }, { type: 'text', text: 'ok' }, null],
    stop_reason: 'end_turn',
  }, { maxTokens: 16000 }), 'ok');
  // openai: content is a string or null on Chat Completions; anything else is not answer text — null
  // is a blank answer, any other shape is not a Chat Completions message this app can read
  throwsTyped(() => readApiCompletion('openai', { choices: [{ message: { content: null }, finish_reason: 'stop' }] }, { maxTokens: 25000 }), 'empty', 'openai');
  for (const content of [undefined, [{ type: 'text', text: 'x' }], 42]) {
    throwsTyped(() => readApiCompletion('openai', { choices: [{ message: { content }, finish_reason: 'stop' }] }, { maxTokens: 25000 }), 'malformed', 'openai');
  }
  // gemini: `thought: false` is answer text; a part with no text (functionCall) is skipped
  assert.equal(readApiCompletion('gemini', {
    candidates: [{ content: { parts: [{ functionCall: { name: 'f', args: {} } }, { text: 'o', thought: false }, { text: 'k' }, null] }, finishReason: 'STOP' }],
  }, { maxTokens: 32768 }), 'ok');
});

test('an OpenAI refusal is quoted in the message, capped (a long refusal cannot flood the log)', () => {
  const long = `No. ${'x'.repeat(5000)}`;
  const e = throwsTyped(() => readApiCompletion('openai', { choices: [{ message: { content: null, refusal: long }, finish_reason: 'stop' }] }, { maxTokens: 25000 }), 'refused', 'openai');
  assert.match(e.message, /No\. x/);
  assert.ok(e.message.length < 500, `message capped (was ${e.message.length} chars)`);
});

test('readApiCompletion: providers without an HTTP adapter throw (never a silent "")', () => {
  assert.throws(() => readApiCompletion('copilot', { choices: [] }), /copilot/i);
  assert.throws(() => readApiCompletion('bogus', {}), /bogus/);
  assert.throws(() => readApiCompletion('__proto__', {}), /no HTTP adapter/, 'an inherited key is not a provider');
});

test('a non-object body (empty 2xx, an HTML page) → malformed, for every provider', () => {
  for (const provider of HTTP) {
    for (const body of [null, '', '<html>gateway</html>', [1]]) {
      throwsTyped(() => readApiCompletion(provider, body, { maxTokens: DEFAULT_BUDGET[provider] }), 'malformed', provider);
    }
  }
});

// ── probe mode ──────────────────────────────────────────────────────────────
// The setup probe proves the key and the model id; with a small budget a thinking model may spend
// all of it thinking and answer nothing. That reply is a SUCCESS, not an error.
test('probe:true returns "" for a thinking-only, budget-stopped body — never a typed error', () => {
  assert.equal(readApiCompletion('claude', { content: [{ type: 'thinking', thinking: '…' }], stop_reason: 'max_tokens' }, { maxTokens: 1024, probe: true }), '');
  assert.equal(readApiCompletion('openai', { choices: [{ message: { content: '' }, finish_reason: 'length' }] }, { maxTokens: 1024, probe: true }), '');
  assert.equal(readApiCompletion('gemini', { candidates: [{ content: { parts: [{ text: '…', thought: true }] }, finishReason: 'MAX_TOKENS' }] }, { maxTokens: 1024, probe: true }), '');
});

test('probe:true returns the text when there is some, and swallows refused / blocked / empty', () => {
  assert.equal(readApiCompletion('claude', { content: [{ type: 'text', text: ' ok ' }], stop_reason: 'end_turn' }, { maxTokens: 1024, probe: true }), 'ok');
  assert.equal(typeof readApiCompletion('claude', { content: [], stop_reason: 'refusal' }, { maxTokens: 1024, probe: true }), 'string');
  assert.equal(typeof readApiCompletion('openai', { choices: [{ message: { content: null, refusal: 'no' }, finish_reason: 'stop' }] }, { maxTokens: 1024, probe: true }), 'string');
  assert.equal(typeof readApiCompletion('openai', { choices: [{ message: { content: '' }, finish_reason: 'content_filter' }] }, { maxTokens: 1024, probe: true }), 'string');
  assert.equal(typeof readApiCompletion('gemini', { promptFeedback: { blockReason: 'SAFETY' } }, { maxTokens: 1024, probe: true }), 'string');
});

// The probe passes an EMPTY answer, not an unrecognised reply: a 2xx without the provider's completion
// envelope (a renamed field, a gateway's `{}`) would otherwise pass "Test connection" and the live
// smoke test while every planning call fails.
test('probe:true rejects a 2xx without the provider\'s completion envelope (reason malformed, naming the missing field)', () => {
  const missing = { claude: /`content` array/, openai: /`choices\[0\]\.message\.content`/, gemini: /`candidates\[0\]`/ };
  for (const provider of HTTP) {
    for (const json of [{}, { id: 'x', output: [{ text: 'ok' }] }]) {
      const e = throwsTyped(() => readApiCompletion(provider, json, { maxTokens: 1024, probe: true }), 'malformed', provider);
      assert.match(e.message, missing[provider]);
    }
  }
  throwsTyped(() => readApiCompletion('openai', { choices: [] }, { maxTokens: 1024, probe: true }), 'malformed', 'openai');
  throwsTyped(() => readApiCompletion('openai', { choices: [{ finish_reason: 'stop' }] }, { maxTokens: 1024, probe: true }), 'malformed', 'openai');
  throwsTyped(() => readApiCompletion('gemini', { candidates: [] }, { maxTokens: 1024, probe: true }), 'malformed', 'gemini');
  // the envelope is there but the answer field inside it is not one this adapter reads — the planner
  // would call the same reply empty, so the probe must not call it a success
  const renamed = [
    ['claude', { content: [{ type: 'text', value: 'ok' }], stop_reason: 'end_turn' }],
    ['claude', { content: [{ type: 'output_text', text: 'ok' }], stop_reason: 'end_turn' }],
    ['claude', { content: ['ok'], stop_reason: 'end_turn' }],
    ['openai', { choices: [{ message: { role: 'assistant', text: 'ok' }, finish_reason: 'stop' }] }],
    ['openai', { choices: [{ message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }, finish_reason: 'stop' }] }],
    ['gemini', { candidates: [{ content: { parts: [{ value: 'ok' }] }, finishReason: 'STOP' }] }],
    ['gemini', { candidates: [{ output: 'ok' }] }],
    // a finishReason does not vouch for a `content` that is not an object
    ['gemini', { candidates: [{ content: 'ok', finishReason: 'STOP' }] }],
    ['gemini', { candidates: [{ content: ['ok'], finishReason: 'STOP' }] }],
    ['gemini', { candidates: [{ content: null, finishReason: 'STOP' }] }],
    // …nor for an answer filed under a name this adapter does not read — in the content, or beside it
    ['gemini', { candidates: [{ content: { role: 'model', segments: [{ text: 'ok' }] }, finishReason: 'STOP' }] }],
    ['gemini', { candidates: [{ content: { text: 'ok' }, finishReason: 'STOP' }] }],
    ['gemini', { candidates: [{ output: 'ok', finishReason: 'STOP' }] }],
    ['gemini', { candidates: [{ content: { role: 'model' }, output: { text: 'ok' }, finishReason: 'STOP' }] }],
    ['gemini', { candidates: [{ content: { parts: [{ functionCall: { name: 'f', args: {} } }] }, finishReason: 'STOP' }] }],
    ['gemini', { candidates: [{}] }],
    // a thinking block does not vouch for an answer block of a kind this adapter does not read
    ['claude', { content: [{ type: 'thinking', thinking: '…', signature: 's' }, { type: 'output_text', text: 'ok' }], stop_reason: 'end_turn' }],
    ['claude', { content: [{ type: 'thinking', thinking: '…' }, { type: 'server_tool_use', id: 't', name: 'x', input: {} }], stop_reason: 'end_turn' }],
    // an answer beside the message, or inside it under another name
    ['openai', { choices: [{ message: { role: 'assistant', content: null, text: 'ok' }, finish_reason: 'stop' }] }],
    ['openai', { choices: [{ message: { role: 'assistant', content: '', audio: { transcript: 'ok' } }, finish_reason: 'stop' }] }],
    ['openai', { choices: [{ message: { role: 'assistant', content: null }, text: 'ok', finish_reason: 'stop' }] }],
  ];
  for (const [provider, json] of renamed) {
    throwsTyped(() => readApiCompletion(provider, json, { maxTokens: 1024, probe: true }), 'malformed', provider);
    // ONE rule for both paths: what the probe cannot read, planning calls malformed too — never
    // "empty", which would buy a second identical request
    throwsTyped(() => readApiCompletion(provider, json, { maxTokens: DEFAULT_BUDGET[provider] }), 'malformed', provider);
  }
  // A typed stop is the model saying why there is no answer: the probe passes on it, and planning
  // stops on it — neither path re-asks, whatever else the reply holds.
  const budgetStop = { candidates: [{ content: 42, finishReason: 'MAX_TOKENS' }] };
  assert.equal(readApiCompletion('gemini', budgetStop, { maxTokens: 1024, probe: true }), '');
  throwsTyped(() => readApiCompletion('gemini', budgetStop, { maxTokens: 32768 }), 'truncated', 'gemini');
  // the planner reads the same wrong-typed Gemini content as malformed too — not as empty (a re-ask)
  for (const content of ['ok', ['ok'], null, { role: 'model', segments: [{ text: 'ok' }] }]) {
    throwsTyped(() => readApiCompletion('gemini', { candidates: [{ content, finishReason: 'STOP' }] }, { maxTokens: 32768 }), 'malformed', 'gemini');
  }
  // an EMPTY content (nothing but its role) is still a recognised reply: blank for the planner, fine for the probe
  for (const content of [{ role: 'model' }, {}]) {
    throwsTyped(() => readApiCompletion('gemini', { candidates: [{ content, finishReason: 'STOP' }] }, { maxTokens: 32768 }), 'empty', 'gemini');
    assert.equal(readApiCompletion('gemini', { candidates: [{ content, finishReason: 'STOP' }] }, { maxTokens: 1024, probe: true }), '');
  }
  // …while every recognised shape still passes, an empty or thinking-only one included — with the
  // provider's own metadata around it, and fields that cannot be an answer (numbers, flags, empties)
  const blanks = [
    ['claude', { id: 'msg_1', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'thinking', thinking: '…', signature: 's' }, { type: 'redacted_thinking', data: 'x' }, { type: 'text', text: ' ' }], stop_reason: 'end_turn', usage: { output_tokens: 9 } }],
    ['openai', { id: 'c', choices: [{ index: 0, message: { role: 'assistant', content: '', refusal: null, annotations: [], tool_calls: null }, logprobs: null, finish_reason: 'stop' }], usage: { completion_tokens: 3 } }],
    ['gemini', { candidates: [{ finishReason: 'STOP', index: 0 }], usageMetadata: { totalTokenCount: 4 }, modelVersion: 'gemini-4-neon' }],
    ['gemini', { candidates: [{ content: { role: 'model' }, finishReason: 'STOP', index: 0, safetyRatings: [{ category: 'c', probability: 'NEGLIGIBLE' }], avgLogprobs: -0.2, someNewFlag: true, someNewList: [] }] }],
    ['gemini', { candidates: [{ content: { role: 'model', parts: [{ text: 'hm', thought: true, thoughtSignature: 'sig' }] }, finishReason: 'STOP' }] }],
  ];
  for (const [provider, json] of blanks) {
    assert.equal(readApiCompletion(provider, json, { maxTokens: 1024, probe: true }), '', `${provider}: an empty answer passes the probe`);
    throwsTyped(() => readApiCompletion(provider, json, { maxTokens: DEFAULT_BUDGET[provider] }), 'empty', provider);
  }
  assert.equal(readApiCompletion('gemini', { candidates: [{ finishReason: 'MAX_TOKENS' }] }, { maxTokens: 1024, probe: true }), '', 'a budget stop may omit content altogether');
  assert.equal(readApiCompletion('gemini', { candidates: [{ content: { parts: [] }, finishReason: 'UNEXPECTED_TOOL_CALL' }] }, { maxTokens: 1024, probe: true }), '', 'the probe only proves key + model id');
  assert.equal(readApiCompletion('claude', { content: [], stop_reason: 'end_turn' }, { maxTokens: 1024, probe: true }), '');
  assert.equal(readApiCompletion('openai', { choices: [{ message: { content: null }, finish_reason: 'length' }] }, { maxTokens: 1024, probe: true }), '');
  assert.equal(readApiCompletion('gemini', { candidates: [{ content: { role: 'model' }, finishReason: 'MAX_TOKENS' }] }, { maxTokens: 1024, probe: true }), '');
  assert.equal(readApiCompletion('gemini', { promptFeedback: { blockReason: 'OTHER' } }, { maxTokens: 1024, probe: true }), '');
  assert.equal(readApiCompletion('claude', { content: [{ type: 'thinking', thinking: '…', signature: 's' }, { type: 'text', text: 'ok' }], stop_reason: 'end_turn' }, { maxTokens: 1024, probe: true }), 'ok');
  assert.equal(readApiCompletion('gemini', { candidates: [{ content: { parts: [{ text: '…', thought: true }, { text: 'ok' }] }, finishReason: 'STOP' }] }, { maxTokens: 1024, probe: true }), 'ok');
  assert.equal(readApiCompletion('openai', { choices: [{ message: { content: null, refusal: 'no' }, finish_reason: 'stop' }] }, { maxTokens: 1024, probe: true }), '');
});

test('probe:true still rejects a non-object body (reason malformed) — a 2xx must at least parse', () => {
  for (const provider of HTTP) {
    for (const body of [null, '<html>captive portal</html>']) {
      throwsTyped(() => readApiCompletion(provider, body, { maxTokens: 1024, probe: true }), 'malformed', provider);
    }
  }
});

// ── HTTP timeout ────────────────────────────────────────────────────────────
// Non-streaming thinking runs can exceed the old 180 s. But Node's built-in fetch stops waiting for
// response headers at 300 s whatever our deadline says, so a deadline past that never fired: the
// call died at 300 s as a "dropped connection" and was re-sent. The deadline stays below it.
test('LLM HTTP timeout: 290 s default, clamped to 295 s; LLM_TIMEOUT_MS overrides only with a positive number', () => {
  assert.equal(DEFAULT_LLM_TIMEOUT_MS, 290000);
  assert.equal(MAX_LLM_TIMEOUT_MS, 295000);
  assert.ok(MAX_LLM_TIMEOUT_MS < 300000, 'below undici\'s 300 s headersTimeout, so OUR deadline is the one that fires');
  for (const raw of [undefined, null, NaN, 0, -1, Infinity]) assert.equal(resolveLlmTimeoutMs(raw), 290000, `raw=${raw}`);
  assert.equal(resolveLlmTimeoutMs(1000), 1000);
  assert.equal(resolveLlmTimeoutMs(295000), 295000);
  for (const raw of [295001, 300000, 600000, 900000, 1e10]) assert.equal(resolveLlmTimeoutMs(raw), 295000, `raw=${raw} is clamped`);
});

// ── raw HTTP, no SDK ────────────────────────────────────────────────────────
test('llm.js stays raw HTTP: only node:* and relative imports; the root runtime dependency is still dotenv alone', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/lib/llm.js'), 'utf8');
  const specifiers = [...src.matchAll(/^\s*import\s[^'"]*['"]([^'"]+)['"]/gm)].map((m) => m[1]);
  assert.ok(specifiers.length > 0, 'found the import block');
  for (const s of specifiers) assert.ok(s.startsWith('node:') || s.startsWith('.'), `unexpected import "${s}" — the adapters are raw fetch, no vendor SDK`);
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies ?? {}), ['dotenv']);
});
