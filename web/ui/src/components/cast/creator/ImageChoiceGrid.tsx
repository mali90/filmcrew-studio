// Pictures to choose one from, batch by batch (ux-spec §7). All the batches are ONE radio group, so the
// arrows walk from the newest look to the one before it; the images that did not arrive hold their place in
// the grid and are stepped over. Tiles are keyed by image, so nothing under the keyboard is ever replaced
// when an image arrives or a batch ends.
import { useId, type ReactNode } from 'react';
import type { LookTile } from '../../../lib/cast-tiles';
import { CandidateTile, PictureChoice } from './CandidateTile';
import type { DraftTerms } from './PaidOrder';
import type { BatchActions } from './useBatchActions';
import { useGridRadio } from './useGridRadio';
import { rootItself, useKeptFocus } from './useKeptFocus';

export interface ImageGroup {
  /** The batch's id. */
  id: string;
  /** "Batch 3 · 4 looks · ≈ $0.21": the group's heading, and its name. */
  label: string;
  /** How the batch stands, beside the heading. */
  aside?: ReactNode;
  /** What can be done about the batch, or has to be said of it, under the tiles. */
  note?: ReactNode;
  tiles: LookTile[];
}

const COLUMNS = 4;

function Group({ group, children }: { group: ImageGroup; children: ReactNode }) {
  const headingId = useId();
  const kept = useKeptFocus<HTMLDivElement>(rootItself);
  return (
    <div {...kept} role="group" aria-labelledby={headingId} tabIndex={-1} className="space-y-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <p id={headingId} className="tnum text-label text-ink">{group.label}</p>
        {group.aside}
      </div>
      {group.tiles.length > 0 && <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">{children}</div>}
      {group.note}
    </div>
  );
}

export function ImageChoiceGrid({ label, groups, value, onChange, terms = null, actions }: {
  label: string;
  groups: ImageGroup[];
  /** The chosen image's id; it may be in none of these groups. */
  value: string | null;
  onChange: (imageId: string) => void;
  terms?: DraftTerms | null;
  actions: Pick<BatchActions, 'check' | 'isChecking'>;
}) {
  const tiles = groups.flatMap((g) => g.tiles);
  const { groupProps, itemProps } = useGridRadio(COLUMNS, {
    count: tiles.length,
    indexInGrid: groups.flatMap((g) => g.tiles.map((_, i) => i)),
    selected: tiles.findIndex((t) => t.id === value),
    onSelect: (i) => onChange(tiles[i]!.id),
    isDisabled: (i) => !tiles[i]!.usable,
  });
  return (
    <div {...groupProps} aria-label={label} className="space-y-6">
      {groups.map((group) => (
        <Group key={group.id} group={group}>
          {group.tiles.map((tile) => (
            <CandidateTile
              key={tile.id}
              tile={tile}
              radio={itemProps(tiles.indexOf(tile))}
              terms={terms}
              onCheck={actions.check}
              checking={tile.checking || actions.isChecking(tile.image.batchId ?? '')}
            />
          ))}
        </Group>
      ))}
    </div>
  );
}


/** Existing references are already local. They use the same radio tiles and
 * keyboard navigation, in one scrollable row with no batch or payment state. */
export function SourceGrid({ sources, value, onChange }: {
  sources: { id: string; url: string; label: string }[];
  value: string | null;
  onChange: (id: string) => void;
}) {
  const { groupProps, itemProps } = useGridRadio(sources.length, {
    count: sources.length,
    selected: sources.findIndex((s) => s.id === value),
    onSelect: (i) => onChange(sources[i]!.id),
  });
  return (
    <div {...groupProps} aria-label="Drawn from" className="flex gap-3 overflow-x-auto p-1">
      {sources.map((source, i) => (
        <div key={source.id} className="flex w-[88px] shrink-0 flex-col gap-1 sm:w-[108px]">
          <PictureChoice radio={itemProps(i)} label={source.label} url={source.url} />
          <span className="truncate text-caption text-ink-secondary" title={source.label}>{source.label}</span>
        </div>
      ))}
    </div>
  );
}
