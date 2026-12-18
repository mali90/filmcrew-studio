// What the next batch runs on: the image model, its provider, and how many looks at a time. The controls
// are folded away; what they decide is not — the price and the line that explains it stay under the
// button (ux-spec §5.2), and so does the notice when a choice had to be replaced.
import { useEffect, useId, useRef, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import clsx from 'clsx';
import type { CastImageModelsResponse } from '../../../../../shared/api-types';
import { IMAGE_PROVIDERS, IMAGE_PROVIDER_LABELS } from '../../../../../shared/image-models';
import { SegmentedControl } from '../../ui/SegmentedControl';
import { LOOKS_COUNTS, type LooksCount } from './creator-storage';
import { modelOptions, replacementFor, type ModelOption } from './model-options';
import { ModelRadioList } from './ModelRadioList';

const LABEL = 'text-caption font-medium text-ink-muted';

export function CreatorOptions({ models, options = modelOptions(models), canReplace = true, model, onModel, count, onCount }: {
  models: CastImageModelsResponse;
  /** The very choices used by the paid button, including a custom endpoint kept by this draft. */
  options?: ModelOption[];
  /** A cached catalog can still be displayed, but cannot change a saved model by itself. */
  canReplace?: boolean;
  /** The chosen `<model>@<provider>`. */
  model: string;
  onModel: (id: string) => void;
  /** Omitted for single edits and views, where there is no looks batch size. */
  count?: LooksCount;
  onCount?: (count: LooksCount) => void;
}) {
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const [switched, setSwitched] = useState<string | null>(null);

  // A choice that cannot run here is replaced at once, and said — but only once per choice: a draft may
  // refuse the change, and asking again by itself would never end.
  const replacement = replacementFor(models, model, options);
  const replaced = useRef<string | null>(null);
  useEffect(() => {
    if (!canReplace || !replacement || replaced.current === model) return;
    replaced.current = model;
    setSwitched(replacement.said);
    onModel(replacement.to.id);
  });
  const pick = (id: string) => { setSwitched(null); onModel(id); };

  const chosen = options.find((o) => o.id === model);
  const provider = chosen?.provider ?? IMAGE_PROVIDERS[0]!;
  // The same model at each provider: changing the provider must never quietly change the model.
  const providers = IMAGE_PROVIDERS.map((p) => {
    const there = options.find((o) => o.provider === p && o.model === chosen?.model);
    const label = IMAGE_PROVIDER_LABELS[p];
    return { value: p as string, label, id: there?.id, disabled: !there?.available, hint: (there ? there.reason : `${label} doesn't run this model.`) ?? undefined };
  });
  return (
    <div>
      <button type="button" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen((o) => !o)} className="flex items-center gap-1.5 text-label text-ink-secondary hover:text-ink">
        <ChevronRight size={14} aria-hidden className={clsx('text-ink-muted transition-transform duration-[120ms]', open && 'rotate-90')} />
        Options
      </button>
      {/* always in the page, so that a change to it is announced */}
      <p role="status" className={clsx('max-w-[640px] text-caption text-status-warn', switched && 'mt-1')}>{switched}</p>
      <div id={panelId} hidden={!open} className="mt-2 max-w-[640px] space-y-4 rounded-r3 border border-line bg-surface-1 p-4">
        {open && (
          <>
            <div className="space-y-1.5">
              <p className={LABEL}>Image model</p>
              <ModelRadioList options={options.filter((o) => o.provider === provider)} value={model} onChange={pick} />
            </div>
            <div className="flex flex-wrap items-start gap-x-8 gap-y-4">
              <div className="flex flex-col items-start gap-1.5">
                <p className={LABEL}>Provider</p>
                <SegmentedControl label="Provider" value={provider} onChange={(p) => pick(providers.find((s) => s.value === p)!.id!)} segments={providers} />
                {providers.filter((p) => p.disabled).map((p) => <p key={p.value} className="text-caption text-ink-muted">{p.hint}</p>)}
              </div>
              {count && onCount && (
                <div className="flex flex-col items-start gap-1.5">
                  <p className={LABEL}>Looks per batch</p>
                  <SegmentedControl
                    label="Looks per batch"
                    value={String(count)}
                    onChange={(n) => onCount(LOOKS_COUNTS.find((c) => String(c) === n)!)}
                    segments={LOOKS_COUNTS.map((c) => ({ value: String(c), label: String(c) }))}
                  />
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
