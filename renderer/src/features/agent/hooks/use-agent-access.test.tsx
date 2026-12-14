import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vite-plus/test';

import { createAgentWorkspaceRuntime } from '@/features/agent/application/workspace-runtime';
import {
  agentCatalogPort,
  BUILT_IN_AGENT,
  CODEX_AGENT,
  idleAgentSessionPort,
} from '@/test/fakes/agent';

import { useAgentAccess } from './use-agent-access';

afterEach(cleanup);

it('cancelling access aborts sign-in and rejects its late completion without sending', async () => {
  const runtime = createAgentWorkspaceRuntime({
    autostart: false,
    createId: () => 'fixture-chat',
    folderPath: '/project',
    port: idleAgentSessionPort(),
  });
  const session = runtime.activeSession();
  const send = vi.spyOn(session, 'sendPrompt');
  let finish!: (ready: boolean) => void;
  const onSignIn = vi.fn(
    (_signal?: AbortSignal) =>
      new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
  );
  const hook = renderHook(() =>
    useAgentAccess({
      runtime,
      agents: [{ ...BUILT_IN_AGENT, ready: false }],
      catalog: agentCatalogPort(),
      onSignIn,
      onRefresh: vi.fn(),
      onReady: vi.fn(async () => undefined),
    }),
  );
  act(() => hook.result.current.send('Retained request'));
  await waitFor(() => expect(onSignIn).toHaveBeenCalledOnce());
  expect(hook.result.current.open).toBe(false);
  act(() => hook.result.current.cancel());
  expect(onSignIn.mock.calls[0]?.[0]?.aborted).toBe(true);
  await act(async () => {
    finish(true);
    await Promise.resolve();
  });
  expect(send).not.toHaveBeenCalled();
  expect(hook.result.current.open).toBe(false);
  runtime.dispose();
});

it('keeps the draft while StashBase Agent sign-in holds the send and while a native gate is open', async () => {
  const runtime = createAgentWorkspaceRuntime({
    autostart: false,
    createId: () => 'fixture-chat',
    folderPath: '/project',
    port: idleAgentSessionPort(),
  });
  const session = runtime.activeSession();
  session.setDraft('Kept for access');
  const onSignIn = vi.fn(() => new Promise<boolean>(() => {}));
  const hook = renderHook(() =>
    useAgentAccess({
      runtime,
      agents: [
        { ...BUILT_IN_AGENT, ready: false },
        { ...CODEX_AGENT, ready: false },
      ],
      catalog: agentCatalogPort(),
      onSignIn,
      onRefresh: vi.fn(),
      onReady: vi.fn(async () => undefined),
    }),
  );

  act(() => hook.result.current.send('Kept for access'));
  await waitFor(() => expect(onSignIn).toHaveBeenCalledOnce());
  expect(hook.result.current.open).toBe(false);
  expect(session.store.getState().draft).toBe('Kept for access');

  await act(async () => {
    await runtime.chooseAgent('codex');
  });
  act(() => hook.result.current.send('Kept for access'));
  expect(hook.result.current.open).toBe(true);
  expect(session.store.getState().draft).toBe('Kept for access');
  runtime.dispose();
});
