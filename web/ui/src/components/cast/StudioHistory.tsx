// History belongs to the character, including the looks and views it didn't use. An Add
// copies an existing file locally. It never orders or regenerates an image.
import { useId, useRef, useState } from 'react';
import { onlineManager, useMutation, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import clsx from 'clsx';
import { ChevronRight, History } from 'lucide-react';
import type { CastBatch, CastDraft, CastHistory, CastImage, CharacterView } from '../../../../shared/api-types';
import { VIEWS } from '../../../../shared/cast-styles';
import { api } from '../../api/client';
import { MAX_REFS } from '../../lib/cast-limits';
import { canCheck, checksOn, costOf, isPendingBatch, isUsableLook, lookName, plural, shortfall, tileStateOf } from '../../lib/cast-tiles';
import { Button } from '../ui/Button';
import { useToast } from '../ui/Toast';
import { CastImageViewer } from './CastImageViewer';
import { wordsOf } from './creator/common';
import { refreshReferences, useOnline } from './studio-history';

const OPEN_KEY = 'kva-studio-open';
const titles: Record<CastBatch['kind'], string> = {
  looks: 'Looks', views: 'Views', more: 'Variations', edit: 'Edit', restyle: 'Restyle', retrieve: 'Check again',
};

type Source = NonNullable<CastHistory['resume']>;
interface Picture extends Source { url: string; label: string }
interface Receipt { draftId: string; batchId: string; checking: boolean; answered: boolean }
interface Group {
  id: string;
  title: string;
  at?: string;
  cost: string;
  pictures: Picture[];
  missing?: string | null;
  receipt?: Receipt;
}

function pictureLabel(draft: CastDraft, image: CastImage, name: string) {
  const view = VIEWS.find((v) => v.id === image.view);
  let subject = view ? view.label + ' view of ' + name : lookName(draft, image);
  if (view) {
    const takes = draft.images.filter((i) => i.role === 'view' && i.view === image.view && !i.provenance?.originalId && isUsableLook(i));
    const index = takes.findIndex((i) => i.id === (image.provenance?.originalId ?? image.id));
    if (index >= 0 && takes.length > 1) subject += ', take ' + (index + 1);
  }
  if (image.provenance?.source !== 'upload' && image.role !== 'upload') return subject;
  return (image.provenance?.originalId ? 'Prepared copy' : 'Original upload') + ' · ' + subject;
}

// Older local uploads have no status. Only show them when the server found the file.
const hasPicture = (image: CastImage) => isUsableLook(image)
  || (image.role === 'upload' && image.status == null && !!image.url);

/** Attribute a recovered image and its charge to its original batch, not to Check again. */
function groupsFor(draft: CastDraft, name: string): Group[] {
  const pictures = (images: CastImage[]): Picture[] => images.filter(hasPicture).map((image) => ({
    draftId: draft.id, imageId: image.id, url: image.url!, label: pictureLabel(draft, image, name),
  }));
  const own = draft.images.filter((image) => image.role !== 'existing');
  const groups = draft.batches.map((batch): Group => {
    const images = own.filter((image) => image.batchId === batch.id);
    const kind = titles[batch.kind];
    // One free check covers every accepted image still missing from this batch.
    // A later retrieve is only a receipt, never another copy of the image.
    const unanswered = images.filter(canCheck).map((image) => checksOn(draft, image.id));
    return {
      id: draft.id + '/' + batch.id,
      at: batch.createdAt,
      title: isPendingBatch(batch) ? kind + ' · ' + batch.state : kind,
      cost: batch.kind === 'retrieve' ? 'No new charge' : costOf(images, batch),
      pictures: pictures(images),
      missing: shortfall(images.map((image) => ({ state: tileStateOf(image, batch) }))),
      receipt: unanswered.length ? {
        draftId: draft.id, batchId: batch.id,
        checking: unanswered.some((item) => item.checking),
        answered: unanswered.some((item) => item.answered),
      } : undefined,
    };
  });
  // Uploads are not paid batches. Each original and its optional prepared copy
  // belong together even when the conversion completed a moment later.
  const uploads = new Map<string, CastImage[]>();
  for (const image of own) {
    if (image.batchId || !hasPicture(image)) continue;
    const id = image.provenance?.originalId ?? image.id;
    const pair = uploads.get(id) ?? [];
    pair.push(image);
    uploads.set(id, pair);
  }
  for (const [id, pair] of uploads) groups.push({
    id: draft.id + '/upload/' + id, at: pair[0]?.provenance?.completedAt ?? undefined,
    title: 'Upload', cost: 'Free', pictures: pictures(pair),
  });
  return groups;
}

export function StudioHistory({ character, history, pendingViews }: {
  character: CharacterView;
  history: UseQueryResult<CastHistory>;
  pendingViews: boolean;
}) {
  const { slug, name } = character;
  const full = character.refs.length >= MAX_REFS;
  const { toast } = useToast();
  const qc = useQueryClient();
  const id = useId();
  const [open, setOpen] = useState(() => {
    try { return localStorage.getItem(OPEN_KEY) === '1'; } catch { return false; }
  });
  const toggle = () => {
    try { localStorage.setItem(OPEN_KEY, open ? '0' : '1'); } catch { /* private mode */ }
    setOpen(!open);
  };
  const [preview, setPreview] = useState<{ images: Picture[]; index: number }>();
  const online = useOnline();
  const sending = useRef(false);
  const add = useMutation({
    retry: false,
    networkMode: 'always',
    mutationFn: async (source: Source & { version: string }) => {
      if (!onlineManager.isOnline()) throw new Error('Reconnect before adding a reference.');
      const result = await api.addCastReference(slug, source);
      if (result?.slug !== slug) throw new Error('The studio did not confirm the new reference. Check the references before trying again.');
    },
    onSuccess: () => toast({ kind: 'success', text: 'Reference added.' }),
    onError: (e) => toast({ kind: 'error', text: wordsOf(e) }),
    onSettled: async () => {
      await refreshReferences(qc, slug);
      sending.current = false;
    },
  });
  const check = useMutation({
    retry: false,
    networkMode: 'always',
    mutationFn: async ({ draftId, batchId }: Receipt) => {
      if (!onlineManager.isOnline()) throw new Error('Reconnect to check this request.');
      await api.retrieveCastBatch(draftId, batchId);
    },
    onSettled: async (_response, _error, { draftId }) => {
      await Promise.all([
        refreshReferences(qc, slug),
        qc.invalidateQueries({ queryKey: ['cast-draft', draftId] }),
        qc.invalidateQueries({ queryKey: ['cast-drafts'] }),
      ]);
      sending.current = false;
    },
  });
  const data = history.data;
  const resume = data?.resume;
  if (!data && !history.error) return null;
  if (!history.error && data && !resume && !data.draftImages && !data.drafts.some((d) => d.batches.length)) return null;
  const blocked = !online || pendingViews || add.isPending || check.isPending || !history.isSuccess || history.fetchStatus !== 'idle';
  const attach = ({ draftId, imageId }: Source) => {
    if (sending.current || blocked || !data) return;
    // A stopped copy can already occupy slot seven. Only the original operation
    // can resume, using the latest reviewed version, even if its image is in use.
    if (resume ? draftId !== resume.draftId || imageId !== resume.imageId : full) return;
    if (qc.getQueryData<CastHistory>(['cast-history', slug])?.version !== data.version) return;
    sending.current = true;
    add.mutate({ draftId, imageId, version: data.version });
  };
  const retrieve = (receipt: Receipt) => {
    if (sending.current || blocked || receipt.checking || !data) return;
    if (qc.getQueryData<CastHistory>(['cast-history', slug])?.version !== data.version) return;
    sending.current = true;
    check.mutate(receipt);
  };
  const groups = open && data ? data.drafts.flatMap((d) => groupsFor(d, name)).sort((a, b) => (b.at ?? '').localeCompare(a.at ?? '')) : [];
  const pictures = groups.flatMap((group) => group.pictures);
  return (
    <section className="mt-5" aria-label="Studio history">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={toggle}
        className="flex w-full items-center gap-2 rounded-r2 py-2 text-label text-ink-secondary hover:text-ink"
      >
        <ChevronRight size={15} aria-hidden className={clsx('transition-transform duration-[120ms]', open && 'rotate-90')} />
        <History size={15} aria-hidden />
        Studio history
        {data && <span className="tnum text-caption">· {plural(data.draftImages, 'image')}</span>}
      </button>
      {history.error && (
        <div role="alert" className="text-caption text-status-failed">
          Couldn’t read Studio history. {wordsOf(history.error)}
          <Button variant="ghost" size="sm" loading={history.isFetching} onClick={() => void history.refetch()}>Try again</Button>
        </div>
      )}
      {resume && (
        <div className="my-2 flex flex-wrap items-center gap-2 rounded-r2 bg-surface-2 px-3 py-2">
          <p className="min-w-[12rem] flex-1 text-caption text-ink-secondary">
            Adding a reference was interrupted. Finish it for free before changing the references.
            {!online && <> Reconnect to continue.</>}
          </p>
          <Button size="sm" loading={add.isPending} disabled={blocked} onClick={() => attach(resume)}>
            Finish adding reference
          </Button>
        </div>
      )}
      <div id={id} hidden={!open} className="space-y-4">
        {open && data && (
          <p className="text-caption text-ink-secondary">
            {data.unused > 0 && <>{data.unused} outside the reference set. </>}
            Adding an image is free. History stays here until you delete {name}.
            {!resume && !pendingViews && full && <> At the {MAX_REFS}-image limit — unlink one first.</>}
            {!resume && !online && <> Reconnect before adding a reference.</>}
          </p>
        )}
        {groups.map((group) => (
          <div key={group.id} className="space-y-2">
            <div className="flex flex-wrap items-baseline gap-x-2 text-caption text-ink-secondary">
              <h3 className="text-label text-ink">{group.title}</h3>
              {group.at && <time dateTime={group.at}>{new Date(group.at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</time>}
              <span className="tnum ml-auto">{group.cost}</span>
            </div>
            {group.missing && (
              <div className="flex flex-wrap items-center gap-x-2 text-caption text-ink-secondary">
                <span>{group.missing}</span>
                {group.receipt && (
                  <CheckReceipt
                    receipt={group.receipt}
                    disabled={blocked}
                    pending={check.isPending && check.variables.draftId === group.receipt.draftId && check.variables.batchId === group.receipt.batchId}
                    onCheck={retrieve}
                  />
                )}
              </div>
            )}
            {check.isError && check.variables.draftId === group.receipt?.draftId && check.variables.batchId === group.receipt.batchId && (
              <p role="alert" className="text-caption text-status-failed">Couldn’t check. {wordsOf(check.error)}</p>
            )}
            {!!group.pictures.length && (
              <ul className="grid grid-cols-2 gap-2 sm:grid-cols-3 md:grid-cols-4">
                {group.pictures.map((picture) => {
                  const { draftId, imageId, label, url } = picture;
                  const used = data?.used[draftId]?.includes(imageId);
                  const busy = !resume && add.isPending && add.variables.draftId === draftId && add.variables.imageId === imageId;
                  return (
                    <li key={imageId} className="min-w-0 rounded-r2 border border-line bg-surface-1 p-1.5">
                      <button
                        type="button"
                        aria-label={'View ' + label}
                        onClick={() => setPreview({ images: pictures, index: pictures.indexOf(picture) })}
                        className="block w-full rounded-r1 text-left"
                      >
                        <img src={url} alt={label} loading="lazy" className="aspect-square w-full rounded-r1 bg-stage object-contain" />
                        <span className="mt-1 block truncate px-1 text-caption text-ink-secondary" title={label}>{label}</span>
                      </button>
                      {used
                        ? <span className="flex min-h-7 items-center px-1 text-caption text-ink-secondary">In references</span>
                        : <Button
                            variant="quiet"
                            size="sm"
                            className="!h-auto min-h-7 max-w-full !whitespace-normal !px-1 text-left"
                            aria-label={'Add to references — ' + label}
                            disabled={blocked || full || !!resume}
                            loading={busy}
                            onClick={() => attach(picture)}
                          >Add to references</Button>}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        ))}
      </div>
      {preview && <CastImageViewer {...preview} onClose={() => setPreview(undefined)} />}
    </section>
  );
}

function CheckReceipt({ receipt, disabled, pending, onCheck }: {
  receipt: Receipt;
  disabled: boolean;
  pending: boolean;
  onCheck: (receipt: Receipt) => void;
}) {
  const busy = pending || receipt.checking;
  return (
    <>
      <span>{receipt.answered && !busy && 'Still no answer. '}Checking is free and never orders another image.</span>
      <Button variant="ghost" size="sm" loading={busy} disabled={disabled} onClick={() => onCheck(receipt)}>
        {busy ? 'Checking…' : 'Check again'}
      </Button>
    </>
  );
}
