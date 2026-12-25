import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { failureMessage } from '@/features/settings/application/failure-messages';
import { type AccountPort, type AgentRuntimePort } from '@/features/settings/application/ports';
import type { AgentCatalog, AgentRuntime } from '@/features/settings/domain/agent-catalog';
import { AccountProvider } from '@/features/settings/ui/account/account-provider';
import {
  accountPort,
  agentRuntime,
  agentRuntimePort,
  SIGNED_IN_ACCOUNT,
} from '@/test/fakes/settings';
import { withQueryClient } from '@/test/query';

import { AgentRuntimesPanel } from './agents-panel';

function catalog(runtimes: AgentRuntime[], debug?: AgentCatalog['debug']): AgentCatalog {
  return { runtimes, debug: debug ?? null };
}

/** A reset runtime comes back not installed with nothing prepared for it. */

function renderPanel(
  port: AgentRuntimePort,
  account: AccountPort = accountPort(),
  onOpenExternal = vi.fn(),
  onOpenAccount = vi.fn(),
) {
  const rendered = withQueryClient(
    <AccountProvider port={account} openExternal={onOpenExternal}>
      <AgentRuntimesPanel agentRuntimeApi={port} onOpenAccount={onOpenAccount} />
    </AccountProvider>,
  );
  return { ...rendered, onOpenAccount, onOpenExternal };
}

afterEach(cleanup);

const codex = agentRuntime({
  id: 'codex',
  installed: false,
  label: 'Codex',
  ownership: null,
  preparation: { kind: 'idle' },
});

describe('AgentRuntimesPanel', () => {
  it('starts default Antigravity sign-in without exposing a separate Gemini Enterprise button', async () => {
    const antigravity = agentRuntime({
      id: 'antigravity',
      label: 'Antigravity',
      installed: true,
      preparation: {
        kind: 'failed',
        failure: {
          note: 'Antigravity needs sign-in.',
          refusal: 'authentication-required',
          stage: 'authenticate',
        },
      },
    });
    const port = agentRuntimePort({
      listAgents: vi.fn(async () => catalog([antigravity])),
      prepareAgent: vi.fn(async () => catalog([antigravity])),
    });
    renderPanel(port);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Sign in' }));
    expect(screen.queryByRole('button', { name: 'Use Gemini Enterprise' })).toBeNull();
    expect(port.prepareAgent).toHaveBeenCalledWith('antigravity', 'login', expect.anything());
  });

  it('passes the observed Antigravity attempt when stopping browser sign-in', async () => {
    const signInAttemptId = '2f85f021-81cb-4e04-9ba1-0044c3a7ddcc';
    const antigravity = agentRuntime({
      id: 'antigravity',
      label: 'Antigravity',
      installed: true,
      preparation: {
        kind: 'running',
        stage: 'authenticate',
        note: 'Finish signing in to Antigravity in your browser.',
        signInAttempt: { id: signInAttemptId, enterprise: true },
      },
    });
    const port = agentRuntimePort({
      listAgents: vi.fn(async () => catalog([antigravity])),
      prepareAgent: vi.fn(async () => catalog([antigravity])),
    });
    renderPanel(port);
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(port.prepareAgent).toHaveBeenCalledWith('antigravity', 'stop', expect.anything(), {
      signInAttemptId,
    });
  });

  it('installs a not-yet-installed runtime and writes the response into the catalog', async () => {
    const port = agentRuntimePort({
      listAgents: vi.fn(async () => catalog([codex])),
      prepareAgent: vi.fn(async () =>
        catalog([
          { ...codex, installed: true, ownership: 'system', preparation: { kind: 'ready' } },
        ]),
      ),
    });
    renderPanel(port);
    const user = userEvent.setup();

    await user.click(await screen.findByRole('button', { name: 'Install' }));

    expect(port.prepareAgent).toHaveBeenCalledWith('codex', 'bootstrap', expect.anything());
    await waitFor(() => expect(screen.getByText('Ready')).not.toBeNull());
  });

  it('updates an installed runtime in place and shows the version it came back with', async () => {
    const claude = agentRuntime({
      id: 'claude',
      installed: true,
      label: 'Claude',
      ownership: 'system',
      preparation: { kind: 'ready' },
      updatable: true,
      version: '2.1.220',
    });
    const port = agentRuntimePort({
      listAgents: vi.fn(async () => catalog([claude])),
      prepareAgent: vi.fn(async () => catalog([{ ...claude, version: '2.1.276' }])),
    });
    renderPanel(port);
    const user = userEvent.setup();

    expect(await screen.findByText('Ready · 2.1.220')).not.toBeNull();
    await user.click(await screen.findByRole('button', { name: 'Update' }));

    expect(port.prepareAgent).toHaveBeenCalledWith('claude', 'update', expect.anything());
    await waitFor(() => expect(screen.getByText(/2\.1\.276/)).not.toBeNull());
  });

  it('hides the dev-only debug block while the catalog carries no debug controls', async () => {
    const port = agentRuntimePort({ listAgents: vi.fn(async () => catalog([codex])) });
    renderPanel(port);

    await screen.findByRole('button', { name: 'Install' });
    expect(screen.queryByText('Agent setup testing')).toBeNull();
  });

  it('keeps a failed install visible on its row instead of silently clearing the busy state', async () => {
    const port = agentRuntimePort({
      listAgents: vi.fn(async () => catalog([codex])),
      prepareAgent: vi.fn(async () => {
        throw new Error('Installer exited with status 1.');
      }),
    });
    renderPanel(port);
    const user = userEvent.setup();

    await user.click(await screen.findByRole('button', { name: 'Install' }));

    expect(await screen.findByText(failureMessage('unavailable'))).not.toBeNull();
    expect(await screen.findByRole('button', { name: 'Install' })).not.toBeNull();
  });

  it('retries a failed update as an update instead of only reconnecting the installed runtime', async () => {
    const failed = agentRuntime({
      id: 'claude',
      label: 'Claude',
      installed: true,
      updatable: true,
      preparation: {
        kind: 'failed',
        failure: {
          note: 'Could not download the official Claude installer.',
          refusal: 'operation-failed',
          stage: 'install',
          retryAction: 'update',
        },
      },
    });
    const port = agentRuntimePort({
      listAgents: vi.fn(async () => catalog([failed])),
      prepareAgent: vi.fn(async () => catalog([{ ...failed, preparation: { kind: 'ready' } }])),
    });
    renderPanel(port);
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Retry' }));
    expect(port.prepareAgent).toHaveBeenCalledWith('claude', 'update', expect.anything());
    expect(await screen.findByRole('button', { name: 'Update' })).not.toBeNull();
    expect(screen.queryByText('Could not download the official Claude installer.')).toBeNull();
  });

  it('lets the user configure the default permission mode for new projects', async () => {
    let current: 'auto' | 'turbo' = 'auto';
    const setDefaultAccessMode = vi.fn(async (mode: 'auto' | 'turbo') => {
      current = mode;
      return mode;
    });
    const port = agentRuntimePort({
      listAgents: vi.fn(async () => catalog([codex])),
      getDefaultAccessMode: vi.fn(async () => current),
      setDefaultAccessMode,
    });
    renderPanel(port);
    const turbo = await screen.findByRole('radio', { name: 'Turbo' });
    expect((screen.getByRole('radio', { name: 'Auto' }) as HTMLInputElement).checked).toBe(true);
    await userEvent.setup().click(turbo);
    expect(setDefaultAccessMode).toHaveBeenCalledWith('turbo', expect.anything());
    expect((screen.getByRole('radio', { name: 'Turbo' }) as HTMLInputElement).checked).toBe(true);
  });

  it('offers one-click Switch to Google recovery when Antigravity has a modelProvider conflict', async () => {
    const blocked = agentRuntime({
      id: 'antigravity',
      label: 'Antigravity',
      installed: true,
      preparation: {
        kind: 'failed',
        failure: {
          note: 'Remove "modelProvider" from settings.json.',
          refusal: 'authentication-check-failed',
          stage: 'authenticate',
          retryAction: 'reset-provider',
        },
      },
    });
    const port = agentRuntimePort({
      listAgents: vi.fn(async () => catalog([blocked])),
      prepareAgent: vi.fn(async () => catalog([{ ...blocked, preparation: { kind: 'ready' } }])),
    });
    renderPanel(port);
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Switch to Google' }));
    expect(port.prepareAgent).toHaveBeenCalledWith('antigravity', 'login', expect.anything(), {
      resetProvider: true,
    });
  });

  it('offers Sign in directly on StashBase Agent when signed out and Manage account when signed in', async () => {
    const blocked = agentRuntime({
      id: 'stashbase',
      label: 'StashBase Agent',
      installed: true,
      preparation: {
        kind: 'failed',
        failure: {
          note: 'Sign in to StashBase to use the included monthly agent allowance.',
          refusal: 'account-required',
          stage: 'authenticate',
        },
      },
    });
    const signedOutPort = agentRuntimePort({
      listAgents: vi.fn(async () => catalog([blocked, codex])),
    });
    const account = accountPort();
    renderPanel(signedOutPort, account);
    const user = userEvent.setup();

    expect(screen.queryByRole('heading', { name: 'StashBase Agent' })).toBeNull();
    expect(screen.queryByText('StashBase account')).toBeNull();
    await user.click(await screen.findByRole('button', { name: 'Sign in' }));
    await user.click(await screen.findByRole('button', { name: 'Continue with Google' }));
    await waitFor(() => expect(account.startSignIn).toHaveBeenCalledOnce());

    cleanup();
    const readyPort = agentRuntimePort({
      listAgents: vi.fn(async () => catalog([agentRuntime(), codex])),
    });
    const { onOpenAccount } = renderPanel(readyPort, accountPort(SIGNED_IN_ACCOUNT));
    await user.click(await screen.findByRole('button', { name: 'Manage account' }));
    expect(onOpenAccount).toHaveBeenCalledOnce();
  });

  it('orders external agents with Antigravity first and shows plan hints only before Ready', async () => {
    const antigravity = agentRuntime({
      id: 'antigravity',
      installed: false,
      label: 'Antigravity',
      ownership: null,
      preparation: { kind: 'idle' },
    });
    const claude = agentRuntime({
      id: 'claude',
      installed: false,
      label: 'Claude Code',
      ownership: null,
      preparation: { kind: 'idle' },
    });
    const readyCodex = agentRuntime({
      id: 'codex',
      installed: true,
      label: 'Codex',
      ownership: 'system',
      preparation: { kind: 'ready' },
    });
    const port = agentRuntimePort({
      listAgents: vi.fn(async () => catalog([readyCodex, claude, antigravity])),
    });
    renderPanel(port);

    await screen.findByText('Antigravity');
    const items = screen.getAllByRole('listitem');
    expect(items.map((item) => item.textContent)).toEqual([
      expect.stringContaining('Antigravity'),
      expect.stringContaining('Claude Code'),
      expect.stringContaining('Codex'),
    ]);
    expect(screen.getByText('Google’s Gemini agent · Free with a Google account')).not.toBeNull();
    expect(screen.getByText('Requires a paid Claude plan')).not.toBeNull();
    expect(screen.queryByText('Requires a paid ChatGPT plan')).toBeNull();
  });
});
