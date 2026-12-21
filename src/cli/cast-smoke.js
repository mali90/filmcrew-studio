#!/usr/bin/env node
// Paid developer check. Explicit plan, one Wren image per immutable order,
// one process at a time. Every plan shares this checkout's account.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import config, { ROOT } from '../../config.js';
import { parseArgs } from '../lib/args.js';
import { assertKnownArgs, bad, printJson, recordPlanned } from '../lib/cast-cli.js';
import { addLocalImage } from '../lib/cast-binding.js';
import {
  createDraft, foldJournals, planBatch, readDraft, setSelection, withDraftLock, writeDraft,
} from '../lib/cast-draft.js';
import { STYLE_PRESETS } from '../lib/cast-prompts.js';
import { HARD_CAP_USD, SMOKE_RUN_ID, withSmokeBudget } from '../lib/cast-smoke-budget.js';
import { assertImageKeys, hasFalKey, hasSegmindKey, runBatch } from '../lib/image-gen.js';
import { shapeFor } from '../lib/image-models.js';
import { estimateImageItems, sumUsd } from '../lib/image-pricing.js';

const USAGE = [
  'Paid: npm run cast-smoke -- --plan live|ab|views|all [--cap USD]',
  'The cap can only lower the $3 cumulative limit. Each invocation orders new images.',
  'Offline: npm run cast-smoke -- --report',
  'Offline: npm run cast-smoke -- --install-thumbnails <run-id> (requires reviewed picks.json)',
].join('\n');
const ROOT_DIR = path.join(ROOT, 'work/cast-smoke');
const SUNBURST = 'gpt-image-2.6-sunburst';
const NANO = 'nano-banana-3';
// Curated from the original public profiles/wren.md and wren-01.png.
// Never read an edited profile or upload a replacement from someone's library.
const WREN = {
  name: 'Wren',
  description: 'A warm, weathered elderly lighthouse keeper who has tended the light alone for forty years. Quietly wise, with a gentle smile and a dry sense of humour.',
  look: 'Bright blue eyes, rosy cheeks, large round nose, thick eyebrows, swept-back silver hair, full white beard and moustache. Yellow hooded raincoat with navy lining over a cream cable-knit roll-neck sweater.',
};
function wrenSource() {
  const bytes = fs.readFileSync(path.join(ROOT, 'elements/references/wren-01.png'));
  if (crypto.createHash('sha256').update(bytes).digest('hex') !== '694ecdcc7c6eb6b06e00f8a2ac020b4def564e43f819678bb2ff82123826fef8') {
    throw bad('The public Wren sample has changed. Use an unmodified checkout for smoke checks.');
  }
  return { bytes, ext: '.png', width: 1024, height: 1024, origin: 'wren-01.png' };
}

function orders(plan, prices) {
  const providers = [hasFalKey() && 'fal', hasSegmindKey() && 'segmind'].filter(Boolean);
  if (!providers.length) throw bad('Set FAL_KEY or SEGMIND_API_KEY before ordering smoke images.');
  const rows = [];
  function add(section, model, kind, style = '3d-animated', view = null) {
    const shape = shapeFor(view ?? 'hero');
    const { totalUsd: outputUsd } = estimateImageItems(prices, model, [{ shape }]);
    const { totalUsd } = estimateImageItems(prices, model, [{ shape, inputs: kind === 'looks' ? [] : ['wren-01.png'] }]);
    if (!totalUsd) throw bad('No smoke price for ' + model + ' ' + shape + '.');
    assertImageKeys({ model, provider: model.split('@')[1], uploads: kind !== 'looks' });
    rows.push({ section, model, kind, style, view, outputUsd, estUsd: totalUsd, status: 'not-sent' });
  }
  const models = [SUNBURST, NANO].map((model) => model + '@' + providers[0]);
  if (plan === 'live' || plan === 'all') {
    for (const provider of providers) {
      add('live', SUNBURST + '@' + provider, 'looks');
      add('live', SUNBURST + '@' + provider, 'edit');
    }
  }
  if (plan === 'ab' || plan === 'all') {
    for (const { id } of STYLE_PRESETS) for (const model of models) add('ab', model, 'restyle', id);
  }
  if (plan === 'views' || plan === 'all') {
    for (const view of ['three-quarter', 'profile', 'full-body']) {
      for (const model of models) add('views', model, 'views', '3d-animated', view);
    }
  }
  return rows;
}

function bodyFor(row, hero) {
  switch (row.kind) {
    case 'looks': return { kind: 'looks', count: 1 };
    case 'edit': return { kind: 'edit', imageId: hero, instruction: 'Change only the yellow raincoat to teal.' };
    case 'restyle': return { kind: 'restyle', imageId: hero };
    case 'views': return { kind: 'views', heroId: hero, views: [{ view: row.view }] };
  }
}

// A new, isolated draft per comparison keeps every input identical. The same
// engine checks its digest again when preparing the actual edit request.
async function draw(dir, row, source, prices, budget, signal) {
  const { draft, draftDir } = await createDraft(dir, {
    kind: row.kind === 'looks' ? 'scratch' : 'upload', model: row.model, brief: { ...WREN, style: row.style },
  });
  await withDraftLock(draftDir, async () => {
    let current = draft;
    if (draft.kind === 'upload') {
      const copy = await addLocalImage(draftDir, draft, source);
      current = { ...copy.draft, selection: setSelection(copy.draft, { hero: copy.image.id }) };
    }
    const planned = planBatch(current, bodyFor(row, current.selection.hero), { prices });
    const { batchId, items } = planned.request;
    if (items.length !== 1 || planned.request.estUsd !== row.estUsd) throw bad('Unexpected smoke order or price.');
    await recordPlanned(draftDir, current, planned, new Date().toISOString());
    Object.assign(row, { draftId: draft.id, imageId: items[0].imageId });
    const id = [path.basename(dir), draft.id, batchId, row.imageId].join('/');
    let reserved = false, guardError;
    const batch = await runBatch(draftDir, batchId, {
      signal, concurrency: 1, log: () => {},
      beforeSubmit(item, context) {
        // runBatch reads the request from disk. Only pay for this exact item.
        try {
          if (context.model !== row.model || JSON.stringify(item) !== JSON.stringify(items[0])) throw bad('Smoke order changed.');
          reserved = budget.reserve(id, row.model, row.estUsd);
          return reserved;
        } catch (error) { guardError = error; return false; }
      },
    });
    if (guardError) throw guardError;
    const [result] = batch.images;
    const { status, submits, billedUsd, error } = result;
    Object.assign(row, { status, submits, billedUsd, errorKind: error?.kind ?? null });
    // A failed final write can leave the only complete receipt in memory.
    // URLs stay in private draft storage, even on the emergency path.
    if (!batch.ok) {
      const recovery = path.join(draftDir, 'batches', batchId + '.recovery.json');
      try {
        fs.writeFileSync(recovery, JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      } catch { console.error('Could not write a private recovery receipt. Preserve the terminal report.'); }
    }
    if (typeof result.requestId === 'string' && /^[a-zA-Z0-9_.-]{1,256}$/.test(result.requestId)) row.requestId = result.requestId;
    if (reserved) budget.finish(id, result);
    if (!batch.ok) throw bad('Smoke journal could not be saved. Inspect ' + id + ' before doing more work.');
    const folded = await foldJournals(await readDraft(draftDir), draftDir);
    await writeDraft(draftDir, folded);
    if (status === 'done') {
      const image = folded.images.find((i) => i.id === row.imageId);
      row.file = 'drafts/' + draft.id + '/' + image.file;
      row.sha256 = image.provenance.sha256;
    }
  }, { command: 'cast-smoke' });
}

function describe(row) {
  const cost = row.billedUsd != null ? '$' + row.billedUsd + ' billed'
    : row.status === 'done' ? '≈ $' + row.estUsd + ' estimated' : row.submits ? 'charge uncertain' : 'no charge';
  return [row.section, row.model, row.view ?? (row.section === 'ab' ? row.style : row.kind), row.status, cost].join(' · ');
}

// Local paths and known registry values only. Provider URLs and arbitrary
// error bodies stay out of both reports.
function saveReport(dir, report) {
  const cards = report.images.map((row) => {
    const picture = row.file ? '<a href="' + row.file + '"><img src="' + row.file + '" alt=""></a>' : '';
    return '<figure>' + picture + '<figcaption>' + describe(row) + '</figcaption></figure>';
  });
  const html = [
    '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>Wren · Cast Creator</title><style>body{font:16px/1.5 system-ui;margin:2rem auto;max-width:960px;padding:0 1rem;color:#292820}',
    'main{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:1.6rem 1rem}figure{margin:0;overflow-wrap:anywhere}',
    'img{display:block;max-width:100%;margin:0 auto .5rem;border-radius:.5rem}</style><h1>Wren · Cast Creator</h1>',
    '<p>' + report.runId + ' · ' + report.plan + ' · output estimate $' + report.estimatedOutputUsd + ' · order estimate $' + report.estimatedOrderUsd + '</p>',
    '<main>', ...cards, '</main></html>',
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify(report, null, 2) + '\n');
  fs.writeFileSync(path.join(dir, 'index.html'), html);
}

async function run(plan, cap) {
  // Only this CLI process. Exercise inline edit support on both providers
  // without storage uploads or a second attempt even on a rate limit.
  for (const provider of [config.fal, config.segmind]) {
    provider.uploadMode = 'data-uri';
    provider.maxRetries = 1;
  }
  const source = wrenSource();
  const prices = JSON.parse(fs.readFileSync(path.join(ROOT, 'web/server/lib/prices.json'), 'utf8'));
  const images = orders(plan, prices);
  const estimatedOutputUsd = sumUsd(images.map((row) => row.outputUsd));
  const estimatedOrderUsd = sumUsd(images.map((row) => row.estUsd));
  const signal = new AbortController();
  const cancel = () => signal.abort();
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  await withSmokeBudget(ROOT_DIR, cap, async (budget) => {
    const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
    const runId = stamp + '-' + crypto.randomBytes(4).toString('hex');
    const dir = path.join(ROOT_DIR, runId);
    fs.mkdirSync(dir, { mode: 0o700 });
    console.error('Wren ' + runId + ' · ' + images.length + ' images · $' + estimatedOutputUsd + ' output estimate · $' + estimatedOrderUsd + ' order estimate · $' + cap + ' cumulative cap');
    let reason;
    for (const row of images) {
      if (signal.signal.aborted) { reason = 'Cancelled'; break; }
      if (!budget.canFit(row.estUsd)) { reason = 'Insufficient budget or unexpected pricing'; break; }
      try {
        await draw(dir, row, source, prices, budget, signal.signal);
      } catch {
        reason = 'Stopped before completing the smoke order. Inspect its draft journal and ledger before spending again.';
        break;
      }
      console.error(describe(row));
      if (row.status !== 'done') { reason = 'Stopped after an incomplete order. Inspect its draft journal.'; break; }
      if (budget.summary().overrun) { reason = 'A bill exceeded its reservation. Check provider rates.'; break; }
    }
    const report = { v: 1, ok: !reason, reason, runId, plan, estimatedOutputUsd, estimatedOrderUsd, images, budget: budget.summary() };
    try { saveReport(dir, report); }
    catch {
      report.ok = false;
      report.reason ??= 'Local report write failed. Preserve this terminal report and the draft journals.';
    }
    printJson(report);
    if (!report.ok) process.exitCode = 1;
  });
}

async function main(argv) {
  if (argv.length === 1 && argv[0] === '--help') return console.log(USAGE);
  if (argv.length === 1 && argv[0] === '--report') {
    return withSmokeBudget(ROOT_DIR, HARD_CAP_USD, (budget) => printJson({ budget: budget.summary() }));
  }
  if (argv.length === 2 && argv[0] === '--install-thumbnails' && SMOKE_RUN_ID.test(argv[1])) {
    const { installThumbnails } = await import('../lib/cast-thumbnails.js');
    const index = await installThumbnails(path.join(ROOT_DIR, argv[1]), path.join(ROOT, 'web/ui/public/cast-styles'));
    return printJson(index);
  }
  const args = parseArgs(argv);
  assertKnownArgs(args, ['plan', 'cap'], USAGE);
  if (argv.length !== (args.cap === undefined ? 2 : 4) || !['live', 'ab', 'views', 'all'].includes(args.plan)) throw bad(USAGE);
  if (args.cap !== undefined && !/^(?:0|[1-3])(?:\.\d{1,4})?$/.test(args.cap)) throw bad(USAGE);
  return run(args.plan, Number(args.cap ?? HARD_CAP_USD));
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
