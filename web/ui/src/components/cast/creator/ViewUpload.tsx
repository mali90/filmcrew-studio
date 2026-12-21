// A view uploaded from disk occupies the same place as a generated take. The server replaces
// only the requested view, atomically with the upload, and checks the revision shown when picked.
import { useId, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { CastDraft, CastViewRequest } from '../../../../../shared/api-types';
import { api } from '../../../api/client';
import { refreshCastQuery } from '../../../api/draft-query';
import { Button } from '../../ui/Button';
import { wordsOf } from './common';
import { rememberUpload } from './remember-upload';
import { UploadPicker } from './UploadPicker';
import { useKeptFocus } from './useKeptFocus';

export function ViewUpload({ draft, request, expectImageId, disabled = false }: {
  draft: CastDraft;
  request: CastViewRequest;
  expectImageId: string | null;
  disabled?: boolean;
}) {
  const id = useId();
  const qc = useQueryClient();
  const kept = useKeptFocus<HTMLDivElement>((root) => root.querySelector('button'));
  const [opened, setOpened] = useState<string>();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string>();
  const [recovered, setRecovered] = useState(false);
  const busy = useRef(false);
  const hero = draft.selection.hero;
  const seen = JSON.stringify([draft.id, draft.updatedAt, hero, request, expectImageId]);
  if (!hero || draft.status !== 'open') return null;

  const use = async (file: File) => {
    if (busy.current || disabled || opened !== seen) return;
    busy.current = true;
    setSending(true);
    setError(undefined);
    const queryKey = ['cast-draft', draft.id];
    try {
      const reply = await api.uploadCastImage(draft.id, file, {
        consent: true, expectUpdatedAt: draft.updatedAt, heroId: hero, view: request, expectImageId,
      });
      const current = rememberUpload(qc, reply.draft);
      if (current.selection.views.includes(reply.image.id)) setOpened(undefined);
      else setError('Another tab changed this view. Your image is in the draft.');
    } catch (e) {
      // The server may have accepted a request whose response never arrived. Read first,
      // and never repeat the file write automatically.
      await refreshCastQuery(qc, queryKey);
      const fresh = qc.getQueryData<{ draft: CastDraft }>(queryKey)?.draft;
      const arrived = fresh?.images.some((i) => i.role === 'view' && i.provenance?.source === 'upload'
        && i.parentId === hero && i.view === request.view && fresh.selection.views.includes(i.id)
        && !draft.images.some((old) => old.id === i.id));
      if (arrived) {
        setOpened(undefined);
        setRecovered(true);
      } else setError(wordsOf(e));
    } finally {
      busy.current = false;
      setSending(false);
    }
  };

  return (
    <div {...kept} className="space-y-2">
      <Button
        size="sm" variant="ghost" aria-controls={id} aria-expanded={!!opened} disabled={sending || (!opened && disabled)}
        onClick={() => { setOpened(opened ? undefined : seen); setError(undefined); setRecovered(false); }}
      >
        {opened ? 'Cancel upload' : 'Use my own image'}
      </Button>
      {recovered && <p role="status" className="text-caption text-status-warn">The upload response was incomplete. Check the new view on the draft.</p>}
      <div id={id} hidden={!opened}>
        {opened && (seen !== opened && !sending ? (
          <p role="alert" className="text-caption text-status-warn">This draft changed. Check the view and open the upload again.</p>
        ) : (
          <UploadPicker disabled={disabled || sending}>
            {({ file }) => (
              <Button variant="secondary" loading={sending} disabled={disabled} onClick={() => void use(file)}>Use this image</Button>
            )}
          </UploadPicker>
        ))}
        {error && <p role="alert" className="mt-1.5 text-caption text-status-failed">{error}</p>}
      </div>
    </div>
  );
}
