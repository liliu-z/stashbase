import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vite-plus/test';

import type {
  ShareOwnerState,
  SharePort,
  ShareTarget,
} from '@/features/settings/application/share-ports';
import { SyncRequestError } from '@/features/settings/application/sync-ports';
import { createTestQueryClient, queryWrapper } from '@/test/query';

import { useShareState } from './use-share-state';

const cleanups: Array<() => void> = [];
afterEach(() => {
  cleanup();
  cleanups.splice(0).forEach((dispose) => dispose());
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function sharePort(status: SharePort['status']): SharePort {
  return {
    status,
    review: vi.fn(),
    read: vi.fn(),
    create: vi.fn(),
    copy: vi.fn(),
    stop: vi.fn(),
  };
}

function ownerState(): ShareOwnerState {
  return {
    available: true,
    account: 'person@example.test',
    checkedAt: new Date().toISOString(),
    observedAt: new Date().toISOString(),
    status: {
      grant: 'private',
      generation: '1',
      scopeVersion: 1,
      availability: 'available',
      actions: { enable: true, replace: false, copy: false, stop: false },
      usage: { used: '0', reserved: '0', limit: '1000', resetAt: new Date().toISOString() },
      changedAt: null,
    },
  };
}

it('stops background polling on scope-changed while keeping stale state and resumes when target changes', async () => {
  vi.useFakeTimers();
  const client = createTestQueryClient();
  const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
  cleanups.push(() => client.clear());

  const status = vi
    .fn<SharePort['status']>()
    .mockRejectedValue(new SyncRequestError('scope-changed'));
  const port = sharePort(status);
  const initialTarget: ShareTarget = {
    accountGeneration: 'gen-1',
    project: 'proj-1',
    root: '/projects/book',
    scope: 'scope-1',
  };

  const view = renderHook(({ target }) => useShareState(port, target, true), {
    initialProps: { target: initialTarget },
    wrapper: queryWrapper(client),
  });

  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(status).toHaveBeenCalledTimes(1);
  expect(view.result.current.state).toMatchObject({ available: true, stale: true });
  expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['file-sync', 'projects'] });
  expect(invalidateSpy).toHaveBeenCalledWith({
    queryKey: ['settings', 'file-sync', '/projects/book'],
  });

  // Advancing well past active (30 s) and idle (180 s) intervals must not keep retrying 409.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(400_000);
  });
  expect(status).toHaveBeenCalledTimes(1);

  // When the parent summary supplies a fresh scope, polling resumes normally.
  status.mockResolvedValue(ownerState());
  view.rerender({ target: { ...initialTarget, scope: 'scope-2' } });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(status).toHaveBeenCalledTimes(2);
  expect(view.result.current.state?.stale).toBeUndefined();

  await act(async () => {
    await vi.advanceTimersByTimeAsync(181_000);
  });
  expect(status).toHaveBeenCalledTimes(3);
});

it('keeps polling on ordinary transient share failures', async () => {
  vi.useFakeTimers();
  const client = createTestQueryClient();
  cleanups.push(() => client.clear());

  const status = vi
    .fn<SharePort['status']>()
    .mockRejectedValueOnce(new SyncRequestError('offline'))
    .mockResolvedValue(ownerState());
  const port = sharePort(status);
  const target: ShareTarget = {
    accountGeneration: 'gen-1',
    project: 'proj-1',
    root: '/projects/book',
    scope: 'scope-1',
  };

  const view = renderHook(() => useShareState(port, target, true), {
    wrapper: queryWrapper(client),
  });

  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
  });
  expect(status).toHaveBeenCalledTimes(1);
  expect(view.result.current.state).toMatchObject({ available: true, stale: true });

  await act(async () => {
    await vi.advanceTimersByTimeAsync(31_000);
  });
  expect(status).toHaveBeenCalledTimes(2);
  expect(view.result.current.state?.stale).toBeUndefined();
});
