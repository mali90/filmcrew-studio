// Text matchers for copy that components may split over several elements (a price in its own span,
// an icon before a sentence). A matcher finds the INNERMOST element whose whole text — whitespace
// collapsed — is, or contains, the given copy, so a spec pins the words without pinning the markup.
const clean = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();
const innermost = (test: (t: string) => boolean) => (_: string, el: Element | null): boolean =>
  !!el && test(clean(el.textContent)) && ![...el.children].some((c) => test(clean(c.textContent)));

/** The innermost element whose whole text is exactly `text`. */
export const wholeText = (text: string) => innermost((t) => t === clean(text));
/** The innermost element whose whole text contains `part`. */
export const textWith = (part: string | RegExp) => innermost((t) => (typeof part === 'string' ? t.includes(clean(part)) : part.test(t)));
/** Everything the page says, whitespace collapsed (for "never says $0.00" / "never says free"). */
export const pageText = () => clean(document.body.textContent);
