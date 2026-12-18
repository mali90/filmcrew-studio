import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { CancelBatch } from './BatchProgress';

it('warns before cancelling a queued batch that may already be sending', async () => {
  const cancel = vi.fn();
  const actions = { cancel, isCancelling: () => false };
  const { rerender } = render(<CancelBatch batch={{ id: 'b003', state: 'queued' }} name="batch 3" actions={actions} />);
  expect(screen.getByText('No charge if cancelled before sending. Images already sent may still bill.')).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Cancel batch 3' }));
  expect(cancel).toHaveBeenCalledWith('b003');
  rerender(<CancelBatch batch={{ id: 'b003', state: 'running' }} name="batch 3" actions={actions} />);
  expect(screen.getByText(/ones in flight may still bill/)).toBeInTheDocument();
});
