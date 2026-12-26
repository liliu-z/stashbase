import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vite-plus/test';

import type { Agent } from '@/features/agent/domain/agent-catalog';
import { draftOf, typeInto } from '@/test/dom';
import {
  agentDefinition,
  agentGateLifted,
  agentSessionPort,
  ANTIGRAVITY_AGENT,
  CLAUDE_AGENT,
  CODEX_AGENT,
} from '@/test/fakes/agent';

import { registerWorkspaceCleanup, renderWorkspace } from './workspace.harness';

registerWorkspaceCleanup();

async function openConnectDialog() {
  await agentGateLifted();
  await userEvent.click(screen.getByRole('button', { name: 'Provider: StashBase Agent' }));
  await userEvent.click(await screen.findByRole('menuitem', { name: /Connect an agent…/u }));
  return within(await screen.findByRole('dialog', { name: 'Connect an agent' }));
}

function rowAt(dialog: ReturnType<typeof within>, index: number): HTMLElement {
  const row = dialog.getAllByRole('listitem')[index];
  if (!row) throw new Error(`Expected dialog row at index ${index}`);
  return row;
}

describe('ConnectAgentDialog', () => {
  it('lists Antigravity first as a free Google Gemini agent, followed by paid Claude Code and Codex', async () => {
    const { port } = agentSessionPort();
    const { onOpenMcpSettings } = renderWorkspace(port, [
      agentDefinition({ ready: true }),
      { ...CODEX_AGENT, installed: false, ready: false },
      { ...CLAUDE_AGENT, installed: false, ready: false },
      { ...ANTIGRAVITY_AGENT, installed: false, ready: false },
    ]);

    const dialog = await openConnectDialog();
    const rows = dialog.getAllByRole('listitem');
    expect(
      rows.map((row) => within(row).getByText(/Antigravity|Claude Code|Codex/u).textContent),
    ).toEqual(['Antigravity', 'Claude Code', 'Codex']);
    expect(
      within(rowAt(dialog, 0)).getByText('Google’s Gemini agent · Free with a Google account'),
    ).not.toBeNull();
    expect(within(rowAt(dialog, 1)).getByText('Requires a paid Claude plan')).not.toBeNull();
    expect(within(rowAt(dialog, 2)).getByText('Requires a paid ChatGPT plan')).not.toBeNull();

    await userEvent.click(dialog.getByRole('button', { name: 'Set up MCP' }));
    expect(onOpenMcpSettings).toHaveBeenCalledOnce();
    expect(screen.queryByRole('dialog', { name: 'Connect an agent' })).toBeNull();
  });

  it('connects Antigravity in place, switches the chat to it, and preserves the unsent draft', async () => {
    const { port } = agentSessionPort();
    let antigravity: Agent = { ...ANTIGRAVITY_AGENT, installed: false, ready: false };
    const prepareAgent = vi.fn(async () => {
      antigravity = ANTIGRAVITY_AGENT;
      return {
        agents: [
          agentDefinition({ ready: true }),
          antigravity,
          { ...CLAUDE_AGENT, installed: false, ready: false },
          { ...CODEX_AGENT, installed: false, ready: false },
        ],
      };
    });
    const { runtime } = renderWorkspace(port, [], undefined, undefined, {
      listAgents: vi.fn(async () => ({
        agents: [
          agentDefinition({ ready: true }),
          antigravity,
          { ...CLAUDE_AGENT, installed: false, ready: false },
          { ...CODEX_AGENT, installed: false, ready: false },
        ],
      })),
      prepareAgent,
    });

    await agentGateLifted();
    typeInto(screen.getByRole('textbox', { name: 'Message' }), 'Draft an outline');
    const dialog = await openConnectDialog();
    await userEvent.click(within(rowAt(dialog, 0)).getByRole('button', { name: 'Connect' }));

    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Connect an agent' })).toBeNull(),
    );
    expect(prepareAgent).toHaveBeenCalledWith('antigravity', 'bootstrap', expect.any(AbortSignal));
    expect(screen.getByRole('button', { name: 'Provider: Antigravity' })).not.toBeNull();
    expect(draftOf(runtime)).toBe('Draft an outline');
  });

  it('offers StashBase, Antigravity, and Claude Desktop MCP guidance when cancelling Claude Code sign-in after installation', async () => {
    const { port } = agentSessionPort();
    let claude: Agent = { ...CLAUDE_AGENT, installed: false, ready: false };
    const prepareAgent = vi.fn(async (_id: string, action: string) => {
      if (action === 'bootstrap') {
        claude = { ...CLAUDE_AGENT, installed: true, needsSignIn: true, ready: false };
      } else if (action === 'login') {
        claude = {
          ...CLAUDE_AGENT,
          installed: true,
          ready: false,
          preparation: {
            step: 'sign-in',
            note: 'Finish signing in to Claude Code in your browser.',
            signInUrl: 'https://claude.ai/oauth/authorize',
          },
        };
      } else if (action === 'stop') {
        claude = { ...CLAUDE_AGENT, installed: true, needsSignIn: true, ready: false };
      }
      return {
        agents: [
          agentDefinition({ ready: true }),
          { ...ANTIGRAVITY_AGENT, installed: false, ready: false },
          claude,
          { ...CODEX_AGENT, installed: false, ready: false },
        ],
      };
    });
    const { onOpenMcpSettings } = renderWorkspace(port, [], undefined, undefined, {
      listAgents: vi.fn(async () => ({
        agents: [
          agentDefinition({ ready: true }),
          { ...ANTIGRAVITY_AGENT, installed: false, ready: false },
          claude,
          { ...CODEX_AGENT, installed: false, ready: false },
        ],
      })),
      prepareAgent,
    });

    const dialog = await openConnectDialog();
    const claudeRow = rowAt(dialog, 1);
    await userEvent.click(within(claudeRow).getByRole('button', { name: 'Connect' }));
    await userEvent.click(await within(claudeRow).findByRole('button', { name: 'Cancel' }));

    await waitFor(() =>
      expect(prepareAgent).toHaveBeenCalledWith('claude', 'stop', expect.any(AbortSignal)),
    );
    expect(
      await dialog.findByText(/No paid Claude plan\?.*Antigravity.*Claude Desktop via MCP/u),
    ).not.toBeNull();
    const [fallbackMcpButton, ...restMcpButtons] = dialog.getAllByRole('button', {
      name: 'Set up MCP',
    });
    expect(fallbackMcpButton).toBeDefined();
    expect(restMcpButtons.length).toBeGreaterThanOrEqual(1);
    if (fallbackMcpButton) await userEvent.click(fallbackMcpButton);
    expect(onOpenMcpSettings).toHaveBeenCalledOnce();
  });

  it('offers StashBase and Antigravity fallback without MCP button when Codex connection fails', async () => {
    const { port } = agentSessionPort();
    const prepareAgent = vi.fn(async () => ({
      agents: [
        agentDefinition({ ready: true }),
        { ...ANTIGRAVITY_AGENT, installed: false, ready: false },
        { ...CLAUDE_AGENT, installed: false, ready: false },
        {
          ...CODEX_AGENT,
          installed: true,
          ready: false,
          setupFailure: {
            stage: 'authentication' as const,
            message: 'Account requires a ChatGPT Plus subscription.',
          },
        },
      ],
    }));
    renderWorkspace(
      port,
      [
        agentDefinition({ ready: true }),
        { ...ANTIGRAVITY_AGENT, installed: false, ready: false },
        { ...CLAUDE_AGENT, installed: false, ready: false },
        { ...CODEX_AGENT, installed: false, ready: false },
      ],
      undefined,
      undefined,
      { prepareAgent },
    );

    const dialog = await openConnectDialog();
    const codexRow = rowAt(dialog, 2);
    await userEvent.click(within(codexRow).getByRole('button', { name: 'Connect' }));

    expect(
      await dialog.findByText(/No paid ChatGPT plan\? Use StashBase Agent or Antigravity/u),
    ).not.toBeNull();
    // Only the footer MCP link exists, not a fallback MCP button for Codex.
    expect(dialog.getAllByRole('button', { name: 'Set up MCP' })).toHaveLength(1);
    await userEvent.click(within(codexRow).getByRole('button', { name: 'Show details' }));
    expect(
      within(codexRow).getByText('Account requires a ChatGPT Plus subscription.'),
    ).not.toBeNull();
    await userEvent.click(dialog.getByRole('button', { name: 'Use StashBase Agent' }));
    expect(screen.queryByRole('dialog', { name: 'Connect an agent' })).toBeNull();
  });
});
