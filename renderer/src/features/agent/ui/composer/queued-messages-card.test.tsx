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

  it('shows quiet count header, collapse toggle, and Send now / inline Edit / Delete actions without Pause or Resume chrome', async () => {
    const onSendNow = vi.fn();
    const onEdit = vi.fn();
    const onEditingChange = vi.fn();
    const onRemove = vi.fn();
    const onReorder = vi.fn();

    render(
      <QueuedMessagesCard
        canSendNow={() => true}
        items={items}
        onEdit={onEdit}
        onEditingChange={onEditingChange}
        onRemove={onRemove}
        onReorder={onReorder}
        onSendNow={onSendNow}
      />,
    );

    expect(screen.getByText('Queued')).not.toBeNull();
    expect(screen.getByText('2')).not.toBeNull();
    expect(screen.queryByText('Paused')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Resume' })).toBeNull();
    expect(screen.getByText('提交了吗')).not.toBeNull();

    await userEvent.click(
      screen.getByRole('button', { name: 'Send queued message now: 提交了吗' }),
    );
    expect(onSendNow).toHaveBeenCalledWith(items[0]);

    await userEvent.click(screen.getByRole('button', { name: 'Edit queued message: 提交了吗' }));
    expect(onEditingChange).toHaveBeenLastCalledWith(true);
    const input = screen.getByRole('textbox', { name: 'Edit queued message 1' });
    await userEvent.clear(input);
    await userEvent.type(input, '先检查再提交{Enter}');
    expect(onEdit).toHaveBeenCalledWith(items[0], '先检查再提交');
    expect(onEditingChange).toHaveBeenLastCalledWith(false);

    await userEvent.click(screen.getByRole('button', { name: 'Remove queued message: 提交了吗' }));
    expect(onRemove).toHaveBeenCalledWith(items[0]);

    // Collapse hides rows while keeping the header and count visible.
    await userEvent.click(screen.getByRole('button', { name: 'Collapse queued messages' }));
    expect(screen.queryByText('提交了吗')).toBeNull();
    expect(screen.getByText('Queued')).not.toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Expand queued messages' }));
    expect(screen.getByText('提交了吗')).not.toBeNull();
  });

  it('cancels inline editing on Escape without calling onEdit', async () => {
    const onEdit = vi.fn();
    render(
      <QueuedMessagesCard
        canSendNow={() => true}
        items={items}
        onEdit={onEdit}
        onRemove={vi.fn()}
        onReorder={vi.fn()}
        onSendNow={vi.fn()}
      />,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Edit queued message: 提交了吗' }));
    const input = screen.getByRole('textbox', { name: 'Edit queued message 1' });
    await userEvent.type(input, ' 改一半{Escape}');

    expect(onEdit).not.toHaveBeenCalled();
    expect(screen.queryByRole('textbox', { name: 'Edit queued message 1' })).toBeNull();
    expect(screen.getByText('提交了吗')).not.toBeNull();
  });
});
