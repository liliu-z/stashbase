import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { QueuedMessagesCard } from './queued-messages-card';

afterEach(cleanup);

describe('QueuedMessagesCard', () => {
  const items = [
    { files: [], id: 'q-1', text: '提交了吗' },
    { files: [], id: 'q-2', text: '顺便推一下' },
  ];

  it('shows count badge, status hint, collapse toggle, and Send now / Edit / Delete actions', async () => {
    const onSendNow = vi.fn();
    const onEdit = vi.fn();
    const onRemove = vi.fn();
    const onReorder = vi.fn();

    render(
      <QueuedMessagesCard
        canSendNow={() => true}
        items={items}
        onEdit={onEdit}
        onRemove={onRemove}
        onReorder={onReorder}
        onSendNow={onSendNow}
        paused={false}
      />,
    );

    expect(screen.getByText('Queued Messages')).not.toBeNull();
    expect(screen.getByText('2')).not.toBeNull();
    expect(screen.getByText('Sends after agent finishes working')).not.toBeNull();
    expect(screen.getByText('提交了吗')).not.toBeNull();

    await userEvent.click(
      screen.getByRole('button', { name: 'Send queued message now: 提交了吗' }),
    );
    expect(onSendNow).toHaveBeenCalledWith(items[0]);

    await userEvent.click(screen.getByRole('button', { name: 'Edit queued message: 提交了吗' }));
    expect(onEdit).toHaveBeenCalledWith(items[0]);

    await userEvent.click(screen.getByRole('button', { name: 'Remove queued message: 提交了吗' }));
    expect(onRemove).toHaveBeenCalledWith(items[0]);

    // Collapse hides rows while keeping the header and count visible.
    await userEvent.click(screen.getByRole('button', { name: 'Collapse queued messages' }));
    expect(screen.queryByText('提交了吗')).toBeNull();
    expect(screen.getByText('Queued Messages')).not.toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Expand queued messages' }));
    expect(screen.getByText('提交了吗')).not.toBeNull();
  });

  it('shows Paused status and a Resume button when queue is paused after Stop or failure', async () => {
    const onResume = vi.fn();
    render(
      <QueuedMessagesCard
        canResume
        canSendNow={() => true}
        items={items.slice(0, 1)}
        onEdit={vi.fn()}
        onRemove={vi.fn()}
        onReorder={vi.fn()}
        onResume={onResume}
        onSendNow={vi.fn()}
        paused
      />,
    );

    expect(screen.getByText('Paused')).not.toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Resume' }));
    expect(onResume).toHaveBeenCalledOnce();
  });
});
