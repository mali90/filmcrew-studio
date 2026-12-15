// Keeps a draft's brief, style and model in step with what the person types and picks. Text is saved once
// it has rested for a moment, a pick at once; both are one PATCH, which is free and only ever says "this
// is the value now", so after a lost answer it is simply sent again. A refusal is not: the server's words
// go on the page and nothing more is sent until the person changes something or asks again.
//
// What they typed stays on screen through all of it, and what is still waiting goes with them when they leave
// (useLastWords). `saved` is what a price may be read against: the
// server quotes the brief it HAS, so a quote taken before the last words arrived is for another order.
import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { CastDraft, PatchCastDraftBody } from '../../../../../shared/api-types';
import { api, type ApiClientError } from '../../../api/client';
import { nameProblem } from '../../../lib/character-name';
import { timeAgo } from '../../../lib/format';
import { retryDelay } from './common';
import type { CreatorBrief } from './creator-storage';
import { isRefusal } from './orders';
import { useLastWords } from './useLastWords';

const REST_MS = 800;

type Field = keyof CreatorBrief;
const FIELDS: readonly Field[] = ['name', 'description', 'look', 'style', 'model'];
/** A pick, not typing: there is nothing to wait for. */
const PICKED: ReadonlySet<Field> = new Set<Field>(['style', 'model']);

/** Why a character cannot have this name, in words, or null. */
export type NameIssue = (name: string) => string | null;

export interface DraftAutosave {
  /** What is on screen: the draft's own values, under whatever the person has changed since. */
  brief: CreatorBrief;
  edit: (next: CreatorBrief) => void;
  /** Everything on screen is on the draft. */
  saved: boolean;
  /** Something on screen is kept back until the person puts it right: a wrong name, an emptied description. */
  held: boolean;
  /** The draft's revision, as of the last save — a new one is a new quote (useCastOrder's updatedAt). */
  updatedAt: string;
  /** "Saving…", "Draft saved · 2m ago". */
  status: string;
  /** The last save got no answer and will be sent again. */
  retrying: boolean;
  /** Why the server would not take the last save; null once something new is sent. */
  refusal: ApiClientError | null;
  /** Send what is still waiting, now (the person is moving on). A refused save stays refused. */
  flush: () => void;
  /** The person asks for a refused save once more. */
  saveAgain: () => void;
}

interface Work {
  /** Fields the person has changed, as they left them — trailing spaces and all. */
  typed: Partial<CreatorBrief>;
  /** Those of them the draft has yet to be told. Never one that says what the draft holds already: it would
   *  hide what another tab makes of that field, and go out over it with the next save. */
  unsent: ReadonlySet<Field>;
  /** Fields of a PATCH nobody has answered for, under way or lost. The draft may hold what it said, so what
   *  this page has read of the draft settles nothing about them: what was typed back still has to be sent. */
  unanswered: ReadonlySet<Field>;
  sending: boolean;
  failures: number;
  refusal: ApiClientError | null;
  /** The last answer. It can be newer than the page's copy of the draft, which follows a moment later. */
  answer: CastDraft | null;
}

const storedBrief = (d: CastDraft): CreatorBrief => (
  { name: d.brief.name, description: d.brief.description, look: d.brief.look, style: d.brief.style, model: d.model });
/** The server trims text, so "a baker " and "a baker" are the same saved value. */
const asStored = (value: string | null | undefined) => value?.trim() ?? null;

/** Fields the server would certainly refuse as they stand are kept here until they are right: a half-typed
 *  name must not turn away the description that goes with it. */
const isSendable = (field: Field, value: string | null | undefined, nameIssue: NameIssue) => {
  if (field === 'name') return !nameIssue(value ?? '');
  return field === 'description' ? !!asStored(value) : true;
};

const patchOf = (fields: Field[], typed: Partial<CreatorBrief>): PatchCastDraftBody => {
  const text = fields.filter((f) => !PICKED.has(f)).map((f) => [f, typed[f]]);
  return {
    ...(text.length ? { brief: Object.fromEntries(text) } : {}),
    ...(fields.includes('style') ? { style: typed.style } : {}),
    ...(fields.includes('model') && typed.model ? { model: typed.model } : {}),
  };
};

export function useDraftAutosave(draft: CastDraft, nameIssue: NameIssue = nameProblem): DraftAutosave {
  const qc = useQueryClient();
  const id = draft.id;
  const [work, setWork] = useState<Work>({ typed: {}, unsent: new Set(), unanswered: new Set(), sending: false, failures: 0, refusal: null, answer: null });
  // The timers and answers below outlive the render that started them, so they read the latest from here.
  const now = useRef({ work, draft, nameIssue });
  now.current.draft = draft;
  now.current.nameIssue = nameIssue;
  const timer = useRef<ReturnType<typeof setTimeout>>();

  const look = ({ work: w, draft: d, nameIssue: issue }: typeof now.current) => {
    const latest = w.answer && w.answer.updatedAt >= d.updatedAt ? w.answer : d;
    const stored = storedBrief(latest);
    const isStored = (f: Field) => asStored(w.typed[f]) === asStored(stored[f]);
    const behind = FIELDS.filter((f) => w.unsent.has(f) && (w.unanswered.has(f) || !isStored(f)));
    // A typed value stands while it is unsent, and while it is what the draft holds (so a save does not
    // eat the space the person is about to type after). Otherwise another tab has changed the field.
    const shown = { ...stored };
    for (const f of FIELDS) {
      const typed = w.typed[f];
      if (typed !== undefined && (behind.includes(f) || isStored(f))) (shown as Record<Field, string | null>)[f] = typed;
    }
    return { latest, shown, behind, sendable: behind.filter((f) => isSendable(f, w.typed[f], issue)) };
  };
  const update = (change: Partial<Work>) => {
    now.current.work = { ...now.current.work, ...change };
    const { behind } = look(now.current);
    const { refusal } = now.current.work;
    now.current.work = { ...now.current.work, unsent: new Set(behind), refusal: behind.length ? refusal : null }; // refused, and taken back
    setWork(now.current.work);
  };
  // Another tab may have saved just what was typed here.
  useEffect(() => { if (look(now.current).behind.length < now.current.work.unsent.size) update({}); }, [draft]);

  const send = async (leaving = false) => {
    clearTimeout(timer.current);
    timer.current = undefined;
    const { typed, sending, unanswered } = now.current.work;
    const { sendable } = look(now.current);
    if ((sending && !leaving) || !sendable.length) return; // what is being sent goes on to the rest by itself
    update({ sending: true, refusal: null, unanswered: new Set([...unanswered, ...sendable]) });
    try {
      const { draft: next } = await api.patchCastDraft(id, patchOf(sendable, typed), { keepalive: leaving });
      const { work: w } = now.current;
      const unsent = new Set([...w.unsent].filter((f) => !sendable.includes(f) || w.typed[f] !== typed[f]));
      update({ sending: false, failures: 0, unsent, unanswered: new Set([...unanswered].filter((f) => !sendable.includes(f))), answer: next });
      qc.setQueryData(['cast-draft', id], { draft: next });
      void qc.invalidateQueries({ queryKey: ['cast-drafts'] });
      // typed while that was on its way, and not waiting for the typing to rest
      if (timer.current === undefined) void send();
    } catch (e) {
      if (isRefusal(e)) {
        update({ sending: false, refusal: e, unanswered }); // it answers for itself, not for one that was lost before it
        void qc.invalidateQueries({ queryKey: ['cast-draft', id] }); // the page may be showing an older draft
      } else {
        const failures = now.current.work.failures + 1;
        update({ sending: false, failures });
        if (here.current && timer.current === undefined) timer.current = setTimeout(() => void send(), retryDelay(failures));
      }
    }
  };

  const flush = () => { if (timer.current !== undefined) void send(); };
  const here = useLastWords((leaving) => { if (!leaving) flush(); else if (!now.current.work.refusal) void send(true); });

  const edit = (next: CreatorBrief) => {
    const { shown } = look(now.current);
    const changed = FIELDS.filter((f) => next[f] !== shown[f]);
    if (!changed.length) return;
    const { typed, unsent } = now.current.work;
    update({
      typed: { ...typed, ...Object.fromEntries(changed.map((f) => [f, next[f]])) },
      unsent: new Set([...unsent, ...changed]),
      refusal: null,
      failures: 0,
    });
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void send(), changed.some((f) => PICKED.has(f)) ? 0 : REST_MS);
  };

  const { latest, shown, behind, sendable } = look({ work, draft, nameIssue });
  // A name that was kept back can become right by itself, when whoever had it leaves the cast: nothing else sends it.
  const waits = sendable.length > 0 && !work.sending && !work.refusal;
  useEffect(() => { if (waits && timer.current === undefined) void send(); }, [waits]);
  const retrying = work.failures > 0 && sendable.length > 0; // another tab may have saved the same meanwhile
  return {
    brief: shown,
    edit,
    saved: !behind.length && !work.sending,
    held: behind.length > sendable.length,
    updatedAt: latest.updatedAt,
    status: work.refusal ? "Couldn't save the draft."
      : retrying ? "Couldn't save the draft — retrying."
        : work.sending || sendable.length ? 'Saving…'
          : behind.length ? 'Not saved yet.'
            : `Draft saved · ${timeAgo(latest.updatedAt)}`,
    retrying,
    refusal: work.refusal,
    flush,
    saveAgain: () => void send(),
  };
}
