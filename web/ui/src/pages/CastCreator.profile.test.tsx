// Step 4 — the profile, the one step that can call the person's LLM. It costs LLM usage, never
// images: the button carries no price and the copy says what it uses — and it is never called free.
//
// SPEC (A3-7, ux-spec §3.4, §5.1):
//   · 'Draft the profile' has no price and says 'Uses your LLM, no image spend'; nothing on the step
//     says "free"; a click is ONE POST …/profile with a clientToken, however often it is clicked
//   · 'Draft again' is a new request: a fresh token
//   · the text is the person's: editing saves it with PUT {markdown, expect}, debounced into one write with
//     the whole text; while a draft is being written the text cannot be edited (the server would refuse)
//   · with nothing drafted or written the text is empty and 'Insert template' fills in Wren's headings
//   · drafting needs a name — asked for here when it is missing
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CastDraft } from '../../../shared/api-types';
import { http, HttpResponse, server } from '../test/msw';
import { CAST_DRAFT_ID as D, makeCastDraft, makeCastProfile, textRevOf } from '../test/fixtures';
import { MockEventSource } from '../test/mock-event-source';
import { TOKEN, changesIn, ordersIn, recordRequests, requestsTo } from '../test/cast';
import { pageText, textWith } from '../test/text';
import { PAID_CONFIRMED, installStorage } from '../test/storage';
import { focusedOnStep, renderCreator } from '../test/creator';

const PROFILE = `/api/cast/drafts/${D}/profile`;
const DRAFTED = '# Bea\n\nBea bakes through the night.\n\n## Personality & voice\n\nWarm and quick.\n';
const ready: CastDraft['profile'] = { state: 'ready', jobId: null, drafts: [{ n: 1, file: 'profile/draft-1.md' }], file: 'profile/draft-1.md', error: null };
const text = () => screen.getByRole('textbox', { name: /profile/i }) as HTMLTextAreaElement;

/** The draft and its profile text, changeable between requests. */
function open(draft: CastDraft = makeCastDraft(), profile = makeCastProfile()) {
  const state = { draft, profile };
  server.use(
    http.get('/api/cast/drafts/:id', () => HttpResponse.json({ draft: state.draft })),
    http.get('/api/cast/drafts/:id/profile', () => HttpResponse.json(state.profile)),
    http.post('/api/cast/drafts/:id/profile', () => {
      state.draft = { ...state.draft, profile: { ...state.draft.profile, state: 'queued', jobId: `cast:${D}/p1` } };
      return HttpResponse.json({ queued: { id: 'j3', position: 0 }, profile: state.draft.profile, note: 'Uses your LLM, no image spend' }, { status: 202 });
    }),
    http.put('/api/cast/drafts/:id/profile', async ({ request }) => {
      const { markdown } = (await request.json()) as { markdown: string };
      state.profile = makeCastProfile({ state: 'edited', file: 'profile/edited.md', source: 'profile/edited.md', text: markdown, rev: 'd'.repeat(64) });
      state.draft = { ...state.draft, profile: { ...state.draft.profile, state: 'edited', file: 'profile/edited.md' } };
      return HttpResponse.json({ draft: state.draft, textRev: state.profile.textRev });
    }),
  );
  localStorage.setItem(`kva-cast-step:${D}`, 'profile');
  renderCreator(`/cast/drafts/${D}`);
  return focusedOnStep('profile').then(() => state);
}
const drafts = (seen: ReturnType<typeof recordRequests>) => requestsTo(seen, 'POST', PROFILE);
const edits = (seen: ReturnType<typeof recordRequests>) => requestsTo(seen, 'PUT', PROFILE);

let restoreStorage: () => void;
beforeEach(() => { restoreStorage = installStorage(PAID_CONFIRMED); });
afterEach(() => restoreStorage());

describe('CastCreator — drafting the profile with the LLM', () => {
  it('says what it uses and costs no image money — and never calls it free', async () => {
    await open();
    const button = screen.getByRole('button', { name: /draft the profile/i });
    expect(button).not.toHaveTextContent('$');
    expect(screen.getByText(textWith('Uses your LLM, no image spend'))).toBeInTheDocument();
    expect(pageText()).not.toMatch(/\bfree\b/i);
  });

  it('one click is one LLM call, double-clicked or not, and no image request', async () => {
    const seen = recordRequests();
    const { draft } = await open();
    const button = screen.getByRole('button', { name: /draft the profile/i });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(drafts(seen)).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 100));
    expect(drafts(seen)).toHaveLength(1);
    expect(drafts(seen)[0]!.json).toEqual({ clientToken: expect.stringMatching(TOKEN), expect: { updatedAt: draft.updatedAt, textRev: null } });
    expect(ordersIn(seen)).toHaveLength(0);
    expect(changesIn(seen).every((r) => r.path === PROFILE)).toBe(true);
  });

  it('Draft again asks again with a new token', async () => {
    const seen = recordRequests();
    const state = await open(makeCastDraft({ profile: ready }), makeCastProfile({ state: 'ready', file: 'profile/draft-1.md', source: 'profile/draft-1.md', text: DRAFTED }));
    await waitFor(() => expect(text().value).toBe(DRAFTED));
    await userEvent.click(screen.getByRole('button', { name: /draft again/i }));
    await waitFor(() => expect(drafts(seen)).toHaveLength(1));
    await screen.findByText(textWith(/drafting the profile|waiting for the planner/i));
    state.draft = { ...state.draft, profile: ready }; // the second draft landed, and the stream says so
    act(() => { MockEventSource.emit(`/api/cast/drafts/${D}/events`, { type: 'profile', draftId: D, state: 'ready' }); });
    await userEvent.click(await screen.findByRole('button', { name: /draft again/i }, { timeout: 3000 }));
    await waitFor(() => expect(drafts(seen)).toHaveLength(2));
    const [first, second] = drafts(seen).map((r) => (r.json as { clientToken: string }).clientToken);
    expect(first).not.toBe(second);
  });
});

describe('CastCreator — the profile text', () => {
  it('an edit is saved once, whole, after the typing stops', async () => {
    const seen = recordRequests();
    await open(makeCastDraft({ profile: ready }), makeCastProfile({ state: 'ready', file: 'profile/draft-1.md', source: 'profile/draft-1.md', text: DRAFTED }));
    await waitFor(() => expect(text().value).toBe(DRAFTED));
    await userEvent.type(text(), 'She hums.');
    expect(edits(seen), 'not one write per keystroke').toHaveLength(0);
    await waitFor(() => expect(edits(seen)).toHaveLength(1), { timeout: 3000 });
    expect(edits(seen)[0]!.json, 'and it says which text it replaces').toEqual({ markdown: `${DRAFTED}She hums.`, expect: textRevOf(DRAFTED) });
    await new Promise((r) => setTimeout(r, 1200));
    expect(edits(seen)).toHaveLength(1);
  });

  it('while a draft is being written the text cannot be edited', async () => {
    const seen = recordRequests();
    await open(
      makeCastDraft({ profile: { ...ready, state: 'running', jobId: `cast:${D}/p2` } }),
      makeCastProfile({ state: 'running', file: 'profile/draft-1.md', source: 'profile/draft-1.md', text: DRAFTED }),
    );
    await waitFor(() => expect(text().value).toBe(DRAFTED));
    expect(text().disabled || text().readOnly).toBe(true);
    await userEvent.type(text(), 'x').catch(() => {});
    await new Promise((r) => setTimeout(r, 1200));
    expect(edits(seen)).toHaveLength(0);
    expect(screen.getByText(textWith(/drafting the profile|waiting for the planner/i))).toBeInTheDocument();
  });

  it('Insert template fills in Wren\'s headings, with no appearance section, and saves it', async () => {
    const seen = recordRequests();
    await open();
    await waitFor(() => expect(text().value).toBe(''));
    await userEvent.click(screen.getByRole('button', { name: /insert template/i }));
    expect(text().value).toContain('## Personality & voice');
    expect(text().value).toContain("## Do / Don't");
    expect(text().value).not.toMatch(/appearance|wardrobe/i);
    expect(screen.queryByRole('button', { name: /insert template/i })).not.toBeInTheDocument();
    await waitFor(() => expect(edits(seen)).toHaveLength(1), { timeout: 3000 });
    expect((edits(seen)[0]!.json as { markdown: string }).markdown).toBe(text().value);
  });

  it('drafting needs a name, asked for right here', async () => {
    const seen = recordRequests();
    await open(makeCastDraft({ brief: { name: '', description: 'A night-shift baker', look: '', style: '3d-animated' } }));
    expect(screen.getByRole('button', { name: /draft the profile/i })).toBeDisabled();
    expect(screen.getByRole('textbox', { name: /name/i })).toBeInTheDocument();
    expect(drafts(seen)).toHaveLength(0);
  });
});
