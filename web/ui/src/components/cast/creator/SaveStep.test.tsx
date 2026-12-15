// The Save step inside its page, judged by what leaves the browser and where the person ends up. (The first
// claims about the save are in pages/CastCreator.save.test.tsx; here is everything it waits for, everything
// that stands in its way, and every way its answer can go wrong.)
//
// SPEC (A3-7, ux-spec §3.5, HANDOVER §3 "Save"):
//   · POST …/commit {expect} carries exactly what this page shows: the stored name, the look, the views in
//     their order, the descriptions of those images that have one, and the revision of the profile text
//   · nothing is sent while something on screen is still on its way to the draft or from it: a name, the last
//     words of the profile, a view about to join the set — and the blank profile is another one after a rename
//   · one click is one POST. Saved: the cast and the drafts are read again, this browser forgets the draft,
//     and the character's page opens in its place — once the cast has them in it — with no toast
//   · refused: the draft and the profile are read again, the server's words are shown, and only a new click
//     sends another. An answer that got lost is looked up, never sent again by itself
//   · what is missing is listed, and the button is off. A save that stopped half way can be finished
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CastBatch, CastBatchKind, CastCommitExpect, CastDraft, CastImage, CastProfileView, CastSelectionBody, PatchCastDraftBody } from '../../../../../shared/api-types';
import { changesIn, gate, ordersIn, recordRequests, refusal, requestsTo, type SeenRequest } from '../../../test/cast';
import { arrivedAt, cameBy, focusedOnStep, here, railButton, renderCreator, stepButton, stepHeading } from '../../../test/creator';
import { CAST_DRAFT_ID as D, makeCastBatch, makeCastDraft, makeCastImage, makeCastProfile } from '../../../test/fixtures';
import { MockEventSource } from '../../../test/mock-event-source';
import { http, HttpResponse, server } from '../../../test/msw';
import { installStorage, PAID_CONFIRMED } from '../../../test/storage';

const PATH = `/cast/drafts/${D}`;
const DRAFT = `/api${PATH}`;
const sleep = (ms: number) => act(() => new Promise((r) => { setTimeout(r, ms); }));
const view = (id: string, v: NonNullable<CastImage['view']>, over: Partial<CastImage> = {}) => makeCastImage({ id, batchId: 'b002', role: 'view', view: v, parentId: 'i002', ...over });
const LOOKS = [makeCastImage({ id: 'i001' }), makeCastImage({ id: 'i002' })];
const VIEWS = [view('i005', 'three-quarter'), view('i006', 'profile'), view('i007', 'full-body')];
const viewsBatch = (over: Partial<CastBatch> = {}) => makeCastBatch({ id: 'b002', kind: 'views', imageIds: ['i005', 'i006', 'i007'], parentId: 'i002', ...over });
const complete = (over: Partial<CastDraft> = {}): CastDraft => makeCastDraft({
  images: [...LOOKS, ...VIEWS],
  batches: [makeCastBatch(), viewsBatch()],
  selection: { hero: 'i002', views: ['i007', 'i005', 'i006'], descriptions: {} }, // as the person left it, not as they were drawn
  ...over,
});
/** A revision for a text, as the server's sha256 is: another text, another revision. */
const revOf = (text: string) => [...text].reduce((h, c) => (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0, 7).toString(16).padStart(8, '0').repeat(8);
const SAVED = { slug: 'bea', files: [], profile: 'bea.md', mode: 'create' as const };

/** The server's side: a draft that is kept, a profile whose revision follows its text (and, while it is the
 *  blank template, the name), and the save. */
function serve(draft: CastDraft = complete(), commit: (n: number, expect: CastCommitExpect) => Response | Promise<Response> = () => HttpResponse.json(SAVED, { status: 201 })) {
  const state = { draft, edited: null as string | null };
  let revision = 0;
  let commits = 0;
  const change = (next: Partial<CastDraft>) => {
    revision += 1;
    state.draft = { ...state.draft, ...next, updatedAt: `2026-12-12T12:00:${String(revision).padStart(2, '0')}.000Z` };
    return HttpResponse.json({ draft: state.draft });
  };
  const profile = (): CastProfileView => {
    const blank = makeCastProfile().text!.replaceAll('Bea', state.draft.brief.name);
    const text = state.edited ?? blank;
    return makeCastProfile({ ...(state.edited === null ? {} : { state: 'edited', source: 'profile/edited.md', file: 'profile/edited.md' }), text, rev: revOf(text) });
  };
  server.use(
    http.get('/api/cast/drafts/:id', () => HttpResponse.json({ draft: state.draft })),
    http.get('/api/cast/drafts/:id/profile', () => HttpResponse.json(profile())),
    http.put('/api/cast/drafts/:id/profile', async ({ request }) => {
      state.edited = ((await request.json()) as { markdown: string }).markdown;
      return change({ profile: { ...state.draft.profile, state: 'edited', file: 'profile/edited.md' } });
    }),
    http.put('/api/cast/drafts/:id/selection', async ({ request }) => change({ selection: { descriptions: {}, ...((await request.json()) as CastSelectionBody) } })),
    http.patch('/api/cast/drafts/:id', async ({ request }) => {
      const { brief } = (await request.json()) as PatchCastDraftBody;
      return change({ brief: { ...state.draft.brief, ...brief, ...(brief?.name ? { name: brief.name.trim() } : {}) } });
    }),
    http.post('/api/cast/drafts/:id/commit', async ({ request }) => {
      commits += 1;
      return commit(commits, ((await request.json()) as { expect: CastCommitExpect }).expect);
    }),
  );
  return { state, change, rev: () => profile().rev };
}
async function openStep(step: 'save' | 'profile' = 'save') {
  localStorage.setItem(`kva-cast-step:${D}`, step);
  const page = renderCreator(PATH);
  await focusedOnStep(step);
  return page;
}
const save = () => railButton(/^save character\b/i);
const ready = () => waitFor(() => expect(save()).toBeEnabled(), { timeout: 3000 });
const named = () => screen.getByRole('textbox', { name: 'Name' });
const commits = (seen: SeenRequest[]) => requestsTo(seen, 'POST', `${DRAFT}/commit`).map((r) => (r.json as { expect: CastCommitExpect }).expect);
const reads = (seen: SeenRequest[], path: string) => requestsTo(seen, 'GET', path).length;
const missing = () => within(screen.getByRole('list', { name: 'Before you can save' })).getAllByRole('listitem').map((li) => li.textContent);

let restoreStorage: () => void;
beforeEach(() => { restoreStorage = installStorage(PAID_CONFIRMED); sessionStorage.clear(); });
afterEach(() => restoreStorage());

describe('Save — what it sends', () => {
  it('exactly what is on this page, once, and then the character is open in its place', async () => {
    const seen = recordRequests();
    const { rev } = serve(complete({
      selection: { hero: 'i002', views: ['i007', 'i005', 'i006'], descriptions: { i002: 'front, smiling', i005: '', i006: 'side on', i001: 'a look that was not chosen' } },
    }));
    localStorage.setItem(`kva-cast-unanswered:${D}`, '{"tok-12345678":"q"}');
    const { client } = await openStep();
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    await ready();
    expect(changesIn(seen), 'nothing leaves before the click').toEqual([]);
    const button = save();
    act(() => { button.click(); button.click(); }); // with no time for the page to show the first
    await arrivedAt('/cast/bea?welcome=1');
    expect(cameBy(), 'Back does not lead into a draft that is done with').toBe('REPLACE');
    expect(commits(seen)).toEqual([{ name: 'Bea', hero: 'i002', views: ['i007', 'i005', 'i006'], descriptions: { i002: 'front, smiling', i006: 'side on' }, profile: rev() }]);
    expect(changesIn(seen)).toHaveLength(1);
    expect(ordersIn(seen)).toEqual([]);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText(/saved/i), 'no toast').not.toBeInTheDocument();
    const read = invalidate.mock.calls.map((c) => c[0]?.queryKey?.[0]);
    expect(read).toEqual(expect.arrayContaining(['cast-characters', 'cast-drafts']));
    expect(Object.keys(PAID_CONFIRMED).concat('kva-cast-last-draft', `kva-cast-step:${D}`, `kva-cast-visit:${D}`, `kva-cast-unanswered:${D}`).map((k) => localStorage.getItem(k)), 'the draft is forgotten here, and nothing else').toEqual(['1', null, null, null, null]);
  });

  it('the cast is read again before their page opens, which would not find them in the old one', async () => {
    const { opened, open } = gate();
    serve(complete(), () => {
      server.use(http.get('/api/cast/characters', async () => { await opened; return HttpResponse.json({ characters: [{ slug: 'bea', name: 'Bea', description: '', refs: [], voice: null }], unassigned: { references: [], voices: [] } }); }));
      return HttpResponse.json(SAVED, { status: 201 });
    });
    const { client } = await openStep();
    await ready();
    await userEvent.click(save());
    await sleep(100);
    expect(here(), 'not yet').toBe(PATH);
    expect(save()).toBeDisabled();
    open();
    await arrivedAt('/cast/bea?welcome=1');
    expect(client.getQueryData<{ characters: { slug: string }[] }>(['cast-characters'])!.characters.map((c) => c.slug)).toEqual(['bea']);
  });

  it('a new name is on the draft, and the blank profile that names them read again, before anything can be sent', async () => {
    const seen = recordRequests();
    const { rev } = serve();
    await openStep();
    await ready();
    const old = rev();
    await userEvent.clear(named());
    await userEvent.type(named(), 'Old Keeper ');
    expect(save(), 'not saved yet').toBeDisabled();
    expect(screen.getByText('old-keeper-01.png · front')).toBeInTheDocument();
    await ready();
    await userEvent.click(save());
    await waitFor(() => expect(commits(seen)).toHaveLength(1));
    expect(commits(seen)[0]).toMatchObject({ name: 'Old Keeper', profile: rev() });
    expect(rev()).not.toBe(old);
    const order = seen.map((r) => `${r.method} ${r.path}`);
    expect(order.indexOf(`PATCH ${DRAFT}`)).toBeLessThan(order.lastIndexOf(`GET ${DRAFT}/profile`));
    expect(order.lastIndexOf(`GET ${DRAFT}/profile`)).toBeLessThan(order.indexOf(`POST ${DRAFT}/commit`));
  });

  it('the last words of the profile are saved, and their revision read, first', async () => {
    const seen = recordRequests();
    const { state, change, rev } = serve();
    const { opened, open } = gate();
    server.use(http.put('/api/cast/drafts/:id/profile', async ({ request }) => {
      const { markdown } = (await request.json()) as { markdown: string };
      await opened;
      state.edited = markdown;
      return change({ profile: { ...state.draft.profile, state: 'edited', file: 'profile/edited.md' } });
    }));
    await openStep('profile');
    const box = await screen.findByRole('textbox', { name: 'Profile text' });
    fireEvent.change(box, { target: { value: '# Bea\n\nShe hums.' } });
    await userEvent.click(railButton(/next: save/i));
    await focusedOnStep('save');
    await waitFor(() => expect(requestsTo(seen, 'PUT', `${DRAFT}/profile`)).toHaveLength(1), { timeout: 500 });
    await sleep(200);
    expect(save()).toBeDisabled();
    fireEvent.click(save());
    open();
    await ready();
    expect(screen.getByText('She hums.')).toBeInTheDocument();
    await userEvent.click(save());
    await waitFor(() => expect(commits(seen)).toHaveLength(1));
    expect(commits(seen)[0]!.profile).toBe(revOf('# Bea\n\nShe hums.'));
    expect(rev()).toBe(revOf('# Bea\n\nShe hums.'));
    expect(changesIn(seen).map((r) => r.method)).toEqual(['PUT', 'POST']);
  });

  it('a finished view joins the set before the set is saved', async () => {
    const seen = recordRequests();
    const { opened, open } = gate();
    const { change } = serve(complete({ selection: { hero: 'i002', views: ['i005', 'i006'], descriptions: {} } }));
    server.use(http.put('/api/cast/drafts/:id/selection', async ({ request }) => { await opened; return change({ selection: { descriptions: {}, ...((await request.json()) as CastSelectionBody) } }); }));
    await openStep();
    await waitFor(() => expect(requestsTo(seen, 'PUT', `${DRAFT}/selection`)).toHaveLength(1));
    await sleep(200);
    expect(save()).toBeDisabled();
    fireEvent.click(save());
    open();
    await ready();
    await userEvent.click(save());
    await waitFor(() => expect(commits(seen).map((e) => e.views)).toEqual([['i005', 'i006', 'i007']]));
  });
});

describe('Save — with the draft open in another tab', () => {
  const notes = (out: string) => JSON.stringify({ added: [], settled: { profile: { hero: 'i002', upTo: out, out: true } } });

  it('a view taken out there does not keep this one waiting for it', async () => {
    const seen = recordRequests();
    const { change } = serve();
    await openStep();
    await ready();
    localStorage.setItem(`kva-cast-slots:${D}`, notes('i006')); // the other tab notes why first …
    change({ selection: { hero: 'i002', views: ['i007', 'i005'], descriptions: {} } }); // … then changes the draft
    act(() => { MockEventSource.emit(`${DRAFT}/events`, { type: 'draft', draftId: D, status: 'open', active: 0, updatedAt: 'now' }); });
    await waitFor(() => expect(within(screen.getByRole('list', { name: 'Files a save writes' })).getAllByRole('listitem')).toHaveLength(3));
    await ready();
    await userEvent.click(save());
    await arrivedAt('/cast/bea?welcome=1');
    expect(commits(seen).map((e) => e.views)).toEqual([['i007', 'i005']]);
    expect(requestsTo(seen, 'PUT', `${DRAFT}/selection`), 'and it was not put back').toEqual([]);
  });

  it('nor does one that was never in the set: only the note of it changes', async () => {
    serve(complete({ selection: { hero: 'i002', views: ['i007', 'i005'], descriptions: {} } }));
    const { opened, open } = gate();
    server.use(http.put('/api/cast/drafts/:id/selection', async () => { await opened; return refusal(409, 'another command holds this draft'); }));
    await openStep();
    await sleep(100);
    expect(save(), 'a finished view is about to join the set').toBeDisabled();
    localStorage.setItem(`kva-cast-slots:${D}`, notes('i006'));
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: `kva-cast-slots:${D}` })); });
    await ready();
    open();
  });
});

describe('Save — when the answer is not a yes', () => {
  it('a 409 reads the draft and the profile again, says why, and waits for a new click', async () => {
    const seen = recordRequests();
    const { state, change, rev } = serve(complete(), (n) => (n === 1 ? refusal(409, 'the selection changed since this page showed it — nothing was saved', 'reload it, check the set, and save again') : HttpResponse.json(SAVED, { status: 201 })));
    await openStep();
    await ready();
    const before = [reads(seen, DRAFT), reads(seen, `${DRAFT}/profile`)];
    state.edited = '# Bea\n\nWritten in another tab.';
    change({ selection: { hero: 'i001', views: ['i005'], descriptions: {} } });
    await userEvent.click(save());
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't save Bea — the selection changed since this page showed it — nothing was saved — reload it, check the set, and save again. Check what is shown here now, then save again.");
    expect(reads(seen, DRAFT)).toBeGreaterThan(before[0]!);
    expect(reads(seen, `${DRAFT}/profile`)).toBeGreaterThan(before[1]!);
    expect(screen.getByText('Written in another tab.')).toBeInTheDocument();
    await sleep(500);
    expect(commits(seen), 'nothing is sent again by itself').toHaveLength(1);
    expect(here()).toBe(PATH);
    expect(localStorage.getItem('kva-cast-last-draft'), 'nothing is forgotten').toBe(D);

    await ready();
    await userEvent.click(save());
    await arrivedAt('/cast/bea?welcome=1');
    expect(commits(seen)[1]).toMatchObject({ hero: 'i001', profile: rev() });
  });

  it('a name someone else has by now is said at the name, too', async () => {
    serve(complete(), () => {
      server.use(http.get('/api/cast/characters', () => HttpResponse.json({ characters: [{ slug: 'bea', name: 'Bea', description: '', refs: [], voice: null }], unassigned: { references: [], voices: [] } })));
      return refusal(409, 'cannot save Bea: a character profile bea.md already exists', 'rename the character');
    });
    await openStep();
    await ready();
    await userEvent.click(save());
    expect(await screen.findByText('A character with this name already exists.')).toBeInTheDocument();
    expect(await screen.findByRole('alert')).toHaveTextContent('a character profile bea.md already exists');
    expect(save()).toBeDisabled();
  });

  it('a lost answer to a save that was made opens the character all the same', async () => {
    const seen = recordRequests();
    const { change } = serve(complete(), () => { change({ status: 'committed', commit: { slug: 'bea', mode: 'create' } }); return refusal(502, 'bad gateway'); });
    await openStep();
    await ready();
    await userEvent.click(save());
    await arrivedAt('/cast/bea?welcome=1');
    expect(commits(seen)).toHaveLength(1);
  });

  it('one that may not have been is said, and not sent again', async () => {
    const seen = recordRequests();
    serve(complete(), (n) => (n === 1 ? HttpResponse.error() : HttpResponse.json(SAVED)));
    await openStep();
    await ready();
    await userEvent.click(save());
    expect(await screen.findByRole('alert')).toHaveTextContent(/^Couldn't save Bea — no clear answer came back \(.+\)\. Save again: what was written already is not written twice\.$/);
    await sleep(500);
    expect(commits(seen)).toHaveLength(1);
    await ready();
    await userEvent.click(save());
    await arrivedAt('/cast/bea?welcome=1');
  });

  it('someone who has left meanwhile is not fetched back, and the draft is still forgotten', async () => {
    const { opened, open } = gate();
    serve(complete(), async () => { await opened; return HttpResponse.json(SAVED, { status: 201 }); });
    await openStep();
    await ready();
    await userEvent.click(save());
    await userEvent.click(screen.getByRole('button', { name: 'Cast' }));
    await arrivedAt('/cast');
    open();
    await waitFor(() => expect(localStorage.getItem('kva-cast-last-draft')).toBeNull());
    await sleep(100);
    expect(here()).toBe('/cast');
  });
});

describe('Save — what it shows', () => {
  it('every file it writes, in the order of the set, and what it has cost', async () => {
    serve(complete({ brief: { name: 'Old Keeper', description: 'd', look: '', style: 'anime' } }));
    await openStep();
    const files = within(screen.getByRole('list', { name: 'Files a save writes' })).getAllByRole('listitem');
    expect(files.map((li) => li.textContent)).toEqual(['old-keeper-01.png · front', 'old-keeper-02.png · full body', 'old-keeper-03.png · three-quarter', 'old-keeper-04.png · profile']);
    expect(files.map((li) => within(li).getByRole('img').getAttribute('src')), 'the addresses the server gave').toEqual(['i002', 'i007', 'i005', 'i006'].map((id) => makeCastImage({ id }).url));
    const facts = [...document.querySelectorAll('main dl > div, dl.divide-y > div')].map((row) => row.textContent);
    expect(facts.find((f) => f?.startsWith('Style'))).toBe('StyleAnime remembered for new views');
    expect(facts.find((f) => f?.startsWith('Spent so far'))).toBe('Spent so far≈ $0.26');
    expect(await screen.findByText('Nothing written yet — a blank profile is saved, to be filled in later.')).toBeInTheDocument();
    expect(screen.getByText('A local file write — nothing is charged.')).toBeInTheDocument();
    expect(screen.getByText('The canonical name agents use in prompts and voice binding.')).toBeInTheDocument();
  });

  it('a profile that calls them something else, and the way to it', async () => {
    const { state } = serve(complete({ profile: { ...makeCastDraft().profile, state: 'edited', file: 'profile/edited.md' } }));
    state.edited = '# Bo\n\nBo hums.';
    await openStep();
    expect(await screen.findByText('Bo hums.')).toBeInTheDocument();
    expect(screen.getByText('The profile still says “Bo” in 2 places.')).toBeInTheDocument();
    await ready(); // a warning, not a blocker
    await userEvent.click(screen.getByRole('button', { name: 'Edit the profile' }));
    await focusedOnStep('profile');
  });
});

describe('Save — what stands in its way', () => {
  const drawing = { status: 'submitted' as const, url: null };
  const other = (kind: CastBatchKind) => complete({ batches: [makeCastBatch(), viewsBatch(), makeCastBatch({ id: 'b003', kind, state: 'running', imageIds: [] })] });
  it.each<[string, CastDraft, string]>([
    ['no name', complete({ brief: { ...makeCastDraft().brief, name: '' } }), 'Give them a name first.'],
    ['no look', makeCastDraft(), 'Choose a look first.'],
    ['two views on their way', complete({
      images: [...LOOKS, VIEWS[0]!, { ...VIEWS[1]!, ...drawing }, { ...VIEWS[2]!, ...drawing }], batches: [makeCastBatch(), viewsBatch({ state: 'running' })], selection: { hero: 'i002', views: ['i005'], descriptions: {} },
    }), '2 views are still generating — wait, or cancel on the Views step.'],
    ['one view on its way', complete({
      images: [...LOOKS, view('i005', 'three-quarter', { status: 'pending', url: null })], batches: [makeCastBatch(), viewsBatch({ state: 'queued', imageIds: ['i005'] })], selection: { hero: 'i002', views: [], descriptions: {} },
    }), '1 view is still generating — wait, or cancel on the Views step.'],
    ['more looks', other('more'), 'Looks are still generating — wait, or cancel on the Look step.'],
    ['a check', other('retrieve'), 'Still checking for finished images — wait for that to end.'],
    ['a profile draft', complete({ profile: { ...makeCastDraft().profile, state: 'running', jobId: `cast:${D}/p1` } }), 'The profile is still being drafted — wait for it to land.'],
    ['a draft that was put away', complete({ status: 'discarded' }), 'This draft was put away — it can no longer be saved.'],
  ])('%s', async (_what, draft, said) => {
    const seen = recordRequests();
    serve(draft);
    await openStep();
    expect(missing()).toEqual([said]);
    await sleep(200);
    expect(save()).toBeDisabled();
    expect(save()).toHaveAccessibleDescription('Not ready to save — this step says what is missing.');
    fireEvent.click(save());
    await sleep(50);
    expect(commits(seen)).toEqual([]);
  });

  it('words of the profile that the server would not take', async () => {
    const seen = recordRequests();
    serve();
    server.use(http.put('/api/cast/drafts/:id/profile', () => refusal(409, 'another command holds this draft')));
    await openStep('profile');
    fireEvent.change(await screen.findByRole('textbox', { name: 'Profile text' }), { target: { value: 'Mine.' } });
    await userEvent.click(stepButton('Save'));
    await waitFor(() => expect(missing()).toEqual(['Your last change to the profile is not saved — see the Profile step.']));
    expect(save()).toBeDisabled();
    expect(commits(seen)).toEqual([]);
  });

  it('a name the server would not take, until it does: saved now, they would go by the old one', async () => {
    const seen = recordRequests();
    serve();
    server.use(http.patch('/api/cast/drafts/:id', () => refusal(409, 'another command holds this draft', 'wait for it'), { once: true }));
    await openStep();
    await ready();
    await userEvent.type(named(), 'trix');
    await waitFor(() => expect(missing()).toEqual(['Your last change is not on the draft yet.']), { timeout: 3000 });
    expect(save()).toBeDisabled();
    expect(save()).toHaveAccessibleDescription('Not ready to save — this step says what is missing.');
    expect(commits(seen)).toEqual([]);
    await userEvent.click(screen.getByRole('button', { name: 'Save again' }));
    await ready();
    await userEvent.click(save());
    await waitFor(() => expect(commits(seen).map((e) => e.name)).toEqual(['Beatrix']));
  });

  it('a profile that cannot be read, until it can', async () => {
    serve();
    server.use(http.get('/api/cast/drafts/:id/profile', () => refusal(409, 'profile/edited.md is far past any profile'), { once: true }));
    await openStep();
    await waitFor(() => expect(missing()).toEqual(['The profile could not be read — profile/edited.md is far past any profile']));
    expect(save()).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Read it again' }));
    await ready();
  });

  it('a wrong name holds back every step that needs the draft to have it, and says so there', async () => {
    const seen = recordRequests();
    server.use(http.get('/api/cast/characters', () => HttpResponse.json({ characters: [{ slug: 'wren', name: 'Wren', description: '', refs: [], voice: null }], unassigned: { references: [], voices: [] } })));
    serve(complete({ selection: { hero: 'i002', views: [], descriptions: {} }, images: LOOKS, batches: [makeCastBatch()] }));
    await openStep();
    await userEvent.clear(named());
    await userEvent.type(named(), 'wren');
    expect(await screen.findByText('A character with this name already exists.')).toBeInTheDocument();
    expect(save()).toBeDisabled();
    await sleep(1000);
    expect(changesIn(seen), 'neither the name nor a part of it was stored').toEqual([]);
    await userEvent.click(stepButton('Views'));
    await focusedOnStep('views');
    expect(screen.getByRole('button', { name: /^generate 3 views/i })).toHaveAccessibleDescription('Fix the name first.');
    await userEvent.click(stepButton('Describe'));
    await focusedOnStep('describe');
    expect(screen.getByText('A character with this name already exists.')).toBeInTheDocument();
  });
});

describe('Save — a draft that is past it', () => {
  it('a save that stopped half way is finished under the name it began with, though that name is in the cast by now', async () => {
    const seen = recordRequests();
    server.use(http.get('/api/cast/characters', () => HttpResponse.json({ characters: [{ slug: 'bea', name: 'Bea', description: '', refs: [], voice: null }], unassigned: { references: [], voices: [] } })));
    serve(complete({ status: 'committing', commit: { slug: 'bea', mode: 'create' } }));
    server.use(http.get('/api/cast/drafts/:id/profile', () => HttpResponse.json(makeCastProfile({ source: 'recorded', text: '# Bea\n\nShe hums.', rev: 'c'.repeat(64) }))));
    await openStep();
    expect(named()).toHaveAttribute('readonly');
    expect(screen.getByText('An earlier save stopped half way. Saving again finishes it.')).toBeInTheDocument();
    await ready();
    expect(screen.queryByText('A character with this name already exists.')).not.toBeInTheDocument();
    await userEvent.click(save());
    await arrivedAt('/cast/bea?welcome=1');
    expect(commits(seen)).toEqual([expect.objectContaining({ name: 'Bea', profile: 'c'.repeat(64) })]);
  });

  it('one that was saved leads to the character and offers no second save', async () => {
    serve(complete({ status: 'committed', commit: { slug: 'bea', mode: 'create' } }));
    renderCreator(PATH);
    await stepHeading('views');
    await userEvent.click(stepButton('Save'));
    await focusedOnStep('save');
    expect(screen.queryByRole('button', { name: /^save character/i })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open Bea' })).toHaveAttribute('href', '/cast/bea');
  });

  it('before there is a draft it lists what is missing, and saves nothing', async () => {
    const seen = recordRequests();
    renderCreator('/cast/new');
    await stepHeading('describe');
    await userEvent.click(stepButton('Save'));
    await focusedOnStep('save');
    expect(missing()).toEqual(['Give them a name first.', 'Write a description first.', 'Choose a look first.']);
    expect(save()).toBeDisabled();
    expect(changesIn(seen)).toEqual([]);
  });
});
