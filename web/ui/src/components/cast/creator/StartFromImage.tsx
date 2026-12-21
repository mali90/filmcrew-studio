// On the first upload, the price comes from the live model list. The clean-front action creates
// the draft and gets an exact quote on that upload before ordering. Using the image never orders.
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Button } from '../../ui/Button';
import { AutosaveTrouble, NOT_SAVED } from './AutosaveTrouble';
import { styleName } from './creator-steps';
import { ImageModelPicker, useImageChoice } from './GenerateLooks';
import { isHeld, watchHolds } from './orders';
import { PaidOrder } from './PaidOrder';
import type { FirstOffer } from './placeQuotedOrder';
import type { StepProps } from './step-props';
import { MatchImage, StyleTileGroup } from './StyleTileGroup';
import { UploadPicker, type Preview } from './UploadPicker';

export function StartFromImage({ props, defaultBackend, disabled }: {
  props: StepProps;
  defaultBackend?: string;
  disabled: boolean;
}) {
  const { draft } = props;
  const basis = draft && JSON.stringify([draft.id, draft.kind, draft.selection.hero, draft.brief.style]);
  return (
    <>
      <UploadPicker hero disabled={disabled} basis={basis ?? undefined}>
        {(image) => <UploadActions key={image.url} props={props} image={image} defaultBackend={defaultBackend} disabled={disabled} />}
      </UploadPicker>
      {props.first.uploadWarning && <p role="alert" className="text-caption text-status-warn">{props.first.uploadWarning}</p>}
      {props.first.error && <p role="alert" className="text-caption text-status-failed">{props.first.error} No image was ordered.</p>}
    </>
  );
}

function UploadActions({ props, image, defaultBackend, disabled }: {
  props: StepProps;
  image: Preview;
  defaultBackend?: string;
  disabled: boolean;
}) {
  const { draft, brief, first, onBrief, autosave, afterUpload, onPreviewStyle } = props;
  const [style, setStyle] = useState<string | null>(null);
  useLayoutEffect(() => {
    onPreviewStyle?.(styleName(style) ?? 'Match my image');
    return () => onPreviewStyle?.();
  }, [style, onPreviewStyle]);
  const choice = useImageChoice(draft, brief, 'edit');
  const { models, inUse } = choice;
  const [paid, setPaid] = useState(false);
  const held = useSyncExternalStore(watchHolds, () => isHeld(draft?.id));
  const here = useRef(true);
  useEffect(() => { here.current = true; return () => { here.current = false; }; }, []);

  const blocked = props.nameIssue(brief.name) ? 'Fix the name first.'
    : autosave && (!autosave.saved || autosave.updatedAt !== draft?.updatedAt) ? NOT_SAVED
      : disabled && !first.ordering ? 'Wait for the draft to become available.' : null;
  const send = (clean?: FirstOffer) => {
    if (disabled || blocked || (clean && isHeld(draft?.id))) return;
    setPaid(!!clean);
    void first.upload({ draft, brief, style, file: image.file, url: image.url, clean }, (id, step, notice) => {
      if (here.current) afterUpload?.(id, step, notice);
    });
  };

  // On an existing custom draft only its saved endpoints apply, even if Settings changed.
  const custom = inUse?.option?.model === 'custom' ? (draft?.model === inUse.model ? draft.custom : models?.custom) : null;
  const perUsd = inUse?.option?.prices?.square ?? null;
  const offer = inUse && {
    model: inUse.model,
    custom: custom ? { family: custom.family, t2i: custom.t2i, edit: custom.edit } : null,
    shown: { usd: perUsd, unknown: perUsd == null },
  };
  const identity = JSON.stringify([draft?.id, draft?.updatedAt, brief, style, image.url, offer]);
  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <p className="text-label text-ink-secondary">Art style for new views</p>
        <MatchImage url={image.url} selected={style === null} onSelect={() => setStyle(null)} disabled={disabled} />
        <StyleTileGroup value={style} onChange={setStyle} defaultBackend={defaultBackend} disabled={disabled} />
      </div>
      <div className="space-y-1.5">
        <Button className="max-w-full !whitespace-normal" variant="primary" size="lg" loading={first.ordering && !paid} disabled={disabled || !!blocked} onClick={() => send()}>
          Use my image as the look
        </Button>
        <p className="text-caption text-ink-muted">Free. Your original stays in the draft.</p>
        {blocked && <p className="text-caption text-ink-muted">{blocked}</p>}
        {autosave && <AutosaveTrouble autosave={autosave} />}
      </div>
      {models && (models.keys.fal || models.keys.segmind) && inUse && offer && (
        <PaidOrder
          {...inUse.maker}
          modelLabel={custom?.edit ? `Custom model (${custom.edit})` : inUse.maker.modelLabel}
          noun="image" kind="edit" variant="secondary" size="sm" label="Make a clean front view"
          identity={identity} costUsd={perUsd} costUnknown={offer.shown.unknown}
          blocked={blocked ?? (first.ordering && !paid ? 'Using your image locally.' : null) ?? inUse.blocked ?? (custom && !custom.edit ? 'This custom model needs an edit endpoint.' : null)}
          ordering={held || (first.ordering && paid)} onPaidClick={() => send(offer)}
          items={[{ count: 1, shape: 'square', perUsd }]}
        >
          <p className="text-caption text-ink-secondary">Redraws the full original facing the camera, in its own style.</p>
        </PaidOrder>
      )}
      <ImageModelPicker choice={choice} brief={brief} onBrief={onBrief} disabled={disabled} />
    </div>
  );
}
