// The keyboard of every picture choice in the creator (styles now, looks next): a grid that behaves as one
// radio group.
//
// SPEC (A3-4, ux-spec §7): one tab stop — the selected option, or the first that can be picked · ←/→ ±1 ·
// ↑/↓ the same column, as many to a row as the grid shows · Home/End · disabled options are stepped over ·
// arrows wrap · selection follows focus · other keys, and shortcuts, are left alone
import { useState } from 'react';
import { createEvent, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { useGridRadio } from './useGridRadio';

function Grid({ count, cols, start = 0, off = [], onPick }: { count: number; cols: number; start?: number; off?: number[]; onPick?: (i: number) => void }) {
  const [selected, setSelected] = useState(start);
  const { groupProps, itemProps } = useGridRadio(cols, {
    count, selected, onSelect: (i) => { setSelected(i); onPick?.(i); }, isDisabled: (i) => off.includes(i),
  });
  return (
    <div {...groupProps} aria-label="Pictures">
      {Array.from({ length: count }, (_, i) => <button key={i} type="button" {...itemProps(i)} disabled={off.includes(i)}>{i}</button>)}
    </div>
  );
}
const at = () => { // focus and selection are one thing here, so every move is judged on both
  const focused = document.activeElement!.textContent;
  expect(screen.getByRole('radio', { checked: true })).toHaveTextContent(focused!);
  return Number(focused);
};
async function walk(keys: string[]) {
  const path: number[] = [];
  for (const key of keys) { await userEvent.keyboard(`{${key}}`); path.push(at()); }
  return path;
}
const enter = (i: number) => screen.getByRole('radio', { name: String(i) }).focus();

describe('useGridRadio', () => {
  it('moves by one sideways and by a row up and down, with focus and selection together', async () => {
    render(<Grid count={8} cols={4} />);
    enter(0);
    expect(await walk(['ArrowRight', 'ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp'])).toEqual([1, 2, 6, 5, 1]);
  });

  it('Home and End go to the ends', async () => {
    render(<Grid count={8} cols={4} start={2} />);
    enter(2);
    expect(await walk(['End', 'Home'])).toEqual([7, 0]);
  });

  it('wraps: sideways round the whole list, up and down round the column — a short last row included', async () => {
    render(<Grid count={6} cols={4} />);
    enter(0);
    expect(await walk(['ArrowLeft', 'ArrowRight', 'ArrowDown', 'ArrowDown'])).toEqual([5, 0, 4, 0]);
    await walk(['ArrowRight', 'ArrowRight']);
    expect(await walk(['ArrowDown', 'ArrowUp']), 'alone in its column').toEqual([2, 2]);
  });

  it('steps over what cannot be picked', async () => {
    const picked = vi.fn();
    render(<Grid count={8} cols={4} off={[1, 4, 7]} onPick={picked} />);
    enter(0);
    expect(await walk(['ArrowRight', 'End', 'ArrowRight'])).toEqual([2, 6, 0]);
    expect(await walk(['ArrowDown']), 'the only other one in the column is off').toEqual([0]);
    expect(picked.mock.calls.flat()).toEqual([2, 6, 0]);
  });

  it('a list (one column) moves with either pair of arrows', async () => {
    render(<Grid count={3} cols={1} />);
    enter(0);
    expect(await walk(['ArrowDown', 'ArrowRight', 'ArrowDown', 'ArrowUp'])).toEqual([1, 2, 0, 2]);
  });

  it('goes by the columns the grid really shows: two on a narrow screen, whatever it was told', async () => {
    const real = window.getComputedStyle.bind(window);
    const spy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
      const style = real(el, pseudo);
      return el.getAttribute('role') !== 'radiogroup' ? style : new Proxy(style, { get: (t, k) => (k === 'gridTemplateColumns' ? '130px 130.5px' : Reflect.get(t, k)) });
    });
    onTestFinished(() => spy.mockRestore());
    render(<Grid count={8} cols={4} />);
    enter(0);
    expect(await walk(['ArrowDown', 'ArrowDown', 'ArrowUp'])).toEqual([2, 4, 2]);
  });

  it('goes by the grid around the option when the group holds several', async () => {
    const real = window.getComputedStyle.bind(window);
    const spy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
      const style = real(el, pseudo);
      return !el.hasAttribute('data-grid') ? style : new Proxy(style, { get: (t, k) => (k === 'gridTemplateColumns' ? '130px 130px' : Reflect.get(t, k)) });
    });
    onTestFinished(() => spy.mockRestore());
    function Grids() {
      const [selected, setSelected] = useState(0);
      const { groupProps, itemProps } = useGridRadio(4, { count: 8, selected, onSelect: setSelected });
      return (
        <div {...groupProps} aria-label="Pictures">
          {[0, 4].map((from) => <div key={from} data-grid="">{[0, 1, 2, 3].map((k) => <p key={k}><button type="button" {...itemProps(from + k)}>{from + k}</button></p>)}</div>)}
        </div>
      );
    }
    render(<Grids />);
    enter(0);
    expect(await walk(['ArrowDown', 'ArrowDown', 'ArrowDown'])).toEqual([2, 4, 6]);
  });

  it('is one tab stop: the selected one, or the first that can be picked', () => {
    const stops = () => screen.getAllByRole('radio').filter((r) => r.tabIndex === 0).map((r) => r.textContent);
    const first = render(<Grid count={4} cols={4} start={2} />);
    expect(stops()).toEqual(['2']);
    first.unmount();
    const none = render(<Grid count={4} cols={4} start={-1} off={[0]} />);
    expect(stops()).toEqual(['1']);
    expect(screen.queryByRole('radio', { checked: true })).not.toBeInTheDocument();
    none.unmount();
    render(<Grid count={4} cols={4} start={0} off={[0, 1]} />);
    expect(stops(), 'a selected one that cannot be picked is no way in').toEqual(['2']);
  });

  it('keeps the page from scrolling on its own keys, and leaves the others alone', () => {
    render(<Grid count={4} cols={4} />);
    const item = screen.getByRole('radio', { name: '0' });
    const prevented = (key: string, more = {}) => {
      const event = createEvent.keyDown(item, { key, ...more });
      fireEvent(item, event);
      return event.defaultPrevented;
    };
    expect(prevented('ArrowUp')).toBe(true);
    expect(prevented('Tab')).toBe(false);
    expect(prevented('ArrowLeft', { altKey: true }), 'the browser\'s Back').toBe(false);
    expect(screen.getByRole('radio', { checked: true })).toBe(item);
  });
});
