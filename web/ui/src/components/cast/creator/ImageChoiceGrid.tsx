// Pictures to choose one from, batch by batch (ux-spec §7). All the batches are ONE radio group, so the
// arrows walk from the newest look to the one before it; the images that did not arrive hold their place in
// the grid and are stepped over. Tiles are keyed by image, so nothing under the keyboard is ever replaced
// when an image arrives or a batch ends.
import { useId, type ReactNode } from 'react';
import type { LookTile } from '../../../lib/cast-tiles';
import { CandidateTile } from './CandidateTile';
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
