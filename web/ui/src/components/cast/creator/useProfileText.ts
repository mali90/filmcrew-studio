// The profile's text: what a save would write now (GET …/profile), under whatever the person has typed since.
// It is theirs, so nothing on this page may lose it: typing is saved as one PUT once it rests (free, and it
// only ever says "this is the text now"), and a text that an LLM draft replaces stays at hand for the session.
//
// Held by the page, not by the step: the Save step sends back the revision of the text it shows, so it has to
// know whether the last words are saved, and read again. Like useDraftAutosave, a lost answer is sent again
// and a refusal is not.
import { useEffect, useRef, useState } from 'react';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import type { CastDraft, CastProfileView } from '../../../../../shared/api-types';
import { api, type ApiClientError } from '../../../api/client';
import { PROFILE_EDIT_MAX } from '../../../lib/cast-limits';
import { retryDelay, wordsOf } from './common';
import { readPreviousProfile, writePreviousProfile } from './creator-storage';
import { isRefusal } from './orders';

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
  /** The same, and wait for it: is everything typed on the draft? */
  settle: () => Promise<boolean>;
  /** Keep the text on screen at hand: a new draft is about to replace it. */
  setAside: () => void;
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
  /** Nobody has answered for the last PUT: it is under way, or its answer was lost. The draft may hold that text
   *  by now, whatever this page has read: typing the old one back does not bring it back. */
  unanswered: boolean;
  sending: boolean;
  failures: number;
  refusal: ApiClientError | null;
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
  const [work, setWork] = useState<Work>({ typed: null, unsent: false, unanswered: false, sending: false, failures: 0, refusal: null, savedAt: 0 });
  const [previous, setPrevious] = useState(() => readPreviousProfile(id));
  // The timers and answers below outlive the render that started them, so they read the latest from here.
  const now = useRef({ work, q });
  now.current.q = q;
  const update = (change: Partial<Work>) => { now.current.work = { ...now.current.work, ...change }; setWork(now.current.work); };
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const out = useRef<Promise<void>>();
  const here = useRef(true);

  const isReadSince = ({ work: w, q: read }: typeof now.current) => read.dataUpdatedAt >= w.savedAt;
  /** What was typed stands until it is saved and a later read shows another text (another tab's, or a new draft). */
  const shownOf = ({ work: w, q: read }: typeof now.current) => (
    w.typed !== null && (w.unsent || !isReadSince({ work: w, q: read }) || isHeld(w.typed, read.data)) ? w.typed : textOf(read.data));

  /** Typed, and typed back to what the draft holds: there is nothing to save. Left as unsaved, it would go out
   *  over a text that another tab saves meanwhile. */
  const isTakenBack = (typed: string) => {
    const { work: w, q: read } = now.current;
    return !w.unanswered && !!read.data && isReadSince(now.current) && isHeld(typed, read.data);
  };

  const put = async (markdown: string) => {
    const { unanswered } = now.current.work;
    update({ sending: true, refusal: null, unanswered: true });
    try {
      const saved = await api.saveCastProfile(id, markdown);
      const { typed, unsent } = now.current.work;
      update({ sending: false, failures: 0, unsent: unsent && typed !== markdown, unanswered: false, savedAt: Date.now() });
      qc.setQueryData(['cast-draft', id], saved);
      void qc.invalidateQueries({ queryKey: ['cast-draft-profile', id] });
      void qc.invalidateQueries({ queryKey: ['cast-drafts'] });
      // typed while that was on its way, and not waiting for the typing to rest
      if (timer.current === undefined) void send();
    } catch (e) {
      if (isRefusal(e)) {
        update({ sending: false, refusal: e, unanswered }); // it answers for itself, not for one that was lost before it
        void qc.invalidateQueries({ queryKey: ['cast-draft', id] }); // a draft is being written, perhaps, or it is closed
      } else {
        const failures = now.current.work.failures + 1;
        update({ sending: false, failures });
        if (here.current && timer.current === undefined) timer.current = setTimeout(() => void send(), retryDelay(failures));
      }
    }
  };
  const send = (): Promise<void> => {
    clearTimeout(timer.current);
    timer.current = undefined;
    const { typed, unsent, sending } = now.current.work;
    if (sending) return out.current!; // what is being sent goes on to the rest by itself
    if (!unsent || typed === null || typed.length > PROFILE_EDIT_MAX) return Promise.resolve();
    if (isTakenBack(typed)) {
      update({ unsent: false, refusal: null });
      return Promise.resolve();
    }
    out.current = put(typed);
    return out.current;
  };
  const flush = () => { if (timer.current !== undefined) void send(); };
  const leave = useRef(flush);
  leave.current = flush;
  useEffect(() => {
    here.current = true;
    return () => { here.current = false; leave.current(); }; // the last words go with the person, not with the page
  }, []);

  const edit = (typed: string) => {
    update({ typed, unsent: !isTakenBack(typed), refusal: null, failures: 0 });
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void send(), REST_MS);
  };
  const keep = (text: string) => { if (text.trim()) { writePreviousProfile(id, text); setPrevious(text); } };

  // A draft that lands replaces the text, whoever asked for it. What was typed here and could not be saved
  // meanwhile must not go over it later: it is kept as the previous text instead.
  const landed = draft.profile.drafts.at(-1)?.n ?? 0;
  const seen = useRef(landed);
  useEffect(() => {
    if (seen.current === landed) return;
    seen.current = landed;
    const { typed } = now.current.work;
    if (typed === null) return;
    clearTimeout(timer.current);
    timer.current = undefined;
    keep(typed);
    update({ typed: null, unsent: false, unanswered: false, refusal: null, failures: 0 });
  }, [landed]);

  const text = shownOf({ work, q });
  const { unsent, sending, failures, refusal } = work;
  const tooLong = unsent && text.length > PROFILE_EDIT_MAX;
  const trouble = refusal ? `Couldn't save the profile — ${wordsOf(refusal)}`
    : tooLong ? `The profile is ${text.length} characters long and the limit is ${PROFILE_EDIT_MAX}: it is saved once it is shorter.`
      : failures && unsent ? "Couldn't save the profile — retrying." : null;
  return {
    text,
    known: !!q.data || !draft.profile.file, // with no file there is nothing to read that could surprise anyone
    edit,
    saved: !unsent && !sending,
    current: q.data && !q.isPlaceholderData && !q.error && q.fetchStatus === 'idle' && isReadSince({ work, q }) ? q.data : null,
    unread: q.fetchStatus === 'idle' ? q.error : null,
    readAgain: () => void q.refetch(),
    status: trouble ? "Couldn't save the profile." : unsent || sending ? 'Saving…' : null,
    trouble,
    stuck: !!refusal || tooLong,
    saveAgain: refusal ? () => void send() : undefined,
    flush,
    settle: async () => {
      await out.current;
      await send();
      return !now.current.work.unsent;
    },
    setAside: () => keep(shownOf(now.current)),
    previous: previous !== null && previous !== text ? previous : null,
    restore: () => {
      const back = previous;
      if (back === null) return;
      keep(shownOf(now.current));
      edit(back);
    },
  };
}
