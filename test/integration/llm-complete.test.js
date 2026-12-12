// complete() / completeWith() / pingLlm() end to end over a STUBBED fetch: what actually goes on the
// wire for each provider with the shipped defaults, what comes back out of a current-generation reply
// (thinking first, typed stops), the probe's success rule, and the one hint a user needs when an
// explicit LLM_TEMPERATURE meets a model that rejects sampling parameters.
//
// No network, no keys, no spend: globalThis.fetch is replaced for the whole file by a stub that
// throws, and each test swaps in its own recorder (the shape of test/unit/segmind-retry.test.js:76-79).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { neutralizeDotenv } from '../helpers/env.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const LLM_PATH = path.join(ROOT, 'src/lib/llm.js');

// Env BEFORE the dynamic imports: config.js snapshots it, llm.js holds config.llm by reference.
neutralizeDotenv();
Object.assign(process.env, { LOG_LEVEL: 'error', LLM_PROVIDER: 'claude', LLM_TRANSPORT: 'api', LLM_API_KEY: 'test-key', LLM_MODEL: '' });
for (const k of ['LLM_TEMPERATURE', 'LLM_MAX_TOKENS', 'LLM_TIMEOUT_MS', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'LLM_SSH_HOST', 'LLM_CLI_BIN', 'LLM_CLI_ARGS']) delete process.env[k];

// Same specifier as llm.js uses (no ?query) → the SAME module instance, so mutating config.llm here
// is what complete() reads.
const config = (await import('../../config.js')).default;
const { complete, completeWith, pingLlm, buildApiRequest, resolveLlmTimeoutMs, DEFAULT_LLM_TIMEOUT_MS, MAX_LLM_TIMEOUT_MS, PROBE_TIMEOUT, retryAfterMs } = await import('../../src/lib/llm.js');

// Belt and braces: nothing in this file may reach the network, even a test that forgets withFetch.
const realFetch = globalThis.fetch;
globalThis.fetch = async (url) => { throw new Error(`llm-complete.test.js: unexpected real fetch to ${new URL(String(url)).origin}`); };
test.after(() => { globalThis.fetch = realFetch; });

/** Record every request (url, headers, JSON body) and answer from `impl(call, opts)`; always restored. */
const withFetch = async (impl, fn) => {
  const prev = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    const call = { url: String(url), method: opts?.method, headers: { ...(opts?.headers ?? {}) }, body: opts?.body ? JSON.parse(opts.body) : undefined };
    calls.push(call);
    return impl(call, opts);
  };
  try { await fn(calls); } finally { globalThis.fetch = prev; }
};
/** A fresh Response per call (a body can only be read once). */
const answer = (json, status = 200) => () => new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } });

/** Temporarily patch the shared config.llm (provider/model/temperature/maxTokens/…); always restored. */
const withLlm = async (patch, fn) => {
  const keys = ['provider', 'transport', 'model', 'apiKey', 'temperature', 'maxTokens'];
  const saved = Object.fromEntries(keys.map((k) => [k, config.llm[k]]));
  Object.assign(config.llm, patch);
  try { return await fn(); } finally { Object.assign(config.llm, saved); }
};

const MODEL = { claude: 'claude-opus-5-5', openai: 'gpt-6.2-sol', gemini: 'gemini-4-neon' };
const OK_REPLY = {
  claude: { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' },
  openai: { choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] },
  gemini: { candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] },
};
// What a thinking model sends back when a small budget ran out before any answer text.
const THOUGHT_ONLY = {
  claude: { content: [{ type: 'thinking', thinking: 'The user wants "ok"…', signature: 'sig' }], stop_reason: 'max_tokens' },
  openai: { choices: [{ message: { role: 'assistant', content: '' }, finish_reason: 'length' }] },
  gemini: { candidates: [{ content: { role: 'model', parts: [{ text: 'thinking…', thought: true }] }, finishReason: 'MAX_TOKENS' }] },
};
const budgetOf = (provider, body) => ({ claude: body.max_tokens, openai: body.max_completion_tokens, gemini: body.generationConfig?.maxOutputTokens })[provider];
const samplingHost = (provider, body) => (provider === 'gemini' ? body.generationConfig ?? {} : body);
const reasonIs = (reason, re) => (e) => {
  assert.equal(e.reason, reason, `err.reason (message: ${e.message})`);
  if (re) assert.match(e.message, re);
  return true;
};

// ── the shipped defaults on the wire ────────────────────────────────────────
test('config defaults: temperature, maxTokens and timeoutMs are unset (null) — resolved at the call site', () => {
  assert.equal(config.llm.temperature, null);
  assert.equal(config.llm.maxTokens, null);
  assert.equal(config.llm.timeoutMs, null);
});

test('complete() → claude: blank LLM_MODEL resolves claude-opus-5-5, max_tokens 16000, no temperature', async () => {
  await withFetch(answer(OK_REPLY.claude), async (calls) => {
    assert.equal(await complete({ prompt: 'PROMPT', system: 'SYS' }), 'ok');
    assert.equal(calls.length, 1);
    const [c] = calls;
    assert.equal(c.url, 'https://api.anthropic.com/v1/messages');
    assert.equal(c.method, 'POST');
    assert.equal(c.headers['x-api-key'], 'test-key');
    assert.equal(c.body.model, 'claude-opus-5-5');
    assert.equal(c.body.max_tokens, 16000);
    assert.ok(!('temperature' in c.body), 'current Anthropic models answer HTTP 400 to a temperature');
    // and the adapter really goes through the exported builder
    assert.deepEqual(c.body, buildApiRequest('claude', { model: 'claude-opus-5-5', system: 'SYS', prompt: 'PROMPT', apiKey: 'test-key' }).body);
  });
});

test('complete() → openai: max_completion_tokens 25000, no max_tokens, no temperature', async () => {
  await withLlm({ provider: 'openai', model: MODEL.openai }, () => withFetch(answer(OK_REPLY.openai), async (calls) => {
    assert.equal(await complete({ prompt: 'PROMPT', system: 'SYS' }), 'ok');
    assert.equal(calls.length, 1);
    const [c] = calls;
    assert.equal(c.url, 'https://api.openai.com/v1/chat/completions');
    assert.equal(c.headers.Authorization, 'Bearer test-key');
    assert.equal(c.body.max_completion_tokens, 25000);
    assert.ok(!('max_tokens' in c.body), 'max_tokens is deprecated on GPT-6.x');
    assert.ok(!('temperature' in c.body));
    assert.deepEqual(c.body, buildApiRequest('openai', { model: MODEL.openai, system: 'SYS', prompt: 'PROMPT', apiKey: 'test-key' }).body);
  }));
});

test('complete() → gemini: generationConfig.maxOutputTokens 32768, no temperature', async () => {
  await withLlm({ provider: 'gemini', model: MODEL.gemini }, () => withFetch(answer(OK_REPLY.gemini), async (calls) => {
    assert.equal(await complete({ prompt: 'PROMPT', system: 'SYS' }), 'ok');
    assert.equal(calls.length, 1);
    const [c] = calls;
    const u = new URL(c.url);
    assert.equal(`${u.origin}${u.pathname}`, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:generateContent');
    assert.ok(u.searchParams.get('key') === 'test-key', 'the key rides the query'); // never echo the URL
    assert.equal(c.body.generationConfig.maxOutputTokens, 32768);
    assert.ok(!('temperature' in c.body.generationConfig));
    assert.deepEqual(c.body, buildApiRequest('gemini', { model: MODEL.gemini, system: 'SYS', prompt: 'PROMPT', apiKey: 'test-key' }).body);
  }));
});

test('an explicit budget (LLM_MAX_TOKENS) and temperature (LLM_TEMPERATURE) are honored on every provider', async () => {
  for (const provider of ['claude', 'openai', 'gemini']) {
    await withLlm({ provider, model: MODEL[provider], maxTokens: 5000, temperature: 0.2 }, () => withFetch(answer(OK_REPLY[provider]), async (calls) => {
      await complete({ prompt: 'p' });
      assert.equal(budgetOf(provider, calls[0].body), 5000, `${provider} budget`);
      assert.equal(samplingHost(provider, calls[0].body).temperature, 0.2, `${provider} temperature`);
      if (provider === 'openai') assert.ok(!('max_tokens' in calls[0].body));
    }));
  }
});

test('an explicit LLM_TEMPERATURE=0 is sent (0 is a value, not "unset")', async () => {
  await withLlm({ temperature: 0 }, () => withFetch(answer(OK_REPLY.claude), async (calls) => {
    await complete({ prompt: 'p' });
    assert.equal(calls[0].body.temperature, 0);
  }));
});

// ── what comes back ─────────────────────────────────────────────────────────
test('a claude reply that opens with thinking returns only the answer text', async () => {
  await withFetch(answer({
    content: [{ type: 'thinking', thinking: 'Plan the beats first…', signature: 'sig' }, { type: 'text', text: '{"spec_version":1}' }],
    stop_reason: 'end_turn',
  }), async () => {
    assert.equal(await complete({ prompt: 'p' }), '{"spec_version":1}');
  });
});

test('stop_reason max_tokens → complete() rejects "truncated", naming LLM_MAX_TOKENS and the 16000 budget', async () => {
  await withFetch(answer({ content: [{ type: 'thinking', thinking: '…' }, { type: 'text', text: '{"spec_version":1,"shots":[' }], stop_reason: 'max_tokens' }), async (calls) => {
    await assert.rejects(complete({ prompt: 'p' }), reasonIs('truncated', /LLM_MAX_TOKENS[\s\S]*\b16000\b|\b16000\b[\s\S]*LLM_MAX_TOKENS/));
    assert.equal(calls.length, 1, 'a stop is a reply, not a transport error — no HTTP-level retry');
  });
  await withLlm({ maxTokens: 5000 }, () => withFetch(answer({ content: [], stop_reason: 'max_tokens' }), async () => {
    await assert.rejects(complete({ prompt: 'p' }), reasonIs('truncated', /\b5000\b/));
  }));
});

test('refusal → "refused"; blank text → "empty" (same engine-log wording); gemini block → "blocked"', async () => {
  await withFetch(answer({ content: [], stop_reason: 'refusal' }), async () => {
    await assert.rejects(complete({ prompt: 'p' }), reasonIs('refused'));
  });
  await withFetch(answer({ content: [{ type: 'text', text: '  ' }], stop_reason: 'end_turn' }), async () => {
    await assert.rejects(complete({ prompt: 'p' }), reasonIs('empty', /claude returned an empty completion/));
  });
  await withLlm({ provider: 'gemini', model: MODEL.gemini }, () => withFetch(answer({ promptFeedback: { blockReason: 'SAFETY' } }), async () => {
    await assert.rejects(complete({ prompt: 'p' }), reasonIs('blocked'));
  }));
  await withLlm({ provider: 'openai', model: MODEL.openai }, () => withFetch(answer({ choices: [{ message: { content: '' }, finish_reason: 'length' }] }), async () => {
    await assert.rejects(complete({ prompt: 'p' }), reasonIs('truncated', /\b25000\b/));
  }));
});

// ── completeWith: the init wizard's ai() shape ──────────────────────────────
test('completeWith without maxTokens/temperature sends the provider default budget and no temperature', async () => {
  for (const provider of ['claude', 'openai', 'gemini']) {
    await withFetch(answer(OK_REPLY[provider]), async (calls) => {
      const text = await completeWith({ provider, transport: 'api', model: MODEL[provider], apiKey: 'wizard-key', prompt: 'p', system: 's' });
      assert.equal(text, 'ok');
      assert.equal(budgetOf(provider, calls[0].body), { claude: 16000, openai: 25000, gemini: 32768 }[provider], `${provider} default budget`);
      assert.ok(!('temperature' in samplingHost(provider, calls[0].body)), `${provider}: no temperature`);
    });
  }
});

test('completeWith reads its provider/model/key from the call, never from config.llm', async () => {
  await withLlm({ provider: 'gemini', model: 'not-this-one', apiKey: 'not-this-key', temperature: 0.9, maxTokens: 7 }, () => withFetch(answer(OK_REPLY.claude), async (calls) => {
    await completeWith({ provider: 'claude', transport: 'api', model: MODEL.claude, apiKey: 'wizard-key', prompt: 'p' });
    assert.equal(calls[0].url, 'https://api.anthropic.com/v1/messages');
    assert.equal(calls[0].headers['x-api-key'], 'wizard-key');
    assert.equal(calls[0].body.model, MODEL.claude);
    assert.equal(calls[0].body.max_tokens, 16000);
    assert.ok(!('temperature' in calls[0].body));
  }));
});

// ── pingLlm: probe mode ─────────────────────────────────────────────────────
// The probe proves the key and the model id. A thinking model with a small budget may spend it all
// thinking and answer nothing — that is still a 2xx from a real model, i.e. success.
test('pingLlm succeeds on a 2xx with empty answer text — probeMaxTokens 1024, no temperature — every provider', async () => {
  for (const provider of ['claude', 'openai', 'gemini']) {
    await withFetch(answer(THOUGHT_ONLY[provider]), async (calls) => {
      const reply = await pingLlm({ provider, transport: 'api', model: MODEL[provider], apiKey: 'probe-key' });
      assert.equal(typeof reply, 'string', `${provider}: resolves with a string`);
      assert.equal(reply, '', `${provider}: the thinking is not the reply`);
      assert.equal(calls.length, 1, `${provider}: one request`);
      assert.equal(budgetOf(provider, calls[0].body), 1024, `${provider}: the probe budget`);
      assert.ok(!('temperature' in samplingHost(provider, calls[0].body)), `${provider}: no temperature on the probe`);
    });
  }
});

test('pingLlm returns the model\'s text when it does answer', async () => {
  await withFetch(answer(OK_REPLY.claude), async () => {
    assert.equal(await pingLlm({ provider: 'claude', transport: 'api', model: MODEL.claude, apiKey: 'probe-key' }), 'ok');
  });
});

// The probe is built from its own arguments: an LLM_TEMPERATURE or a planning-sized LLM_MAX_TOKENS in
// .env must not turn "Test connection" into the very HTTP 400 / large spend the probe avoids.
test('pingLlm never sends config.llm\'s temperature, and never more than probeMaxTokens', async () => {
  await withLlm({ temperature: 0.7, maxTokens: 50000 }, async () => {
    for (const provider of ['claude', 'openai', 'gemini']) {
      await withFetch(answer(OK_REPLY[provider]), async (calls) => {
        await pingLlm({ provider, transport: 'api', model: MODEL[provider], apiKey: 'probe-key' });
        assert.equal(budgetOf(provider, calls[0].body), 1024, `${provider}: the probe budget, not LLM_MAX_TOKENS`);
        assert.ok(!('temperature' in samplingHost(provider, calls[0].body)), `${provider}: no LLM_TEMPERATURE on the probe`);
      });
    }
  });
});

// …but an LLM_MAX_TOKENS BELOW the probe budget is the user's ceiling on every call, this paid check
// included: the probe asks for the smaller of the two. Callers pass the cap the planner will run
// with; without one, this process's config is the default.
test('pingLlm honours a cap below probeMaxTokens — passed in, or from config; an unusable one is no ceiling', async () => {
  const sent = async (args) => {
    let budget;
    await withFetch(answer(THOUGHT_ONLY.claude), async (calls) => {
      await pingLlm({ provider: 'claude', transport: 'api', model: MODEL.claude, apiKey: 'probe-key', ...args });
      budget = calls[0].body.max_tokens;
    });
    return budget;
  };
  assert.equal(await sent({ maxTokens: 64 }), 64, 'the caller\'s cap');
  assert.equal(await sent({ maxTokens: 1024 }), 1024);
  assert.equal(await sent({ maxTokens: 5000 }), 1024, 'a cap above the probe budget does not raise it');
  for (const unusable of [null, NaN, 0, -3, 64.5]) assert.equal(await sent({ maxTokens: unusable }), 1024, `maxTokens=${unusable}`);
  await withLlm({ maxTokens: 64 }, async () => {
    assert.equal(await sent({}), 64, 'omitted → config\'s LLM_MAX_TOKENS');
    assert.equal(await sent({ maxTokens: null }), 1024, 'an explicit null (the caller knows none is set) is not replaced by config\'s');
  });
  for (const provider of ['openai', 'gemini']) {
    await withFetch(answer(THOUGHT_ONLY[provider]), async (calls) => {
      await pingLlm({ provider, transport: 'api', model: MODEL[provider], apiKey: 'probe-key', maxTokens: 64 });
      assert.equal(budgetOf(provider, calls[0].body), 64, provider);
    });
  }
});

// The CLI wizard asks once before its first LLM call (the welcome promises a confirmation before
// anything costs money), and the paid check runs under the same cap its helpers honour. main() is
// TTY-only, so the question is pinned as a pure function and the wiring at the source.
test('init.js asks before the first paid LLM call, naming the ceilings; the check runs under the user\'s cap', async () => {
  const { paidLlmQuestion } = await import('../../src/cli/init.js');
  const api = paidLlmQuestion({ provider: 'claude', transport: 'api' });
  assert.match(api, /Your provider bills these calls/);
  assert.match(api, /one check of up to 1024 output tokens/);
  assert.match(api, /at most three short suggestions of up to 4096 each/);
  assert.doesNotMatch(api, /free/i);
  const capped = paidLlmQuestion({ provider: 'openai', transport: 'api', cap: 64 });
  assert.match(capped, /up to 64 output tokens/);
  assert.match(capped, /up to 64 each/);
  assert.match(paidLlmQuestion({ provider: 'gemini', transport: 'api', cap: 2000 }), /up to 1024 output tokens[\s\S]*up to 2000 each/);
  for (const unusable of [null, NaN, 0, 1.5]) assert.match(paidLlmQuestion({ provider: 'claude', transport: 'api', cap: unusable }), /up to 1024 output[\s\S]*up to 4096 each/);
  assert.match(api, /Each is a single request; none is re-sent\./);
  const cli = paidLlmQuestion({ provider: 'copilot', transport: 'cli' });
  assert.match(cli, /the copilot CLI/);
  // A CLI picks its own credential: its sign-in, or an API key already in the environment (one an
  // earlier setup saved is still loaded in this process) — so the notice must not promise the sign-in.
  assert.match(cli, /billed however that CLI is authenticated: its own sign-in, or an API key it finds in your environment/);
  assert.doesNotMatch(cli, /output tokens/, 'a CLI sets its own budget');

  const init = fs.readFileSync(path.join(ROOT, 'src/cli/init.js'), 'utf8');
  const cap = init.indexOf('const cap = tightestMaxTokens({ validOnly: true });');
  const ask = init.indexOf('if (!(await confirm(paidLlmQuestion({ provider, transport, cap }), true))) {');
  const ping = init.indexOf('await pingLlm({ provider, transport, model, apiKey, maxTokens: sessionCap(cap, tightestMaxTokens({ validOnly: true })), retries: 0 });');
  assert.ok(cap > 0 && ask > cap && ping > ask, 'cap → question → check, in that order');
  assert.ok(init.indexOf('aiAvailable = true;') > ping, 'the helpers are enabled only after a confirmed, successful check');
  assert.ok(init.includes('return completeWith({ ...aiCallArgs(llm, sessionCap(llm.approvedCap, tightestMaxTokens())), prompt, system, retries: 0 });'), 'the helpers are single requests too, under the approved ceiling');
  assert.ok(init.indexOf('chosen.approvedCap = cap;') > ask && init.indexOf('chosen.approvedCap = cap;') < ping, 'the quoted ceiling is kept for the session');
});

// The question quoted a ceiling. Settings changed while the wizard is open may lower what a helper
// runs under, never raise it — and an unusable value now still refuses the call.
test('init.js sessionCap: the approved ceiling, or the current one when lower; never higher', async () => {
  const { sessionCap, aiCallArgs } = await import('../../src/cli/init.js');
  assert.equal(sessionCap(64, null), 64, 'the cap was removed from the settings afterwards: the approved 64 holds');
  assert.equal(sessionCap(64, 5000), 64, 'raised afterwards: still 64');
  assert.equal(sessionCap(64, 16), 16, 'lowered afterwards: honoured');
  assert.equal(sessionCap(null, 900), 900, 'none when asked, one now');
  assert.equal(sessionCap(null, null), null);
  assert.equal(sessionCap(undefined, null), null, 'a declined / skipped check approved nothing');
  assert.ok(Number.isNaN(sessionCap(64, NaN)), 'an unusable current value is passed on, so aiCallArgs refuses');
  assert.equal(sessionCap(64, 0), 0);
  const llm = { provider: 'claude', transport: 'api', model: MODEL.claude, apiKey: 'k' };
  assert.equal(aiCallArgs(llm, sessionCap(64, null)).maxTokens, 64);
  assert.throws(() => aiCallArgs(llm, sessionCap(64, NaN)), /not a positive whole number/);
});

// The wizard's question promises single requests. A 503 (or a dropped connection) is normally re-sent
// — and behind a gateway that can be a second billed call — so `retries: 0` must really mean one POST.
test('retries: 0 sends exactly one request — completeWith and pingLlm; the defaults still retry', async () => {
  const busy = answer({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }, 503);
  const args = { provider: 'claude', transport: 'api', model: MODEL.claude, apiKey: 'k' };
  await withFetch(busy, (calls) => withFastTimers([], async () => {
    await assert.rejects(completeWith({ ...args, prompt: 'p', retries: 0 }), /^Error: HTTP 503\b|HTTP 503/);
    assert.equal(calls.length, 1, 'completeWith, retries: 0');
  }));
  await withFetch(busy, (calls) => withFastTimers([], async () => {
    await assert.rejects(pingLlm({ ...args, retries: 0 }), /HTTP 503/);
    assert.equal(calls.length, 1, 'pingLlm, retries: 0');
  }));
  await withFetch(dropped, (calls) => withFastTimers([], async () => {
    await assert.rejects(pingLlm({ ...args, retries: 0 }), (e) => e.reason === 'unreachable');
    assert.equal(calls.length, 1, 'a dropped connection is not re-sent either');
  }));
  await withFetch(busy, (calls) => withFastTimers([], async () => {
    await assert.rejects(pingLlm(args), /HTTP 503/);
    assert.equal(calls.length, 2, 'the setup check\'s default: one retry');
  }));
  // A 408 means the provider never got the whole request: it did not run, so it is re-sent like a
  // 429 — within the same retry budget, and not at all with retries off.
  const requestTimeout = answer({ error: { message: 'Request Timeout' } }, 408);
  await withFetch(requestTimeout, (calls) => withFastTimers([], async () => {
    await assert.rejects(completeWith({ ...args, prompt: 'p' }), /HTTP 408/);
    assert.equal(calls.length, 3, 'a 408 uses the retry budget');
  }));
  await withFetch(requestTimeout, (calls) => withFastTimers([], async () => {
    await assert.rejects(completeWith({ ...args, prompt: 'p', retries: 0 }), /HTTP 408/);
    assert.equal(calls.length, 1);
  }));
  let n = 0;
  await withFetch(() => (n++ === 0 ? requestTimeout() : answer(OK_REPLY.claude)()), (calls) => withFastTimers([], async () => {
    assert.equal(await completeWith({ ...args, prompt: 'p' }), 'ok', 'a transient 408 recovers');
    assert.equal(calls.length, 2);
  }));
  await withFetch(busy, (calls) => withFastTimers([], async () => {
    await assert.rejects(completeWith({ ...args, prompt: 'p' }), /HTTP 503/);
    assert.equal(calls.length, 3, 'the default: two retries');
  }));
});

// A 2xx with no JSON object behind it is not "the model said nothing" (which a re-ask might fix): cut
// short by a proxy it was already billed, and a captive portal answers the same page again.
test('a 2xx whose body is not a JSON object (empty, captive-portal HTML, cut-off JSON) → reason "malformed", one request', async () => {
  for (const raw of ['', '<html><body>Sign in to the hotel Wi-Fi</body></html>', '{"content":[', '[1,2]', '"ok"']) {
    await withFetch(() => new Response(raw, { status: 200, headers: { 'content-type': 'text/html' } }), async (calls) => {
      await assert.rejects(pingLlm({ provider: 'claude', transport: 'api', model: MODEL.claude, apiKey: 'probe-key' }), reasonIs('malformed', /HTTP 200[\s\S]*not a JSON reply[\s\S]*not retried/));
      await assert.rejects(complete({ prompt: 'p' }), reasonIs('malformed'));
      assert.equal(calls.length, 2, `${JSON.stringify(raw)}: one request per call`);
    });
  }
});

test('a 2xx JSON object that is not a completion (`{}`) fails the probe AND planning as "malformed" — one request each, no re-ask', async () => {
  for (const provider of ['claude', 'openai', 'gemini']) {
    await withLlm({ provider, model: MODEL[provider] }, () => withFetch(answer({}), async (calls) => {
      await assert.rejects(pingLlm({ provider, transport: 'api', model: MODEL[provider], apiKey: 'probe-key' }), reasonIs('malformed', /not a completion this app recognises/));
      await assert.rejects(complete({ prompt: 'p' }), reasonIs('malformed', /not a completion this app recognises/));
      assert.equal(calls.length, 2);
    }));
  }
});

// completeWith takes its knobs from the caller, not from .env — an explicit unusable value must not be
// swapped for the provider default (a larger, unasked-for budget) on its way to a paid request.
test('completeWith refuses an explicit unusable maxTokens / temperature before any request', async () => {
  for (const extra of [{ maxTokens: 0 }, { maxTokens: -1 }, { maxTokens: 1024.5 }, { maxTokens: NaN }, { maxTokens: '5000' }, { temperature: NaN }, { temperature: '0.7' }]) {
    await withFetch(answer(OK_REPLY.claude), async (calls) => {
      await assert.rejects(completeWith({ provider: 'claude', transport: 'api', model: MODEL.claude, apiKey: 'k', prompt: 'p', ...extra }), /nothing was sent/, JSON.stringify(extra));
      assert.equal(calls.length, 0, `${JSON.stringify(extra)}: refused before any fetch`);
    });
  }
  // absent (undefined / null) still means "the provider's budget, no temperature"
  await withFetch(answer(OK_REPLY.claude), async (calls) => {
    await completeWith({ provider: 'claude', transport: 'api', model: MODEL.claude, apiKey: 'k', prompt: 'p', maxTokens: null, temperature: null });
    assert.equal(calls[0].body.max_tokens, 16000);
    assert.ok(!('temperature' in calls[0].body));
  });
});

test('pingLlm / completeWith refuse a CLI-only provider over the API before any request', async () => {
  await withFetch(answer(OK_REPLY.claude), async (calls) => {
    await assert.rejects(pingLlm({ provider: 'copilot', transport: 'api', model: 'gpt-6.2-sol', apiKey: 'k' }), /CLI-only/);
    await assert.rejects(completeWith({ provider: 'copilot', transport: 'api', model: 'gpt-6.2-sol', apiKey: 'k', prompt: 'p' }), /CLI-only/);
    await withLlm({ provider: 'copilot', model: '' }, () => assert.rejects(complete({ prompt: 'p' }), /CLI-only/));
    assert.equal(calls.length, 0);
  });
});

test('pingLlm still fails on a bad key (non-2xx) — only the reply-content rules are relaxed', async () => {
  await withFetch(answer({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }, 401), async (calls) => {
    await assert.rejects(pingLlm({ provider: 'claude', transport: 'api', model: MODEL.claude, apiKey: 'bad-key' }), /HTTP 401/);
    assert.equal(calls.length, 1);
  });
});

// ── the temperature 400 hint ────────────────────────────────────────────────
const TEMP_400 = { type: 'error', error: { type: 'invalid_request_error', message: '`temperature` is not supported for this model; sampling parameters are fixed.' } };

test('an explicit temperature that the model rejects (HTTP 400) → "remove LLM_TEMPERATURE — <model> …", exactly one request', async () => {
  await withLlm({ temperature: 0.7 }, () => withFetch(answer(TEMP_400, 400), async (calls) => {
    await assert.rejects(complete({ prompt: 'p' }), (e) => {
      assert.ok(e.message.includes('remove LLM_TEMPERATURE — claude-opus-5-5 rejects sampling parameters'), e.message);
      assert.ok(e.cause instanceof Error, 'the original HTTP error is kept as the cause');
      assert.match(e.cause.message, /^HTTP 400\b/);
      return true;
    });
    assert.equal(calls.length, 1, 'a 400 is never retried — one request, one answer');
    assert.equal(calls[0].body.temperature, 0.7);
  }));
  await withLlm({ provider: 'openai', model: MODEL.openai, temperature: 0.7 }, () => withFetch(answer({ error: { message: 'Unsupported parameter: \'temperature\'', type: 'invalid_request_error' } }, 400), async (calls) => {
    await assert.rejects(complete({ prompt: 'p' }), /remove LLM_TEMPERATURE — gpt-6\.2-sol rejects sampling parameters/);
    assert.equal(calls.length, 1);
  }));
  // Gemini 4 ignores an in-range temperature but answers 400 to an out-of-range one. That model does
  // take a temperature, so "rejects sampling parameters" would be wrong: the fix is the value.
  await withLlm({ provider: 'gemini', model: MODEL.gemini, temperature: 5 }, () => withFetch(answer({ error: { code: 400, message: 'Invalid value at \'generation_config.temperature\' (5), must be in [0, 2]', status: 'INVALID_ARGUMENT' } }, 400), async (calls) => {
    await assert.rejects(complete({ prompt: 'p' }), (e) => {
      assert.match(e.message, /^LLM_TEMPERATURE=5 is outside the range gemini-4-neon accepts — fix it or remove it/);
      assert.doesNotMatch(e.message, /rejects sampling parameters/);
      assert.match(e.cause.message, /^HTTP 400\b/);
      return true;
    });
    assert.equal(calls.length, 1);
  }));
  await withLlm({ temperature: 1.5 }, () => withFetch(answer({ type: 'error', error: { type: 'invalid_request_error', message: 'temperature: range: 0..1' } }, 400), async () => {
    await assert.rejects(complete({ prompt: 'p' }), /LLM_TEMPERATURE=1\.5 is outside the range claude-opus-5-5 accepts/);
  }));
  // OpenAI's wording for a value past the limit: the model takes a temperature, just not this one
  const tooHigh = { error: { message: 'Invalid \'temperature\': decimal above maximum value. Expected a value <= 2, but got 3 instead.', type: 'invalid_request_error', param: 'temperature', code: 'decimal_above_max_value' } };
  await withLlm({ provider: 'openai', model: MODEL.openai, temperature: 3 }, () => withFetch(answer(tooHigh, 400), async (calls) => {
    await assert.rejects(complete({ prompt: 'p' }), (e) => {
      assert.match(e.message, /^LLM_TEMPERATURE=3 is outside the range gpt-6\.2-sol accepts — fix it or remove it/);
      assert.doesNotMatch(e.message, /rejects sampling parameters/);
      return true;
    });
    assert.equal(calls.length, 1);
  }));
});

// The hint must not claim more than the provider said. A 400 that names the temperature but says
// neither "not supported" nor "out of range" — or says both — gets the neutral wording, never
// "the model rejects sampling parameters" for a model that may take one.
test('a temperature 400 that says neither (or both) why → the neutral hint, the provider\'s own words kept', async () => {
  const bodies = [
    { error: { message: 'Invalid \'temperature\': expected a number.', type: 'invalid_request_error', param: 'temperature' } },
    { type: 'error', error: { type: 'invalid_request_error', message: 'temperature 3 is not supported; must be between 0 and 1' } },
  ];
  for (const body of bodies) {
    await withLlm({ temperature: 3 }, () => withFetch(answer(body, 400), async (calls) => {
      await assert.rejects(complete({ prompt: 'p' }), (e) => {
        assert.match(e.message, /^claude-opus-5-5 rejected LLM_TEMPERATURE=3 — fix it or remove it \(HTTP 400\b/);
        assert.doesNotMatch(e.message, /rejects sampling parameters|outside the range/);
        assert.match(e.cause.message, /^HTTP 400\b/, 'the engine still sees an HTTP error (no re-ask)');
        return true;
      });
      assert.equal(calls.length, 1);
    }));
  }
});

test('a temperature hint is for HTTP 400 only — a 404 naming the model is passed through as-is', async () => {
  await withLlm({ temperature: 0.7, model: 'claude-nope' }, () => withFetch(answer({ type: 'error', error: { type: 'not_found_error', message: 'model: claude-nope (temperature sampling not applicable)' } }, 404), async () => {
    await assert.rejects(complete({ prompt: 'p' }), (e) => {
      assert.match(e.message, /^HTTP 404\b/);
      assert.ok(!e.message.includes('remove LLM_TEMPERATURE'), e.message);
      return true;
    });
  }));
});

test('an HTTP error over the Gemini API never puts the key (a ?key= query parameter) in the message', async () => {
  const secret = 'AIza-SECRET-GEMINI-KEY-do-not-log';
  await withLlm({ provider: 'gemini', model: MODEL.gemini, apiKey: secret }, () => withFetch(answer({ error: { code: 400, message: 'Request contains an invalid argument.', status: 'INVALID_ARGUMENT' } }, 400), async (calls) => {
    assert.ok(calls.length === 0);
    await assert.rejects(complete({ prompt: 'p' }), (e) => {
      assert.match(e.message, /^HTTP 400\b/);
      assert.ok(!e.message.includes(secret), 'the error message carries no API key'); // never print it
      assert.ok(!String(e.cause?.message ?? '').includes(secret), 'nor does its cause');
      return true;
    });
    assert.ok(new URL(calls[0].url).searchParams.get('key') === secret, 'precondition: the key did ride the query');
  }));
});

// "Older ids typed into Custom… keep working": the id is sent as typed with the provider budget and no
// temperature — every parameter the request leaves out is optional on each API.
test('complete() with an id outside the catalog sends it as typed, with the provider budget and no temperature', async () => {
  await withLlm({ model: 'claude-sonnet-4-6' }, () => withFetch(answer(OK_REPLY.claude), async (calls) => {
    assert.equal(await complete({ prompt: 'p' }), 'ok');
    assert.equal(calls[0].body.model, 'claude-sonnet-4-6');
    assert.equal(calls[0].body.max_tokens, 16000);
    assert.ok(!('temperature' in calls[0].body));
  }));
  await withLlm({ provider: 'openai', model: 'gpt-5.1' }, () => withFetch(answer(OK_REPLY.openai), async (calls) => {
    assert.equal(await complete({ prompt: 'p' }), 'ok');
    assert.equal(calls[0].body.model, 'gpt-5.1');
    assert.equal(calls[0].body.max_completion_tokens, 25000);
    assert.ok(!('max_tokens' in calls[0].body) && !('temperature' in calls[0].body));
  }));
});

test('no hint when no temperature was sent, or when the 400 is about something else', async () => {
  // temperature unset (the default): the same 400 body passes through untouched
  await withFetch(answer(TEMP_400, 400), async (calls) => {
    await assert.rejects(complete({ prompt: 'p' }), (e) => {
      assert.match(e.message, /^HTTP 400\b/);
      assert.ok(!e.message.includes('remove LLM_TEMPERATURE'), 'nothing to remove — the user never set one');
      return true;
    });
    assert.equal(calls.length, 1);
    assert.ok(!('temperature' in calls[0].body), 'precondition: the default request carried no temperature');
  });
  // temperature set, but the 400 names another field
  await withLlm({ temperature: 0.7 }, () => withFetch(answer({ type: 'error', error: { type: 'invalid_request_error', message: 'max_tokens: must be at most 64000' } }, 400), async () => {
    await assert.rejects(complete({ prompt: 'p' }), (e) => {
      assert.ok(!e.message.includes('remove LLM_TEMPERATURE'), e.message);
      return true;
    });
  }));
});

// ── the output-limit 400 hint ───────────────────────────────────────────────
// The per-provider budget is larger than some older models' output limit; those reject it with a 400
// that only a hint turns into the one-line .env fix.
test('a 400 about the output budget → "set LLM_MAX_TOKENS to at most <model>\'s output limit", naming the budget sent', async () => {
  const bodies = {
    claude: { type: 'error', error: { type: 'invalid_request_error', message: 'max_tokens: 16000 > 8192, which is the maximum allowed number of output tokens' } },
    openai: { error: { message: 'max_completion_tokens is too large: 25000. This model supports at most 16384 completion tokens', type: 'invalid_request_error' } },
    gemini: { error: { code: 400, message: 'The maxOutputTokens value 32768 exceeds the maximum allowed for this model (8192)', status: 'INVALID_ARGUMENT' } },
  };
  for (const provider of ['claude', 'openai', 'gemini']) {
    await withLlm({ provider, model: `old-${provider}` }, () => withFetch(answer(bodies[provider], 400), async (calls) => {
      await assert.rejects(complete({ prompt: 'p' }), (e) => {
        assert.ok(e.message.startsWith(`set LLM_MAX_TOKENS to at most old-${provider}'s output limit`), e.message);
        assert.match(e.message, new RegExp(`\\b${{ claude: 16000, openai: 25000, gemini: 32768 }[provider]}-token budget`));
        assert.match(e.cause.message, /^HTTP 400\b/);
        return true;
      });
      assert.equal(calls.length, 1, `${provider}: a 400 is not retried`);
    }));
  }
});

test('the output-limit hint names an explicit LLM_MAX_TOKENS when that is the budget sent', async () => {
  await withLlm({ maxTokens: 50000 }, () => withFetch(answer({ type: 'error', error: { type: 'invalid_request_error', message: 'max_tokens: 50000 > 32000, which is the maximum allowed number of output tokens' } }, 400), async (calls) => {
    await assert.rejects(complete({ prompt: 'p' }), (e) => {
      assert.match(e.message, /^set LLM_MAX_TOKENS to at most claude-opus-5-5's output limit — it rejected the 50000-token budget/);
      return true;
    });
    assert.equal(calls[0].body.max_tokens, 50000);
  }));
});

// "input length and max_tokens exceed context limit" names max_tokens, but its fix is a shorter input
// (or a smaller budget than the model's OUTPUT limit) — the output-limit hint would send the user to a
// setting they may already satisfy. The provider's own diagnostic is kept, untouched.
// The hint is for a value over a limit. A 400 that names the budget field for another reason — the
// parameter itself is not taken — is not fixed by a smaller number, so it keeps the provider's words.
test('no output-limit hint when the 400 does not say the value is over a limit', async () => {
  const bodies = [
    { error: { message: 'Unsupported parameter: \'max_completion_tokens\' is not supported with this model.', type: 'invalid_request_error', param: 'max_completion_tokens' } },
    { error: { message: 'Invalid type for \'max_completion_tokens\': expected an integer.', type: 'invalid_request_error' } },
    // a MINIMUM: the value is too low, so "at most" would point the wrong way
    { error: { message: 'Invalid \'max_completion_tokens\': must be greater than or equal to 16.', type: 'invalid_request_error' } },
    { error: { message: 'max_completion_tokens is too small: the minimum value is 16', type: 'invalid_request_error' } },
    // the direction is not stated
    { error: { message: 'The value of max_completion_tokens is out of range', type: 'invalid_request_error' } },
  ];
  for (const body of bodies) {
    await withLlm({ provider: 'openai', model: MODEL.openai }, () => withFetch(answer(body, 400), async (calls) => {
      await assert.rejects(complete({ prompt: 'p' }), (e) => {
        assert.match(e.message, /^HTTP 400\b/);
        assert.doesNotMatch(e.message, /set LLM_MAX_TOKENS to at most/);
        return true;
      });
      assert.equal(calls.length, 1);
    }));
  }
});

// Retry-After comes as delay-seconds or as an HTTP-date. Read as a number only, the date form was
// "no advice": the retries were spent in a couple of seconds, before the limit lifted, and the
// planner — which no longer re-asks after a 429 — stopped.
test('Retry-After: delay-seconds and HTTP-date are both honoured before a retry', async () => {
  const now = Date.parse('2026-12-12T10:00:00Z');
  assert.equal(retryAfterMs('4', now), 4000);
  assert.equal(retryAfterMs(' 0.5 ', now), 500);
  assert.equal(retryAfterMs('Sat, 12 Dec 2026 10:00:04 GMT', now), 4000);
  assert.equal(retryAfterMs('Sat, 12 Dec 2026 09:59:00 GMT', now), 0, 'already past');
  for (const none of [null, undefined, '', 'soon', '-3']) assert.equal(retryAfterMs(none, now), 0, `"${none}" → back off on our own`);
  // on the wire: the wait before the retry is the advertised one, in either form
  for (const header of ['4', new Date(Date.now() + 4000).toUTCString()]) {
    let n = 0;
    const limited = () => (n++ === 0
      ? new Response(JSON.stringify({ error: { message: 'rate limited' } }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': header } })
      : answer(OK_REPLY.claude)());
    await withFetch(limited, (calls) => withFastTimers([], async (delays) => {
      assert.equal(await complete({ prompt: 'p' }), 'ok');
      assert.equal(calls.length, 2);
      const waited = delays.filter((d) => d !== DEFAULT_LLM_TIMEOUT_MS);
      assert.ok(waited.some((d) => d > 2500 && d <= 4000), `waited about 4 s for "${header}" (saw ${JSON.stringify(waited)})`);
      assert.ok(!waited.includes(800), 'not the 800 ms fallback');
    }));
  }
});

test('no output-limit hint on a 400 about the context window, even when it names the budget field', async () => {
  const bodies = [
    { type: 'error', error: { type: 'invalid_request_error', message: 'input length and `max_tokens` exceed context limit: 190000 + 16000 > 200000, decrease input length or `max_tokens` and try again' } },
    { error: { message: 'This model\'s maximum context length is 400000 tokens. However, you requested 410000 tokens (385000 in the messages, 25000 in max_completion_tokens). Please reduce the length of the messages.', type: 'invalid_request_error', code: 'context_length_exceeded' } },
    // the structured code alone says it — the message names only the budget field as the param
    { error: { message: 'Your request exceeded the model\'s limit. Please reduce your prompt and try again.', type: 'invalid_request_error', param: 'max_completion_tokens', code: 'context_length_exceeded' } },
  ];
  for (const body of bodies) {
    await withFetch(answer(body, 400), async (calls) => {
      await assert.rejects(complete({ prompt: 'p' }), (e) => {
        assert.match(e.message, /^HTTP 400\b/, 'the raw provider diagnostic');
        assert.ok(!e.message.includes('set LLM_MAX_TOKENS to at most'), e.message);
        return true;
      });
      assert.equal(calls.length, 1);
    });
  }
});

test('no output-limit hint on a 400 about something else', async () => {
  await withFetch(answer({ type: 'error', error: { type: 'invalid_request_error', message: 'messages: at least one message is required' } }, 400), async () => {
    await assert.rejects(complete({ prompt: 'p' }), (e) => {
      assert.match(e.message, /^HTTP 400\b/);
      return true;
    });
  });
});

// ── unusable knobs are refused before anything is sent ──────────────────────
test('an unparsable LLM_TEMPERATURE / LLM_MAX_TOKENS is refused by name, before any request', async () => {
  // 1024.5: every provider requires an integer budget, so a fraction would be an HTTP 400 at best
  for (const [patch, name] of [[{ temperature: NaN }, /LLM_TEMPERATURE/], [{ maxTokens: NaN }, /LLM_MAX_TOKENS/], [{ maxTokens: 0 }, /LLM_MAX_TOKENS/], [{ maxTokens: -100 }, /LLM_MAX_TOKENS/], [{ maxTokens: 1024.5 }, /LLM_MAX_TOKENS is set but is not a positive whole number/]]) {
    await withLlm(patch, () => withFetch(answer(OK_REPLY.claude), async (calls) => {
      await assert.rejects(complete({ prompt: 'p' }), name);
      assert.equal(calls.length, 0, `${JSON.stringify(patch)}: refused before any fetch`);
    }));
  }
});

// ── the HTTP deadline ───────────────────────────────────────────────────────
/** Record the delays handed to setTimeout while `fn` runs (postLlm arms its deadline there). */
const withTimerSpy = async (fn) => {
  const real = globalThis.setTimeout;
  const delays = [];
  globalThis.setTimeout = (cb, ms, ...rest) => { delays.push(ms); return real(cb, ms, ...rest); };
  try { return await fn(delays); } finally { globalThis.setTimeout = real; }
};
/** Like withTimerSpy, but a deadline listed in `shrink` fires after a few ms and a backoff sleep
 *  (under 60 s) at once — so a stall can be tested without waiting the real deadline out. */
const withFastTimers = async (shrink, fn) => {
  const real = globalThis.setTimeout;
  const delays = [];
  globalThis.setTimeout = (cb, ms, ...rest) => { delays.push(ms); return real(cb, shrink.includes(ms) ? 5 : ms < 60000 ? 0 : ms, ...rest); };
  try { return await fn(delays); } finally { globalThis.setTimeout = real; }
};
/** A request whose response never starts: it settles only when its abort signal fires (as undici's does). */
const neverAnswers = (_call, opts) => new Promise((_, reject) => {
  opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })));
});
/** A 200 whose body starts and then stalls forever — and ignores the abort signal, so only a deadline
 *  that is raced against the body read can end it. */
const stallsMidBody = () => new Response(new ReadableStream({
  start(c) { c.enqueue(new TextEncoder().encode('{"content":[{"type":"text","text":"{\\"spec_version')); },
}), { status: 200, headers: { 'content-type': 'application/json' } });
/** A connection that drops before any answer (undici's shape: TypeError "fetch failed"). */
const dropped = () => { throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) }); };

test('the LLM HTTP deadline applied is 290 s by default — under the 300 s at which Node\'s fetch stops waiting', async () => {
  assert.equal(DEFAULT_LLM_TIMEOUT_MS, 290000);
  assert.equal(resolveLlmTimeoutMs(config.llm.timeoutMs), 290000);
  await withFetch(answer(OK_REPLY.claude), () => withTimerSpy(async (delays) => {
    await complete({ prompt: 'p' });
    assert.ok(delays.includes(290000), `deadline armed at 290000 ms (saw ${JSON.stringify(delays)})`);
    assert.ok(!delays.includes(600000) && !delays.includes(180000), 'not the old 600 s / 180 s');
  }));
});

// The deadline used to stop at the response headers: a reply that stalled mid-body outlived it.
test('a reply that stalls mid-body ends at the deadline: reason "timeout", ONE request, not retried', async () => {
  await withFetch(stallsMidBody, (calls) => withFastTimers([DEFAULT_LLM_TIMEOUT_MS], async () => {
    await assert.rejects(complete({ prompt: 'p' }), (e) => {
      assert.equal(e.reason, 'timeout', `err.reason (message: ${e.message})`);
      assert.equal(e.provider, 'claude');
      assert.match(e.message, /within 290 s/);
      assert.match(e.message, /not retried/);
      assert.match(e.message, /may already have billed/);
      assert.match(e.message, /LLM_TIMEOUT_MS/);
      assert.match(e.message, /295 s/, 'names the ceiling');
      assert.match(e.message, /LLM_TRANSPORT=cli|faster model/, 'says what to do instead');
      return true;
    });
    assert.equal(calls.length, 1, 'a request past OUR deadline is never re-sent (it may already be billed)');
  }));
});

// An error status is the answer however its body fares: a 401 whose body stalls is a bad key, not a
// slow model — reporting a timeout would send the user after the wrong fix.
test('an HTTP error whose body never arrives keeps its status — not a timeout, one request', async () => {
  const stalled401 = () => new Response(new ReadableStream({ start() {} }), { status: 401, statusText: 'Unauthorized', headers: { 'content-type': 'application/json' } });
  await withFetch(stalled401, (calls) => withFastTimers([DEFAULT_LLM_TIMEOUT_MS], async () => {
    await assert.rejects(complete({ prompt: 'p' }), (e) => {
      assert.match(e.message, /^HTTP 401 Unauthorized\b/);
      assert.match(e.message, /error body did not arrive before the deadline/);
      assert.notEqual(e.reason, 'timeout');
      assert.doesNotMatch(e.message, /faster model|LLM_TIMEOUT_MS/);
      return true;
    });
    assert.equal(calls.length, 1);
  }));
});

test('a request whose headers never come ends at the deadline the same way — one request, reason "timeout"', async () => {
  for (const provider of ['claude', 'openai', 'gemini']) {
    await withLlm({ provider, model: MODEL[provider] }, () => withFetch(neverAnswers, (calls) => withFastTimers([DEFAULT_LLM_TIMEOUT_MS], async () => {
      await assert.rejects(complete({ prompt: 'p' }), reasonIs('timeout', new RegExp(`^${provider} did not finish answering`)));
      assert.equal(calls.length, 1, `${provider}: not retried`);
    })));
  }
});

test('a 429 / 5xx answer is retried (Retry-After honored), then the real answer is read', async () => {
  for (const status of [429, 500, 503]) {
    let n = 0;
    const impl = () => (++n === 1
      ? new Response(JSON.stringify({ type: 'error', error: { type: 'overloaded_error' } }), { status, headers: { 'retry-after': '2' } })
      : answer(OK_REPLY.claude)());
    await withFetch(impl, (calls) => withFastTimers([], async (delays) => {
      assert.equal(await complete({ prompt: 'p' }), 'ok');
      assert.equal(calls.length, 2, `HTTP ${status}: one retry`);
      assert.ok(delays.includes(2000), `HTTP ${status}: waited the Retry-After (saw ${JSON.stringify(delays)})`);
    }));
  }
});

test('a 5xx on every attempt: three requests (two retries), then "HTTP 503 …" — not a timeout', async () => {
  await withFetch(answer({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }, 503), (calls) => withFastTimers([], async () => {
    await assert.rejects(complete({ prompt: 'p' }), (e) => {
      assert.match(e.message, /^HTTP 503\b/);
      assert.notEqual(e.reason, 'timeout');
      return true;
    });
    assert.equal(calls.length, 3);
  }));
});

test('a connection that drops before the deadline is retried (up to twice), then "unreachable" names the dropped error', async () => {
  let n = 0;
  await withFetch(() => (++n === 1 ? dropped() : answer(OK_REPLY.claude)()), (calls) => withFastTimers([], async () => {
    assert.equal(await complete({ prompt: 'p' }), 'ok');
    assert.equal(calls.length, 2);
  }));
  await withFetch(dropped, (calls) => withFastTimers([], async () => {
    await assert.rejects(complete({ prompt: 'p' }), (e) => {
      assert.match(e.message, /fetch failed/);
      assert.equal(e.reason, 'unreachable', 'out of attempts — and not our deadline');
      assert.match(e.message, /after 3 attempts/);
      assert.match(e.message, /UND_ERR_SOCKET/, 'the network error code is named');
      assert.ok(!('cause' in e), 'no raw cause: a network error can carry the request URL (Gemini\'s key)');
      return true;
    });
    assert.equal(calls.length, 3);
  }));
});

/** A 2xx whose body starts and then breaks off (the connection dropped mid-reply). */
const breaksMidBody = (status = 200) => () => new Response(new ReadableStream({
  start(c) { c.enqueue(new TextEncoder().encode('{"content":[{"type":"text","text":"{\\"spec')); c.error(new TypeError('terminated')); },
}), { status, headers: { 'content-type': 'application/json' } });

// The provider answered 2xx: the completion was generated, and billed, before the body broke off.
// Sending it again would buy it twice — it fails once, typed, and the engine does not re-ask either.
test('a 2xx whose body breaks off is NOT re-sent: reason "interrupted", one request (complete, completeWith, probe)', async () => {
  const check = (e) => {
    assert.equal(e.reason, 'interrupted', e.message);
    assert.equal(e.provider, 'claude');
    assert.match(e.message, /HTTP 200/);
    assert.match(e.message, /not retried/);
    assert.match(e.message, /may have billed/);
    return true;
  };
  await withFetch(breaksMidBody(), (calls) => withFastTimers([], async () => {
    await assert.rejects(complete({ prompt: 'p' }), check);
    assert.equal(calls.length, 1);
  }));
  await withFetch(breaksMidBody(), (calls) => withFastTimers([], async () => {
    await assert.rejects(completeWith({ provider: 'claude', transport: 'api', model: MODEL.claude, apiKey: 'k', prompt: 'p' }), check);
    assert.equal(calls.length, 1);
  }));
  await withFetch(breaksMidBody(), (calls) => withFastTimers([], async () => {
    await assert.rejects(pingLlm({ provider: 'claude', transport: 'api', model: MODEL.claude, apiKey: 'k' }), check);
    assert.equal(calls.length, 1);
  }));
});

test('a 4xx whose error body breaks off still fails on its status (one request, "HTTP 400 …")', async () => {
  await withFetch(breaksMidBody(400), (calls) => withFastTimers([], async () => {
    await assert.rejects(complete({ prompt: 'p' }), (e) => {
      assert.match(e.message, /^HTTP 400\b/);
      assert.match(e.message, /could not be read/);
      assert.notEqual(e.reason, 'interrupted');
      return true;
    });
    assert.equal(calls.length, 1);
  }));
});

// Gemini's key rides the URL, and a proxy's page, an error body or a network error may echo that URL.
test('no error message carries the API key — an echoed URL in a 200 page, a 400 body or a network error', async () => {
  const secret = 'AIza-SECRET/KEY+echo=';
  const echoedUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:generateContent?key=${encodeURIComponent(secret)}`;
  const cases = [
    () => new Response(`<html>Blocked: ${echoedUrl}</html>`, { status: 200 }), // malformed
    () => new Response(JSON.stringify({ error: { code: 400, message: `bad request for ${echoedUrl} (key ${secret})` } }), { status: 400 }), // HTTP 400
    () => { throw new TypeError(`Failed to parse URL from ${echoedUrl}`); }, // unreachable
    () => new Response(new ReadableStream({ start(c) { c.error(new TypeError(`terminated ${echoedUrl}`)); } }), { status: 200 }), // interrupted
  ];
  for (const impl of cases) {
    await withLlm({ provider: 'gemini', model: MODEL.gemini, apiKey: secret }, () => withFetch(impl, () => withFastTimers([], async () => {
      await assert.rejects(complete({ prompt: 'p' }), (e) => {
        for (const m of [e.message, String(e.cause?.message ?? ''), String(e.stack ?? '')]) {
          assert.ok(!m.includes(secret) && !m.includes(encodeURIComponent(secret)), 'no API key in the error');
        }
        assert.ok(!('cause' in e) || !String(e.cause?.message ?? '').includes('key='), 'no raw cause carrying the URL');
        return true;
      });
    })));
  }
});

test('an HTTP error message never carries the Gemini key, on a retried 5xx either', async () => {
  const secret = 'AIza-SECRET-GEMINI-KEY-retry';
  await withLlm({ provider: 'gemini', model: MODEL.gemini, apiKey: secret }, () => withFetch(answer({ error: { code: 503, message: 'unavailable' } }, 503), () => withFastTimers([], async () => {
    await assert.rejects(complete({ prompt: 'p' }), (e) => {
      assert.match(e.message, /^HTTP 503\b/);
      assert.ok(!e.message.includes(secret), 'no API key in the message');
      return true;
    });
  })));
});

// Someone is waiting on "Test connection": the probe spends ≤ probeMaxTokens and must not inherit the
// planning deadline.
test('pingLlm uses the short probe deadline (60 s per request), not the planning one', async () => {
  assert.deepEqual(PROBE_TIMEOUT, { retries: 1, timeoutMs: 60000 });
  await withFetch(answer(OK_REPLY.claude), () => withTimerSpy(async (delays) => {
    await pingLlm({ provider: 'claude', transport: 'api', model: MODEL.claude, apiKey: 'probe-key' });
    assert.ok(delays.includes(60000), `probe deadline armed at 60000 ms (saw ${JSON.stringify(delays)})`);
    assert.ok(!delays.includes(DEFAULT_LLM_TIMEOUT_MS), 'not the planning deadline');
  }));
});

test('a stalled probe ends at ITS deadline — one request, reason "timeout", worded for the setup check', async () => {
  for (const impl of [stallsMidBody, neverAnswers]) {
    await withFetch(impl, (calls) => withFastTimers([PROBE_TIMEOUT.timeoutMs], async () => {
      await assert.rejects(pingLlm({ provider: 'claude', transport: 'api', model: MODEL.claude, apiKey: 'probe-key' }), (e) => {
        assert.equal(e.reason, 'timeout', e.message);
        assert.match(e.message, /setup check within 60 s/);
        assert.match(e.message, /not retried/);
        assert.doesNotMatch(e.message, /LLM_TIMEOUT_MS/, 'the probe does not use LLM_TIMEOUT_MS — naming it would mislead');
        return true;
      });
      assert.equal(calls.length, 1);
    }));
  }
});

test('a probe whose connection drops is retried once (two requests), then fails', async () => {
  await withFetch(dropped, (calls) => withFastTimers([], async () => {
    await assert.rejects(pingLlm({ provider: 'claude', transport: 'api', model: MODEL.claude, apiKey: 'probe-key' }), /fetch failed/);
    assert.equal(calls.length, 2);
  }));
});

/** complete() in a fresh process (config.js snapshots env at import) with a stubbed fetch; reports the
 *  delays handed to setTimeout and the stderr log. No network. */
const completeInChild = (env) => {
  const script = `
    globalThis.fetch = async () => new Response(JSON.stringify({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }), { status: 200 });
    const realTimeout = globalThis.setTimeout; const delays = [];
    globalThis.setTimeout = (cb, ms, ...rest) => { delays.push(ms); return realTimeout(cb, ms, ...rest); };
    const { complete } = await import(${JSON.stringify(pathToFileURL(LLM_PATH).href)});
    const text = await complete({ prompt: 'p' });
    await complete({ prompt: 'p' });
    globalThis.setTimeout = realTimeout;
    process.stdout.write(JSON.stringify({ text, delays }));
  `;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30000,
    env: {
      PATH: process.env.PATH,
      DOTENV_CONFIG_PATH: process.env.DOTENV_CONFIG_PATH, // neutralized above
      LOG_LEVEL: 'warn',
      LLM_PROVIDER: 'claude', LLM_TRANSPORT: 'api', LLM_API_KEY: 'test-key',
      ...env,
    },
  });
  assert.equal(res.status, 0, `child failed: ${res.stderr}`);
  return { ...JSON.parse(res.stdout), stderr: res.stderr };
};

test('LLM_TIMEOUT_MS overrides the applied deadline (fresh process, stubbed fetch, no network)', () => {
  const out = completeInChild({ LLM_TIMEOUT_MS: '1000' });
  assert.equal(out.text, 'ok');
  assert.ok(out.delays.includes(1000), `deadline armed at LLM_TIMEOUT_MS=1000 (saw ${JSON.stringify(out.delays)})`);
  assert.ok(!out.delays.includes(DEFAULT_LLM_TIMEOUT_MS), 'the default does not override an explicit LLM_TIMEOUT_MS');
  assert.doesNotMatch(out.stderr, /LLM_TIMEOUT_MS/, 'no clamp warning for a value under the ceiling');
});

test('an LLM_TIMEOUT_MS above 295 s is clamped to 295 s, with ONE warning that says why', () => {
  const out = completeInChild({ LLM_TIMEOUT_MS: '600000' });
  assert.equal(out.text, 'ok');
  assert.ok(out.delays.includes(MAX_LLM_TIMEOUT_MS), `deadline armed at 295000 ms (saw ${JSON.stringify(out.delays)})`);
  assert.ok(!out.delays.includes(600000), 'never the unreachable 600 s');
  const warnings = out.stderr.split('\n').filter((l) => l.includes('LLM_TIMEOUT_MS=600000'));
  assert.equal(warnings.length, 1, `one clamp warning across two calls (stderr: ${out.stderr})`);
  assert.match(warnings[0], /300 s/);
});

// ── call-site canaries ──────────────────────────────────────────────────────
const srcFiles = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const p = path.join(dir, e.name);
  return e.isDirectory() ? srcFiles(p) : e.name.endsWith('.js') ? [p] : [];
});

test('init.js ai() sends what aiCallArgs builds — no temperature, no budget of its own', () => {
  const init = fs.readFileSync(path.join(ROOT, 'src/cli/init.js'), 'utf8');
  const ai = init.match(/async function ai\([^)]*\)\s*\{([\s\S]*?)\n\}/);
  assert.ok(ai, 'found init.js ai()');
  // Its whole request comes from aiCallArgs (whose wire shape the next test pins with the fetch
  // stub), plus the prompt and retries: 0 — nothing else may ride along.
  assert.ok(/completeWith\(\{\s*\.\.\.aiCallArgs\(llm[,)]/.test(ai[1]), 'ai() builds its arguments with aiCallArgs');
  assert.ok(!/temperature|maxTokens\s*:/.test(ai[1]), 'ai() adds neither a temperature nor a budget of its own');
});

// The wizard's helpers bill the user's LLM. Each gets a modest ceiling of its own (HELPER_MAX_TOKENS —
// not the planning budget, and not the old 700 a thinking model could spend before writing a word),
// and an LLM_MAX_TOKENS the user already set (a re-run of init) holds there too when it is lower.
test('init.js aiCallArgs: the helper budget, or the user\'s LLM_MAX_TOKENS when that is lower — never the planning budget', async () => {
  const { aiCallArgs, HELPER_MAX_TOKENS } = await import('../../src/cli/init.js');
  assert.equal(HELPER_MAX_TOKENS, 4096);
  const llm = { provider: 'claude', transport: 'api', model: MODEL.claude, apiKey: 'wizard-key', modelToSave: '' };
  assert.deepEqual(aiCallArgs(llm, 4000), { provider: 'claude', transport: 'api', model: MODEL.claude, apiKey: 'wizard-key', maxTokens: 4000 });
  // null = no cap set (passing undefined would run the default, tightestMaxTokens — pinned separately below)
  const args = aiCallArgs(llm, null);
  assert.equal(args.maxTokens, 4096, 'no cap → the helper budget');
  assert.equal(aiCallArgs(llm, 50000).maxTokens, 4096, 'a planning-sized cap does not raise a helper\'s ceiling');
  assert.equal(aiCallArgs(llm, 64).maxTokens, 64);
  assert.ok(!('temperature' in args), 'never a temperature');
  assert.ok(!('modelToSave' in args), 'only completeWith\'s own arguments');
  // SET but unusable: the planner refuses it, so the helpers must not quietly run on a larger budget
  // in its place — it throws, and the wizard turns its AI helpers off.
  for (const unusable of [NaN, 0, -5, 1024.5]) {
    assert.throws(() => aiCallArgs(llm, unusable), /LLM_MAX_TOKENS \(in the environment or in \.env\) is not a positive whole number/, String(unusable));
  }
  // A CLI takes no output budget and the planner ignores the cap there, so neither is the wizard's
  // business on that transport — not even an unusable one.
  for (const v of [4000, NaN, 1024.5, null]) {
    assert.deepEqual(aiCallArgs({ ...llm, transport: 'cli', apiKey: undefined }, v), { provider: 'claude', transport: 'cli', model: MODEL.claude, apiKey: undefined }, `cli, cap ${v}`);
  }
  // and on the wire
  await withFetch(answer(OK_REPLY.claude), async (calls) => {
    await completeWith({ ...aiCallArgs(llm, 4000), prompt: 'p', system: 's' });
    await completeWith({ ...aiCallArgs(llm, null), prompt: 'p', system: 's' });
    assert.equal(calls[0].body.max_tokens, 4000, 'the user\'s cap');
    assert.equal(calls[1].body.max_tokens, 4096, 'the helper budget — not the 16000 planning budget');
  });
});

// The wizard edits ROOT/.env, but config.js's dotenv loads the launch directory's .env (or
// DOTENV_CONFIG_PATH's) into the environment, beside anything the shell exported. Which of the two
// the user meant cannot be told apart reliably, so the wizard honours the LOWER cap: a ceiling that
// is too low costs a fallback text, one that is too high costs money. Injected text only — never a real .env.
test('init.js tightestMaxTokens: the lowest LLM_MAX_TOKENS of the environment and the project\'s settings file', async () => {
  const { tightestMaxTokens } = await import('../../src/cli/init.js');
  const none = 'OTHER=1\n';
  const file1000 = 'LLM_MAX_TOKENS=1000\n';
  // neither place sets one → no cap
  assert.equal(tightestMaxTokens({ env: {}, envText: none }), null);
  assert.equal(tightestMaxTokens({ env: {}, envText: '' }), null, 'no settings file at all');
  // only one place sets it
  assert.equal(tightestMaxTokens({ env: { LLM_MAX_TOKENS: '64' }, envText: none }), 64, 'an export / a loaded env file');
  assert.equal(tightestMaxTokens({ env: {}, envText: file1000 }), 1000, 'the project\'s settings file');
  // both: the lower one, whichever place holds it
  assert.equal(tightestMaxTokens({ env: { LLM_MAX_TOKENS: '9999' }, envText: file1000 }), 1000, 'a launch directory\'s larger cap does not lift the project\'s');
  assert.equal(tightestMaxTokens({ env: { LLM_MAX_TOKENS: '64' }, envText: file1000 }), 64, 'an exported cap below the project\'s holds');
  assert.equal(tightestMaxTokens({ env: { LLM_MAX_TOKENS: '1000' }, envText: file1000 }), 1000, 'started inside the project: the same value twice');
  // config.js's rules: blank → unset; a value that does not parse stays unusable (aiCallArgs refuses it)
  assert.equal(tightestMaxTokens({ env: { LLM_MAX_TOKENS: '' }, envText: 'LLM_MAX_TOKENS=\n' }), null);
  assert.ok(Number.isNaN(tightestMaxTokens({ env: {}, envText: 'LLM_MAX_TOKENS=lots\n' })));
  // …and an unusable value in EITHER place wins over a usable one in the other: never guess past it
  assert.ok(Number.isNaN(tightestMaxTokens({ env: { LLM_MAX_TOKENS: '500' }, envText: 'LLM_MAX_TOKENS=lots\n' })));
  assert.equal(tightestMaxTokens({ env: { LLM_MAX_TOKENS: '1000.5' }, envText: file1000 }), 1000.5);
  assert.equal(tightestMaxTokens({ env: { LLM_MAX_TOKENS: '0' }, envText: file1000 }), 0);
  // validOnly — the paid setup check, which runs before the helpers' refusal: the smallest USABLE cap.
  // A shell cap of 16 beside a settings file that says "oops" must still hold the check to 16.
  const oops = 'LLM_MAX_TOKENS=oops\n';
  assert.equal(tightestMaxTokens({ env: { LLM_MAX_TOKENS: '16' }, envText: oops, validOnly: true }), 16);
  assert.equal(tightestMaxTokens({ env: { LLM_MAX_TOKENS: 'oops' }, envText: file1000, validOnly: true }), 1000);
  assert.equal(tightestMaxTokens({ env: { LLM_MAX_TOKENS: '64' }, envText: file1000, validOnly: true }), 64, 'both usable: still the lower');
  assert.equal(tightestMaxTokens({ env: { LLM_MAX_TOKENS: 'oops' }, envText: oops, validOnly: true }), null, 'nothing usable: no ceiling to hold');
  assert.equal(tightestMaxTokens({ env: {}, envText: none, validOnly: true }), null);
});

// On a first run there is no .env yet: the wizard seeds it from .env.example, so a cap a deployment
// put in that template is the project's cap from the first paid call on. The settings text is read
// through readEnvFileOrExample — the same source the wizard writes from.
test('init.js tightestMaxTokens: a first run reads the .env.example the .env will be seeded from', async () => {
  const { tightestMaxTokens } = await import('../../src/cli/init.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kva-init-cap-'));
  try {
    assert.equal(tightestMaxTokens({ env: {}, root }), null, 'neither file');
    fs.writeFileSync(path.join(root, '.env.example'), 'LLM_MAX_TOKENS=64\n');
    assert.equal(tightestMaxTokens({ env: {}, root }), 64, 'the template, while there is no .env');
    assert.equal(tightestMaxTokens({ env: { LLM_MAX_TOKENS: '5000' }, root, validOnly: true }), 64);
    fs.writeFileSync(path.join(root, '.env'), 'LLM_MAX_TOKENS=900\n');
    assert.equal(tightestMaxTokens({ env: {}, root }), 900, 'once .env exists it is the settings file');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// aiCallArgs with the cap OMITTED resolves it through tightestMaxTokens, which reads ROOT/.env — a
// developer's real file — so the default is pinned at the source instead of being run here.
test('init.js aiCallArgs: an omitted cap is tightestMaxTokens()', () => {
  const init = fs.readFileSync(path.join(ROOT, 'src/cli/init.js'), 'utf8');
  assert.match(init, /export function aiCallArgs\(\{[^}]*\},\s*maxTokens = tightestMaxTokens\(\)\)/);
  assert.ok(init.includes('export function tightestMaxTokens({ env = process.env, root = ROOT, envText = readEnvFileOrExample(root).text, validOnly = false } = {})'), 'tightestMaxTokens reads the real environment and the project\'s settings file by default');
});

// Enter accepts the shown default and saves LLM_MODEL blank, so a fresh install follows a later default
// refresh. A TYPED id is a deliberate pin and is saved as typed — even when it equals today's default.
test('init.js modelAnswer: Enter → saves blank (resolves the default for the probe); a typed id → saved as typed', async () => {
  const { modelAnswer } = await import('../../src/cli/init.js');
  const cases = [
    ['claude', '', { model: 'claude-opus-5-5', save: '' }], // Enter on the offered default
    ['claude', '   ', { model: 'claude-opus-5-5', save: '' }],
    ['openai', '', { model: 'gpt-6.2-sol', save: '' }],
    ['gemini', '', { model: 'gemini-4-neon', save: '' }],
    ['claude', undefined, { model: 'claude-opus-5-5', save: '' }],
    ['claude', 'claude-opus-5-5', { model: 'claude-opus-5-5', save: 'claude-opus-5-5' }], // typed = today's default: still a pin
    ['claude', ' claude-sonnet-5-5 ', { model: 'claude-sonnet-5-5', save: 'claude-sonnet-5-5' }],
    ['openai', 'claude-opus-5-5', { model: 'claude-opus-5-5', save: 'claude-opus-5-5' }],
    ['copilot', '', { model: '', save: '' }], // Copilot rides its CLI's own default
    ['copilot', 'claude-sonnet-5.5', { model: 'claude-sonnet-5.5', save: 'claude-sonnet-5.5' }],
  ];
  for (const [provider, raw, want] of cases) assert.deepEqual(modelAnswer(provider, raw), want, `${provider} ${JSON.stringify(raw)}`);
  // main() is TTY-only, so the wiring is pinned at the source: the saved value is the typed answer.
  const init = fs.readFileSync(path.join(ROOT, 'src/cli/init.js'), 'utf8');
  assert.match(init, /updates\.LLM_MODEL\s*=\s*llm\.modelToSave;/);
  assert.match(init, /const \{ model, save: modelToSave \} = modelAnswer\(provider, raw\);/);
});

// main() is TTY-only: pin that an unusable cap switches the AI helpers off (their fallbacks run),
// right after the LLM step and before the first helper.
test('init.js turns the AI helpers off when aiCallArgs refuses the configured cap', () => {
  const init = fs.readFileSync(path.join(ROOT, 'src/cli/init.js'), 'utf8');
  const gate = init.indexOf('try { aiCallArgs(llm); } catch (e) { aiAvailable = false;');
  assert.ok(gate > 0, 'the gate exists');
  assert.ok(gate > init.indexOf('llm = await configureLlm();') && gate < init.indexOf('const preset = await resolvePreset(intent);'), 'between Step 3 and the first helper');
});

test('pingLlm\'s doc comment states an honest cost: no "free", no "1-token"', () => {
  const lines = fs.readFileSync(LLM_PATH, 'utf8').split('\n');
  const at = lines.findIndex((l) => /^export (async )?function pingLlm\b/.test(l));
  assert.ok(at > 0, 'found pingLlm');
  // the contiguous comment lines directly above the declaration (/** … */ or // style)
  let from = at;
  while (from > 0 && /^\s*(\/\*\*?|\*|\/\/)/.test(lines[from - 1])) from--;
  const doc = lines.slice(from, at).join('\n');
  assert.ok(doc.trim(), 'pingLlm keeps a doc comment (its success rule is not obvious from the code)');
  assert.doesNotMatch(doc, /\bfree\b/i, 'the probe spends real (small, capped) tokens');
  assert.doesNotMatch(doc, /1-token|one-token|~\s*1 token|single token/i, 'thinking models spend more than one token');
});
