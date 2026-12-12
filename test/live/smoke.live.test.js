// OPT-IN live smoke tests — run ONLY with `RUN_LIVE=1` (and real keys in your .env). Never in CI.
// Every check here is money-safe: validateFal sends an invalid request and reads only the HTTP status
// (no job queued); pingLlm sends one short probe prompt — over the API capped at the provider's
// probeMaxTokens in src/lib/models.js (thinking models use some of it before they answer), over a CLI
// billed by that CLI's own sign-in. They prove the mocks match the real contracts.
import test from 'node:test';
import assert from 'node:assert/strict';

const skip = process.env.RUN_LIVE ? false : 'set RUN_LIVE=1 (with real keys) to run live smoke tests';

// Use the REAL config here (do NOT neutralize dotenv) so it reads your actual .env credentials.
const config = (await import('../../config.js')).default;

test('fal: key validates (money-safe, no job queued)', { skip }, async () => {
  const { validateFal } = await import('../../src/lib/fal.js');
  const r = await validateFal(config.fal.apiKey);
  assert.equal(r.ok, true, `validateFal → ${JSON.stringify(r)}`);
});

test('llm: the setup probe accepts the key and the model id', { skip }, async () => {
  const { pingLlm } = await import('../../src/lib/llm.js');
  const reply = await pingLlm({ provider: config.llm.provider, transport: config.llm.transport, model: config.llm.model, apiKey: config.llm.apiKey });
  assert.equal(typeof reply, 'string', 'pingLlm resolves with a string');
  // Over the API, success is "resolved": a thinking model may spend the whole probe budget thinking
  // and answer nothing, and that 2xx still proves the key and the model id. It stays a contract check:
  // pingLlm rejects a 2xx without the provider's completion envelope (content / choices / candidates),
  // so a renamed field fails here instead of in every planning call. A CLI has no probe budget and
  // prints its answer — an empty stdout there means the CLI did not really answer.
  if (config.llm.transport === 'cli') assert.ok(reply.trim().length > 0, 'expected a non-empty reply from the CLI');
});
