// The autosave of a draft's words with a second tab on the same draft, and with answers that get lost. (What it
// sends when nothing goes wrong, and when, is in DescribeStep.test.tsx.) Judged by what left the browser, what
// the server ends up with, and what the boxes show.
//
// SPEC (A3, finding 6):
//   · typed and typed back, a field is as untouched: another tab's change of it is shown, nothing is "Saving…",
//     and the next save is of the other field alone
//   · unless a PATCH that carried it is under way, or was never answered: it may have landed, so what was typed
//     back is sent
//   · a refusal of something that was taken back meanwhile stands in nobody's way
//   · whatever can be sent goes by itself — also a name that was taken when it was typed, and is not any more
//   · when the document goes (a reload, a closed tab) nothing waits for the typing to rest, or for a save that is out:
//     what is not confirmed leaves at once, in a request that outlives the page
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CastDraft, PatchCastDraftBody } from '../../../../../shared/api-types';
import { api } from '../../../api/client';
import { gate, recordRequests, refusal, requestsTo, type SeenRequest } from '../../../test/cast';
import { focusedOnStep, rail, renderCreator } from '../../../test/creator';
import { CAST_DRAFT_ID as D, makeCastDraft } from '../../../test/fixtures';
import { MockEventSource } from '../../../test/mock-event-source';
import { http, HttpResponse, server } from '../../../test/msw';
import { installStorage, PAID_CONFIRMED } from '../../../test/storage';

const PATH = `/cast/drafts/${D}`;
const DRAFT = `/api${PATH}`;
const WHO = makeCastDraft().brief.description;
const sleep = (ms: number) => act(() => new Promise((r) => { setTimeout(r, ms); }));
const who = () => screen.getByLabelText('Who are they?');
const looks = () => screen.getByLabelText(/how do they look/i);
const type = (box: HTMLElement, value: string) => fireEvent.change(box, { target: { value } });
const status = () => rail().querySelector('[role="status"]')!;
const patches = (seen: SeenRequest[]) => requestsTo(seen, 'PATCH', DRAFT).map((r) => r.json);
const description = (next: string, base = WHO) => ({ brief: { description: next }, expect: { brief: { description: base } } });

/** The draft as the server keeps it. `answer(n)` is what becomes of the n-th PATCH: it is kept, unless the answer is
 *  a refusal or the request never got there (`offline`); `elsewhere` is another tab's save, of which this one is told. */
async function open(step: 'describe' | 'save' = 'describe', answer: (n: number) => Promise<void | Response | 'offline'> = async () => {}, kind: CastDraft['kind'] = 'scratch') {
  const state = { draft: makeCastDraft({ kind, images: [], batches: [] }) };
  let revision = 0;
  let calls = 0;
  const change = (brief: Partial<CastDraft['brief']>) => {
    revision += 1;
    state.draft = { ...state.draft, brief: { ...state.draft.brief, ...brief }, updatedAt: `2026-12-12T11:00:${String(revision).padStart(2, '0')}.000Z` };
  };
  server.use(
    http.get('/api/cast/drafts/:id', () => HttpResponse.json({ draft: state.draft })),
    http.patch('/api/cast/drafts/:id', async ({ request }) => {
      const { brief, expect: before, pending } = (await request.json()) as PatchCastDraftBody;
      calls += 1;
      const said = await answer(calls);
      if (said === 'offline') return HttpResponse.error();
      for (const key of Object.keys(brief ?? {}) as (keyof NonNullable<PatchCastDraftBody['brief']>)[]) {
        if (before && ![before.brief?.[key], pending?.brief?.[key], brief?.[key]].includes(state.draft.brief[key])) {
          return refusal(409, 'the draft changed in another tab');
        }
      }
      if (!said || said.type === 'error' || said.status >= 500) change(brief ?? {}); // it landed, whatever became of the answer
      return said ?? HttpResponse.json({ draft: state.draft });
    }),
  );
  localStorage.setItem(`kva-cast-step:${D}`, step);
  const seen = recordRequests();
  const page = renderCreator(PATH);
  await focusedOnStep(step);
  const elsewhere = async (brief: Partial<CastDraft['brief']>) => {
    change(brief);
    const reads = requestsTo(seen, 'GET', DRAFT).length;
    act(() => { MockEventSource.emit(`${DRAFT}/events`, { type: 'draft', draftId: D, status: 'open', active: 0, updatedAt: state.draft.updatedAt }); });
    await waitFor(() => expect(requestsTo(seen, 'GET', DRAFT).length).toBeGreaterThan(reads));
    await sleep(50);
  };
  return { ...page, state, seen, elsewhere };
}

let restoreStorage: () => void;
beforeEach(() => { restoreStorage = installStorage(PAID_CONFIRMED); });
afterEach(() => restoreStorage());

const leave = () => act(() => { window.dispatchEvent(new Event('pagehide')); });

describe('autosave — the document goes', () => {
  const outlives = (seen: SeenRequest[]) => requestsTo(seen, 'PATCH', DRAFT).map((r) => r.keepalive);

  it('words typed a moment ago leave with it', async () => {
    const { state, seen } = await open();
    leave();
    await sleep(100);
    expect(patches(seen), 'nothing is waiting').toEqual([]);
    type(who(), 'A day-shift baker');
    leave();
    await waitFor(() => expect(state.draft.brief.description).toBe('A day-shift baker'), { timeout: 300 });
    await sleep(900);
    expect(patches(seen), 'once').toEqual([description('A day-shift baker')]);
    expect(outlives(seen)).toEqual([true]);
  });

  it('so do those whose save is out, with what was typed since: it may never get there', async () => {
    const { open: answer, opened } = gate();
    const { state, seen } = await open('describe', async (n) => { if (n === 1) await opened; });
    type(who(), 'A day-shift baker');
    await waitFor(() => expect(patches(seen)).toHaveLength(1), { timeout: 2000 });
    type(looks(), 'tall');
    leave();
    await waitFor(() => expect(state.draft.brief).toMatchObject({ description: 'A day-shift baker', look: 'tall' }), { timeout: 300 });
    expect(patches(seen)[1]).toMatchObject({ brief: { description: 'A day-shift baker', look: 'tall' }, expect: { brief: { description: WHO, look: '' } } });
    expect(outlives(seen)).toEqual([false, true]);
    answer();
  });

  it('but not what the server has refused', async () => {
    const { seen } = await open('describe', async () => refusal(409, 'a profile is being drafted'));
    type(who(), 'A day-shift baker');
    await screen.findByRole('button', { name: 'Save again' }, { timeout: 2000 });
    leave();
    await sleep(200);
    expect(patches(seen)).toHaveLength(1);
  });
});

describe('autosave — typed, and typed back within a moment', () => {
  const typedBack = async () => {
    const page = await open();
    type(who(), `${WHO}!`);
    type(who(), WHO);
    return page;
  };

  it('what another tab makes of that field is shown', async () => {
    const { elsewhere } = await typedBack();
    await elsewhere({ description: 'A day-shift baker' });
    expect(who()).toHaveValue('A day-shift baker');
  });

  it('nothing is being saved, and the page does not say so — nor when the field changes elsewhere', async () => {
    const { seen, elsewhere } = await typedBack();
    expect(status()).toHaveTextContent(/^Draft saved · /);
    await sleep(900); // past the rest after the last key
    await elsewhere({ description: 'A day-shift baker' });
    expect(status()).toHaveTextContent(/^Draft saved · /);
    expect(patches(seen)).toEqual([]);
  });

  it('the next save is of the other field alone', async () => {
    const { state, seen, elsewhere } = await typedBack();
    await elsewhere({ description: 'A day-shift baker' });
    type(looks(), 'tall');
    await waitFor(() => expect(patches(seen)).toHaveLength(1), { timeout: 2000 });
    expect(patches(seen)).toEqual([{ brief: { look: 'tall' }, expect: { brief: { look: '' } } }]);
    await waitFor(() => expect(state.draft.brief).toMatchObject({ description: 'A day-shift baker', look: 'tall' }));
  });

  it('the same when another tab saved the very words typed here, and then others', async () => {
    const { seen, elsewhere } = await open();
    type(who(), 'A day-shift baker');
    await elsewhere({ description: 'A day-shift baker' });
    await elsewhere({ description: 'A baker by day' });
    expect(who()).toHaveValue('A baker by day');
    await sleep(900);
    expect(patches(seen)).toEqual([]);
  });
});

describe('autosave — typed back when the first words may be on the draft', () => {
  it('while they are on their way: what was typed back follows them', async () => {
    const { open: release, opened } = gate();
    const { state, seen } = await open('describe', async (n) => { if (n === 1) await opened; });
    type(who(), 'A day-shift baker');
    await waitFor(() => expect(patches(seen)).toHaveLength(1), { timeout: 2000 });
    type(who(), WHO);
    await sleep(900);
    expect(patches(seen), 'one at a time').toHaveLength(1);
    release();
    await waitFor(() => expect(patches(seen)).toEqual([description('A day-shift baker'), description(WHO, 'A day-shift baker')]), { timeout: 2000 });
    await waitFor(() => expect(status()).toHaveTextContent(/^Draft saved · /));
    expect(state.draft.brief.description).toBe(WHO);
    expect(who()).toHaveValue(WHO);
  });

  it('when nobody answered for them: what was typed back is sent all the same, and stands', async () => {
    const { state, seen } = await open('describe', async (n) => (n === 1 ? HttpResponse.error() : undefined));
    type(who(), 'A day-shift baker');
    await waitFor(() => expect(state.draft.brief.description, 'it had landed').toBe('A day-shift baker'), { timeout: 2000 });
    await waitFor(() => expect(status()).toHaveTextContent("Couldn't save the draft — retrying."));
    type(who(), WHO);
    expect(status(), 'this page cannot know what the draft holds').not.toHaveTextContent(/^Draft saved/);
    await waitFor(() => expect(patches(seen).at(-1)).toEqual({ ...description(WHO), pending: { brief: { description: 'A day-shift baker' } } }), { timeout: 2000 });
    await waitFor(() => expect(status()).toHaveTextContent(/^Draft saved · /));
    expect(state.draft.brief.description).toBe(WHO);
    expect(who()).toHaveValue(WHO);
  });

  it('a refusal of what was typed back does not answer for the words before: it is said, and can be saved again', async () => {
    const { state, seen } = await open('describe', async (n) => (n === 1 ? HttpResponse.error() : n === 2 ? refusal(409, 'another command is using this draft') : undefined));
    type(who(), 'A day-shift baker');
    await waitFor(() => expect(state.draft.brief.description).toBe('A day-shift baker'), { timeout: 2000 });
    type(who(), WHO);
    const again = await screen.findByRole('button', { name: 'Save again' }, { timeout: 3000 });
    expect(who()).toHaveValue(WHO);
    fireEvent.click(again);
    await waitFor(() => expect(state.draft.brief.description).toBe(WHO));
    expect(patches(seen)).toHaveLength(3);
    await waitFor(() => expect(status()).toHaveTextContent(/^Draft saved · /));
    expect(who()).toHaveValue(WHO);
  });

  it('a refusal of them is no news any more', async () => {
    const { open: release, opened } = gate();
    const { seen } = await open('describe', async (n) => { if (n === 1) { await opened; return refusal(409, 'another command is using this draft'); } return undefined; });
    type(who(), 'A day-shift baker');
    await waitFor(() => expect(patches(seen)).toHaveLength(1), { timeout: 2000 });
    type(who(), WHO);
    release();
    await waitFor(() => expect(status()).toHaveTextContent(/^Draft saved · /));
    expect(screen.queryByText(/Couldn't save the draft/)).not.toBeInTheDocument();
    await sleep(900);
    expect(patches(seen), 'and there is nothing to send').toHaveLength(1);
  });
});

describe('autosave — more than one save went unanswered', () => {
  const disconnected = async () => {
    const page = await open('describe', async (n) => n === 1 ? HttpResponse.error() : n === 2 ? 'offline' : undefined);
    type(who(), 'A baker');
    leave();
    await waitFor(() => expect(status()).toHaveTextContent('retrying'));
    type(who(), 'A baker and singer');
    leave();
    await waitFor(() => expect(status()).toHaveTextContent('retrying'));
    expect(page.state.draft.brief.description).toBe('A baker');
    return page;
  };

  it('recovers when the first save landed but the second never arrived, including on pagehide', async () => {
    const { state, seen } = await disconnected();
    leave();
    await waitFor(() => expect(status()).toHaveTextContent(/^Draft saved/));
    expect(who()).toHaveValue('A baker and singer');
    expect(state.draft.brief.description).toBe('A baker and singer');
    expect(screen.queryByText(/another tab/i)).not.toBeInTheDocument();
    expect(patches(seen)).toEqual([
      description('A baker'),
      { ...description('A baker and singer'), pending: { brief: { description: 'A baker' } } },
      { ...description('A baker and singer'), pending: { brief: { description: 'A baker and singer' } } },
      description('A baker and singer', 'A baker'),
    ]);
    expect(requestsTo(seen, 'PATCH', DRAFT).at(-1)?.keepalive).toBe(true);
  });

  it('still gives way to a genuine change from another tab after both losses', async () => {
    const { state, seen, elsewhere } = await disconnected();
    await elsewhere({ description: 'A night watchman' });
    leave();
    await waitFor(() => expect(who()).toHaveValue('A night watchman'));
    expect(state.draft.brief.description).toBe('A night watchman');
    expect(screen.getByRole('alert')).toHaveTextContent(/another tab/i);
    expect(patches(seen)).toHaveLength(3);
  });
});

describe('autosave — another tab changed the words this edit was based on', () => {
  it('a malformed read after a 409 leaves the words and a working Save again button', async () => {
    const { state } = await open('describe', async (n) => n === 1 ? refusal(409, 'busy') : undefined);
    const read = vi.spyOn(api, 'castDraft').mockResolvedValueOnce(JSON.parse('null'));
    try {
      type(who(), 'A baker');
      leave();
      const again = await screen.findByRole('button', { name: 'Save again' });
      expect(who()).toHaveValue('A baker');
      fireEvent.click(again);
      await waitFor(() => expect(status()).toHaveTextContent(/^Draft saved/));
      expect(state.draft.brief.description).toBe('A baker');
    } finally {
      read.mockRestore();
    }
  });

  it('a lost answer and even a newer read cannot turn the scheduled retry into an overwrite', async () => {
    const { state, seen, elsewhere } = await open('describe', async (n) => n === 1 ? HttpResponse.error() : undefined);
    type(who(), 'A day-shift baker');
    await waitFor(() => expect(status()).toHaveTextContent('retrying'), { timeout: 2000 });
    expect(state.draft.brief.description).toBe('A day-shift baker'); // the first save landed
    await elsewhere({ description: 'A night watchman' });
    await waitFor(() => expect(who()).toHaveValue('A night watchman'), { timeout: 3500 });
    expect(state.draft.brief.description).toBe('A night watchman');
    expect(screen.getByRole('alert')).toHaveTextContent(/another tab/i);
    expect(status()).toHaveTextContent(/^Draft saved/);
    expect(patches(seen)).toHaveLength(2);
    expect(patches(seen)[1]).toEqual({ ...description('A day-shift baker'), pending: { brief: { description: 'A day-shift baker' } } });
    await sleep(250);
    expect(patches(seen)).toHaveLength(2);
  }, 8000);

  it('reads the current draft on a conflict, then saves only unrelated edits, even those typed during the write', async () => {
    const { open: release, opened } = gate();
    const { state, seen } = await open('describe', async (n) => { if (n === 1) await opened; });
    type(who(), 'A day-shift baker');
    type(looks(), 'Tall');
    await waitFor(() => expect(patches(seen)).toHaveLength(1), { timeout: 2000 });
    state.draft = makeCastDraft({ ...state.draft, brief: { ...state.draft.brief, description: 'Somebody else' }, updatedAt: '2026-12-12T10:30:00.000Z' });
    type(looks(), 'Tall and thin');
    release();
    await waitFor(() => expect(state.draft.brief.look).toBe('Tall and thin'), { timeout: 2300 });
    expect(patches(seen)[1]).toEqual({ brief: { look: 'Tall and thin' }, expect: { brief: { look: '' } } });
    expect(who()).toHaveValue('Somebody else');
    expect(state.draft.brief.description).toBe('Somebody else');
    expect(screen.queryByRole('button', { name: 'Save again' })).not.toBeInTheDocument();
    type(who(), 'A proofreader');
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    await waitFor(() => expect(patches(seen)[2]).toEqual(description('A proofreader', 'Somebody else')));
  }, 8000);

  it('pagehide uses the words on screen at the first edit, even if a newer version arrived during the debounce', async () => {
    const { state, seen, elsewhere } = await open();
    type(who(), 'A day-shift baker');
    await elsewhere({ description: 'Another person' });
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    await waitFor(() => expect(who()).toHaveValue('Another person'));
    expect(patches(seen)).toEqual([description('A day-shift baker')]);
    expect(state.draft.brief.description).toBe('Another person');
  });

  it('a later pagehide save wins over a delayed first success and leaves the newer version in the cache', async () => {
    const { open: release, opened } = gate();
    const { state, seen, client } = await open();
    let first = true;
    server.use(http.patch('/api/cast/drafts/:id', async ({ request }) => {
      const { brief } = await request.json() as PatchCastDraftBody;
      const delay = first;
      first = false;
      const updatedAt = delay ? '2026-12-12T10:30:00.000Z' : '2026-12-12T11:00:00.000Z';
      const next = { ...state.draft, brief: { ...state.draft.brief, ...brief }, updatedAt };
      state.draft = next;
      if (delay) await opened;
      return HttpResponse.json({ draft: next });
    }));
    type(who(), 'A day-shift baker');
    await waitFor(() => expect(state.draft.brief.description).toBe('A day-shift baker'), { timeout: 2000 });
    type(who(), 'A baker and singer');
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    await waitFor(() => expect(status()).toHaveTextContent(/^Draft saved/));
    release();
    await sleep(200);
    expect(who()).toHaveValue('A baker and singer');
    expect(client.getQueryData(['cast-draft', D])).toEqual({ draft: state.draft });
    expect(patches(seen)).toHaveLength(2);
  });
});

describe('autosave — a name that was kept back', () => {
  it('goes by itself once nobody in the cast has it', async () => {
    const cast = { characters: [{ slug: 'wren', name: 'Wren', description: '', refs: [], voice: null }], unassigned: { references: [], voices: [] } };
    server.use(http.get('/api/cast/characters', () => HttpResponse.json(cast)));
    const { seen, client } = await open('save');
    await waitFor(() => expect(client.getQueryData(['cast-characters'])).toBeDefined());
    type(screen.getByRole('textbox', { name: 'Name' }), 'Wren');
    expect(await screen.findByText('A character with this name already exists.')).toBeInTheDocument();
    await sleep(900);
    expect(patches(seen)).toEqual([]);

    cast.characters = []; // deleted in another tab
    await act(() => client.invalidateQueries({ queryKey: ['cast-characters'] }));
    await waitFor(() => expect(patches(seen)).toEqual([{ brief: { name: 'Wren' }, expect: { brief: { name: 'Bea' } } }]), { timeout: 500 });
    await waitFor(() => expect(status()).toHaveTextContent(/^Draft saved · /));
  });
});

it('upload notes are optional and clearing one autosaves the empty value', async () => {
  const { state, seen } = await open('describe', undefined, 'upload');
  type(who(), '');
  leave();
  await waitFor(() => expect(patches(seen)).toEqual([description('')]));
  expect(state.draft.brief.description).toBe('');
});
