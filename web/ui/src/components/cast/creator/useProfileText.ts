// The profile's text: what a save would write now (GET …/profile), under whatever the person has typed since.
// It is theirs, so nothing on this page may lose it: typing is saved as one PUT once it rests (free), and goes
// with them when they leave (useLastWords). A PUT replaces the whole text, so it says which one it was typed into
// (`expect`), and the server refuses it when the draft holds another by now: two tabs never write over each other.
// What was typed is set aside then, as when an LLM draft replaces it, and stays at hand for the session.
//
// Held by the page, not by the step: the Save step sends back the revision of the text it shows, so it has to
// know whether the last words are saved, and read again. Like useDraftAutosave, a lost answer is sent again
// and a refusal is not.
import { useEffect, useRef, useState } from 'react';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import type { CastDraft, CastProfileExpect, CastProfileSaved, CastProfileView } from '../../../../../shared/api-types';
import { api, type ApiClientError } from '../../../api/client';
import { refreshCastQuery } from '../../../api/draft-query';
import { PROFILE_EDIT_MAX } from '../../../lib/cast-limits';
import { retryDelay, wordsOf } from './common';
import { readPreviousProfile, writePreviousProfile } from './creator-storage';
import { isRefusal } from './orders';
import { useLastWords } from './useLastWords';

const REST_MS = 800;
/** Where the server keeps the person's own text. */
const EDITED = 'profile/edited.md';

export interface ProfileText {
  /** What the box shows; empty while nothing has been drafted or written. */
  text: string;
  /** The text is known, so it can be edited. */
  known: boolean;
  edit: (text: string) => void;
  /** Everything typed is on the draft. */
  saved: boolean;
  /** What a save would write now, with its revision. Null until it has been read since the last change. */
  current: CastProfileView | null;
  /** Why the text could not be read. */
  unread: Error | null;
  readAgain: () => void;
  /** How saving is going, in a word, while there is something to say. */
  status: string | null;
  /** Why the last words are not saved, in full. */
  trouble: string | null;
  /** …and will not be, until the person does something about it. */
  stuck: boolean;
  /** Offered after a refusal. */
  saveAgain?: () => void;
  /** Send what is still waiting, now (the person is moving on). */
  flush: () => void;
  /** Flush the text before asking for a new profile. Only our own save can advance the reviewed revisions. */
  settle: () => Promise<CastProfileExpect | 'unsaved' | 'changed'>;
  /** Keep the text on screen at hand: a new draft is about to replace it. */
  setAside: (outcome: 'queued' | 'unconfirmed' | 'replayed') => void;
  /** The text that was replaced, when it is not the one on screen. */
  previous: string | null;
  /** Put it back; the one it replaces is then the previous one. */
  restore: () => void;
}

interface Work {
  /** What the person left in the box; null while that is simply the draft's text. */
  typed: string | null;
  /** No PUT has confirmed it. */
  unsent: boolean;
  /** The revision of the text it replaces (textRev): the one on screen when the typing began, then what each save left. */
  base: string | null;
  /** The texts nobody has answered for: the PUT under way, and those whose answer was lost. The draft may hold one of
   *  them by now, whatever this page has read: typing the old text back does not bring it back. */
  unanswered: string[];
  sending: boolean;
  failures: number;
  refusal: ApiClientError | null;
  /** What was typed here was set aside, for the text another tab has saved meanwhile. */
  overtaken: boolean;
  /** When the last PUT was confirmed: a text read before that is an old one. */
  savedAt: number;
}

/** The blank template is what a save writes for want of a text, not a text: the box stays empty. */
const textOf = (view: CastProfileView | undefined) => (view && view.source !== 'template' ? view.text ?? '' : '');
/** Is this what the draft holds? Blank text is no text to the server, which falls back on the last draft. */
const isHeld = (typed: string, view: CastProfileView | undefined) => (typed.trim() ? textOf(view) === typed : view?.source !== EDITED);

export function useProfileText(draft: CastDraft, open: boolean): ProfileText {
  const qc = useQueryClient();
  const { id } = draft;
  const q = useQuery({
    // the blank template has the name in it, so after a rename it is another text, and another revision
    queryKey: ['cast-draft-profile', id, draft.brief.name],
    queryFn: () => api.castProfile(id),
    enabled: open,
    staleTime: 0,
    placeholderData: keepPreviousData,
    retry: (failures, e) => !isRefusal(e) && failures < 1,
  });
  const [work, setWork] = useState<Work>({ typed: null, unsent: false, base: null, unanswered: [], sending: false, failures: 0, refusal: null, overtaken: false, savedAt: 0 });
  const [previous, setPrevious] = useState(() => readPreviousProfile(id));
  // A lost reply is no proof a redraft replaced anything. Keep the previous backup
  // intact until the draft arrives, even if the queue acknowledgement never does.
  const awaitingDraft = useRef<string | null>(null);
  // The timers and answers below outlive the render that started them, so they read the latest from here.
  const now = useRef({ work, q });
  now.current.q = q;
  const update = (change: Partial<Work>) => { now.current.work = { ...now.current.work, ...change }; setWork(now.current.work); };
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const out = useRef<Promise<void>>();
  const lastSave = useRef<CastProfileSaved>();

  const isReadSince = ({ work: w, q: read }: typeof now.current) => read.dataUpdatedAt >= w.savedAt;
  /** What was typed stands until it is saved and a later read shows another text (another tab's, or a new draft). */
  const shownOf = ({ work: w, q: read }: typeof now.current) => (
    w.typed !== null && (w.unsent || !isReadSince({ work: w, q: read }) || isHeld(w.typed, read.data)) ? w.typed : textOf(read.data));

  /** Typed, and typed back to what the draft holds: there is nothing to save. Left as unsaved, it would go out
   *  over a text that another tab saves meanwhile. */
  const isTakenBack = (typed: string) => {
    const { work: w, q: read } = now.current;
    return !w.unanswered.length && !!read.data && isReadSince(now.current) && isHeld(typed, read.data);
  };

  const keep = (text: string) => { if (text.trim()) { writePreviousProfile(id, text); setPrevious(text); } };
  /** Another text has come in the place of the one on screen. What was typed here must not go over it later: it is kept
   *  as the previous text instead. */
  const stepAside = (overtaken: boolean) => {
    const { typed, unsent } = now.current.work;
    clearTimeout(timer.current);
    timer.current = undefined;
    // A prior successful save leaves typed in memory even after another tab's edit
    // is displayed. Only genuinely unsaved words supersede the backup of that edit.
    if (unsent && typed !== null) keep(typed);
    else if (!overtaken && awaitingDraft.current !== null) keep(awaitingDraft.current);
    awaitingDraft.current = null;
    update({ typed: null, unsent: false, unanswered: [], refusal: null, failures: 0, overtaken });
  };

  const put = async (markdown: string, leaving: boolean) => {
    const { base, unanswered } = now.current.work;
    update({ sending: true, refusal: null, unanswered: [...unanswered, markdown] });
    try {
      const saved = await api.saveCastProfile(id, { markdown, expect: base, pending: unanswered.at(-1) }, { keepalive: leaving });
      lastSave.current = saved;
      awaitingDraft.current = null;
      const { typed, unsent } = now.current.work;
      update({ sending: false, failures: 0, unsent: unsent && typed !== markdown, base: saved.textRev, unanswered: [], savedAt: Date.now() });
      qc.setQueryData(['cast-draft', id], { draft: saved.draft });
      void refreshCastQuery(qc, ['cast-draft-profile', id]);
      void qc.invalidateQueries({ queryKey: ['cast-drafts'] });
      // typed while that was on its way, and not waiting for the typing to rest
      if (timer.current === undefined) void send();
    } catch (e) {
      if (isRefusal(e)) {
        // A 409 is also how a busy draft answers, and a closed one. What the draft holds now tells them apart: over the
        // text this was typed into, or the one named as pending, it would have been taken.
        const held = e.status === 409 ? await api.castProfile(id).catch(() => null) : null;
        const isOurs = (text: string) => isHeld(text, held!);
        if (now.current.work.typed === null) {
          update({ sending: false }); // a draft has landed meanwhile, and they were set aside for that
        } else if (!held || held.source === 'recorded' || held.textRev === base || unanswered.slice(-1).some(isOurs)) {
          update({ sending: false, refusal: e, unanswered }); // it answers for itself, not for one that was lost before it
        } else if (unanswered.some(isOurs)) {
          update({ sending: false, base: held.textRev, unanswered: [] }); // an earlier one had arrived: these words go on from it
          void send();
        } else {
          update({ sending: false });
          stepAside(true);
          void refreshCastQuery(qc, ['cast-draft-profile', id]);
        }
        void qc.invalidateQueries({ queryKey: ['cast-draft', id] }); // a draft is being written, perhaps, or it is closed
      } else {
        const failures = now.current.work.failures + 1;
        update({ sending: false, failures });
        if (here.current && timer.current === undefined) timer.current = setTimeout(() => void send(), retryDelay(failures));
      }
    }
  };
  const send = (leaving = false): Promise<void> => {
    clearTimeout(timer.current);
    timer.current = undefined;
    const { typed, unsent, sending } = now.current.work;
    if (sending && !leaving) return out.current!; // what is being sent goes on to the rest by itself
    if (!unsent || typed === null || typed.length > PROFILE_EDIT_MAX) return Promise.resolve();
    if (isTakenBack(typed)) {
      update({ unsent: false, refusal: null });
      return Promise.resolve();
    }
    out.current = put(typed, leaving);
    return out.current;
  };
  const flush = () => { if (timer.current !== undefined) void send(); };
  const here = useLastWords((leaving) => { if (!leaving) flush(); else if (!now.current.work.refusal) void send(true); });

  const edit = (typed: string) => {
    const { work: w, q: read } = now.current;
    const isNew = !w.unsent && !w.unanswered.length; // typed into the text on screen, not on from words still on their way
    const base = isNew && isReadSince(now.current) ? read.data?.textRev ?? null : w.base;
    update({ typed, base, unsent: !isTakenBack(typed), refusal: null, failures: 0, overtaken: false });
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void send(), REST_MS);
  };

  // A draft that lands replaces the text, whoever asked for it.
  const landed = draft.profile.drafts.at(-1)?.n ?? 0;
  const seen = useRef(landed);
  useEffect(() => {
    if (seen.current === landed) return;
    seen.current = landed;
    stepAside(false);
  }, [landed]);

  const text = shownOf({ work, q });
  const { unsent, sending, failures, refusal, overtaken } = work;
  const tooLong = unsent && text.length > PROFILE_EDIT_MAX;
  const trouble = refusal ? `Couldn't save the profile — ${wordsOf(refusal)}`
    : tooLong ? `The profile is ${text.length} characters long and the limit is ${PROFILE_EDIT_MAX}: it is saved once it is shorter.`
      : failures && unsent ? "Couldn't save the profile — retrying."
        : overtaken ? 'The profile was changed in another tab while you were typing. That text is shown now, and yours is kept as the previous one.' : null;
  return {
    text,
    // Read, and not since in vain: after a failed read the text on screen may be an old one. With no file there is
    // nothing to read that could surprise anyone.
    known: unsent || (!!q.data && !q.isError && !q.failureCount) || (!draft.profile.file && !draft.profileVersion),
    edit,
    saved: !unsent && !sending,
    current: q.data && !q.isPlaceholderData && !q.error && q.fetchStatus === 'idle' && isReadSince({ work, q }) ? q.data : null,
    unread: q.fetchStatus === 'idle' ? q.error : null,
    readAgain: () => void q.refetch(),
    status: trouble && !overtaken ? "Couldn't save the profile." : unsent || sending ? 'Saving…' : null,
    trouble,
    stuck: !!refusal || tooLong,
    saveAgain: refusal ? () => void send() : undefined,
    flush,
    settle: async () => {
      // Capture what the click reviewed, before waiting. A stream update or a read during the
      // wait cannot authorize an LLM request over somebody else's text.
      const reviewed = { updatedAt: draft.updatedAt, textRev: isReadSince({ work, q }) ? q.data?.textRev ?? null : work.base };
      const before = lastSave.current;
      await out.current;
      await send();
      const after = now.current.work;
      if (after.unsent || after.sending || (!work.overtaken && after.overtaken)) return 'unsaved';
      const saved = lastSave.current;
      if (!saved || saved === before) return reviewed;
      // A PUT can have saved our words onto a draft with a different description. Its newer
      // revision then covers changes we never reviewed. Keep the save but cancel the ask.
      const { name, description, look, style } = saved.draft.brief;
      const brief = draft.brief;
      if (name !== brief.name || description !== brief.description || look !== brief.look || style !== brief.style) return 'changed';
      return { updatedAt: saved.draft.updatedAt, textRev: saved.textRev };
    },
    setAside: (outcome) => {
      // On a replay, the profile GET may already show the result while the
      // draft GET still shows the previous job. Only the first click saw the
      // text that was actually replaced. A stream may have backed it up already.
      if (outcome === 'replayed') {
        if (awaitingDraft.current !== null) keep(awaitingDraft.current);
        awaitingDraft.current = null;
        return;
      }
      awaitingDraft.current = outcome === 'unconfirmed' && seen.current === landed ? text : null;
      if (awaitingDraft.current === null) keep(text);
    },
    previous: previous !== null && previous !== text ? previous : null,
    restore: () => {
      const back = previous;
      if (back === null) return;
      keep(shownOf(now.current));
      edit(back);
    },
  };
}
