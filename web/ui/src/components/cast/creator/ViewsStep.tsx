// Step 3 — the reference views, each drawn from the chosen look and from nothing else (ux-spec §3.3). Two
// buttons here spend, each with its total on it: the one that fills every open slot, and the picked slot's
// own redraw. Which take is in the set, what is taken out and what is added are free, and saved at once
// (useViewSet). A finished view is in the set by the time this page hears of it: the server sees to that.
import { useId, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import clsx from 'clsx';
import type { CastBatch, CastDraft } from '../../../../../shared/api-types';
import { VIEWS } from '../../../../../shared/cast-styles';
import { api } from '../../../api/client';
import { MAX_REFS } from '../../../lib/cast-limits';
import { buildSlots, openForBatch, placesLeft, slotId, takeWord, type Slot } from '../../../lib/cast-slots';
import { isPendingBatch, plural } from '../../../lib/cast-tiles';
import { PILL_CLASS } from '../../run/JobCards';
import { PaidButton } from '../../run/review/PaidButton';
import { CastImageViewer } from '../CastImageViewer';
import { DrawingSource } from './ExistingCharacter';
import { Button } from '../../ui/Button';
import { CancelBatch, Elapsed, PILL } from './BatchProgress';
import { CARD } from './common';
import { ViewUpload } from './ViewUpload';
import { CLOSED, draftTerms, DraftModelOptions, ModelsUnread } from './GenerateLooks';
import { DraftOrder, type DraftTerms } from './PaidOrder';
import { SlotGrid } from './SlotGrid';
import type { StepProps } from './step-props';
import { useBatchActions, type BatchActions } from './useBatchActions';
import { rootItself, useKeptFocus } from './useKeptFocus';
import type { ViewSet } from './useViewSet';

export function ViewsStep({ draft, brief, onBrief, go, locks, autosave, set, source }: StepProps) {
  const modelsQ = useQuery({ queryKey: ['cast-image-models'], queryFn: api.castImageModels });
  const actions = useBatchActions(draft?.id);
  const [viewer, setViewer] = useState<{ images: { url: string; label: string }[]; index: number }>();
  const [picked, setPicked] = useState<string | null>(null);
  const [placed, setPlaced] = useState<string | null>(null);
  const kept = useKeptFocus<HTMLDivElement>(rootItself);
  const hero = draft?.selection.hero;
  if (!draft || !autosave || !set || !hero) return null; // the step is locked without a chosen look

  const isOpen = draft.status === 'open';
  const noKeys = modelsQ.data && !modelsQ.data.keys.fal && !modelsQ.data.keys.segmind;
  const slots = buildSlots(draft, set.added);
  const slot = slots.find((s) => slotId(s) === picked);
  const remaining = placesLeft(draft);
  const full = remaining === 0;
  const bound = !!draft.target?.existingRefs.length;
  const show = (picture: Slot) => {
    const group = slots.filter((s) => s.chosen?.url);
    const index = group.indexOf(picture);
    if (index >= 0) setViewer({ index, images: group.map((s) => ({ url: s.chosen!.url!, label: s.label })) });
  };
  const select = (id: string | null) => {
    const selected = slots.find((s) => slotId(s) === id);
    if (selected?.existing) show(selected);
    else setPicked(id);
  };
  const open = openForBatch(slots);
  const views = plural(open.length, 'view');
  const label = open.every((s) => s.stale) ? `Redraw ${views} from the new look` : `Generate ${views}`;

  const read = isOpen && !noKeys ? draftTerms(draft, brief, autosave, modelsQ.data) : null;
  // An order that is in, on a page that does not show it yet: its slots still look open, and must not be
  // bought again.
  const settling = !!placed && !draft.batches.some((b) => b.id === placed);
  const terms = read && {
    ...read,
    blocked: source?.saving ? 'Saving the drawing source…' : settling ? 'Your order is in — it shows here in a moment.'
      : autosave.refusal ? 'Your last change to the description is not on the draft yet.'
        : read.blocked,
  };
  const order = { terms, hero, onPlaced: (batchId: string) => setPlaced(batchId) };

  const ordered = draft.batches.filter((b) => b.kind === 'views');
  const pending = ordered.filter(isPendingBatch);
  const last = ordered.at(-1);
  return (
    <>
      {bound && <DrawingSource draft={draft} brief={brief} onBrief={onBrief} source={source} autosave={autosave} />}
      <div className="flex items-baseline justify-between gap-4">
        <p className="max-w-[640px] text-body text-ink-secondary">Each view is drawn from your chosen look, one per image, so the face stays large and on-model.</p>
        <p className="tnum shrink-0 text-caption text-ink-muted">{draft.target ? MAX_REFS - remaining : 1 + draft.selection.views.length} of {MAX_REFS}</p>
      </div>

      <SlotGrid slots={slots} full={full} selected={slot ? slotId(slot) : null} onSelect={select} onAdd={isOpen ? set.add : undefined} actions={actions}>
        {slot && <PickedSlot draft={draft} onShow={() => show(slot)} key={slotId(slot)} full={full} slot={slot} set={isOpen ? set : null} order={order} onChangeLook={() => go('look')} lookLock={locks.look} />}
      </SlotGrid>
      {viewer && <CastImageViewer {...viewer} onClose={() => setViewer(undefined)} />}
      <p className="max-w-[640px] text-caption text-ink-muted">
        {bound ? 'Kling uses the first four references. The first stays the face. Seedance can carry more.'
          : 'Kling uses the first four per character — Front as the face. Seedance can carry more.'}
      </p>

      {/* stays on the page when its buttons go, so that the keyboard keeps its place */}
      <div {...kept} role="group" aria-label="Drawing the views" tabIndex={-1} className="space-y-3 outline-none">
        {!isOpen && <p className="text-caption text-ink-muted">{CLOSED}</p>}
        {isOpen && (draft.kind !== 'scratch' || noKeys) && <DraftModelOptions draft={draft} brief={brief} onBrief={onBrief} />}
        {isOpen && !noKeys && open.length > 0 && (
          <div className={clsx(CARD, 'space-y-3')}>
            {bound && (
              <p className="flex flex-wrap gap-x-2 text-caption text-ink-secondary" aria-live="polite">
                <span className="text-ink-muted">Views in this order</span>
                <span>{open.map((s) => s.label).join(', ')}</span>
              </p>
            )}
            {terms ? (
              <DraftOrder
                terms={terms}
                body={{ kind: 'views', heroId: hero, views: open.map((s) => s.request!) }}
                shapes={open.map((s) => s.shape)}
                noun="view"
                label={label}
                onPlaced={({ batch }) => order.onPlaced(batch.id)}
              />
            ) : (
              <>
                <PaidButton variant="primary" size="lg" costUsd={null} onPaidClick={() => {}}>{label}</PaidButton>
                <ModelsUnread query={modelsQ} />
              </>
            )}
          </div>
        )}
        {pending.map((b) => <UnderWay key={b.id} batch={b} draft={draft} actions={actions} />)}
        {last?.error && !isPendingBatch(last) && last.state !== 'cancelled' && <p className="max-w-[640px] text-caption text-status-warn">{last.error}</p>}
        {(pending.length > 0 || (isOpen && !noKeys && open.length > 0)) && <p className="text-caption text-ink-muted">{draft.target ? 'You can leave while views generate. Find them on the character’s page.' : 'Views keep generating while you write.'}</p>}
      </div>
    </>
  );
}

function UnderWay({ batch, draft, actions }: { batch: CastBatch; draft: CastDraft; actions: BatchActions }) {
  const queued = batch.state === 'queued';
  const problem = actions.problemWith(batch.id);
  // the batches of views are not numbered on this page, so a second one is told by what it draws
  const drawn = VIEWS.filter((v) => draft.images.some((i) => i.batchId === batch.id && i.view === v.id)).map((v) => v.label.toLowerCase());
  return (
    <div className={clsx(CARD, 'space-y-1.5')}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <p className="text-label text-ink">{plural(batch.imageIds.length, 'view')}{drawn.length > 0 && ` · ${drawn.join(', ')}`}</p>
        <span className={clsx(PILL_CLASS, queued ? PILL.muted : PILL.active)}>{queued ? 'Queued' : 'Generating'}</span>
        {batch.startedAt && <span className="tnum text-caption text-ink-muted"><Elapsed since={batch.startedAt} /></span>}
      </div>
      {batch.error && <p className="max-w-[640px] text-caption text-status-warn">{batch.error}</p>}
      <CancelBatch batch={batch} name={`drawing ${drawn.join(', ') || 'the views'}`} actions={actions} />
      {problem && <p role="alert" className="text-caption text-status-failed">{problem}</p>}
    </div>
  );
}

/** What can be done about the picked slot. A redraw is always drawn from the chosen look, never from the view
 *  it replaces: each step away from the look would drift a little further from the face. */
function PickedSlot({ draft, onShow, slot, full, set, order, onChangeLook, lookLock }: {
  draft: CastDraft;
  onShow: () => void;
  slot: Slot;
  full: boolean;
  /** Null where the set takes no more changes. */
  set: ViewSet | null;
  order: { terms: DraftTerms | null; hero: string; onPlaced: (batchId: string) => void };
  onChangeLook: () => void;
  /** Why the Look step does not open. */
  lookLock: string | null;
}) {
  const id = useId();
  const { view, label, locked, takes, current, chosen, stale, coming, request, removable } = slot;
  const customText = slot.separate ? slot.hint : request?.text;
  const at = takes.findIndex((i) => i.id === chosen?.id);
  // If another removal made room for this default, releasing the browser's
  // choice makes it a suggestion again. It does not remove it from the order.
  const staysSuggested = set && removable && !chosen && !slot.extra && slot.open
    && openForBatch(buildSlots(draft, set.added.filter((item) => item.view !== view))).some((item) => item.view === view);
  const step = (by: -1 | 1, name: string, Icon: typeof ChevronLeft) => {
    const there = !!takes[at + by];
    return (
      // not `disabled` at the end of the row: the button would drop the keyboard's place under the finger
      <Button variant="ghost" size="sm" className={clsx('px-1.5', !there && 'cursor-default opacity-45')} aria-label={name} aria-disabled={!there} onClick={() => there && set?.step(view, by)} icon={<Icon size={14} aria-hidden />} />
    );
  };
  const { terms } = order;
  return (
    <section aria-labelledby={`${id}-name`} className={clsx(CARD, 'space-y-3')}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <p id={`${id}-name`} className="tnum min-w-0 text-label text-ink">{[label, locked ? 'your chosen look' : takeWord(slot)].filter(Boolean).join(' · ')}</p>
        {chosen?.url && <Button size="sm" variant="ghost" onClick={onShow}>View larger</Button>}
        {set && chosen && !locked && takes.length > 1 && <div className="flex">{step(-1, 'Previous take', ChevronLeft)}{step(1, 'Next take', ChevronRight)}</div>}
        {view === 'custom' && customText && <p className="min-w-0 truncate text-caption text-ink-muted" title={customText}>“{customText}”</p>}
        {set && (
          <div className="ml-auto flex flex-wrap items-center gap-2">
            {locked && lookLock && <p id={`${id}-lock`} className="text-caption text-ink-muted">{lookLock}</p>}
            {locked && <Button variant="ghost" size="sm" disabled={!!lookLock} aria-describedby={lookLock ? `${id}-lock` : undefined} onClick={onChangeLook}>Change look</Button>}
            {!locked && !chosen && !full && takes.length > 0 && <Button variant="ghost" size="sm" onClick={() => set.keep(view)}>Put it in the set</Button>}
            {staysSuggested ? (
              <Button variant="secondary" size="sm" aria-describedby={`${id}-suggestion`} onClick={() => set.remove(view)}>
                Allow another view instead
              </Button>
            ) : removable && <Button variant="destructive" size="sm" onClick={() => slot.separate ? set.removeImage(slot.separate) : set.remove(view)}>Remove from set</Button>}
          </div>
        )}
      </div>
      {staysSuggested && (
        <p id={`${id}-suggestion`} className="text-caption text-ink-secondary">
          {label} stays in this order until you choose another view.
        </p>
      )}
      {!locked && !chosen && takes.length > 0 && <p className="text-caption text-ink-muted">{plural(takes.length, 'take')} kept in this draft, not in the set.</p>}
      {chosen && stale && current && <p className="text-caption text-ink-muted">Take {takes.indexOf(current) + 1} is from your chosen look.</p>}
      {set && !locked && !slot.separate && request && (
        <ViewUpload draft={draft} request={request} expectImageId={chosen?.id ?? null} disabled={!!coming || (full && !chosen)} />
      )}
      {!locked && !slot.separate && terms && (
        <DraftOrder
          terms={terms}
          body={request && { kind: 'views', heroId: order.hero, views: [request] }}
          blocked={coming ? 'This view is being drawn already.'
            : full && !chosen ? `All ${MAX_REFS} reference places are taken. Remove one first.`
              : request ? null : 'What this view shows is not on file — remove it, and add it again.'}
          shapes={[slot.shape]}
          noun="view"
          label={takes.length || slot.troubles.length ? 'Redraw' : 'Generate this view'}
          variant="secondary"
          size="sm"
          onPlaced={({ batch }) => order.onPlaced(batch.id)}
        />
      )}
    </section>
  );
}
