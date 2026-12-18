import { afterEach, describe, expect, it, vi } from 'vite-plus/test';

import { createAgentSignInBrowser } from '@/platform/agent-sign-in-browser';
import type { ExternalNavigationResult } from '@/platform/electron/external-navigation';
import type { AgentsResponseWire, AgentWire } from '@/protocols/http/agent-runtime';
import type { TelemetryEvent } from '@/protocols/http/telemetry';

const ATTEMPT_1 = '11111111-1111-4111-8111-111111111111';
const ATTEMPT_2 = '22222222-2222-4222-8222-222222222222';
const CLAUDE_URL =
  'https://claude.com/cai/oauth/authorize?code=true&redirect_uri=http%3A%2F%2Flocalhost%3A4321%2Fcallback&state=s';

function claudeWire(bootstrap?: AgentWire['bootstrap']): AgentWire {
  return {
    id: 'claude',
    label: 'Claude',
    vendor: 'Anthropic',
    installHint: 'Install Claude',
    installed: true,
    launchCommand: 'claude',
    ...(bootstrap ? { bootstrap } : {}),
  };
}

describe('createAgentSignInBrowser', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('requests client browser handoff only for Claude logins', () => {
    const controller = createAgentSignInBrowser({
      pollCatalog: vi.fn(),
      openExternalDetailed: vi.fn(),
      recordUsage: vi.fn(),
    });
    expect(controller.loginBody('claude')).toEqual({ browserHandoff: 'client' });
    expect(controller.loginBody('codex')).toBeUndefined();
    expect(controller.loginBody('antigravity', { enterprise: true })).toEqual({ enterprise: true });
    controller.dispose();
  });

  it('polls until Claude captures its URL, opens it once via shell.openExternal, and records blur', async () => {
    vi.useFakeTimers();
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const events: TelemetryEvent[] = [];
    const opened: string[] = [];
    let pollCount = 0;
    const pollCatalog = vi.fn(async (): Promise<AgentsResponseWire> => {
      pollCount++;
      if (pollCount === 1) {
        return {
          clis: [
            claudeWire({
              phase: 'authenticating',
              signInAttempt: { id: ATTEMPT_1, clientOpensBrowser: true },
            }),
          ],
        };
      }
      return {
        clis: [
          claudeWire({
            phase: 'authenticating',
            signInUrl: CLAUDE_URL,
            signInAttempt: { id: ATTEMPT_1, clientOpensBrowser: true },
          }),
        ],
      };
    });
    const openExternalDetailed = vi.fn(async (url: string): Promise<ExternalNavigationResult> => {
      opened.push(url);
      window.dispatchEvent(new Event('blur'));
      return { ok: true, outcome: 'ok', elapsedMs: 35 };
    });

    const controller = createAgentSignInBrowser({
      pollCatalog,
      openExternalDetailed,
      recordUsage: (event) => events.push(event),
      pollIntervalMs: 100,
      blurObserveMs: 1_000,
    });

    controller.observeLoginResponse('claude', [
      claudeWire({ phase: 'configuring', signInAttempt: { id: ATTEMPT_1 } }),
    ]);

    await vi.advanceTimersByTimeAsync(100);
    expect(opened).toEqual([]);

    await vi.advanceTimersByTimeAsync(100);
    expect(opened).toEqual([CLAUDE_URL]);
    expect(events).toEqual([
      {
        event: 'agent_sign_in_browser',
        runtime: 'claude',
        attempt_id: ATTEMPT_1,
        action: 'auto_open',
        outcome: 'ok',
        elapsed_ms: 35,
        window_blurred: true,
      },
    ]);

    // Repeating observeLoginResponse for the same attempt never opens a second tab.
    controller.observeLoginResponse('claude', [
      claudeWire({
        phase: 'authenticating',
        signInUrl: CLAUDE_URL,
        signInAttempt: { id: ATTEMPT_1, clientOpensBrowser: true },
      }),
    ]);
    await vi.advanceTimersByTimeAsync(500);
    expect(opened).toHaveLength(1);
    controller.dispose();
  });

  it('records window_blurred: false when the window keeps focus after openExternal succeeds', async () => {
    vi.useFakeTimers();
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const events: TelemetryEvent[] = [];
    const controller = createAgentSignInBrowser({
      pollCatalog: vi.fn(),
      openExternalDetailed: vi.fn(async () => ({
        ok: true,
        outcome: 'ok' as const,
        elapsedMs: 20,
      })),
      recordUsage: (event) => events.push(event),
      blurObserveMs: 500,
    });

    controller.observeLoginResponse('claude', [
      claudeWire({
        phase: 'authenticating',
        signInUrl: CLAUDE_URL,
        signInAttempt: { id: ATTEMPT_2, clientOpensBrowser: true },
      }),
    ]);

    await vi.advanceTimersByTimeAsync(200);
    expect(events).toEqual([]);
    await vi.advanceTimersByTimeAsync(400);
    expect(events).toEqual([
      {
        event: 'agent_sign_in_browser',
        runtime: 'claude',
        attempt_id: ATTEMPT_2,
        action: 'auto_open',
        outcome: 'ok',
        elapsed_ms: 20,
        window_blurred: false,
      },
    ]);
    controller.dispose();
  });

  it('stops polling when cancelled or when the host is not using client handoff', async () => {
    vi.useFakeTimers();
    const pollCatalog = vi.fn(async (): Promise<AgentsResponseWire> => ({
      clis: [
        claudeWire({
          phase: 'authenticating',
          signInUrl: CLAUDE_URL,
          signInAttempt: { id: ATTEMPT_1 },
        }),
      ],
    }));
    const openExternalDetailed = vi.fn();
    const controller = createAgentSignInBrowser({
      pollCatalog,
      openExternalDetailed,
      recordUsage: vi.fn(),
      pollIntervalMs: 100,
    });

    controller.observeLoginResponse('claude', [
      claudeWire({ phase: 'configuring', signInAttempt: { id: ATTEMPT_1 } }),
    ]);
    await vi.advanceTimersByTimeAsync(100);
    expect(pollCatalog).toHaveBeenCalledTimes(1);
    expect(openExternalDetailed).not.toHaveBeenCalled();

    // Stopped polling once authenticating without clientOpensBrowser was observed.
    await vi.advanceTimersByTimeAsync(500);
    expect(pollCatalog).toHaveBeenCalledTimes(1);

    // Explicit cancel stops an in-flight configuring poll before any request fires.
    controller.observeLoginResponse('claude', [
      claudeWire({ phase: 'configuring', signInAttempt: { id: ATTEMPT_2 } }),
    ]);
    controller.cancelRuntime('claude');
    await vi.advanceTimersByTimeAsync(500);
    expect(pollCatalog).toHaveBeenCalledTimes(1);
    controller.dispose();
  });

  it('records manual open failures and copy recovery actions immediately', async () => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const events: TelemetryEvent[] = [];
    const controller = createAgentSignInBrowser({
      pollCatalog: vi.fn(),
      openExternalDetailed: vi.fn(async () => ({
        ok: false,
        outcome: 'timeout' as const,
        elapsedMs: 10_000,
      })),
      recordUsage: (event) => events.push(event),
      blurObserveMs: 500,
    });

    const ok = await controller.openManualSignIn('claude', CLAUDE_URL, ATTEMPT_1);
    expect(ok).toBe(false);
    controller.recordCopyAction('claude', 'copy_link', ATTEMPT_1);
    controller.recordCopyAction('claude', 'copy_command', ATTEMPT_1);

    await Promise.resolve();
    expect(events).toEqual([
      {
        event: 'agent_sign_in_browser',
        runtime: 'claude',
        attempt_id: ATTEMPT_1,
        action: 'manual_open',
        outcome: 'timeout',
        elapsed_ms: 10_000,
        window_blurred: false,
      },
      {
        event: 'agent_sign_in_browser',
        runtime: 'claude',
        attempt_id: ATTEMPT_1,
        action: 'copy_link',
      },
      {
        event: 'agent_sign_in_browser',
        runtime: 'claude',
        attempt_id: ATTEMPT_1,
        action: 'copy_command',
      },
    ]);
    controller.dispose();
  });
});
