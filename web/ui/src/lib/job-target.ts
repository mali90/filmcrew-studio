// What a job in the global queue is called and where it may send the person. Three kinds of job share
// that queue and only one is a run, so every surface that links a job asks here: a cast creator job
// must never become /runs/cast:…, and an id that is not one of ours must never become a path.
import type { ActionKind } from '../../../shared/api-types';
import { DRAFT_ID_RE } from './cast-limits';

export interface JobTarget {
  kind: 'run' | 'draft' | 'voice';
  href: string | null;
  label: string;
  /** Whose job it is, for a 'draft' with a page. */
  draftId?: string;
}

export const KIND_LABEL: Record<ActionKind, string> = {
  plan: 'Planning',
  revise: 'Revising the plan',
  render: 'Rendering',
  probe: 'Probe render',
  'render-job': 'Re-rendering a job',
  assemble: 'Assembling the cut',
  upscale: 'Upscaling',
  'mint-voice': 'Minting a voice',
  'cast-looks': 'Generating looks',
  'cast-views': 'Generating views',
  'cast-edit': 'Editing an image',
  'cast-retrieve': 'Checking for finished images',
  'cast-profile': 'Drafting a profile',
};

/** A kind this build has no label for (a newer server) still renders — never a crash. */
export const kindLabel = (kind: string): string => (Object.hasOwn(KIND_LABEL, kind) ? KIND_LABEL[kind as ActionKind] : 'Working');

/** A cast creator job is `cast:<draftId>/<job>`: an image batch (b001) or a profile draft (p1). */
const CAST_JOB = /^cast:([^/]+)\/.+$/;

/** The page behind a queue item's runId (`href` null when it has none), and what to call it. */
export function jobTarget(runId: string): JobTarget {
  if (runId.startsWith('cast:')) {
    const draftId = CAST_JOB.exec(runId)?.[1] ?? '';
    if (!DRAFT_ID_RE.test(draftId)) return { kind: 'draft', href: null, label: 'Character draft' };
    return { kind: 'draft', href: `/cast/drafts/${draftId}`, label: 'Character draft', draftId };
  }
  // Keep the unique mint id for cancellation only. Older servers sent just voice-<name>.
  if (runId.startsWith('voice-')) return { kind: 'voice', href: null, label: runId.split(':', 1)[0]! };
  return { kind: 'run', href: `/runs/${runId}`, label: runId };
}

/** The last four characters of a draft id plus its batch or profile job, for the queue.
 *  Two drafts can share that suffix, so expand the code when it would be ambiguous. */
export function castJobCodes(runIds: string[]): Map<string, string> {
  const codes = new Map<string, string>();
  const first = new Map<string, string>();
  for (const id of runIds) {
    const { draftId } = jobTarget(id);
    if (!draftId) continue;
    const full = id.slice('cast:'.length);
    const short = full.slice(draftId.length - 4);
    const previous = first.get(short);
    if (previous) codes.set(previous, previous.slice('cast:'.length));
    else first.set(short, id);
    codes.set(id, previous ? full : short);
  }
  return codes;
}
