// What happens to the looks, for someone who cannot see them arrive (ux-spec §8): the page's one visually
// hidden polite live region. It speaks of changes only — an order taken, images coming in, a batch ended —
// and images coming in are held to one sentence every few seconds, so that eight of them do not talk over
// whatever the person is reading.
import { useEffect, useRef, useState } from 'react';
import type { CastDraft } from '../../../../../shared/api-types';
import { newsOf } from '../../../lib/cast-tiles';

/** At most one arrival is said in this long. */
export const ARRIVAL_GAP_MS = 5_000;

export function LiveAnnouncer({ draft }: { draft: CastDraft }) {
  const [text, setText] = useState('');
  const last = useRef<CastDraft | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const quietUntil = useRef(0);

  useEffect(() => {
    const { said, arrival } = newsOf(last.current, draft);
    last.current = draft;
    if (!said && !arrival) return;
    clearTimeout(timer.current); // whatever was still waiting to be said is old news now
    if (said) {
      setText(said);
      return;
    }
    timer.current = setTimeout(() => {
      quietUntil.current = Date.now() + ARRIVAL_GAP_MS;
      setText(arrival!);
    }, Math.max(0, quietUntil.current - Date.now()));
  }, [draft]);
  useEffect(() => () => clearTimeout(timer.current), []);

  return <p className="sr-only" aria-live="polite" data-testid="announcer">{text}</p>;
}
