// runAgent re-asks once when a reply "could not be parsed". A typed stop from the API layer (truncated,
// refused, blocked, context), a request that ran out its deadline (timeout) or broke off after a 2xx
// (interrupted), or an HTTP 400 is not a parse problem: the same prompt at the same budget stops, runs
// as long or is rejected the same way, so a re-ask only bills a second call. Those are rethrown after
// ONE request; an unparsable reply keeps its one re-ask.
//
// No network, no keys, no spend: the api transport runs against a stubbed globalThis.fetch, and every
// planner input dir is an empty temp dir.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { neutralizeDotenv } from '../helpers/env.js';

neutralizeDotenv();
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kva-engine-llm-stops-'));
const dirs = Object.fromEntries(['profiles', 'refs', 'environments', 'voices'].map((n) => [n, path.join(tmpRoot, n)]));
for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true });

// Env BEFORE the dynamic import: config.js snapshots it.
Object.assign(process.env, {
  LOG_LEVEL: 'error',
  PROFILES_DIR: dirs.profiles, ELEMENTS_REFERENCES_DIR: dirs.refs, ENVIRONMENTS_DIR: dirs.environments, VOICES_DIR: dirs.voices,
  LLM_PROVIDER: 'claude', LLM_TRANSPORT: 'api', LLM_API_KEY: 'test-key', LLM_MODEL: '',
});
for (const k of ['LLM_TEMPERATURE', 'LLM_MAX_TOKENS', 'LLM_TIMEOUT_MS', 'LLM_SSH_HOST', 'LLM_CLI_BIN', 'LLM_CLI_ARGS']) delete process.env[k];

const { runEngine, reviseSpec } = await import('../../src/lib/engine.js');
const { loadGoldenSpec } = await import('../helpers/fixtures.js');
const { DEFAULT_LLM_TIMEOUT_MS } = await import('../../src/lib/llm.js');
const config = (await import('../../config.js')).default; // the SAME instance llm.js reads

const realFetch = globalThis.fetch;
globalThis.fetch = async (url) => { throw new Error(`engine-llm-stops.test.js: unexpected real fetch to ${new URL(String(url)).origin}`); };
test.after(() => { globalThis.fetch = realFetch; fs.rmSync(tmpRoot, { recursive: true, force: true }); });

/** Count requests while `fn` runs, answering each with `json` at `status`. */
const withReply = async (json, status, fn) => {
  const prev = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; return new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } }); };
  try { await fn(); } finally { globalThis.fetch = prev; }
  return calls;
};
const run = () => runEngine({ brief: 'x', runDir: path.join(tmpRoot, `run-${Math.random().toString(36).slice(2)}`), maxFix: 0, maxQc: 0 });

test('a truncated reply is rethrown after one request, still naming LLM_MAX_TOKENS and the budget', async () => {
  const calls = await withReply({ content: [{ type: 'text', text: '{"spec_version":"1.0","proj' }], stop_reason: 'max_tokens' }, 200, async () => {
    await assert.rejects(run(), (e) => {
      assert.equal(e.reason, 'truncated');
      assert.match(e.message, /^Agent 0 \(/);
      assert.match(e.message, /LLM_MAX_TOKENS/);
      assert.match(e.message, /\b16000\b/);
      assert.doesNotMatch(e.message, /could not return a valid spec JSON/);
      return true;
    });
  });
  assert.equal(calls, 1, 'no "could not be parsed" re-ask at the same budget');
});

test('a refused reply is rethrown after one request, keeping err.reason and err.provider', async () => {
  const calls = await withReply({ content: [], stop_reason: 'refusal' }, 200, async () => {
    await assert.rejects(run(), (e) => {
      assert.equal(e.reason, 'refused');
      assert.equal(e.provider, 'claude');
      assert.equal(e.cause?.reason, 'refused', 'the original typed error is kept as the cause');
      return true;
    });
  });
  assert.equal(calls, 1);
});

test('a blocked reply (OpenAI content_filter) is rethrown after one request', async () => {
  const saved = { provider: config.llm.provider, model: config.llm.model };
  Object.assign(config.llm, { provider: 'openai', model: 'gpt-6.2-sol' });
  try {
    const calls = await withReply({ choices: [{ message: { content: '{"spec_version":"1.0"' }, finish_reason: 'content_filter' }] }, 200, async () => {
      await assert.rejects(run(), (e) => {
        assert.equal(e.reason, 'blocked');
        assert.equal(e.provider, 'openai');
        return true;
      });
    });
    assert.equal(calls, 1);
  } finally { Object.assign(config.llm, saved); }
});

// A blank reply is the one typed stop that a re-ask CAN fix (a transient empty answer), so it keeps
// the same single re-ask an unparsable reply gets — and no more.
test('an empty reply keeps its one re-ask (two requests, then the parse failure)', async () => {
  const calls = await withReply({ content: [{ type: 'thinking', thinking: '…' }, { type: 'text', text: '  ' }], stop_reason: 'end_turn' }, 200, async () => {
    await assert.rejects(run(), (e) => {
      assert.match(e.message, /could not return a valid spec JSON/);
      assert.match(e.message, /empty completion/);
      return true;
    });
  });
  assert.equal(calls, 2);
});

test('an HTTP 400 (with or without a hint) is rethrown after one request', async () => {
  const body = { type: 'error', error: { type: 'invalid_request_error', message: 'max_tokens: 16000 > 8192, the maximum for this model' } };
  const calls = await withReply(body, 400, async () => {
    await assert.rejects(run(), (e) => {
      assert.match(e.message, /set LLM_MAX_TOKENS to at most claude-opus-5-5's output limit/);
      assert.match(e.cause?.cause?.message ?? '', /^HTTP 400\b/);
      return true;
    });
  });
  assert.equal(calls, 1, 'neither fetchRetry nor the engine re-sends a 400');
});

// The provider ended the reply for a reason of its own and sent nothing: that is not a blank answer to
// ask for again — the same request meets the same end.
test('a reply the provider did not finish (Gemini UNEXPECTED_TOOL_CALL) is rethrown after one request', async () => {
  const saved = { provider: config.llm.provider, model: config.llm.model };
  Object.assign(config.llm, { provider: 'gemini', model: 'gemini-4-neon' });
  try {
    const calls = await withReply({ candidates: [{ content: { parts: [] }, finishReason: 'UNEXPECTED_TOOL_CALL' }] }, 200, async () => {
      await assert.rejects(run(), (e) => {
        assert.equal(e.reason, 'stopped');
        assert.equal(e.provider, 'gemini');
        assert.match(e.message, /^Agent 0 \(/);
        assert.match(e.message, /UNEXPECTED_TOOL_CALL/);
        assert.doesNotMatch(e.message, /could not return a valid spec JSON|empty completion/);
        return true;
      });
    });
    assert.equal(calls, 1, 'not treated as an empty answer');
  } finally { Object.assign(config.llm, saved); }
});

// The revision router falls back to the content agent when it ANSWERS without usable tags. A terminal
// stop is not that: carrying on would buy an agent call that meets the same stop — or succeeds, and
// edits a block the feedback was never routed to.
test('a terminal stop on the revision router stops the revision — no fallback to the content agent', async () => {
  const revise = () => reviseSpec({ spec: loadGoldenSpec(), runDir: path.join(tmpRoot, `rev-${Math.random().toString(36).slice(2)}`), feedback: 'louder rain', maxFix: 0, maxQc: 0 });
  // the router's own reply is cut off at the budget (the tags are in it, but it is not a whole answer)
  let calls = await withReply({ content: [{ type: 'text', text: '{"tags":["audio"' }], stop_reason: 'max_tokens' }, 200, async () => {
    await assert.rejects(revise(), (e) => {
      assert.equal(e.reason, 'truncated');
      assert.equal(e.provider, 'claude');
      assert.match(e.message, /^Revision router: /);
      assert.match(e.message, /LLM_MAX_TOKENS/);
      return true;
    });
  });
  assert.equal(calls, 1, 'the router call only');
  // an HTTP error is terminal too
  calls = await withReply({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }, 401, async () => {
    await assert.rejects(revise(), (e) => {
      assert.match(e.message, /^Revision router: HTTP 401\b/);
      return true;
    });
  });
  assert.equal(calls, 1);
  // a BLANK router reply is not terminal: the fallback still runs (router, then the content agent
  // and its one re-ask — which, answered blank as well, fail as the agent's own parse failure)
  calls = await withReply({ content: [{ type: 'text', text: ' ' }], stop_reason: 'end_turn' }, 200, async () => {
    await assert.rejects(revise(), (e) => {
      assert.doesNotMatch(e.message, /^Revision router/);
      assert.match(e.message, /could not return a valid spec JSON/);
      return true;
    });
  });
  assert.equal(calls, 3, 'router + content agent + its re-ask');
});

// A setup that cannot send (an unusable LLM_MAX_TOKENS or LLM_TEMPERATURE, no key) is the same on the
// second try: the planner stops on the setting's own message rather than re-asking and then reporting
// "could not return a valid spec JSON".
test('an unusable setup stops the planner at once with the setting\'s message, and sends nothing', async () => {
  const saved = { maxTokens: config.llm.maxTokens, temperature: config.llm.temperature, apiKey: config.llm.apiKey };
  const cases = [
    [{ maxTokens: 1024.5 }, /LLM_MAX_TOKENS is set but is not a positive whole number/],
    [{ maxTokens: NaN }, /LLM_MAX_TOKENS is set but is not a positive whole number/],
    [{ temperature: NaN }, /LLM_TEMPERATURE is set but is not a usable number/],
    [{ apiKey: '' }, /No LLM API key set for provider "claude"/],
  ];
  try {
    for (const [patch, message] of cases) {
      Object.assign(config.llm, saved, patch);
      const calls = await withReply({ content: [{ type: 'text', text: '{}' }], stop_reason: 'end_turn' }, 200, async () => {
        await assert.rejects(run(), (e) => {
          assert.equal(e.reason, 'config', JSON.stringify(patch));
          assert.match(e.message, /^Agent 0 \(/);
          assert.match(e.message, message);
          assert.doesNotMatch(e.message, /could not return a valid spec JSON/);
          return true;
        });
      });
      assert.equal(calls, 0, `nothing is sent (${JSON.stringify(patch)})`);
    }
  } finally { Object.assign(config.llm, saved); }
});

// The input outgrew the model's window: the re-ask prompt is the same input plus a note — longer still.
test('a context-window overflow is rethrown after one request, telling the user to shorten the input', async () => {
  const calls = await withReply({ content: [{ type: 'text', text: '{"spec_version":"1.0","pro' }], stop_reason: 'model_context_window_exceeded' }, 200, async () => {
    await assert.rejects(run(), (e) => {
      assert.equal(e.reason, 'context');
      assert.equal(e.provider, 'claude');
      assert.match(e.message, /^Agent 0 \(/);
      assert.match(e.message, /shorten the input/);
      assert.doesNotMatch(e.message, /could not return a valid spec JSON/);
      return true;
    });
  });
  assert.equal(calls, 1);
});

// A request that ran out its deadline may already be billed: llm.js does not re-send it, and the
// planner must not re-ask either (a second full-length call at the same deadline).
test('a request that hits its deadline is rethrown after ONE request (reason "timeout")', async () => {
  const prevFetch = globalThis.fetch;
  const realTimeout = globalThis.setTimeout;
  let calls = 0;
  // never answers; settles only when the abort signal fires — and the deadline fires in a few ms
  globalThis.fetch = async (_url, opts) => { calls++; return new Promise((_, reject) => opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))); };
  globalThis.setTimeout = (cb, ms, ...rest) => realTimeout(cb, ms === DEFAULT_LLM_TIMEOUT_MS ? 5 : ms, ...rest);
  try {
    await assert.rejects(run(), (e) => {
      assert.equal(e.reason, 'timeout');
      assert.equal(e.provider, 'claude');
      assert.match(e.message, /^Agent 0 \(/);
      assert.match(e.message, /not retried/);
      assert.match(e.message, /LLM_TIMEOUT_MS/);
      assert.doesNotMatch(e.message, /could not return a valid spec JSON/);
      return true;
    });
  } finally { globalThis.fetch = prevFetch; globalThis.setTimeout = realTimeout; }
  assert.equal(calls, 1, 'neither llm.js nor the engine re-sends a request past its deadline');
});

// The provider answered 2xx, then the body broke off: the completion was already generated (and
// billed), so neither llm.js nor the planner sends it again.
test('a 2xx reply that breaks off mid-body is rethrown after ONE request (reason "interrupted")', async () => {
  const prevFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"content":[')); c.error(new TypeError('terminated')); } }), { status: 200 });
  };
  try {
    await assert.rejects(run(), (e) => {
      assert.equal(e.reason, 'interrupted');
      assert.match(e.message, /^Agent 0 \(/);
      assert.doesNotMatch(e.message, /could not return a valid spec JSON/);
      return true;
    });
  } finally { globalThis.fetch = prevFetch; }
  assert.equal(calls, 1);
});

// llm.js already retried a 429/5xx (twice) and a dropped connection (twice). A planner re-ask would
// start a second round of those — six POSTs for one agent instead of three.
test('an HTTP error that outlasted llm.js\'s retries is final: three requests, not six', async () => {
  const realTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (cb, ms, ...rest) => realTimeout(cb, ms < 60000 ? 0 : ms, ...rest); // skip backoff sleeps
  try {
    const calls = await withReply({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }, 503, async () => {
      await assert.rejects(run(), (e) => {
        assert.match(e.message, /^Agent 0 \(.*\): HTTP 503\b/);
        assert.doesNotMatch(e.message, /could not return a valid spec JSON/);
        return true;
      });
    });
    assert.equal(calls, 3);
    // …and a 401/404 is the same answer on a re-ask too
    const calls401 = await withReply({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }, 401, async () => {
      await assert.rejects(run(), /HTTP 401/);
    });
    assert.equal(calls401, 1);
  } finally { globalThis.setTimeout = realTimeout; }
});

test('a connection that never got through (unreachable after llm.js\'s retries) is final: three requests', async () => {
  const prevFetch = globalThis.fetch;
  const realTimeout = globalThis.setTimeout;
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new TypeError('fetch failed'); };
  globalThis.setTimeout = (cb, ms, ...rest) => realTimeout(cb, ms < 60000 ? 0 : ms, ...rest);
  try {
    await assert.rejects(run(), (e) => {
      assert.equal(e.reason, 'unreachable');
      assert.doesNotMatch(e.message, /could not return a valid spec JSON/);
      return true;
    });
  } finally { globalThis.fetch = prevFetch; globalThis.setTimeout = realTimeout; }
  assert.equal(calls, 3);
});

// A 200 whose body is cut-off JSON was generated (and billed) already: no re-ask.
test('a 2xx whose body is not JSON is final (reason "malformed"): one request', async () => {
  const prevFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; return new Response('{"content":[', { status: 200 }); };
  try {
    await assert.rejects(run(), (e) => {
      assert.equal(e.reason, 'malformed');
      assert.doesNotMatch(e.message, /could not return a valid spec JSON/);
      return true;
    });
  } finally { globalThis.fetch = prevFetch; }
  assert.equal(calls, 1);
});

test('an unparsable reply still gets its one re-ask', async () => {
  const calls = await withReply({ content: [{ type: 'text', text: 'Sure! Here is your plan.' }], stop_reason: 'end_turn' }, 200, async () => {
    await assert.rejects(run(), /could not return a valid spec JSON/);
  });
  assert.equal(calls, 2);
});
