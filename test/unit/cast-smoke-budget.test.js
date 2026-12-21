// Real lock and ledger on disk, including reopening them in a new invocation.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mkTmp } from '../helpers/tmp.js';
import { withSmokeBudget, HARD_CAP_USD } from '../../src/lib/cast-smoke-budget.js';

const MODEL = 'gpt-image-2.6-sunburst@fal';
function book(t) {
  const { dir, cleanup } = mkTmp('cast-smoke-budget');
  t.after(cleanup);
  const root = path.join(dir, 'cast-smoke');
  return { root, file: path.join(root, 'ledger.jsonl'), open: (fn, cap = 3) => withSmokeBudget(root, cap, fn) };
}

test('cap is cumulative and cannot be raised, even with coercion or an unknown estimate', async (t) => {
  const { open } = book(t);
  assert.equal(HARD_CAP_USD, 3);
  for (const bad of [3.00001, 5, Infinity, NaN, '2', null, -1]) {
    await assert.rejects(open(() => assert.fail('invalid cap admitted'), bad), /cap/i);
  }
  await open((budget) => {
    for (const unknown of [0, -1, null, NaN, undefined, Infinity]) {
      assert.throws(() => budget.reserve('bad', MODEL, unknown), /price|estimate/i);
    }
    assert.equal(budget.summary().accountedUsd, 0);
    assert.equal(budget.canFit(0.0527), false, 'the output quote alone omits input costs');
    assert.equal(budget.reserve('tiny', MODEL, 0.0527), false);
  }, 0.06);
});

test('lock excludes a second writer and an interrupted reservation survives unlock and restart', async (t) => {
  const { open, file } = book(t);
  await assert.rejects(open(async (budget) => {
    assert.ok(budget.reserve('first', MODEL, 0.0527));
    assert.match(fs.readFileSync(file, 'utf8'), /first/);
    await assert.rejects(open(() => assert.fail('a second plan entered')), /already|lock/i);
    throw new Error('simulated interruption');
  }), /simulated interruption/);
  await open((budget) => {
    assert.equal(budget.summary().uncertainUsd, 0.11);
    assert.equal(budget.summary().accountedUsd, 0.11);
    assert.equal(budget.reserve('next', MODEL, 0.0527), false);
    assert.throws(() => budget.reserve('first', MODEL, 0.0527), /duplicate|already/i);
  }, 0.2199);
});

test('bills, output-only estimates and uncertain submissions stay separate across restarts', async (t) => {
  const { open } = book(t);
  const record = (budget, id, status, submits, billedUsd = null) => {
    assert.ok(budget.reserve(id, MODEL, 0.0527));
    budget.finish(id, { status, submits, billedUsd });
  };
  await open((budget) => {
    record(budget, 'low', 'done', 1, 0.03);
    record(budget, 'high', 'done', 1, 0.08);
    record(budget, 'known', 'abandoned', 1, 0.06);
    record(budget, 'estimate', 'done', 1);
    record(budget, 'lost', 'failed', 1);
    record(budget, 'refusal', 'refused', 0);
    assert.throws(() => budget.finish('low', { status: 'not-sent', submits: 0, billedUsd: null }), /already|duplicate/i);
  });
  await open((budget) => {
    const s = budget.summary();
    assert.equal(s.billedUsd, 0.17);
    assert.equal(s.estimatedUsd, 0.0527);
    assert.equal(s.uncertainUsd, 0.11);
    assert.equal(s.accountedUsd, 0.4127, 'protect the quote when the bill is lower and both unconfirmed holds');
    assert.ok(budget.reserve('exact', MODEL, 0.0527));
    assert.equal(budget.summary().remainingUsd, 0);
    assert.equal(budget.canFit(0.0527), false);
  }, 0.5227);
});

test('an unexpectedly high bill stops future submissions, including after restart', async (t) => {
  const { open } = book(t);
  await open((budget) => {
    assert.ok(budget.reserve('large', MODEL, 0.0527));
    budget.finish('large', { status: 'done', submits: 1, billedUsd: 0.21 });
    assert.equal(budget.summary().accountedUsd, 0.21);
    assert.equal(budget.canFit(0.0527), false);
  });
  await open((budget) => assert.equal(budget.reserve('more', MODEL, 0.0527), false));
});

test('a damaged ledger never becomes a fresh allowance', async (t) => {
  const { open, file, root } = book(t);
  await open((b) => b.reserve('one', MODEL, 0.0527));
  const saved = fs.readFileSync(file, 'utf8');
  for (const corruption of ['', '{}\n', saved + '{"id":', saved + saved, saved + '{"v":1,"type":"unknown"}\n']) {
    fs.writeFileSync(file, corruption);
    await assert.rejects(open(() => assert.fail('corrupt ledger admitted')), /ledger/i);
  }
  fs.unlinkSync(file);
  fs.mkdirSync(path.join(root, 'previous-run'));
  await assert.rejects(open(() => assert.fail('ledger recreated')), /ledger/i);
});

test('reported totals keep sub-cent receipt precision independently of safety rounding', async (t) => {
  const { open } = book(t);
  const bills = [0.0569157041, 0.0648756922, 0.055443368];
  await open((b) => {
    for (const [i, billedUsd] of bills.entries()) {
      assert.ok(b.reserve('fine-' + i, MODEL, 0.0527));
      b.finish('fine-' + i, { status: 'done', submits: 1, billedUsd });
    }
  });
  await open((b) => {
    assert.equal(b.summary().billedUsd, 0.1772347643);
    assert.equal(b.summary().accountedUsd, 0.17723478);
  });
});

test('a damaged reservation cannot shrink the safety margin or embed a fake outcome', async (t) => {
  const { open, file } = book(t);
  await open((b) => b.reserve('one', MODEL, 0.0527));
  const [head, saved] = fs.readFileSync(file, 'utf8').trim().split('\n');
  for (const corruption of [{ reserved: 5270000 }, { result: { submits: 0 } }, { model: 8 }]) {
    const row = { ...JSON.parse(saved), ...corruption };
    fs.writeFileSync(file, [head, JSON.stringify(row), ''].join('\n'));
    await assert.rejects(open(() => assert.fail('corrupt reservation admitted')), /ledger/i);
  }
});

test('an emergency receipt blocks an unrecorded overrun, a contradictory bill or an invalid identity', async (t) => {
  const { open, root } = book(t);
  const run = '20261220-130001-aaaaaaaa', draft = '20261220-130001-bbbb';
  const id = [run, draft, 'b001/i001'].join('/');
  await open((b) => assert.ok(b.reserve(id, MODEL, 0.0527)));
  const dir = path.join(root, run, 'drafts', draft, 'batches');
  fs.mkdirSync(dir, { recursive: true });
  const receipt = { imageId: 'i001', status: 'done', requestId: 'paid', billedUsd: 0.21, submits: 1 };
  const recovery = (row) => fs.writeFileSync(path.join(dir, 'b001.recovery.json'), JSON.stringify(row));
  fs.writeFileSync(path.join(dir, 'b001.journal.json'), JSON.stringify({
    images: { i001: { submits: 1, status: 'submitted', billedUsd: null, requestId: null } },
  }));
  const refuses = async () => assert.rejects(open((b) => assert.equal(b.canFit(0.0527), false), 0.22), /ledger/i);
  recovery(receipt);
  await refuses();
  recovery({ ...receipt, billedUsd: 0.05 });
  await open((b) => {
    assert.equal(b.summary().accountedUsd, 0.11, 'the missing ledger result still holds the full reservation');
    b.finish(id, { ...receipt, billedUsd: 0.05 });
  });
  await open((b) => assert.equal(b.summary().billedUsd, 0.05));
  for (const conflict of [{ billedUsd: 0.06 }, { imageId: 'i002' }, { submits: 0 }, { status: 'failed' }]) {
    recovery({ ...receipt, billedUsd: 0.05, ...conflict });
    await refuses();
  }
});

test('a zero-submit receipt cannot erase a provider acknowledgement or a lost reservation', async (t) => {
  const { open, root, file } = book(t);
  const run = '20261220-130002-aaaaaaaa', draft = '20261220-130002-bbbb';
  const id = [run, draft, 'b001/i001'].join('/');
  await open((b) => {
    assert.ok(b.reserve(id, MODEL, 0.0527));
    b.finish(id, { status: 'refused', submits: 0, billedUsd: null });
  });
  const dir = path.join(root, run, 'drafts', draft, 'batches');
  fs.mkdirSync(dir, { recursive: true });
  const journal = (requestId) => fs.writeFileSync(path.join(dir, 'b001.journal.json'), JSON.stringify({
    images: { i001: { status: 'submitted', submits: 1, requestId, billedUsd: null } },
  }));
  const recovery = (requestId) => fs.writeFileSync(path.join(dir, 'b001.recovery.json'), JSON.stringify({
    imageId: 'i001', status: 'refused', submits: 0, requestId, billedUsd: null,
  }));
  // The write-ahead marker predates the POST. A definitive rejection can supersede it.
  journal(null);
  recovery(null);
  await open((b) => assert.equal(b.summary().accountedUsd, 0));
  const refuses = () => assert.rejects(open(() => {}), /ledger/i);
  journal('accepted');
  recovery('accepted');
  await refuses();
  fs.writeFileSync(file, '{"v":1}\n');
  await refuses();
  journal(null);
  await refuses();
  recovery(null);
  await refuses();
});
