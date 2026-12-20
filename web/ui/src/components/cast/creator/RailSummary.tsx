// The rail in one row, under the stepper where there is no room for a side column (below lg). Same
// character, same totals — including what may still be billed, which must not depend on a wide screen.
import { UserPlus } from 'lucide-react';
import { castSpendLabel, mayHaveBilledLabel } from '../../../lib/format';
import { shownLook, shownStyle, UNNAMED, type CharacterSoFar } from './CharacterRail';
import { hasNumberedProfile } from './creator-steps';

export function RailSummary(props: CharacterSoFar) {
  const { draft, brief } = props;
  const look = shownLook(props);
  const inDoubt = mayHaveBilledLabel(draft?.totals);
  const hasProfileDraft = hasNumberedProfile(draft);
  return (
    <div role="group" aria-label="Character so far, in short" className="flex items-center gap-3 lg:hidden">
      {look ? (
        <img src={look.url} alt="" className="h-10 w-10 shrink-0 rounded-r2 border border-line bg-stage object-cover" />
      ) : (
        <span title="No look yet" className="flex h-10 w-10 shrink-0 items-center justify-center rounded-r2 border border-line bg-surface-2 text-ink-muted">
          <UserPlus size={16} aria-hidden />
          <span className="sr-only">No look yet</span>
        </span>
      )}
      <div className="min-w-24 flex-1">
        <p className="truncate text-label text-ink">{brief.name.trim() || UNNAMED}</p>
        <p className="truncate text-caption text-ink-muted">{shownStyle(props)}</p>
      </div>
      <div className="tnum text-right text-caption text-ink-secondary">
        <p>{hasProfileDraft && !draft?.totals.submits ? 'No image spend' : `spent so far: ${castSpendLabel(draft?.totals)}`}</p>
        {inDoubt && <p className="text-ink-muted">may have billed: {inDoubt}</p>}
        {hasProfileDraft && <p className="text-ink-muted">LLM cost separate</p>}
      </div>
    </div>
  );
}
