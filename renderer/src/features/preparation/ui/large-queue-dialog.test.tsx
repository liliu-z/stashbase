import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vite-plus/test';

import { LargeQueuePreparationDialog } from './large-queue-dialog';

describe('LargeQueuePreparationDialog', () => {
  it('renders formatted file count and invokes skip or continue callbacks', async () => {
    const onContinue = vi.fn();
    const onSkip = vi.fn();
    const user = userEvent.setup();

    render(
      <LargeQueuePreparationDialog
        onContinue={onContinue}
        onSkip={onSkip}
        open
        pending={false}
        remainingCount={1420}
      />,
    );

    expect(screen.getByText('Prepare 1,420 PDF and Word files for search?')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Skip (prepare on demand)' }));
    expect(onSkip).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: 'Prepare all in background' }));
    expect(onContinue).toHaveBeenCalledTimes(1);
  });
});
