// The Profile step inside its page, judged by what leaves the browser: every request is recorded at msw and
// counted. (The first claims about the step are in pages/CastCreator.profile.test.tsx; here are the requests
// it makes, every way one can go wrong, and what becomes of the person's own words.)
//
// SPEC (A3-7, ux-spec §3.4, §5.1):
//   · drafting uses the person's LLM: no price on the button, what it uses under it, never "free"; it buys no
//     image, ever
//   · a click is one POST …/profile with a key of its own. Nothing is sent again by itself; after an answer
//     that got lost the button repeats the SAME key; a refusal, or 'Draft again', gets a new one
//   · what the LLM is told is on the draft first: the name, and the words typed into the text
//   · the text is saved as PUT {markdown, expect}, once the typing rests (or the person moves on). A refusal is said
//     and not repeated. Nothing typed is lost to a draft that lands: 'Restore your previous text'
//   · a text saved in another tab is shown here before a key is pressed, and one that was typed back here never
//     goes over it. Typed back after a save nobody answered for, it is sent: that save may have landed
//   · every PUT names the text it was typed into (`expect`), so two tabs never write over each other: the one whose
//     save is refused shows the other's text, says so, and keeps its own at hand. Its own saves, one after the
//     other or with lost answers in between, never refuse each other
//   · after a read that failed the text is not typed into until it was read — unless typed words wait in it
//   · what is waiting when the document goes (a reload, a closed tab) leaves with it, though a save may be out
//   · on /cast/new the click creates the draft first (free), and the address becomes the draft's
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CastDraft, CastProfileBody, CastProfileView, PatchCastDraftBody, QueueItem } from '../../../../../shared/api-types';
import { CLIENT_TOKEN_RE, PROFILE_EDIT_MAX, PROFILE_SAVE_MAX } from '../../../lib/cast-limits';
import { changesIn, gate, ordersIn, profileRefusal, recordRequests, refusal, requestsTo, type SeenRequest } from '../../../test/cast';
import { arrivedAt, cameBy, focusedOnStep, here, rail, renderCreator, stepButton, stepHeading } from '../../../test/creator';
import { CAST_DRAFT_ID as D, makeCastDraft, makeCastProfile, textRevOf } from '../../../test/fixtures';
import { MockEventSource } from '../../../test/mock-event-source';
import { http, HttpResponse, server } from '../../../test/msw';
import { installStorage, PAID_CONFIRMED } from '../../../test/storage';
import { pageText, textWith } from '../../../test/text';

const PATH = `/cast/drafts/${D}`;
const DRAFT = `/api${PATH}`;
const PROFILE = `${DRAFT}/profile`;
const COST = 'Uses your LLM, no image spend · typ. 10–40 s · drafted from your description only — the LLM never sees the images.';
const drafted = (n: number) => `# Bea\n\nDraft ${n}: she bakes through the night.\n\n## Personality & voice\n\nWarm and quick.\n`;
const sleep = (ms: number) => act(() => new Promise((r) => { setTimeout(r, ms); }));

/** The server's side: one draft, its LLM drafts, and the person's own text over them. */
function serve(over: Partial<CastDraft> = {}, { drafts = 0, edited = null as string | null } = {}) {
  const state = { draft: makeCastDraft(over), texts: Array.from({ length: drafts }, (_, k) => drafted(k + 1)), edited };
  let revision = 0;
  const touch = (profile: Partial<CastDraft['profile']> = {}) => {
    revision += 1;
    const own = state.edited?.trim() ? 'profile/edited.md' : null;
    const files = state.texts.map((_, k) => ({ n: k + 1, file: `profile/draft-${k + 1}.md` }));
    const file = own ?? files.at(-1)?.file ?? null;
    state.draft = {
      ...state.draft,
      updatedAt: `2026-12-12T12:00:${String(revision).padStart(2, '0')}.000Z`,
      profile: { state: own ? 'edited' : files.length ? 'ready' : 'none', jobId: null, error: null, drafts: files, file, ...profile },
    };
  };
  touch(over.profile);
  const view = (): CastProfileView => {
    const { file, state: at } = state.draft.profile;
    const text = file === 'profile/edited.md' ? state.edited! : state.texts.at(-1) ?? null;
    return text === null ? makeCastProfile({ state: at }) : makeCastProfile({ state: at, file, source: file!, text });
  };
  const put = (body: string | CastProfileBody) => {
    const edit = typeof body === 'string' ? { markdown: body } : body;
    const refused = profileRefusal(view(), state.edited, edit);
    if (refused) return refused;
    state.edited = edit.markdown;
    touch();
    return HttpResponse.json({ draft: state.draft, textRev: view().textRev });
  };
  const ask = () => {
    touch({ state: 'queued', jobId: `cast:${D}/p${state.texts.length + 1}` });
    return HttpResponse.json({ queued: { id: 'j3', position: 0 }, profile: state.draft.profile, note: 'Uses your LLM, no image spend' }, { status: 202 });
  };
  server.use(
    http.get('/api/cast/drafts/:id', () => HttpResponse.json({ draft: state.draft })),
    http.get('/api/cast/drafts/:id/profile', () => HttpResponse.json(view())),
    http.put('/api/cast/drafts/:id/profile', async ({ request }) => put((await request.json()) as CastProfileBody)),
    http.post('/api/cast/drafts/:id/profile', ask),
    http.patch('/api/cast/drafts/:id', async ({ request }) => {
      const { brief } = (await request.json()) as PatchCastDraftBody;
      state.draft = { ...state.draft, brief: { ...state.draft.brief, ...brief } };
      touch();
      return HttpResponse.json({ draft: state.draft });
    }),
  );
  const tell = (event: string) => act(() => { MockEventSource.emit(`${DRAFT}/events`, { type: 'profile', draftId: D, state: event }); });
  return {
    state, touch, put, ask, tell,
    /** The LLM answers: its draft replaces the text, whoever wrote that. */
    land: () => { state.edited = null; state.texts.push(drafted(state.texts.length + 1)); touch(); tell('ready'); },
    fail: (error: string) => { touch({ state: state.edited ? 'edited' : 'failed', error }); tell('failed'); },
  };
}
async function openProfile() {
  localStorage.setItem(`kva-cast-step:${D}`, 'profile');
  const page = renderCreator(PATH);
  await focusedOnStep('profile');
  return page;
}
const box = () => screen.getByRole('textbox', { name: 'Profile text' }) as HTMLTextAreaElement;
const shows = (text: string) => waitFor(() => expect(box().value).toBe(text), { timeout: 3000 });
const button = (name: string) => screen.getByRole('button', { name });
const working = () => screen.findByText('Drafting the profile…');
/** The button once it can be pressed. */
const ready = async (name: string) => { await waitFor(() => expect(button(name)).toBeEnabled(), { timeout: 3000 }); return button(name); };
const asks = (seen: SeenRequest[]) => requestsTo(seen, 'POST', PROFILE).map((r) => (r.json as { clientToken: string }).clientToken);
const saves = (seen: SeenRequest[]) => requestsTo(seen, 'PUT', PROFILE).map((r) => (r.json as { markdown: string }).markdown);
const reads = (seen: SeenRequest[]) => requestsTo(seen, 'GET', PROFILE).length;
/** Two presses with no time for the page to show the first. */
const pressTwice = (b: HTMLElement) => act(() => { b.click(); b.click(); });

let restoreStorage: () => void;
beforeEach(() => { restoreStorage = installStorage(PAID_CONFIRMED); sessionStorage.clear(); });
afterEach(() => restoreStorage());

describe('Profile — asking the LLM', () => {
  it('a handwritten profile on disk is written work, with a first draft still available', async () => {
    const seen = recordRequests();
    serve({ profileVersion: 'e'.repeat(64), hasProfileDraft: false });
    server.use(http.get('/api/cast/drafts/:id/profile', () =>
      HttpResponse.json(makeCastProfile({ source: 'profile/edited.md', text: 'My own profile.' }))));
    await openProfile();
    await shows('My own profile.');
    expect(rail()).toHaveTextContent(/written/);
    expect(screen.queryByRole('button', { name: 'Draft again' })).toBeNull();
    await ready('Draft the profile');
    expect(changesIn(seen)).toEqual([]);
  });

  it('reads a standalone answer before allowing changes, with no Studio job on record', async () => {
    const seen = recordRequests();
    serve({ profileVersion: 'a'.repeat(64), hasProfileDraft: true });
    const { open, opened } = gate();
    server.use(http.get('/api/cast/drafts/:id/profile', async () => {
      await opened;
      return HttpResponse.json(makeCastProfile({ source: 'profile/draft-1.md', text: drafted(1) }));
    }));
    try {
      await openProfile();
      await waitFor(() => expect(reads(seen)).toBe(1));
      expect(box().readOnly).toBe(true);
      expect(button('Draft again')).toBeDisabled();
    } finally { open(); }
    await shows(drafted(1));
    expect(box().readOnly).toBe(false);
    expect(rail()).toHaveTextContent(/drafted/);
    await ready('Draft again');
    expect(changesIn(seen)).toEqual([]);
  });

  it('says what it uses instead of a price, and nothing leaves before the click', async () => {
    const seen = recordRequests();
    serve();
    await openProfile();
    expect((await ready('Draft the profile')).textContent).toBe('Draft the profile');
    expect(screen.getByText(COST)).toBeInTheDocument();
    expect(pageText()).not.toMatch(/\bfree\b/i);
    expect(screen.getByText(/^How they behave, sound and fit into a story\./)).toBeInTheDocument();
    await sleep(900);
    expect(changesIn(seen)).toEqual([]);
  });

  it.each(['brief', 'name', 'profile text'])('a change to the %s before the stream catches up spends no call and shows the newer draft', async (what) => {
    const seen = recordRequests();
    const { state, touch, ask } = serve({}, { edited: 'First edit.' });
    const reviewed = { updatedAt: state.draft.updatedAt, textRev: textRevOf('First edit.') };
    let calls = 0;
    server.use(http.post('/api/cast/drafts/:id/profile', async ({ request }) => {
      const { expect: guard } = (await request.json()) as { expect?: typeof reviewed };
      if (guard && (guard.updatedAt !== state.draft.updatedAt || guard.textRev !== textRevOf(state.edited!))) {
        return refusal(409, 'the brief or profile changed since you reviewed it — nothing was queued and the LLM was not called');
      }
      calls += 1;
      return ask();
    }));
    await openProfile();
    await shows('First edit.');
    if (what === 'brief') {
      state.draft = { ...state.draft, brief: { ...state.draft.brief, description: 'A night-shift pilot' } };
      touch();
    } else if (what === 'name') {
      state.draft = { ...state.draft, brief: { ...state.draft.brief, name: 'Marin' } };
      touch();
    } else state.edited = 'Another edit.'; // a file changed on disk, without moving draft.json
    const current = { updatedAt: state.draft.updatedAt, textRev: textRevOf(state.edited!) };
    await userEvent.click(await ready('Draft the profile'));
    await waitFor(() => expect(asks(seen)).toHaveLength(1));
    expect(calls).toBe(0);
    expect(await screen.findByRole('alert')).toHaveTextContent('the brief or profile changed since you reviewed it');
    await shows(state.edited!);
    await ready('Draft the profile');
    expect(screen.getByRole('alert')).toHaveTextContent('the brief or profile changed since you reviewed it');
    await userEvent.click(button('Draft the profile'));
    await working();
    expect(calls).toBe(1);
    expect(requestsTo(seen, 'POST', PROFILE).map((r) => r.json)).toEqual([
      { clientToken: asks(seen)[0], expect: reviewed },
      { clientToken: asks(seen)[1], expect: current },
    ]);
  });

  it('Retry retains the original profile and brief revisions after a newer profile arrives', async () => {
    const seen = recordRequests();
    const { put, state } = serve({}, { edited: 'First edit.' });
    const reviewed = { updatedAt: state.draft.updatedAt, textRev: textRevOf('First edit.') };
    server.use(http.post('/api/cast/drafts/:id/profile', () => {
      if (state.edited !== 'First edit.') return refusal(409, 'the brief or profile changed since you reviewed it');
      put('Changed while the reply was in flight.');
      return HttpResponse.error();
    }));
    await openProfile();
    await shows('First edit.');
    await userEvent.click(await ready('Draft the profile'));
    await shows('Changed while the reply was in flight.');
    await userEvent.click(await ready('Retry'));
    await waitFor(() => expect(asks(seen)).toHaveLength(2));
    const original = { clientToken: asks(seen)[0], expect: reviewed };
    expect(requestsTo(seen, 'POST', PROFILE).map((r) => r.json)).toEqual([original, original]);
    await ready('Draft the profile');
    expect(screen.getByRole('alert')).toHaveTextContent('the brief or profile changed since you reviewed it');
  });

  it('when the brief changed during a profile save the click cannot ask about those unseen words', async () => {
    const seen = recordRequests();
    const { state, touch, put } = serve({}, { drafts: 1 });
    server.use(http.put('/api/cast/drafts/:id/profile', async ({ request }) => {
      state.draft = { ...state.draft, brief: { ...state.draft.brief, description: 'A night-shift pilot' } };
      touch();
      return put((await request.json()) as CastProfileBody);
    }));
    await openProfile();
    await shows(drafted(1));
    fireEvent.change(box(), { target: { value: 'My last edit.' } });
    await userEvent.click(button('Draft again'));
    expect(await screen.findByRole('alert')).toHaveTextContent('the brief changed');
    expect(asks(seen)).toEqual([]);
    expect(state.edited).toBe('My last edit.');
    expect(box().value).toBe('My last edit.');
    await userEvent.click(await ready('Draft again'));
    await working();
    expect(asks(seen)).toHaveLength(1);
  });

  it('a delayed queued response cannot replace a newer draft already delivered by the stream', async () => {
    const { ask, land, state } = serve({}, { edited: 'The original.' });
    const { open, opened } = gate();
    let started = false;
    server.use(http.post('/api/cast/drafts/:id/profile', async () => {
      const queued = ask();
      started = true;
      await opened;
      return queued;
    }));
    await openProfile();
    await shows('The original.');
    await userEvent.click(await ready('Draft the profile'));
    await waitFor(() => expect(started).toBe(true));
    land();
    await shows(drafted(1));
    server.use(http.get('/api/cast/drafts/:id', () => refusal(409, 'draft busy')));
    open();
    await ready('Draft again');
    expect(screen.queryByText('Drafting the profile…')).not.toBeInTheDocument();
    await userEvent.click(button('Restore your previous text'));
    expect(box().value).toBe('The original.');
    await waitFor(() => expect(state.edited).toBe('The original.'), { timeout: 3000 });
  });

  it.each(['unreadable', 'unchanged'])('a refusal of a Retry cannot answer for the first send while the draft is %s', async (read) => {
    const seen = recordRequests();
    const { ask, state } = serve();
    let count = 0;
    server.use(
      http.post('/api/cast/drafts/:id/profile', () => {
        count += 1;
        if (count === 1) return HttpResponse.error();
        return count === 2 ? refusal(409, 'another command holds this draft') : ask();
      }),
      http.get('/api/cast/drafts/:id', () => count === 2 && read === 'unreadable' ? refusal(409, 'draft busy') : HttpResponse.json({ draft: state.draft })),
    );
    await openProfile();
    await userEvent.click(await ready('Draft the profile'));
    await userEvent.click(await ready('Retry'));
    await waitFor(() => expect(asks(seen)).toHaveLength(2));
    expect(await screen.findByRole('alert')).toHaveTextContent('your LLM may have been asked already');
    await userEvent.click(await ready('Retry'));
    await working();
    expect(asks(seen)).toHaveLength(3);
    expect(new Set(asks(seen)).size).toBe(1);
  });

  it('the read after a locked Retry reveals an accepted job even if later reads fail', async () => {
    const seen = recordRequests();
    const { ask, state } = serve();
    let count = 0;
    let afterRetry = 0;
    server.use(
      http.post('/api/cast/drafts/:id/profile', () => {
        count += 1;
        if (count === 1) { ask(); return HttpResponse.error(); }
        return refusal(409, 'another command holds this draft');
      }),
      http.get('/api/cast/drafts/:id', () => {
        if (count === 1 || count === 2 && ++afterRetry > 1) return refusal(409, 'draft busy');
        return HttpResponse.json({ draft: state.draft });
      }),
    );
    await openProfile();
    await userEvent.click(await ready('Draft the profile'));
    await userEvent.click(await ready('Retry'));
    await working();
    expect(screen.queryByRole('button', { name: 'Draft the profile' })).not.toBeInTheDocument();
    expect(asks(seen)).toHaveLength(2);
    expect(new Set(asks(seen)).size).toBe(1);
  });

  it('a double click is one request with one key; the draft it brings is read and shown', async () => {
    const seen = recordRequests();
    const { land } = serve();
    await openProfile();
    pressTwice(await ready('Draft the profile'));
    await working();
    expect(box()).toHaveAttribute('readonly');
    const before = reads(seen);
    land();
    await shows(drafted(1));
    expect(reads(seen)).toBeGreaterThan(before);
    expect(box()).not.toHaveAttribute('readonly');
    expect(asks(seen)).toEqual([expect.stringMatching(CLIENT_TOKEN_RE)]);
    expect(ordersIn(seen)).toEqual([]);
    expect(changesIn(seen).map((r) => `${r.method} ${r.path}`), 'and nothing else').toEqual([`POST ${PROFILE}`]);
    await waitFor(() => expect(screen.getByTestId('announcer')).toHaveTextContent('The profile is drafted.'));
  });

  it('Draft again is another request, and the text it replaces can be brought back — and back again', async () => {
    const seen = recordRequests();
    const { land } = serve();
    await openProfile();
    await userEvent.click(await ready('Draft the profile'));
    await working();
    land();
    await shows(drafted(1));
    expect(screen.queryByRole('button', { name: 'Restore your previous text' }), 'nothing was replaced yet').not.toBeInTheDocument();

    await userEvent.click(await ready('Draft again'));
    await working();
    expect(box().value, 'still there while the next one is written').toBe(drafted(1));
    land();
    await shows(drafted(2));
    const [first, second] = asks(seen);
    expect(second).toMatch(CLIENT_TOKEN_RE);
    expect(second).not.toBe(first);

    await userEvent.click(button('Restore your previous text'));
    await shows(drafted(1));
    await waitFor(() => expect(saves(seen), 'it is the profile again').toEqual([drafted(1)]), { timeout: 3000 });
    await userEvent.click(button('Restore your previous text'));
    await shows(drafted(2));
    await waitFor(() => expect(saves(seen)).toEqual([drafted(1), drafted(2)]), { timeout: 3000 });
    expect(asks(seen)).toHaveLength(2);
  });

  it('one that landed while the stream was down is shown once it is back — and the next words are typed into that one', async () => {
    const seen = recordRequests();
    const { state, touch } = serve({}, { drafts: 1 });
    await openProfile();
    await shows(drafted(1));
    state.texts.push(drafted(2)); // nobody was told
    touch();
    act(() => { MockEventSource.emit(`${DRAFT}/events`, { type: 'snapshot', draft: state.draft }); });
    await shows(drafted(2));
    fireEvent.change(box(), { target: { value: `${drafted(2)}She hums.` } });
    await waitFor(() => expect(saves(seen)).toEqual([`${drafted(2)}She hums.`]), { timeout: 3000 });
  });

  it.each([
    ['a 5xx', () => refusal(502, 'bad gateway')],
    ['no connection', () => HttpResponse.error()],
    ['an answer cut short', () => HttpResponse.json({})],
  ])('after %s it is not asked again by itself, and Retry is the same request', async (_what, lost) => {
    const seen = recordRequests();
    const { ask } = serve();
    let calls = 0;
    server.use(http.post('/api/cast/drafts/:id/profile', () => { calls += 1; return calls === 1 ? lost() : ask(); }));
    await openProfile();
    await userEvent.click(await ready('Draft the profile'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/^No clear answer came back \(.+\) — your LLM may have been asked already\. Retry repeats the same request, which never asks it twice\.$/);
    await sleep(1200);
    expect(asks(seen)).toHaveLength(1);
    await userEvent.click(await ready('Retry'));
    await working();
    const [first, second] = asks(seen);
    expect(second, 'the same key').toBe(first);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('a request that had arrived after all is not offered again', async () => {
    const seen = recordRequests();
    const { ask, land } = serve();
    server.use(http.post('/api/cast/drafts/:id/profile', () => { ask(); return refusal(502, 'bad gateway'); }));
    await openProfile();
    await userEvent.click(await ready('Draft the profile'));
    await working();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    land();
    await shows(drafted(1));
    expect(button('Draft again')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(asks(seen)).toHaveLength(1);
  });

  it('a refusal is said in the server\'s words; the next click is a new request', async () => {
    const seen = recordRequests();
    serve();
    server.use(http.post('/api/cast/drafts/:id/profile', () => refusal(409, 'a profile draft is already being written for this draft', 'wait for it to finish')));
    await openProfile();
    await userEvent.click(await ready('Draft the profile'));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't draft the profile — a profile draft is already being written for this draft — wait for it to finish");
    await sleep(300);
    expect(asks(seen)).toHaveLength(1);
    await userEvent.click(await ready('Draft the profile'));
    await waitFor(() => expect(asks(seen)).toHaveLength(2));
    expect(new Set(asks(seen)).size).toBe(2);
  });

  it('a draft that failed says why, and leaves the person\'s text as it was', async () => {
    const { fail } = serve({}, { edited: '# Bea\n\nMine.' });
    await openProfile();
    await shows('# Bea\n\nMine.');
    await userEvent.click(await ready('Draft the profile'));
    await working();
    fail('cast-profile stopped: your LLM may have been called for it.');
    expect(await screen.findByText('cast-profile stopped: your LLM may have been called for it.')).toBeInTheDocument();
    await shows('# Bea\n\nMine.');
    expect(screen.queryByRole('button', { name: 'Restore your previous text' }), 'it was never replaced').not.toBeInTheDocument();
    await ready('Draft the profile');
  });

  it('behind a film in the planner, it says that it is waiting — and for how long it has run once it does', async () => {
    const jobId = `cast:${D}/p1`;
    serve({ profile: { ...makeCastDraft().profile, state: 'queued', jobId } });
    await openProfile();
    await working();
    const job = (over: Partial<QueueItem>): QueueItem => ({ id: 'j1', runId: 'run-1', lane: 'plan', kind: 'plan', startedAt: '2026-12-12T10:00:00.000Z', ...over });
    const mine = job({ id: 'j2', runId: jobId, kind: 'cast-profile', startedAt: null });
    const queue = (active: QueueItem[], queued: QueueItem[]) => act(() => { MockEventSource.emit('/api/events', { type: 'queue', active, queued }); });
    queue([job({ lane: 'spend', kind: 'render' })], [mine]);
    expect(screen.getByText('Drafting the profile…'), 'a render is in another lane').toBeInTheDocument();
    queue([job({})], [mine]);
    expect(screen.getByText('Waiting for the planner — a film is being planned first.')).toBeInTheDocument();
    queue([job({ runId: 'cast:20261212-100000-0001/p1', kind: 'cast-profile' })], [mine]);
    expect(screen.getByText('Waiting for the planner — another profile is being drafted first.')).toBeInTheDocument();
    queue([{ ...mine, startedAt: new Date(Date.now() - 65_000).toISOString() }], []);
    expect(within(screen.getByText('Drafting the profile…').parentElement!).getByText(/^1:0\d$/)).toBeInTheDocument();
  });
});

describe('Profile — what the LLM is told is on the draft first', () => {
  it('a name given here is saved before anything can be asked, and the field stays while it is typed', async () => {
    const seen = recordRequests();
    serve({ brief: { name: '', description: 'A night-shift baker', look: '', style: '3d-animated' } });
    await openProfile();
    expect(button('Draft the profile')).toBeDisabled();
    expect(button('Draft the profile')).toHaveAccessibleDescription('Give them a name first.');
    expect(screen.getByText('The profile talks about them by name.')).toBeInTheDocument();
    await userEvent.type(screen.getByRole('textbox', { name: 'Name' }), 'Bea');
    expect(button('Draft the profile'), 'not on the draft yet').toBeDisabled();
    await userEvent.click(await ready('Draft the profile'));
    await working();
    expect(changesIn(seen).map((r) => [r.method, r.path])).toEqual([['PATCH', DRAFT], ['POST', PROFILE]]);
    expect(changesIn(seen)[0]!.json).toEqual({ brief: { name: 'Bea' }, expect: { brief: { name: '' } } });
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveAttribute('readonly');
  });

  it('a taken name is refused here, not after the LLM has been asked', async () => {
    const seen = recordRequests();
    server.use(http.get('/api/cast/characters', () => HttpResponse.json({ characters: [{ slug: 'bea', name: 'Bea', description: '', refs: [], voice: null }], unassigned: { references: [], voices: [] } })));
    serve();
    await openProfile();
    expect(await screen.findByText('A character with this name already exists.')).toBeInTheDocument();
    expect(button('Draft the profile')).toBeDisabled();
    expect(button('Draft the profile')).toHaveAccessibleDescription('Fix the name first.');
    expect(changesIn(seen)).toEqual([]);
  });

  it('a name the server turned down is said, with a way to try again', async () => {
    serve({ brief: { name: '', description: 'A night-shift baker', look: '', style: '3d-animated' } });
    server.use(http.patch('/api/cast/drafts/:id', () => refusal(409, 'cannot save: bea-01.png already exists', 'rename the character')));
    await openProfile();
    await userEvent.type(screen.getByRole('textbox', { name: 'Name' }), 'Bea');
    expect(await screen.findByRole('alert', {}, { timeout: 3000 })).toHaveTextContent("Couldn't save the draft — cannot save: bea-01.png already exists — rename the character");
    expect(button('Draft the profile')).toHaveAccessibleDescription('Your last change is not on the draft yet.');
    expect(button('Save again')).toBeEnabled();
  });

  it('words typed a moment ago are saved before the new draft replaces them', async () => {
    const seen = recordRequests();
    const { land } = serve({}, { drafts: 1 });
    await openProfile();
    await shows(drafted(1));
    fireEvent.change(box(), { target: { value: `${drafted(1)}Mine.` } });
    await userEvent.click(button('Draft again'));
    await working();
    expect(changesIn(seen).map((r) => r.method)).toEqual(['PUT', 'POST']);
    expect(saves(seen)).toEqual([`${drafted(1)}Mine.`]);
    expect(requestsTo(seen, 'POST', PROFILE)[0]!.json).toMatchObject({
      expect: { updatedAt: '2026-12-12T12:00:02.000Z', textRev: textRevOf(`${drafted(1)}Mine.`) },
    });
    land();
    await shows(drafted(2));
    await userEvent.click(button('Restore your previous text'));
    await shows(`${drafted(1)}Mine.`);
    await waitFor(() => expect(saves(seen)).toHaveLength(2), { timeout: 3000 });
  });

  it('… and so are words typed while an earlier save was still out', async () => {
    const seen = recordRequests();
    const { put } = serve({}, { drafts: 1 });
    const { open, opened } = gate();
    server.use(http.put('/api/cast/drafts/:id/profile', async ({ request }) => {
      const body = (await request.json()) as CastProfileBody;
      if (body.markdown === 'Mine.') await opened;
      return put(body);
    }));
    await openProfile();
    await shows(drafted(1));
    fireEvent.change(box(), { target: { value: 'Mine.' } });
    await waitFor(() => expect(saves(seen)).toEqual(['Mine.']), { timeout: 3000 });
    fireEvent.change(box(), { target: { value: 'Mine. All of it.' } });
    await userEvent.click(button('Draft again'));
    await sleep(100);
    expect(asks(seen), 'the LLM waits for the words').toEqual([]);
    open();
    await working();
    expect(saves(seen)).toEqual(['Mine.', 'Mine. All of it.']);
    expect(asks(seen)).toHaveLength(1);
    expect(screen.queryByText(textWith('were not saved, so')), 'and there is nothing to complain of').not.toBeInTheDocument();
  });

  it('while they cannot be saved, the LLM is not asked', async () => {
    const seen = recordRequests();
    serve({}, { drafts: 1 });
    server.use(http.put('/api/cast/drafts/:id/profile', () => refusal(409, 'another command holds this draft', 'wait for it')));
    await openProfile();
    await shows(drafted(1));
    fireEvent.change(box(), { target: { value: 'Mine.' } });
    await userEvent.click(button('Draft again'));
    expect(await screen.findByText(textWith('Your last changes to the text are not saved, so your LLM was not asked.'))).toBeInTheDocument();
    expect(asks(seen)).toEqual([]);
    expect(box().value).toBe('Mine.');
  });
});

describe('Profile — the text', () => {
  it('a burst of typing is one PUT with the whole text, once it rests', async () => {
    const seen = recordRequests();
    serve({}, { drafts: 1 });
    await openProfile();
    await shows(drafted(1));
    for (const more of ['a', 'ab', 'abc']) { fireEvent.change(box(), { target: { value: drafted(1) + more } }); await sleep(200); }
    expect(saves(seen)).toEqual([]);
    expect(rail()).toHaveTextContent('Saving…');
    await sleep(400);
    expect(saves(seen), '600 ms after the last key').toEqual([]);
    await waitFor(() => expect(saves(seen)).toEqual([`${drafted(1)}abc`]));
    await waitFor(() => expect(rail()).toHaveTextContent('Draft saved'));
    await sleep(1000);
    expect(saves(seen)).toHaveLength(1);
    expect(box().value).toBe(`${drafted(1)}abc`);
  });

  it('typed and taken back, there is nothing to save', async () => {
    const seen = recordRequests();
    serve({}, { drafts: 1 });
    await openProfile();
    await shows(drafted(1));
    fireEvent.change(box(), { target: { value: 'x' } });
    fireEvent.change(box(), { target: { value: drafted(1) } });
    await sleep(1000);
    expect(changesIn(seen), 'the LLM\'s draft is not made the person\'s own by that').toEqual([]);
    await waitFor(() => expect(rail()).toHaveTextContent('Draft saved'));
  });

  /** Another tab saves the text: its draft is announced as changed (a `profile` event would be an LLM's draft). */
  const savedElsewhere = ({ put, state }: ReturnType<typeof serve>, markdown: string) => {
    put(markdown);
    act(() => { MockEventSource.emit(`${DRAFT}/events`, { type: 'draft', draftId: D, status: 'open', active: 0, updatedAt: state.draft.updatedAt }); });
  };

  it.each(['acknowledged', 'lost reply'])('a redraft restores the words on screen, even after typing and then receiving another tab’s edit — %s', async (response) => {
    const seen = recordRequests();
    const served = serve({}, { drafts: 1 });
    if (response === 'lost reply') server.use(http.post('/api/cast/drafts/:id/profile', () => {
      served.ask();
      return HttpResponse.error();
    }));
    await openProfile();
    await shows(drafted(1));
    fireEvent.change(box(), { target: { value: 'Saved here.' } });
    await waitFor(() => expect(served.state.edited).toBe('Saved here.'), { timeout: 3000 });
    await waitFor(() => expect(rail()).toHaveTextContent('Draft saved'));
    savedElsewhere(served, 'Saved in another tab.');
    await shows('Saved in another tab.');
    await userEvent.click(await ready('Draft again'));
    await working();
    served.land();
    await shows(drafted(2));
    // The text GET may land before the corresponding draft event. Restore
    // is available only once the new profile is also marked ready.
    await userEvent.click(await ready('Restore your previous text'));
    expect(box().value).toBe('Saved in another tab.');
    await waitFor(() => expect(served.state.edited).toBe('Saved in another tab.'), { timeout: 3000 });
    expect(saves(seen)).toEqual(['Saved here.', 'Saved in another tab.']);
    expect(asks(seen)).toHaveLength(1);
  });

  it('Retry restores what the first click replaced when a new profile is read before the draft metadata', async () => {
    const seen = recordRequests();
    const served = serve({}, { edited: 'Words at the first click.' });
    let posts = 0;
    server.use(
      http.post('/api/cast/drafts/:id/profile', () => {
        posts += 1;
        if (posts === 1) {
          served.state.edited = null;
          served.state.texts.push(drafted(1));
          served.touch();
          return HttpResponse.error();
        }
        return HttpResponse.json({ profile: served.state.draft.profile, duplicate: true });
      }),
      http.get('/api/cast/drafts/:id', () => posts === 1
        ? refusal(409, 'another command holds the draft') : HttpResponse.json({ draft: served.state.draft })),
    );
    await openProfile();
    await shows('Words at the first click.');
    await userEvent.click(await ready('Draft the profile'));
    await shows(drafted(1));
    await userEvent.click(await ready('Retry'));
    await ready('Draft again');
    expect(asks(seen)).toHaveLength(2);
    expect(new Set(asks(seen)).size).toBe(1);
    expect(screen.queryByRole('button', { name: 'Restore your previous text' })).toBeInTheDocument();
    await userEvent.click(button('Restore your previous text'));
    expect(box().value).toBe('Words at the first click.');
    await waitFor(() => expect(served.state.edited).toBe('Words at the first click.'), { timeout: 3000 });
  });

  it('a lost reply does not replace a working backup until a redraft actually arrives', async () => {
    const { state, land } = serve({}, { edited: 'My original.' });
    await openProfile();
    await shows('My original.');
    await userEvent.click(await ready('Draft the profile'));
    await working();
    land();
    await shows(drafted(1));
    server.use(http.post('/api/cast/drafts/:id/profile', () => HttpResponse.error()));
    await userEvent.click(await ready('Draft again'));
    await ready('Retry');
    await userEvent.click(button('Restore your previous text'));
    expect(box().value).toBe('My original.');
    await waitFor(() => expect(state.edited).toBe('My original.'), { timeout: 3000 });
  });

  it.each(['saved here', 'saved in another tab', 'a redraft', 'a reconnect snapshot', 'the global stream', 'an edit conflict'])('a delayed initial template cannot hide a newer profile — %s', async (event) => {
    const seen = recordRequests();
    const served = serve();
    if (event === 'the global stream') served.touch({ state: 'running', jobId: `cast:${D}/p1` });
    const { open, opened } = gate();
    server.use(http.get('/api/cast/drafts/:id/profile', async () => {
      await opened;
      return HttpResponse.json(makeCastProfile());
    }, { once: true }));
    await openProfile();
    await waitFor(() => expect(reads(seen)).toBe(1));
    const text = event === 'a redraft' || event === 'the global stream' ? drafted(1) : 'A fresh edit.';
    if (event === 'the global stream') {
      served.state.texts.push(text);
      served.touch();
      act(() => {
        MockEventSource.instances.get(`${DRAFT}/events`)![0]!.onerror?.();
        MockEventSource.emit('/api/events', { type: 'job-status', kind: 'cast-profile', state: 'done', draftId: D, jobId: `cast:${D}/p1` });
      });
    } else if (event === 'an edit conflict') {
      served.put(text);
      fireEvent.change(box(), { target: { value: 'Typed here.' } });
      await waitFor(() => expect(saves(seen)).toEqual(['Typed here.']), { timeout: 3000 });
    } else if (event === 'saved here') {
      fireEvent.change(box(), { target: { value: text } });
      await waitFor(() => expect(served.state.edited).toBe(text), { timeout: 3000 });
      await waitFor(() => expect(rail()).toHaveTextContent('Draft saved'));
    } else if (event === 'saved in another tab') savedElsewhere(served, text);
    else if (event === 'a redraft') served.land();
    else {
      served.put(text);
      act(() => { MockEventSource.emit(`${DRAFT}/events`, { type: 'snapshot', draft: served.state.draft }); });
    }
    // A fresh GET must start without waiting for the stale one to finish. Then
    // let the template through and check which revision the next edit uses.
    const expectedReads = event === 'an edit conflict' ? 3 : 2;
    try {
      await waitFor(() => expect(reads(seen)).toBe(expectedReads));
      await shows(text);
    } finally { open(); }
    await sleep(100);
    expect(box().value).toBe(text);
    expect(reads(seen)).toBe(expectedReads);
    expect(saves(seen)).toEqual(event === 'saved here' ? [text] : event === 'an edit conflict' ? ['Typed here.'] : []);
    expect(asks(seen)).toEqual([]);
    fireEvent.change(box(), { target: { value: 'The next edit.' } });
    await waitFor(() => expect(served.state.edited).toBe('The next edit.'), { timeout: 3000 });
    expect(requestsTo(seen, 'PUT', PROFILE).at(-1)!.json).toMatchObject({ expect: textRevOf(text) });
  });

  it('a text saved in another tab is shown here, and the next words are typed into that one', async () => {
    const seen = recordRequests();
    const served = serve({}, { edited: '# Bea\n\nMine.' });
    await openProfile();
    await shows('# Bea\n\nMine.');
    const before = reads(seen);
    savedElsewhere(served, '# Bea\n\nMine, and more.');
    await shows('# Bea\n\nMine, and more.');
    expect(reads(seen) - before, 'one change, one read').toBe(1);
    fireEvent.change(box(), { target: { value: `${box().value} She hums.` } });
    await waitFor(() => expect(saves(seen)).toEqual(['# Bea\n\nMine, and more. She hums.']), { timeout: 3000 });
  });

  it('typed and taken back, it does not go over a text saved elsewhere the moment after', async () => {
    const seen = recordRequests();
    const served = serve({}, { edited: '# Bea\n\nMine.' });
    await openProfile();
    await shows('# Bea\n\nMine.');
    fireEvent.change(box(), { target: { value: 'x' } });
    fireEvent.change(box(), { target: { value: '# Bea\n\nMine.' } });
    savedElsewhere(served, '# Bea\n\nMine, and more.');
    await shows('# Bea\n\nMine, and more.');
    await sleep(1000);
    expect(saves(seen)).toEqual([]);
    expect(served.state.edited).toBe('# Bea\n\nMine, and more.');
  });

  it.each(['', ' — also when the first try of that is refused'])('taken back after a save nobody answered for, it is saved again: that one may have landed%s', async (refused) => {
    const seen = recordRequests();
    const { state, put } = serve({}, { edited: '# Bea\n\nMine.' });
    let calls = 0;
    server.use(http.put('/api/cast/drafts/:id/profile', async ({ request }) => {
      const body = (await request.json()) as CastProfileBody;
      calls += 1;
      if (refused && calls === 2) return refusal(409, 'another command holds this draft');
      const answer = put(body);
      return calls === 1 ? HttpResponse.error() : answer; // kept, but the first answer is lost
    }));
    await openProfile();
    await shows('# Bea\n\nMine.');
    fireEvent.change(box(), { target: { value: 'x' } });
    await waitFor(() => expect(state.edited).toBe('x'), { timeout: 3000 });
    expect(await screen.findByText("Couldn't save the profile — retrying.")).toBeInTheDocument();
    fireEvent.change(box(), { target: { value: '# Bea\n\nMine.' } });
    if (refused) await userEvent.click(await screen.findByRole('button', { name: 'Save again' }, { timeout: 3000 }));
    await waitFor(() => expect(saves(seen)).toEqual(['x', ...Array(refused ? 2 : 1).fill('# Bea\n\nMine.')]), { timeout: 3000 });
    await waitFor(() => expect(rail()).toHaveTextContent('Draft saved'));
    expect(state.edited).toBe('# Bea\n\nMine.');
    expect(box().value).toBe('# Bea\n\nMine.');
  });

  const other = '# Bea\n\nOf the other tab.';
  const puts = (seen: SeenRequest[]) => requestsTo(seen, 'PUT', PROFILE).map((r) => r.json as CastProfileBody);
  const overtaken = () => screen.queryByText('The profile was changed in another tab while you were typing. That text is shown now, and yours is kept as the previous one.');

  it('two tabs typing at once: the second to save shows the text of the first and says so, and can put its own back', async () => {
    const seen = recordRequests();
    const { state, put } = serve({}, { edited: '# Bea\n\nMine.' });
    await openProfile();
    await shows('# Bea\n\nMine.');
    fireEvent.change(box(), { target: { value: '# Bea\n\nMine. And this.' } });
    put(other); // and nobody has told this page yet
    await shows(other);
    await waitFor(() => expect(overtaken()).toBeInTheDocument());
    expect(puts(seen)).toEqual([{ markdown: '# Bea\n\nMine. And this.', expect: textRevOf('# Bea\n\nMine.') }]);
    await sleep(1200);
    expect(saves(seen), 'and it is never sent again by itself').toHaveLength(1);
    expect(state.edited).toBe(other);
    expect(screen.queryByRole('button', { name: 'Save again' })).not.toBeInTheDocument();

    await userEvent.click(button('Restore your previous text'));
    await shows('# Bea\n\nMine. And this.');
    expect(overtaken()).not.toBeInTheDocument();
    await waitFor(() => expect(state.edited, 'now on purpose').toBe('# Bea\n\nMine. And this.'), { timeout: 3000 });
    expect(puts(seen).at(-1)!.expect).toBe(textRevOf(other));
    await userEvent.click(button('Restore your previous text'));
    await shows(other);
    await waitFor(() => expect(state.edited).toBe(other), { timeout: 3000 });
  }, 10_000);

  it('the first words are typed into no text at all, also under a new name', async () => {
    const seen = recordRequests();
    serve();
    await openProfile();
    fireEvent.change(box(), { target: { value: 'Mine.' } });
    await waitFor(() => expect(puts(seen)).toEqual([{ markdown: 'Mine.', expect: null }]), { timeout: 3000 });
  });

  it('one save after the other goes on from the last one\'s answer, with no read in between', async () => {
    const seen = recordRequests();
    const { state } = serve({}, { drafts: 1 });
    await openProfile();
    await shows(drafted(1));
    server.use(http.get('/api/cast/drafts/:id/profile', () => new Promise<Response>(() => {}))); // none of them comes back
    let last = drafted(1);
    for (const text of ['One.', 'One. Two.', 'One. Two. Three.']) {
      fireEvent.change(box(), { target: { value: text } });
      await waitFor(() => expect(puts(seen).at(-1)).toEqual({ markdown: text, expect: textRevOf(last) }), { timeout: 3000 });
      await waitFor(() => expect(state.edited).toBe(text));
      await sleep(50); // its answer
      last = text;
    }
    expect(box().value).toBe('One. Two. Three.');
    expect(overtaken()).not.toBeInTheDocument();
  }, 10_000);

  it.each([
    ['one had arrived: what was typed since goes on from it', 1, 2],
    ['the first had arrived and the second had not: likewise, once that is known', 2, 4],
  ])('saves whose answers are lost do not refuse the next one — %s', async (_what, lost, expected) => {
    const seen = recordRequests();
    const { state, put } = serve({}, { edited: '# Bea\n\nMine.' });
    let calls = 0;
    server.use(http.put('/api/cast/drafts/:id/profile', async ({ request }) => {
      const body = (await request.json()) as CastProfileBody;
      calls += 1;
      if (calls > lost) return put(body);
      if (calls === 1) put(body); // it is kept, and the answer lost; the others never get there
      return HttpResponse.error();
    }));
    await openProfile();
    await shows('# Bea\n\nMine.');
    const words = ['One.', 'One. Two.', 'One. Two. Three.'].slice(0, lost + 1);
    for (const text of words.slice(0, -1)) {
      fireEvent.change(box(), { target: { value: text } });
      await waitFor(() => expect(saves(seen).at(-1)).toBe(text), { timeout: 3000 });
      await screen.findByText("Couldn't save the profile — retrying.");
    }
    fireEvent.change(box(), { target: { value: words.at(-1)! } });
    await waitFor(() => expect(state.edited).toBe(words.at(-1)), { timeout: 4000 });
    expect(puts(seen)).toHaveLength(expected);
    expect(puts(seen)[lost]).toEqual({ markdown: words.at(-1), expect: textRevOf('# Bea\n\nMine.'), pending: words.at(-2) });
    expect([box().value, overtaken()]).toEqual([words.at(-1), null]);
  }, 12_000);

  it('a text whose last read failed is not typed into before it was read; words that wait in it already are', async () => {
    const seen = recordRequests();
    const { put } = serve({}, { edited: '# Bea\n\nMine.' });
    const page = await openProfile();
    await shows('# Bea\n\nMine.');
    await userEvent.click(stepButton('Look'));
    put(other);
    server.use(http.get('/api/cast/drafts/:id/profile', () => refusal(409, 'disk trouble')));
    await userEvent.click(stepButton('Profile'));
    expect(await screen.findByRole('alert')).toHaveTextContent('The profile could not be read — disk trouble');
    expect(box()).toHaveAttribute('readonly');
    expect(screen.queryByRole('button', { name: 'Insert template' })).not.toBeInTheDocument();
    server.use(http.get('/api/cast/drafts/:id/profile', () => HttpResponse.json(makeCastProfile({ state: 'edited', source: 'profile/edited.md', file: 'profile/edited.md', text: other }))));
    await userEvent.click(button('Try again'));
    await shows(other);
    expect(box()).not.toHaveAttribute('readonly');

    server.use(http.put('/api/cast/drafts/:id/profile', () => new Promise<Response>(() => {})), http.get('/api/cast/drafts/:id/profile', () => refusal(409, 'disk trouble')));
    fireEvent.change(box(), { target: { value: `${other} More.` } });
    act(() => { MockEventSource.emit(`${DRAFT}/events`, { type: 'profile', draftId: D, state: 'edited' }); });
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be read');
    expect(box(), 'the words in it are the person\'s').not.toHaveAttribute('readonly');
    expect(box().value).toBe(`${other} More.`);
    page.unmount();
    await waitFor(() => expect(puts(seen)).toEqual([{ markdown: `${other} More.`, expect: textRevOf(other) }]));
  });

  it('nor is the LLM asked over words that were set aside that very moment', async () => {
    const seen = recordRequests();
    const { state, put } = serve({}, { edited: '# Bea\n\nMine.' });
    await openProfile();
    await shows('# Bea\n\nMine.');
    fireEvent.change(box(), { target: { value: '# Bea\n\nMine. And this.' } });
    put(other);
    await userEvent.click(button('Draft the profile'));
    expect(await screen.findByText(textWith('Your last changes to the text are not saved, so your LLM was not asked.'))).toBeInTheDocument();
    await shows(other);
    expect(asks(seen)).toEqual([]);
    await userEvent.click(button('Restore your previous text'));
    await waitFor(() => expect(state.edited).toBe('# Bea\n\nMine. And this.'), { timeout: 3000 });
  });

  it('when the document goes, what is waiting leaves with it at once — over a save that is still out, too, which it may follow', async () => {
    const seen = recordRequests();
    const { state, put } = serve({}, { edited: '# Bea\n\nMine.' });
    const { open, opened } = gate();
    server.use(http.put('/api/cast/drafts/:id/profile', async ({ request }) => {
      const body = (await request.json()) as CastProfileBody;
      const answer = put(body);
      if (body.markdown === 'One.') await opened; // it is there, and the answer is not back yet
      return answer;
    }));
    await openProfile();
    await shows('# Bea\n\nMine.');
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    fireEvent.change(box(), { target: { value: 'One.' } });
    await waitFor(() => expect(saves(seen)).toEqual(['One.']), { timeout: 3000 });
    fireEvent.change(box(), { target: { value: 'One. And the last words.' } });
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    await waitFor(() => expect(state.edited).toBe('One. And the last words.'), { timeout: 300 });
    expect(puts(seen)[1]).toEqual({ markdown: 'One. And the last words.', expect: textRevOf('# Bea\n\nMine.'), pending: 'One.' });
    expect(requestsTo(seen, 'PUT', PROFILE).map((r) => r.keepalive)).toEqual([false, true]);
    open();
    await sleep(1200);
    expect(saves(seen), 'and nothing for a page that has nothing waiting').toHaveLength(2);
  });

  it('moving on does not wait for the typing to rest', async () => {
    const seen = recordRequests();
    serve({}, { drafts: 1 });
    await openProfile();
    await shows(drafted(1));
    fireEvent.change(box(), { target: { value: 'Mine.' } });
    await userEvent.click(stepButton('Describe'));
    await waitFor(() => expect(saves(seen)).toEqual(['Mine.']), { timeout: 500 });
    await userEvent.click(stepButton('Profile'));
    await shows('Mine.');
    expect(saves(seen)).toHaveLength(1);
  });

  it('nor does leaving the page: the last words go with the person', async () => {
    const seen = recordRequests();
    serve({}, { drafts: 1 });
    const page = await openProfile();
    await shows(drafted(1));
    fireEvent.change(box(), { target: { value: 'Mine.' } });
    page.unmount();
    await waitFor(() => expect(saves(seen)).toEqual(['Mine.']), { timeout: 500 });
  });

  it('what is typed while a save is out stays on screen and is saved after it', async () => {
    const seen = recordRequests();
    const { put } = serve({}, { drafts: 1 });
    const { open, opened } = gate();
    server.use(http.put('/api/cast/drafts/:id/profile', async ({ request }) => {
      const body = (await request.json()) as CastProfileBody;
      if (body.markdown === 'One.') await opened;
      return put(body);
    }));
    await openProfile();
    await shows(drafted(1));
    fireEvent.change(box(), { target: { value: 'One.' } });
    await waitFor(() => expect(saves(seen)).toEqual(['One.']), { timeout: 3000 });
    fireEvent.change(box(), { target: { value: 'One. Two.' } });
    open();
    await waitFor(() => expect(saves(seen), 'one at a time, the last one whole').toEqual(['One.', 'One. Two.']), { timeout: 3000 });
    await waitFor(() => expect(rail()).toHaveTextContent('Draft saved'));
    expect(box().value).toBe('One. Two.');
  });

  it('a 409 is said and not repeated; the words are kept, and kept apart when a new draft lands', async () => {
    const seen = recordRequests();
    const { touch, land, put } = serve({}, { drafts: 1 });
    server.use(http.put('/api/cast/drafts/:id/profile', () => {
      touch({ state: 'running', jobId: `cast:${D}/p2` }); // asked for in another tab
      return refusal(409, 'a profile draft is already being written for this draft — nothing was written', 'wait for it to finish');
    }));
    await openProfile();
    await shows(drafted(1));
    fireEvent.change(box(), { target: { value: 'Mine.' } });
    expect(await screen.findByRole('alert', {}, { timeout: 3000 })).toHaveTextContent("Couldn't save the profile — a profile draft is already being written for this draft — nothing was written — wait for it to finish");
    await working();
    expect(box().value).toBe('Mine.');
    expect(screen.queryByRole('button', { name: 'Save again' }), 'it would be refused again').not.toBeInTheDocument();
    await sleep(2500);
    expect(saves(seen)).toHaveLength(1);

    land();
    await shows(drafted(2));
    await sleep(1000);
    expect(saves(seen), 'the old words never go over the new draft by themselves').toHaveLength(1);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    server.use(http.put('/api/cast/drafts/:id/profile', () => put('Mine.')));
    await userEvent.click(button('Restore your previous text'));
    await shows('Mine.');
    await waitFor(() => expect(saves(seen), 'now they are asked for').toHaveLength(2), { timeout: 3000 });
  }, 15_000);

  it('a save without an answer is sent again until it has one', async () => {
    const seen = recordRequests();
    const { put } = serve({}, { drafts: 1 });
    let calls = 0;
    server.use(http.put('/api/cast/drafts/:id/profile', () => { calls += 1; return calls === 1 ? refusal(500, 'disk trouble') : put('Mine.'); }));
    await openProfile();
    await shows(drafted(1));
    fireEvent.change(box(), { target: { value: 'Mine.' } });
    expect(await screen.findByText("Couldn't save the profile — retrying.", {}, { timeout: 3000 })).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText("Couldn't save the profile — retrying.")).not.toBeInTheDocument(), { timeout: 4000 });
    expect(saves(seen)).toEqual(['Mine.', 'Mine.']);
    expect(box().value).toBe('Mine.');
  }, 10_000);

  it('emptied, it stays empty — though a save would fall back on the last draft, and says so', async () => {
    const seen = recordRequests();
    serve({}, { drafts: 1, edited: '# Bea\n\nMine.' });
    await openProfile();
    await shows('# Bea\n\nMine.');
    const before = reads(seen);
    fireEvent.change(box(), { target: { value: '' } });
    await waitFor(() => expect(saves(seen)).toEqual(['']), { timeout: 3000 });
    await waitFor(() => expect(reads(seen)).toBeGreaterThan(before));
    await sleep(200);
    expect(box().value).toBe('');
    expect(screen.getByText('Left empty, the last draft your LLM wrote is what gets saved.')).toBeInTheDocument();
  });

  it('Insert template is there for an empty text only, and the text is the person\'s from then on', async () => {
    const seen = recordRequests();
    serve();
    await openProfile();
    expect(screen.getByText('You can skip this: a blank profile is saved, to be filled in later.')).toBeInTheDocument();
    await userEvent.click(button('Insert template'));
    expect(box()).toHaveFocus();
    expect(box().value).toMatch(/^# Bea\n/);
    for (const heading of ['## Personality & voice', '## Behaviour & running gags', '## World & style', "## Do / Don't"]) expect(box().value).toContain(heading);
    expect(box().value).not.toContain('Appearance');
    expect(screen.queryByRole('button', { name: 'Insert template' })).not.toBeInTheDocument();
    await waitFor(() => expect(saves(seen)).toEqual([box().value]), { timeout: 3000 });
    expect(asks(seen)).toEqual([]);
  });

  it('says when a save will cut the end off, and keeps back what the server would not take', async () => {
    const seen = recordRequests();
    serve();
    await openProfile();
    fireEvent.change(box(), { target: { value: 'x'.repeat(PROFILE_SAVE_MAX - 1) } });
    expect(screen.queryByText(/the end will be cut off/)).not.toBeInTheDocument();
    fireEvent.change(box(), { target: { value: 'x'.repeat(PROFILE_SAVE_MAX) } });
    expect(screen.getByText(/the end will be cut off/)).toBeInTheDocument();
    fireEvent.change(box(), { target: { value: 'x'.repeat(PROFILE_EDIT_MAX + 1) } });
    expect(screen.getByRole('alert')).toHaveTextContent(`The profile is ${PROFILE_EDIT_MAX + 1} characters long and the limit is ${PROFILE_EDIT_MAX}`);
    await sleep(1000);
    expect(saves(seen)).toEqual([]);
    fireEvent.change(box(), { target: { value: 'x'.repeat(PROFILE_EDIT_MAX) } });
    await waitFor(() => expect(saves(seen)).toHaveLength(1), { timeout: 3000 });
  });

  it('after a rename it says how often the profile still uses the old name', async () => {
    serve({ brief: { name: 'Bo', description: 'd', look: '', style: 'anime' } }, { edited: '# Bea\n\nBea hums to Beatrix.' });
    await openProfile();
    expect(await screen.findByText('The profile still says “Bea” in 2 places.')).toBeInTheDocument();
  });

  it('a text that cannot be read cannot be edited over', async () => {
    const seen = recordRequests();
    serve({}, { drafts: 1 });
    let broken = true;
    server.use(http.get('/api/cast/drafts/:id/profile', () => (broken ? refusal(409, 'profile/draft-1.md is far past any profile') : HttpResponse.json(makeCastProfile({ state: 'ready', source: 'profile/draft-1.md', file: 'profile/draft-1.md', text: drafted(1) })))));
    await openProfile();
    expect(await screen.findByRole('alert')).toHaveTextContent('The profile could not be read — profile/draft-1.md is far past any profile');
    expect(box()).toHaveAttribute('readonly');
    expect(button('Draft again')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Insert template' })).not.toBeInTheDocument();
    broken = false;
    await userEvent.click(button('Try again'));
    await shows(drafted(1));
    expect(changesIn(seen)).toEqual([]);
  });
});

describe('Profile on /cast/new', () => {
  const brief = { name: 'Bea', description: 'A night-shift baker', look: 'silver hair', style: 'anime', model: null };
  async function openNew(over: Partial<typeof brief> = {}) {
    localStorage.setItem('kva-cast-brief', JSON.stringify({ ...brief, ...over }));
    renderCreator('/cast/new');
    await stepHeading('describe');
    await userEvent.click(stepButton('Profile'));
    await focusedOnStep('profile');
  }
  const creates = (seen: SeenRequest[]) => requestsTo(seen, 'POST', '/api/cast/drafts').map((r) => r.json);
  /** Creating answers with the draft, as the server does. */
  const creatable = () => server.use(http.post('/api/cast/drafts', () => HttpResponse.json({ draft: makeCastDraft({ images: [], batches: [] }) }, { status: 201 })));

  it('the click creates the draft, then asks, once each — and the address is the draft\'s', async () => {
    const seen = recordRequests();
    const { land } = serve({ images: [], batches: [] });
    creatable();
    await openNew();
    expect(screen.getByText(COST)).toBeInTheDocument();
    expect(changesIn(seen)).toEqual([]);
    pressTwice(button('Draft the profile'));
    await arrivedAt(PATH);
    expect(cameBy()).toBe('REPLACE');
    await focusedOnStep('profile');
    await working();
    expect(creates(seen)).toEqual([{ kind: 'scratch', name: 'Bea', description: 'A night-shift baker', look: 'silver hair', style: 'anime' }]);
    expect(asks(seen)).toEqual([expect.stringMatching(CLIENT_TOKEN_RE)]);
    expect(changesIn(seen).map((r) => r.path), 'no image order').toEqual(['/api/cast/drafts', PROFILE]);
    expect([localStorage.getItem('kva-cast-last-draft'), localStorage.getItem('kva-cast-brief')]).toEqual([D, null]);
    land();
    await shows(drafted(1));
  });

  it('an answer that got lost is said on the draft, and Retry there is the same request', async () => {
    const seen = recordRequests();
    const { ask } = serve({ images: [], batches: [] });
    creatable();
    let calls = 0;
    server.use(http.post('/api/cast/drafts/:id/profile', () => { calls += 1; return calls === 1 ? refusal(502, 'bad gateway') : ask(); }));
    await openNew();
    await userEvent.click(button('Draft the profile'));
    await arrivedAt(PATH);
    expect(await screen.findByRole('alert')).toHaveTextContent('No clear answer came back (bad gateway)');
    await sleep(300);
    expect(asks(seen)).toHaveLength(1);
    await userEvent.click(await ready('Retry'));
    await working();
    const [first, second] = asks(seen);
    expect(second).toBe(first);
    const original = { clientToken: first, expect: { updatedAt: makeCastDraft().updatedAt, textRev: null } };
    expect(requestsTo(seen, 'POST', PROFILE).map((r) => r.json)).toEqual([original, original]);
    expect(creates(seen)).toHaveLength(1);
  });

  it('a draft that cannot be created is said in place, and the LLM is not asked', async () => {
    const seen = recordRequests();
    server.use(http.post('/api/cast/drafts', () => refusal(409, 'a character profile bea.md already exists', 'pick another name')));
    await openNew();
    await userEvent.click(button('Draft the profile'));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't start the draft — a character profile bea.md already exists — pick another name");
    expect(changesIn(seen)).toHaveLength(1);
    expect(here()).toBe('/cast/new');
    await ready('Draft the profile');
  });

  it('needs a name for that, which is kept with the brief', async () => {
    const seen = recordRequests();
    await openNew({ name: '' });
    expect(button('Draft the profile')).toBeDisabled();
    await userEvent.type(screen.getByRole('textbox', { name: 'Name' }), 'Gull');
    await ready('Draft the profile');
    expect(localStorage.getItem('kva-cast-brief')).toContain('"name":"Gull"');
    expect(changesIn(seen)).toEqual([]);
  });

  it('Write it yourself makes the draft to write into, and asks nobody', async () => {
    const seen = recordRequests();
    serve({ images: [], batches: [] });
    creatable();
    await openNew();
    expect(screen.queryByRole('textbox', { name: 'Profile text' }), 'nothing typed here could be saved yet').not.toBeInTheDocument();
    await userEvent.click(button('Write it yourself'));
    await arrivedAt(PATH);
    await focusedOnStep('profile');
    await userEvent.type(box(), '# Bea');
    await waitFor(() => expect(saves(seen)).toEqual(['# Bea']), { timeout: 3000 });
    expect(creates(seen)).toHaveLength(1);
    expect(asks(seen)).toEqual([]);
  });

  it('someone who has left meanwhile is not fetched back', async () => {
    const seen = recordRequests();
    serve({ images: [], batches: [] });
    const { open, opened } = gate();
    server.use(http.post('/api/cast/drafts', async () => { await opened; return HttpResponse.json({ draft: makeCastDraft() }, { status: 201 }); }));
    await openNew();
    await userEvent.click(button('Draft the profile'));
    await userEvent.click(button('Cast'));
    await arrivedAt('/cast');
    open();
    await waitFor(() => expect(asks(seen)).toHaveLength(1));
    await sleep(100);
    expect(here()).toBe('/cast');
  });
});
