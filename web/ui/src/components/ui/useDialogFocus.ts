import { useLayoutEffect, useRef, type RefObject } from 'react';

const dialogs: HTMLElement[] = [];
const controls = 'button, [href], input, textarea, select, [tabindex], [contenteditable="true"]';

function stops(panel: HTMLElement) {
  return Array.from(panel.querySelectorAll<HTMLElement>(controls)).filter((el) =>
    el.tabIndex >= 0 && !el.matches(':disabled, input[type="hidden"]') && !el.closest('[hidden], [inert]')
    && (el.checkVisibility?.({ visibilityProperty: true }) ?? true));
}

/** Keep keyboard navigation in the topmost dialog. A price refresh or a newly arriving
 *  picture can rerender a dialog while the person is deciding. Neither should move focus. */
export function useDialogFocus(panel: RefObject<HTMLElement>, open: boolean, onClose: () => void) {
  const close = useRef(onClose);
  useLayoutEffect(() => { close.current = onClose; });

  useLayoutEffect(() => {
    const root = panel.current;
    if (!open || !root) return;
    const opener = document.activeElement;
    dialogs.push(root);
    const top = () => dialogs.at(-1) === root;
    const enter = () => (stops(root)[0] ?? root).focus({ preventScroll: true });
    const contain = (e: FocusEvent) => { if (top() && !root.contains(e.target as Node)) enter(); };
    const key = (e: KeyboardEvent) => {
      if (!top() || e.defaultPrevented) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        close.current();
      } else if (e.key === 'Tab') {
        const items = stops(root);
        const first = items[0] ?? root;
        const last = items.at(-1) ?? root;
        const active = document.activeElement;
        if (active === (e.shiftKey ? first : last) || active === root || !root.contains(active)) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        }
      }
    };
    document.addEventListener('keydown', key);
    document.addEventListener('focusin', contain);
    enter();
    return () => {
      document.removeEventListener('keydown', key);
      document.removeEventListener('focusin', contain);
      const restore = top();
      dialogs.splice(dialogs.lastIndexOf(root), 1);
      if (restore && opener instanceof HTMLElement && opener.isConnected) {
        // A refreshed quote can disable the opener until the next price arrives.
        const target = opener.matches(':disabled') ? opener.closest<HTMLElement>('[data-dialog-fallback]') : opener;
        target?.focus({ preventScroll: true });
      }
    };
  }, [open, panel]);
}
