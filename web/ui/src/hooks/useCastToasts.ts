// Generating looks takes a minute and people go elsewhere in the app meanwhile: a toast says when a
// draft's work is there, with the way to it. Never on that draft's own page, which shows it arriving (nor
// while its first click is still opening that page) — and only for work that brought something: what failed
// is said on the draft, where it can be acted on.
import { useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import type { ActionKind, GlobalEvent } from '../../../shared/api-types';
import { api } from '../api/client';
import { isOpening } from '../components/cast/creator/first-batch';
import { useToast } from '../components/ui/Toast';
import { knownDraftName } from '../lib/draft-name';
import { jobTarget } from '../lib/job-target';
import { useGlobalEvent } from './useGlobalEvents';

const READY: Partial<Record<ActionKind, string>> = {
  'cast-looks': 'looks are ready',
  'cast-views': 'views are ready',
  'cast-profile': 'profile draft is ready',
};

export function useCastToasts() {
  const qc = useQueryClient();
  const { toast } = useToast();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const here = useRef(pathname);
  here.current = pathname;

  const announce = async (event: GlobalEvent) => {
    if (event.type !== 'job-status' || !(event.state === 'done' || event.state === 'partial')) return;
    const ready = event.kind && READY[event.kind];
    const { href } = jobTarget(event.jobId);
    const { draftId } = event;
    const watching = () => here.current === href || (here.current === '/cast/new' && isOpening(draftId));
    if (!ready || !href || watching()) return;

    const name = knownDraftName(qc, draftId)
      ?? await qc.fetchQuery({ queryKey: ['cast-draft', draftId], queryFn: () => api.castDraft(draftId) }).then((r) => r.draft.brief.name, () => '');
    if (watching()) return; // they went there while its name was read
    toast({ kind: 'success', text: `${name || 'Your character'}'s ${ready}.`, actionLabel: 'Open', onAction: () => navigate(href) });
  };
  useGlobalEvent((event) => void announce(event));
}
