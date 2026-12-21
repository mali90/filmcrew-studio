#!/usr/bin/env node
// AI cast creation: manage drafts from the terminal. Every subcommand is file-only — no provider and
// no LLM is called, so none of them costs anything.
//
//   npm run cast-draft -- new --description "…" [--name Bea] [--look "…"] [--style 3d-animated] [--model …]
//   npm run cast-draft -- list
//   npm run cast-draft -- show --draft <dir|id>
//   npm run cast-draft -- commit --draft <dir|id> [--hero i003 --views i005,i006]
//   npm run cast-draft -- discard --draft <dir|id>
//
// `commit` saves the chosen images as the character's references (<slug>-01 is the hero, then the
// views), with one-line .txt sidecars, the profile (profile/edited.md, else the newest
// profile/draft-N.md, else the blank template) and characters/<slug>.json — through the same
// config-free src/lib/cast-commit.js the web server runs. It never overwrites: an existing profile,
// different bytes under a target name, or a slug that would claim another character's reference
// files exits 1 with the file named and nothing written. Committing again prints the same result.
//
// `discard` is soft: the draft is marked discarded and every file, paid images included, stays.
//
// ONE WRITER: `commit` and `discard` rewrite draft.json, so both hold the draft's writer lock across
// read → check → write (another cast command on the draft is refused), and both refuse (409) while
// any batch on the draft is queued or running — its images may yet be bought, and the web app may be
// writing the same file — or while the web app is drafting its profile (that LLM answer would never be
// applied). Do not run them on a draft the web app is working on.
//
// Folders come from config: CAST_STUDIO_DIR, PROFILES_DIR and ELEMENTS_REFERENCES_DIR.
// stdout: a JSON tail (commit: {ok, slug, files, profile, mode}); logs on stderr.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import config, { resolvePath } from '../../config.js';
import log from '../lib/logger.js';
import { parseArgs } from '../lib/args.js';
import { slug as slugify } from '../lib/text.js';
import {
  createDraft, draftView, foldJournals, isPidAlive, listDrafts, readDraft, setSelection, withDraftLock, writeDraft,
} from '../lib/cast-draft.js';
import { applyCommit, planCommit } from '../lib/cast-commit.js';
import { assertCliBinding } from '../lib/cast-binding.js';
import { defaultImageModel, normalizeImageModel } from '../lib/image-models.js';
import { hasFalKey, hasSegmindKey } from '../lib/image-gen.js';
import {
  argReader, assertKnownArgs, assertNoActiveBatches, assertNoPendingProfile, bad, failAndExit, printJson as print, shown,
} from '../lib/cast-cli.js';

const USAGE = [
  'Usage:',
  '  npm run cast-draft -- new --description "<who they are>" [--name <name>] [--look "…"] [--style <id>] [--model <model@provider>]',
  '  npm run cast-draft -- list',
  '  npm run cast-draft -- show --draft <dir|id>',
  '  npm run cast-draft -- commit --draft <dir|id> [--hero i003 --views i005,i006]',
  '  npm run cast-draft -- discard --draft <dir|id>',
].join('\n');

const args = parseArgs();
const { text, draftDir: draftDirOf } = argReader(args, USAGE);
const STUDIO_DIR = resolvePath(config.cast.studioDir);
const PROFILES_DIR = resolvePath(config.engine.profilesDir);
const REFS_DIR = resolvePath(config.elements.referencesDir);
const iso = () => new Date().toISOString();
const draftDirArg = () => draftDirOf(STUDIO_DIR);

/** The draft as it stands: every finished journal folded in, a dead process's batch `interrupted`. */
async function currentDraft(draftDir) {
  const stored = await readDraft(draftDir);
  return { stored, draft: await foldJournals(stored, draftDir, { isAlive: isPidAlive }) };
}

const changed = (a, b) => JSON.stringify(a) !== JSON.stringify(b);

async function listNames(dir) {
  try {
    return await fs.promises.readdir(dir);
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
}

// ── subcommands ─────────────────────────────────────────────────────────────
async function cmdNew() {
  // No key is needed to start a draft; the model is only picked here (auto by key when unset).
  const picked = text('model') || config.images.model || defaultImageModel({ hasFal: hasFalKey(), hasSegmind: hasSegmindKey() });
  let model;
  try {
    model = normalizeImageModel(picked).id;
  } catch (e) {
    throw bad(e.message);
  }
  const custom = model.startsWith('custom@') ? { provider: model.split('@')[1], ...config.images.custom } : null;
  const brief = { name: text('name') ?? '', description: text('description') ?? '', look: text('look') ?? '', style: text('style') ?? null };
  // createDraft validates the whole brief (name rule, lengths, style, model) before it writes anything.
  const { draft, draftDir } = await createDraft(STUDIO_DIR, { kind: 'scratch', brief, model, custom, now: iso() });
  log.info(`New draft ${draft.id} in ${shown(draftDir)} — nothing was spent. Its looks are paid images: npm run cast-images -- --draft ${draft.id} --looks [--count 4]`);
  print({ ok: true, draftId: draft.id, dir: draftDir, status: draft.status, model: draft.model, style: draft.brief.style });
}

async function cmdList() {
  print({ ok: true, drafts: await listDrafts(STUDIO_DIR) });
}

async function cmdShow() {
  const draftDir = draftDirArg();
  const { draft } = await currentDraft(draftDir); // a view: nothing is written
  print({ ok: true, draft: draftView(draft, draftDir, (abs) => pathToFileURL(abs).href) });
}

async function cmdCommit() {
  const draftDir = draftDirArg();
  // Read, checked and written under the draft's writer lock: no image run or discard from another
  // terminal can rewrite draft.json between this read and the save.
  return withDraftLock(draftDir, () => commitLocked(draftDir), { command: 'cast-draft commit' });
}

async function commitLocked(draftDir) {
  const { stored, draft: folded } = await currentDraft(draftDir);
  let draft = folded;
  assertNoActiveBatches(draft, 'commit'); // jobs pending (queued OR running) → 409
  await assertNoPendingProfile(draft, draftDir, 'commit'); // …and a web profile draft still being written

  if (args.hero !== undefined || args.views !== undefined) {
    const hero = text('hero') ?? draft.selection?.hero ?? null;
    // Each flag overrides its own half; the half left out keeps what the draft stores (a commit
    // cannot be repeated to add views it dropped).
    const views = args.views === undefined ? (draft.selection?.views ?? []) : text('views').split(',').map((s) => s.trim()).filter(Boolean);
    if (draft.status === 'open') draft = { ...draft, selection: setSelection(draft, { hero, views }) };
    else log.warn(`this draft is already ${draft.status} — --hero/--views are ignored`);
  }

  // The roster is every character with a profile; the reference files are what is on disk now
  // (planCommit rescans the folder too, so a stale list can only make the checks stricter).
  const roster = (await listNames(PROFILES_DIR)).filter((f) => f.endsWith('.md')).map((f) => slugify(f.slice(0, -3))).filter(Boolean);
  const existingRefs = await listNames(REFS_DIR);
  const now = iso();
  const dirs = { refsDir: REFS_DIR, profilesDir: PROFILES_DIR, studioDir: STUDIO_DIR };
  const plan = await planCommit({ draft, draftDir, ...dirs, roster, existingRefs, now });
  const guard = (fresh) => assertCliBinding(dirs, draftDir, fresh, undefined, plan);
  // Check before persisting any selection change and again under the save lock.
  await guard(draft);
  if (plan.conflicts.length) {
    // Nothing is written on a conflict — not the references, not the profile, not even the selection.
    throw Object.assign(new Error(`cannot save ${plan.name}: ${plan.conflicts.map((c) => c.reason).join('; ')}`), {
      statusCode: 409,
      hint: plan.conflicts.find((c) => c.hint)?.hint ?? (plan.mode === 'append'
        ? 'Check the existing references and their captions before trying again.'
        : 'existing files are never overwritten — rename the character, or move the files named here out of the way'),
    });
  }
  // The fold and the selection land first: the commit reads draft.json and records into it.
  if (changed(stored, draft)) await writeDraft(draftDir, draft, { now });
  const result = await applyCommit(plan, { draftDir, now, guard });
  const where = result.files.map((f) => path.basename(f.to ?? f)).join(', ');
  if (stored.status === 'committed') log.info(`Already saved as ${result.slug} (${where}) — nothing was written.`);
  else log.info(`${result.mode === 'append' ? 'Added' : 'Saved'} ${plan.name}: ${where}${result.profile ? ` + ${path.basename(result.profile)}` : ''} — local file writes only, free.`);
  print({ ok: result.ok, slug: result.slug, files: result.files, profile: result.profile, mode: result.mode });
}

async function cmdDiscard() {
  const draftDir = draftDirArg();
  return withDraftLock(draftDir, () => discardLocked(draftDir), { command: 'cast-draft discard' }); // see cmdCommit
}

async function discardLocked(draftDir) {
  const { stored, draft } = await currentDraft(draftDir);
  if (draft.status === 'committed' || draft.status === 'committing') {
    throw Object.assign(new Error(`this draft is ${draft.status}${draft.commit?.slug ? ` as ${draft.commit.slug}` : ''} — it cannot be discarded`), { statusCode: 409 });
  }
  assertNoActiveBatches(draft, 'discard'); // jobs pending (queued OR running) → 409
  await assertNoPendingProfile(draft, draftDir, 'discard');
  const next = draft.status === 'discarded' ? draft : { ...draft, status: 'discarded' };
  if (changed(stored, next)) await writeDraft(draftDir, next, { now: iso() });
  log.info(`Discarded draft ${draft.id}. Its files stay in ${shown(draftDir)} — delete that folder yourself to remove them.`);
  print({ ok: true, draftId: draft.id, status: 'discarded', dir: draftDir });
}

const COMMANDS = { new: cmdNew, list: cmdList, show: cmdShow, commit: cmdCommit, discard: cmdDiscard };

async function main() {
  // `--hero=i003` would otherwise be ignored and the stored selection saved instead.
  assertKnownArgs(args, ['name', 'description', 'look', 'style', 'model', 'draft', 'hero', 'views'], USAGE, { positionals: 1 });
  const cmd = args._[0];
  if (!cmd || !Object.hasOwn(COMMANDS, cmd)) throw bad(cmd ? `unknown subcommand "${cmd}"` : 'which subcommand?', USAGE);
  await COMMANDS[cmd]();
}

// Refusals (bad input, a conflict) are sentences; anything else keeps its stack for a bug report.
main().catch((e) => failAndExit(log, e));
