// The creator's frame: where a draft resumes, how the steps open, and what the rail at its side says
// about the character so far (ux-spec §3.0, §3.7 "Returning to a draft", §5.3).
//
// SPEC (A3-3):
//   · /cast/drafts/:id opens on its last step — the one remembered for that draft
//     (localStorage 'kva-cast-step:<id>'), else the derived one — with the step's h2 focused; every
//     step change remembers itself and moves the focus the same way
//   · a locked step stays put and says why; the 'Cast' button goes back to /cast; an unknown draft is a
//     plain "not found" with a way back
//   · the rail (aside 'Character so far') shows the name, the style, the model and provider, the spend
//     (castSpendLabel) and — only when something was refused or is unconfirmed — what may have been
//     billed; the LLM is 'not counted here'. No look yet says so. 'Discard draft' exists only once a
//     draft does.
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { http, HttpResponse, server } from '../test/msw';
import { CAST_DRAFT_ID as D, makeCastDraft, makeCastImage } from '../test/fixtures';
import { textWith } from '../test/text';
import { PAID_CONFIRMED, installStorage } from '../test/storage';
import { arrivedAt, focusedOnStep, rail, railButton, renderCreator, stepButton, stepHeading } from '../test/creator';
import type { CastDraft } from '../../../shared/api-types';

const DRAFT_PATH = `/cast/drafts/${D}`;
const STEP_KEY = `kva-cast-step:${D}`;
const serve = (draft: CastDraft) => server.use(http.get('/api/cast/drafts/:id', () => HttpResponse.json({ draft })));
const chosen = (over: Partial<CastDraft> = {}) => makeCastDraft({ selection: { hero: 'i002', views: [], descriptions: {} }, ...over });

let restoreStorage: () => void;
beforeEach(() => { restoreStorage = installStorage(PAID_CONFIRMED); });
afterEach(() => restoreStorage());

describe('CastCreator — opening a draft', () => {
  it('with looks and none chosen it opens on Look, heading focused', async () => {
    renderCreator(DRAFT_PATH);
    await stepHeading('look');
    await focusedOnStep('look');
    expect(screen.getByRole('heading', { level: 1, name: 'Bea' })).toBeInTheDocument();
    expect(stepButton('Look')).toHaveAttribute('aria-current', 'step');
  });

  it('with nothing generated it opens on Describe, and with a chosen look on Views', async () => {
    serve(makeCastDraft({ images: [], batches: [] }));
    const first = renderCreator(DRAFT_PATH);
    await focusedOnStep('describe');
    first.unmount();
    serve(chosen());
    renderCreator(DRAFT_PATH);
    await focusedOnStep('views');
  });

  it('a reload reopens the step the person left, and every step change is remembered', async () => {
    localStorage.setItem(STEP_KEY, 'profile');
    const first = renderCreator(DRAFT_PATH);
    await focusedOnStep('profile');
    await userEvent.click(stepButton('Save'));
    await focusedOnStep('save');
    expect(localStorage.getItem(STEP_KEY)).toBe('save');
    first.unmount();
    renderCreator(DRAFT_PATH);
    await focusedOnStep('save');
  });

  it('an unnamed draft is still a new character', async () => {
    serve(makeCastDraft({ brief: { name: '', description: 'A night-shift baker', look: '', style: '3d-animated' } }));
    renderCreator(DRAFT_PATH);
    expect(await screen.findByRole('heading', { level: 1, name: 'New character' })).toBeInTheDocument();
  });

  it('a draft that is gone says so, with a way back', async () => {
    server.use(http.get('/api/cast/drafts/:id', () => HttpResponse.json({ error: 'no such draft', hint: 'GET /api/cast/drafts lists them' }, { status: 404 })));
    renderCreator(DRAFT_PATH);
    expect((await screen.findAllByText(textWith(/no such draft|draft (is gone|was not found|isn't here)/i))).length).toBeGreaterThan(0);
    await userEvent.click(screen.queryByRole('link', { name: /cast/i }) ?? screen.getByRole('button', { name: /cast/i }));
    await arrivedAt('/cast');
  });
});

describe('CastCreator — moving between steps', () => {
  it('a step that needs something first stays put and says what', async () => {
    renderCreator(DRAFT_PATH);
    await focusedOnStep('look');
    const views = stepButton('Views');
    expect(views).toHaveAttribute('aria-disabled', 'true');
    const reason = (views.getAttribute('aria-describedby') ?? '').split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? '').join(' ');
    expect(reason).toContain('Choose a look first.');
    await userEvent.click(views);
    expect(screen.getByRole('heading', { level: 2, name: 'Pick a look' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 2, name: 'Reference views' })).not.toBeInTheDocument();
  });

  it('Look and Profile wait for a description on a new character', async () => {
    renderCreator('/cast/new');
    await stepHeading('describe');
    for (const label of ['Look', 'Profile']) {
      const reason = (stepButton(label).getAttribute('aria-describedby') ?? '').split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? '').join(' ');
      expect(reason, label).toContain('Write a description first.');
    }
    await userEvent.type(screen.getByLabelText(/who are they/i), 'A night-shift baker');
    await waitFor(() => expect(stepButton('Look')).not.toHaveAttribute('aria-disabled', 'true'));
  });

  it('the Cast button goes back to the Cast page', async () => {
    renderCreator(DRAFT_PATH);
    await focusedOnStep('look');
    await userEvent.click(screen.getByRole('button', { name: 'Cast' }));
    await arrivedAt('/cast');
  });
});

describe('CastCreator — the rail', () => {
  it('says who this is and what it has cost so far — images only, the LLM never counted', async () => {
    renderCreator(DRAFT_PATH);
    await focusedOnStep('look');
    const side = within(rail());
    expect(side.getByText('Bea')).toBeInTheDocument();
    expect(side.getByText(textWith('3D animated'))).toBeInTheDocument();
    expect(side.getByText(textWith(/GPT Image 2\.6 Sunburst.*fal\.ai/))).toBeInTheDocument();
    expect(side.getByText(textWith('≈ $0.11'))).toBeInTheDocument();
    expect(side.getByText(textWith('your LLM — not counted here'))).toBeInTheDocument();
    expect(side.queryByText(textWith(/may have billed/i))).not.toBeInTheDocument();
    expect(side.getByText(textWith('No look yet')), 'nothing selected, nothing chosen').toBeInTheDocument();
  });

  it('a refused or unconfirmed image may still have been billed — said, with how much', async () => {
    serve(makeCastDraft({
      images: [
        makeCastImage({ id: 'i001' }),
        makeCastImage({ id: 'i002', status: 'refused', error: { kind: 'refused', message: 'content policy' } }),
        makeCastImage({ id: 'i003', status: 'abandoned', error: { kind: 'ambiguous', message: 'no answer' } }),
      ],
    }));
    renderCreator(DRAFT_PATH);
    await focusedOnStep('look');
    const facts = [...rail().querySelectorAll('dl > div')].map((row) => [...row.children].map((c) => c.textContent));
    expect(facts.slice(4, 6), 'the sum, and the part of it that is in doubt').toEqual([['spent so far', '≈ $0.16'], ['may have billed', '≈ $0.11 of that — 1 refused, 1 unconfirmed']]);
  });

  it('shows the chosen look, and offers to discard only once a draft exists', async () => {
    serve(chosen());
    const draft = renderCreator(DRAFT_PATH);
    await focusedOnStep('views');
    const preview = within(rail()).getAllByRole('img').find((img) => /Bea|look/i.test(img.getAttribute('alt') ?? ''));
    expect(preview).toHaveAttribute('src', makeCastImage({ id: 'i002' }).url!);
    expect(railButton(/discard draft/i)).toBeInTheDocument();
    draft.unmount();

    renderCreator('/cast/new');
    await stepHeading('describe');
    expect(screen.queryByRole('button', { name: /discard draft/i }), 'in neither copy').not.toBeInTheDocument();
    expect(within(rail()).getByText(textWith('nothing yet'))).toBeInTheDocument();
  });
});
