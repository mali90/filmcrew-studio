// The creator's phase spine as navigation (ux-spec §3.0, §7). Unlike the run page's PhaseStrip it is
// clickable, so a locked step must say WHY it is locked — to everyone, not only to a sighted hover.
//
// SPEC (A3-3):
//   · nav 'Character steps' > ol, one button per step with its sub-label
//   · the current step carries aria-current="step" (and no other does)
//   · a locked step is aria-disabled, described by its reason in words, and clicking it does nothing
//   · any other step calls onSelect with its key
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { CreatorStepper, type CreatorStepperStep } from './CreatorStepper';

const STEPS: CreatorStepperStep[] = [
  { key: 'describe', label: 'Describe', sub: '3D animated', state: 'done' },
  { key: 'look', label: 'Look', sub: '8 looks', state: 'current' },
  { key: 'views', label: 'Views', state: 'locked', lockedReason: 'Choose a look first.' },
  { key: 'profile', label: 'Profile', sub: 'optional', state: 'available' },
  { key: 'save', label: 'Save', state: 'available' },
];

function mount(steps = STEPS) {
  const onSelect = vi.fn();
  render(<CreatorStepper steps={steps} current="look" onSelect={onSelect} />);
  const nav = screen.getByRole('navigation', { name: 'Character steps' });
  const button = (label: string) => within(nav).getByRole('button', { name: new RegExp(`\\b${label}\\b`) });
  return { onSelect, nav, button };
}

describe('CreatorStepper', () => {
  it('is an ordered list of the five steps, in order, with their sub-labels', () => {
    const { nav } = mount();
    const list = within(nav).getByRole('list');
    expect(list.tagName).toBe('OL');
    const items = within(list).getAllByRole('listitem');
    expect(items.map((li) => li.textContent)).toEqual([
      expect.stringContaining('Describe'), expect.stringContaining('Look'), expect.stringContaining('Views'),
      expect.stringContaining('Profile'), expect.stringContaining('Save'),
    ]);
    expect(items[0]).toHaveTextContent('3D animated');
    expect(items[1]).toHaveTextContent('8 looks');
    expect(items[3]).toHaveTextContent('optional');
  });

  it('marks exactly the current step', () => {
    const { nav, button } = mount();
    expect(button('Look')).toHaveAttribute('aria-current', 'step');
    expect(within(nav).getAllByRole('button').filter((b) => b.getAttribute('aria-current'))).toHaveLength(1);
  });

  it('a locked step says why, and clicking it goes nowhere', async () => {
    const { onSelect, button } = mount();
    const views = button('Views');
    expect(views).toHaveAttribute('aria-disabled', 'true');
    const reasonIds = (views.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean);
    expect(reasonIds.length).toBeGreaterThan(0);
    expect(reasonIds.map((id) => document.getElementById(id)?.textContent ?? '').join(' ')).toContain('Choose a look first.');
    await userEvent.click(views);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('a reachable step is chosen by its key — the current one included, never the locked one', async () => {
    const { onSelect, button } = mount();
    await userEvent.click(button('Describe'));
    await userEvent.click(button('Profile'));
    expect(onSelect.mock.calls).toEqual([['describe'], ['profile']]);
  });
});
