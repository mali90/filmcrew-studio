// The creator's side rail: who this character is so far, what they have cost, and the one way forward
// (ux-spec §3.0, §5.3). Paid buttons never live here — they sit at their decision in the main column —
// so whatever this button does is a local change. Below lg the rail gives way to RailSummary, and what stands at
// its end — the way forward, and the footer — to a second copy at the end of the main column.
import { useId } from 'react';
import { UserPlus } from 'lucide-react';
import clsx from 'clsx';
import type { CastDraft, CastImage } from '../../../../../shared/api-types';
import { VIEWS } from '../../../../../shared/cast-styles';
import { existingSources, referenceName } from '../../../lib/cast-slots';
import { castSpendLabel, mayHaveBilledLabel } from '../../../lib/format';
import { Button } from '../../ui/Button';
import { lookName, profileWord, styleName, viewsWord } from './creator-steps';

export interface ForwardAction {
  label: string;
  onClick: () => void;
  /** What has to happen first. The button is off while there is a reason — and never off without one. */
  blocked?: string | null;
  loading?: boolean;
}

/** The character as every copy of the rail shows it. */
export interface CharacterSoFar {
  /** null on /cast/new: nothing has been generated, so nothing is saved or spent. */
  draft: CastDraft | null;
  brief: { name: string; style: string | null };
  previewStyle?: string;
  /** The candidate the person is looking at; left out, the chosen look stands in. */
  selected?: CastImage | null;
}

export const UNNAMED = 'New character';

/** The image to show for the character — with the API's own url, or null when there is none to show. */
export function shownLook({ draft, selected }: CharacterSoFar): { image: CastImage; url: string } | null {
  const image = selected ?? draft?.images.find((i) => i.id === draft.selection.hero);
  return image?.url ? { image, url: image.url } : null;
}

/** The free step forward. Rendered twice — in the rail, and at the end of the main column below lg —
 *  and CSS shows one. */
export function ForwardButton({ forward }: { forward: ForwardAction }) {
  const reasonId = useId();
  return (
    <div>
      <Button
        variant="primary"
        size="lg"
        className="w-full justify-center !whitespace-normal break-words"
        disabled={!!forward.blocked}
        aria-describedby={forward.blocked ? reasonId : undefined}
        loading={forward.loading}
        onClick={forward.onClick}
      >
        {forward.label}
      </Button>
      {forward.blocked && <p id={reasonId} className="mt-1.5 text-center text-caption text-ink-muted">{forward.blocked}</p>}
    </div>
  );
}

/** Where the person's words are kept, and the way to be rid of the draft. Rendered twice, as ForwardButton is, and
 *  each copy must stand INSIDE what CSS hides (display: none): its live region would be read out beside the other's. */
export function RailFooter({ autosave, onDiscard }: {
  /** Where the person's words are kept right now ("Draft saved · 2m ago"). */
  autosave?: string;
  /** Opens the discard dialog. Offered only for a draft: before one there is nothing on disk. */
  onDiscard?: (() => void) | null;
}) {
  if (!autosave && !onDiscard) return null;
  return (
    <div className="flex items-center justify-between gap-3 border-t border-line pt-3">
      <p role="status" className="text-caption text-ink-muted">{autosave}</p>
      {onDiscard && <Button variant="destructive" size="sm" className="shrink-0" onClick={onDiscard}>Discard draft</Button>}
    </div>
  );
}

/** Square, but never so tall that a laptop screen pushes the way forward below its edge: the button is in
 *  a sticky rail to stay in reach. The image is fitted, not cropped — this is where it is looked at. */
const PREVIEW = 'aspect-square max-h-[30vh] w-full rounded-r2 border border-line';

function Preview(props: CharacterSoFar) {
  const { draft } = props;
  const look = shownLook(props);
  if (!draft || !look) {
    return (
      <div className={clsx(PREVIEW, 'flex flex-col items-center justify-center gap-2 bg-surface-2 text-ink-muted')}>
        <UserPlus size={20} aria-hidden />
        <p className="text-caption">No look yet</p>
      </div>
    );
  }
  const existing = look.image.role === 'existing' && look.image.provenance?.origin;
  const name = existing ? referenceName(existing) : lookName(draft, look.image);
  return (
    <div>
      <img src={look.url} alt={name} className={clsx(PREVIEW, 'bg-stage object-contain')} />
      {look.image.id === draft.selection.hero ? (
        <p className="mt-2 inline-flex h-5 items-center rounded-full bg-[var(--status-done-soft)] px-2 text-caption font-medium text-status-done">{existing ? `Drawn from ${name}` : 'Chosen look'}</p>
      ) : (
        <p className="tnum mt-2 text-caption text-ink-muted">Selected · {name}</p>
      )}
    </div>
  );
}

/** The set a save would copy, in send order: the chosen look as the face, then the views. */
function SetStrip({ draft }: { draft: CastDraft }) {
  const { hero, views } = draft.selection;
  const previous = existingSources(draft);
  const held = [...(previous.length ? previous.map((i) => i.id) : [hero]), ...views].flatMap((id) => {
    const image = draft.images.find((i) => i.id === id);
    return image?.url ? [{ id: image.id, url: image.url, view: id === hero && !previous.length ? 'front' : image.view }] : [];
  });
  if (!held.length) return null;
  return (
    <ul aria-label="The set so far" className="flex flex-wrap gap-1.5">
      {held.map(({ id, url, view }) => (
        <li key={id}>
          <img src={url} alt={`${VIEWS.find((v) => v.id === view)?.label ?? 'Extra'} view`} className="h-9 w-9 rounded-r1 border border-line bg-stage object-cover" />
        </li>
      ))}
    </ul>
  );
}

export function shownStyle({ draft, brief, previewStyle }: CharacterSoFar) {
  return previewStyle ?? styleName(brief.style) ?? (draft && (draft.kind !== 'scratch' || draft.selection.hero) ? 'Match my image' : '—');
}

export function CharacterRail({ draft, brief, selected, previewStyle, modelName, forward, autosave, onDiscard }: CharacterSoFar & {
  /** "GPT Image 2.6 Sunburst on fal.ai"; null while it is not known. */
  modelName: string | null;
  forward?: ForwardAction | null;
  autosave?: string;
  onDiscard?: () => void;
}) {
  const inDoubt = mayHaveBilledLabel(draft?.totals);
  const facts: [string, string][] = [
    ['style', shownStyle({ draft, brief, previewStyle })],
    ['image model', modelName ?? '—'],
    ['views', viewsWord(draft)],
    ['profile', draft?.target ? 'Unchanged' : profileWord(draft)],
    ['spent so far', castSpendLabel(draft?.totals)],
    ...(inDoubt ? ([['may have billed', inDoubt]] as [string, string][]) : []),
    // Nobody here knows what the LLM charges, so the total above says it leaves that out.
    ...(!draft?.target ? [['profile draft', 'your LLM — not counted here'] as [string, string]] : []),
  ];
  return (
    <aside
      aria-label="Character so far"
      className="hidden w-full shrink-0 space-y-4 rounded-r3 border border-line bg-surface-1 p-4 lg:sticky lg:top-[128px] lg:block lg:w-[340px] lg:self-start"
    >
      <Preview draft={draft} brief={brief} selected={selected} />
      <p className="truncate text-heading text-ink" title={brief.name || undefined}>{brief.name.trim() || UNNAMED}</p>
      <dl className="space-y-1.5">
        {facts.map(([k, v]) => (
          <div key={k} className="flex items-baseline justify-between gap-3">
            <dt className="shrink-0 text-caption text-ink-muted">{k}</dt>
            <dd className="tnum min-w-0 text-right text-dense text-ink-secondary">{v}</dd>
          </div>
        ))}
      </dl>
      {draft && <SetStrip draft={draft} />}
      {forward && <ForwardButton forward={forward} />}
      <RailFooter autosave={autosave} onDiscard={draft && onDiscard} />
    </aside>
  );
}
