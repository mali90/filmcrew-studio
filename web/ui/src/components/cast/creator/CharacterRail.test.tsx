// The rail at the side of every creator step (ux-spec §3.0, §5.3). It is where the person reads what
// the character has cost, so its figures come from the draft's totals alone, and an image from the API
// alone.
//
// SPEC (A3-3):
//   · the preview is the selected candidate, else the chosen look, drawn from the API's url; without
//     one it says 'No look yet'
//   · spent so far is castSpendLabel(totals): a price nobody published is said, never $0; 'may have
//     billed' appears only for refused or unconfirmed images; the LLM is 'not counted here'
//   · the forward button that cannot be used says why; 'Discard draft' exists only once a draft does
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { CastDraft } from '../../../../../shared/api-types';
import { makeCastDraft, makeCastImage } from '../../../test/fixtures';
import { pageText } from '../../../test/text';
import { CharacterRail } from './CharacterRail';

const chosen = (hero: string | null, over: Partial<CastDraft> = {}) => makeCastDraft({ selection: { hero, views: [], descriptions: {} }, ...over });
function mount(draft: CastDraft | null, over: Partial<Parameters<typeof CharacterRail>[0]> = {}) {
  return render(
    <CharacterRail
      draft={draft}
      brief={draft?.brief ?? { name: '', style: '3d-animated' }}
      modelName="GPT Image 2.6 Sunburst on fal.ai"
      {...over}
    />,
  );
}
/** The fact beside a label, or null when the rail has no such row. */
const fact = (label: string) => screen.queryByText(label, { selector: 'dt' })?.nextElementSibling?.textContent ?? null;
const images = () => screen.queryAllByRole('img').map((img) => img.getAttribute('src'));

describe('CharacterRail — the preview', () => {
  it('is the chosen look, from the API\'s url', () => {
    mount(chosen('i002'));
    expect(screen.getByRole('img', { name: 'Look 2, batch 1' })).toHaveAttribute('src', makeCastImage({ id: 'i002' }).url!);
    expect(screen.getByText('Chosen look')).toBeInTheDocument();
  });

  it('is the selected candidate while the person is comparing', () => {
    mount(chosen('i002'), { selected: makeCastImage({ id: 'i001' }) });
    expect(screen.getByRole('img', { name: 'Look 1, batch 1' })).toHaveAttribute('src', makeCastImage({ id: 'i001' }).url!);
    expect(screen.getByText('Selected · Look 1, batch 1')).toBeInTheDocument();
    expect(screen.queryByText('Chosen look')).not.toBeInTheDocument();
  });

  it('an image the API gives no url for is no look — no address is made up for it', () => {
    mount(chosen('i002', { images: [makeCastImage({ id: 'i001' }), makeCastImage({ id: 'i002', url: null })] }));
    expect(screen.getByText('No look yet')).toBeInTheDocument();
    expect(images()).toEqual([]);
  });

  it('before anything is chosen there is none', () => {
    mount(chosen(null));
    expect(screen.getByText('No look yet')).toBeInTheDocument();
    expect(images()).toEqual([]);
  });
});

describe('CharacterRail — the facts', () => {
  it('names the style, the model and where the set and the profile stand', () => {
    const view = makeCastImage({ id: 'i005', role: 'view', view: 'three-quarter', parentId: 'i002' });
    const draft = chosen('i002');
    mount({
      ...draft, images: [...draft.images, view], selection: { hero: 'i002', views: ['i005'], descriptions: {} },
      profile: { ...draft.profile, state: 'ready' },
    });
    expect(screen.getByText('Bea')).toBeInTheDocument();
    expect(fact('style')).toBe('3D animated');
    expect(fact('image model')).toBe('GPT Image 2.6 Sunburst on fal.ai');
    expect(fact('views')).toBe('2 of 4');
    expect(fact('profile')).toBe('drafted');
    expect(fact('profile draft')).toBe('your LLM — not counted here');
    const set = within(screen.getByRole('list', { name: 'The set so far' })).getAllByRole('img');
    expect(set.map((img) => [img.getAttribute('alt'), img.getAttribute('src')])).toEqual([
      ['Front view', makeCastImage({ id: 'i002' }).url], ['Three-quarter view', view.url],
    ]);
  });

  it('what it has cost is the draft\'s own totals: billed and estimated apart', () => {
    const totals = { ...makeCastDraft().totals, billedUsd: 0.15, estUsd: 0.2108 };
    mount(makeCastDraft({ totals }));
    expect(fact('spent so far')).toBe('$0.15 billed + ≈ $0.21 est.');
    expect(fact('may have billed'), 'nothing refused, nothing unconfirmed').toBeNull();
  });

  it('a price nobody published is said — never $0', () => {
    mount(makeCastDraft({ totals: { ...makeCastDraft().totals, estUsd: 0, unpriced: true } }));
    expect(fact('spent so far')).toBe('unpriced images');
    expect(pageText()).not.toMatch(/\$0/);
  });

  it('refused and unconfirmed images may have been billed, and it says how much', () => {
    const totals = { ...makeCastDraft().totals, mayHaveBilledUsd: 0.1054, counts: { refused: 1, unconfirmed: 1 } };
    mount(makeCastDraft({ totals }));
    expect(fact('may have billed')).toBe('≈ $0.11 of that — 1 refused, 1 unconfirmed');
  });

  it('before a draft nothing has been spent', () => {
    mount(null, { modelName: null });
    expect(screen.getByText('New character')).toBeInTheDocument();
    expect(fact('spent so far')).toBe('nothing yet');
    expect(fact('image model')).toBe('—');
    expect(fact('views')).toBe('0 of 4');
  });
});

describe('CharacterRail — what it offers', () => {
  it('the way forward, or what has to happen first', async () => {
    const onClick = vi.fn();
    const view = mount(makeCastDraft(), { forward: { label: 'Use this look', onClick, blocked: 'Choose a look first.' } });
    const button = screen.getByRole('button', { name: 'Use this look' });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription('Choose a look first.');
    view.unmount();

    mount(makeCastDraft(), { forward: { label: 'Use this look', onClick } });
    await userEvent.click(screen.getByRole('button', { name: 'Use this look' }));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('discarding only once a draft exists', async () => {
    const onDiscard = vi.fn();
    const before = mount(null, { onDiscard, autosave: 'Not saved yet' });
    expect(screen.queryByRole('button', { name: 'Discard draft' })).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Not saved yet');
    before.unmount();

    mount(makeCastDraft(), { onDiscard });
    await userEvent.click(screen.getByRole('button', { name: 'Discard draft' }));
    expect(onDiscard).toHaveBeenCalledTimes(1);
  });
});
