// A step's lock is asked where the step is OPENED, on a new character and on a draft alike, so a button that
// forgets to ask opens nothing. And none is dead without a word: the two that can lead to a locked step are off
// while it is, and say why.
//
// Describe stands aside here for a step with one button per step, none of which looks at a lock. (That the stepper
// and the way forward respect the locks is in CastCreator.frame.test.tsx.)
import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CastDraft } from '../../../shared/api-types';
import { CREATOR_STEPS } from '../components/cast/creator/creator-steps';
import type { StepProps } from '../components/cast/creator/step-props';
import { arrivedAt, focusedOnStep, renderCreator, stepHeading } from '../test/creator';
import { CAST_DRAFT_ID as D, makeCastDraft } from '../test/fixtures';
import { http, HttpResponse, server } from '../test/msw';
import { installStorage, PAID_CONFIRMED } from '../test/storage';

vi.mock('../components/cast/creator/DescribeStep', () => ({
  DescribeStep: ({ go }: StepProps) => CREATOR_STEPS.map(({ key }) => <button key={key} onClick={() => go(key)}>open {key}</button>),
}));

const PATH = `/cast/drafts/${D}`;
const STEP = `kva-cast-step:${D}`;
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const isOpen = (name: string) => screen.queryByRole('heading', { level: 2, name }) !== null;
const chosen = (over: Partial<CastDraft> = {}) => makeCastDraft({ selection: { hero: 'i002', views: [], descriptions: {} }, ...over });
const serve = (draft: CastDraft) => server.use(http.get('/api/cast/drafts/:id', () => HttpResponse.json({ draft })));
async function openDraft(draft: CastDraft, step: 'describe' | 'views' | 'save') {
  serve(draft);
  localStorage.setItem(STEP, step);
  const page = renderCreator(PATH);
  await focusedOnStep(step);
  return page;
}

let restoreStorage: () => void;
beforeEach(() => { restoreStorage = installStorage(PAID_CONFIRMED); });
afterEach(() => restoreStorage());

describe('CastCreator — a locked step', () => {
  it('does not open on a new character, whoever asks', async () => {
    renderCreator('/cast/new');
    await stepHeading('describe');
    for (const step of ['look', 'views', 'profile']) {
      await userEvent.click(button(`open ${step}`));
      expect(isOpen('Describe them'), step).toBe(true);
    }
    await userEvent.click(button('open save'));
    await focusedOnStep('save');
  });

  it('does not open on a draft, whoever asks, and is not remembered as the one left open', async () => {
    await openDraft(makeCastDraft(), 'describe');
    await userEvent.click(button('open views'));
    expect(isOpen('Describe them')).toBe(true);
    expect(localStorage.getItem(STEP)).toBe('describe');
    await userEvent.click(button('open look'));
    await focusedOnStep('look');
  });

  it('is judged by the newest draft, not by the one on screen', async () => {
    const { client } = await openDraft(makeCastDraft(), 'describe');
    serve(chosen());
    act(() => {
      client.setQueryData(['cast-draft', D], { draft: chosen() }); // as a look is, the moment it is chosen …
      button('open views').click(); // … and before the page has been drawn again
    });
    await focusedOnStep('views');
  });
});

describe('CastCreator — a button that leads to a locked step', () => {
  const says = (name: string, reason: string) => {
    expect(button(name)).toBeDisabled();
    expect(button(name)).toHaveAccessibleDescription(reason);
    expect(screen.getAllByText(reason).some((el) => button(name).getAttribute('aria-describedby') === el.id), 'on the page, not only for a screen reader').toBe(true);
  };

  it('"Edit the profile" is off without a description, and says so; with one it opens the profile', async () => {
    const blank = renderCreator('/cast/new');
    await userEvent.click(await screen.findByRole('button', { name: 'open save' }));
    await focusedOnStep('save');
    says('Edit the profile', 'Write a description first.');
    blank.unmount();

    localStorage.setItem('kva-cast-brief', JSON.stringify({ description: 'A night-shift baker' }));
    renderCreator('/cast/new');
    await userEvent.click(await screen.findByRole('button', { name: 'open save' }));
    await focusedOnStep('save');
    expect(button('Edit the profile')).not.toHaveAttribute('aria-describedby');
    await userEvent.click(button('Edit the profile'));
    await focusedOnStep('profile');
    await arrivedAt('/cast/new');
  });

  it('"Change look" is off while the look has no description to go by, and says so', async () => {
    const draft = chosen();
    const undescribed = await openDraft({ ...draft, brief: { ...draft.brief, description: '' } }, 'views');
    await userEvent.click(button(/^front view/i));
    says('Change look', 'Write a description first.');
    undescribed.unmount();

    await openDraft(draft, 'views');
    await userEvent.click(button(/^front view/i));
    expect(button('Change look')).not.toHaveAttribute('aria-describedby');
    await userEvent.click(button('Change look'));
    await focusedOnStep('look');
  });
});
