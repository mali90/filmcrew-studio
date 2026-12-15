// Asking the person's LLM for a profile (ux-spec §3.4). It costs LLM usage and no image money, so it has no
// price — and it is treated like a paid order all the same: one click is one request with a key of its own,
// nothing is ever sent again by itself, and an answer that got lost is asked for again with the SAME key,
// which the server never turns into a second LLM call.
import { useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { CastDraft } from '../../../../../shared/api-types';
import { api } from '../../../api/client';
import { newClientToken } from '../../../lib/client-token';
import { messageOf, wordsOf } from './common';
import { isProfilePending } from './creator-steps';
import { isRefusal } from './orders';
import type { ProfileText } from './useProfileText';

/** What came of a request that was not (surely) taken. */
interface Unasked {
  problem: string;
  /** Set when nobody knows whether it was: the key to ask again with. */
  token: string | null;
}

/** How a draft's profile stood when a problem came up. Once it has moved on, the problem is an old one. */
const standing = (profile: CastDraft['profile']) => JSON.stringify([profile.drafts.length, profile.error]);
/** A draft nobody has asked a profile for. */
export const UNTOUCHED = JSON.stringify([0, null]);

export interface ProfileProblem extends Unasked { about: string; name: string }

/** One LLM call at most, for one click. Never repeats itself. */
export async function requestProfile(draftId: string, token: string): Promise<{ profile: CastDraft['profile'] } | Unasked> {
  try {
    const answer = await api.draftCastProfile(draftId, token);
    if (!answer?.profile) throw new Error('the answer was cut off');
    return { profile: answer.profile };
  } catch (e) {
    if (isRefusal(e)) return { problem: wordsOf(e), token: null };
    return { problem: `No clear answer came back (${messageOf(e)}) — your LLM may have been asked already. Retry repeats the same request, which never asks it twice.`, token };
  }
}

export interface ProfileDraft {
  /** The click: a new request — or, after one nobody answered, the same one again. */
  ask: () => void;
  asking: boolean;
  /** What the last click came to, when it was not (surely) taken. */
  problem: ProfileProblem | null;
}

/** `landing` is what the click that created this draft had to say. */
export function useProfileDraft(draft: CastDraft, text: ProfileText, landing: ProfileProblem | null): ProfileDraft {
  const qc = useQueryClient();
  const { id, profile } = draft;
  const name = draft.brief.name.trim();
  const [asking, setAsking] = useState(false);
  const [last, setLast] = useState(landing);
  const busy = useRef(false); // the guard itself: `asking` is only seen by the next render

  // A refusal is also over once they are called something else: most are about the name.
  const problem = last && !isProfilePending(profile) && last.about === standing(profile) && (last.token || last.name === name) ? last : null;

  const ask = async () => {
    if (busy.current) return;
    busy.current = true;
    const token = problem?.token ?? newClientToken();
    const about = { about: standing(profile), name };
    setAsking(true);
    setLast(null);
    try {
      // The new draft replaces the text, and the server refuses an edit while it is written.
      if (!(await text.settle())) {
        setLast({ ...about, problem: 'Your last changes to the text are not saved, so your LLM was not asked.', token: null });
        return;
      }
      const answer = await requestProfile(id, token);
      if ('problem' in answer) {
        setLast({ ...about, ...answer });
      } else {
        text.setAside();
        qc.setQueryData<{ draft: CastDraft }>(['cast-draft', id], (was) => was && { draft: { ...was.draft, profile: answer.profile } });
      }
      // Whatever came back, read it again before another click: a request nobody answered shows up here if it landed.
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['cast-draft', id] }),
        qc.invalidateQueries({ queryKey: ['cast-draft-profile', id] }),
      ]);
    } finally {
      busy.current = false;
      setAsking(false);
    }
  };
  return { ask: () => void ask(), asking, problem };
}
