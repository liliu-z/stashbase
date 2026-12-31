import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import type { SyncSettingsPort } from '@/features/settings/application/sync-ports';

import { CloudSyncRemoveDialog } from './cloud-sync-remove-dialog';

afterEach(cleanup);

function syncPort(overrides: Partial<SyncSettingsPort> = {}): SyncSettingsPort {
  return {
    status: vi.fn().mockResolvedValue({
      available: true,
      accountGeneration: 'gen-a',
      account: 'writer@example.invalid',
      scope: 'scope-a',
      binding: { status: 'synced', project: 'cloud-1' },
    }),
    preview: vi.fn(),
    history: vi.fn(),
    usage: vi.fn(),
    mutate: vi.fn().mockResolvedValue(undefined),
    unpublishReview: vi.fn().mockResolvedValue({
      reviewId: 'review-1',
      account: 'writer@example.invalid',
      project: { id: 'cloud-1', name: 'stashbase-web', fileCount: 215 },
      unverifiedCount: 0,
      sampleUnverifiedPaths: [],
    }),
    unpublish: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe('CloudSyncRemoveDialog', () => {
  it('pauses active sync, verifies local files, removes the cloud project, and closes', async () => {
    const api = syncPort();
    const onOpenChange = vi.fn();
    const onRefresh = vi.fn();

    render(
      <CloudSyncRemoveDialog
        open
        onOpenChange={onOpenChange}
        root="/Users/writer/Projects/stashbase-web"
        project="cloud-1"
        api={api}
        accountGeneration="gen-a"
        targetGeneration="gen-a"
        onRefresh={onRefresh}
      />,
    );

    expect(await screen.findByText(/All cloud files are verified in this folder/i)).toBeDefined();
    expect(api.mutate).toHaveBeenCalledWith(
      '/Users/writer/Projects/stashbase-web',
      'scope-a',
      { action: 'pause' },
      expect.any(AbortSignal),
    );

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Turn off Sync' }));

    await waitFor(() =>
      expect(api.unpublish).toHaveBeenCalledWith(
        'gen-a',
        'cloud-1',
        'review-1',
        false,
        expect.any(AbortSignal),
      ),
    );
    expect(onRefresh).toHaveBeenCalledOnce();
    expect(onOpenChange).toHaveBeenCalledWith(false);
    // Must not resume after successful removal.
    expect(api.mutate).toHaveBeenCalledTimes(1);
  });

  it('resumes sync when cancelled after pausing for review', async () => {
    const api = syncPort();
    const onOpenChange = vi.fn();

    render(
      <CloudSyncRemoveDialog
        open
        onOpenChange={onOpenChange}
        root="/Users/writer/Projects/stashbase-web"
        project="cloud-1"
        api={api}
        accountGeneration="gen-a"
        targetGeneration="gen-a"
        onRefresh={vi.fn()}
      />,
    );

    await screen.findByRole('button', { name: 'Turn off Sync' });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(api.unpublish).not.toHaveBeenCalled();
    expect(onOpenChange).toHaveBeenCalledWith(false);
    await waitFor(() =>
      expect(api.mutate).toHaveBeenLastCalledWith(
        '/Users/writer/Projects/stashbase-web',
        'scope-a',
        { action: 'resume' },
        expect.any(AbortSignal),
      ),
    );
  });

  it('requires explicit acknowledgement when cloud files cannot be verified locally', async () => {
    const api = syncPort({
      unpublishReview: vi.fn().mockResolvedValue({
        reviewId: 'review-loss',
        account: 'writer@example.invalid',
        project: { id: 'cloud-1', name: 'stashbase-web', fileCount: 10 },
        unverifiedCount: 2,
        sampleUnverifiedPaths: ['notes/mobile-only.md'],
      }),
    });

    render(
      <CloudSyncRemoveDialog
        open
        onOpenChange={vi.fn()}
        root="/Users/writer/Projects/stashbase-web"
        project="cloud-1"
        api={api}
        accountGeneration="gen-a"
        targetGeneration="gen-a"
        onRefresh={vi.fn()}
      />,
    );

    const submit = await screen.findByRole('button', { name: 'Turn off Sync' });
    expect(submit).toHaveProperty('disabled', true);
    expect(screen.getByText(/2 cloud files could not be verified/i)).toBeDefined();

    const user = userEvent.setup();
    await user.click(screen.getByRole('checkbox'));
    expect(submit).toHaveProperty('disabled', false);
    await user.click(submit);

    await waitFor(() =>
      expect(api.unpublish).toHaveBeenCalledWith(
        'gen-a',
        'cloud-1',
        'review-loss',
        true,
        expect.any(AbortSignal),
      ),
    );
  });
});
