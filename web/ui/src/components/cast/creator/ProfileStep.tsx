// Step 4 — how they behave and sound (ux-spec §3.4): drafted by the person's own LLM, written by hand, or
// left for later. The one button here spends no image money and says what it does use; it carries no price
// because nobody here knows what the LLM charges. The text is saved as it is typed (useProfileText).
import { useId, useRef, useState } from 'react';
import { useGlobalEvents } from '../../../hooks/useGlobalEvents';
import { profileTemplate } from '../../../../../shared/cast-styles';
import { PROFILE_SAVE_MAX } from '../../../lib/cast-limits';
import { profileNameNote } from '../../../lib/character-name';
import { Button } from '../../ui/Button';
import { AutosaveTrouble, NOT_SAVED } from './AutosaveTrouble';
import { Elapsed } from './BatchProgress';
import { isProfilePending } from './creator-steps';
import { FIELD } from './GrowingText';
import { NameField } from './NameField';
import type { StepProps } from './step-props';
import { rootItself, useKeptFocus } from './useKeptFocus';
import type { ProfileText } from './useProfileText';

const SUB = 'How they behave, sound and fit into a story. The look comes from the images — keep hair, face and outfit out of here.';
const LLM_COST = 'Uses your LLM, no image spend · typ. 10–40 s · drafted from your description only — the LLM never sees the images.';

export function ProfileStep({ draft, brief, onBrief, autosave, first, nameIssue, profile }: StepProps) {
  const reasonId = useId();
  const kept = useKeptFocus<HTMLDivElement>(rootItself);
  const unnamed = !brief.name.trim();
  const issue = nameIssue(brief.name);
  // Asked for here when it is missing — and it stays while it is being typed.
  const asksName = useRef(false);
  if (unnamed || issue) asksName.current = true;

  const isOpen = !draft || draft.status === 'open';
  const pending = !!draft && isProfilePending(draft.profile);
  const why = unnamed ? 'Give them a name first.' : issue ? 'Fix the name first.' : autosave?.refusal ? NOT_SAVED
    : profile && !profile.text.known ? 'Read the profile first.' : null;
  const problem = profile?.draft.problem;
  const hasDraft = !!draft?.profile.drafts.length || !!draft?.profileVersion;
  const label = problem?.token ? 'Retry' : hasDraft ? 'Draft again' : 'Draft the profile';
  return (
    <>
      <p className="max-w-[640px] text-body text-ink-secondary">{SUB}</p>

      {asksName.current && isOpen && (
        <div className="max-w-[640px]">
          <NameField
            value={brief.name}
            onChange={(name) => onBrief({ ...brief, name })}
            issue={issue}
            help="The profile talks about them by name."
            readOnly={pending || first.ordering}
          />
        </div>
      )}

      {isOpen ? (
        // stays on the page when its button goes, so that the keyboard keeps its place
        <div {...kept} role="group" aria-label="Drafting the profile" tabIndex={-1} className="max-w-[640px] space-y-1.5 outline-none">
          {pending ? <Drafting jobId={draft.profile.jobId} /> : (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  disabled={!!why}
                  title={why ?? undefined}
                  aria-describedby={why ? reasonId : undefined}
                  // the LLM is asked about what the draft holds, so it has to hold the last words first
                  loading={first.ordering || profile?.draft.asking || (!why && !!autosave && !autosave.saved)}
                  onClick={() => (profile ? profile.draft.ask() : void first.profile(brief, true))}
                >
                  {label}
                </Button>
                {!draft && <Button variant="quiet" disabled={!!issue || first.ordering} onClick={() => void first.profile(brief, false)}>Write it yourself</Button>}
              </div>
              {why && <p id={reasonId} className="text-caption text-ink-muted">{why}</p>}
              <p className="text-caption text-ink-muted">{LLM_COST}</p>
            </>
          )}
          {autosave && <AutosaveTrouble autosave={autosave} />}
          {first.error && <p role="alert" className="text-caption text-status-failed">Couldn't start the draft — {first.error}</p>}
          {problem && <p role="alert" className={problem.token ? 'text-caption text-status-warn' : 'text-caption text-status-failed'}>{problem.token ? '' : "Couldn't draft the profile — "}{problem.problem}</p>}
          {!pending && !problem && draft?.profile.error && <p className="text-caption text-status-warn">{draft.profile.error}</p>}
        </div>
      ) : <p className="text-caption text-ink-muted">This draft is closed — its profile can no longer be changed here.</p>}

      {profile && <TextBox name={brief.name} text={profile.text} readOnly={!isOpen || pending || profile.draft.asking} hasDraft={hasDraft} />}
    </>
  );
}

/** The LLM lane takes one job at a time, so this one may be standing behind another. */
function Drafting({ jobId }: { jobId: string | null }) {
  const { active, queued } = useGlobalEvents();
  const [seen] = useState(() => new Date().toISOString());
  const ahead = queued.some((j) => j.runId === jobId) ? active.find((j) => j.lane === 'plan') : undefined;
  if (ahead) {
    return (
      <p className="shimmer w-fit text-dense">
        Waiting for the planner — {ahead.kind === 'cast-profile' ? 'another profile is being drafted first.' : 'a film is being planned first.'}
      </p>
    );
  }
  return (
    <p className="flex items-baseline gap-3 text-dense">
      <span className="shimmer">Drafting the profile…</span>
      <span className="tnum text-caption text-ink-muted"><Elapsed since={active.find((j) => j.runId === jobId)?.startedAt ?? seen} /></span>
    </p>
  );
}

function TextBox({ name, text: { text, known, saved, edit, unread, readAgain, trouble, stuck, saveAgain, previous, restore }, readOnly, hasDraft }: {
  name: string;
  text: ProfileText;
  readOnly: boolean;
  hasDraft: boolean;
}) {
  const id = useId();
  const box = useRef<HTMLTextAreaElement>(null);
  const fixed = readOnly || !known;
  const blank = !text.trim();
  const note = saved ? profileNameNote(text, name) : null; // not while it is being typed
  const put = (change: () => void) => { change(); box.current?.focus(); }; // the button may go with it
  return (
    <div>
      <div className="mb-1 flex min-h-7 items-end justify-between gap-3">
        <label htmlFor={id} className="text-label text-ink-secondary">Profile text</label>
        <div className="flex gap-1">
          {!fixed && previous !== null && <Button variant="quiet" size="sm" onClick={() => put(restore)}>Restore your previous text</Button>}
          {!fixed && blank && <Button variant="quiet" size="sm" onClick={() => put(() => edit(profileTemplate(name)))}>Insert template</Button>}
        </div>
      </div>
      <textarea
        id={id}
        ref={box}
        value={text}
        readOnly={fixed}
        onChange={(e) => edit(e.target.value)}
        aria-describedby={`${id}-notes`}
        className={`${FIELD} min-h-[320px] resize-y p-3 font-mono`}
      />
      <div id={`${id}-notes`} className="mt-1 max-w-[640px] space-y-1 text-caption text-ink-muted">
        {blank && !fixed && <p>{hasDraft ? 'Left empty, the last draft your LLM wrote is what gets saved.' : 'You can skip this: a blank profile is saved, to be filled in later.'}</p>}
        {note && <p className="text-status-warn">{note}</p>}
        {text.trimEnd().length >= PROFILE_SAVE_MAX && <p className="tnum text-status-warn">Saving the character keeps {PROFILE_SAVE_MAX} characters at most, and this is {text.trimEnd().length}: the end will be cut off.</p>}
      </div>
      {trouble && (
        <div role={stuck ? 'alert' : 'status'} className={stuck ? 'mt-1 text-status-failed' : 'mt-1 text-status-warn'}>
          <p className="max-w-[640px] text-caption">{trouble}</p>
          {saveAgain && !fixed && <Button size="sm" className="mt-2" onClick={saveAgain}>Save again</Button>}
        </div>
      )}
      {unread && (
        <div role="alert" className="mt-1 text-status-failed">
          <p className="text-caption">The profile could not be read — {unread.message}</p>
          <Button size="sm" className="mt-2" onClick={readAgain}>Try again</Button>
        </div>
      )}
    </div>
  );
}
