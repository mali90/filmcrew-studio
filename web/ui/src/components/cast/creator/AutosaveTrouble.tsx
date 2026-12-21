// What to say where a step needs the draft to hold the person's latest words, and it does not.
import { Button } from '../../ui/Button';
import type { DraftAutosave } from './useDraftAutosave';

/** Why a button that works on the draft is off, when the server refused the last save. */
export const NOT_SAVED = 'Your last change is not on the draft yet.';

export function AutosaveTrouble({ autosave: { refusal, retrying, saveAgain } }: { autosave: DraftAutosave }) {
  return (
    <>
      {refusal && (
        <div role="alert" className="text-status-failed">
          <p className="max-w-[640px] text-caption">Couldn't save the draft — {refusal.message}{refusal.hint && ` — ${refusal.hint}`}</p>
          <Button size="sm" className="mt-2" onClick={saveAgain}>Save again</Button>
        </div>
      )}
      {retrying && <p role="status" className="text-caption text-status-warn">Couldn't save the draft — retrying.</p>}
    </>
  );
}
