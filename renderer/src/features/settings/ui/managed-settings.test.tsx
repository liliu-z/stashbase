import { cleanup, screen, within, waitFor } from '@testing-library/react';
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

it('discards history and cloud deletion confirmation when a binding changes in the same folder', async () => {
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
  await user.click(screen.getByRole('button', { name: 'Delete cloud project' }));
  expect(screen.getByRole('button', { name: 'Confirm deletion' })).toBeDefined();
  port.status.mockResolvedValue({
    available: true,
    scope: 'second',
    account: 'second@example.invalid',
    binding: { status: 'paused', project: 'second-project' },
  });
  await client.invalidateQueries({ queryKey: ['settings', 'file-sync', '/project'] });
  await screen.findByText('second@example.invalid');
  expect(screen.queryByText('old-account.md')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Confirm deletion' })).toBeNull();
});

it('requires explicit Cloud Agent permission and prepares a scoped reference instead of sending a message', async () => {
  const port = {
    status: vi.fn().mockResolvedValue({
      available: true,
      scope: 'agent-scope',
      account: 'writer@example.invalid',
      binding: { status: 'synced', project: 'cloud-project' },
    }),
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
  withQueryClient(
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

it('identifies the selected project and never falls back to a different account or project', async () => {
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
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Preview' }));
  await screen.findByText('Review before enabling');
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
  await screen.findByText('Project or account changed. Reopen Sync settings.');
  expect(screen.queryByText('owner@example.invalid')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Preview' })).toBeNull();
  expect(screen.getByText(root)).toBeDefined();
});
