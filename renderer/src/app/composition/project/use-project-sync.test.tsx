import { focusManager } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { PropsWithChildren } from 'react';
import { afterEach, expect, it, vi } from 'vite-plus/test';

import type { SettingsCommand } from '@/app/composition/commands/use-workspace-commands';
import {
  AccountProvider,
  latestShareEvidence,
  type SyncSettingsPort,
} from '@/features/settings/public';
import { accountPort, SIGNED_IN_ACCOUNT, TEST_GENERATION } from '@/test/fakes/settings';
import { createTestQueryClient, queryWrapper } from '@/test/query';

import { useProjectSync } from './use-project-sync';

afterEach(cleanup);

function mount(sharing = false) {
  const client = createTestQueryClient();
  const AccountQuery = queryWrapper(client);
  const account = accountPort(SIGNED_IN_ACCOUNT);
  const summaries = vi.fn<NonNullable<SyncSettingsPort['summaries']>>();
  const mutate = vi.fn<SyncSettingsPort['mutate']>().mockResolvedValue(undefined);
  const status = vi.fn<SyncSettingsPort['status']>();
  const recordUsage = vi.fn();
  const ownerStatus = vi.fn<NonNullable<SyncSettingsPort['share']>['status']>().mockResolvedValue({
    available: true,
    account: 'owner@example.invalid',
    checkedAt: new Date().toISOString(),
    status: {
      generation: '1',
      grant: 'active',
      scopeVersion: 1,
      availability: 'available',
      actions: { enable: false, replace: true, copy: true, stop: true },
      usage: { used: '0', reserved: '0', limit: '1000', resetAt: '2026-12-27T00:00:00Z' },
      changedAt: '2026-12-26T10:00:00Z',
    },
  });
  const api: SyncSettingsPort = {
    ...(sharing
      ? {
          share: {
            status: ownerStatus,
            review: vi.fn(),
            read: vi.fn(),
            create: vi.fn(),
            copy: vi.fn(),
            stop: vi.fn(),
          },
        }
      : {}),
    summaries,
    mutate,
    status,
    preview: vi.fn(),
    history: vi.fn(),
    usage: vi.fn(),
    unpublishReview: vi.fn(),
    unpublish: vi.fn(),
  };
  const openProjectSync = vi.fn<NonNullable<SettingsCommand['openProjectSync']>>();
  const settings: SettingsCommand = {
    open: false,
    section: 'general',
    openProjectSync,
    close: vi.fn(),
    onSectionChange: vi.fn(),
    openSettings: vi.fn(),
  };
  const root = '/project/one',
    other = '/project/two';
  const state = {
    available: true,
    sharingAvailable: sharing,
    accountGeneration: TEST_GENERATION,
    projects: [
      { root, scope: 'one', binding: null },
      {
        root: other,
        scope: 'two',
        binding: { status: 'paused' as const, project: 'cloud-two' },
      },
      {
        root: '/foreign',
        scope: 'foreign',
        binding: { status: 'paused' as const, foreign: true, reason: 'account-changed' },
      },
    ],
  };
  summaries.mockResolvedValue(state);
  function Wrapper({ children }: PropsWithChildren) {
    return (
      <AccountQuery>
        <AccountProvider port={account} openExternal={vi.fn()}>
          {children}
        </AccountProvider>
      </AccountQuery>
    );
  }
  const view = renderHook(
    () => useProjectSync(api, settings, sharing ? other : undefined, recordUsage),
    {
      wrapper: Wrapper,
    },
  );
  return {
    ...view,
    client,
    summaries,
    status,
    ownerStatus,
    mutate,
    openProjectSync,
    recordUsage,
    state,
    root,
    other,
  };
}

it('keeps project actions in English on zh-CN and executes commands without a cloud read', async () => {
  vi.spyOn(navigator, 'language', 'get').mockReturnValue('zh-CN');
  const { result, summaries, mutate, openProjectSync, root, other } = mount();
  await waitFor(() => expect(result.current.rows?.size).toBe(3));
  expect(result.current.rows?.get(root)).toMatchObject({
    status: null,
    actionsLabel: 'Cloud Sync',
    settingsLabel: 'Sync settings',
    description: 'Local only',
    canEnable: true,
  });
  expect(result.current.rows?.get(root)?.statusLabel).toBeUndefined();
  expect(result.current.rows?.get(other)?.statusLabel).toBe('Paused');
  expect(result.current.rows?.get(other)?.toggle?.label).toBe('Resume on this device');
  expect(result.current.rows?.get('/foreign')?.description).toContain(
    'Sign in to the original account or disconnect this project.',
  );
  expect(result.current.rows?.get('/foreign')?.toggle).toBeUndefined();
  expect(result.current.rows?.get('/foreign')?.disconnect?.label).toBe('Disconnect this folder');
  expect(result.current.rows?.get(other)?.disconnect?.label).toBe('Turn off Sync');
  expect(result.current.rows?.get(root)?.disconnect).toBeUndefined();
  act(() => result.current.rows?.get(root)?.open());
  expect(openProjectSync).toHaveBeenCalledWith({ root, accountGeneration: TEST_GENERATION });
  act(() => result.current.rows?.get(other)?.toggle?.run());
  expect(mutate).toHaveBeenCalledWith(other, 'two', { action: 'resume' }, expect.any(AbortSignal));
  await waitFor(() => expect(summaries.mock.calls.length).toBeGreaterThan(1));

  act(() => result.current.rows?.get(other)?.disconnect?.run());
  expect(result.current.removeDialog?.root).toBe(other);
  expect(result.current.removeDialog?.project).toBe('cloud-two');
  act(() => result.current.removeDialog?.close());
  expect(result.current.removeDialog).toBeUndefined();

  act(() => result.current.rows?.get('/foreign')?.disconnect?.run());
  expect(result.current.disconnectDialog?.root).toBe('/foreign');
  expect(mutate).toHaveBeenCalledTimes(1);
  act(() => result.current.disconnectDialog?.confirm());
  expect(mutate).toHaveBeenLastCalledWith(
    '/foreign',
    'foreign',
    { action: 'disconnect' },
    expect.any(AbortSignal),
  );
  await waitFor(() => expect(result.current.disconnectDialog).toBeUndefined());
});

it('hides rejected and retired account data and aborts its pending project command', async () => {
  const { result, client, summaries, mutate, openProjectSync, state, other } = mount();
  await waitFor(() => expect(result.current.rows?.size).toBe(3));
  const old = result.current.rows?.get(other);
  let release: (() => void) | undefined;
  mutate.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  act(() => old?.toggle?.run());
  const signal = mutate.mock.calls[0]?.[3];
  const nextGeneration = 'b'.repeat(43);
  act(() =>
    client.setQueryData(['settings', 'account'], {
      ...SIGNED_IN_ACCOUNT,
      generation: nextGeneration,
    }),
  );
  await waitFor(() => expect(result.current.rows).toBeUndefined());
  expect(signal?.aborted).toBe(true);
  act(() => {
    old?.open();
    old?.toggle?.run();
    release?.();
  });
  expect(openProjectSync).not.toHaveBeenCalled();
  expect(mutate).toHaveBeenCalledTimes(1);
  summaries.mockResolvedValue({ ...state, accountGeneration: nextGeneration, projects: [] });
  await act(() => client.invalidateQueries({ queryKey: ['file-sync', 'projects'] }));
  await waitFor(() => expect(result.current.rows?.size).toBe(0));
});

it('can recover a local status failure and hides every entry when disabled', async () => {
  const { result, client, summaries, state } = mount();
  await waitFor(() => expect(result.current.rows?.size).toBe(3));
  summaries.mockRejectedValueOnce(new Error('unavailable'));
  await act(() => client.invalidateQueries({ queryKey: ['file-sync', 'projects'] }));
  await waitFor(() => expect(result.current.rows).toBeUndefined());
  await act(() => client.invalidateQueries({ queryKey: ['file-sync', 'projects'] }));
  await waitFor(() => expect(result.current.rows?.size).toBe(3));
  summaries.mockResolvedValue({ ...state, available: false, projects: [] });
  await act(() => client.invalidateQueries({ queryKey: ['file-sync', 'projects'] }));
  await waitFor(() => expect(result.current.rows).toBeUndefined());
});

it('provides truthful local status, offline guidance, and known reason and check time together', async () => {
  const { result, client, summaries, state, root, other } = mount();
  await waitFor(() => expect(result.current.rows?.get(root)?.description).toBe('Local only'));
  summaries.mockResolvedValue({
    ...state,
    projects: [
      { root, scope: 'one', binding: { status: 'offline' } },
      {
        root: other,
        scope: 'two',
        binding: {
          status: 'needs-attention',
          reason: 'local-review',
          checkedAt: '2026-12-26T00:00:00.000Z',
        },
      },
    ],
  });
  await act(() => client.invalidateQueries({ queryKey: ['file-sync', 'projects'] }));
  await waitFor(() =>
    expect(result.current.rows?.get(root)?.description).toBe('Offline\nWaiting for connection'),
  );
  expect(result.current.rows?.get(other)?.description).toContain(
    'Review the skipped or unavailable files.',
  );
  expect(result.current.rows?.get(other)?.description).toContain('Last checked');
});

it('shows a scoped link indicator and routes resume through the reviewed device controls', async () => {
  const { result, ownerStatus, mutate, openProjectSync, other } = mount(true);
  await waitFor(() =>
    expect(result.current.rows?.get(other)?.shareDescription).toContain('Anyone with the link'),
  );
  expect(ownerStatus).toHaveBeenCalledWith(
    {
      accountGeneration: TEST_GENERATION,
      project: 'cloud-two',
      root: other,
      scope: 'two',
    },
    expect.any(AbortSignal),
  );
  act(() => result.current.rows?.get(other)?.open('share'));
  expect(openProjectSync).toHaveBeenLastCalledWith({
    root: other,
    accountGeneration: TEST_GENERATION,
    mode: 'share',
    project: 'cloud-two',
  });
  act(() => result.current.rows?.get(other)?.toggle?.run());
  expect(openProjectSync).toHaveBeenLastCalledWith({
    root: other,
    accountGeneration: TEST_GENERATION,
    mode: 'resume',
    project: 'cloud-two',
  });
  expect(mutate).not.toHaveBeenCalled();
});

it('refreshes the open paused project grant at the active and idle cadences without starting transfers', async () => {
  vi.useFakeTimers();
  focusManager.setFocused(true);
  try {
    const fixture = mount(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(fixture.result.current.rows?.get(fixture.other)?.shareDescription).toContain(
      'Anyone with the link',
    );
    const active = await fixture.ownerStatus.mock.results[0]?.value;
    if (!active?.status) throw new Error('Missing fixture status');
    fixture.ownerStatus.mockResolvedValue({
      ...active,
      checkedAt: new Date().toISOString(),
      status: {
        ...active.status,
        generation: '2',
        grant: 'private',
        scopeVersion: null,
        availability: 'paused',
        actions: { enable: false, replace: false, copy: false, stop: true },
      },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_100);
    });
    expect(fixture.result.current.rows?.get(fixture.other)?.shareDescription).toBeUndefined();
    expect(fixture.result.current.rows?.get(fixture.other)?.shareLabel).toBeUndefined();

    focusManager.setFocused(false);
    fixture.ownerStatus.mockResolvedValue({
      ...active,
      checkedAt: new Date().toISOString(),
      status: { ...active.status, generation: '3', availability: 'paused' },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(180_100);
    });
    expect(fixture.result.current.rows?.get(fixture.other)?.shareDescription).toContain(
      'Anyone with the link',
    );
    expect(fixture.result.current.rows?.get(fixture.other)?.shareDescription).toContain(
      'Public reader service paused',
    );
    expect(fixture.result.current.rows?.get(fixture.other)?.shareLabel).toBe('Manage sharing');
    expect(fixture.mutate).not.toHaveBeenCalled();
    fixture.unmount();
  } finally {
    focusManager.setFocused(undefined);
    vi.useRealTimers();
  }
});

it('keeps a later failed status ahead of an earlier summary with the same successful check time', async () => {
  const fixture = mount(true);
  await waitFor(() => expect(fixture.ownerStatus).toHaveBeenCalled());
  const known = await fixture.ownerStatus.mock.results[0]?.value;
  if (!known?.status) throw new Error('Missing fixture status');
  const earlier = { ...known, observedAt: '2026-12-26T10:00:00Z' };
  const later = { ...earlier, stale: true, observedAt: '2026-12-26T10:00:01Z' };
  expect(latestShareEvidence(later, earlier)).toBe(later);
  expect(latestShareEvidence(earlier, later)).toBe(later);
});

it('records cloud_sync_action panel_opened telemetry with surface, mode, and trigger reason', async () => {
  const { result, recordUsage, root, other } = mount(true);
  await waitFor(() => expect(result.current.rows?.size).toBe(3));
  result.current.rows?.get(root)?.open('publish', 'recent_projects');
  result.current.rows?.get(other)?.open('share', 'titlebar');
  expect(recordUsage).toHaveBeenNthCalledWith(1, {
    event: 'cloud_sync_action',
    surface: 'recent_projects',
    action: 'panel_opened',
    initial_mode: 'publish',
    trigger_reason: 'normal',
  });
  expect(recordUsage).toHaveBeenNthCalledWith(2, {
    event: 'cloud_sync_action',
    surface: 'titlebar',
    action: 'panel_opened',
    initial_mode: 'share',
    trigger_reason: 'normal',
  });
});
