// Step 1 — who they are, how they are drawn, and the first paid click (ux-spec §3.1). The same step
// stands on /cast/new, where the click also creates the draft (first-batch.ts), and on a saved draft,
// where every change is saved on the way and the price is the server's quote for the draft as it stands.
// Nothing here costs anything until Generate is pressed.
import { useId, useState } from 'react';
import { ImagePlus } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../../api/client';
import { LIMITS } from '../../../lib/cast-limits';
import { Button } from '../../ui/Button';
import { TEXT_LINK } from './common';
import { isProfilePending, styleName } from './creator-steps';
import type { CreatorBrief, LooksCount } from './creator-storage';
import { GenerateLooks, isBlank } from './GenerateLooks';
import { GrowingText, lengthNote } from './GrowingText';
import { NameField } from './NameField';
import type { StepProps } from './step-props';
import { MatchImage, StyleTileGroup } from './StyleTileGroup';
import { StartFromImage } from './StartFromImage';

const HELP = 'mt-1 text-caption text-ink-muted';

const PROFILE_PENDING = 'The profile is being drafted from this description — edit it once it lands.';

/** Filled in by one click, to be changed: each is a whole character, so the first try has something to draw. */
const STARTERS: { label: string; description: string; look: string; style: string }[] = [
  {
    label: "A nervous young dragon who's afraid of heights",
    description: "A nervous young dragon who's afraid of heights. Walks everywhere, counts stairs out loud, and is braver than he thinks.",
    look: 'small and round, moss-green scales, oversized folded wings, a striped knitted scarf',
    style: '3d-animated',
  },
  {
    label: 'A deadpan museum guard who narrates the paintings',
    description: 'A deadpan museum guard who narrates the paintings as if they were security footage. Never raises her voice, never blinks first.',
    look: 'tall, grey bob, square glasses, a navy uniform with one brass button missing',
    style: '2d-cartoon',
  },
  {
    label: 'A tiny sock-puppet detective',
    description: 'A tiny sock-puppet detective who takes every case far too seriously and is easily distracted by lint.',
    look: 'a grey wool sock with mismatched button eyes, a felt trench coat and a paper hat',
    style: 'claymation',
  },
  {
    label: 'A retired robot who tends a rooftop garden',
    description: 'A retired robot who tends a rooftop garden. Patient and dry-humoured, and talks to the tomatoes more than to people.',
    look: 'boxy, weathered teal panels, one warm amber eye, a straw hat, a watering can for a left hand',
    style: 'storybook',
  },
];

const generateLabel = (count: LooksCount) => `Generate ${count} look${count === 1 ? '' : 's'}`;

export function DescribeStep(props: StepProps) {
  const { draft, brief, onBrief, nameIssue, onStartOver, descriptionRef: whoRef } = props;
  const id = useId();
  const defaults = useQuery({ queryKey: ['defaults'], queryFn: api.defaults });

  const profilePending = !!draft && isProfilePending(draft.profile);
  // A draft that is (being) saved changes no more, and the server would refuse these under a profile draft.
  const readOnly = props.first.ordering || profilePending || (!!draft && draft.status !== 'open');
  const [upload, setUpload] = useState(!!props.first.uploadWarning);
  const chosen = draft?.images.find((i) => i.id === draft.selection.hero);
  const original = chosen?.role === 'upload' ? chosen : draft?.images.find((i) => i.role === 'upload' && i.url);
  const withImage = upload || chosen?.role === 'upload';
  const canUpload = (!draft || draft.status === 'open') && !draft?.target?.existingRefs.length;
  const blank = isBlank(brief);
  const set = (change: Partial<CreatorBrief>) => onBrief({ ...brief, ...change });

  return (
    <>
      <p className="max-w-[640px] text-body text-ink-secondary">
        {upload ? 'Start with your own image. Add any details a drawing from another angle should keep.'
          : "Write who they are and pick how they're drawn. Nothing is generated until you press Generate."}
      </p>

      <div className="max-w-[640px] space-y-5">
        {profilePending && <p className="rounded-r2 bg-surface-2 px-3 py-2.5 text-caption text-ink-secondary">{PROFILE_PENDING}</p>}
        <NameField
          value={brief.name}
          onChange={(name) => set({ name })}
          issue={nameIssue(brief.name)}
          help="Optional for now — you'll need one to save."
          readOnly={readOnly}
        />
        <div>
          <label htmlFor={`${id}-who`} className="mb-1 block text-label text-ink-secondary">Who are they?</label>
          <GrowingText
            id={`${id}-who`}
            boxRef={whoRef}
            min={3}
            max={8}
            maxLength={LIMITS.description}
            value={brief.description}
            readOnly={readOnly}
            onChange={(e) => set({ description: e.target.value })}
            placeholder="A night-shift baker who sings to her dough and names every loaf"
            aria-describedby={`${id}-who-help`}
          />
          <p id={`${id}-who-help`} className={HELP}>{lengthNote(brief.description, LIMITS.description)}Personality, role, a quirk or two. This feeds both the look and the profile.</p>
        </div>
        <div>
          <label htmlFor={`${id}-look`} className="mb-1 block text-label text-ink-secondary">{withImage ? "Anything your image doesn't show?" : 'How do they look? (optional)'}</label>
          <GrowingText
            id={`${id}-look`}
            min={2}
            max={8}
            maxLength={LIMITS.look}
            value={brief.look}
            readOnly={readOnly}
            onChange={(e) => set({ look: e.target.value })}
            placeholder={withImage ? 'e.g. the back of her coat is patched' : 'e.g. short silver hair, round glasses, flour-dusted yellow apron'}
            aria-describedby={`${id}-look-help`}
          />
          <p id={`${id}-look-help`} className={HELP}>
            {lengthNote(brief.look, LIMITS.look)}{withImage ? 'Optional. These details help with full-body and back views.'
              : 'Leave it out and the model decides. Describe an original character — not a real person, or someone from an existing film, show or game.'}
          </p>
        </div>
        {blank && !readOnly && !withImage && (
          <div role="group" aria-labelledby={`${id}-spark`}>
            <p id={`${id}-spark`} className="mb-2 text-caption text-ink-muted">Need a spark?</p>
            <div className="flex flex-wrap gap-2">
              {STARTERS.map(({ label, ...starter }) => (
                <button
                  key={label}
                  type="button"
                  // the chips go as soon as there is text, so the focus goes to where it landed
                  onClick={() => { set(starter); whoRef.current?.focus(); }}
                  className="min-h-7 rounded-full border border-line px-3 py-1 text-left text-caption text-ink-secondary transition-colors duration-[120ms] hover:border-line-strong hover:bg-surface-2 hover:text-ink"
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {!upload && (
        <>
          <div>
            <p className="mb-2 text-label text-ink-secondary" aria-hidden>Art style</p>
            {original?.url && <div className="mb-2">
              <MatchImage url={original.url} selected={brief.style === null} onSelect={() => set({ style: null })} disabled={readOnly} />
            </div>}
            <StyleTileGroup value={brief.style} onChange={(style) => set({ style })} defaultBackend={defaults.data?.backend} disabled={readOnly} />
            {draft?.selection.hero && (
              // The views are asked for in the draft's style, whichever look they are drawn from.
              <p className="mt-2 max-w-[640px] text-caption text-ink-muted">
                {brief.style
                  ? `New looks will be ${styleName(brief.style)} — your chosen look and its views don't change. Views you draw from now on are asked for in this style, too. To convert your chosen look, use Restyle on the Look step. The original stays.`
                  : "New views follow the style of your chosen look. Your existing images stay the same."}
              </p>
            )}
          </div>

          <GenerateLooks
            {...props}
            label={generateLabel}
            onPlaced={() => props.go('look')}
            className="space-y-3 border-t border-line pt-5"
            footer={(
              <p className="flex flex-wrap items-center gap-x-4 gap-y-1">
                <Link to="/cast/new/blank" className={TEXT_LINK}>Create a blank character instead — you add images yourself.</Link>
                {onStartOver && !(blank && !brief.name) && (
                  // its words line up with the link's when there is no room beside it
                  <Button variant="quiet" size="sm" className="-ml-2.5" disabled={props.first.ordering} onClick={() => { onStartOver(); whoRef.current?.focus(); }}>Start over</Button>
                )}
              </p>
            )}
          />
        </>
      )}
      {canUpload && (
        <div className="max-w-[640px] space-y-3">
          <Button
            variant="secondary" icon={<ImagePlus size={15} aria-hidden />} aria-expanded={upload} aria-controls={`${id}-upload`}
            disabled={readOnly} onClick={() => setUpload((visible) => !visible)}
          >
            {upload ? 'Back to generating from words' : 'Use my own image'}
          </Button>
          <div id={`${id}-upload`} hidden={!upload}>
            {upload && <StartFromImage props={props} defaultBackend={defaults.data?.backend} disabled={readOnly} />}
          </div>
        </div>
      )}
    </>
  );
}
