// Asking the person's LLM for a profile (ux-spec §3.4). It costs LLM usage and no image money, so it has no
// price — and it is treated like a paid order all the same: one click is one request with a key of its own,
// nothing is ever sent again by itself, and an answer that got lost is asked for again with the SAME key,
// which the server never turns into a second LLM call.
import { useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { CastDraft, CastProfileExpect, CastProfileView } from '../../../../../shared/api-types';
import { api } from '../../../api/client';
import { refreshCastQuery } from '../../../api/draft-query';
import { newClientToken } from '../../../lib/client-token';
import { messageOf, wordsOf } from './common';
import { isProfilePending } from './creator-steps';
import { isRefusal } from './orders';
import type { ProfileText } from './useProfileText';

/** The original click survives an uncertain answer, including the revisions it approved. */
interface ProfileClick { token: string; expect: CastProfileExpect }
type Unasked = { problem: string } & (ProfileClick | { token: null; conflict?: boolean });

/** How a draft's profile stood when a problem came up. Once it has moved on, the problem is an old one. */
const standing = (profile: CastDraft['profile']) => JSON.stringify([profile.drafts.length, profile.error]);
/** A draft nobody has asked a profile for. */
export const UNTOUCHED = JSON.stringify([0, null]);

export type ProfileProblem = Unasked & { about: string; name: string };

/** One LLM call at most, for one click. Never repeats itself. */
export async function requestProfile(draftId: string, { token, expect }: ProfileClick): Promise<{ profile: CastDraft['profile'] } | Unasked> {
  try {
    const answer = await api.draftCastProfile(draftId, token, expect);
    if (!answer?.profile) throw new Error('the answer was cut off');
    return { profile: answer.profile };
  } catch (e) {
    if (isRefusal(e)) return { problem: wordsOf(e), token: null, conflict: e.status === 409 };
    return { problem: `No clear answer came back (${messageOf(e)}) — your LLM may have been asked already. Retry repeats the same request, which never asks it twice.`, token, expect };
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

  // A rename usually settles a refusal, but the rename itself can cause a conflict.
  const problem = last && !isProfilePending(profile) && last.about === standing(profile) && (last.token !== null || last.conflict || last.name === name) ? last : null;

  const ask = async () => {
    if (busy.current) return;
    busy.current = true;
    const retry = problem?.token ? problem : null;
    const about = { about: standing(profile), name };
    setAsking(true);
    setLast(null);
    try {
      // The new draft replaces the text, and the server refuses an edit while it is written.
      const reviewed = await text.settle();
      if (typeof reviewed === 'string') {
        const reason = reviewed === 'unsaved' ? 'Your last changes to the text are not saved, so your LLM was not asked.'
          : 'the brief changed while your text was being saved. Check the draft before asking your LLM again.';
        setLast(retry ?? { ...about, problem: reason, token: null, conflict: reviewed === 'changed' });
        return;
      }
      const click = retry ?? { token: newClientToken(), expect: reviewed };
      const answer = await requestProfile(id, click);
      const blocked = retry && 'problem' in answer && answer.token === null && answer.conflict;
      if ('problem' in answer) {
        if (answer.token && !retry) text.setAside('unconfirmed');
        setLast(blocked ? retry : { ...about, ...answer });
      } else {
        text.setAside(retry ? 'replayed' : 'queued');
        // The stream can deliver a finished profile before the queued response arrives.
        qc.setQueryData<{ draft: CastDraft }>(['cast-draft', id], (was) => (
          was?.draft.updatedAt === click.expect.updatedAt ? { draft: { ...was.draft, profile: answer.profile } } : was));
      }
      // Whatever came back, read it again before another click: a request nobody answered shows up here if it landed.
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['cast-draft', id] }),
        refreshCastQuery(qc, ['cast-draft-profile', id]),
      ]);
      if (blocked) {
        // A lock can refuse a Retry before the server looks up its token. Keep the original
        // click until we can see a different brief or text. An accepted job appears above.
        const read = qc.getQueryState<{ draft: CastDraft }>(['cast-draft', id]);
        const viewed = qc.getQueryState<CastProfileView>(['cast-draft-profile', id, draft.brief.name]);
        if (read?.status === 'success' && read.data && (read.data.draft.updatedAt !== click.expect.updatedAt
          || (viewed?.status === 'success' && viewed.data && viewed.data.textRev !== click.expect.textRev))) {
          setLast({ ...about, ...answer });
        }
      }
    } finally {
      busy.current = false;
      setAsking(false);
    }
  };
  return { ask: () => void ask(), asking, problem };
}
