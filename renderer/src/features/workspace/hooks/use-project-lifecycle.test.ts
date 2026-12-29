import type { QueryClient } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import type { ProjectLifecyclePort } from '@/features/workspace/application/ports';
import {
  createWorkspaceQueryScope,
  workspaceQueryKeys,
} from '@/features/workspace/application/queries';
import {
  createWorkspaceRuntime,
  type WorkspaceRuntime,
} from '@/features/workspace/application/runtime';
import type { ActiveProjectFolder } from '@/features/workspace/domain/project';
import {
  projectApi,
  projectRegistrySnapshot,
  workspaceRuntimeOptions,
} from '@/test/fakes/workspace';
import { createRetainingTestQueryClient, queryWrapper } from '@/test/query';

import { useProjectLifecycle } from './use-project-lifecycle';

const NOTES: ActiveProjectFolder = { name: 'Notes', path: '/project/notes' };
const active = projectRegistrySnapshot({
  activeFolder: NOTES,
  homeDirectory: '/project',
  projects: [{ openedAt: '2026-09-01T00:00:00.000Z', path: NOTES.path }],
});
const removed = projectRegistrySnapshot({ ...active, activeFolder: null, projects: [] });

function notesRuntime(client: QueryClient, generation = 1): WorkspaceRuntime {
  return createWorkspaceRuntime(
    workspaceRuntimeOptions({
      folder: NOTES,
      generation,
      queries: createWorkspaceQueryScope(client, NOTES.path),
    }),
  );
}

function lifecycleHarness() {
  let removedHandler: ((folderPath: string) => void) | undefined;
  let prepareHandler: ((folderPath: string) => boolean | Promise<boolean>) | undefined;
  const lifecycle: ProjectLifecyclePort = {
    enterFolder: vi.fn(async () => {}),
    onEnterFolder: vi.fn(() => () => {}),
    notifyFolderRemoved: vi.fn(async () => undefined),
    onFolderRemoved: vi.fn((handler) => {
      removedHandler = handler;
      return () => {
        removedHandler = undefined;
      };
    }),
    onPrepareFolderRemoval: vi.fn((handler) => {
      prepareHandler = handler;
      return () => {
        prepareHandler = undefined;
      };
    }),
    prepareFolderRemoval: vi.fn(),
    setActiveFolder: vi.fn(async () => undefined),
  };
  return {
    lifecycle,
    prepare: (folderPath: string) => prepareHandler?.(folderPath),
    remove: (folderPath: string) => removedHandler?.(folderPath),
  };
}

afterEach(cleanup);

describe('project lifecycle recovery', () => {
  it('keeps a removed-folder scope mounted when its document barrier fails', async () => {
    const queryClient = createRetainingTestQueryClient();
    const api = projectApi({ load: vi.fn(async () => removed) });
    const native = lifecycleHarness();
    const runtime = notesRuntime(queryClient);
    const beforeRelease = vi.fn(async () => false);
    renderHook(() => useProjectLifecycle(api, native.lifecycle, runtime, beforeRelease), {
      wrapper: queryWrapper(queryClient),
    });

    await expect(native.prepare(NOTES.path)).resolves.toBe(false);
    act(() => native.remove(NOTES.path));
    await waitFor(() => expect(api.load).toHaveBeenCalledOnce());
    await waitFor(() => expect(beforeRelease).toHaveBeenCalledTimes(2));

    expect(runtime.signal.aborted).toBe(false);
    expect(queryClient.getQueryData(workspaceQueryKeys.project)).toBeUndefined();
  });

  it('retires only a removed folder runtime and evicts its scoped queries', async () => {
    const queryClient = createRetainingTestQueryClient();
    const api = projectApi({ load: vi.fn(async () => removed) });
    const native = lifecycleHarness();
    const runtime = notesRuntime(queryClient);
    queryClient.setQueryData(workspaceQueryKeys.project, active);
    queryClient.setQueryData(workspaceQueryKeys.files(NOTES.path), { files: [] });
    queryClient.setQueryData(workspaceQueryKeys.files('/project/writing'), { files: [] });
    renderHook(() => useProjectLifecycle(api, native.lifecycle, runtime), {
      wrapper: queryWrapper(queryClient),
    });

    expect(await native.prepare(NOTES.path)).toBe(true);
    act(() => native.remove(NOTES.path));

    await waitFor(() => expect(runtime.signal.aborted).toBe(true));
    expect(queryClient.getQueryData(workspaceQueryKeys.files(NOTES.path))).toBeUndefined();
    expect(queryClient.getQueryData(workspaceQueryKeys.files('/project/writing'))).toEqual({
      files: [],
    });
    expect(queryClient.getQueryData(workspaceQueryKeys.project)).toEqual(removed);
  });

  it('rebinds a still-authorized folder after transient 412 context loss', async () => {
    const queryClient = createRetainingTestQueryClient();
    const membership = projectRegistrySnapshot({ ...active, activeFolder: null });
    const api = projectApi({
      load: vi.fn(async () => membership),
      openFolder: vi.fn(async () => active),
    });
    const native = lifecycleHarness();
    const runtime = notesRuntime(queryClient, 4);
    const recovery = renderHook(() => useProjectLifecycle(api, native.lifecycle, runtime), {
      wrapper: queryWrapper(queryClient),
    });

    act(() => recovery.result.current.recoverLostScope(runtime.scope));

    await waitFor(() => expect(api.openFolder).toHaveBeenCalledOnce());
    expect(api.openFolder).toHaveBeenCalledWith(NOTES.path, expect.any(AbortSignal));
    expect(runtime.signal.aborted).toBe(false);
    expect(queryClient.getQueryData(workspaceQueryKeys.project)).toEqual(active);
  });

  it('stops repeating openFolder after rebind fails for a missing directory', async () => {
    const queryClient = createRetainingTestQueryClient();
    const membership = projectRegistrySnapshot({ ...active, activeFolder: null });
    const api = projectApi({
      load: vi.fn(async () => membership),
      openFolder: vi.fn(async () => {
        throw new Error('ENOENT');
      }),
    });
    const native = lifecycleHarness();
    const runtime = notesRuntime(queryClient, 5);
    const recovery = renderHook(() => useProjectLifecycle(api, native.lifecycle, runtime), {
      wrapper: queryWrapper(queryClient),
    });

    act(() => recovery.result.current.recoverLostScope(runtime.scope));
    await waitFor(() => expect(api.openFolder).toHaveBeenCalledTimes(1));

    act(() => recovery.result.current.recoverLostScope(runtime.scope));
    act(() => recovery.result.current.recoverLostScope(runtime.scope));
    await Promise.resolve();

    expect(api.load).toHaveBeenCalledTimes(1);
    expect(api.openFolder).toHaveBeenCalledTimes(1);
    expect(runtime.signal.aborted).toBe(false);
  });

  it('skips openFolder when the host already reports the bound folder as unavailable', async () => {
    const queryClient = createRetainingTestQueryClient();
    const unavailable = projectRegistrySnapshot({
      ...active,
      activeFolder: { ...NOTES, unavailable: true },
    });
    const api = projectApi({
      load: vi.fn(async () => unavailable),
      openFolder: vi.fn(async () => active),
    });
    const native = lifecycleHarness();
    const runtime = notesRuntime(queryClient, 7);
    const recovery = renderHook(() => useProjectLifecycle(api, native.lifecycle, runtime), {
      wrapper: queryWrapper(queryClient),
    });

    act(() => recovery.result.current.recoverLostScope(runtime.scope));
    await waitFor(() => expect(api.load).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(queryClient.getQueryData(workspaceQueryKeys.project)).toEqual(unavailable),
    );

    act(() => recovery.result.current.recoverLostScope(runtime.scope));
    await Promise.resolve();

    expect(api.load).toHaveBeenCalledTimes(1);
    expect(api.openFolder).not.toHaveBeenCalled();
    expect(runtime.signal.aborted).toBe(false);
  });

  it('still allows recovery after a transient server load failure', async () => {
    const queryClient = createRetainingTestQueryClient();
    const membership = projectRegistrySnapshot({ ...active, activeFolder: null });
    const api = projectApi({
      load: vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(membership),
      openFolder: vi.fn(async () => active),
    });
    const native = lifecycleHarness();
    const runtime = notesRuntime(queryClient, 6);
    const recovery = renderHook(() => useProjectLifecycle(api, native.lifecycle, runtime), {
      wrapper: queryWrapper(queryClient),
    });

    act(() => recovery.result.current.recoverLostScope(runtime.scope));
    await waitFor(() => expect(api.load).toHaveBeenCalledTimes(1));

    act(() => recovery.result.current.recoverLostScope(runtime.scope));
    await waitFor(() => expect(api.openFolder).toHaveBeenCalledTimes(1));
    expect(queryClient.getQueryData(workspaceQueryKeys.project)).toEqual(active);
  });

  it('evicts a disposed runtime when authoritative membership omits its folder', () => {
    const queryClient = createRetainingTestQueryClient();
    const api = projectApi({ load: vi.fn() });
    const native = lifecycleHarness();
    const runtime = notesRuntime(queryClient);
    queryClient.setQueryData(workspaceQueryKeys.project, active);
    queryClient.setQueryData(workspaceQueryKeys.files(NOTES.path), { files: [] });
    const initialProps: { currentRuntime: WorkspaceRuntime | null } = { currentRuntime: runtime };
    const lifecycle = renderHook(
      ({ currentRuntime }: { currentRuntime: WorkspaceRuntime | null }) =>
        useProjectLifecycle(api, native.lifecycle, currentRuntime),
      { initialProps, wrapper: queryWrapper(queryClient) },
    );

    runtime.dispose();
    queryClient.setQueryData(workspaceQueryKeys.project, removed);
    lifecycle.rerender({ currentRuntime: null });

    expect(queryClient.getQueryData(workspaceQueryKeys.files(NOTES.path))).toBeUndefined();
  });
});
