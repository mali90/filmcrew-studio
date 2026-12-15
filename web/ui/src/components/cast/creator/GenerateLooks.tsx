// Buying a batch of looks from the description (ux-spec §3.1, §3.2): the model, the provider and the count,
// the total they come to, and the one button that orders it. The same on both steps that offer it and on
// both sides of the first click — on /cast/new that click also creates the draft (first-batch.ts), on a
// draft the price is the server's quote for what the draft already holds.
import { useState, type ReactNode } from 'react';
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
function modelInUse(models: CastImageModelsResponse, brief: CreatorBrief, draft: CastDraft | null) {
  const model = brief.model ?? models.default;
  const option = modelOptions(models).find((o) => o.id === model);
  const names = draftModelNames(model, draft, models.custom);
  const maker: OrderMaker = { modelLabel: names.model, providerLabel: names.provider ?? 'its provider', reportsBilled: option?.billedCost };
  return { model, option, maker, blocked: option?.available ? null : option?.reason ?? 'Pick an image model in Options.' };
}

/** What any order on this draft is priced against; null while the models are not read. */
export function draftTerms(draft: CastDraft, brief: CreatorBrief, autosave: DraftAutosave, models: CastImageModelsResponse | undefined): DraftTerms | null {
  if (!models) return null;
  const { maker, blocked } = modelInUse(models, brief, draft);
  // what is kept back is not in the quote either, so a price would never come
  const held = !autosave.held ? null : brief.description.trim() ? FIX_NAME : DESCRIBE_FIRST;
  return { ...maker, blocked: held ?? blocked, draftId: draft.id, saved: autosave.saved, updatedAt: autosave.updatedAt, batches: draft.batches };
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
  const modelsQ = useQuery({ queryKey: ['cast-image-models'], queryFn: api.castImageModels });
  const [count, setCount] = useState(readLooksCount);
  const models = modelsQ.data;

  let bar: ReactNode;
  if (draft && draft.status !== 'open') {
    bar = <p className="text-caption text-ink-muted">{CLOSED}</p>;
  } else if (!models) {
    bar = (
      <>
        <PaidButton variant="primary" size="lg" costUsd={null} onPaidClick={() => {}}>{label(count)}</PaidButton>
        <ModelsUnread query={modelsQ} />
      </>
    );
  } else if (!models.keys.fal && !models.keys.segmind) {
    return (
      <div className="max-w-[640px] rounded-r2 bg-surface-2 px-3 py-2.5 text-dense text-ink-secondary">
        <p>Generating needs a fal.ai or Segmind key. Add one in Settings → Keys — your description is kept. Or create a blank character and add images yourself.</p>
        <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
          <Link to="/settings" className={TEXT_LINK}>Open Settings</Link>
          <Link to="/cast/new/blank" className={TEXT_LINK}>Create a blank character</Link>
        </p>
      </div>
    );
  } else {
    const { model, option, maker, blocked: unavailable } = modelInUse(models, brief, draft);
    // On a draft the server asks for the description itself; before one, either field will do (first-batch.ts).
    const undescribed = draft ? !brief.description.trim() : isBlank(brief);
    const blocked = undescribed ? DESCRIBE_FIRST : nameIssue(brief.name) ? FIX_NAME : null;
    const perUsd = option?.prices?.square ?? null; // a look is square
    const shown = { usd: perUsd == null ? null : perUsd * count, unknown: perUsd == null };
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
            identity={JSON.stringify([brief, model, count, shown])}
            costUsd={shown.usd}
            costUnknown={shown.unknown}
            ordering={first.ordering}
            onPaidClick={() => void first.order({ brief, model, count, shown })}
            items={[{ shape: 'square', count, perUsd }]}
          >
            <OrderNotice notice={first.error ? { kind: 'rejected', message: first.error } : null} />
          </PaidOrder>
        )}
        {/* what a click has bought is not changed behind it */}
        <fieldset disabled={first.ordering} className="min-w-0">
          <CreatorOptions
            models={models}
            model={model}
            onModel={(id) => onBrief({ ...brief, model: id })}
            count={count}
            onCount={(n) => { writeLooksCount(n); setCount(n); }}
          />
        </fieldset>
      </>
    );
  }
  return <div className={className}>{bar}{footer}</div>;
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
