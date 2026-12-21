// The save (ux-spec §3.5): a local file write that copies the chosen look and the views, under the
// character's name, out of the draft. It sends back everything this page shows of it — the name, the style, the
// images in order, their descriptions, the revision of the profile text — and the server writes nothing unless all
// of that is still so. Hence the two rules here: nothing can be saved while something on screen is still on
// its way to the draft, or from it; and a save that was refused reads it all again and waits for the person.
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import type { CastCommitExpect, CastDraft } from '../../../../../shared/api-types';
import { api } from '../../../api/client';
import { refreshCastQuery } from '../../../api/draft-query';
import { addedCount } from '../../../lib/cast-slots';
import { isPendingBatch, plural } from '../../../lib/cast-tiles';
import { NOT_SAVED } from './AutosaveTrouble';
import { messageOf, wordsOf } from './common';
import { isProfilePending } from './creator-steps';
import { forgetDraft, type CreatorBrief } from './creator-storage';
import { isRefusal } from './orders';
import type { DraftAutosave } from './useDraftAutosave';
import type { ProfileText } from './useProfileText';

export interface CharacterSave {
  save: () => void;
  saving: boolean;
  /** Something the save depends on is still being saved, or read. */
  settling: boolean;
  /** What the last try came to; nothing was (surely) saved. */
  problem: string | null;
}

/** What keeps a character from being saved, in words. Without a draft there is only the brief to go by. A
 *  wrong name is not among them: the name field says what is wrong with it. */
export function saveBlockers(draft: CastDraft | null, brief: CreatorBrief, { autosave, text }: { autosave?: DraftAutosave | null; text?: ProfileText } = {}): string[] {
  const out: string[] = [];
  if (draft?.status === 'discarded') return ['This draft was put away — it can no longer be saved.'];
  if (draft?.target && !addedCount(draft)) out.push('Choose at least one new view.');
  if (!brief.name.trim()) out.push('Give them a name first.');
  if ((!draft || draft.kind === 'scratch') && !brief.description.trim()) out.push('Write a description first.');
  if (!draft?.selection.hero) out.push('Choose a look first.');
  if (!draft) return out;

  // The server saves nothing while any batch is pending: what it draws may belong in the set.
  const pending = draft.batches.filter(isPendingBatch);
  const views = pending.filter((b) => b.kind === 'views');
  if (views.length) {
    const ids = new Set(views.flatMap((b) => b.imageIds));
    const coming = draft.images.filter((i) => ids.has(i.id) && (i.status === 'pending' || i.status === 'submitted')).length || 1;
    out.push(`${plural(coming, 'view')} ${coming === 1 ? 'is' : 'are'} still generating — wait, or cancel on the Views step.`);
  }
  if (pending.some((b) => b.kind !== 'views' && b.kind !== 'retrieve')) out.push('Looks are still generating — wait, or cancel on the Look step.');
  if (pending.some((b) => b.kind === 'retrieve')) out.push('Still checking for finished images — wait for that to end.');
  if (isProfilePending(draft.profile)) out.push('The profile is still being drafted — wait for it to land.');
  if (autosave?.refusal) out.push(NOT_SAVED);
  if (text?.stuck) out.push('Your last change to the profile is not saved — see the Profile step.');
  if (text?.unread) out.push(`The profile could not be read — ${text.unread.message}`);
  return out;
}

/** Everything of the save the person has in front of them, as the draft stores it. */
function expectOf({ brief, selection }: CastDraft, hero: string, rev: string | null): CastCommitExpect {
  const { views, descriptions } = selection;
  return {
    name: brief.name,
    style: brief.style,
    hero,
    views,
    descriptions: Object.fromEntries([hero, ...views].flatMap((id) => (descriptions[id] ? [[id, descriptions[id]]] : []))),
    profile: rev,
  };
}

export function useCharacterSave(draft: CastDraft, { open, autosave, text }: {
  /** The Save step is the one open. */
  open: boolean;
  autosave: DraftAutosave;
  text: ProfileText;
}): CharacterSave {
  const { id } = draft;
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const busy = useRef(false); // the guard itself: `saving` is only seen by the next render
  const here = useRef(true);
  useEffect(() => { here.current = true; return () => { here.current = false; }; }, []);
  useEffect(() => { if (!open) setProblem(null); }, [open]);

  const { hero } = draft.selection;
  const settled = autosave.saved && draft.updatedAt === autosave.updatedAt // (this page's copy of the draft follows a save a moment later)
    && (!!draft.target || (text.saved && !!text.current));

  const done = async (slug: string) => {
    void qc.invalidateQueries({ queryKey: ['cast-drafts'] });
    // Read again before going: the character's page looks them up in the cast, and this step has it as it was
    // before the save — they would be "no such character" until the answer came.
    await Promise.all([
      refreshCastQuery(qc, ['cast-characters']),
      refreshCastQuery(qc, ['cast-references']),
      refreshCastQuery(qc, ['cast-history', slug]),
    ]);
    forgetDraft(id);
    // In its place: there is nothing left to do in the draft. Someone who has gone elsewhere is not fetched back.
    if (here.current) navigate(draft.target ? `/cast/${slug}` : `/cast/${slug}?welcome=1`, { replace: true });
  };

  const save = async () => {
    if (busy.current || !settled || !hero || (!draft.target && !text.current)) return;
    if (draft.target && !addedCount(draft)) return;
    busy.current = true;
    setSaving(true);
    setProblem(null);
    try {
      await done((await api.commitCastDraft(id, expectOf(draft, hero, draft.target ? null : text.current!.rev))).slug);
    } catch (e) {
      // What is on screen may be old, whatever the reason given. The button waits until it is not.
      await Promise.all([
        qc.invalidateQueries({ queryKey: ['cast-draft', id] }),
        qc.invalidateQueries({ queryKey: ['cast-draft-profile', id] }),
        qc.invalidateQueries({ queryKey: ['cast-characters'] }), // the name may be someone's by now
      ]);
      const after = qc.getQueryData<{ draft: CastDraft }>(['cast-draft', id])?.draft;
      if (after?.status === 'committed' && after.commit) await done(after.commit.slug); // only the answer was lost
      else if (isRefusal(e)) setProblem(`${wordsOf(e)}. Check what is shown here now, then save again.`);
      else setProblem(`no clear answer came back (${messageOf(e)}). Save again: what was written already is not written twice.`);
    } finally {
      busy.current = false;
      setSaving(false);
    }
  };
  return { save: () => void save(), saving, settling: !settled, problem };
}
