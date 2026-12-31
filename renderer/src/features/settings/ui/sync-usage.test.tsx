import { cleanup, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vite-plus/test';

import {
  SyncRequestError,
  type SyncSettingsPort,
} from '@/features/settings/application/sync-ports';
import { withQueryClient } from '@/test/query';

import { syncReason } from './sync-copy';
import { SyncPanel } from './sync-panel';
import { SyncPublishReview } from './sync-publish-review';
import { SyncPublishedPanel } from './sync-published-panel';
import { SyncUsageRows, SyncDiagnostics, TransferUsage } from './sync-usage';

afterEach(cleanup);

it('keeps older account totals in English on zh-CN without claiming an unknown split', () => {
  const language = vi.spyOn(navigator, 'language', 'get').mockReturnValue('zh-CN');
  try {
    const { container } = withQueryClient(
      <div style={{ width: 320 }}>
        <SyncUsageRows usage={{ projectCount: 1, usedBytes: '122', limitBytes: '1000' }} />
      </div>,
    );
    expect(container.textContent).toContain('Sync storage · Unknown');
    expect(container.textContent).toContain('Publish storage · Unknown');
    expect(container.textContent).toContain('Remaining 878');
  } finally {
    language.mockRestore();
  }
});

it.each(['bad-date', '2001-01-01T00:00:00Z'])('hides unusable transfer period %s', (resetAt) => {
  const { container } = withQueryClient(
    <TransferUsage usage={{ used: '90', limit: '100', reserved: '4', resetAt }} />,
  );
  expect(container.textContent).toBe('Account public transfer · Unknown');
});

it('keeps the last successful account sample on refresh failure and shows account traffic once', async () => {
  const user = userEvent.setup();
  const api: SyncSettingsPort = {
    status: vi.fn(),
    mutate: vi.fn(),
    history: vi.fn(),
    usage: vi.fn(),
    preview: vi.fn(),
    publishedProjects: vi
      .fn()
      .mockResolvedValueOnce({
        sharingAvailable: true,
        usage: {
          usedBytes: '76',
          limitBytes: '100',
          projectCount: 2,
          access: 'retrieve',
          syncBytes: '20',
          publishBytes: '56',
          shareTransfer: {
            used: '80',
            reserved: '10',
            limit: '100',
            resetAt: new Date(Date.now() + 86400000).toISOString(),
          },
        },
        projects: [
          { id: 'one', name: 'A', storageBytes: '19', fileCount: 3 },
          { id: 'two', name: 'B', storageBytes: '1', fileCount: 2 },
        ],
      })
      .mockRejectedValueOnce(new SyncRequestError('offline'))
      .mockRejectedValueOnce(new Error('internal detail /private/project.md')),
  };
  withQueryClient(
    <div style={{ width: 940 }}>
      <SyncPublishedPanel api={api} generation="g" onUpgrade={vi.fn()} refresh={vi.fn()} />
    </div>,
  );
  expect(await screen.findByText(/3 files · 19/)).toBeDefined();
  expect(screen.getAllByText(/Account public transfer/)).toHaveLength(1);
  expect(screen.getByText(/Read-only access/)).toBeDefined();
  await user.click(screen.getByRole('button', { name: 'Refresh' }));
  expect((await screen.findByRole('alert')).textContent).toBe(
    'Sync is offline. Try again when connected.',
  );
  await user.click(screen.getByRole('button', { name: 'Refresh' }));
  await screen.findByText('Unable to check synced projects. Try again online.');
  expect(screen.queryByText(/internal detail/)).toBeNull();
  expect(screen.getByText('Last checked')).toBeDefined();
  expect(screen.getByText(/Publish storage · 56/)).toBeDefined();
  expect(api.mutate).not.toHaveBeenCalled();
});

it('shows first transfer progress and the refused projection without retrying a quota failure', async () => {
  const onUpgrade = vi.fn();
  const mutate = vi.fn().mockRejectedValue(
    new SyncRequestError('sync_quota_exceeded', ['files'], {
      usedBytes: '120',
      limitBytes: '1000',
      projectCount: 1,
      fileCount: 11,
    }),
  );
  withQueryClient(
    <SyncPanel
      root="/project"
      api={{ status: vi.fn(), preview: vi.fn(), history: vi.fn(), usage: vi.fn(), mutate }}
      status={{
        available: true,
        binding: {
          status: 'syncing',
          progress: { filesTransferred: 2, totalFiles: 3, bytesTransferred: 80, totalBytes: 120 },
        },
      }}
      refresh={vi.fn()}
      onManage={vi.fn()}
      onUpgrade={onUpgrade}
    />,
  );
  const user = userEvent.setup();
  const progress = screen.getByRole('progressbar', { name: 'First transfer' });
  expect(progress).toHaveProperty('value', 2);
  expect(progress).toHaveProperty('max', 3);
  await user.click(screen.getByRole('button', { name: 'Update now' }));
  await screen.findByText(/After the refused transfer.*Live files 11/);
  await user.click(screen.getByRole('button', { name: 'Upgrade' }));
  expect(onUpgrade).toHaveBeenCalledOnce();
  expect(mutate).toHaveBeenCalledOnce();
});

it('identifies a retrieval-only connection without offering uploads or two-way consent', async () => {
  const submit = vi.fn();
  withQueryClient(
    <SyncPublishReview
      root="/work"
      busy={false}
      initialProject="cloud"
      onSubmit={submit}
      onUpgrade={vi.fn()}
      onCancel={vi.fn()}
      onManage={vi.fn()}
      preview={{
        account: 'synthetic',
        previewId: 'review',
        count: 0,
        bytes: 0,
        skippedCount: 0,
        skips: [],
        usage: { usedBytes: '0', limitBytes: '100', projectCount: 1, access: 'retrieve' },
        projects: [{ id: 'cloud', name: 'Cloud' }],
      }}
    />,
  );
  expect(screen.getByText('Download only')).toBeDefined();
  expect(screen.queryByText('Two-way changes')).toBeNull();
  expect(screen.queryByText('Create a new cloud project')).toBeNull();
  await userEvent.setup().click(screen.getByRole('button', { name: 'Retrieve files' }));
  expect(submit).toHaveBeenCalledWith({
    action: 'enable',
    previewId: 'review',
    selection: { project: 'cloud' },
  });
});

it('copies allowlisted diagnostics only after an explicit request', async () => {
  const user = userEvent.setup();
  await navigator.clipboard.writeText('existing');
  const secret = 'ABC-PRIVATE:/note.md';
  withQueryClient(
    <SyncDiagnostics
      status={{
        clientVersion: '1.2.3',
        available: true,
        account: secret,
        scope: secret,
        binding: {
          status: 'needs-attention',
          project: secret,
          reason: secret,
          pending: 2,
          skips: [{ nativePath: secret, reason: secret }],
          recovery: [{ path: secret, digest: secret }],
          checkedAt: '2026-12-31T23:59:59Z',
        },
      }}
    />,
  );
  expect(await navigator.clipboard.readText()).toBe('existing');
  await user.click(screen.getByRole('button', { name: 'Copy diagnostics' }));
  await screen.findByRole('button', { name: 'Copied' });
  expect(JSON.parse(await navigator.clipboard.readText())).toEqual({
    clientVersion: '1.2.3',
    surface: 'desktop-sync',
    status: 'needs-attention',
    pending: 2,
    skipped: 1,
    recovery: 1,
    checkedAt: '2026-12-31T23:59:59.000Z',
  });
  expect(syncReason(secret, true)).not.toContain(secret);
  expect(syncReason('sync_access_denied')).toMatch(/restricted/);
  expect(syncReason('auth_required')).toMatch(/Sign in/);
  expect(syncReason('project-unavailable')).toMatch(/unavailable/);
});
