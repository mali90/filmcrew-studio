import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Dialog } from './Dialog';

function Confirm({ cancelled, pending = false }: { cancelled: () => void; pending?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button onClick={() => setOpen(true)}>Discard draft</button>
      <Dialog open={open} title="Discard this draft?" onClose={() => { cancelled(); setOpen(false); }} actions={(
        <>
          <button onClick={() => setOpen(false)}>Keep it</button>
          <button disabled={pending}>Delete from disk</button>
        </>
      )}>
        <button disabled>Busy</button>
        <div hidden><button>Unavailable</button></div>
        <button tabIndex={-1}>Other option</button>
      </Dialog>
      <button>Another purchase</button>
    </>
  );
}

describe('Dialog — the keyboard stays with the decision', () => {
  it('skips inactive controls, wraps in both directions, keeps focus on refresh and restores the opener on Escape', async () => {
    const user = userEvent.setup();
    const cancelled = vi.fn();
    const { rerender } = render(<Confirm cancelled={cancelled} />);
    const opener = screen.getByRole('button', { name: 'Discard draft' });
    await user.click(opener);
    const panel = within(screen.getByRole('dialog'));
    const keep = panel.getByRole('button', { name: 'Keep it' });
    const remove = panel.getByRole('button', { name: 'Delete from disk' });
    expect(keep).toHaveFocus();
    await user.tab({ shift: true });
    expect(remove).toHaveFocus();
    rerender(<Confirm cancelled={cancelled} />);
    expect(remove).toHaveFocus();
    await user.tab();
    expect(keep).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(cancelled).toHaveBeenCalledOnce();
    expect(opener).toHaveFocus();
    await user.tab();
    expect(screen.getByRole('button', { name: 'Another purchase' })).toHaveFocus();
  });

  it('one action is the entire tab order while pending, including after a stray focus', async () => {
    const user = userEvent.setup();
    render(<Confirm cancelled={vi.fn()} pending />);
    const opener = screen.getByRole('button', { name: 'Discard draft' });
    await user.click(opener);
    const keep = screen.getByRole('button', { name: 'Keep it' });
    await user.tab();
    expect(keep).toHaveFocus();
    screen.getByRole('button', { name: 'Another purchase' }).focus();
    expect(keep).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(opener).toHaveFocus();
  });
});
