// Step 5 — the save: a local file write that copies paid images under the character's name. It sends
// back everything the person reviewed (POST …/commit `expect`), so a draft another tab changed is
// never saved as something this page did not show.
//
// SPEC (A3-7, ux-spec §3.5, HANDOVER §3 "Save"):
//   · 'Save character' ('A local file write — nothing is charged.') sends expect {name, hero, views in
//     order, descriptions, profile: the rev GET …/profile returned} — once, however often it is clicked —
//     and goes to /cast/<slug>?welcome=1 with no toast
//   · it shows what will be written: bea-01.png … in send order
//   · a 409 saves nothing: the page says why, reads the draft and the profile again, and sends nothing
//     until the person clicks again (with what it now shows)
//   · blockers: no chosen look ('Choose a look first.'), views still being drawn
//   · names: the engine's name rule, '“new” is reserved — try another name.', and no duplicate; a name
//     typed here is stored on the draft BEFORE the save that sends it
import { fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CastCommitExpect, CastDraft, PatchCastDraftBody } from '../../../shared/api-types';
import { http, HttpResponse, server } from '../test/msw';
import { CAST_DRAFT_ID as D, makeCastBatch, makeCastDraft, makeCastImage, makeCastProfile } from '../test/fixtures';
import { ordersIn, recordRequests, refusal, requestsTo } from '../test/cast';
import { textWith } from '../test/text';
import { PAID_CONFIRMED, installStorage } from '../test/storage';
import { arrivedAt, focusedOnStep, railButton, renderCreator } from '../test/creator';

const DRAFT = `/api/cast/drafts/${D}`;
const view = (id: string, v: 'three-quarter' | 'profile' | 'full-body') => makeCastImage({ id, batchId: 'b002', role: 'view', view: v, parentId: 'i002' });
const readyToSave = (over: Partial<CastDraft> = {}): CastDraft => makeCastDraft({
  images: [makeCastImage({ id: 'i001' }), makeCastImage({ id: 'i002' }), view('i005', 'three-quarter'), view('i006', 'profile'), view('i007', 'full-body')],
  batches: [makeCastBatch(), makeCastBatch({ id: 'b002', kind: 'views', imageIds: ['i005', 'i006', 'i007'], parentId: 'i002' })],
  selection: { hero: 'i002', views: ['i005', 'i006', 'i007'], descriptions: {} },
  ...over,
});
const SAVED = {
  slug: 'bea', files: ['i002', 'i005', 'i006', 'i007'].map((imageId, k) => ({ file: `bea-0${k + 1}.png`, imageId, view: null, sha256: 'a'.repeat(64) })),
  profile: 'bea.md', mode: 'create' as const,
};

/** The draft, its profile revision and the commit answer — the server side of this page. */
function open(draft = readyToSave(), commit: (n: number, expect: CastCommitExpect) => Response = () => HttpResponse.json(SAVED, { status: 201 })) {
  const state = { draft, rev: 'e'.repeat(64) };
  let commits = 0;
  server.use(
    http.get('/api/cast/drafts/:id', () => HttpResponse.json({ draft: state.draft })),
    http.get('/api/cast/drafts/:id/profile', () => HttpResponse.json(makeCastProfile({ rev: state.rev }))),
    http.patch('/api/cast/drafts/:id', async ({ request }) => {
      const { brief } = (await request.json()) as PatchCastDraftBody;
      state.draft = { ...state.draft, brief: { ...state.draft.brief, ...brief } };
      return HttpResponse.json({ draft: state.draft });
    }),
    http.post('/api/cast/drafts/:id/commit', async ({ request }) => {
      const { expect: wanted } = (await request.json()) as { expect: CastCommitExpect };
      commits += 1;
      return commit(commits, wanted);
    }),
  );
  localStorage.setItem(`kva-cast-step:${D}`, 'save');
  renderCreator(`/cast/drafts/${D}`);
  return focusedOnStep('save').then(() => state);
}
const commits = (seen: ReturnType<typeof recordRequests>) => requestsTo(seen, 'POST', `${DRAFT}/commit`).map((r) => (r.json as { expect: CastCommitExpect }).expect);
const save = () => railButton(/^save character\b/i);
const name = () => screen.getByRole('textbox', { name: /^name/i });

let restoreStorage: () => void;
beforeEach(() => { restoreStorage = installStorage(PAID_CONFIRMED); });
afterEach(() => restoreStorage());

describe('CastCreator — saving the character', () => {
  it('a truncated profile response on Save offers a fresh read and never commits the missing text', async () => {
    const seen = recordRequests();
    const draft = readyToSave();
    let broken = true;
    server.use(
      http.get('/api/cast/drafts/:id', () => HttpResponse.json({ draft })),
      http.get('/api/cast/drafts/:id/profile', () => broken ? new HttpResponse('{"text":', { status: 200 }) : HttpResponse.json(makeCastProfile())),
    );
    localStorage.setItem(`kva-cast-step:${D}`, 'save');
    renderCreator(`/cast/drafts/${D}`);
    await focusedOnStep('save');
    const retry = await screen.findByRole('button', { name: 'Read it again' }, { timeout: 4000 });
    expect(save()).toBeDisabled();
    expect(commits(seen)).toEqual([]);
    broken = false;
    await userEvent.click(retry);
    await waitFor(() => expect(save()).toBeEnabled());
    expect(commits(seen)).toEqual([]);
    expect(requestsTo(seen, 'GET', `${DRAFT}/profile`)).toHaveLength(3);
  });

  it('sends back exactly what was reviewed, once, then opens the character with a welcome and no toast', async () => {
    const seen = recordRequests();
    await open();
    for (const n of [1, 2, 3, 4]) expect(await screen.findByText(textWith(`bea-0${n}.png`))).toBeInTheDocument();
    expect(screen.getByText(textWith('A local file write — nothing is charged.'))).toBeInTheDocument();
    await waitFor(() => expect(save()).toBeEnabled());
    fireEvent.click(save());
    fireEvent.click(save());
    await arrivedAt('/cast/bea?welcome=1');
    expect(commits(seen)).toEqual([{ name: 'Bea', style: '3d-animated', hero: 'i002', views: ['i005', 'i006', 'i007'], descriptions: {}, profile: 'e'.repeat(64) }]);
    expect(ordersIn(seen)).toHaveLength(0);
    expect(screen.getByRole('heading', { name: 'character page bea' })).toBeInTheDocument();
    expect(screen.queryByText(textWith(/saved/i)), 'the character page narrates it, not a toast').not.toBeInTheDocument();
  });

  it('sends the descriptions the draft holds, for the saved images only', async () => {
    const seen = recordRequests();
    await open(readyToSave({ selection: { hero: 'i002', views: ['i005', 'i006', 'i007'], descriptions: { i002: 'front, smiling' } } }));
    await waitFor(() => expect(save()).toBeEnabled());
    await userEvent.click(save());
    await waitFor(() => expect(commits(seen)).toHaveLength(1));
    expect(commits(seen)[0]!.descriptions).toEqual({ i002: 'front, smiling' });
  });

  it('a 409 saves nothing: the page reads everything again and waits for a new click', async () => {
    const seen = recordRequests();
    const state = await open(readyToSave(), (n) => (n === 1
      ? refusal(409, 'the profile changed since this page showed it — nothing was saved', 'reload the profile, read it again, and save with its rev')
      : HttpResponse.json(SAVED, { status: 201 })));
    await waitFor(() => expect(save()).toBeEnabled());
    const reads = () => requestsTo(seen, 'GET', DRAFT).length + requestsTo(seen, 'GET', `${DRAFT}/profile`).length;
    const before = reads();
    state.rev = 'f'.repeat(64); // what another tab wrote meanwhile
    await userEvent.click(save());
    expect(await screen.findByText(textWith('the profile changed since this page showed it — nothing was saved'))).toBeInTheDocument();
    await waitFor(() => expect(reads()).toBeGreaterThanOrEqual(before + 2));
    await new Promise((r) => setTimeout(r, 300));
    expect(commits(seen), 'never re-sent on its own').toHaveLength(1);

    await waitFor(() => expect(save()).toBeEnabled());
    await userEvent.click(save());
    await waitFor(() => expect(commits(seen)).toHaveLength(2));
    expect(commits(seen)[1]!.profile, 'the revision now on screen').toBe('f'.repeat(64));
  });
});

describe('CastCreator — what keeps a character from being saved', () => {
  it('no chosen look', async () => {
    await open(makeCastDraft());
    expect(screen.getAllByText(textWith('Choose a look first.')).length).toBeGreaterThan(0);
    expect(save()).toBeDisabled();
  });

  it('views still being drawn', async () => {
    const drawing = [view('i005', 'three-quarter'), view('i006', 'profile')].map((v) => ({ ...v, status: 'submitted' as const, url: null }));
    await open(readyToSave({
      images: [makeCastImage({ id: 'i001' }), makeCastImage({ id: 'i002' }), ...drawing],
      batches: [makeCastBatch(), makeCastBatch({ id: 'b002', kind: 'views', state: 'running', imageIds: ['i005', 'i006'], parentId: 'i002' })],
      selection: { hero: 'i002', views: [], descriptions: {} },
    }));
    expect(screen.getByText(textWith(/still (being )?generat/i))).toBeInTheDocument();
    expect(save()).toBeDisabled();
  });

  it('a name the save would refuse — “new”, a taken name, a bad one — is refused here, and never stored', async () => {
    server.use(http.get('/api/cast/characters', () => HttpResponse.json({
      characters: [{ slug: 'wren', name: 'Wren', description: '# Wren', refs: [], voice: null }], unassigned: { references: [], voices: [] },
    })));
    const seen = recordRequests();
    await open();
    for (const [typed, said] of [
      ['New', '“new” is reserved — try another name.'],
      ['wren', 'A character with this name already exists.'],
      ['.hidden', 'Start with a letter or number'],
    ] as const) {
      await userEvent.clear(name());
      await userEvent.type(name(), typed);
      expect(await screen.findByText(textWith(said)), typed).toBeInTheDocument();
      expect(save(), typed).toBeDisabled();
    }
    await new Promise((r) => setTimeout(r, 1200)); // past the autosave
    const stored = requestsTo(seen, 'PATCH', DRAFT).map((r) => (r.json as PatchCastDraftBody).brief?.name);
    for (const bad of ['New', 'wren', '.hidden']) expect(stored, `${bad} was sent to the draft`).not.toContain(bad);
    expect(commits(seen)).toHaveLength(0);
  });

  it('a name typed here is stored on the draft before the save that sends it', async () => {
    const seen = recordRequests();
    await open(readyToSave({ brief: { name: '', description: 'A night-shift baker', look: '', style: '3d-animated' } }));
    expect(save()).toBeDisabled();
    await userEvent.type(name(), 'Bea');
    await waitFor(() => expect(save()).toBeEnabled(), { timeout: 3000 });
    await userEvent.click(save());
    await waitFor(() => expect(commits(seen)).toHaveLength(1));
    expect(commits(seen)[0]!.name).toBe('Bea');
    const order = seen.map((r) => `${r.method} ${r.path}`);
    expect(order.lastIndexOf(`PATCH ${DRAFT}`), 'the name is on the draft first').toBeGreaterThan(-1);
    expect(order.lastIndexOf(`PATCH ${DRAFT}`)).toBeLessThan(order.indexOf(`POST ${DRAFT}/commit`));
  });
});

describe('the pictures and style the character keeps', () => {
  it.each([['anime', 'Anime'], [null, 'Match my image']] as const)('shows the chosen style %s even after the next order was set differently', async (style, expected) => {
    const d = readyToSave();
    const face = d.images[1]!;
    face.role = 'edit';
    face.provenance = { ...face.provenance, style };
    await open(d);
    expect(screen.getByText('remembered for new views').parentElement).toHaveTextContent(expected);
    expect(screen.getByRole('complementary', { name: 'Character so far' })).toHaveTextContent(expected);
    expect(screen.getByRole('group', { name: 'Character so far, in short' })).toHaveTextContent(expected);
  });

  it('opens the selected set in send order and restores focus to the exact picture', async () => {
    const seen = recordRequests();
    await open();
    const button = screen.getByRole('button', { name: 'View bea-03.png' });
    await userEvent.click(button);
    expect(screen.getByRole('dialog')).toHaveTextContent('3 of 4');
    await userEvent.keyboard('{ArrowRight}');
    expect(screen.getByRole('dialog')).toHaveTextContent('4 of 4');
    await userEvent.keyboard('{Escape}');
    expect(button).toHaveFocus();
    expect(ordersIn(seen)).toHaveLength(0);
    expect(commits(seen)).toHaveLength(0);
  });
});
