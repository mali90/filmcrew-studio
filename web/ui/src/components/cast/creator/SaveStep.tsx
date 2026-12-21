// Step 5 — what will be in the cast (ux-spec §3.5): the name, the files a save writes, in the order they are
// sent to a video model, and what still stands in the way. The save itself (useCharacterSave) is the button
// in the rail; it writes local files and buys nothing.
import { useId, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { CastDraft } from '../../../../../shared/api-types';
import { chosenStyle, VIEWS } from '../../../../../shared/cast-styles';
import { PROFILE_SAVE_MAX } from '../../../lib/cast-limits';
import { profileNameNote } from '../../../lib/character-name';
import { savedImages } from '../../../lib/character-slug';
import { castSpendLabel } from '../../../lib/format';
import { Button } from '../../ui/Button';
import { CastImageViewer } from '../CastImageViewer';
import { excerptOf } from '../CharacterCard';
import { AutosaveTrouble } from './AutosaveTrouble';
import { TEXT_LINK } from './common';
import { isProfilePending, styleName } from './creator-steps';
import { NameField } from './NameField';
import type { StepProps } from './step-props';
import { saveBlockers } from './useCharacterSave';
import type { ProfileText } from './useProfileText';

export function SaveStep({ draft, brief, onBrief, go, locks, autosave, first, nameIssue, profile, save }: StepProps) {
  const lockId = useId();
  if (draft?.status === 'committed') {
    return (
      <p className="text-body text-ink-secondary">
        {brief.name || 'This character'} is in your cast already.
        {draft.commit && <Link to={`/cast/${draft.commit.slug}`} className={`${TEXT_LINK} ml-3`}>Open {brief.name || 'the character'}</Link>}
      </p>
    );
  }
  const text = profile?.text;
  const hero = draft?.images.find((i) => i.id === draft.selection.hero);
  const style = chosenStyle(hero, brief.style);
  const blockers = saveBlockers(draft, brief, { autosave, text });
  const halfSaved = draft?.status === 'committing'; // its files carry this name already
  const issue = nameIssue(brief.name);
  return (
    <>
      <div className="max-w-[640px]">
        <NameField
          value={brief.name}
          onChange={(name) => onBrief({ ...brief, name })}
          issue={issue}
          help="The canonical name agents use in prompts and voice binding."
          readOnly={first.ordering || (!!draft && (draft.status !== 'open' || isProfilePending(draft.profile)))}
        />
      </div>

      <dl className="divide-y divide-line border-y border-line">
        <Row label="Style">
          {styleName(style) ?? (hero ? 'Match my image' : '—')} <span className="text-caption text-ink-muted">remembered for new views</span>
        </Row>
        <Row label="Images">{draft?.selection.hero ? <Images draft={draft} name={issue ? '' : brief.name} /> : '—'}</Row>
        <Row label="Profile">
          {text ? <ProfileExcerpt text={text} name={brief.name} /> : <p>Nothing written yet.</p>}
          <Button variant="quiet" size="sm" className="-ml-2.5 mt-1" disabled={!!locks.profile} aria-describedby={locks.profile ? lockId : undefined} onClick={() => go('profile')}>Edit the profile</Button>
          {locks.profile && <p id={lockId} className="text-caption text-ink-muted">{locks.profile}</p>}
        </Row>
        <Row label="Spent so far">{castSpendLabel(draft?.totals)}</Row>
      </dl>

      {blockers.length > 0 && (
        <ul aria-label="Before you can save" className="space-y-1 text-caption text-status-warn">
          {blockers.map((b) => <li key={b}>{b}</li>)}
        </ul>
      )}
      {text?.unread && <Button size="sm" onClick={text.readAgain}>Read it again</Button>}
      {autosave && <AutosaveTrouble autosave={autosave} />}
      {text?.trouble && !text.stuck && <p role="status" className="text-caption text-status-warn">{text.trouble}</p>}
      {halfSaved && !save?.problem && <p className="text-caption text-status-warn">An earlier save stopped half way. Saving again finishes it.</p>}
      {save?.problem && <p role="alert" className="max-w-[640px] text-caption text-status-failed">Couldn't save {brief.name.trim() || 'the character'} — {save.problem}</p>}
      <p className="text-caption text-ink-muted">A local file write — nothing is charged.</p>
    </>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1 py-3 sm:flex-row sm:gap-4">
      <dt className="w-32 shrink-0 text-caption text-ink-muted">{label}</dt>
      <dd className="tnum min-w-0 flex-1 text-dense text-ink">{children}</dd>
    </div>
  );
}

/** Each image of the set with the file it becomes and what it shows; before there is a name, with that alone. */
function Images({ draft, name }: { draft: CastDraft; name: string }) {
  const [viewer, setViewer] = useState<{ images: { label: string; url: string }[]; index: number }>();
  const files = savedImages(draft, name);
  const show = (imageId: string) => {
    const group = files.filter(({ image }) => image.url);
    setViewer({
      images: group.map(({ image, file, view }) => ({ label: name.trim() ? file : view ?? 'Extra', url: image.url! })),
      index: group.findIndex(({ image }) => image.id === imageId),
    });
  };
  return (
    <>
      <ul aria-label="Files a save writes" className="flex flex-wrap gap-3">
        {files.map(({ image, view, file }) => {
          const shows = VIEWS.find((v) => v.id === view)?.label ?? 'Extra';
          return (
            <li key={image.id} className="min-w-28 max-w-full">
              {image.url && (
                <button type="button" className="block cursor-zoom-in rounded-r1" aria-label={`View ${name.trim() ? file : shows}`} onClick={() => show(image.id)}>
                  <img src={image.url} alt={`${shows} view`} className="h-[72px] w-[72px] rounded-r1 border border-line bg-stage object-contain" />
                </button>
              )}
              <div className="mt-1 text-caption text-ink-muted">
                {name.trim() && <p className="break-words font-mono text-ink-secondary">{file}</p>}
                <p>{shows.toLowerCase()}</p>
              </div>
            </li>
          );
        })}
      </ul>
      {viewer && <CastImageViewer {...viewer} onClose={() => setViewer(undefined)} />}
    </>
  );
}

/** The text a save would write, as it was last read: the save sends back the revision of this one. */
function ProfileExcerpt({ text: { current, unread }, name }: { text: ProfileText; name: string }) {
  if (!current) return <p className="text-ink-muted">{unread ? '—' : 'Reading…'}</p>;
  const written = current.source === 'template' ? '' : current.text ?? '';
  const note = profileNameNote(written, name);
  return (
    <>
      <p className="line-clamp-3 max-w-[640px]">{excerptOf(written) || 'Nothing written yet — a blank profile is saved, to be filled in later.'}</p>
      {note && <p className="mt-1 text-caption text-status-warn">{note}</p>}
      {current.capped && <p className="mt-1 text-caption text-status-warn">It is longer than {PROFILE_SAVE_MAX} characters: the end will be cut off.</p>}
    </>
  );
}
