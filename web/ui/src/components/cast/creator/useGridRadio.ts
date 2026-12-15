// The keyboard of a radio group laid out as a grid (ux-spec §7): one tab stop, ←/→ to the neighbour, ↑/↓
// to the one in the same column, Home/End to the ends. Selection follows focus, an option that cannot be
// picked is stepped over, and the arrows wrap round — all as SegmentedControl does it in one dimension.
import { useRef, type KeyboardEvent } from 'react';

export interface GridRadioOptions {
  count: number;
  /** The selected option, or -1: then the first one that can be picked is the tab stop. */
  selected: number;
  onSelect: (index: number) => void;
  isDisabled?: (index: number) => boolean;
}

const MOVES: ReadonlySet<string> = new Set(['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp', 'Home', 'End']);

/** How many columns the grid around `item` shows right now (a grid has fewer of them on a narrow screen):
 *  the group itself, or one of several grids inside it. Where there is no layout to read, `cols` stands. */
function columnsShown(item: HTMLElement | null | undefined, group: HTMLElement, cols: number): number {
  for (let el = item?.parentElement; el && group.contains(el); el = el.parentElement) {
    const tracks = getComputedStyle(el).gridTemplateColumns.split(' ').filter((track) => track.endsWith('px')).length;
    if (tracks) return tracks;
  }
  return cols;
}

export function useGridRadio<T extends HTMLElement = HTMLButtonElement>(cols: number, { count, selected, onSelect, isDisabled = () => false }: GridRadioOptions) {
  const group = useRef<HTMLDivElement>(null);
  const items = useRef<(T | null)[]>([]);
  const all = Array.from({ length: count }, (_, i) => i);
  const tabStop = selected >= 0 && !isDisabled(selected) ? selected : all.find((i) => !isDisabled(i)) ?? -1;

  /** The first option that can be picked, walking `line` from just after `from` and round again. */
  const next = (line: number[], from: number, step: 1 | -1): number | undefined => {
    const at = line.indexOf(from);
    for (let n = 1; n < line.length; n += 1) {
      const i = line[(at + n * step + n * line.length) % line.length]!;
      if (!isDisabled(i)) return i;
    }
    return undefined;
  };

  const target = (key: string, from: number): number | undefined => {
    if (key === 'Home') return all.find((i) => !isDisabled(i));
    if (key === 'End') return all.filter((i) => !isDisabled(i)).pop();
    const step = key === 'ArrowRight' || key === 'ArrowDown' ? 1 : -1;
    if (key === 'ArrowRight' || key === 'ArrowLeft') return next(all, from, step);
    const width = columnsShown(items.current[from], group.current!, cols);
    return next(all.filter((i) => i % width === from % width), from, step);
  };

  return {
    groupProps: { role: 'radiogroup' as const, ref: group },
    itemProps: (index: number) => ({
      role: 'radio' as const,
      'aria-checked': index === selected,
      tabIndex: index === tabStop ? 0 : -1,
      ref: (el: T | null) => { items.current[index] = el; },
      onClick: () => onSelect(index),
      onKeyDown: (e: KeyboardEvent) => {
        if (!MOVES.has(e.key) || e.ctrlKey || e.metaKey || e.altKey) return; // not a move, or the browser's own shortcut
        e.preventDefault(); // the arrows would scroll the page
        const to = target(e.key, index);
        if (to === undefined || to === index) return;
        items.current[to]?.focus();
        onSelect(to);
      },
    }),
  };
}
