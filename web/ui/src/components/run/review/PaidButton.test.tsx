// The first-paid confirm. It used to speak of rendering only; the cast creator now spends through the
// same button, so the one sentence this browser ever shows must cover both — and cancelling it must
// leave the person exactly where they were: nothing sent, and asked again next time.
//
// SPEC (A3-2, ux-spec §5.5):
//   · the title stays "This one spends real money"; the text becomes the §5.5 sentence, in BOTH
//     confirm shapes (modal and inline)
//   · Cancel / Not yet: onPaidClick is not called, localStorage 'kva-paid-confirmed' stays unset, and
//     the next click asks again
//   · Continue: onPaidClick runs once, the key becomes '1', and no later click asks
//   · Continue confirms the price that was clicked: one that moved behind the modal buys nothing
//   · with an `identity`, in both shapes, Continue confirms that very purchase: another one at the same price, or
//     a price that is being read again, buys nothing, is not an answer, and is reported (onMoved). Without one
//     nothing is reported, and inline buys at the price in view
//   · the answer is the browser's: given at one button (or in another tab), no other button asks again
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installStorage } from '../../../test/storage';
import { wholeText } from '../../../test/text';
import { PaidButton } from './PaidButton';

const KEY = 'kva-paid-confirmed';
const TITLE = 'This one spends real money';
const SENTENCE = 'Generating images and rendering video call your provider (fal.ai or Segmind) with your key and bill that account. '
  + 'Every paid button states its estimated price when a rate is on file — and says so when one isn\'t. This is the only time we ask.';

let restoreStorage: () => void;
beforeEach(() => { restoreStorage = installStorage(); });
afterEach(() => restoreStorage());

describe('PaidButton — the first-paid confirm, modal', () => {
  it('Tab stays on the payment question and Escape returns to the exact offer without paying', async () => {
    const user = userEvent.setup();
    const onPaidClick = vi.fn();
    render(<><PaidButton costUsd={0.2108} onPaidClick={onPaidClick}>Generate 4 looks</PaidButton><button>Options</button></>);
    const offer = screen.getByRole('button', { name: /generate 4 looks/i });
    await user.click(offer);
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    expect(cancel).toHaveFocus();
    await user.tab();
    expect(screen.getByRole('button', { name: 'Continue' })).toHaveFocus();
    await user.tab();
    expect(cancel).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(offer).toHaveFocus();
    expect(onPaidClick).not.toHaveBeenCalled();
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('asks once, in the generalised words, and Cancel spends nothing', async () => {
    const onPaidClick = vi.fn();
    render(<PaidButton costUsd={0.2108} onPaidClick={onPaidClick}>Generate 4 looks</PaidButton>);
    await userEvent.click(screen.getByRole('button', { name: /generate 4 looks/i }));

    const dialog = await screen.findByRole('dialog', { name: TITLE });
    expect(within(dialog).getByText(wholeText(SENTENCE))).toBeInTheDocument();
    expect(dialog).not.toHaveTextContent(/rendering calls/i);
    expect(onPaidClick).not.toHaveBeenCalled();

    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(onPaidClick).not.toHaveBeenCalled();
    expect(localStorage.getItem(KEY)).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: /generate 4 looks/i }));
    expect(await screen.findByRole('dialog', { name: TITLE })).toBeInTheDocument();
  });

  it('Continue spends once and remembers: later clicks go straight through', async () => {
    const onPaidClick = vi.fn();
    render(<PaidButton costUsd={0.2108} onPaidClick={onPaidClick}>Generate 4 looks</PaidButton>);
    await userEvent.click(screen.getByRole('button', { name: /generate 4 looks/i }));
    await userEvent.click(within(await screen.findByRole('dialog', { name: TITLE })).getByRole('button', { name: 'Continue' }));
    expect(onPaidClick).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(KEY)).toBe('1');

    await userEvent.click(screen.getByRole('button', { name: /generate 4 looks/i }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(onPaidClick).toHaveBeenCalledTimes(2);
  });

  it('a price that moved behind the modal was never seen: Continue buys nothing and the next click asks again', async () => {
    const onPaidClick = vi.fn();
    const button = (usd: number) => <PaidButton costUsd={usd} onPaidClick={onPaidClick}>Generate 4 looks</PaidButton>;
    const { rerender } = render(button(0.2108));
    await userEvent.click(screen.getByRole('button', { name: /generate 4 looks/i }));
    rerender(button(0.4216));
    await userEvent.click(within(await screen.findByRole('dialog', { name: TITLE })).getByRole('button', { name: 'Continue' }));
    expect(onPaidClick).not.toHaveBeenCalled();
    expect(localStorage.getItem(KEY)).toBeNull();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: /generate 4 looks/i }));
    await userEvent.click(within(await screen.findByRole('dialog', { name: TITLE })).getByRole('button', { name: 'Continue' }));
    expect(onPaidClick).toHaveBeenCalledTimes(1);
  });
});

describe.each(['modal', 'inline'] as const)('PaidButton — the purchase the question was asked about, %s', (confirmMode) => {
  const question = () => screen.findByRole(confirmMode === 'modal' ? 'dialog' : 'group', { name: TITLE });
  const buy = () => userEvent.click(screen.getByRole('button', { name: /generate 4 looks/i }));
  const answer = async () => userEvent.click(within(await question()).getByRole('button', { name: 'Continue' }));
  /** The button is clicked; then something happens behind the question, and it is answered. */
  async function ask(before: Partial<ButtonTerms>, behind: Partial<ButtonTerms>) {
    const [onPaidClick, onMoved] = [vi.fn(), vi.fn()];
    const button = (terms: Partial<ButtonTerms>) => <PaidButton costUsd={0.2108} confirmMode={confirmMode} onPaidClick={onPaidClick} onMoved={onMoved} {...terms}>Generate 4 looks</PaidButton>;
    const { rerender } = render(button(before));
    await buy();
    rerender(button({ ...before, ...behind }));
    await answer();
    return { onPaidClick, onMoved, rerender: (terms: Partial<ButtonTerms>) => rerender(button(terms)) };
  }
  type ButtonTerms = { identity: string | undefined; costUsd: number | null; costUnknown: boolean };

  it.each<[string, Partial<ButtonTerms>]>([
    ['another purchase at the same price', { identity: 'b' }],
    ['the same purchase at another price', { costUsd: 0.4216 }],
    ['a price that is being read again', { identity: undefined, costUsd: null }],
  ])('%s buys nothing and is not an answer; the next click is asked about again, and buys', async (_what, behind) => {
    const { onPaidClick, onMoved, rerender } = await ask({ identity: 'a' }, behind);
    expect([onPaidClick, onMoved].map((f) => f.mock.calls.length)).toEqual([0, 1]);
    expect(localStorage.getItem(KEY)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Continue' })).not.toBeInTheDocument();

    rerender({ identity: 'b' });
    await buy();
    await answer();
    expect([onPaidClick, onMoved].map((f) => f.mock.calls.length)).toEqual([1, 1]);
    expect(localStorage.getItem(KEY)).toBe('1');
  });

  it('the same purchase at the same price is bought, however often the button was drawn again', async () => {
    const { onPaidClick, onMoved } = await ask({ identity: 'a' }, { identity: ['a'].join('') });
    expect([onPaidClick, onMoved].map((f) => f.mock.calls.length)).toEqual([1, 0]);
  });

  it('a button that does not say what it buys has nothing to report; inline, the price in view is the price', async () => {
    const { onPaidClick, onMoved } = await ask({}, { costUsd: 0.4216 });
    expect([onPaidClick, onMoved].map((f) => f.mock.calls.length)).toEqual([confirmMode === 'inline' ? 1 : 0, 0]);
  });
});

describe('PaidButton — one answer for every button', () => {
  const two = (first: () => void, second: () => void) => render(
    <>
      <PaidButton costUsd={0.2108} onPaidClick={first}>Generate 4 looks</PaidButton>
      <PaidButton costUsd={0.2108} onPaidClick={second}>4 more like this</PaidButton>
    </>,
  );
  const answer = async () => userEvent.click(within(await screen.findByRole('dialog', { name: TITLE })).getByRole('button', { name: 'Continue' }));

  it('answered at one, the other — on the page all along — does not ask', async () => {
    const [first, second] = [vi.fn(), vi.fn()];
    two(first, second);
    await userEvent.click(screen.getByRole('button', { name: /generate 4 looks/i }));
    await answer();
    await userEvent.click(screen.getByRole('button', { name: /4 more like this/i }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect([first, second].map((f) => f.mock.calls.length)).toEqual([1, 1]);
  });

  it('answered in another tab, it is not asked here', async () => {
    const onPaidClick = vi.fn();
    two(onPaidClick, vi.fn());
    localStorage.setItem(KEY, '1');
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: KEY, newValue: '1' })); });
    await userEvent.click(screen.getByRole('button', { name: /generate 4 looks/i }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(onPaidClick).toHaveBeenCalledTimes(1);
  });
});

describe('PaidButton — a browser that keeps nothing (private mode)', () => {
  it('asks once all the same: the answer holds for as long as the page does', async () => {
    const refuse = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('QuotaExceededError'); });
    vi.resetModules(); // the answer is kept beside the button then, and no other spec here may inherit it
    const { PaidButton: Fresh } = await import('./PaidButton');
    const onPaidClick = vi.fn();
    render(<Fresh costUsd={0.2108} onPaidClick={onPaidClick}>Generate 4 looks</Fresh>);
    await userEvent.click(screen.getByRole('button', { name: /generate 4 looks/i }));
    await userEvent.click(within(await screen.findByRole('dialog', { name: TITLE })).getByRole('button', { name: 'Continue' }));
    expect(refuse).toHaveBeenCalled();
    expect(onPaidClick).toHaveBeenCalledTimes(1);

    await userEvent.click(screen.getByRole('button', { name: /generate 4 looks/i }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(onPaidClick).toHaveBeenCalledTimes(2);
  });
});

describe('PaidButton — the first-paid confirm, inline (inside a dialog that is already open)', () => {
  it('says the same sentence in place; "Not yet" spends nothing and Continue spends once', async () => {
    const onPaidClick = vi.fn();
    render(<PaidButton costUsd={0.0527} confirmMode="inline" onPaidClick={onPaidClick}>Redraw</PaidButton>);
    await userEvent.click(screen.getByRole('button', { name: /redraw/i }));

    const note = screen.getByRole('group', { name: TITLE });
    expect(note).toHaveTextContent(SENTENCE);
    await userEvent.click(within(note).getByRole('button', { name: 'Not yet' }));
    expect(onPaidClick).not.toHaveBeenCalled();
    expect(localStorage.getItem(KEY)).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: /redraw/i }));
    await userEvent.click(within(screen.getByRole('group', { name: TITLE })).getByRole('button', { name: 'Continue' }));
    expect(onPaidClick).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(KEY)).toBe('1');
  });
});
