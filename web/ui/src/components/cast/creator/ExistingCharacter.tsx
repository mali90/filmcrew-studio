// The character's files are read-only here. Notes, the source of a drawing
// and the style of the next order all belong to the working draft.
import { useId, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { CastDraft } from '../../../../../shared/api-types';
import { api } from '../../../api/client';
import { LIMITS } from '../../../lib/cast-limits';
import { existingSources, referenceName } from '../../../lib/cast-slots';
import { Button } from '../../ui/Button';
import { AutosaveTrouble } from './AutosaveTrouble';
import { styleName } from './creator-steps';
import { GrowingText } from './GrowingText';
import { SourceGrid } from './ImageChoiceGrid';
import { StartFromImage } from './StartFromImage';
import type { StepProps } from './step-props';
import { MatchImage, StyleTileGroup } from './StyleTileGroup';
import { useKeptFocus } from './useKeptFocus';

function DrawingStyle({ draft, url, brief, onBrief, defaultBackend }: Pick<StepProps, 'brief' | 'onBrief'> & {
  draft: CastDraft; url?: string; defaultBackend?: string;
}) {
  const [expanded, setExpanded] = useState(!draft.target?.remembered);
  const id = useId();
  const disabled = draft.status !== 'open';
  const setStyle = (style: string | null) => onBrief({ ...brief, style });
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-x-3">
        <p className="text-label text-ink-secondary">{expanded ? `How is ${draft.brief.name} drawn?` : styleName(brief.style) ?? 'Match my image'}</p>
        {draft.target?.remembered && (
          <Button size="sm" variant="ghost" aria-expanded={expanded} aria-controls={id} onClick={() => setExpanded(!expanded)}>
            {expanded ? 'Close styles' : 'Change style'}
          </Button>
        )}
      </div>
      <div id={id} className="space-y-2">
        {expanded && (
          <>
            {url && <MatchImage url={url} selected={brief.style === null} onSelect={() => setStyle(null)} disabled={disabled} />}
            <StyleTileGroup value={brief.style} onChange={setStyle} defaultBackend={defaultBackend} disabled={disabled} />
          </>
        )}
      </div>
    </div>
  );
}

/** With no existing reference, the character's profile is the starting point.
 * None of these edits go back into the original profile. */
export function FirstCharacterLook({ upload, setUpload, ...props }: StepProps & {
  upload: boolean;
  setUpload: (open: boolean) => void;
}) {
  const { draft, brief, onBrief, descriptionRef, first } = props;
  const id = useId();
  const defaults = useQuery({ queryKey: ['defaults'], queryFn: api.defaults });
  const kept = useKeptFocus<HTMLDivElement>((root) => root.querySelector('button'));
  const afterUpload: StepProps['afterUpload'] = (...args) => {
    setUpload(false);
    props.afterUpload?.(...args);
  };
  if (!draft) return null;
  const disabled = draft.status !== 'open' || first.ordering;
  return (
    <>
      <div className="max-w-[640px]">
        <label className="mb-1 block text-label text-ink-secondary" htmlFor={id}>Who are they?</label>
        <GrowingText
          id={id} min={2} max={8} boxRef={descriptionRef} value={brief.description} maxLength={LIMITS.description} readOnly={disabled}
          onChange={(event) => onBrief({ ...brief, description: event.target.value })} aria-describedby={id + '-where'}
        />
        <p id={id + '-where'} className="text-caption text-ink-muted">These notes guide the drawing. Your saved profile stays the same.</p>
      </div>
      {!upload && (
        <DrawingStyle draft={draft} url={props.look?.image?.url ?? undefined} brief={brief} onBrief={onBrief} defaultBackend={defaults.data?.backend} />
      )}
      {draft.status === 'open' && (
        <div {...kept} className="space-y-3">
          <Button aria-expanded={upload} aria-controls={id + '-upload'} disabled={disabled} onClick={() => setUpload(!upload)}>
            {upload ? 'Cancel upload' : 'Use my own image'}
          </Button>
          <div id={id + '-upload'} hidden={!upload}>
            {upload && <StartFromImage props={{ ...props, afterUpload }} defaultBackend={defaults.data?.backend} disabled={disabled} />}
          </div>
        </div>
      )}
    </>
  );
}

export function DrawingSource({ draft, brief, onBrief, source, autosave }: Pick<StepProps, 'onBrief' | 'brief' | 'source' | 'autosave'> & { draft: CastDraft }) {
  const defaults = useQuery({ queryKey: ['defaults'], queryFn: api.defaults });
  const sources = existingSources(draft).flatMap((image) => image.url && image.provenance?.origin
    ? [{ id: image.id, url: image.url, label: referenceName(image.provenance.origin) }] : []);
  const hero = sources.find((s) => s.id === draft.selection.hero);
  const first = sources[0];
  if (!source || !first || !hero || sources.length !== draft.target?.existingRefs.length) {
    return <p role="alert" className="text-caption text-status-warn">A drawing source is missing. Reopen the character and check the references.</p>;
  }
  return (
    <>
      <div className="space-y-2">
        <p className="text-label text-ink-secondary">Drawn from</p>
        <fieldset className="min-w-0" aria-busy={source.saving} disabled={draft.status !== 'open'}>
          <SourceGrid sources={sources} value={hero.id} onChange={source.choose} />
        </fieldset>
        <p role="status" className="max-w-[640px] break-words text-caption text-ink-muted">
          {hero.id === first.id ? 'Choose a reference to draw new views from. The originals stay in order.'
            : `Views are drawn from ${hero.label}. ${first.label} stays the face Kling sends.`}
        </p>
      </div>
      <DrawingStyle draft={draft} url={hero.url} brief={brief} onBrief={onBrief} defaultBackend={defaults.data?.backend} />
      {autosave && <AutosaveTrouble autosave={autosave} />}
    </>
  );
}
