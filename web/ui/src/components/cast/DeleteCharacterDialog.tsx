// A confirmation names one version of the character and its history. A change behind the
// dialog, even with the same number of pictures, needs a fresh decision.
import { useEffect, useRef, useState } from 'react';
import { onlineManager, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { CastHistory, CharactersResponse, CharacterView } from '../../../../shared/api-types';
import { api, type HistoryConfirmation } from '../../api/client';
import { plural } from '../../lib/cast-tiles';
import { Button } from '../ui/Button';
import { Dialog } from '../ui/Dialog';
import { useToast } from '../ui/Toast';
import { wordsOf } from './creator/common';
import { refreshReferences, useOnline, useStudioHistory } from './studio-history';

function sameConfirmation(a: HistoryConfirmation, b?: HistoryConfirmation) {
  return !!b && a.version === b.version && a.draftImages === b.draftImages && (a.recoverable ?? 0) === (b.recoverable ?? 0);
}

function matchesCard(card: CharacterView, data?: CharactersResponse) {
  const live = data?.characters.find((item) => item.slug === card.slug);
  return live && live.name === card.name && live.description === card.description
    && live.refs.length === card.refs.length && live.refs.every((ref, i) => ref.file === card.refs[i]?.file);
}

// Only history describes the files bound to the DELETE version. React Query can
// join an older in-flight roster request, even if the observer mounts later.
function matchesInventory(card: CharacterView, scope: CastHistory) {
  const files = new Set(scope.refs);
  return files.size === card.refs.length && scope.refs.length === card.refs.length
    // The roster uses project-relative paths (including a configured
    // references root). History uses filenames inside that one directory.
    && card.refs.every((ref) => files.has(ref.file.split(/[\\/]/).at(-1)!));
}

export function DeleteCharacterDialog({ character, onClose }: { character: CharacterView; onClose: () => void }) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const { slug, name } = character;
  const history = useStudioHistory(slug);
  const scope = history.data;
  const fresh = history.isFetchedAfterMount && history.isSuccess;
  const refs = fresh && scope ? scope.refs : [];
  const recoverable = fresh ? scope?.recoverable ?? 0 : 0;
  // Also refresh the grid, so reopening after a change starts from a current card.
  const roster = useQuery({
    queryKey: ['cast-characters'], queryFn: api.characters,
    enabled: fresh, staleTime: 0, retry: false,
  });
  const ready = fresh && history.fetchStatus === 'idle'
    && roster.isFetchedAfterMount && roster.isSuccess && roster.fetchStatus === 'idle';
  const failed = history.error ? history : roster.error ? roster : null;
  const shown = useRef(character);
  const [reviewed, setReviewed] = useState<HistoryConfirmation>();
  const [abandon, setAbandon] = useState(false);
  const [alsoRefs, setAlsoRefs] = useState(false);
  const online = useOnline();
  const sending = useRef(false);
  useEffect(() => {
    if (fresh && scope && !reviewed) setReviewed(scope);
  }, [fresh, reviewed, scope]);
  const changed = (reviewed && !sameConfirmation(reviewed, scope))
    || (fresh && scope && !matchesInventory(shown.current, scope)) || !matchesCard(shown.current, roster.data);
  const remove = useMutation({
    networkMode: 'always',
    retry: false,
    mutationFn: async (confirmed: HistoryConfirmation) => {
      if (!onlineManager.isOnline()) throw new Error('Reconnect before deleting this character.');
      const result = await api.deleteProfile(slug, alsoRefs, confirmed);
      if (result?.deleted !== slug) throw new Error('The studio did not confirm deletion. Check the Cast page.');
    },
    onSuccess: () => {
      onClose();
      toast({ kind: 'success', text: 'Deleted ' + name + '.' });
      qc.removeQueries({ queryKey: ['cast-history', slug] });
      void qc.invalidateQueries({ queryKey: ['cast-voices'] });
    },
    onSettled: async () => {
      await Promise.all([refreshReferences(qc, slug), qc.invalidateQueries({ queryKey: ['cast-drafts'] })]);
      sending.current = false;
    },
  });
  const blocked = !online || !ready || !reviewed || !!changed || remove.isError || (recoverable > 0 && !abandon);
  const close = () => { if (!sending.current) onClose(); };
  const confirm = () => {
    if (blocked || sending.current || !scope || !reviewed) return;
    // React Query may have accepted a new snapshot before its observers have rerendered.
    const current = qc.getQueryData<CastHistory>(['cast-history', slug]);
    if (!current || !sameConfirmation(reviewed, current) || !matchesInventory(shown.current, current)
      || !matchesCard(shown.current, qc.getQueryData<CharactersResponse>(['cast-characters']))) return;
    sending.current = true;
    remove.mutate({
      version: scope.version, draftImages: scope.draftImages,
      ...(abandon && recoverable > 0 && { recoverable }),
    });
  };
  const counts = fresh && scope && [
    scope.generated ? plural(scope.generated, 'generated image') : '',
    scope.uploads ? plural(scope.uploads, 'upload') : '',
  ].filter(Boolean).join(' and ');

  return (
    <Dialog
      open
      onClose={close}
      title={'Delete ' + name + '?'}
      actions={
        <>
          <Button variant="ghost" disabled={remove.isPending} onClick={close}>Cancel</Button>
          <Button variant="destructive" loading={remove.isPending} disabled={blocked} onClick={confirm}>Delete character</Button>
        </>
      }
    >
      <p>The profile file will be removed. This can’t be undone.</p>
      {counts && <p className="mt-2">Its studio history — {counts} — is deleted too.</p>}

      {recoverable > 0 && (
        <div className="mt-3 rounded-r2 bg-surface-2 p-3">
          <p>
            {name} has {plural(recoverable, 'recoverable request')}. You may have been billed.
            {' '}Cancel and choose <strong>Check again</strong> in Studio history to retrieve any available results for free.
          </p>
          <label className="mt-2 flex items-start gap-2 text-dense text-ink">
            <input
              type="checkbox"
              checked={abandon}
              disabled={!ready || !!changed || remove.isPending || remove.isError}
              onChange={(e) => setAbandon(e.target.checked)}
              className="mt-1 accent-[var(--status-failed)]"
            />
            I understand I’ll permanently lose access to {recoverable === 1 ? 'this result' : 'these results'} if I delete {name}.
          </label>
        </div>
      )}
      {refs.length > 0 && (
        <label className="mt-3 flex items-center gap-2 text-dense text-ink">
          <input
            type="checkbox"
            checked={alsoRefs}
            disabled={remove.isPending || !!changed}
            onChange={(e) => setAlsoRefs(e.target.checked)}
            className="accent-[var(--status-failed)]"
          />
          Also delete its {plural(refs.length, 'reference image')}
        </label>
      )}
      {!!refs.length && !alsoRefs && <p className="mt-2">The reference images stay and move to Unassigned.</p>}
      {character.voice && <p className="mt-2">The minted voice is kept — minting it again would cost money.</p>}
      {!online ? <p role="alert" className="mt-2 text-status-warn">Reconnect before deleting this character.</p>
        : failed ? (
          <div role="alert" className="mt-2 text-status-failed">
            {failed === history ? 'Couldn’t read Studio history.' : 'Couldn’t check the reference images.'} {wordsOf(failed.error)}
            <Button variant="ghost" size="sm" loading={failed.isFetching} onClick={() => void failed.refetch()}>Try again</Button>
          </div>
        ) : !ready && <p role="status" className="mt-2 text-ink-secondary">Checking Studio history and references…</p>}
      {changed && <p role="alert" className="mt-2 text-status-warn">This character changed. Close this dialog and review it before deleting.</p>}
      {remove.error && <p role="alert" className="mt-2 text-status-failed">{wordsOf(remove.error)}{!changed && " Close this dialog and review the character before trying again."}</p>}
    </Dialog>
  );
}
