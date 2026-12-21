// One account for every smoke plan in this checkout. Hold the existing cast
// writer lock for the whole run. A crash can strand a hold, never free one.
import fs from 'node:fs';
import path from 'node:path';
import { DRAFT_ID_RE, IMAGE_ID_RE, withLock } from './cast-draft.js';
import { isUsd, sumUsd } from './image-pricing.js';

export const HARD_CAP_USD = 3;
export const SMOKE_RUN_ID = /^\d{8}-\d{6}-[a-f0-9]{8}$/;
const UNIT = 1e8; // same unit as image-pricing, rounded upwards for the guard
const RECEIPT_UNIT = 1e12; // provider bills included up to ten decimal places in the Wren sample
const units = (usd) => Math.ceil(usd * UNIT);
const usd = (n) => n / UNIT;

// Quotes cannot predict exact token costs. The smoke requests are fixed:
// one short Wren prompt, at most one 1024² image, one high/1K output.
// Keep at least $0.11 (about twice the largest quote) until a bill arrives.
// If a rate moves outside this envelope, stop for a pricing review.
function hold(estimate) {
  if (!isUsd(estimate) || estimate === 0) throw new Error('Missing or invalid smoke price estimate.');
  return Math.max(11000000, 2 * units(estimate));
}

function totals(entries, capUsd) {
  const estimated = [], uncertain = [];
  let billed = 0;
  let accounted = 0, overrun = false;
  for (const { estimate, reserved, result } of entries.values()) {
    if (result?.submits === 0) continue;
    if (isUsd(result?.billedUsd)) {
      billed += Math.round(result.billedUsd * RECEIPT_UNIT);
      const bill = units(result.billedUsd);
      accounted += Math.max(bill, units(estimate));
      if (bill > reserved) overrun = true;
    } else {
      accounted += reserved;
      if (result?.status === 'done') estimated.push(estimate);
      else uncertain.push(usd(reserved));
    }
  }
  return {
    capUsd, billedUsd: billed / RECEIPT_UNIT, estimatedUsd: sumUsd(estimated), uncertainUsd: sumUsd(uncertain),
    accountedUsd: usd(accounted), remainingUsd: usd(Math.max(0, Math.round(capUsd * UNIT) - accounted)), overrun,
  };
}

const invalid = () => new Error('Invalid cast-smoke ledger. Preserve it and reconcile the account before another run.');

function validateResult(row) {
  if (![0, 1].includes(row.submits) || !['done', 'failed', 'refused', 'abandoned', 'not-sent'].includes(row.status)
    || !(row.billedUsd === null || isUsd(row.billedUsd))
    || (!row.submits && (row.billedUsd !== null || row.status === 'done' || row.status === 'abandoned'))) throw invalid();
}

// Use the same validation for new records and replay. Only the engine's
// definitive zero-submit outcome can release a reservation without a bill.
function nextEntry(entries, row) {
  if (!row || typeof row.id !== 'string' || !row.id) throw invalid();
  const prior = entries.get(row.id);
  if (row.type === 'reserve') {
    if (prior) throw new Error('Duplicate reservation in cast-smoke ledger.');
    if (typeof row.model !== 'string' || !row.model || Object.hasOwn(row, 'result')
      || !Number.isSafeInteger(row.reserved) || row.reserved !== hold(row.estimate)) throw invalid();
    return row;
  } else if (row.type === 'result' && prior) {
    if (prior.result) throw new Error('Duplicate result in cast-smoke ledger.');
    validateResult(row);
    return { ...prior, result: row };
  } else throw invalid();
}

function readLedger(file) {
  const entries = new Map();
  const data = fs.readFileSync(file, 'utf8');
  if (!data.endsWith('\n')) throw invalid();
  const [header, ...rows] = data.slice(0, -1).split('\n');
  if (header !== '{"v":1}') throw invalid();
  try {
    for (const line of rows) {
      const entry = nextEntry(entries, JSON.parse(line));
      entries.set(entry.id, entry);
    }
  } catch { throw invalid(); }
  return entries;
}

function readRecord(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || fs.realpathSync(file) !== file) throw invalid();
  let record;
  try { record = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw invalid(); }
  if (!record || typeof record !== 'object') throw invalid();
  return record;
}

// A cleanly truncated log can still parse. Each smoke draft has just one
// batch. Check the engine's separate write-ahead record, including a run
// interrupted before run.json. A hold without a result stays uncertain.
function checkJournals(root, entries) {
  for (const run of fs.readdirSync(root).filter((name) => SMOKE_RUN_ID.test(name))) {
    const drafts = path.join(root, run, 'drafts');
    if (!fs.existsSync(drafts)) continue;
    if (fs.realpathSync(drafts) !== drafts) throw invalid();
    for (const id of fs.readdirSync(drafts).filter((name) => DRAFT_ID_RE.test(name))) {
      const base = path.join(drafts, id, 'batches', 'b001');
      const journal = readRecord(base + '.journal.json');
      const recovery = readRecord(base + '.recovery.json');
      if (!journal && !recovery) continue;
      // Each order has exactly one image. A failed final journal write
      // can leave a stale pre-submit row and a separate final receipt.
      const images = Object.keys(journal?.images ?? {});
      const image = recovery?.imageId ?? images[0];
      if (!IMAGE_ID_RE.test(image) || (journal && (images.length !== 1 || images[0] !== image))) throw invalid();
      const saved = journal?.images[image];
      const entry = entries.get([run, id, 'b001', image].join('/'));
      const result = entry?.result;
      if (recovery) {
        validateResult(recovery);
        if (recovery.imageId !== image || (saved?.requestId && recovery.requestId !== saved.requestId)
          || (isUsd(saved?.billedUsd) && recovery.billedUsd !== saved.billedUsd)
          || (result && (result.status !== recovery.status || result.submits !== recovery.submits))) throw invalid();
      }
      const row = recovery ?? saved;
      if (!row.submits) {
        // A definitive refusal may supersede the reserved pre-POST marker.
        // It cannot erase a provider ID, a final outcome or the need for that hold.
        if (row.requestId || (saved?.submits && (!entry || saved.status !== 'submitted'))) throw invalid();
        continue;
      }
      const finalBill = recovery || journal.endedAt || isUsd(row.billedUsd);
      if (!entry || result?.submits === 0
        || (finalBill && result && result.billedUsd !== row.billedUsd)
        || (!result && isUsd(row.billedUsd) && units(row.billedUsd) > entry.reserved)) throw invalid();
    }
  }
}

function openLedger(root) {
  const file = path.join(root, 'ledger.jsonl');
  if (fs.readdirSync(root).includes('ledger.jsonl')) {
    if (!fs.lstatSync(file).isFile()) throw invalid();
    const entries = readLedger(file);
    checkJournals(fs.realpathSync(root), entries);
    return { file, entries };
  }
  // A directory with old runs and no ledger must not start at $0.
  if (fs.readdirSync(root).some((name) => name !== '.ledger.lock')) throw invalid();
  fs.writeFileSync(file, '{"v":1}\n', { flag: 'wx', mode: 0o600 });
  return { file, entries: new Map() };
}

export async function withSmokeBudget(root, capUsd, fn) {
  if (!isUsd(capUsd) || capUsd > HARD_CAP_USD) throw new Error('The cumulative cap must be between $0 and $3.');
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(root).isDirectory()) throw invalid();
  return withLock(path.join(root, '.ledger.lock'), async () => {
    const { file, entries } = openLedger(root);
    const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND);
    const summary = () => totals(entries, capUsd);
    function canFit(estimate) {
      const { remainingUsd, overrun } = summary();
      return !overrun && hold(estimate) <= Math.round(remainingUsd * UNIT);
    }
    // This is the synchronous handoff to beforeSubmit. Any append/fsync
    // failure is fatal for the run. No POST may start on an unflushed hold.
    function append(row) {
      const entry = nextEntry(entries, row);
      fs.writeFileSync(fd, JSON.stringify({ ...row, at: new Date().toISOString() }) + '\n');
      fs.fsyncSync(fd);
      entries.set(entry.id, entry);
    }
    try {
      return await fn({
        summary, canFit,
        reserve(id, model, estimate) {
          if (entries.has(id)) throw new Error('Duplicate reservation in cast-smoke ledger.');
          if (!canFit(estimate)) return false;
          append({ type: 'reserve', id, model, estimate, reserved: hold(estimate) });
          return true;
        },
        finish(id, { status, submits, billedUsd }) {
          append({ type: 'result', id, status, submits, billedUsd });
        },
      });
    } finally { fs.closeSync(fd); }
  }, { command: 'cast-smoke', what: 'the cast-smoke ledger' });
}
