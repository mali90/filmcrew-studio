// The keyboard's place, kept (ux-spec §8). A control that is pressed often goes dead or goes away under the
// finger: a paid button waits while it orders and while its price is read again, "Check again" becomes a
// picture, "Cancel" a line of text. The browser then drops the focus on the page as a whole, and the next
// Tab starts from the top. So the place a control inside `root` held is given back: to that very control
// once it works again, or — when it is gone for good — to what `instead` names. Focus that the person has
// moved since is left alone.
//
// `instead` must never name a control that spends, but the one they were on: they may press the key again.
import { useEffect, useLayoutEffect, useRef, type FocusEvent as ReactFocusEvent } from 'react';

/** The root itself, for a place whose button is gone. It needs a tabIndex of -1. */
export const rootItself = (root: HTMLElement): HTMLElement => root;

/** Spread the result on the root. These nest: the innermost root that is still there decides. */
export function useKeptFocus<T extends HTMLElement>(instead: (root: T) => HTMLElement | null = () => null) {
  const root = useRef<T>(null);
  /** The control in here that has, or last had, the focus. No event says that it vanished or went dead. */
  const holder = useRef<HTMLElement | null>(null);
  const seen = useRef<Event | null>(null);

  useEffect(() => {
    // runs after the root's own handler below, which has marked the event if it was one of its own
    const onFocus = (e: Event) => { if (seen.current !== e) holder.current = null; };
    document.addEventListener('focusin', onFocus);
    return () => document.removeEventListener('focusin', onFocus);
  }, []);

  useLayoutEffect(() => {
    const el = root.current;
    const held = holder.current;
    if (!el || !held || (document.activeElement && document.activeElement !== document.body)) return;
    const next = el.contains(held) ? held : instead(el);
    if (next && !next.matches(':disabled')) next.focus({ preventScroll: true });
  });

  return {
    ref: root,
    onFocus: (e: ReactFocusEvent) => { seen.current = e.nativeEvent; holder.current = e.target as HTMLElement; },
    onBlur: () => { holder.current = null; }, // the person moved it: the next focus, if any, says where to
  };
}
