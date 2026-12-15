// The art style picker. Its words are the engine's (web/shared/cast-styles.ts), so this pins how they are
// shown — and that nothing about a style, the recommendation above all, is decided here.
//
// SPEC (A3-4, ux-spec §4, §7): eight tiles from STYLE_PRESETS in the 'Art style' radio group · the
// Recommended pill follows the data · a missing thumbnail leaves the drawn icon, the name and the
// descriptor · the chosen tile carries a check badge, not only a colour · its caution stands below and is
// part of its description; Realistic's is the Seedance one when videos render on Seedance · arrow keys
// choose
import { useState } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { STYLE_PRESETS, styleById, type StylePreset } from '../../../../../shared/cast-styles';
import { StyleTileGroup } from './StyleTileGroup';

function Picker({ start = '3d-animated', ...rest }: { start?: string | null; styles?: StylePreset[]; defaultBackend?: string; disabled?: boolean }) {
  const [value, setValue] = useState<string | null>(start);
  return <StyleTileGroup value={value} onChange={setValue} {...rest} />;
}
const tiles = () => within(screen.getByRole('radiogroup', { name: 'Art style' })).getAllByRole('radio');
const tile = (name: RegExp) => screen.getByRole('radio', { name });
const recommended = () => tiles().filter((t) => within(t).queryByText('Recommended')).map((t) => t.textContent);
const realistic = styleById('realistic');

describe('StyleTileGroup', () => {
  it('shows every preset, in the engine\'s order, each named by its label and described by its blurb', () => {
    render(<Picker start={null} />);
    expect(tiles()).toHaveLength(8);
    tiles().forEach((t, i) => {
      expect(t).toHaveAccessibleName(new RegExp(`^${STYLE_PRESETS[i]!.label}`));
      expect(t).toHaveAccessibleDescription(STYLE_PRESETS[i]!.blurb);
      expect(t.querySelector('img')).toHaveAttribute('src', `/cast-styles/${STYLE_PRESETS[i]!.id}.webp`);
      expect(t.querySelector('img'), 'the name says what it is').toHaveAttribute('alt', '');
    });
  });

  it('marks the one the data recommends — and follows the flag when it moves', () => {
    const first = render(<Picker />);
    expect(recommended()).toEqual([expect.stringContaining('3D animated')]);
    first.unmount();
    render(<Picker styles={STYLE_PRESETS.map((s) => ({ ...s, recommended: s.id === 'storybook' }))} />);
    expect(recommended()).toEqual([expect.stringContaining('Storybook')]);
  });

  it('a thumbnail that is not there leaves a drawn icon, with the name and the descriptor still said', () => {
    render(<Picker />);
    const icons = tiles().map((t) => {
      fireEvent.error(t.querySelector('img')!);
      expect(t.querySelector('img'), 'no broken image').toBeNull();
      return within(t).getByTestId('style-icon').querySelector('svg')!.getAttribute('class')!.match(/lucide-([a-z-]+)/)![1];
    });
    expect(icons).toEqual(['box', 'camera', 'smile', 'pen-tool', 'shapes', 'hand', 'book-open', 'message-square']);
    expect(within(tile(/claymation/i)).getByText('Claymation')).toBeInTheDocument();
    expect(within(tile(/claymation/i)).getByText('Hand-sculpted clay, stop-motion light')).toBeInTheDocument();
  });

  it('the chosen tile wears a check, and only that one', async () => {
    render(<Picker />);
    const checked = () => tiles().filter((t) => within(t).queryByTestId('style-check')).map((t) => t.textContent);
    expect(checked()).toEqual([expect.stringContaining('3D animated')]);
    await userEvent.click(tile(/comic/i));
    expect(checked()).toEqual([expect.stringContaining('Comic')]);
    expect(tile(/comic/i)).toHaveAttribute('aria-checked', 'true');
    expect(tile(/3d animated/i)).toHaveAttribute('aria-checked', 'false');
  });

  it('the chosen style\'s caution stands below and belongs to its description; a style without one has none', async () => {
    render(<Picker start="anime" />);
    expect(screen.getByText(styleById('anime').caution!)).toBeInTheDocument();
    expect(tile(/anime/i)).toHaveAccessibleDescription(`${styleById('anime').blurb} ${styleById('anime').caution}`);
    expect(tile(/chibi/i), 'the others only say what they are').toHaveAccessibleDescription(styleById('chibi').blurb);
    await userEvent.click(tile(/comic/i));
    expect(screen.queryByText(styleById('anime').caution!)).not.toBeInTheDocument();
    expect(tile(/comic/i)).toHaveAccessibleDescription(styleById('comic').blurb);
  });

  it.each([
    ['kling-o3@fal', realistic.caution!], [undefined, realistic.caution!], ['no-such@backend', realistic.caution!],
    ['seedance-2.0@fal', realistic.cautionSeedance!], ['seedance-2.5@segmind', realistic.cautionSeedance!], ['seedance', realistic.cautionSeedance!],
  ])('Realistic, with videos on %s by default, warns accordingly', (backend, caution) => {
    render(<Picker start="realistic" defaultBackend={backend} />);
    expect(tile(/realistic/i)).toHaveAccessibleDescription(`${realistic.blurb} ${caution}`);
    expect([realistic.caution, realistic.cautionSeedance].filter((c) => screen.queryByText(c!))).toEqual([caution]);
  });

  it('a style without a Seedance warning keeps its own', () => {
    render(<Picker start="anime" defaultBackend="seedance-2.0@fal" />);
    expect(screen.getByText(styleById('anime').caution!)).toBeInTheDocument();
  });

  it('arrow keys choose; disabled, nothing does', async () => {
    const first = render(<Picker />);
    tile(/3d animated/i).focus();
    await userEvent.keyboard('{ArrowRight}{ArrowDown}'); // Realistic, then Claymation below it
    expect(tile(/claymation/i)).toHaveFocus();
    expect(tile(/claymation/i)).toHaveAttribute('aria-checked', 'true');
    first.unmount();
    render(<Picker disabled />);
    await userEvent.click(tile(/comic/i));
    expect(tile(/3d animated/i)).toHaveAttribute('aria-checked', 'true');
    expect(tiles().every((t) => t.hasAttribute('disabled'))).toBe(true);
  });
});
