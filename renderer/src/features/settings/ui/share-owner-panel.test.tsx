import { onlineManager } from '@tanstack/react-query';
import { cleanup, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vite-plus/test';

import type {
  ShareOwnerState,
  SharePort,
  ShareReview,
} from '@/features/settings/application/share-ports';
import {
  SyncRequestError,
  type SyncSettingsPort,
  type SyncStatusView,
} from '@/features/settings/application/sync-ports';
import { AccountProvider } from '@/features/settings/ui/account/account-provider';
import { accountPort, agentRuntimePort, SIGNED_IN_ACCOUNT } from '@/test/fakes/settings';
import { queryWrapper, withQueryClient } from '@/test/query';

import ManagedSettings from './managed-settings';
import { ShareExposureReview } from './share-exposure-review';
import { ShareOwnerPanel } from './share-owner-panel';
import { syncReason } from './sync-copy';
import { SyncPanel } from './sync-panel';
import { SyncPublishReview } from './sync-publish-review';
import { SyncPublishedPanel } from './sync-published-panel';
import { SyncUsageRows, SyncDiagnostics, TransferUsage } from './sync-usage';

afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
});

function sharingFixture(initiallyActive = false) {
  const timestamp = '2026-12-26T12:00:00Z';
  const status = (
    generation: string,
    active: boolean,
  ): ShareOwnerState & { status: NonNullable<ShareOwnerState['status']> } => ({
    available: true,
    account: 'writer@example.test',
    checkedAt: new Date().toISOString(),
    status: {
      generation,
      grant: active ? 'active' : 'private',
      scopeVersion: active ? 1 : null,
      availability: 'available',
      actions: { enable: !active, replace: active, copy: active, stop: true },
      usage: { used: '0', reserved: '0', limit: '1000000', resetAt: timestamp },
      changedAt: active ? timestamp : null,
    },
  });
  const original = {
    path: 'notes/page.md',
    version: '2',
    kind: 'markdown' as const,
    size: 12,
    updatedAt: timestamp,
  };
  const review: ShareReview = {
    reviewId: 'review',
    account: 'writer@example.test',
    name: 'Cloud library',
    generation: initiallyActive ? '1' : '0',
    syncEpoch: 'epoch',
    headSeq: '5',
    scopeVersion: 1,
    includedCount: 201,
    folderCount: 2,
    excludedCount: 1,
    included: [original],
    excluded: [{ path: 'AGENTS.md', reason: 'instruction' }],
    nextCursor: 'page-2',
  };
  let current: ShareOwnerState = status(initiallyActive ? '1' : '0', initiallyActive);
  const link = 'https://stashbase.ai/share/#synthetic';
  const port: SharePort = {
    status: vi.fn(async () => current),
    review: vi.fn(async () => review),
    read: vi.fn(async () => ({ text: 'Cloud original' })),
    create: vi.fn(async () => {
      current = status('1', true);
      return { generation: '1', url: link };
    }),
    copy: vi.fn(async () => ({ generation: '1', url: link })),
    stop: vi.fn(async () => {
      current = status('2', false);
      return { generation: '2', grant: 'private' as const };
    }),
  };
  return {
    port,
    review,
    original,
    link,
    target: { accountGeneration: 'owner-a', project: 'cloud-project' },
    setState(next: ShareOwnerState) {
      current = next;
    },
    status,
  };
}

it('reviews exact paged cloud originals and creates without copying, then copies and stops explicitly', async () => {
  const fixture = sharingFixture();
  const { port, target, review, original, link } = fixture;
  vi.mocked(port.review)
    .mockResolvedValueOnce(review)
    .mockResolvedValueOnce({
      ...review,
      included: [{ ...original, path: 'other/last.txt' }],
      excluded: [],
      nextCursor: undefined,
    });
  const user = userEvent.setup();
  withQueryClient(<ShareOwnerPanel port={port} target={target} name="Selected project" />);
  await user.click(await screen.findByRole('button', { name: 'Review files and create link' }));
  expect(await screen.findByText('201 files · 2 folders · 1 excluded')).toBeDefined();
  await user.click(screen.getByText('Review files (1)'));
  await user.click(screen.getByRole('button', { name: 'Open cloud original · notes/page.md' }));
  expect(await screen.findByText('Cloud original')).toBeDefined();
  expect(port.read).toHaveBeenCalledWith(target, 'review', original, expect.any(AbortSignal));
  await user.click(screen.getByRole('button', { name: 'Next page' }));
  await screen.findByRole('button', { name: 'Open cloud original · other/last.txt' });
  expect(port.review).toHaveBeenLastCalledWith(target, expect.any(AbortSignal), {
    reviewId: 'review',
    cursor: 'page-2',
  });
  expect(port.create).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: 'Create link' }));
  const copy = await screen.findByRole('button', { name: 'Copy library link' });
  expect(port.create).toHaveBeenCalledWith(target, 'enable', 'review', expect.any(AbortSignal));
  expect(await navigator.clipboard.readText()).not.toBe(link);
  expect(screen.queryByText(link)).toBeNull();
  await user.click(copy);
  await waitFor(async () => expect(await navigator.clipboard.readText()).toBe(link));
  await user.click(screen.getByRole('button', { name: 'Stop sharing' }));
  expect(port.stop).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: 'Confirm Stop' }));
  await screen.findByRole('button', { name: 'Review files and create link' });
  expect(port.stop).toHaveBeenCalledWith(target, '1', expect.any(AbortSignal));
});

it('keeps Stop visible during a reader rollback and hides link actions for an unsupported scope', async () => {
  const { port, target, status, setState } = sharingFixture(true);
  const active = status('1', true);
  setState({ ...active, status: { ...active.status, scopeVersion: 3, availability: 'paused' } });
  const user = userEvent.setup();
  withQueryClient(<ShareOwnerPanel port={port} target={target} name="Cloud library" />);
  expect(await screen.findByText(/Public reader service paused/)).toBeDefined();
  expect(screen.getByText(/Additional cloud files may be visible/)).toBeDefined();
  expect(screen.queryByRole('button', { name: 'Copy library link' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Replace link' })).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Stop sharing' }));
  await user.click(screen.getByRole('button', { name: 'Confirm Stop' }));
  await waitFor(() => expect(port.stop).toHaveBeenCalledWith(target, '1', expect.any(AbortSignal)));
});

it('does not suggest a new public link while the reader service is paused', async () => {
  const { port, target, status, setState } = sharingFixture();
  const privateState = status('0', false);
  setState({ ...privateState, status: { ...privateState.status, availability: 'paused' } });
  withQueryClient(<ShareOwnerPanel port={port} target={target} name="Cloud library" />);
  expect(await screen.findByText(/Public reader service paused/)).toBeDefined();
  expect(screen.queryByRole('button', { name: 'Review files and create link' })).toBeNull();
  expect(port.create).not.toHaveBeenCalled();
});

it('treats pending private generation as uncertain and permits cancel after restart', async () => {
  const { port, target, status, setState } = sharingFixture();
  setState({ ...status('0', false), stale: true, pending: { action: 'enable', generation: '1' } });
  withQueryClient(<ShareOwnerPanel port={port} target={target} name="Cloud library" />);
  expect(await screen.findByText(/Sharing status unknown/)).toBeDefined();
  expect(screen.queryByRole('button', { name: 'Review files and create link' })).toBeNull();
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Cancel pending sharing' }));
  await user.click(screen.getByRole('button', { name: 'Confirm Stop' }));
  await waitFor(() => expect(port.stop).toHaveBeenCalledWith(target, '1', expect.any(AbortSignal)));
});

it('discards a returned link when the selected account or project changes before clipboard copy', async () => {
  const { port, target, link } = sharingFixture(true);
  let resolveCopy: ((value: { generation: string; url: string }) => void) | undefined;
  vi.mocked(port.copy).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveCopy = resolve;
      }),
  );
  const user = userEvent.setup();
  await navigator.clipboard.writeText('existing clipboard');
  const view = withQueryClient(
    <ShareOwnerPanel port={port} target={target} name="Cloud library" />,
  );
  await user.click(await screen.findByRole('button', { name: 'Copy library link' }));
  await waitFor(() => expect(resolveCopy).toBeDefined());
  const Wrapper = queryWrapper(view.client);
  view.rerender(
    <Wrapper>
      <ShareOwnerPanel
        key="changed"
        port={port}
        target={{ ...target, project: 'other-project' }}
        name="Other cloud library"
      />
    </Wrapper>,
  );
  resolveCopy?.({ generation: '1', url: link });
  await waitFor(() => expect(screen.getByText('Other cloud library')).toBeDefined());
  expect(await navigator.clipboard.readText()).toBe('existing clipboard');
});

it('rechecks changed sharing before allowing a reviewed batch, and tolerates a stable unknown state', async () => {
  const { port, target, status, setState } = sharingFixture();
  const confirm = vi.fn();
  withQueryClient(
    <ShareExposureReview
      port={port}
      target={target}
      description="Local text changes may become visible."
      candidates={{ count: 2, paths: ['drafts/changed.md'] }}
      busy={false}
    >
      {(verify, checking) => (
        <button disabled={checking} onClick={() => verify(confirm)}>
          Connect
        </button>
      )}
    </ShareExposureReview>,
  );
  await screen.findByText('Private');
  const user = userEvent.setup();
  setState(status('1', true));
  await user.click(screen.getByRole('button', { name: 'Connect' }));
  await screen.findByText('Sharing changed. Review the current status and confirm again.');
  expect(screen.getByText('2 potentially visible local files')).toBeDefined();
  expect(screen.getByText('drafts/changed.md')).toBeDefined();
  expect(confirm).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: 'Connect' }));
  await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
  setState({ ...status('1', true), stale: true });
  await user.click(screen.getByRole('button', { name: 'Connect' }));
  await screen.findByText('Sharing status unknown');
  expect(confirm).toHaveBeenCalledTimes(1);
  await user.click(screen.getByRole('button', { name: 'Connect' }));
  await waitFor(() => expect(confirm).toHaveBeenCalledTimes(2));
});

it('marks text-only transfer candidates as incomplete when a newer scope is active', async () => {
  const { port, target, status, setState } = sharingFixture(true);
  const active = status('1', true);
  setState({ ...active, status: { ...active.status, scopeVersion: 2 } });
  const confirm = vi.fn();
  withQueryClient(
    <ShareExposureReview
      port={port}
      target={target}
      busy={false}
      description="Review local changes"
      candidates={{ count: 0, paths: [] }}
    >
      {(verify, checking) => (
        <button disabled={checking} onClick={() => verify(confirm)}>
          Continue
        </button>
      )}
    </ShareExposureReview>,
  );
  await screen.findByText(
    'Local sharing scope is unknown. More files may become visible when this device syncs.',
  );
  expect(screen.getByText(/Additional cloud files may be visible/)).toBeDefined();
  expect(screen.getByRole('button', { name: 'Stop sharing first' })).toBeDefined();
  await userEvent.setup().click(screen.getByRole('button', { name: 'Continue' }));
  await waitFor(() => expect(confirm).toHaveBeenCalledWith('active:1:2'));
});

it('leaves the existing connection action usable when the Share API is unavailable', async () => {
  const { port, target, setState } = sharingFixture();
  setState({ available: false, account: '' });
  const confirm = vi.fn();
  withQueryClient(
    <ShareExposureReview
      port={port}
      target={target}
      description="Local changes may become visible."
      busy={false}
    >
      {(verify, checking) => (
        <button disabled={checking} onClick={() => verify(confirm)}>
          Connect
        </button>
      )}
    </ShareExposureReview>,
  );
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Connect' })).toHaveProperty('disabled', false),
  );
  expect(screen.queryByText('Local changes may become visible.')).toBeNull();
  await userEvent.setup().click(screen.getByRole('button', { name: 'Connect' }));
  expect(confirm).toHaveBeenCalledTimes(1);
});

it('opens owner management for an unbound publication and exposes no link without explicit creation', async () => {
  const fixture = sharingFixture();
  const api = {
    share: fixture.port,
    status: vi.fn(),
    history: vi.fn(),
    usage: vi.fn(),
    preview: vi.fn(),
    mutate: vi.fn(),
    publishedProjects: vi.fn().mockResolvedValue({
      sharingAvailable: true,
      projects: [{ id: fixture.target.project, name: 'Cloud only' }],
      usage: { usedBytes: '0', limitBytes: '100', projectCount: 1 },
    }),
  };
  withQueryClient(
    <AccountProvider port={accountPort(SIGNED_IN_ACCOUNT)} openExternal={vi.fn()}>
      <ManagedSettings
        sync={{ api, available: true, accountGeneration: fixture.target.accountGeneration }}
        agentRuntimeApi={agentRuntimePort()}
        onClose={vi.fn()}
        onSectionChange={vi.fn()}
        section="sync"
        open
      />
    </AccountProvider>,
  );
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Sharing settings' }));
  await screen.findByRole('button', { name: 'Review files and create link' });
  expect(fixture.port.status).toHaveBeenCalledWith(fixture.target, expect.any(AbortSignal));
  expect(fixture.port.create).not.toHaveBeenCalled();
  expect(api.mutate).not.toHaveBeenCalled();
});
it('reports a concurrent revocation after creation without claiming the link is ready', async () => {
  const { port, target, status, setState, link } = sharingFixture();
  vi.mocked(port.create).mockImplementationOnce(async () => {
    setState(status('2', false));
    return { generation: '1', url: link };
  });
  withQueryClient(<ShareOwnerPanel port={port} target={target} name="Cloud library" />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Review files and create link' }));
  await user.click(await screen.findByRole('button', { name: 'Create link' }));
  await screen.findByText('Sharing changed. Review the current status and confirm again.');
  expect(screen.queryByText('Link ready. Copy it to share your knowledge base.')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Copy library link' })).toBeNull();
});

it('reviews pending eligible files before an Update now requested from the share review', async () => {
  const fixture = sharingFixture(true);
  const root = '/local/cloud-library';
  const scope = 'scope';
  const status: SyncStatusView = {
    available: true,
    sharingAvailable: true,
    accountGeneration: fixture.target.accountGeneration,
    scope,
    account: 'writer@example.test',
    binding: {
      project: fixture.target.project,
      status: 'needs-attention',
      pending: 2,
      shareCandidates: { count: 2, paths: ['drafts/chapter.md'] },
    },
  };
  const api: SyncSettingsPort = {
    share: fixture.port,
    transferReview: vi.fn().mockResolvedValue({
      reviewId: 'transfer-review',
      complete: true,
      skippedCount: 0,
      candidates: { count: 2, paths: ['drafts/chapter.md'] },
    }),
    status: vi.fn().mockResolvedValue(status),
    preview: vi.fn(),
    history: vi.fn(),
    usage: vi.fn(),
    mutate: vi.fn().mockResolvedValue(undefined),
  };
  const user = userEvent.setup();
  withQueryClient(
    <SyncPanel
      root={root}
      api={api}
      status={status}
      refresh={vi.fn()}
      onManage={vi.fn()}
      onUpgrade={vi.fn()}
    />,
  );
  await user.click(await screen.findByRole('button', { name: 'Replace link' }));
  await screen.findByRole('button', { name: 'Confirm replacement' });
  await user.click(screen.getByRole('button', { name: 'Update now and review again' }));
  const batch = await screen.findByRole('region', { name: 'Review pending work' });
  expect(await within(batch).findByText('drafts/chapter.md')).toBeDefined();
  expect(api.mutate).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: 'Confirm replacement' })).toBeNull();
  await user.click(within(batch).getByRole('button', { name: 'Update now' }));
  await waitFor(() =>
    expect(api.mutate).toHaveBeenCalledWith(
      root,
      scope,
      { action: 'refresh', transferReviewId: 'transfer-review', sharingFingerprint: 'active:1:1' },
      expect.any(AbortSignal),
    ),
  );
  await waitFor(() =>
    expect(screen.queryByRole('region', { name: 'Review pending work' })).toBeNull(),
  );
  expect(fixture.port.review).toHaveBeenCalledTimes(1);
  await user.click(await screen.findByRole('button', { name: 'Replace link' }));
  await screen.findByRole('button', { name: 'Confirm replacement' });
  expect(fixture.port.review).toHaveBeenCalledTimes(2);
});

it('updates immediately and requests a fresh review with no pending local changes', async () => {
  const fixture = sharingFixture(true);
  const root = '/local/cloud-library';
  const scope = 'scope';
  const status: SyncStatusView = {
    available: true,
    sharingAvailable: true,
    accountGeneration: fixture.target.accountGeneration,
    scope,
    account: 'writer@example.test',
    binding: { project: fixture.target.project, status: 'synced', pending: 0 },
  };
  const api: SyncSettingsPort = {
    share: fixture.port,
    status: vi.fn().mockResolvedValue(status),
    preview: vi.fn(),
    history: vi.fn(),
    usage: vi.fn(),
    mutate: vi.fn().mockResolvedValue(undefined),
  };
  withQueryClient(
    <SyncPanel
      root={root}
      api={api}
      status={status}
      refresh={vi.fn()}
      onManage={vi.fn()}
      onUpgrade={vi.fn()}
    />,
  );
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Replace link' }));
  await user.click(await screen.findByRole('button', { name: 'Update now and review again' }));
  await waitFor(() =>
    expect(api.mutate).toHaveBeenCalledWith(
      root,
      scope,
      { action: 'refresh' },
      expect.any(AbortSignal),
    ),
  );
  await screen.findByText(
    'Update requested. Review the current cloud files again after synchronization.',
  );
  expect(screen.queryByRole('button', { name: 'Confirm replacement' })).toBeNull();
  expect(fixture.port.review).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('region', { name: 'Review pending work' })).toBeNull();
  await user.click(await screen.findByRole('button', { name: 'Replace link' }));
  await screen.findByRole('button', { name: 'Confirm replacement' });
  expect(fixture.port.review).toHaveBeenCalledTimes(2);
});

it('settles a cold offline sharing check and permits the existing explicit local decision', async () => {
  onlineManager.setOnline(false);
  const fixture = sharingFixture();
  vi.mocked(fixture.port.status).mockRejectedValue(new Error('offline'));
  const confirm = vi.fn();
  withQueryClient(
    <ShareExposureReview
      port={fixture.port}
      target={fixture.target}
      busy={false}
      description="Review local changes"
      candidateCoverageUnknown
    >
      {(verify, checking) => (
        <button disabled={checking} onClick={() => verify(confirm)}>
          Continue
        </button>
      )}
    </ShareExposureReview>,
  );
  await screen.findByText(
    'Local sharing scope is unknown. More files may become visible when this device syncs.',
  );
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Continue' }).hasAttribute('disabled')).toBe(false),
  );
  await userEvent.setup().click(screen.getByRole('button', { name: 'Continue' }));
  await waitFor(() => expect(confirm).toHaveBeenCalledWith('unknown:::'));
});

it('clears a rejected pending outcome at the same generation when the owner checks again', async () => {
  const fixture = sharingFixture();
  fixture.setState({
    ...fixture.status('0', false),
    stale: true,
    pending: { action: 'enable', generation: '0' },
  });
  withQueryClient(
    <ShareOwnerPanel port={fixture.port} target={fixture.target} name="Cloud library" />,
  );
  const recheck = await screen.findByRole('button', { name: 'Recheck sharing' });
  fixture.setState(fixture.status('0', false));
  await userEvent.setup().click(recheck);
  expect(
    (await screen.findByRole('button', { name: 'Review files and create link' })).hasAttribute(
      'disabled',
    ),
  ).toBe(false);
});

it('keeps recovery and restore in English on zh-CN and forwards the reviewed sharing state', async () => {
  vi.spyOn(navigator, 'language', 'get').mockReturnValue('zh-CN');
  const fixture = sharingFixture(true);
  const root = '/local/cloud-library';
  const scope = 'scope';
  const recovery = [{ path: 'local.md', digest: 'fixture-digest' }];
  const status: SyncStatusView = {
    available: true,
    sharingAvailable: true,
    accountGeneration: fixture.target.accountGeneration,
    scope,
    account: 'writer@example.test',
    binding: {
      project: fixture.target.project,
      status: 'needs-attention',
      recovery,
      skips: [{ nativePath: 'draft.md', reason: 'moved-skipped' }],
    },
  };
  const api: SyncSettingsPort = {
    share: fixture.port,
    status: vi.fn().mockResolvedValue(status),
    preview: vi.fn(),
    history: vi.fn().mockResolvedValue({
      versions: [
        {
          path: 'notes.md',
          versionId: 'version-id',
          version: '1',
          size: 12,
          createdAt: '2026-12-26T12:00:00Z',
          expiresAt: '2026-12-27T12:00:00Z',
        },
      ],
      currentVersion: '2',
      nextCursor: null,
    }),
    usage: vi.fn(),
    mutate: vi.fn().mockResolvedValue(undefined),
  };
  withQueryClient(
    <SyncPanel
      root={root}
      api={api}
      status={status}
      refresh={vi.fn()}
      onManage={vi.fn()}
      onUpgrade={vi.fn()}
    />,
  );
  const user = userEvent.setup();
  expect(screen.getByRole('region', { name: 'Review local-only files' })).toBeDefined();
  expect(
    screen.getByText('Moved to a skipped path. Move the file back to a syncable location.'),
  ).toBeDefined();
  await user.click(await screen.findByRole('button', { name: 'Accept reviewed files' }));
  await waitFor(() =>
    expect(api.mutate).toHaveBeenCalledWith(
      root,
      scope,
      {
        action: 'recover',
        reviewed: recovery,
        sharingFingerprint: 'active:1:1',
      },
      expect.any(AbortSignal),
    ),
  );
  const history = screen.getByRole('region', { name: '30-day history' });
  await user.type(
    within(history).getByRole('textbox', { name: 'Project-relative file path' }),
    'notes.md',
  );
  const fileBrowse = within(history).getAllByRole('button', { name: 'Browse' })[1];
  if (!fileBrowse) throw new Error('File history browse unavailable');
  await user.click(fileBrowse);
  await user.click(await within(history).findByRole('button', { name: 'Restore' }));
  const confirm = await within(history).findByRole('button', { name: 'Confirm restore' });
  await waitFor(() => expect(confirm.hasAttribute('disabled')).toBe(false));
  await user.click(confirm);
  await waitFor(() =>
    expect(api.mutate).toHaveBeenCalledWith(
      root,
      scope,
      {
        action: 'restore',
        relative: 'notes.md',
        versionId: 'version-id',
        expectedVersion: '2',
        copy: false,
        sharingFingerprint: 'active:1:1',
      },
      expect.any(AbortSignal),
    ),
  );
});

it.each([
  [89, ''],
  [90, 'Near limit'],
  [100, 'At limit'],
  [101, 'Over limit'],
] as const)(
  'renders capacity warnings and non-negative remaining amounts at %d percent',
  (amount, label) => {
    const { container } = withQueryClient(
      <SyncUsageRows
        usage={{
          projectCount: amount,
          projectLimit: 100,
          fileCount: amount,
          fileLimit: 100,
          usedBytes: String(amount),
          limitBytes: '100',
          syncBytes: '9',
          publishBytes: String(amount - 9),
        }}
      />,
    );
    const detail = container.textContent ?? '';
    expect(detail.split('Remaining ' + Math.max(0, 100 - amount))).toHaveLength(4);
    expect(detail.split(label || 'Near limit')).toHaveLength(label ? 4 : 1);
    expect(detail).toContain('Sync storage · 9');
  },
);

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
