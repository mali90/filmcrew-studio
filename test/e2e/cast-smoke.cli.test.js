// The production CLI has no flag to reset or redirect its account. Run real child
// processes in a disposable checkout and count HTTP requests at the local queues.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { mkTmp } from '../helpers/tmp.js';
import { ROOT } from '../helpers/fixtures.js';
import { startFalServer } from '../helpers/fal-server.js';
import { startSegmindServer } from '../helpers/segmind-server.js';
import { STYLE_PRESETS } from '../../src/lib/cast-prompts.js';

const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const hash = (data) => createHash('sha256').update(data).digest('hex');
const wren = 'elements/references/wren-01.png';
const table = 'web/server/lib/prices.json';
const models = ['gpt-image-2.6-sunburst@fal', 'nano-banana-3@fal'];

async function checkout(t, falOptions = {}) {
  const { dir, cleanup } = mkTmp('cast-smoke-cli');
  t.after(cleanup);
  for (const rel of ['config.js', 'package.json', 'src', 'node_modules/dotenv', table, wren]) {
    fs.cpSync(path.join(ROOT, rel), path.join(dir, rel), { recursive: true });
  }
  const fal = await startFalServer({ opts: { imageCost: 0.045, imageSize: [48, 48], ...falOptions } });
  const sg = await startSegmindServer({ opts: { cost: 0.06 } });
  t.after(async () => { await fal.close(); await sg.close(); });
  const root = path.join(dir, 'work/cast-smoke');
  function start(args, extra = {}) {
    const child = spawn(process.execPath, [path.join(dir, 'src/cli/cast-smoke.js'), ...args], {
      cwd: dir,
      env: {
        ...process.env, DOTENV_CONFIG_PATH: '/nonexistent/.env.for.tests', LOG_LEVEL: 'error',
        LLM_API_KEY: '', ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '', GEMINI_API_KEY: '',
        FAL_KEY: 'test-fal-secret', FAL_API_KEY: '', FAL_BASE_URL: fal.baseUrl,
        SEGMIND_API_KEY: 'test-sg-secret', SEGMIND_BASE_URL: sg.baseUrl,
        FAL_UPLOAD_MODE: 'data-uri', SEGMIND_UPLOAD_MODE: 'data-uri',
        CAST_IMAGE_TIMEOUT_MS: '10000', IMAGE_MODEL: 'custom@fal',
        ...extra,
      },
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const done = new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
    return { child, done };
  }
  return { dir, fal, sg, root, start, run: (args, extra) => start(args, extra).done };
}

test('cast-smoke is explicit about what can spend and refuses invalid flags before any POST', async (t) => {
  const { dir, run, fal, sg } = await checkout(t);
  assert.equal(read(path.join(dir, 'package.json')).scripts['cast-smoke'], 'node src/cli/cast-smoke.js');
  assert.equal((await run(['--help'])).code, 0);
  for (const args of [[], ['--plan', 'unknown'], ['--plan', 'live', '--cap', '3.01'],
    ['--plan', 'live', '--cap', '1abc'], ['--plan', 'live', '--cap', ''], ['--plan', 'ab', '--extra'],
    ['--plan', 'ab', '--cap', '0', '--cap', '3'], ['--plan', 'ab', '--plan', 'live'],
    ['--plan', 'live', '--install-thumbnails', 'abc'], ['--install-thumbnails', '..']]) {
    assert.notEqual((await run(args)).code, 0, JSON.stringify(args));
  }
  const noKeys = { FAL_KEY: '', SEGMIND_API_KEY: '' };
  const missing = await run(['--plan', 'live'], noKeys);
  assert.notEqual(missing.code, 0);
  assert.match(missing.stderr, /key/i);
  const prices = read(path.join(dir, table));
  delete prices[models[1]];
  fs.writeFileSync(path.join(dir, table), JSON.stringify(prices));
  const noPrice = await run(['--plan', 'ab']);
  assert.notEqual(noPrice.code, 0);
  assert.match(noPrice.stderr, /price|estimate/i);
  fs.cpSync(path.join(ROOT, table), path.join(dir, table));
  fs.writeFileSync(path.join(dir, wren), 'user replaced the sample');
  const privateImage = await run(['--plan', 'all']);
  assert.notEqual(privateImage.code, 0);
  assert.match(privateImage.stderr, /Wren/);
  assert.equal(fal.imagePosts() + sg.queued.length, 0);
});

test('all orders 4 provider checks, 8 pairs and 3 paired views through the draft engine', async (t) => {
  const { root, run, fal, sg } = await checkout(t);
  const { code, stdout, stderr } = await run(['--plan', 'all']);
  assert.equal(code, 0, stderr);
  const report = JSON.parse(stdout);
  assert.ok(report.ok);
  assert.equal(report.estimatedOutputUsd, 1.24);
  assert.equal(report.estimatedOrderUsd, 1.3478);
  assert.ok(report.images.filter((i) => i.model === models[1]).every((i) => i.estUsd === 0.0512));
  assert.equal(fal.imagePosts(), 24);
  assert.equal(sg.queued.length, 2);
  assert.equal(report.images.length, 26);
  assert.equal(report.budget.estimatedUsd, 0.6736); // 12 squares + 1 portrait on fal GPT
  assert.equal(report.budget.billedUsd, 0.615); // 11 Nano + 2 Segmind
  assert.equal(report.budget.uncertainUsd, 0);
  const folder = path.join(root, report.runId);
  assert.deepEqual(read(path.join(folder, 'run.json')).images, report.images);
  const sheet = fs.readFileSync(path.join(folder, 'index.html'), 'utf8');
  assert.equal(sheet.match(/<img\b/g)?.length, 26);
  const ledger = fs.readFileSync(path.join(root, 'ledger.jsonl'), 'utf8');
  assert.doesNotMatch([stdout, stderr, sheet, ledger].join(' '), /test-(?:fal|sg)-secret|data:image|127\.0\.0\.1/);
  assert.equal(report.images.filter((i) => i.section === 'live').length, 4);
  const jobs = [...fal.imageJobs, ...sg.queued];
  assert.equal(jobs.filter((j) => !j.args.image_urls).length, 2);
  const digest = hash(fs.readFileSync(path.join(ROOT, wren)));
  for (const { args } of jobs) {
    assert.match(args.prompt, /lighthouse keeper/i);
    if (args.image_urls) {
      assert.equal(args.image_urls.length, 1);
      assert.equal(hash(Buffer.from(args.image_urls[0].split(',')[1], 'base64')), digest);
    }
  }
  for (const model of models) {
    const rows = report.images.filter((i) => i.model === model);
    assert.deepEqual(rows.filter((i) => i.section === 'ab').map((i) => i.style), STYLE_PRESETS.map((s) => s.id));
    assert.deepEqual(rows.filter((i) => i.section === 'views').map((i) => i.view), ['three-quarter', 'profile', 'full-body']);
  }
  for (const row of report.images) {
    assert.equal(row.status, 'done');
    const file = path.join(folder, row.file);
    assert.equal(hash(fs.readFileSync(file)), row.sha256);
    const draft = read(path.join(file, '../../draft.json'));
    assert.equal(draft.brief.name, 'Wren');
    assert.equal(draft.ledger.length, 1);
    assert.equal(draft.ledger[0].submits, 1);
    assert.equal(draft.batches[0].state, 'done');
  }
});

test('partial cap leaves excess items not-sent and a new process counts the prior spend', async (t) => {
  const { run, fal, sg } = await checkout(t);
  const first = await run(['--plan', 'views', '--cap', '0.2199']);
  assert.notEqual(first.code, 0);
  const a = JSON.parse(first.stdout);
  assert.equal(a.images.filter((i) => i.status === 'done').length, 1);
  assert.equal(a.images.filter((i) => i.status === 'not-sent').length, 5);
  const second = await run(['--plan', 'live', '--cap', '0.20']);
  assert.notEqual(second.code, 0);
  assert.equal(JSON.parse(second.stdout).budget.accountedUsd, 0.11);
  assert.equal(fal.imagePosts() + sg.queued.length, 1);
});

test('a lost submit is held at its full reservation, never automatically retried', async (t) => {
  const { run, fal, sg } = await checkout(t, { imageSubmit5xx: 1 });
  const result = await run(['--plan', 'ab']);
  assert.notEqual(result.code, 0);
  const report = JSON.parse(result.stdout);
  assert.equal(report.budget.uncertainUsd, 0.11);
  assert.equal(report.budget.estimatedUsd, 0);
  assert.equal(report.images[0].status, 'failed');
  assert.equal(fal.imagePosts(), 1);
  const next = await run(['--plan', 'ab', '--cap', '0.21']);
  assert.equal(JSON.parse(next.stdout).budget.uncertainUsd, 0.11);
  assert.equal(fal.imagePosts() + sg.queued.length, 1);
});

test('one provider key is enough and a returned bill uses the actual receipt', async (t) => {
  const { run, fal, sg } = await checkout(t);
  const result = await run(['--plan', 'live'], { FAL_KEY: '' });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(sg.queued.length, 2);
  assert.equal(fal.imagePosts(), 0);
  assert.equal(JSON.parse(result.stdout).budget.billedUsd, 0.12);
});

test('a second process cannot enter during a POST and a hard kill leaves the hold on disk', async (t) => {
  const { root, start, run, fal } = await checkout(t, { imageSubmitHang: true });
  const first = start(['--plan', 'live']);
  t.after(() => { if (first.child.exitCode === null) first.child.kill('SIGKILL'); });
  const deadline = Date.now() + 10000;
  while (!fal.imagePosts() && first.child.exitCode === null && Date.now() < deadline) await delay(20);
  assert.equal(fal.imagePosts(), 1);
  assert.match(fs.readFileSync(path.join(root, 'ledger.jsonl'), 'utf8'), /reserve/);
  const other = await run(['--plan', 'ab']);
  assert.notEqual(other.code, 0);
  assert.match(other.stderr, /lock|already/i);
  first.child.kill('SIGKILL');
  await first.done;
  const stale = await run(['--plan', 'live']);
  assert.notEqual(stale.code, 0);
  assert.match(stale.stderr, /lock|already/i);
  // Simulate the documented operator action only after the owner is known dead.
  fs.rmSync(path.join(root, '.ledger.lock'), { recursive: true, force: true });
  const report = await run(['--report'], { FAL_KEY: '', SEGMIND_API_KEY: '' });
  assert.equal(report.code, 0, report.stderr);
  assert.equal(JSON.parse(report.stdout).budget.uncertainUsd, 0.11);
  assert.equal(fal.imagePosts(), 1);
});

test('the provider check uses inline Wren even when both configured upload modes use storage', async (t) => {
  const { fal, sg, run } = await checkout(t);
  const result = await run(['--plan', 'live'], {
    FAL_UPLOAD_MODE: 'storage', SEGMIND_UPLOAD_MODE: 'fal-storage', FAL_STORAGE_INITIATE_URL: fal.baseUrl + '/storage/upload/initiate',
  });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(fal.requests.filter((r) => r.method === 'POST').length, 2);
  for (const { args } of [fal.imageJobs[1], sg.queued[1]]) assert.match(args.image_urls[0].slice(0, 24), /^data:image\/png;base64,/);
});

test('smoke makes one submit attempt even after a 429 and releases only the rejected hold', async (t) => {
  const { run, fal, sg } = await checkout(t, { imageRateLimitTimes: 1 });
  sg.opts.rateLimitTimes = 1;
  for (const key of ['FAL_KEY', 'SEGMIND_API_KEY']) {
    const result = await run(['--plan', 'live'], {
      [key]: '', FAL_MAX_RETRIES: '3', SEGMIND_MAX_RETRIES: '3', FAL_RETRY_BACKOFF_MS: '1', SEGMIND_RETRY_BACKOFF_MS: '1',
    });
    assert.notEqual(result.code, 0);
    assert.equal(JSON.parse(result.stdout).budget.accountedUsd, 0);
  }
  assert.equal(fal.imagePosts(), 1);
  assert.equal(sg.requests.filter((r) => r.method === 'POST').length, 1);
});

test('a ledger truncated on a line boundary cannot forget an existing submitted order', async (t) => {
  const { root, run, fal, sg } = await checkout(t);
  const first = await run(['--plan', 'live'], { SEGMIND_API_KEY: '' });
  assert.equal(first.code, 0, first.stderr);
  const file = path.join(root, 'ledger.jsonl');
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines.length, 5);
  fs.writeFileSync(file, lines.slice(0, 3).join('\n') + '\n');
  const retry = await run(['--plan', 'views']);
  assert.notEqual(retry.code, 0);
  assert.match(retry.stderr, /ledger/);
  assert.equal(fal.imagePosts() + sg.queued.length, 2);
});

for (const failure of ['journal', 'ledger', 'journal and report', 'billed journal']) {
  test('an accepted image keeps its receipt on ' + failure + ' write failure', async (t) => {
    const { dir, root, run, fal, sg } = await checkout(t);
    fs.writeFileSync(path.join(dir, 'fault.mjs'), `
      import fs from 'node:fs';
      const rename = fs.promises.rename;
      const write = fs.writeFileSync;
      const failure = ${JSON.stringify(failure)};
      fs.promises.rename = async (from, to) => {
        if (failure.includes('journal') && to.endsWith('.journal.json')) {
          const j = JSON.parse(fs.readFileSync(from, 'utf8'));
          if (Object.values(j.images).some((i) => i.requestId)) throw Error('journal full');
        }
        return rename(from, to);
      };
      fs.writeFileSync = (target, data, ...rest) => {
        if (failure === 'ledger' && typeof target === 'number' && String(data).includes('"type":"result"')) throw Error('ledger full');
        if (failure.includes('report') && String(target).endsWith('run.json')) throw Error('report full');
        return write(target, data, ...rest);
      };
    `);
    const billed = failure === 'billed journal';
    const outcome = await run(['--plan', 'live'], { NODE_OPTIONS: '--import=./fault.mjs', ...(billed && { FAL_KEY: '' }) });
    assert.notEqual(outcome.code, 0);
    assert.equal(fal.imagePosts() + sg.queued.length, 1);
    assert.doesNotMatch(outcome.stdout + outcome.stderr, /test-(?:fal|sg)-secret|data:image|127\.0\.0\.1/);
    const report = JSON.parse(outcome.stdout);
    assert.equal(report.ok, false);
    assert.match(report.reason, /journal|ledger/i);
    const row = report.images[0];
    assert.equal(row.status, 'done');
    assert.equal(row.submits, 1);
    assert.equal(row.requestId, (billed ? sg.queued : fal.imageJobs)[0].id);
    assert.equal(row.billedUsd, billed ? 0.06 : null);
    assert.equal(report.budget.uncertainUsd, failure === 'ledger' ? 0.11 : 0);
    assert.ok(report.images.slice(1).every((r) => r.status === 'not-sent'));
    const folder = path.join(root, report.runId);
    if (!failure.includes('report')) assert.deepEqual(read(path.join(folder, 'run.json')), report);
    if (failure.includes('journal')) {
      const file = path.join(folder, 'drafts', row.draftId, 'batches', 'b001.recovery.json');
      const record = read(file);
      assert.equal(record.requestId, row.requestId);
      assert.ok(record.statusUrl && record.responseUrl);
      if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o077, 0);
    }
    const after = await run(['--report']);
    assert.equal(after.code, 0, after.stderr);
    assert.equal(JSON.parse(after.stdout).budget.accountedUsd, billed ? 0.06 : 0.11);
    assert.equal(fal.imagePosts() + sg.queued.length, 1);
  });
}

test('private smoke runs shield the entire receipt tree even with umask 022', { skip: process.platform === 'win32' }, async (t) => {
  const { dir, run, root } = await checkout(t);
  fs.writeFileSync(path.join(dir, 'shared.mjs'), 'process.umask(0o022);');
  const result = await run(['--plan', 'live'], { SEGMIND_API_KEY: '', NODE_OPTIONS: '--import=./shared.mjs' });
  assert.equal(result.code, 0, result.stderr);
  const folder = path.join(root, JSON.parse(result.stdout).runId);
  assert.equal(fs.statSync(folder).mode & 0o777, 0o700);
});

test('a fractional smoke quote reserves and reports the rounded order total', async (t) => {
  const { dir, run, root, fal } = await checkout(t);
  const prices = read(path.join(dir, table));
  prices[models[0]].perImageUsd.square = 0.05551;
  fs.writeFileSync(path.join(dir, table), JSON.stringify(prices));
  const result = await run(['--plan', 'live'], { SEGMIND_API_KEY: '' });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(fal.imagePosts(), 2);
  const report = JSON.parse(result.stdout);
  assert.equal(report.estimatedOrderUsd, 0.1112);
  assert.equal(report.budget.estimatedUsd, 0.1112);
  const ledger = fs.readFileSync(path.join(root, 'ledger.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(ledger.filter((row) => row.type === 'reserve').map((row) => row.estimate), [0.0556, 0.0556]);
});
