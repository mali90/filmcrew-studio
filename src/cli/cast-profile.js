#!/usr/bin/env node
// AI cast creation: draft a character's profile with your LLM.
//
//   web mode    npm run cast-profile -- --draft <dir> --server --job p<N>
//               Run by the web server, as `cast-images --batch` is. It takes no lock and never writes
//               draft.json: the server is that file's one writer, and records the new draft from the
//               job's journal (profile/p<N>.journal.json, this child's own record — see below) and
//               its tail.
//   standalone  npm run cast-profile -- --draft <dir|id>
//
// The profile is written from the draft's DESCRIPTION alone, through the same complete() the planner
// uses (src/lib/llm.js). The LLM never sees the images — no path and no image data reach the prompt —
// so the profile describes who the character is and how they behave, and leaves their look to the
// reference images. It costs one LLM call and no image spend.
//
// Every run writes a NEW profile/draft-<N>.md (exclusive create): an LLM answer is never overwritten,
// and draft.json is never written here — in the web app the server records the draft, and a
// standalone commit reads the newest draft-<N>.md from disk.
//
// ONE WRITER. A standalone run holds the draft's writer lock from its read to its write, the LLM call
// included, so no commit or discard from another terminal can land while the profile is being drafted
// (and then never apply it). Web mode takes no lock: the server takes that same lock around each of
// its own short read → check → write sections on draft.json, so a child holding it for the length of
// an LLM call would make every studio write on the draft (an edit, a selection, a batch) answer 409
// until the LLM came back. The server instead refuses commit and discard while the profile job is
// pending. Every refusal that comes before the LLM call — a draft that is not open, an extend draft, no
// name, a name the save would refuse, a profile folder that links out of the draft — runs in both modes.
//
// THE JOB'S JOURNAL (web mode). After those checks, and before the LLM is called, the child checks
// that draft.json still lists ITS job as pending (a job the server ended or cancelled meanwhile buys no
// LLM call — runBatch's rule), then claims profile/p<N>.journal.json with an exclusive create, naming
// its own pid; it ends it once, with the file it wrote or the error it stopped on. The server (and a
// standalone save) judge the job by that record — the worker's pid while it runs, the file it names
// when it ends — never by the pid of the server that queued it, which this child can outlive, and never
// by the newest draft-N.md in the folder, which a terminal's own run may have written.
//
// stdout: the JSON tail {ok, draftId, file, chars, provider, model, transport}. Failures exit 1 and
// write nothing; a typed LLM error keeps its reason (config | refused | truncated | empty | …) on
// stderr rather than being flattened into "it failed".
import fs from 'node:fs';
import path from 'node:path';
import config, { resolvePath } from '../../config.js';
import log from '../lib/logger.js';
import { parseArgs } from '../lib/args.js';
import { complete, stopCliChildren } from '../lib/llm.js';
import {
  PROFILE_JOB_RE, claimProfileJournal, readDraft, withDraftLock, writeProfileJournal,
} from '../lib/cast-draft.js';
import { PROFILE_READ_MAX, assertNameFree, profileFor } from '../lib/cast-commit.js';
import { PROFILE_SYSTEM, profilePrompt, profileStyleFooter } from '../lib/cast-prompts.js';
import { argReader, assertKnownArgs, assertNoPendingProfile, bad, failAndExit, printJson, shown } from '../lib/cast-cli.js';

const USAGE = [
  'Usage: npm run cast-profile -- --draft <dir|id>',
  '       npm run cast-profile -- --draft <dir> --server --job p<N>   (run by the web app: takes no lock, never writes draft.json)',
].join('\n');
const args = parseArgs();
const { draftDir: draftDirOf } = argReader(args, USAGE);
const STUDIO_DIR = resolvePath(config.cast.studioDir);
const PROFILES_DIR = resolvePath(config.engine.profilesDir);
const REFS_DIR = resolvePath(config.elements.referencesDir);
/** Draft N wins over draft N-1 at commit, so N only ever grows; 999 is a typo guard, not a budget. */
const MAX_DRAFTS = 999;

/** A reply wrapped in one Markdown code fence (despite the instructions) is unwrapped, nothing more. */
function unfence(text) {
  const m = /^```[a-z]*\s*\n([\s\S]*?)\n```\s*$/i.exec(text.trim());
  return (m ? m[1] : text).trim();
}

// Check capacity before paying. Gaps are never reused because the highest number wins at save.
async function nextDraftNumber(dir, first = 1) {
  const files = await fs.promises.readdir(dir).catch((e) => {
    if (e.code === 'ENOENT') return [];
    throw e;
  });
  let next = first;
  for (const file of files) {
    const match = /^draft-(\d+)\.md$/.exec(file);
    if (match) next = Math.max(next, Number(match[1]) + 1);
  }
  if (next > MAX_DRAFTS) throw bad(`profile draft numbers are limited to ${MAX_DRAFTS}`, 'start a new draft');
  return next;
}

/**
 * Write profile/draft-<N>.md for the next N on disk, with exclusive create: two runs racing for the
 * same N both succeed with different files, and an existing draft (maybe edited by hand) is never
 * replaced.
 */
async function writeNextDraft(dir, text) {
  await fs.promises.mkdir(dir, { recursive: true });
  let n = await nextDraftNumber(dir);
  for (;;) {
    try {
      await fs.promises.writeFile(path.join(dir, `draft-${n}.md`), text, { flag: 'wx' });
      return n;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      n = await nextDraftNumber(dir, n + 1);
    }
  }
}

// Stopped (a cancel from the web app's queue, or any SIGTERM): the provider CLI it may be waiting
// on (LLM_TRANSPORT=cli) is stopped too, and this process exits only once it has — so the queue never
// starts the next LLM job while a cancelled one is still working, and maybe billing, with no one left
// to record its answer.
process.once('SIGTERM', () => {
  stopCliChildren().finally(() => process.exit(143));
});

async function main() {
  assertKnownArgs(args, ['draft', 'server', 'job'], USAGE); // before the LLM: a mistyped flag is never silently ignored
  // `--server yes` reads as a value, not the flag: refused before the LLM, as cast-images refuses `--new x`.
  if (args.server !== undefined && args.server !== true) throw bad('--server takes no value', USAGE);
  // The web job's name: required in web mode (its journal is the job's record), meaningless without it.
  if (args.server === true && (typeof args.job !== 'string' || !PROFILE_JOB_RE.test(args.job))) throw bad('--server needs --job p<N> (the web job it runs)', USAGE);
  if (args.server !== true && args.job !== undefined) throw bad('--job is only for --server (the web app\'s profile job)', USAGE);
  const draftDir = draftDirOf(STUDIO_DIR);
  // Web mode: no lock (see the header) — the server holds off commit and discard while this job is
  // pending, and its own short writes on draft.json must not wait out an LLM call.
  if (args.server === true) return draftProfile(draftDir, { job: args.job });
  // The draft's writer lock is held from the read to the write, the LLM call included: a commit or
  // discard from another terminal cannot save the draft while a paid profile is being drafted for it
  // (and then never apply it).
  return withDraftLock(draftDir, () => draftProfile(draftDir), { command: 'cast-profile' });
}

async function draftProfile(draftDir, { job = null } = {}) {
  const draft = await readDraft(draftDir);
  const brief = draft.brief ?? {};
  // Checked before the LLM is called: a saved or discarded draft never applies another profile, so a
  // call on it would be paid for and thrown away.
  if (draft.status !== 'open') {
    throw Object.assign(new Error(`draft ${draft.id} is ${draft.status} — a new profile draft would never be saved, so the LLM was not called.`), {
      statusCode: 409, hint: draft.status === 'committed' ? 'edit the character\'s profile on its page instead' : 'only an open draft takes a new profile draft',
    });
  }
  // Adding views to an existing character never touches its profile (an append commit reads no
  // profile draft), so a profile drafted here would be paid for and never used.
  if (draft.kind === 'extend') {
    throw Object.assign(new Error(`draft ${draft.id} adds images to ${draft.target?.name ?? 'an existing character'}, whose profile it never changes — the LLM was not called.`), {
      statusCode: 409, hint: 'edit the character\'s profile on its page instead',
    });
  }
  // Standalone, under the draft's lock: never beside a web profile job that may still be calling the
  // LLM (its worker holds no lock) — two paid answers would race, and the one the web app records would
  // not be the one a save reads. Web mode is that job, checked by claimJob below.
  if (!job) await assertNoPendingProfile(draft, draftDir, 'draft another profile');
  // Checked before the LLM is called: a nameless prompt would cost a call and come back unusable.
  if (!String(brief.name ?? '').trim()) {
    throw bad(`draft ${draft.id} has no name yet — the profile talks about them by name.`, 'name the character first');
  }
  // …and with the save's own rules (a free profile slug, no reference clash either way): no
  // standalone command renames a draft, so a profile drafted under a name the save refuses could
  // never be applied.
  try {
    await assertNameFree({ name: String(brief.name), profilesDir: PROFILES_DIR, refsDir: REFS_DIR });
  } catch (e) {
    throw Object.assign(
      bad(`draft ${draft.id} cannot be saved under its name (${JSON.stringify(brief.name)}): ${e.message} — the LLM was not called.`,
        'start a draft under a free name (free): npm run cast-draft -- new --name <name> --description "…"'),
      { statusCode: e.statusCode ?? 400 },
    );
  }
  // The profile lands in the draft's OWN profile folder: through a link out of the draft the file
  // would be written somewhere else, and the save (which reads only the draft's own files) would
  // never apply the call that paid for it.
  const profileDir = path.join(draftDir, 'profile');
  const folder = await fs.promises.lstat(profileDir).catch((e) => {
    if (e.code === 'ENOENT') return null;
    throw e;
  });
  if (folder && !folder.isDirectory()) {
    throw Object.assign(new Error(`draft ${draft.id}: its profile folder links elsewhere (or is not a folder) — the LLM was not called.`), {
      statusCode: 409, hint: 'replace profile/ with a real folder inside the draft',
    });
  }
  await nextDraftNumber(profileDir);
  // Only a confirmed Studio redraft knows how to set aside an active edit.
  if (!job && folder) {
    const { source } = await profileFor(draftDir, brief.name, { maxBytes: PROFILE_READ_MAX });
    if (source === 'profile/edited.md') {
      throw bad('profile/edited.md takes priority over a new answer at save — the LLM was not called.',
        'Draft the profile from Studio to replace the edit, or move edited.md somewhere safe before retrying.');
    }
  }
  const style = brief.style || null;
  const prompt = profilePrompt({ brief, style });

  // Web mode: the job must still be the one draft.json asks for, and this child claims it — both
  // before the LLM is called (see the header).
  const journal = job ? await claimJob(draftDir, draft, job) : null;
  const end = async (patch) => {
    if (!journal) return null;
    try {
      await writeProfileJournal(draftDir, job, { ...journal, ...patch, endedAt: new Date().toISOString() });
      return null;
    } catch (e) {
      log.error(`the profile job's journal could not be written (${e.message}) — the server reads this run's tail instead`);
      return e.message;
    }
  };

  log.step(`Cast profile — ${draft.id}`);
  log.info(`Uses your LLM (${config.llm.provider}, ${config.llm.model} via ${config.llm.transport}), no image spend — drafted from the description only; the LLM never sees the images.`);

  let text;
  let n;
  try {
    // complete()'s typed errors (err.reason) propagate untouched: the catch below prints the reason.
    // A lost response or gateway failure can still be billed. One purchase authorizes one POST.
    const reply = unfence(String((await complete({ system: PROFILE_SYSTEM, prompt, retries: 0 })) ?? ''));
    if (!reply) {
      throw Object.assign(new Error(`${config.llm.provider} returned an empty profile — nothing was written. Draft it again.`), { reason: 'empty' });
    }
    // The style bullet keeps every planned shot in the look the images were made in. The prompt asks
    // for it word for word; it is added here when the model left it out.
    const footer = style ? profileStyleFooter(style) : '';
    text = `${footer && !reply.includes(footer) ? `${reply}\n${footer}` : reply}\n`;
    n = await writeNextDraft(profileDir, text);
  } catch (e) {
    await end({ state: 'failed', error: String(e?.message ?? e).slice(0, 600), reason: e?.reason ?? null });
    throw e;
  }
  const file = `profile/draft-${n}.md`;
  const journalError = await end({ state: 'done', file, chars: text.length, provider: config.llm.provider, model: config.llm.model });
  log.info(`Wrote ${shown(path.join(draftDir, file))} (${text.length} characters). Edit it freely — a commit saves the newest draft.`);
  printJson({
    ok: true, draftId: draft.id, file, chars: text.length,
    provider: config.llm.provider, model: config.llm.model, transport: config.llm.transport,
    ...(journalError ? { journalError } : {}),
  });
}

/**
 * Web mode, before the LLM: draft.json must still list THIS job as pending (one the server ended,
 * cancelled or replaced meanwhile buys no LLM call), and the job's journal is claimed with an
 * exclusive create naming this worker's pid (a job that already ran is never run again). Returns the
 * claimed entry.
 */
async function claimJob(draftDir, draft, job) {
  const jobId = `cast:${draft.id}/${job}`;
  const p = draft.profile ?? {};
  if (p.jobId !== jobId || !['queued', 'running'].includes(p.state)) {
    throw Object.assign(new Error(`draft ${draft.id}: draft.json no longer asks for profile job ${job} (it lists ${p.jobId ?? 'none'}, ${p.state ?? 'none'}) — the LLM was not called.`), {
      statusCode: 409, hint: 'draft the profile again from the web app',
    });
  }
  const entry = { v: 1, jobId, draftId: draft.id, pid: process.pid, state: 'running', startedAt: new Date().toISOString(), endedAt: null };
  await fs.promises.mkdir(path.join(draftDir, 'profile'), { recursive: true });
  if (!(await claimProfileJournal(draftDir, job, entry))) {
    throw Object.assign(new Error(`draft ${draft.id}: profile job ${job} has already run (its journal exists) — the LLM was not called again.`), {
      statusCode: 409, hint: 'draft the profile again from the web app',
    });
  }
  return entry;
}

// A typed LLM error says WHY (config, refused, truncated, empty, …): failAndExit keeps the reason.
main().catch((e) => failAndExit(log, e));
