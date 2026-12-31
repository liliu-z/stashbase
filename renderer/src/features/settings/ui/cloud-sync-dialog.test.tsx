import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import type { SyncPreview, SyncSettingsPort } from '@/features/settings/application/sync-ports';

import { CloudSyncDialog } from './cloud-sync-dialog';

afterEach(cleanup);

function syncPort(overrides: Partial<SyncSettingsPort> = {}): SyncSettingsPort {
  return {
    status: vi.fn().mockResolvedValue({
      available: true,
      accountGeneration: 'gen-a',
      account: 'writer@example.invalid',
      scope: 'scope-a',
      binding: null,
    }),
    preview: vi.fn().mockResolvedValue({
      previewId: 'preview-1',
      account: 'writer@example.invalid',
      count: 215,
      bytes: 10_500_000,
      skippedCount: 14,
      skips: [{ path: '.env', reason: 'excluded' }],
      usage: { usedBytes: '0', limitBytes: '100000000', projectCount: 0, projectLimit: 5 },
      projects: [],
    } satisfies SyncPreview),
    history: vi.fn(),
    usage: vi.fn(),
    mutate: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe('CloudSyncDialog', () => {
  it('enables Sync directly from a focused confirmation dialog and closes on success', async () => {
    const api = syncPort();
    const onOpenChange = vi.fn();
    const onRefresh = vi.fn();

    render(
      <CloudSyncDialog
        open
        onOpenChange={onOpenChange}
        root="/Users/writer/Projects/stashbase-web"
        api={api}
        accountGeneration="gen-a"
        targetGeneration="gen-a"
        onOpenAccount={vi.fn()}
        onOpenManage={vi.fn()}
        onOpenSettings={vi.fn()}
        onRefresh={onRefresh}
      />,
    );

    expect(await screen.findByText(/215 files · 10\.5 MB · Private/)).toBeDefined();
    expect(screen.getByText(/14 skipped or excluded entries/)).toBeDefined();
    expect(screen.queryByRole('combobox', { name: 'Cloud project' })).toBeNull();
    expect(screen.queryByLabelText('Settings sections')).toBeNull();

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Enable Sync' }));

    await waitFor(() =>
      expect(api.mutate).toHaveBeenCalledWith(
        '/Users/writer/Projects/stashbase-web',
        'scope-a',
        { action: 'enable', previewId: 'preview-1', selection: { name: 'stashbase-web' } },
        expect.any(AbortSignal),
      ),
    );
    expect(onRefresh).toHaveBeenCalledOnce();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('lets the user connect to an existing cloud project when quota blocks a new one', async () => {
    const usage = {
      usedBytes: '50',
      limitBytes: '100',
      projectCount: 1,
      projectLimit: 1,
      fileCount: 1,
      fileLimit: 10,
    };
    const api = syncPort({
      preview: vi.fn().mockResolvedValue({
        previewId: 'preview-quota',
        account: 'writer@example.invalid',
        count: 3,
        bytes: 1200,
        skippedCount: 0,
        skips: [],
        usage,
        projectedUsage: { ...usage, projectCount: 2 },
        exceeded: ['projects'],
        projects: [
          {
            id: 'cloud-existing',
            name: 'Novel',
            fileCount: 2,
            createdAt: '2026-12-25T00:00:00Z',
          },
        ],
      } satisfies SyncPreview),
    });
    const onOpenChange = vi.fn();

    render(
      <CloudSyncDialog
        open
        onOpenChange={onOpenChange}
        root="/Users/writer/Projects/Novel"
        api={api}
        accountGeneration="gen-a"
        targetGeneration="gen-a"
        onOpenAccount={vi.fn()}
        onOpenManage={vi.fn()}
        onOpenSettings={vi.fn()}
        onRefresh={vi.fn()}
      />,
    );

    const enableButton = await screen.findByRole('button', { name: 'Enable Sync' });
    expect(enableButton).toHaveProperty('disabled', true);
    expect(screen.getByText(/Plan limit reached/)).toBeDefined();

    const user = userEvent.setup();
    await user.click(screen.getByText('Connect to an existing cloud project'));
    await user.selectOptions(
      screen.getByRole('combobox', { name: 'Cloud project' }),
      'cloud-existing',
    );
    await user.click(screen.getByRole('button', { name: 'Connect' }));

    await waitFor(() =>
      expect(api.mutate).toHaveBeenCalledWith(
        '/Users/writer/Projects/Novel',
        'scope-a',
        { action: 'enable', previewId: 'preview-quota', selection: { project: 'cloud-existing' } },
        expect.any(AbortSignal),
      ),
    );
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('rejects a changed account generation instead of enabling Sync on stale state', async () => {
    const api = syncPort();
    render(
      <CloudSyncDialog
        open
        onOpenChange={vi.fn()}
        root="/Users/writer/Projects/Novel"
        api={api}
        accountGeneration="gen-b"
        targetGeneration="gen-a"
        onOpenAccount={vi.fn()}
        onOpenManage={vi.fn()}
        onOpenSettings={vi.fn()}
        onRefresh={vi.fn()}
      />,
    );

    expect(screen.getByText('Project or account changed. Reopen Cloud Sync.')).toBeDefined();
    expect(api.status).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Enable Sync' })).toBeNull();
  });
});
