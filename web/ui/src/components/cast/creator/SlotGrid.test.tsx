// The set as a grid of slots: what each one says, and how one is picked. (Which slots there are and what
// state they are in is lib/cast-slots.test.ts; what the buttons send is ViewsStep.test.tsx.)
//
// SPEC (A3-6, ux-spec §3.3, §7):
//   · a list; each slot is a toggle button named "Three-quarter view, done, take 2 of 2"
//   · picking one puts the other down; picking it again, or Escape, puts it down
//   · Front is badged 'Sent as the face'; slots 5–7 are tagged "Beyond Kling's four"; a view from an earlier
//     look says so
//   · pictures are fitted, not cropped, and are the API's own
//   · the last tile adds a view (the custom one with its words); with seven slots it reads 'Full' and is off
//   · a refusal says who refused and that it may still bill; only an outcome nobody knows has a button, and
//     that one is free
import { useState, type ReactNode } from 'react';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CastBatch, CastImage, CastViewId, CastViewRequest } from '../../../../../shared/api-types';
import { buildSlots, type Slot } from '../../../lib/cast-slots';
import { recordRequests } from '../../../test/cast';
import { makeCastBatch, makeCastDraft, makeCastImage } from '../../../test/fixtures';
import { installStorage } from '../../../test/storage';
import { textWith } from '../../../test/text';
import { PaidButton } from '../../run/review/PaidButton';
import { SlotGrid } from './SlotGrid';

const HERO = 'i002';
const LOOKS = [makeCastImage({ id: 'i001' }), makeCastImage({ id: HERO })];
const view = (id: string, v: CastViewId, over: Partial<CastImage> = {}) => makeCastImage({ id, batchId: 'b002', role: 'view', view: v, parentId: HERO, ...over });
const THREE = [view('i003', 'three-quarter'), view('i004', 'profile'), view('i005', 'full-body')];
const EXTRA = [view('i006', 'expression'), view('i007', 'back'), view('i008', 'custom')];
const slotsOf = (images: CastImage[], views: string[], batch: Partial<CastBatch> = {}, added: CastViewRequest[] = []) => buildSlots(makeCastDraft({
  images: [...LOOKS, ...images], batches: [makeCastBatch(), makeCastBatch({ id: 'b002', kind: 'views', imageIds: images.map((i) => i.id), ...batch })],
  selection: { hero: HERO, views, descriptions: {} },
}), added);
const ids = (images: CastImage[]) => images.map((i) => i.id);

function mount(slots: Slot[], { picked = null, readOnly = false, problem = null, row = null }: {
  picked?: CastViewId | null; readOnly?: boolean; problem?: string | null; row?: ReactNode;
} = {}) {
  const onAdd = vi.fn();
  const check = vi.fn();
  const picks: (string | null)[] = [];
  function Grid({ slots: shown }: { slots: Slot[] }) {
    const [selected, setSelected] = useState<string | null>(picked);
    return (
      <SlotGrid
        slots={shown}
        selected={selected}
        onSelect={(v) => { picks.push(v); setSelected(v); }}
        onAdd={readOnly ? undefined : onAdd}
        actions={{ check, isChecking: () => false, problemWith: () => problem }}
      >
        {selected && row}
      </SlotGrid>
    );
  }
  const ui = render(<Grid slots={slots} />);
  return { onAdd, check, picks, change: (next: Slot[]) => ui.rerender(<Grid slots={next} />) };
}
const slot = (name: string | RegExp) => screen.getByRole('button', { name });
const itemOf = (name: RegExp) => slot(name).closest('li') as HTMLElement;

let restoreStorage: () => void;
beforeEach(() => { restoreStorage = installStorage(); });
afterEach(() => restoreStorage());

describe('SlotGrid — what a slot says', () => {
  it('is a list of toggle buttons, each named for its view, its state and its take', async () => {
    const seen = recordRequests();
    mount(slotsOf([...THREE, view('i009', 'three-quarter')], ['i009', 'i004']));
    const list = screen.getByRole('list', { name: 'Reference views' });
    expect(within(list).getAllByRole('button', { pressed: false }).map((b) => b.getAttribute('aria-label'))).toEqual([
      'Front view, done', 'Three-quarter view, done, take 2 of 2', 'Profile view, done, take 1 of 1', 'Full body view, empty, 1 take kept, not in the set',
    ]);
    expect(itemOf(/^full body/i), 'it says the same to the eye, and shows no picture').toHaveTextContent('1 take kept, not in the set');
    expect(itemOf(/^full body/i).querySelector('img')).toBeNull();
    expect(slot('Three-quarter view, done, take 2 of 2')).toHaveAttribute('aria-pressed', 'false');
    expect(slot(/^three-quarter/i), 'what it cost is said with it').toHaveAccessibleDescription(/≈ \$0\.053/);
    expect(seen, 'looking at them asks for nothing').toEqual([]);
  });

  it('only the front is sent as the face', () => {
    mount(slotsOf(THREE, ids(THREE)));
    expect(within(itemOf(/^front/i)).getByText('Sent as the face')).toBeInTheDocument();
    expect(screen.getAllByText(textWith('Sent as the face'))).toHaveLength(1);
    expect(within(itemOf(/^front/i)).queryByText("Beyond Kling's four")).not.toBeInTheDocument();
  });

  it('slots five to seven are beyond what Kling sends', () => {
    mount(slotsOf([...THREE, ...EXTRA], ids([...THREE, ...EXTRA])));
    const tagged = screen.getAllByText("Beyond Kling's four").map((tag) => within(tag.closest('li')!).getByRole('button').getAttribute('data-view'));
    expect(tagged).toEqual(['expression', 'back', 'custom']);
  });

  it('counts pictures actually sent when a separate Front pushes Full body out of the first four', () => {
    const pictures = [view('i009', 'front'), ...THREE];
    mount(slotsOf(pictures, ids(pictures)));
    expect(itemOf(/^full body/i)).toHaveTextContent("Beyond Kling's four");
    expect(itemOf(/^additional front/i)).not.toHaveTextContent("Beyond Kling's four");
  });

  it('does not count empty places ahead of a selected expression', () => {
    mount(slotsOf([EXTRA[0]!], ['i006']));
    expect(itemOf(/^expression/i)).not.toHaveTextContent("Beyond Kling's four");
  });

  it('every picture is the API\'s own and fitted into its square: a portrait keeps its head and its feet', () => {
    mount(slotsOf(THREE, ids(THREE)));
    const body = slot(/^full body/i).querySelector('img')!;
    expect(body).toHaveAttribute('src', THREE[2]!.url!);
    expect(body).toHaveClass('object-contain', 'bg-stage', 'aspect-square');
    expect(body).not.toHaveClass('object-cover');
  });

  it('a view from an earlier look says so; one being redrawn keeps its picture', () => {
    const { change } = mount(slotsOf([view('i003', 'three-quarter', { parentId: 'i001' })], ['i003']));
    expect(within(itemOf(/^three-quarter/i)).getByText('From an earlier look')).toBeInTheDocument();
    change(slotsOf([THREE[0]!, view('i009', 'three-quarter', { status: 'submitted', url: null })], ['i003'], { state: 'running' }));
    expect(slot('Three-quarter view, drawing, take 1 of 1').querySelector('img')).toHaveAttribute('src', THREE[0]!.url!);
    expect(within(itemOf(/^three-quarter/i)).getByText('Drawing')).toBeInTheDocument();
  });

  it.each([
    ['empty', [], {}, 'Three-quarter view, empty', 'Head turned 45°'],
    ['queued', [view('i003', 'three-quarter', { status: 'pending', url: null })], { state: 'queued' }, 'Three-quarter view, queued', 'Queued'],
    ['drawing', [view('i003', 'three-quarter', { status: 'submitted', url: null })], { state: 'running' }, 'Three-quarter view, drawing', 'Drawing the three-quarter view…'],
    ['refused', [view('i003', 'three-quarter', { status: 'refused', url: null, error: { kind: 'refused', message: 'content_policy_violation: violence' } })], { state: 'failed' }, 'Three-quarter view, refused',
      "GPT Image 2.6 Sunburst on fal.ai refused this image — reason: violence. It may still bill — the provider doesn't say."],
    ['failed', [view('i003', 'three-quarter', { status: 'failed', url: null, provenance: { ...makeCastImage().provenance, submits: 0 }, error: { kind: 'validation', message: 'bad size' } })], { state: 'failed' }, 'Three-quarter view, failed',
      'fal.ai rejected this request — bad size. We never retry on our own.'],
    ['cancelled', [view('i003', 'three-quarter', { status: 'not-sent', url: null })], { state: 'cancelled' }, 'Three-quarter view, cancelled', 'Cancelled before sending — nothing billed.'],
  ] as [string, CastImage[], Partial<CastBatch>, string, string][])('%s: says so, and has no button of its own', (_state, images, batch, name, copy) => {
    mount(slotsOf(images, [], batch));
    const item = itemOf(/^three-quarter/i);
    expect(slot(name)).toBeInTheDocument();
    expect(item).toHaveTextContent(copy);
    expect(within(item).getAllByRole('button')).toHaveLength(1);
    expect(item.querySelector('img')).toBeNull();
  });

  it('an outcome nobody knows: it may have been billed, and checking is free', async () => {
    const lost = view('i003', 'three-quarter', { status: 'abandoned', url: null, error: { kind: 'transient', message: 'timed out' } });
    const { check, change } = mount(slotsOf([lost], [], { state: 'failed' }), { problem: "Couldn't check — busy" });
    const item = itemOf(/^three-quarter/i);
    expect(slot('Three-quarter view, outcome unknown')).toBeInTheDocument();
    expect(item).toHaveTextContent('fal.ai may have accepted this request, so it may have been billed. Check again fetches the result; it never sends a new request.');
    const button = within(item).getByRole('button', { name: 'Check again' });
    expect(button).not.toHaveTextContent('$');
    expect(button.parentElement!.closest('button'), 'a button in a button cannot be pressed').toBeNull();
    expect(within(item).getByRole('alert')).toHaveTextContent("Couldn't check — busy");
    await userEvent.click(button);
    expect(check.mock.calls).toEqual([['b002']]);
    change(slotsOf([THREE[0]!], ['i003']));
    expect(slot(/^three-quarter/i), 'the picture it fetched has the keyboard\'s place').toHaveFocus();
  });
});

describe('SlotGrid — picking one', () => {
  it('one at a time; picking it again puts it down', async () => {
    const { picks } = mount(slotsOf(THREE, ids(THREE)), { row: <p>the row</p> });
    await userEvent.click(slot(/^three-quarter/i));
    expect(slot(/^three-quarter/i)).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('the row')).toBeInTheDocument();
    await userEvent.click(slot(/^profile/i));
    expect(screen.getAllByRole('button', { pressed: true })).toEqual([slot(/^profile/i)]);
    await userEvent.click(slot(/^profile/i));
    expect(screen.queryByText('the row')).not.toBeInTheDocument();
    expect(picks).toEqual(['three-quarter', 'profile', null]);
  });

  it('Escape puts it down, from the slot and from its row, and leaves the keyboard on the slot', async () => {
    mount(slotsOf(THREE, ids(THREE)), { row: <button type="button">in the row</button> });
    for (const from of [() => slot(/^profile/i), () => screen.getByRole('button', { name: 'in the row' })]) {
      await userEvent.click(slot(/^profile/i));
      expect(slot(/^profile/i)).toHaveAttribute('aria-pressed', 'true');
      from().focus();
      await userEvent.keyboard('{Escape}');
      expect(slot(/^profile/i)).toHaveAttribute('aria-pressed', 'false');
      expect(slot(/^profile/i)).toHaveFocus();
    }
  });

  it('Escape in the first-paid question answers that, and no more', async () => {
    const buy = vi.fn();
    mount(slotsOf(THREE, ids(THREE)), { picked: 'profile', row: <PaidButton costUsd={0.05} onPaidClick={buy}>Redraw</PaidButton> });
    await userEvent.click(screen.getByRole('button', { name: /^redraw/i }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(slot(/^profile/i)).toHaveAttribute('aria-pressed', 'true');
    expect(buy).not.toHaveBeenCalled();
  });
});

describe('SlotGrid — adding a view', () => {
  const addButton = () => screen.getByRole('button', { name: 'Add a view' });

  it('offers the extra views the set does not have; the new slot takes the keyboard\'s place', async () => {
    const { onAdd, change } = mount(slotsOf([...THREE, EXTRA[0]!], ids([...THREE, EXTRA[0]!])));
    await userEvent.click(addButton());
    expect(addButton()).toHaveAttribute('aria-expanded', 'true');
    expect(screen.queryByRole('button', { name: 'Expression' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Back' })).toHaveFocus();
    await userEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(onAdd.mock.calls).toEqual([['back', undefined]]);
    change(slotsOf([...THREE, EXTRA[0]!], ids([...THREE, EXTRA[0]!]), {}, [{ view: 'back' }]));
    expect(slot('Back view, empty')).toHaveFocus();
    expect(addButton()).toHaveAttribute('aria-expanded', 'false');
  });

  it('a custom view needs its words, and no more than the engine takes', async () => {
    const { onAdd } = mount(slotsOf(THREE, ids(THREE)));
    await userEvent.click(addButton());
    await userEvent.click(screen.getByRole('button', { name: 'Custom…' }));
    const box = screen.getByRole('textbox', { name: 'What should it show?' });
    expect(box).toHaveFocus();
    expect(box).toHaveAttribute('maxlength', '200');
    expect(screen.getByRole('button', { name: 'Add it' })).toBeDisabled();
    await userEvent.type(box, '   {Enter}');
    expect(onAdd).not.toHaveBeenCalled();
    await userEvent.type(box, 'one hand raised {Enter}');
    expect(onAdd.mock.calls).toEqual([['custom', 'one hand raised']]);
  });

  it('Escape closes it and nothing else', async () => {
    mount(slotsOf(THREE, ids(THREE)), { picked: 'profile' });
    await userEvent.click(addButton());
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('button', { name: 'Back' })).not.toBeInTheDocument();
    expect(addButton()).toHaveFocus();
    expect(slot(/^profile/i)).toHaveAttribute('aria-pressed', 'true');
  });

  it("at seven it reads 'Full', says why, and is off", async () => {
    const { onAdd } = mount(slotsOf([...THREE, ...EXTRA], ids([...THREE, ...EXTRA])));
    expect(screen.queryByRole('button', { name: 'Add a view' })).not.toBeInTheDocument();
    const full = screen.getByRole('button', { name: 'Full' });
    expect(full).toBeDisabled();
    expect(full).toHaveAttribute('title', "A character holds at most 7 reference images — a render can't use more. Remove one first.");
    await act(async () => { full.click(); });
    expect(onAdd).not.toHaveBeenCalled();
  });

  it('is not offered where the set is closed', () => {
    mount(slotsOf(THREE, ids(THREE)), { readOnly: true });
    expect(screen.queryByRole('button', { name: /add a view|full$/i })).not.toBeInTheDocument();
  });
});
