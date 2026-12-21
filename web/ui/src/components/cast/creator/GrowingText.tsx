// A text box as tall as its text — the creator's fields are for a line or a paragraph, and a scrollbar in
// either is the wrong size.
import { useLayoutEffect, useRef, type RefObject, type TextareaHTMLAttributes } from 'react';
import clsx from 'clsx';

export const FIELD = 'w-full rounded-r2 border border-line-strong bg-surface-2 text-dense text-ink outline-none placeholder:text-ink-faint focus:border-accent read-only:text-ink-secondary';

/** Between `min` and `max` rows. */
export function GrowingText({ min, max, value, boxRef, ...rest }: {
  min: number;
  max: number;
  value: string;
  boxRef?: RefObject<HTMLTextAreaElement>;
} & Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'rows' | 'value'>) {
  const own = useRef<HTMLTextAreaElement>(null);
  const ref = boxRef ?? own;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.rows = min;
    while (el.rows < max && el.scrollHeight > el.clientHeight) el.rows += 1;
  }, [value, min, max, ref]);
  return <textarea ref={ref} rows={min} value={value} className={clsx(FIELD, 'resize-none p-3')} {...rest} />;
}

/** Said only near the limit: the box stops taking text there, and that must not be a riddle. */
export const lengthNote = (text: string, limit: number) => (text.length >= limit * 0.9 ? `${text.length} of ${limit} characters. ` : '');
