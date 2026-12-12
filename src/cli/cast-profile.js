#!/usr/bin/env node
// AI cast creation: draft a character's profile with your LLM.
//
//   npm run cast-profile -- --draft <dir|id>
//
// The profile is written from the draft's DESCRIPTION alone, through the same complete() the planner
// uses (src/lib/llm.js). The LLM never sees the images — no path and no image data reach the prompt —
// so the profile describes who the character is and how they behave, and leaves their look to the
// reference images. It costs one LLM call and no image spend.
//
// Every run writes a NEW profile/draft-<N>.md (exclusive create): an LLM answer is never overwritten,
// and draft.json is never written here — in the web app the server records the draft, and a
// standalone commit reads the newest draft-<N>.md from disk. The run holds the draft's writer lock,
// so no commit or discard can land while the profile is being drafted.
//
// stdout: the JSON tail {ok, draftId, file, chars, provider, model, transport}. Failures exit 1 and
// write nothing; a typed LLM error keeps its reason (config | refused | truncated | empty | …) on
// stderr rather than being flattened into "it failed".
import fs from 'node:fs';
import path from 'node:path';
import config, { resolvePath } from '../../config.js';
import log from '../lib/logger.js';
import { parseArgs } from '../lib/args.js';
import { complete } from '../lib/llm.js';
import { readDraft, withDraftLock } from '../lib/cast-draft.js';
import { assertNameFree } from '../lib/cast-commit.js';
import { PROFILE_SYSTEM, profilePrompt, profileStyleFooter } from '../lib/cast-prompts.js';
import { argReader, assertKnownArgs, bad, failAndExit, printJson, shown } from '../lib/cast-cli.js';

const USAGE = 'Usage: npm run cast-profile -- --draft <dir|id>';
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

/**
 * Write profile/draft-<N>.md for the next N on disk, with exclusive create: two runs racing for the
 * same N both succeed with different files, and an existing draft (maybe edited by hand) is never
 * replaced.
 */
async function writeNextDraft(dir, text) {
  await fs.promises.mkdir(dir, { recursive: true });
  const taken = (await fs.promises.readdir(dir)).map((f) => /^draft-(\d+)\.md$/.exec(f)).filter(Boolean).map((m) => Number(m[1]));
  for (let n = Math.max(0, ...taken) + 1; n <= MAX_DRAFTS; n += 1) {
    try {
      await fs.promises.writeFile(path.join(dir, `draft-${n}.md`), text, { flag: 'wx' });
      return n;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
  }
  throw bad(`this draft already has ${MAX_DRAFTS} profile drafts`, 'start a new draft');
}

async function main() {
  assertKnownArgs(args, ['draft'], USAGE); // before the LLM: a mistyped flag is never silently ignored
  const draftDir = draftDirOf(STUDIO_DIR);
  // The draft's writer lock is held from the read to the write, the LLM call included: a commit or
  // discard from another terminal cannot save the draft while a paid profile is being drafted for it
  // (and then never apply it).
  return withDraftLock(draftDir, () => draftProfile(draftDir), { command: 'cast-profile' });
}

async function draftProfile(draftDir) {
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
  const profileDir = await fs.promises.lstat(path.join(draftDir, 'profile')).catch(() => null);
  if (profileDir && !profileDir.isDirectory()) {
    throw Object.assign(new Error(`draft ${draft.id}: its profile folder links elsewhere (or is not a folder) — the LLM was not called.`), {
      statusCode: 409, hint: 'replace profile/ with a real folder inside the draft',
    });
  }
  const style = brief.style || null;
  const prompt = profilePrompt({ brief, style });

  log.step(`Cast profile — ${draft.id}`);
  log.info(`Uses your LLM (${config.llm.provider}, ${config.llm.model} via ${config.llm.transport}), no image spend — drafted from the description only; the LLM never sees the images.`);

  // complete()'s typed errors (err.reason) propagate untouched: the catch below prints the reason.
  const reply = unfence(String((await complete({ system: PROFILE_SYSTEM, prompt })) ?? ''));
  if (!reply) {
    throw Object.assign(new Error(`${config.llm.provider} returned an empty profile — nothing was written. Draft it again.`), { reason: 'empty' });
  }
  // The style bullet keeps every planned shot in the look the images were made in. The prompt asks
  // for it word for word; it is added here when the model left it out.
  const footer = style ? profileStyleFooter(style) : '';
  const text = `${footer && !reply.includes(footer) ? `${reply}\n${footer}` : reply}\n`;

  const n = await writeNextDraft(path.join(draftDir, 'profile'), text);
  const file = `profile/draft-${n}.md`;
  log.info(`Wrote ${shown(path.join(draftDir, file))} (${text.length} characters). Edit it freely — a commit saves the newest draft.`);
  printJson({
    ok: true, draftId: draft.id, file, chars: text.length,
    provider: config.llm.provider, model: config.llm.model, transport: config.llm.transport,
  });
}

// A typed LLM error says WHY (config, refused, truncated, empty, …): failAndExit keeps the reason.
main().catch((e) => failAndExit(log, e));
