// Buying a batch of looks from the description (ux-spec §3.1, §3.2): the model, the provider and the count,
// the total they come to, and the one button that orders it. The same on both steps that offer it and on
// both sides of the first click — on /cast/new that click also creates the draft (first-batch.ts), on a
// draft the price is the server's quote for what the draft already holds.
import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import type { CastDraft, CastImageModelsResponse } from '../../../../../shared/api-types';
import { api } from '../../../api/client';
import { draftModelNames } from '../../../lib/cast-tiles';
import { PaidButton } from '../../run/review/PaidButton';
import { Button } from '../../ui/Button';
import { AutosaveTrouble, NOT_SAVED } from './AutosaveTrouble';
import { TEXT_LINK } from './common';
import { readLooksCount, writeLooksCount, type CreatorBrief, type LooksCount } from './creator-storage';
import { CreatorOptions } from './CreatorOptions';
import { modelOptions } from './model-options';
import { OrderNotice } from './OrderNotice';
import { DraftOrder, PaidOrder, type DraftTerms, type OrderMaker } from './PaidOrder';
import type { StepProps } from './step-props';
import type { CastOrderNotice } from './useCastOrder';
import type { DraftAutosave } from './useDraftAutosave';

const DESCRIBE_FIRST = 'Describe them first — a line is enough.';
const FIX_NAME = 'Fix the name first.';
export const CLOSED = 'This draft is closed — nothing more can be generated in it.';

/** Nobody has said a word about them yet. */
export const isBlank = (brief: CreatorBrief) => !brief.description.trim() && !brief.look.trim();

/** The model the next batch runs on, and why it could not run right now. */
function modelInUse(models: CastImageModelsResponse, brief: CreatorBrief, draft: CastDraft | null, mode: 'looks' | 'edit' = 'looks') {
  const model = brief.model ?? models.default;
  const options = modelOptions(models, draft?.model === model ? draft : null, mode);
  const option = options.find((o) => o.id === model);
  const names = draftModelNames(model, draft, models.custom);
  const maker: OrderMaker = { modelLabel: names.model, providerLabel: names.provider ?? 'its provider', reportsBilled: option?.billedCost };
  return { model, options, option, maker, blocked: option?.available ? null : option?.reason ?? 'Pick an image model in Options.' };
}

/** What any order on this draft is priced against; null while the models are not read. */
export function draftTerms(draft: CastDraft, brief: CreatorBrief, autosave: DraftAutosave, models: CastImageModelsResponse | undefined): DraftTerms | null {
  if (!models) return null;
  const { maker, blocked } = modelInUse(models, brief, draft);
  // what is kept back is not in the quote either, so a price would never come
  const held = !autosave.held ? null : brief.description.trim() ? FIX_NAME : DESCRIBE_FIRST;
  const editLabel = draft.custom?.edit ? `Custom model (${draft.custom.edit})` : undefined;
  return { ...maker, editLabel, blocked: held ?? blocked, draftId: draft.id, saved: autosave.saved && draft.updatedAt === autosave.updatedAt, updatedAt: draft.updatedAt, batches: draft.batches };
}

/** Why no button here has a price: the list of image models did not come. Nothing while it is on its way. */
export function ModelsUnread({ query }: { query: UseQueryResult<CastImageModelsResponse> }) {
  if (!query.error) return null;
  return (
    <div role="alert">
      <p className="text-caption text-status-failed">The image models could not be read — {query.error.message}</p>
      <Button size="sm" className="mt-2" loading={query.isFetching} onClick={() => void query.refetch()}>Try again</Button>
    </div>
  );
}

export function useImageChoice(draft: CastDraft | null, brief: CreatorBrief, mode: 'looks' | 'edit') {
  const modelsQ = useQuery({ queryKey: ['cast-image-models'], queryFn: api.castImageModels, refetchOnMount: !draft });

  const models = modelsQ.data;
  const inUse = models && modelInUse(models, brief, draft, mode);
  // A cached catalog (or an earlier read still in flight) may predate a key
  // added in another tab. Verify a missing provider before changing a saved
  // model. Wait for a successful response even if cached data remains visible.
  const check = draft && draft.model === brief.model && inUse?.blocked ? draft.model : undefined;
  const { refetch } = modelsQ;
  const [checked, setChecked] = useState<string>();
  useEffect(() => {
    if (!check) { setChecked(undefined); return; }
    let here = true;
    void refetch().then(() => { if (here) setChecked(check); });
    return () => { here = false; };
  }, [check, refetch]);
  const canReplace = (!draft || checked === brief.model) && modelsQ.isSuccess && modelsQ.fetchStatus === 'idle';

  return { modelsQ, models, inUse, canReplace };
}

type ModelPickerProps = Pick<StepProps, 'brief' | 'onBrief'> & { disabled?: boolean };

/** A drawing with a fixed number of images can still use another model or provider. */
export function DraftModelOptions({ draft, ...props }: Pick<StepProps, 'draft'> & ModelPickerProps) {
  const choice = useImageChoice(draft, props.brief, 'edit');
  return <ImageModelPicker {...props} choice={choice} />;
}

export function ImageModelPicker({ choice, brief, onBrief, disabled }: ModelPickerProps & { choice: ReturnType<typeof useImageChoice> }) {
  const { modelsQ, models, inUse, canReplace } = choice;
  return (
    <>
      <ModelsUnread query={modelsQ} />
      {models && inUse && (
        models.keys.fal || models.keys.segmind ? (
          <fieldset className="min-w-0" disabled={disabled}>
            <CreatorOptions
              models={models} options={inUse.options} model={inUse.model} canReplace={!disabled && canReplace}
              onModel={(id) => onBrief({ ...brief, model: id })}
            />
          </fieldset>
        ) : (
          <p className="text-caption text-ink-secondary">
            Generating needs a fal.ai or Segmind key. You can use your own images without one.{' '}
            <Link to="/settings" className={TEXT_LINK}>Open Settings</Link>
          </p>
        )
      )}
    </>
  );
}

export function GenerateLooks({ label, onPlaced, className, footer, ...props }: StepProps & {
  /** The button's words for a batch of this many. */
  label: (count: LooksCount) => string;
  /** The order is in (on a draft; the first one opens its draft by itself). */
  onPlaced?: () => void;
  className?: string;
  /** Other ways on. Left out where there is no key: that message has its own. */
  footer?: ReactNode;
}) {
  const { draft, brief, onBrief, first, autosave, nameIssue } = props;
  const choice = useImageChoice(draft, brief, 'looks');
  const { modelsQ, models, inUse, canReplace } = choice;
  const [count, setCount] = useState(readLooksCount);
  let bar: ReactNode;
  if (draft && draft.status !== 'open') {
    bar = <p className="text-caption text-ink-muted">{CLOSED}</p>;
  } else if (!models || !inUse) {
    bar = (
      <>
        <PaidButton variant="primary" size="lg" costUsd={null} onPaidClick={() => {}}>{label(count)}</PaidButton>
        <ModelsUnread query={modelsQ} />
      </>
    );
  } else if (!models.keys.fal && !models.keys.segmind) {
    if (draft && draft.kind !== 'scratch') return <ImageModelPicker choice={choice} brief={brief} onBrief={onBrief} />;
    return (
      <div className="max-w-[640px] rounded-r2 bg-surface-2 px-3 py-2.5 text-dense text-ink-secondary">
        <ModelsUnread query={modelsQ} />
        <p>Generating needs a fal.ai or Segmind key. Add one in Settings → Keys — your description is kept. Or create a blank character and add images yourself.</p>
        <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
          <Link to="/settings" className={TEXT_LINK}>Open Settings</Link>
          <Link to="/cast/new/blank" className={TEXT_LINK}>Create a blank character</Link>
        </p>
      </div>
    );
  } else {
    const { model, options, option, maker, blocked: unavailable } = inUse;
    // On a draft the server asks for the description itself; before one, either field will do (first-batch.ts).
    const undescribed = draft?.kind === 'scratch' ? !brief.description.trim() : isBlank(brief);
    const blocked = undescribed ? DESCRIBE_FIRST : !brief.style ? 'Choose an art style for new looks.' : nameIssue(brief.name) ? FIX_NAME : null;
    const perUsd = option?.prices?.square ?? null; // a look is square
    const shown = { usd: perUsd == null ? null : perUsd * count, unknown: perUsd == null };
    // The id of a custom model stays the same when Settings points it at another endpoint. Only the
    // settings behind the selected model are part of the question, not the rest of the catalog.
    const own = option?.model === 'custom' ? models.custom : null;
    const custom = own && { family: own.family, t2i: own.t2i, edit: own.edit };
    const firstOrder = { brief, model, custom, count, shown };
    bar = (
      <>
        {draft && autosave ? (
          <DraftLooks autosave={autosave} landing={props.landing} terms={draftTerms(draft, brief, autosave, models)!} count={count} label={label(count)} blocked={blocked} onPlaced={onPlaced} />
        ) : (
          // /cast/new: priced from the list, because there is no draft to quote yet
          <PaidOrder
            {...maker}
            label={label(count)}
            blocked={blocked ?? unavailable}
            identity={JSON.stringify(firstOrder)}
            costUsd={shown.usd}
            costUnknown={shown.unknown}
            ordering={first.ordering}
            onPaidClick={() => void first.order(firstOrder)}
            items={[{ shape: 'square', count, perUsd }]}
          >
            <OrderNotice notice={first.error ? { kind: 'rejected', message: first.error } : null} />
          </PaidOrder>
        )}
        {/* what a click has bought is not changed behind it */}
        <fieldset disabled={first.ordering} className="min-w-0">
          <CreatorOptions
            models={models}
            options={options}
            canReplace={canReplace}
            model={model}
            onModel={(id) => onBrief({ ...brief, model: id })}
            count={count}
            onCount={(n) => { writeLooksCount(n); setCount(n); }}
          />
        </fieldset>
      </>
    );
  }
  return <div className={className}>{bar}{models && <ModelsUnread query={modelsQ} />}{footer}</div>;
}

/** On a draft: priced by the server's quote, and only for what the draft already holds. */
function DraftLooks({ autosave, count, blocked, ...order }: {
  autosave: DraftAutosave;
  landing: CastOrderNotice | null;
  terms: DraftTerms;
  count: LooksCount;
  label: string;
  blocked: string | null;
  onPlaced?: () => void;
}) {
  return (
    <DraftOrder {...order} body={{ kind: 'looks', count }} blocked={blocked ?? (autosave.refusal ? NOT_SAVED : null)}>
      <AutosaveTrouble autosave={autosave} />
    </DraftOrder>
  );
}
