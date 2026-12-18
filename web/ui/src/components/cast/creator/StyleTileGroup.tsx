// The art style, as eight tiles (ux-spec §4). Every word on them — name, descriptor, caution, and which
// one is recommended — is the engine's own preset table, the text the images are generated from.
import { useId, useState } from 'react';
import { BookOpen, Box, Camera, Check, Hand, MessageSquare, PenTool, Shapes, Smile, type LucideIcon } from 'lucide-react';
import clsx from 'clsx';
import { STYLE_PRESETS, type StylePreset } from '../../../../../shared/cast-styles';
import { capsFor } from '../../../../../shared/render-models';
import { useGridRadio } from './useGridRadio';

/** Drawn in place of a thumbnail that is not there. */
const ICONS: Record<string, LucideIcon> = {
  '3d-animated': Box, realistic: Camera, chibi: Smile, anime: PenTool,
  '2d-cartoon': Shapes, claymation: Hand, storybook: BookOpen, comic: MessageSquare,
};
const THUMB = 'aspect-square w-full rounded-r1 bg-surface-2';

function Thumbnail({ id }: { id: string }) {
  const [missing, setMissing] = useState(false);
  const Icon = ICONS[id] ?? Shapes;
  // the tile's name says what this is, so neither copy needs words of its own
  return missing
    ? <span data-testid="style-icon" className={clsx(THUMB, 'flex items-center justify-center')}><Icon size={24} aria-hidden className="text-ink-faint" /></span>
    : <img src={`/cast-styles/${id}.webp`} alt="" onError={() => setMissing(true)} className={clsx(THUMB, 'object-cover')} />;
}

/** Does this render backend check faces for likeness (every Seedance one does)? */
function isSeedance(backend: string | undefined): boolean {
  if (!backend) return false;
  try { return capsFor(backend).family === 'seedance'; } catch { return false; } // an id this build does not know
}

export function StyleTileGroup({ value, onChange, styles = STYLE_PRESETS, defaultBackend, disabled = false }: {
  value: string | null;
  onChange: (id: string) => void;
  styles?: StylePreset[];
  /** What videos render on unless the person picks otherwise: a caution may depend on it. */
  defaultBackend?: string;
  disabled?: boolean;
}) {
  const id = useId();
  const { groupProps, itemProps } = useGridRadio(4, {
    count: styles.length,
    selected: styles.findIndex((s) => s.id === value),
    onSelect: (i) => onChange(styles[i]!.id),
    isDisabled: () => disabled,
  });
  const chosen = styles.find((s) => s.id === value);
  const caution = (isSeedance(defaultBackend) && chosen?.cautionSeedance) || chosen?.caution;
  const cautionId = `${id}-caution`;
  return (
    <div>
      <div {...groupProps} aria-label="Art style" className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {styles.map((s, i) => {
          const selected = s.id === value;
          const [nameId, blurbId] = [`${id}-${s.id}`, `${id}-${s.id}-blurb`];
          return (
            <button
              key={s.id}
              type="button"
              {...itemProps(i)}
              aria-labelledby={nameId}
              aria-describedby={selected && caution ? `${blurbId} ${cautionId}` : blurbId}
              disabled={disabled}
              className={clsx(
                'relative flex flex-col rounded-r2 border p-1.5 text-left transition-colors duration-[120ms]',
                selected ? 'border-accent bg-[var(--accent-soft)]' : 'border-line bg-surface-1 enabled:hover:border-line-strong',
                disabled && 'cursor-not-allowed',
                disabled && !selected && 'opacity-45',
              )}
            >
              <Thumbnail id={s.id} />
              {selected && (
                <span data-testid="style-check" className="absolute right-3 top-3 flex h-5 w-5 items-center justify-center rounded-full bg-accent text-onaccent">
                  <Check size={12} strokeWidth={3} aria-hidden />
                </span>
              )}
              <span id={nameId} className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 px-1 text-label text-ink">
                {s.label}
                {s.recommended && <span className="rounded-full bg-surface-2 px-1.5 py-px text-caption font-medium text-ink">Recommended</span>}
              </span>
              {/* margins, not padding: a clamped text shows the top of its next line in its own bottom padding */}
              <span id={blurbId} className="mx-1 mb-1 line-clamp-2 text-caption text-ink-muted">{s.blurb}</span>
            </button>
          );
        })}
      </div>
      {caution && (
        // Only a warning is a warning's colour: the recommended style's line is good news.
        <p id={cautionId} className={clsx('mt-2 max-w-[640px] text-caption', chosen!.recommended ? 'text-ink-muted' : 'text-status-warn')}>{caution}</p>
      )}
    </div>
  );
}

/** A picture can set the style instead of choosing any of the eight presets. */
export function MatchImage({ url, selected, onSelect, disabled = false }: {
  url: string;
  selected: boolean;
  onSelect: () => void;
  disabled?: boolean;
}) {
  const hint = useId();
  return (
    <button
      type="button" aria-pressed={selected} aria-label="Match my image" aria-describedby={hint}
      onClick={onSelect} disabled={disabled}
      className={clsx('flex w-full items-center gap-3 rounded-r2 border p-1.5 text-left transition-colors duration-[120ms]',
        selected ? 'border-accent bg-[var(--accent-soft)]' : 'border-line bg-surface-1 enabled:hover:border-line-strong enabled:hover:bg-surface-2')}
    >
      <img src={url} alt="" className="h-16 w-16 shrink-0 rounded-r1 bg-stage object-contain" />
      <span className="flex-1">
        <span className="block text-label text-ink">Match my image</span>
        <span id={hint} className="mt-1 block text-caption text-ink-muted">Views follow your image's own style.</span>
      </span>
      {selected && (
        <span className="mr-2 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-accent text-onaccent">
          <Check size={12} strokeWidth={3} aria-hidden />
        </span>
      )}
    </button>
  );
}
