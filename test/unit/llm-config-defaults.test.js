// config.llm's sampling/budget/timeout knobs default to UNSET (null) and are resolved at the call
// site: current Claude and GPT-6 models reject sampling parameters outright (so a seeded 0.7 would
// 400 every planner call), the output budget is per provider (models.js), and the HTTP deadline
// default (290 s, capped at 295 s) lives next to the fetch in llm.js. A set value passes through as a number; one that
// does not parse stays NaN, so llm.js can refuse it by name (config.js never throws — the doctor
// imports it to REPORT a broken setup).
import test from 'node:test';
import assert from 'node:assert/strict';
import { neutralizeDotenv, withEnv } from '../helpers/env.js';

neutralizeDotenv();

const KNOBS = { LLM_TEMPERATURE: 'temperature', LLM_MAX_TOKENS: 'maxTokens', LLM_TIMEOUT_MS: 'timeoutMs' };

test('unset LLM_TEMPERATURE / LLM_MAX_TOKENS / LLM_TIMEOUT_MS → null (not 0.7 / 8192 / a baked timeout)', async () => {
  await withEnv({ LLM_TEMPERATURE: undefined, LLM_MAX_TOKENS: undefined, LLM_TIMEOUT_MS: undefined }, async () => {
    const cfg = (await import('../../config.js?llm-defaults-unset')).default;
    for (const key of Object.values(KNOBS)) {
      assert.ok(key in cfg.llm, `config.llm.${key} exists`);
      assert.equal(cfg.llm[key], null, `config.llm.${key}`);
    }
  });
});

test('blank values (a .env line with nothing after =) are unset too → null', async () => {
  await withEnv({ LLM_TEMPERATURE: '', LLM_MAX_TOKENS: '', LLM_TIMEOUT_MS: '' }, async () => {
    const cfg = (await import('../../config.js?llm-defaults-blank')).default;
    for (const key of Object.values(KNOBS)) assert.equal(cfg.llm[key], null, `config.llm.${key}`);
  });
});

test('set values pass through as numbers', async () => {
  await withEnv({ LLM_TEMPERATURE: '0.3', LLM_MAX_TOKENS: '4000', LLM_TIMEOUT_MS: '1000' }, async () => {
    const cfg = (await import('../../config.js?llm-defaults-set')).default;
    assert.equal(cfg.llm.temperature, 0.3);
    assert.equal(cfg.llm.maxTokens, 4000);
    assert.equal(cfg.llm.timeoutMs, 1000);
  });
});

test('an explicit LLM_TEMPERATURE=0 stays 0 — a value, not "unset"', async () => {
  await withEnv({ LLM_TEMPERATURE: '0' }, async () => {
    const cfg = (await import('../../config.js?llm-defaults-zero')).default;
    assert.equal(cfg.llm.temperature, 0);
  });
});

test('buildConfig({}) gives the same nulls (the doctor re-derives config by the same rules)', async () => {
  const { buildConfig } = await import('../../config.js?llm-defaults-build');
  const cfg = buildConfig({});
  for (const key of Object.values(KNOBS)) assert.equal(cfg.llm[key], null, `buildConfig({}).llm.${key}`);
  assert.equal(cfg.llm.model, 'claude-opus-5-5', 'blank LLM_MODEL → the claude default');
});

test('an unparsable value stays NaN (llm.js refuses it by name before any request)', async () => {
  const { buildConfig } = await import('../../config.js?llm-defaults-nan');
  const cfg = buildConfig({ LLM_TEMPERATURE: 'warm', LLM_MAX_TOKENS: 'lots', LLM_TIMEOUT_MS: 'soon' });
  for (const key of Object.values(KNOBS)) assert.ok(Number.isNaN(cfg.llm[key]), `config.llm.${key} is NaN`);
});
