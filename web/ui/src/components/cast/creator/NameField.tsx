// The character's name, on every step that asks for it: the same words, and the same word on what is wrong.
import { useId } from 'react';
import { XCircle } from 'lucide-react';
import clsx from 'clsx';
import { FIELD } from './GrowingText';

export function NameField({ value, onChange, issue, help, readOnly }: {
  value: string;
  onChange: (name: string) => void;
  /** Why no character can be called this; stands in for the help. */
  issue: string | null;
  help: string;
  readOnly?: boolean;
}) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="mb-1 block text-label text-ink-secondary">Name</label>
      <input
        id={id}
        type="text"
        value={value}
        readOnly={readOnly}
        onChange={(e) => onChange(e.target.value)}
        placeholder="e.g. Bea"
        aria-invalid={!!issue || undefined}
        aria-describedby={`${id}-help`}
        className={clsx(FIELD, 'h-8 px-2.5', issue && 'border-status-failed')}
      />
      {issue ? (
        <p id={`${id}-help`} aria-live="polite" className="mt-1 flex items-center gap-1.5 text-caption text-status-failed"><XCircle size={12} aria-hidden /> {issue}</p>
      ) : (
        <p id={`${id}-help`} className="mt-1 text-caption text-ink-muted">{help}</p>
      )}
    </div>
  );
}
