// Step 2 — the looks: ask for more, see each one land, weigh them, and take one on to Views (ux-spec §3.2).
// Every paid action needs an explicit click on a price. Picking, checking and viewing stay local.
import { useEffect, useId, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, ImagePlus } from 'lucide-react';
import clsx from 'clsx';
import { api } from '../../../api/client';
import { LIMITS } from '../../../lib/cast-limits';
import { countOf, currentBatchIds, isCalledOff, lookBatches, refusalReason, type LookBatch, type LookTile } from '../../../lib/cast-tiles';
import { elapsed } from '../../../lib/format';
import { CastImageViewer } from '../CastImageViewer';
import { PILL_CLASS } from '../../run/JobCards';
import { Button } from '../../ui/Button';
import { EmptyState } from '../../ui/EmptyState';
import { CancelBatch, Elapsed, PILL } from './BatchProgress';
import { CARD } from './common';
import { styleName } from './creator-steps';
import type { LooksCount } from './creator-storage';
import { FirstCharacterLook } from './ExistingCharacter';
import { draftTerms, GenerateLooks } from './GenerateLooks';
import { GrowingText, lengthNote } from './GrowingText';
import { HistoryTray, NewPill } from './HistoryTray';
import { ImageChoiceGrid } from './ImageChoiceGrid';
import { OrderNotice } from './OrderNotice';
import { DraftOrder, type DraftTerms } from './PaidOrder';
import type { StepProps } from './step-props';
import { useBatchActions, type BatchActions } from './useBatchActions';

export function LookStep(props: StepProps) {
  const { draft, brief, go, autosave, look, away } = props;
  const models = useQuery({ queryKey: ['cast-image-models'], queryFn: api.castImageModels }).data;
  const actions = useBatchActions(draft?.id);

  const batches = draft ? lookBatches(draft) : [];
  const onStage = useOnStage(batches);
  const shown = batches.filter((b) => onStage.includes(b.id)).reverse();
  const earlier = batches.filter((b) => !onStage.includes(b.id) && !isCalledOff(b)).reverse();
  const picked = batches.flatMap((b) => b.tiles.map((tile) => ({ tile, batch: b }))).find(({ tile }) => tile.id === look?.image?.id);
  const [viewer, setViewer] = useState<{ images: { url: string; label: string }[]; index: number }>();
  const show = (id: string) => {
    // Keep this set and order even if another batch lands while the viewer is open.
    const tiles = [...shown, ...earlier].flatMap((b) => b.tiles).filter((t) => t.usable);
    setViewer({ images: tiles.map((t) => ({ label: t.label, url: t.image.url! })), index: tiles.findIndex((t) => t.id === id) });
  };
  const onEdit = draft?.kind === 'extend' ? undefined : () => go('describe', 'description');
  // On a character without references an upload starts and ends on this same step. Its
  // notice belongs to the returned image, even if another tab added a newer one.
  const [upload, setUpload] = useState(false);
  const uploaded = props.landing && props.first.uploadedId;
  // Browser storage may be unavailable. An unanswered first order must still have its Retry.
  useEffect(() => { if (uploaded && look && !look.image) look.pick(uploaded); }, [uploaded, look?.image?.id]);
  // a draft that is closed keeps its looks to look at, and takes no more orders
  const terms = draft?.status === 'open' && autosave && (models?.keys.fal || models?.keys.segmind) ? draftTerms(draft, brief, autosave, models) : null;
  const isNew = (b: LookBatch) => !!away && !!b.batch?.endedAt && b.batch.endedAt > away.since && b.batch.endedAt < away.until;
  const pending = shown.filter((b) => b.pending);

  const label = (n: LooksCount) => `Generate ${n}${batches.some((b) => !isCalledOff(b)) ? ' more' : ''} look${n === 1 ? '' : 's'}`;
  const character = draft?.target && <FirstCharacterLook {...props} upload={upload} setUpload={setUpload} />;
  if (upload && draft?.status === 'open') return character;
  return (
    <>
      {character}
      <p className="max-w-[640px] text-body text-ink-secondary">Pick the one that feels most like them. Every image stays in this draft's history.</p>

      <div className={clsx(CARD, 'space-y-3')}>
        <div className="flex items-center gap-3">
          <p className="min-w-0 flex-1 truncate text-dense text-ink-secondary" title={brief.description}>{brief.description.trim() || brief.look.trim()}</p>
          {styleName(brief.style) && <span className={clsx(PILL_CLASS, 'shrink-0 bg-surface-2 text-ink-secondary')}>{styleName(brief.style)}</span>}
          {onEdit && <Button variant="quiet" size="sm" className="shrink-0" onClick={onEdit}>Edit description</Button>}
        </div>
        <GenerateLooks {...props} landing={uploaded ? null : props.landing} label={label} className="space-y-3" />
      </div>

      {shown.length === 0 && (
        <EmptyState icon={<ImagePlus size={18} />} title="No looks yet">
          The first ones appear here, one by one. Nothing is drawn until you press Generate.
        </EmptyState>
      )}
      {shown.filter((b) => b.tiles.length > 0 && countOf(b.tiles, 'refused') === b.tiles.length).map((b) => (
        <AllRefused key={b.id} tiles={b.tiles} onEdit={onEdit} />
      ))}
      {shown.length > 0 && look && (
        <ImageChoiceGrid
          label="Looks"
          value={look.image?.id ?? null}
          onChange={look.pick}
          terms={terms}
          actions={actions}
          groups={shown.map((b) => ({
            id: b.id,
            label: b.number ? `Batch ${b.number} · ${b.title} · ${b.cost}` : `${b.title} · ${b.cost}`,
            aside: b.number ? <BatchStatus batch={b} isNew={isNew(b)} /> : null,
            note: <BatchNote batch={b} actions={actions} />,
            tiles: isCalledOff(b) ? [] : b.tiles, // folds up to its one line
          }))}
        />
      )}
      {pending.length > 0 && <p className="text-caption text-ink-muted">{draft?.target ? 'You can leave while looks generate. Find them on the character’s page.' : 'Keeps going if you leave — this draft waits on the Cast page.'}</p>}

      {props.first.uploadWarning && <p role="alert" className="text-caption text-status-warn">{props.first.uploadWarning}</p>}
      {uploaded && !terms && <OrderNotice notice={props.landing} />}
      {picked && (
        <PickedLook
          tile={picked.tile} batch={picked.batch} terms={terms} style={styleName(brief.style)}
          landing={picked.tile.id === uploaded ? props.landing : null} onShow={() => show(picked.tile.id)}
        />
      )}
      {viewer && <CastImageViewer {...viewer} onClose={() => setViewer(undefined)} />}
      {look && <HistoryTray batches={earlier} value={look.image?.id ?? null} onChange={look.pick} isNew={isNew} actions={actions} />}
    </>
  );
}

/**
 * The batches in the grid: those being drawn, and the last one that came to something. Worked out when the
 * step opens and when an order is placed, and left alone in between — a batch that ends must not push the
 * pictures the person is comparing into the history under their hand.
 */
function useOnStage(batches: LookBatch[]): string[] {
  const newest = batches.at(-1)?.id;
  const [stage, setStage] = useState(() => ({ newest, ids: currentBatchIds(batches) }));
  if (stage.newest === newest) return stage.ids;
  const next = { newest, ids: currentBatchIds(batches) };
  setStage(next);
  return next.ids;
}

/** How a batch stands, by what its images came to: a check can still complete one that ended short. */
function standing({ batch, tiles, pending }: LookBatch): [keyof typeof PILL, string] {
  if (pending) return batch!.state === 'queued' ? ['muted', 'Queued'] : ['active', 'Generating'];
  const done = countOf(tiles, 'done');
  if (done === tiles.length) return ['done', 'Done'];
  if (done) return ['warn', `${done} of ${tiles.length} arrived`];
  if (countOf(tiles, 'unknown')) return ['warn', 'Outcome unknown'];
  if (countOf(tiles, 'refused') === tiles.length) return ['warn', 'Refused'];
  if (batch?.state === 'cancelled') return ['muted', 'Cancelled'];
  return ['failed', batch?.state === 'interrupted' ? 'Interrupted' : 'Failed'];
}

function BatchStatus({ batch, isNew }: { batch: LookBatch; isNew: boolean }) {
  const [tone, words] = standing(batch);
  const { startedAt, endedAt } = batch.batch ?? {};
  return (
    <>
      <span className={clsx(PILL_CLASS, PILL[tone])}>{words}</span>
      {isNew && <NewPill />}
      {startedAt && (batch.pending || endedAt) && (
        <span className="tnum text-caption text-ink-muted">
          {batch.pending ? <Elapsed since={startedAt} /> : elapsed(Math.max(0, new Date(endedAt!).getTime() - new Date(startedAt).getTime()))}
        </span>
      )}
    </>
  );
}

/** Under a batch: the instruction it followed, what can be done about it, and what went wrong as a whole. */
function BatchNote({ batch: b, actions }: { batch: LookBatch; actions: BatchActions }) {
  const problem = actions.problemWith(b.id);
  const { instruction, error } = b.batch ?? {};
  return (
    <div className="space-y-1.5 empty:hidden">
      {instruction && <p className="truncate text-caption text-ink-muted" title={instruction}>“{instruction}”</p>}
      {isCalledOff(b) && <p className="text-caption text-ink-muted">Cancelled before sending — nothing billed.</p>}
      {error && !isCalledOff(b) && <p className="max-w-[640px] text-caption text-status-warn">{error}</p>}
      {b.pending && <CancelBatch batch={b.batch!} name={`batch ${b.number}`} actions={actions} />}
      {problem && <p role="alert" className="text-caption text-status-failed">{problem}</p>}
    </div>
  );
}

function AllRefused({ tiles, onEdit }: { tiles: LookTile[]; onEdit?: () => void }) {
  const [{ image, model, provider }] = tiles as [LookTile];
  const reason = refusalReason(image.error?.message);
  return (
    <div className="flex gap-2 rounded-r2 border border-line bg-[var(--status-warn-soft)] p-2.5 text-dense text-ink-secondary">
      <AlertTriangle size={14} className="mt-0.5 shrink-0 text-status-warn" aria-hidden />
      <div className="flex-1">
        <p>
          {tiles.length === 1 ? 'This look was' : `All ${tiles.length} looks were`} refused by {model} on {provider}'s content filter{reason && ` (reason: ${reason})`}.
          {' '}Filters often trip on ages, bodies, violence, real people or well-known characters. Reword the description and generate again — the provider may still charge for refused images.
        </p>
        {onEdit && <Button size="sm" className="mt-2" onClick={onEdit}>Edit the description</Button>}
      </div>
    </div>
  );
}

// ── The picked look ───────────────────────────────────────────────────────────────────────────

/** An upload and a generated look can both be inspected at full size without provider keys. */
function PickedLook({ tile, batch, terms, style, landing, onShow }: {
  tile: LookTile; batch: LookBatch; terms: DraftTerms | null; style: string | null;
  landing: StepProps['landing']; onShow: () => void;
}) {
  const id = useId();
  const [changing, setChanging] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const change = useRef<HTMLDivElement>(null);
  const fold = () => {
    // the form goes away with the button that was pressed; whoever has moved on meanwhile is left alone
    const at = document.activeElement;
    if (at === document.body || change.current?.contains(at)) toggle.current?.focus();
    setChanging(false);
  };
  return (
    <section aria-labelledby={`${id}-name`} className={clsx(CARD, 'space-y-3')}>
      <div className="flex flex-wrap items-center gap-3">
        <img src={tile.image.url!} alt="" className="h-10 w-10 shrink-0 rounded-r1 border border-line bg-stage object-cover" />
        <p id={`${id}-name`} className="tnum flex-1 whitespace-nowrap text-label text-ink">
          {tile.name} · {batch.number ? `batch ${batch.number}` : batch.title.toLowerCase()}
        </p>
        <Button variant="ghost" size="sm" onClick={onShow}>View larger</Button>
        {terms && (
          <Button ref={toggle} variant="ghost" size="sm" aria-expanded={changing} aria-controls={`${id}-change`} onClick={() => setChanging((open) => !open)}>Change something</Button>
        )}
      </div>
      {terms && (
        <>
          {/* An order's notice and its Retry belong to the look they were for. */}
          {tile.image.role === 'upload' && (
            <DraftOrder key={`front-${tile.id}`} terms={terms} landing={landing} body={{ kind: 'edit', imageId: tile.id, preset: 'clean-front' }}
              label="Make a clean front view" variant="secondary" size="sm" noun="image" />
          )}
          {style && tile.style !== style && (
            <DraftOrder key={`style-${tile.id}-${style}`} terms={terms} body={{ kind: 'restyle', imageId: tile.id }}
              label={`Restyle as ${style}`} variant="secondary" size="sm" noun="image" />
          )}
          <DraftOrder key={tile.id} terms={terms} body={{ kind: 'more', imageId: tile.id, count: 4 }} label="4 more like this" variant="secondary" size="sm" />
          <div ref={change} id={`${id}-change`} hidden={!changing} className="border-t border-line pt-3">
            {changing && <ChangeLook imageId={tile.id} terms={terms} onPlaced={fold} />}
          </div>
        </>
      )}
    </section>
  );
}

/** How long the words must have rested before they are priced: every keystroke would be another quote. */
const REST_MS = 400;

function ChangeLook({ imageId, terms, onPlaced }: { imageId: string; terms: DraftTerms; onPlaced: () => void }) {
  const id = useId();
  const box = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState('');
  const [rested, setRested] = useState('');
  const instruction = text.trim();
  useEffect(() => { box.current?.focus(); }, []);
  useEffect(() => {
    const t = setTimeout(() => setRested(instruction), REST_MS);
    return () => clearTimeout(t);
  }, [instruction]);
  return (
    <div className="max-w-[640px] space-y-3">
      <div>
        <label htmlFor={id} className="mb-1 block text-label text-ink-secondary">What should change?</label>
        <GrowingText
          id={id}
          boxRef={box}
          min={2}
          max={6}
          maxLength={LIMITS.instruction}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="e.g. give her round glasses"
          aria-describedby={`${id}-help`}
        />
        <p id={`${id}-help`} className="mt-1 text-caption text-ink-muted">{lengthNote(text, LIMITS.instruction)}Everything else stays the same — drawn from this look.</p>
      </div>
      <DraftOrder
        key={imageId} // as above; the words stay, to be tried on another look
        terms={terms}
        body={instruction && instruction === rested ? { kind: 'edit', imageId, instruction } : null}
        blocked={instruction ? null : 'Say what should change first.'}
        label="Apply change"
        variant="secondary"
        size="sm"
        onPlaced={onPlaced}
      />
    </div>
  );
}
