import { act, cleanup, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vite-plus/test';

import { AccountProvider } from '@/features/settings/ui/account/account-provider';
import {
  accountPort,
  agentRuntimePort,
  appearancePort,
  mcpAccessPort,
  SIGNED_IN_ACCOUNT,
} from '@/test/fakes/settings';
import { queryWrapper, withQueryClient } from '@/test/query';

import ManagedSettings from './managed-settings';
import type { SettingsTarget } from './settings-types';

afterEach(cleanup);

const appearance = appearancePort();

function Harness({ initial = 'general' }: { initial?: SettingsTarget }) {
  const [section, setSection] = useState<SettingsTarget>(initial);
  return (
    <AccountProvider port={accountPort(SIGNED_IN_ACCOUNT)} openExternal={vi.fn()}>
      <ManagedSettings
        agentRuntimeApi={agentRuntimePort()}
        appearanceApi={appearance}
        mcpAccessApi={mcpAccessPort()}
        onClose={vi.fn()}
        onSectionChange={setSection}
        open
        section={section}
      />
    </AccountProvider>
  );
}

it('separates preferences and routes account access without losing saved editor choices', async () => {
  withQueryClient(<Harness />);
  const user = userEvent.setup();
  const nav = screen.getByLabelText('Settings sections');
  expect(within(nav).getAllByRole('button')).toHaveLength(6);
  for (const name of ['Account', 'Editor', 'Agents', 'Notifications', 'General', 'Advanced']) {
    expect(within(nav).getByRole('button', { name: new RegExp(name) })).toBeDefined();
  }
  await user.click(within(nav).getByRole('button', { name: 'Editor' }));
  const font = await screen.findByRole('radiogroup', { name: 'Document font' });
  await user.click(within(font).getByRole('radio', { name: 'Sans' }));
  await waitFor(() =>
    expect(appearance.update).toHaveBeenCalledWith(
      { readingFont: 'sans' },
      expect.any(AbortSignal),
    ),
  );
  await user.click(within(nav).getByRole('button', { name: 'General' }));
  await user.click(within(nav).getByRole('button', { name: 'Editor' }));
  expect(
    within(await screen.findByRole('radiogroup', { name: 'Document font' })).getByRole('radio', {
      name: 'Sans',
    }),
  ).toHaveProperty('checked', true);
  await user.click(within(nav).getByRole('button', { name: 'Agents' }));
  await user.click(await screen.findByRole('button', { name: 'Manage account' }));
  await screen.findByRole('heading', { name: 'Account' });
  expect(screen.queryByText('Your agents')).toBeNull();
  await user.click(within(nav).getByRole('button', { name: 'Advanced' }));
  expect(screen.queryByText('Search by meaning')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Configure external apps' }));
  await screen.findByRole('button', { name: 'Copy configuration' });
  expect(screen.queryByRole('button', { name: 'Show token' })).toBeNull();
  await user.click(screen.getByRole('tab', { name: 'URL' }));
  expect(screen.getByRole('button', { name: 'Show token' })).toBeDefined();
});

it('opens the external apps configuration directly and can return to the Advanced index', async () => {
  withQueryClient(<Harness initial="mcp" />);
  await screen.findByRole('button', { name: 'Copy configuration' });
  await userEvent.setup().click(screen.getByRole('button', { name: 'Back to Advanced' }));
  expect(screen.getByRole('button', { name: 'Configure external apps' })).toBeDefined();
});

it('keeps Cloud Sync hidden and stops polling when the local feature is disabled', async () => {
  const api = {
    status: vi.fn().mockResolvedValue({ available: false }),
    history: vi.fn(),
    usage: vi.fn(),
    preview: vi.fn(),
    mutate: vi.fn(),
  };
  vi.useFakeTimers();
  try {
    withQueryClient(
      <AccountProvider port={accountPort(SIGNED_IN_ACCOUNT)} openExternal={vi.fn()}>
        <ManagedSettings
          sync={{ root: '/project', api, accountScoped: true, accountGeneration: 'signed-in' }}
          agentRuntimeApi={agentRuntimePort()}
          onClose={vi.fn()}
          onSectionChange={vi.fn()}
          section="account"
          open
        />
      </AccountProvider>,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(api.status).toHaveBeenCalledOnce();
    expect(screen.queryByRole('button', { name: /Cloud Sync/ })).toBeNull();
  } finally {
    cleanup();
    vi.useRealTimers();
  }
});

it('discards history when a binding changes in the same folder', async () => {
  const port = {
    status: vi.fn().mockResolvedValue({
      available: true,
      scope: 'first',
      account: 'first@example.invalid',
      binding: { status: 'paused', project: 'first-project' },
    }),
    history: vi.fn().mockResolvedValue({
      deletedPaths: [
        {
          path: 'old-account.md',
          tombstoneVersion: '2',
          latestVersionId: 'history-id',
          deletedAt: '2026-12-26T00:00:00Z',
        },
      ],
      nextCursor: null,
    }),
    usage: vi.fn(),
    preview: vi.fn(),
    mutate: vi.fn(),
  };
  const settings = (
    <AccountProvider port={accountPort(SIGNED_IN_ACCOUNT)} openExternal={vi.fn()}>
      <ManagedSettings
        sync={{ root: '/project', api: port }}
        agentRuntimeApi={agentRuntimePort()}
        onClose={vi.fn()}
        onSectionChange={vi.fn()}
        section="sync"
        open
      />
    </AccountProvider>
  );
  const { client } = withQueryClient(settings);
  const user = userEvent.setup();
  const browse = await screen.findAllByRole('button', { name: 'Browse' });
  await user.click(browse[0] as HTMLElement);
  await screen.findByText('old-account.md');
  port.status.mockResolvedValue({
    available: true,
    scope: 'second',
    account: 'second@example.invalid',
    binding: { status: 'paused', project: 'second-project' },
  });
  await client.invalidateQueries({ queryKey: ['settings', 'file-sync', '/project'] });
  await screen.findByText('second@example.invalid');
  expect(screen.queryByText('old-account.md')).toBeNull();
});

it('requires explicit Cloud Agent permission and prepares a scoped reference instead of sending a message', async () => {
  const status = {
    available: true,
    scope: 'agent-scope',
    account: 'writer@example.invalid',
    binding: { status: 'synced', project: 'cloud-project' },
  };
  const port = {
    status: vi.fn().mockResolvedValue(status),
    history: vi.fn(),
    usage: vi.fn(),
    preview: vi.fn(),
    mutate: vi.fn(),
    agentAccess: vi.fn().mockResolvedValue({ available: true, enabled: false }),
    setAgentAccess: vi
      .fn()
      .mockImplementation(async (_root, _scope, enabled) => ({ available: true, enabled })),
    agentReference: vi.fn().mockResolvedValue('<stashbase-sync-context id="reference"/>'),
  };
  const onAgentReference = vi.fn().mockReturnValue(true);
  const { client } = withQueryClient(
    <AccountProvider port={accountPort(SIGNED_IN_ACCOUNT)} openExternal={vi.fn()}>
      <ManagedSettings
        sync={{ root: '/project', api: port, onAgentReference }}
        agentRuntimeApi={agentRuntimePort()}
        onClose={vi.fn()}
        onSectionChange={vi.fn()}
        section="sync"
        open
      />
    </AccountProvider>,
  );
  const user = userEvent.setup();
  await screen.findByText('writer@example.invalid');
  expect(screen.queryByRole('region', { name: 'Cloud Agent access' })).toBeNull();
  expect(port.agentAccess).not.toHaveBeenCalled();
  port.status.mockResolvedValue({ ...status, agentReadsAvailable: true });
  await client.invalidateQueries({ queryKey: ['settings', 'file-sync', '/project'] });
  const group = await screen.findByRole('region', { name: 'Cloud Agent access' });
  await user.click(within(group).getByRole('button', { name: 'Check permission' }));
  expect(within(group).queryByRole('button', { name: 'Add to Agent draft' })).toBeNull();
  await user.click(within(group).getByRole('button', { name: 'Allow access' }));
  await user.type(
    await within(group).findByRole('textbox', { name: 'Project-relative file path' }),
    'draft.md',
  );
  await user.click(within(group).getByRole('button', { name: 'Add to Agent draft' }));
  expect(port.agentReference).toHaveBeenCalledWith(
    '/project',
    'agent-scope',
    'draft.md',
    expect.any(AbortSignal),
  );
  expect(onAgentReference).toHaveBeenCalledWith(
    '/project',
    '<stashbase-sync-context id="reference"/>',
    'draft.md',
  );
  await user.click(within(group).getByRole('button', { name: 'Revoke access' }));
  await waitFor(() =>
    expect(within(group).queryByRole('button', { name: 'Add to Agent draft' })).toBeNull(),
  );
});

it('keeps Cloud Sync navigation and review in English on zh-CN and rejects account changes', async () => {
  vi.spyOn(navigator, 'language', 'get').mockReturnValue('zh-CN');
  const root = '/writing/team/Novel';
  const first = {
    available: true,
    accountGeneration: 'owner-a',
    account: 'owner@example.invalid',
    scope: 'scope-novel',
    binding: null,
  };
  const port = {
    status: vi.fn().mockResolvedValue(first),
    history: vi.fn(),
    usage: vi.fn(),
    preview: vi.fn().mockResolvedValue({
      previewId: 'preview',
      account: 'owner@example.invalid',
      count: 1,
      bytes: 7,
      skippedCount: 0,
      skips: [],
      usage: { usedBytes: '0', limitBytes: '100', projectCount: 0 },
      projects: [],
    }),
    mutate: vi.fn().mockResolvedValue(undefined),
  };
  const view = (accountGeneration: string) => (
    <AccountProvider port={accountPort(SIGNED_IN_ACCOUNT)} openExternal={vi.fn()}>
      <ManagedSettings
        sync={{
          root,
          api: port,
          explicit: true,
          accountScoped: true,
          accountGeneration,
          targetGeneration: 'owner-a',
        }}
        agentRuntimeApi={agentRuntimePort()}
        onClose={vi.fn()}
        onSectionChange={vi.fn()}
        section="sync"
        open
      />
    </AccountProvider>
  );
  const mounted = withQueryClient(view('owner-a'));
  const nav = screen.getByLabelText('Settings sections');
  expect(within(nav).getByRole('button', { name: 'Cloud Sync' })).toBeDefined();
  await screen.findByText('Cloud Sync · Novel');
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Review and enable Sync' }));
  await screen.findByRole('region', { name: 'Review and enable Sync' });
  expect(screen.getAllByText(root).length).toBeGreaterThan(1);
  expect(port.preview).toHaveBeenCalledWith(root, 'scope-novel', expect.any(AbortSignal));
  await user.click(screen.getByRole('button', { name: 'Enable Sync' }));
  expect(port.mutate).toHaveBeenCalledWith(
    root,
    'scope-novel',
    { action: 'enable', previewId: 'preview', selection: { name: 'Novel' } },
    expect.any(AbortSignal),
  );
  const Wrapper = queryWrapper(mounted.client);
  mounted.rerender(<Wrapper>{view('owner-b')}</Wrapper>);
  await screen.findByText('Project or account changed. Reopen Cloud Sync.');
  expect(screen.queryByText('owner@example.invalid')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Review and enable Sync' })).toBeNull();
  expect(screen.getByText(root)).toBeDefined();
});

it('blocks only new publication for known project quota, and allows exact-ID connection', async () => {
  const usage = {
    usedBytes: '50',
    limitBytes: '100',
    projectCount: 1,
    projectLimit: 1,
    fileCount: 1,
    fileLimit: 10,
  };
  const port = {
    status: vi.fn().mockResolvedValue({
      available: true,
      accountGeneration: 'owner-a',
      account: 'owner@example.invalid',
      scope: 'scope',
      binding: null,
    }),
    preview: vi.fn().mockResolvedValue({
      previewId: 'preview',
      account: 'owner@example.invalid',
      count: 1,
      bytes: 7,
      skippedCount: 0,
      skips: [],
      usage,
      projectedUsage: { ...usage, projectCount: 2 },
      exceeded: ['projects'],
      projects: [
        { id: 'exact-cloud', name: 'Novel', fileCount: 0, createdAt: '2026-12-25T00:00:00Z' },
      ],
    }),
    history: vi.fn(),
    usage: vi.fn(),
    mutate: vi.fn().mockResolvedValue(undefined),
  };
  withQueryClient(
    <AccountProvider port={accountPort(SIGNED_IN_ACCOUNT)} openExternal={vi.fn()}>
      <ManagedSettings
        sync={{ root: '/novel', api: port, accountGeneration: 'owner-a', available: true }}
        agentRuntimeApi={agentRuntimePort()}
        onClose={vi.fn()}
        onSectionChange={vi.fn()}
        section="sync"
        open
      />
    </AccountProvider>,
  );
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Review and enable Sync' }));
  const review = await screen.findByRole('region', { name: 'Review and enable Sync' });
  expect(within(review).getByRole('button', { name: 'Enable Sync' })).toHaveProperty(
    'disabled',
    true,
  );
  expect(within(review).getByRole('button', { name: 'Upgrade' })).toBeDefined();
  await user.selectOptions(
    within(review).getByRole('combobox', { name: 'Cloud project' }),
    'exact-cloud',
  );
  await user.click(screen.getByRole('button', { name: 'Connect' }));
  expect(port.mutate).toHaveBeenCalledWith(
    '/novel',
    'scope',
    { action: 'enable', previewId: 'preview', selection: { project: 'exact-cloud' } },
    expect.any(AbortSignal),
  );
});

it('requires acknowledgement for unknown originals, re-reviews a stale retirement, and never falls back to deletion', async () => {
  const project = {
    id: 'exact-cloud',
    name: 'Novel',
    fileCount: 0,
    createdAt: '2026-12-25T00:00:00Z',
  };
  const port = {
    status: vi.fn(),
    history: vi.fn(),
    usage: vi.fn(),
    preview: vi.fn(),
    mutate: vi.fn(),
    publishedProjects: vi.fn().mockResolvedValue({
      projects: [project],
      usage: { usedBytes: '0', limitBytes: '100', projectCount: 1 },
    }),
    unpublishReview: vi.fn().mockResolvedValue({
      reviewId: 'first-review',
      account: 'owner@example.invalid',
      project,
      unverifiedCount: null,
    }),
    unpublish: vi
      .fn()
      .mockRejectedValueOnce(new Error('sync_precondition_failed'))
      .mockResolvedValue(undefined),
  };
  withQueryClient(
    <AccountProvider port={accountPort(SIGNED_IN_ACCOUNT)} openExternal={vi.fn()}>
      <ManagedSettings
        sync={{ api: port, available: true, accountGeneration: 'owner-a' }}
        agentRuntimeApi={agentRuntimePort()}
        onClose={vi.fn()}
        onSectionChange={vi.fn()}
        section="sync"
        open
      />
    </AccountProvider>,
  );
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Review cloud removal' }));
  const review = await screen.findByRole('region', { name: 'Review cloud removal' });
  expect(
    within(review).getByText('Coverage is unknown. Some originals may only exist in the cloud.'),
  ).toBeDefined();
  const confirm = within(review).getByRole('button', { name: 'Remove from Cloud' });
  expect(confirm).toHaveProperty('disabled', true);
  await user.click(within(review).getByRole('checkbox'));
  await user.click(confirm);
  await screen.findByText(
    'The reviewed project changed. Review its latest files and local coverage before removing it from Cloud.',
  );
  expect(port.unpublish).toHaveBeenCalledWith(
    'owner-a',
    'exact-cloud',
    'first-review',
    true,
    expect.any(AbortSignal),
  );
  expect(port.mutate).not.toHaveBeenCalled();
  port.unpublishReview.mockResolvedValue({
    reviewId: 'new-review',
    account: 'owner@example.invalid',
    project,
    unverifiedCount: 0,
  });
  await user.click(screen.getByRole('button', { name: 'Review cloud removal' }));
  const newReview = await screen.findByRole('region', { name: 'Review cloud removal' });
  await user.click(within(newReview).getByRole('button', { name: 'Remove from Cloud' }));
  expect(port.unpublish).toHaveBeenLastCalledWith(
    'owner-a',
    'exact-cloud',
    'new-review',
    false,
    expect.any(AbortSignal),
  );
});

it('reopens the review after a lost Publish reply and retries only the reviewed operation', async () => {
  const usage = { usedBytes: '0', limitBytes: '100', projectCount: 0, projectLimit: 1 };
  const preview = {
    previewId: 'initial-preview',
    account: 'owner@example.invalid',
    count: 1,
    bytes: 7,
    skippedCount: 0,
    skips: [],
    usage,
    projects: [],
  };
  const port = {
    status: vi.fn().mockResolvedValue({
      available: true,
      accountGeneration: 'owner-a',
      account: 'owner@example.invalid',
      scope: 'scope',
      binding: null,
    }),
    preview: vi
      .fn()
      .mockResolvedValueOnce(preview)
      .mockResolvedValue({
        ...preview,
        previewId: 'recovery-preview',
        usage: { ...usage, projectCount: 1 },
        pendingPublication: { name: 'novel', createdAt: '2026-12-25T00:00:00Z', canRetry: true },
        exceeded: ['projects'],
      }),
    history: vi.fn(),
    usage: vi.fn(),
    mutate: vi.fn().mockRejectedValueOnce(new Error('local-error')).mockResolvedValue(undefined),
  };
  withQueryClient(
    <AccountProvider port={accountPort(SIGNED_IN_ACCOUNT)} openExternal={vi.fn()}>
      <ManagedSettings
        sync={{ root: '/novel', api: port, accountGeneration: 'owner-a', available: true }}
        agentRuntimeApi={agentRuntimePort()}
        onClose={vi.fn()}
        onSectionChange={vi.fn()}
        section="sync"
        open
      />
    </AccountProvider>,
  );
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Review and enable Sync' }));
  await user.click(await screen.findByRole('button', { name: 'Enable Sync' }));
  const retry = await screen.findByRole('button', { name: 'Retry setup' });
  expect(port.mutate).toHaveBeenCalledTimes(1);
  expect(retry).toHaveProperty('disabled', false);
  await user.click(retry);
  expect(port.mutate).toHaveBeenLastCalledWith(
    '/novel',
    'scope',
    { action: 'enable', previewId: 'recovery-preview', selection: { name: 'novel' } },
    expect.any(AbortSignal),
  );
});

it('pauses a bound project before reviewing Unpublish and lets the user resume after cancelling', async () => {
  const project = { id: 'exact-cloud', name: 'Novel', boundRoot: '/novel', bindingPaused: false };
  const status = {
    available: true,
    accountGeneration: 'owner-a',
    account: 'owner@example.invalid',
    scope: 'scope',
    binding: { project: 'exact-cloud', status: 'synced' as const },
  };
  const port = {
    status: vi
      .fn()
      .mockResolvedValueOnce(status)
      .mockResolvedValue({ ...status, binding: { ...status.binding, status: 'paused' } }),
    history: vi.fn(),
    usage: vi.fn(),
    preview: vi.fn(),
    mutate: vi.fn().mockResolvedValue(undefined),
    publishedProjects: vi.fn().mockResolvedValue({
      projects: [project],
      usage: { usedBytes: '0', limitBytes: '100', projectCount: 1 },
    }),
    unpublishReview: vi.fn().mockResolvedValue({
      reviewId: 'review',
      account: 'owner@example.invalid',
      project: { ...project, bindingPaused: true },
      unverifiedCount: 1,
    }),
    unpublish: vi.fn(),
  };
  withQueryClient(
    <AccountProvider port={accountPort(SIGNED_IN_ACCOUNT)} openExternal={vi.fn()}>
      <ManagedSettings
        sync={{ api: port, available: true, accountGeneration: 'owner-a' }}
        agentRuntimeApi={agentRuntimePort()}
        onClose={vi.fn()}
        onSectionChange={vi.fn()}
        section="sync"
        open
      />
    </AccountProvider>,
  );
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Pause and review removal' }));
  const review = await screen.findByRole('region', { name: 'Review cloud removal' });
  expect(port.mutate).toHaveBeenCalledWith(
    '/novel',
    'scope',
    { action: 'pause' },
    expect.any(AbortSignal),
  );
  expect(port.unpublishReview).toHaveBeenCalledWith(
    'owner-a',
    'exact-cloud',
    expect.any(AbortSignal),
  );
  await user.click(within(review).getByRole('button', { name: 'Cancel' }));
  expect(port.unpublish).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: 'Resume on this device' }));
  await waitFor(() =>
    expect(port.mutate).toHaveBeenLastCalledWith(
      '/novel',
      'scope',
      { action: 'resume' },
      expect.any(AbortSignal),
    ),
  );
});
