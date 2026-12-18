// The first click that makes a draft of a new character. No draft exists while the price of the first batch
// is on its button, so that one click does three things in order: it creates the draft from the brief
// (free), has the server quote the batch on it, and buys exactly that quote — if it is the price the button
// showed (placeQuotedOrder). Starting with the profile is the other way in: the draft, then the one request
// to the person's LLM. Whatever happens after the first of these, the draft exists and the person goes on
// from there.
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import type { CastDraft, CreateCastDraftBody } from '../../../../../shared/api-types';
import { api } from '../../../api/client';
import { newClientToken } from '../../../lib/client-token';
import { messageOf, wordsOf } from './common';
import { clearBrief, writeLastDraft, writeStep, type CreatorBrief, type LooksCount } from './creator-storage';
import { hasLanded, holdOrders, type Clicked } from './orders';
import { placeQuotedOrder, type FirstOffer } from './placeQuotedOrder';
import { noticeOf, type CastOrderNotice } from './useCastOrder';
import { requestProfile, UNTOUCHED, type ProfileProblem } from './useProfileDraft';

export interface FirstOrder extends FirstOffer { brief: CreatorBrief; count: LooksCount }

/** The draft a click created, and what to tell the person when its looks were not (surely) bought — or its
 *  profile not (surely) asked for. */
export interface FirstBatchOutcome { draftId: string; notice: CastOrderNotice | null; profile?: ProfileProblem | null }

const PRICE_MOVED: CastOrderNotice = { kind: 'price-changed', message: 'The price changed since it was shown — nothing was bought. This is the new one.' };
const ORDER_MOVED: CastOrderNotice = { kind: 'price-changed', message: 'The order changed since it was shown — nothing was bought. Check the draft, model and price before ordering.' };
const notPriced = (e: unknown): CastOrderNotice => (
  { kind: 'rejected', message: 'the price could not be confirmed, so nothing was bought', hint: messageOf(e) });

/** A draft has to say who it is drawn from: one line about how they look is that line too. */
function draftOf(brief: CreatorBrief, model: string | null): CreateCastDraftBody {
  const [name, who, look] = [brief.name.trim(), brief.description.trim(), brief.look.trim()];
  return { kind: 'scratch', ...(name ? { name } : {}), description: who || look, look: who ? look : '', style: brief.style, ...(model ? { model } : {}) };
}

/** Drafts a click on /cast/new has created and the person is being taken to: what they order is as good as on
 *  screen, though the address is not the draft's yet. */
const opening = new Set<string>();
export const isOpening = (draftId: string): boolean => opening.has(draftId);

/** Free: a few local files. The brief is the draft's from here on, so the next new character starts blank. */
async function createDraft(brief: CreatorBrief, model: string | null): Promise<CastDraft> {
  const { draft } = await api.createCastDraft(draftOf(brief, model));
  opening.add(draft.id);
  writeLastDraft(draft.id);
  clearBrief(brief);
  return draft;
}

async function buy(order: FirstOrder): Promise<FirstBatchOutcome> {
  const clickedAt = Date.now();
  const draft = await createDraft(order.brief, order.model);
  const draftId = draft.id;
  // Wherever this ends, the draft's own paid button takes the place of the one that was clicked: for the next
  // batch, or (nothing was bought) with a new price on it. The second half of a double click must not press it.
  const release = holdOrders(draftId, clickedAt);

  let notice: CastOrderNotice | null = null;
  let sent: Clicked | undefined;
  try {
    if (!release) notice = ORDER_MOVED;
    else {
      const { changed } = await placeQuotedOrder({ draft, order, body: { kind: 'looks', count: order.count }, onSend: (click) => { sent = click; } });
      if (changed) notice = changed === 'price' ? PRICE_MOVED : ORDER_MOVED;
    }
  } catch (e) {
    notice = sent ? noticeOf(e, sent) : notPriced(e);
    // An order without an answer may have landed all the same. Looking is free, and settles most of them.
    const { click } = notice;
    if (click && await api.castDraft(draftId).then(({ draft }) => hasLanded(draft.batches, click.token)).catch(() => false)) notice = null;
  } finally { release?.(); }
  writeStep(draftId, notice ? 'describe' : 'look');
  return { draftId, notice };
}

async function startProfile(brief: CreatorBrief, ask: boolean): Promise<FirstBatchOutcome> {
  const { id: draftId, updatedAt } = await createDraft(brief, brief.model);
  writeStep(draftId, 'profile');
  if (!ask) return { draftId, notice: null };
  const answer = await requestProfile(draftId, { token: newClientToken(), expect: { updatedAt, textRev: null } });
  return { draftId, notice: null, profile: 'problem' in answer ? { ...answer, name: brief.name.trim(), about: UNTOUCHED } : null };
}

/** Clicks under way, by what they do. The same brief clicked again while one is out — the second half of a
 *  double click, or a page left and come back to — is that click, not another. */
const underWay = new Map<string, Promise<FirstBatchOutcome>>();

function once(what: unknown[], start: () => Promise<FirstBatchOutcome>): Promise<FirstBatchOutcome> {
  const key = JSON.stringify(what);
  const already = underWay.get(key);
  if (already) return already;
  const click = start().finally(() => underWay.delete(key));
  underWay.set(key, click);
  return click;
}

export interface FirstBatch {
  /** PAID, once the draft is there. */
  order: (order: FirstOrder) => Promise<void>;
  /** The draft and, with `ask`, one request to the person's LLM for its profile; without, to write it by hand. */
  profile: (brief: CreatorBrief, ask: boolean) => Promise<void>;
  /** Either of them is under way. */
  ordering: boolean;
  /** Why no draft could be created; nothing was ordered or asked for. */
  error: string | null;
}

/**
 * The first click as the page holds it: above the steps, so that going to another one and back cannot
 * lose a purchase under way and offer it again. `openDraft` is the draft the address names, if any.
 */
export function useFirstBatch(openDraft: string | undefined): FirstBatch & { outcome: FirstBatchOutcome | null } {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [ordering, setOrdering] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<FirstBatchOutcome | null>(null);
  /** Is the person still on /cast/new? Someone who has gone elsewhere is not fetched back. */
  const waiting = useRef(false);
  useEffect(() => {
    waiting.current = !openDraft;
    if (openDraft) opening.delete(openDraft); // there
    else { setOutcome(null); setError(null); } // a new character: what the last one's order said is over
    return () => { waiting.current = false; };
  }, [openDraft]);

  const begin = async (what: unknown[], start: () => Promise<FirstBatchOutcome>) => {
    setOrdering(true);
    setError(null);
    try {
      const done = await once(what, start);
      void qc.invalidateQueries({ queryKey: ['cast-drafts'] });
      if (!waiting.current) { opening.delete(done.draftId); return; }
      setOutcome(done);
      navigate(`/cast/drafts/${done.draftId}`, { replace: true });
    } catch (e) {
      setError(wordsOf(e));
    } finally {
      setOrdering(false);
    }
  };
  return {
    order: (first) => begin([draftOf(first.brief, first.model), first.custom, first.count, first.shown], () => buy(first)),
    profile: (brief, ask) => begin([draftOf(brief, brief.model), ask], () => startProfile(brief, ask)),
    ordering,
    error,
    outcome,
  };
}
