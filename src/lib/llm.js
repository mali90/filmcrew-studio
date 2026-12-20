// Provider-agnostic LLM layer for the engine. One `complete({prompt, system}) -> text`
// dispatches on config.llm.provider × transport:
//   transport 'api' — HTTP call to the provider (Anthropic | OpenAI/Codex | Gemini). Most portable.
//   transport 'cli' — spawn a logged-in agent CLI (claude | codex | gemini), locally or over SSH.
// Adding a provider = one entry in PROVIDERS below; nothing else in the engine changes.
import { spawn } from 'node:child_process';
import config from '../../config.js';
import log from './logger.js';
import { curatedFor } from './models.js';
import { debugBody, sleep } from './util.js';

const LLM = config.llm;

// One LLM HTTP call is non-streaming: the provider sends no header until the whole reply is written,
// and a thinking model can work past 180 s before that. But Node's built-in fetch gives up waiting
// for response headers at 300 s (undici's headersTimeout), whatever our own deadline says, and
// reports it as a dropped connection — so a deadline past that never fired: the call died at 300 s
// and was re-sent, and re-billed. The API transport's deadline therefore stays below that limit; a
// run that needs longer should use the CLI transport or a faster model.
export const DEFAULT_LLM_TIMEOUT_MS = 290000;
export const MAX_LLM_TIMEOUT_MS = 295000;

/** LLM_TIMEOUT_MS when it is a positive finite number, clamped to MAX_LLM_TIMEOUT_MS (Node's fetch
 *  stops waiting at 300 s); else the default. Pure. */
export function resolveLlmTimeoutMs(raw) {
  return Number.isFinite(raw) && raw > 0 ? Math.min(raw, MAX_LLM_TIMEOUT_MS) : DEFAULT_LLM_TIMEOUT_MS;
}

/** A usable output budget: a positive whole number of tokens (every provider's API requires an
 *  integer, so 1024.5 is as unusable as "lots"). Pure; the wizard applies the same rule. */
export function isValidMaxTokens(v) {
  return Number.isSafeInteger(v) && v > 0;
}

const LLM_TIMEOUT = { retries: 2, timeoutMs: resolveLlmTimeoutMs(LLM.timeoutMs) };
// The setup probe (pingLlm) spends at most probeMaxTokens, so it never needs the thinking-run timeout;
// someone is waiting on "Test connection", and a planning-sized deadline would leave it spinning.
export const PROBE_TIMEOUT = { retries: 1, timeoutMs: 60000 };

/** Simple {{var}} substitution for prompt templates. */
export function renderTemplate(tpl, vars) {
  return tpl.replace(/\{\{(\w+)\}\}/g, (_, k) => (vars[k] ?? '').toString());
}

/** Pull the first balanced JSON object out of arbitrary model text (strips ``` fences + prose). */
export function extractJson(text) {
  if (typeof text !== 'string') return text;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1] : text;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1) throw new Error('No JSON object found in model output');
  return JSON.parse(candidate.slice(start, end + 1));
}

// ── Provider adapters ────────────────────────────────────────────────────────
// transport 'api': each HTTP provider has a pure `request()` (→ {url, headers, body}), a `read()`
// (reply JSON → {text, stop, detail}) and a `blank()` (is a reply with no answer text and no stop a
// genuinely EMPTY answer, or one this adapter cannot read?). buildApiRequest / readApiCompletion below
// apply the shared rules (output budget, temperature only when set, typed stops) and callApi() does
// the one POST. `sampling` is `{temperature}` or `{}`; `budget` is already resolved.
const PROVIDERS = {
  claude: {
    keyEnv: 'ANTHROPIC_API_KEY',
    cliBin: 'claude',
    npmPackage: '@anthropic-ai/claude-code',
    installMethod: 'native', // Anthropic's official installer (curl|bash), not npm — see cli-install.js
    cliArgs: (model) => ['-p', '--model', model],
    // Current Anthropic models answer HTTP 400 to temperature/top_p/top_k, and they always think —
    // the thinking counts against max_tokens, hence the large per-provider budget.
    request: ({ model, system, prompt, sampling, budget, apiKey }) => ({
      url: 'https://api.anthropic.com/v1/messages',
      headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: {
        model,
        max_tokens: budget,
        ...sampling,
        ...(system ? { system } : {}),
        messages: [{ role: 'user', content: prompt }],
      },
    }),
    // The reply opens with thinking / redacted_thinking blocks; only `text` blocks are the answer.
    read(json) {
      const blocks = Array.isArray(json.content) ? json.content : [];
      const text = blocks.filter((b) => b?.type === 'text').map((b) => textOf(b.text)).join('').trim();
      if (json.stop_reason === 'refusal') return { text, stop: 'refused', detail: 'stop_reason "refusal"' };
      if (json.stop_reason === 'max_tokens') return { text, stop: 'truncated' };
      // The input plus the reply outgrew the model's context window: the text is cut off mid-answer,
      // and it is the INPUT that has to shrink — a larger output budget only makes it worse.
      if (json.stop_reason === 'model_context_window_exceeded') return { text, stop: 'context', detail: 'stop_reason "model_context_window_exceeded"' };
      return abnormalEnd(text, json.stop_reason, CLAUDE_END) ?? { text };
    },
    // An empty answer: a `content` array holding nothing but thinking blocks and (blank) text blocks.
    // Any other block — a renamed answer block, a tool call — is something this adapter did not read.
    blank: (json) => Array.isArray(json.content) && json.content.every((b) => b && typeof b === 'object'
      && (b.type === 'thinking' || b.type === 'redacted_thinking' || (b.type === 'text' && typeof b.text === 'string'))),
    envelopeField: '`content` array of text / thinking blocks',
    api: (args) => callApi('claude', args),
  },

  openai: {
    keyEnv: 'OPENAI_API_KEY',
    cliBin: 'codex',
    npmPackage: '@openai/codex',
    cliArgs: (model) => (model ? ['exec', '--model', model] : ['exec']),
    // GPT-6.x on Chat Completions wants temperature omitted; max_tokens is deprecated for
    // max_completion_tokens, and reasoning spends that same budget.
    request: ({ model, system, prompt, sampling, budget, apiKey }) => ({
      url: 'https://api.openai.com/v1/chat/completions',
      headers: { Authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: {
        model,
        messages: [...(system ? [{ role: 'system', content: system }] : []), { role: 'user', content: prompt }],
        max_completion_tokens: budget,
        ...sampling,
      },
    }),
    // A budget spent on reasoning comes back as finish_reason "length" with empty content — a stop,
    // not an answer. But "length" is also what a full CONTEXT window looks like, and raising the output
    // budget cannot fix that one: `usage.completion_tokens` (reasoning included) below the budget that
    // was sent means the window ran out first. Without a usage figure the message names both fixes.
    read(json, { budget } = {}) {
      const choice = json.choices?.[0];
      const text = textOf(choice?.message?.content).trim();
      const refusal = choice?.message?.refusal;
      if (refusal) return { text, stop: 'refused', detail: JSON.stringify(String(refusal).slice(0, 300)) };
      if (choice?.finish_reason === 'length') {
        const used = json.usage?.completion_tokens;
        if (!Number.isFinite(used) || !Number.isFinite(budget)) {
          return { text, stop: 'truncated', detail: 'or, if the input is very long, the model\'s context window ran out instead: then shorten the input' };
        }
        return used < budget
          ? { text, stop: 'context', detail: `finish_reason "length" after ${used} of the ${budget} output tokens allowed` }
          : { text, stop: 'truncated' };
      }
      if (choice?.finish_reason === 'content_filter') return { text, stop: 'blocked', detail: 'finish_reason "content_filter"' };
      return abnormalEnd(text, choice?.finish_reason, OPENAI_END) ?? { text };
    },
    // An empty answer: a first choice whose message has `content` '' or null and nothing else that
    // could be the answer under another name.
    blank: (json) => {
      const choice = Array.isArray(json.choices) ? json.choices[0] : undefined;
      const m = isRecord(choice) ? choice.message : undefined;
      return isRecord(m) && (typeof m.content === 'string' || m.content === null)
        && holdsOnly(choice, OPENAI_CHOICE_KEYS) && holdsOnly(m, OPENAI_MESSAGE_KEYS);
    },
    envelopeField: '`choices[0].message.content`',
    api: (args) => callApi('openai', args),
  },

  gemini: {
    keyEnv: 'GEMINI_API_KEY',
    cliBin: 'gemini',
    npmPackage: '@google/gemini-cli',
    cliArgs: (model) => ['-m', model],
    // Gemini 4: maxOutputTokens covers thinking + answer; sampling params are ignored (HTTP 400 when
    // out of range).
    request: ({ model, system, prompt, sampling, budget, apiKey }) => ({
      url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
      headers: { 'content-type': 'application/json' },
      body: {
        ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { maxOutputTokens: budget, ...sampling },
      },
    }),
    // Parts flagged `thought: true` are reasoning, not answer. A blocked prompt has no candidates.
    // BLOCK_REASON_UNSPECIFIED is the enum's "not set": the candidate's own finish reason decides.
    read(json) {
      const reason = json.promptFeedback?.blockReason;
      const block = typeof reason === 'string' && reason && reason !== 'BLOCK_REASON_UNSPECIFIED' ? reason : null;
      const cand = json.candidates?.[0];
      const parts = Array.isArray(cand?.content?.parts) ? cand.content.parts : [];
      const text = parts.filter((p) => p?.thought !== true).map((p) => textOf(p?.text)).join('').trim();
      if (block) return { text, stop: 'blocked', detail: `promptFeedback.blockReason "${block}"` };
      if (typeof cand?.finishReason === 'string' && GEMINI_BLOCKED.test(cand.finishReason)) return { text, stop: 'blocked', detail: `finishReason "${cand.finishReason}"` };
      if (cand?.finishReason === 'MAX_TOKENS') return { text, stop: 'truncated' };
      return abnormalEnd(text, cand?.finishReason, GEMINI_END) ?? { text };
    },
    // An empty answer: a first candidate that ended (a finishReason) or has a `content`, holding
    // nothing but known fields; the content nothing but `role` and `parts`; every part a text part
    // (a thought, or blank). A budget stop may leave `content` or its `parts` out altogether.
    blank: (json) => {
      const cand = Array.isArray(json.candidates) ? json.candidates[0] : undefined;
      if (!isRecord(cand) || !holdsOnly(cand, GEMINI_CANDIDATE_KEYS)) return false;
      const content = cand.content;
      if (content === undefined) return typeof cand.finishReason === 'string';
      if (!isRecord(content) || !holdsOnly(content, GEMINI_CONTENT_KEYS)) return false;
      return content.parts === undefined || (Array.isArray(content.parts) && content.parts.every((p) => isRecord(p) && typeof p.text === 'string'));
    },
    envelopeField: '`candidates[0]` with text parts',
    api: (args) => callApi('gemini', args),
  },

  // GitHub Copilot CLI (`copilot`). CLI-only here — no plain chat HTTP API in this wrapper.
  // The prompt is piped via stdin (no size limit); do NOT pass -p (that would ignore stdin).
  // Auth is GitHub's (run `copilot` once to log in, or set GITHUB_TOKEN). Set LLM_MODEL to a
  // Copilot model id (e.g. claude-sonnet-5.5, gpt-6.2-sol); omit to use Copilot's default model.
  copilot: {
    keyEnv: 'GITHUB_TOKEN',
    cliOnly: true,
    cliBin: 'copilot',
    npmPackage: '@github/copilot',
    cliArgs: (model) => (model ? ['--model', model] : []),
    api() { throw new Error('Provider "copilot" is the GitHub Copilot CLI — set LLM_TRANSPORT=cli (no chat HTTP API).'); },
  },
};

// Gemini finish reasons that mean "withheld", not "finished": SAFETY and its siblings, their IMAGE_
// variants (the model picker lists image-capable models too), and LANGUAGE — the reply was stopped
// for an unsupported language. Partial text beside any of them is not an answer.
const GEMINI_BLOCKED = /SAFETY|PROHIBITED_CONTENT|BLOCKLIST|SPII|RECITATION|LANGUAGE/;
// What the part of a reply that carries the answer may hold when the answer is EMPTY (see `blank`
// and holdsOnly): the answer field itself plus the provider's metadata. Anything else with content
// in it could be the answer under a name these adapters do not read.
const OPENAI_CHOICE_KEYS = new Set(['index', 'message', 'finish_reason', 'logprobs', 'content_filter_results']);
const OPENAI_MESSAGE_KEYS = new Set(['role', 'content', 'refusal', 'annotations']);
const GEMINI_CANDIDATE_KEYS = new Set(['content', 'finishReason', 'finishMessage', 'index', 'safetyRatings', 'citationMetadata', 'tokenCount',
  'avgLogprobs', 'logprobsResult', 'groundingMetadata', 'groundingAttributions', 'urlContextMetadata', 'urlRetrievalMetadata']);
const GEMINI_CONTENT_KEYS = new Set(['role', 'parts']);

// How each provider names a FINISHED answer. Every other end reason is a stop of some kind — the
// typed ones each adapter maps itself, and the rest `stopped` (see abnormalEnd).
const CLAUDE_END = { field: 'stop_reason', normal: new Set(['end_turn', 'stop_sequence']) };
const OPENAI_END = { field: 'finish_reason', normal: new Set(['stop']) };
const GEMINI_END = { field: 'finishReason', normal: new Set(['STOP', 'FINISH_REASON_UNSPECIFIED']) };

const textOf = (v) => (typeof v === 'string' ? v : '');
const llmError = (provider, reason, message) => Object.assign(new Error(message), { reason, provider });
const isRecord = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
/** True when `obj` carries nothing outside `known`. A field that cannot be an answer does not count:
 *  null, a number, a boolean, or an empty string / array / object — so a new numeric or empty
 *  metadata field from the provider does not turn every blank reply into an unreadable one. */
const holdsOnly = (obj, known) => Object.entries(obj).every(([k, v]) => known.has(k) || v == null
  || typeof v === 'number' || typeof v === 'boolean' || v === ''
  || (typeof v === 'object' && Object.keys(v).length === 0));

/**
 * The `stopped` result for a reply whose end reason is neither a finished answer (`end.normal`) nor
 * one of the typed stops the adapter already handled; null when the reply stands — a normal end, or
 * no reason given at all. Text before such an end is not a finished answer, and with no text the
 * provider has said why there is none, so the reply is neither handed on nor asked for again. Only
 * the listed ends count as an answer: providers keep adding abnormal ones (tool calls — which these
 * requests, sending no tools, can never legitimately get — image blocks, …) far more often than a
 * new way to say "done".
 */
function abnormalEnd(text, reason, end) {
  if (typeof reason !== 'string' || !reason || end.normal.has(reason)) return null;
  return { text, stop: 'stopped', detail: `${end.field} "${reason}"` };
}

/** The provider's HTTP adapter, or a throw naming it (copilot is CLI-only; unknown is unknown). */
function httpAdapter(provider) {
  const p = Object.hasOwn(PROVIDERS, provider) ? PROVIDERS[provider] : null;
  if (!p) {
    const http = Object.keys(PROVIDERS).filter((k) => PROVIDERS[k].request);
    throw new Error(`Unknown provider "${provider}" — no HTTP adapter (use: ${http.join(' | ')}).`);
  }
  if (!p.request) throw new Error(`Provider "${provider}" has no HTTP adapter — it is CLI-only (set LLM_TRANSPORT=cli).`);
  return p;
}

/** The output budget: an explicit LLM_MAX_TOKENS that is a positive whole number, else the provider
 *  default from models.js (sized for thinking models — a small global number would leave the answer
 *  cut off or empty). */
function outputBudget(provider, maxTokens) {
  return isValidMaxTokens(maxTokens) ? maxTokens : curatedFor(provider).maxTokens;
}

/**
 * The HTTP request for one completion. Pure (reads no config or env), so the wire shape is pinned per
 * provider by unit tests. `body` is plain data — the caller JSON.stringify()s it. A temperature is
 * sent only when it is a real number (an explicit 0 included): current models reject or ignore one.
 * @returns {{url: string, headers: Record<string, string>, body: object}}
 */
export function buildApiRequest(provider, { model, system, prompt, temperature, maxTokens, apiKey } = {}) {
  const p = httpAdapter(provider);
  const sampling = Number.isFinite(temperature) ? { temperature } : {};
  return p.request({ model, system, prompt, sampling, budget: outputBudget(provider, maxTokens), apiKey });
}

/**
 * The answer text of one HTTP reply. Pure. Thinking blocks/parts are dropped; a refusal, a content
 * block, a full context window, a stop at the budget, an end the provider did not mark as a finished
 * answer or a blank answer throws a typed error (`err.reason` refused | blocked | context | truncated
 * | stopped | empty, `err.provider`), so the engine never parses half a JSON plan as if it were
 * whole. A reply with no answer text and no stop is `empty` only when the adapter's `blank()` says
 * it holds nothing else either; otherwise — not a JSON object, `{}`, a renamed field, an answer block
 * of an unknown kind, a gateway's own JSON — it is `malformed`: unlike a blank answer, a re-ask
 * cannot fix that.
 * `maxTokens` is the budget that was sent (the truncated message names it). `probe` (the setup check)
 * only needs proof that a real model answered, so it returns the text instead of throwing wherever
 * the model said something or said why not: an answer, any typed stop (a thinking model may spend the
 * small probe budget before it writes a word), or a genuinely empty answer (''). It applies the SAME
 * blank-or-malformed rule as planning, so a reply planning could not read cannot pass the check.
 */
export function readApiCompletion(provider, json, { maxTokens, probe = false } = {}) {
  const p = httpAdapter(provider);
  // An empty 2xx or an HTML page (proxy, captive portal) is no reply at all — not even for the probe.
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw llmError(provider, 'malformed', `${provider} did not return a completion (the reply was not a JSON object)`);
  }
  const budget = outputBudget(provider, maxTokens);
  const { text, stop, detail } = p.read(json, { budget });
  if (!text && !stop && !p.blank(json)) {
    throw llmError(provider, 'malformed',
      `${provider} returned a reply that is not a completion this app recognises (no ${p.envelopeField}) — ` +
      'the provider\'s API may have changed, or something in between answered for it');
  }
  if (probe) return text;
  if (stop === 'refused') throw llmError(provider, 'refused', `${provider} refused the request (${detail})`);
  if (stop === 'blocked') throw llmError(provider, 'blocked', `${provider} blocked the completion (${detail})`);
  if (stop === 'context') {
    throw llmError(provider, 'context',
      `${provider} stopped because the request filled the model's context window (${detail}) — shorten the input ` +
      '(the brief, the cast profiles); raising LLM_MAX_TOKENS will not help');
  }
  if (stop === 'truncated') {
    throw llmError(provider, 'truncated',
      `${provider} stopped at the output budget (${budget} tokens, thinking included) — raise LLM_MAX_TOKENS${detail ? ` (${detail})` : ''}`);
  }
  if (stop === 'stopped') {
    throw llmError(provider, 'stopped',
      `${provider} did not finish the reply (${detail})${text ? ' — the text before it is not a finished answer' : ' and sent no answer'}`);
  }
  if (!text) throw llmError(provider, 'empty', `${provider} returned an empty completion`);
  return text;
}

/** `text` with API keys taken out — the caller's own key wherever it appears (raw or URL-encoded), and
 *  any `key=` / `api_key=` query value: Gemini's key rides the URL, and an error page or a network
 *  error may echo that URL back. Applied to everything postLlm puts in a message or a log line. */
function redact(text, secret) {
  let out = String(text ?? '');
  if (secret) for (const s of new Set([secret, encodeURIComponent(secret)])) out = out.split(s).join('[redacted]');
  return out.replace(/([?&](?:key|api_key|apikey|access_token)=)[^&\s"'<>]+/gi, '$1[redacted]');
}

/** The URL as it may appear in a message: origin + path. Gemini's API key rides the query string. */
function shortUrl(u) {
  try {
    const x = new URL(u);
    return `${x.origin}${x.pathname}`;
  } catch {
    return '(unparsable url)';
  }
}

/**
 * How long a Retry-After header asks to wait, in ms; 0 when it is absent, unreadable or already past
 * (the caller then backs off on its own). Both forms the header may take: delay-seconds ("4") and an
 * HTTP-date ("Wed, 21 Oct 2026 07:28:00 GMT") — read as a number only, the date form came out as
 * "no advice" and the retries were spent before the limit lifted. Pure (exported for tests).
 */
export function retryAfterMs(value, now = Date.now()) {
  const text = String(value ?? '').trim();
  if (!text) return 0;
  if (/^\d+(?:\.\d+)?$/.test(text)) return Number(text) * 1000;
  const at = Date.parse(text);
  return Number.isFinite(at) && at > now ? at - now : 0;
}

/**
 * One LLM POST → the parsed reply body. The LLM's own helper rather than util.js's fetchJson, whose
 * abort timer stops at the response headers (a reply that stalls mid-body outlived it) and which
 * re-sends after its own abort — re-billing a call the provider may already have run. Here ONE
 * deadline per request covers sending it, the headers and the whole body, and when it fires the call
 * is NOT retried: it throws `err.reason = 'timeout'` with `timeoutMessage`. A 2xx whose body then
 * breaks off was generated (and billed) already, so it throws `err.reason = 'interrupted'` instead of
 * being sent again; so does a success status whose body is not a JSON object (`malformed`). Retried,
 * up to `retries` times with backoff: an HTTP 408 / 429 / 5xx answer, and a connection that failed before
 * any answer arrived (out of attempts: `unreachable`). Neither usually means the provider ran the
 * call — but a gateway's 502/504, or a connection dropped after the provider took the prompt, can
 * hide one that did, and then its retry is billed again; the docs and the CHANGELOG say so. Any
 * other non-2xx throws "HTTP <status> …" (callApi's hints and the engine key on that prefix).
 */
async function postLlm(provider, url, init, { retries, timeoutMs, timeoutMessage, secret, baseDelay = 800 }) {
  // A provider's body or a network error as it may be shown: keys out first, then capped.
  const shown = (v, max = 2000) => redact(debugBody(v, 1e6), secret).slice(0, max);
  for (let attempt = 0; ; attempt++) {
    const ctrl = new AbortController();
    let timer;
    // Raced against every await below, so the deadline holds even for a body that ignores the abort
    // signal (an already-buffered or stubbed one).
    const expired = new Promise((_, reject) => {
      timer = setTimeout(() => { ctrl.abort(); reject(new Error('deadline')); }, timeoutMs);
    });
    expired.catch(() => {}); // settled by whichever race sees it; never an unhandled rejection
    const backoff = async (delay, why) => {
      clearTimeout(timer);
      log.warn(`${provider}: ${redact(why, secret)} on ${shortUrl(url)} — retry ${attempt + 1}/${retries} in ${delay}ms`);
      await sleep(delay);
    };
    let res;
    let text = '';
    try {
      try {
        res = await Promise.race([fetch(url, { ...init, signal: ctrl.signal }), expired]);
      } catch (e) {
        if (ctrl.signal.aborted) throw llmError(provider, 'timeout', timeoutMessage);
        if (attempt >= retries) {
          // No `cause`: the raw network error can carry the request URL — and with it Gemini's key.
          const code = e?.cause?.code ? `, ${e.cause.code}` : '';
          throw llmError(provider, 'unreachable',
            `${provider} could not be reached (${shown(e?.message, 300)}${code}) — gave up after ${attempt + 1} attempt${attempt ? 's' : ''}`);
        }
        await backoff(baseDelay * 2 ** attempt, `request failed before any answer (${e.message})`);
        continue;
      }
      // 408: the provider gave up waiting for the request itself — it never ran, so a new connection
      // may carry it. (Our own expired deadline is not a 408 and is never re-sent.)
      if ((res.status === 408 || res.status === 429 || res.status >= 500) && attempt < retries) {
        res.body?.cancel().catch(() => {}); // not read: free the connection
        await backoff(retryAfterMs(res.headers.get('retry-after')) || baseDelay * 2 ** attempt, `HTTP ${res.status}`);
        continue;
      }
      try {
        text = await Promise.race([res.text(), expired]);
      } catch (e) {
        if (res.ok) {
          if (ctrl.signal.aborted) throw llmError(provider, 'timeout', timeoutMessage);
          throw llmError(provider, 'interrupted',
            `${provider} answered (HTTP ${res.status}) but the connection dropped while the reply was arriving (${shown(e?.message, 300)}) — ` +
            'it was not retried, because the provider has already run and may have billed it. Try again.');
        }
        // An error status is already the answer (a 401 is a bad key however its body fares): keep it
        // rather than report a timeout, which would send the user after the wrong fix.
        text = ctrl.signal.aborted ? '(the error body did not arrive before the deadline)' : `(the error body could not be read: ${shown(e?.message, 300)})`;
      }
    } finally {
      clearTimeout(timer);
    }
    let body;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText} on ${shortUrl(url)}: ${shown(body)}`);
    // A success status with no JSON object behind it — cut short by a proxy, or a captive portal's
    // page — is not "the model answered nothing": if the provider sent it, the call already ran.
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw llmError(provider, 'malformed',
        `${provider} answered HTTP ${res.status} but the body is not a JSON reply (${shown(text, 200) || 'empty'}) — ` +
        'it was not retried: if the provider sent it, the call already ran and may be billed. Check the network (a proxy or captive portal?), then try again.');
    }
    return body;
  }
}

// How a provider's 400 says WHICH kind of parameter problem it is (see callApi's hints).
const UNSUPPORTED = /not supported|unsupported|does not support|not allowed|not permitted|cannot be (?:set|used|specified)|is fixed|are fixed|only the default/i;
const OUT_OF_RANGE = /\brange\b|must be (?:in|between|at (?:most|least)|less|greater|<|>)|\[\s*-?\d+(?:\.\d+)?\s*,\s*-?\d|[<>]=|above_max|below_min|\b(?:maximum|minimum) value\b/i;
// (`context_length_exceeded` is OpenAI's error CODE — it can name the budget field as its param.)
const CONTEXT_OVERFLOW = /context[ _](?:length|limit|window)|input length|input token|prompt is too long|too many (?:input )?tokens|reduce (?:the length|your prompt|the prompt)/i;
// The value is over an UPPER limit — and nothing in the message points the other way. A 400 about a
// minimum ("must be at least 16"), or one that only says "out of range", is not fixed by a lower cap.
const ABOVE_LIMIT = /exceed|too (?:large|high|big)|maximum|at most|less than or equal|must be (?:less|<|≤)|<=|≤|\d\s*>\s*\d/i;
const BELOW_LIMIT = /minimum|at least|too (?:small|low)|greater than or equal|must be (?:greater|more|>|≥)|>=|≥/i;

// Said once per process rather than silently: a user who set a longer LLM_TIMEOUT_MS for a slow
// model should learn that this transport cannot wait that long.
let warnedTimeoutClamp = false;

/** The message of a planning call / setup probe that hit its deadline (postLlm does not retry it). */
function deadlineMessage(provider, timeoutMs, probe) {
  const s = +(timeoutMs / 1000).toFixed(1);
  const notRetried = 'it was not retried, because the provider may already have billed it';
  if (probe) return `${provider} did not answer the setup check within ${s} s — ${notRetried}. Check the network and the model id, then try again.`;
  return `${provider} did not finish answering within ${s} s — ${notRetried}. LLM_TIMEOUT_MS sets this wait, ` +
    `up to ${MAX_LLM_TIMEOUT_MS / 1000} s (Node's fetch gives up at 300 s); a plan that needs longer should use ` +
    'LLM_TRANSPORT=cli or a faster model.';
}

/** transport 'api': build → one POST → read. The budget is resolved once, so the truncated message
 *  names the number actually sent. `probe` relaxes only the reply-content rules (a non-2xx still
 *  throws) and uses the short PROBE_TIMEOUT. */
async function callApi(provider, { model, system, prompt, temperature, maxTokens, apiKey, probe = false, retries }) {
  // Absent → the provider's budget / no temperature. A value that is PRESENT but unusable is refused
  // before anything is sent (complete() says so by .env name first): quietly swapping in the provider
  // default would bill a larger budget than the caller asked for.
  if (maxTokens != null && !isValidMaxTokens(maxTokens)) {
    throw llmError(provider, 'config', `${provider}: the output budget (LLM_MAX_TOKENS / maxTokens = ${maxTokens}) is not a positive whole number of tokens — nothing was sent.`);
  }
  if (temperature != null && !Number.isFinite(temperature)) {
    throw llmError(provider, 'config', `${provider}: the temperature (LLM_TEMPERATURE / temperature = ${temperature}) is not a number — nothing was sent.`);
  }
  const budget = outputBudget(provider, maxTokens);
  const { url, headers, body } = buildApiRequest(provider, { model, system, prompt, temperature, maxTokens: budget, apiKey });
  // `retries` overrides how often a 429/5xx or a dropped connection is re-sent (see completeWith).
  const timing = { ...(probe ? PROBE_TIMEOUT : LLM_TIMEOUT), ...(Number.isInteger(retries) && retries >= 0 ? { retries } : {}) };
  if (!probe && !warnedTimeoutClamp && Number.isFinite(LLM.timeoutMs) && LLM.timeoutMs > LLM_TIMEOUT.timeoutMs) {
    warnedTimeoutClamp = true;
    log.warn(`LLM_TIMEOUT_MS=${LLM.timeoutMs} is above the ${MAX_LLM_TIMEOUT_MS / 1000} s the API transport can wait (Node's fetch gives up at 300 s) — using ${LLM_TIMEOUT.timeoutMs / 1000} s.`);
  }
  let data;
  try {
    data = await postLlm(provider, url, { method: 'POST', headers, body: JSON.stringify(body) },
      { ...timing, timeoutMessage: deadlineMessage(provider, timing.timeoutMs, probe), secret: apiKey });
  } catch (e) {
    // An LLM_TEMPERATURE that older models accepted is now an HTTP 400 on current ones — a one-line
    // .env fix, so name it. Neither postLlm nor the engine re-asks after a 400: one request. Which
    // fix it is depends on what the provider said: the parameter is not taken at all (remove it), or
    // this value is outside the range the model takes (Gemini 4 and OpenAI still take one in range).
    // When the body says neither — or both — clearly, the hint claims neither.
    if (Number.isFinite(temperature) && /^HTTP 400\b/.test(e.message) && /temperature|top_p|top_k|sampling/i.test(e.message)) {
      const unsupported = UNSUPPORTED.test(e.message);
      const outOfRange = OUT_OF_RANGE.test(e.message);
      if (unsupported && !outOfRange) throw new Error(`remove LLM_TEMPERATURE — ${model} rejects sampling parameters (${e.message})`, { cause: e });
      if (outOfRange && !unsupported) throw new Error(`LLM_TEMPERATURE=${temperature} is outside the range ${model} accepts — fix it or remove it (${e.message})`, { cause: e });
      throw new Error(`${model} rejected LLM_TEMPERATURE=${temperature} — fix it or remove it (${e.message})`, { cause: e });
    }
    // The per-provider budget suits current models; an older id with a smaller output limit rejects
    // it outright — also a one-line .env fix. (The probe's small budget cannot show this.) A 400 about
    // the input plus the budget overflowing the CONTEXT window names max_tokens too, but lowering the
    // budget to the output limit is not its fix — the provider's own wording is kept for that one.
    // And only when the provider says the VALUE is over a limit: "unsupported parameter" is not fixed
    // by a smaller number, so that one keeps its own wording too.
    if (/^HTTP 400\b/.test(e.message) && /max_tokens|max_completion_tokens|max_output_tokens|maxOutputTokens/i.test(e.message)
      && ABOVE_LIMIT.test(e.message) && !BELOW_LIMIT.test(e.message) && !UNSUPPORTED.test(e.message) && !CONTEXT_OVERFLOW.test(e.message)) {
      throw new Error(`set LLM_MAX_TOKENS to at most ${model}'s output limit — it rejected the ${budget}-token budget (${e.message})`, { cause: e });
    }
    throw e;
  }
  return readApiCompletion(provider, data, { maxTokens: budget, probe });
}

/** The provider CLIs (or ssh) this process has running, until each one exits — see stopCliChildren. */
const liveCli = new Set();

/**
 * Stop every provider CLI this process has running, and wait for each to exit (SIGTERM, then SIGKILL
 * after `graceMs`) — for a command that is itself being stopped (a cancelled job): a provider process
 * left behind keeps working, and may keep billing, with nobody left to read its answer.
 * @param {{graceMs?:number}} [o]
 * @returns {Promise<void>}
 */
export function stopCliChildren({ graceMs = 5000 } = {}) {
  return Promise.all([...liveCli].map((child) => new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    const hard = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, graceMs);
    child.once('close', () => { clearTimeout(hard); resolve(); });
    try { child.kill('SIGTERM'); } catch { clearTimeout(hard); resolve(); }
  }))).then(() => {});
}

/** Run a child process, piping `input` to stdin, resolving with stdout. */
function run(cmd, args, { env, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    liveCli.add(child);
    child.once('close', () => liveCli.delete(child));
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) return resolve(stdout);
      // some CLIs (claude) print their diagnostics to stdout — never swallow them
      const detail = [stderr.trim(), stdout.trim()].filter(Boolean).join(' | ').slice(-2000);
      reject(new Error(`${cmd} exited ${code}: ${detail || '(no output)'}`));
    });
    if (input !== undefined) { child.stdin.write(input); child.stdin.end(); }
  });
}

/** transport:'cli' — spawn the provider CLI (locally or over SSH) and return its stdout text.
 *  NOTE: agent-CLI flags vary by tool/version; override the binary with LLM_CLI_BIN and adjust
 *  the per-provider cliArgs() above if your installed CLI differs. The 'api' transport is the
 *  recommended, most portable path. */
async function completeViaCli(p, prompt) {
  const bin = LLM.cli.bin || p.cliBin;
  const args = [...p.cliArgs(LLM.model), ...(LLM.cli.args ?? [])];
  if (LLM.ssh.host) {
    const keyPrefix = LLM.apiKey ? `${p.keyEnv}=${LLM.apiKey} ` : '';
    const remoteCmd = `${keyPrefix}${bin} ${args.join(' ')}`;
    const sshArgs = [];
    if (LLM.ssh.key) sshArgs.push('-i', LLM.ssh.key);
    sshArgs.push('-o', 'StrictHostKeyChecking=accept-new', `${LLM.ssh.user}@${LLM.ssh.host}`, remoteCmd);
    log.info(`LLM via ${bin} over SSH @ ${LLM.ssh.user}@${LLM.ssh.host}`);
    return (await run('ssh', sshArgs, { input: prompt })).trim();
  }
  const env = { ...process.env };
  if (LLM.apiKey) env[p.keyEnv] = LLM.apiKey;
  log.info(`LLM via ${bin} CLI (model ${LLM.model})`);
  return (await run(bin, args, { env, input: prompt })).trim();
}

/**
 * Generate a completion from the configured provider. Returns plain text. Over the API, a refused,
 * blocked, context-overflowed, truncated, unfinished or blank reply throws a typed error (`err.reason`;
 * see readApiCompletion), and so does a request that outlived its deadline (`timeout`), whose 2xx
 * reply broke off mid-body (`interrupted`) or was not JSON (`malformed`), or that never got through
 * (`unreachable`; see postLlm). A setup that cannot send at all — no key, an unusable LLM_MAX_TOKENS
 * or LLM_TEMPERATURE, an unknown or CLI-only provider — throws `config` before any request.
 * `retries` overrides API retries for fixed-call purchases such as a Cast profile.
 * @param {{prompt: string, system?: string, retries?: number}} p
 */
export async function complete({ prompt, system, retries }) {
  const provider = PROVIDERS[LLM.provider];
  // Every refusal below happens before anything is sent and is the same on a second try, so each is
  // typed `config`: the planner stops on it with this message instead of re-asking.
  const refuse = (message) => llmError(LLM.provider, 'config', message);
  if (!provider) throw refuse(`Unknown llm.provider "${LLM.provider}" (use: ${Object.keys(PROVIDERS).join(' | ')}).`);

  if (LLM.transport === 'cli') return completeViaCli(provider, prompt);

  if (provider.cliOnly) {
    throw refuse(`Provider "${LLM.provider}" is CLI-only — set LLM_TRANSPORT=cli (it drives the ${provider.cliBin} CLI).`);
  }
  if (!LLM.apiKey) {
    throw refuse(
      `No LLM API key set for provider "${LLM.provider}" — set ${provider.keyEnv} (or LLM_API_KEY) in .env, ` +
      `or use LLM_TRANSPORT=cli with a logged-in ${provider.cliBin} CLI.`,
    );
  }
  // config.js keeps an unparsable value as NaN instead of throwing at import; refuse it here, by name,
  // before anything is sent — silently dropping it would plan with settings the user did not choose.
  if (LLM.temperature != null && !Number.isFinite(LLM.temperature)) {
    throw refuse('LLM_TEMPERATURE is set but is not a usable number — fix it in .env, or remove it (current models reject sampling parameters).');
  }
  if (LLM.maxTokens != null && !isValidMaxTokens(LLM.maxTokens)) {
    throw refuse(`LLM_MAX_TOKENS is set but is not a positive whole number of tokens — fix it in .env, or remove it to use the ${LLM.provider} default (${curatedFor(LLM.provider).maxTokens}).`);
  }
  log.info(`LLM via ${LLM.provider} API (model ${LLM.model})`);
  // A null temperature/maxTokens resolves in buildApiRequest: no temperature sent, the provider's
  // budget. A blank or refused reply throws readApiCompletion's typed error (err.reason).
  return provider.api({
    model: LLM.model, system, prompt, retries,
    temperature: LLM.temperature, maxTokens: LLM.maxTokens, apiKey: LLM.apiKey,
  });
}

/**
 * Like complete(), but every provider/transport/model/apiKey is passed EXPLICITLY instead of read
 * from the module-level config snapshot. The init wizard uses this to talk to the provider the user
 * JUST chose (config.llm was frozen at import and wouldn't reflect it). Local spawn only (no SSH).
 * Omitted `maxTokens` → the provider's budget from models.js; omitted `temperature` → none is sent
 * (current models reject one). `probe` (pingLlm) accepts any parsable 2xx reply, an empty one included.
 * `retries` (API only) sets how often a 429/5xx or a dropped connection is re-sent, instead of the
 * default: the CLI wizard passes 0, because it asks the user to agree to a fixed number of calls and
 * a retry after a gateway's 502/504 can be a second billed one.
 * @param {{provider:string, transport?:string, model?:string, apiKey?:string, prompt:string,
 *          system?:string, maxTokens?:number, temperature?:number, probe?:boolean, retries?:number}} p
 */
export async function completeWith({ provider, transport = 'api', model, apiKey, prompt, system, maxTokens, temperature, probe = false, retries, env: envOverride }) {
  const p = PROVIDERS[provider];
  if (!p) throw new Error(`Unknown provider "${provider}" (use: ${Object.keys(PROVIDERS).join(' | ')}).`);
  if (transport === 'cli') {
    // `env` (when given) is the EXACT environment the caller's real jobs will run with — the web
    // server validates with its child env so "valid" at setup time means valid at render time.
    const env = { ...(envOverride ?? process.env) };
    if (apiKey) env[p.keyEnv] = apiKey;
    // Honor LLM_CLI_BIN / LLM_CLI_ARGS (like completeViaCli) so a test/fake CLI can be injected.
    const bin = envOverride?.LLM_CLI_BIN || LLM.cli.bin || p.cliBin;
    const args = [...p.cliArgs(model), ...(LLM.cli.args ?? [])];
    return (await run(bin, args, { env, input: prompt })).trim();
  }
  if (p.cliOnly) throw new Error(`Provider "${provider}" is CLI-only — set transport=cli (${p.cliBin}).`);
  if (!apiKey) throw new Error(`No API key provided for "${provider}".`);
  return p.api({ model, system, prompt, temperature, maxTokens, apiKey, probe, retries });
}

/** Live check of the given provider config; throws if the key, the model id or the CLI login is bad.
 *  It spends a small, capped number of tokens (the provider's probeMaxTokens in models.js, thinking
 *  included). Over the API any 2xx with a parsable body is success, and an empty reply is fine: a
 *  thinking model may spend the whole probe budget thinking, and the 2xx already proves the key and the
 *  model id. Over the API it waits PROBE_TIMEOUT (60 s per request), not the thinking-run timeout; it
 *  retries once after a 429/5xx or a dropped connection, never after its own deadline.
 *  `maxTokens` is the user's own LLM_MAX_TOKENS where they set one (callers pass the value the
 *  planner will run with; default: this process's config): a ceiling on every call, so the probe
 *  asks for the smaller of it and probeMaxTokens. An unusable one is no ceiling — the planner
 *  refuses it by name — and null means none is set. `retries`: see completeWith (default: one).
 *  Returns the reply text ('' allowed). Used by the init wizard and the web app's Keys card. */
export function pingLlm({ provider, transport, model, apiKey, env, maxTokens = LLM.maxTokens, retries }) {
  const budget = curatedFor(provider).probeMaxTokens;
  return completeWith({
    provider, transport, model, apiKey, env, retries,
    prompt: 'Reply with the single word: ok', system: 'You are a setup probe. Reply with exactly: ok',
    maxTokens: isValidMaxTokens(maxTokens) && maxTokens < budget ? maxTokens : budget, probe: true,
  });
}

/** Provider metadata — used by doctor.js for preflight. */
export const PROVIDER_KEY_ENV = Object.fromEntries(Object.entries(PROVIDERS).map(([k, v]) => [k, v.keyEnv]));
export const PROVIDER_CLI_BIN = Object.fromEntries(Object.entries(PROVIDERS).map(([k, v]) => [k, v.cliBin]));
export const PROVIDER_CLI_ONLY = Object.fromEntries(Object.entries(PROVIDERS).map(([k, v]) => [k, !!v.cliOnly]));
// provider → the npm package that installs its CLI (the web app's one-click install + docs/PROVIDERS.md).
export const PROVIDER_NPM_PKG = Object.fromEntries(Object.entries(PROVIDERS).map(([k, v]) => [k, v.npmPackage]));
// provider → how the web app installs its CLI: 'native' (official installer script) or 'npm' (default).
export const PROVIDER_INSTALL_METHOD = Object.fromEntries(Object.entries(PROVIDERS).map(([k, v]) => [k, v.installMethod || 'npm']));

export default { complete, completeWith, pingLlm, extractJson, renderTemplate, PROVIDER_KEY_ENV, PROVIDER_CLI_BIN, PROVIDER_CLI_ONLY, PROVIDER_NPM_PKG, PROVIDER_INSTALL_METHOD };
