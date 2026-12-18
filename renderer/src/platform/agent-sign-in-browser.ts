/**
 * Window-scoped browser sign-in handoff and telemetry observer.
 *
 * When this window starts a Claude sign-in, it asks the host for
 * `browserHandoff: 'client'` so the CLI's `BROWSER` launcher only captures the
 * authorization URL instead of spawning a browser from a hidden child process.
 * Because this controller lives at the window/dependencies level rather than
 * inside Settings or AccessDialog, closing those surfaces cannot prevent the
 * browser from opening, and sibling windows never open duplicate tabs.
 */
import type { ExternalNavigationResult } from '@/platform/electron/external-navigation';
import type { AgentWire, AgentsResponseWire } from '@/protocols/http/agent-runtime';
import type { TelemetryEvent } from '@/protocols/http/telemetry';
import type { AgentId } from '@/shared/domain/agent-id';
import type {
  AgentPreparationRequestOptions,
  AgentSignInBrowserActions,
} from '@/shared/domain/agent-sign-in';

const POLL_INTERVAL_MS = 250;
const POLL_MAX_WAIT_MS = 60_000;
const BLUR_OBSERVE_MS = 2_500;
const OPENED_HISTORY_LIMIT = 64;

export interface AgentSignInBrowserController extends AgentSignInBrowserActions {
  /** Builds the login request body for `POST /api/terminal/clis/:id/login`. */
  loginBody(
    id: AgentId,
    options?: AgentPreparationRequestOptions,
  ): Record<string, unknown> | undefined;
  /** Tracks a login attempt initiated by this window so its captured URL opens once. */
  observeLoginResponse(id: AgentId, clis: readonly AgentWire[]): void;
  /** Stops polling for a runtime whose sign-in this window explicitly stopped. */
  cancelRuntime(id: AgentId): void;
  /** Releases active timers and window listeners. */
  dispose(): void;
}

export interface AgentSignInBrowserDependencies {
  pollCatalog(signal: AbortSignal): Promise<AgentsResponseWire>;
  openExternalDetailed(url: string): Promise<ExternalNavigationResult>;
  recordUsage(event: TelemetryEvent): void;
  pollIntervalMs?: number;
  pollMaxWaitMs?: number;
  blurObserveMs?: number;
}

interface ActivePoll {
  readonly attemptId: string;
  readonly controller: AbortController;
  timer: ReturnType<typeof setTimeout> | undefined;
}

function isRunningSignInPhase(phase: string | undefined): boolean {
  return phase === 'configuring' || phase === 'authenticating';
}

export function createAgentSignInBrowser({
  pollCatalog,
  openExternalDetailed,
  recordUsage,
  pollIntervalMs = POLL_INTERVAL_MS,
  pollMaxWaitMs = POLL_MAX_WAIT_MS,
  blurObserveMs = BLUR_OBSERVE_MS,
}: AgentSignInBrowserDependencies): AgentSignInBrowserController {
  const activePolls = new Map<AgentId, ActivePoll>();
  const openedAttempts = new Set<string>();
  const cleanups = new Set<() => void>();
  let disposed = false;

  const rememberOpened = (attemptId: string) => {
    if (openedAttempts.size >= OPENED_HISTORY_LIMIT) {
      const oldest = openedAttempts.values().next().value;
      if (oldest) openedAttempts.delete(oldest);
    }
    openedAttempts.add(attemptId);
  };

  const stopPoll = (id: AgentId) => {
    const active = activePolls.get(id);
    if (!active) return;
    activePolls.delete(id);
    if (active.timer !== undefined) clearTimeout(active.timer);
    active.controller.abort();
  };

  const openAndObserve = (
    runtime: AgentId,
    action: 'auto_open' | 'manual_open',
    url: string,
    attemptId?: string,
  ): Promise<boolean> => {
    const hasWindow = typeof window !== 'undefined' && typeof document !== 'undefined';
    let blurred = hasWindow ? !document.hasFocus() : false;
    let settledBlur = false;
    let resolveBlur: (() => void) | undefined;

    const markBlurred = () => {
      if (blurred) return;
      blurred = true;
      resolveBlur?.();
    };
    const onVisibilityChange = () => {
      if (hasWindow && document.visibilityState === 'hidden') markBlurred();
    };

    if (hasWindow) {
      window.addEventListener('blur', markBlurred);
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    const detachBlurListeners = () => {
      if (settledBlur) return;
      settledBlur = true;
      if (hasWindow) {
        window.removeEventListener('blur', markBlurred);
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };

    const openPromise = openExternalDetailed(url);
    void openPromise.then(async (result) => {
      if (disposed) {
        detachBlurListeners();
        return;
      }
      if (result.ok && hasWindow && !blurred && blurObserveMs > 0) {
        await new Promise<void>((resolve) => {
          let finished = false;
          const done = () => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            window.removeEventListener('pagehide', done);
            cleanups.delete(done);
            resolve();
          };
          resolveBlur = done;
          const timer = setTimeout(done, blurObserveMs);
          window.addEventListener('pagehide', done, { once: true });
          cleanups.add(done);
        });
      }
      detachBlurListeners();
      recordUsage({
        event: 'agent_sign_in_browser',
        runtime,
        ...(attemptId ? { attempt_id: attemptId } : {}),
        action,
        outcome: result.outcome,
        elapsed_ms: result.elapsedMs,
        ...(hasWindow ? { window_blurred: blurred } : {}),
      });
    });

    return openPromise.then((result) => result.ok);
  };

  const maybeOpenFromEntry = (
    id: AgentId,
    attemptId: string,
    entry: AgentWire | undefined,
  ): 'opened' | 'wait' | 'done' => {
    const bootstrap = entry?.bootstrap;
    if (!bootstrap || !isRunningSignInPhase(bootstrap.phase)) return 'done';
    if (bootstrap.signInAttempt?.id !== attemptId) return 'done';
    if (
      bootstrap.phase === 'authenticating' &&
      bootstrap.signInAttempt.clientOpensBrowser !== true
    ) {
      return 'done';
    }
    if (
      bootstrap.phase === 'authenticating' &&
      bootstrap.signInUrl &&
      bootstrap.signInAttempt.clientOpensBrowser === true
    ) {
      if (!openedAttempts.has(attemptId)) {
        rememberOpened(attemptId);
        void openAndObserve(id, 'auto_open', bootstrap.signInUrl, attemptId);
      }
      return 'opened';
    }
    return 'wait';
  };

  const startTracking = (id: AgentId, attemptId: string, initialEntry?: AgentWire) => {
    if (disposed || openedAttempts.has(attemptId)) return;
    if (activePolls.get(id)?.attemptId === attemptId) return;
    const immediate = maybeOpenFromEntry(id, attemptId, initialEntry);
    if (immediate !== 'wait') {
      stopPoll(id);
      return;
    }

    stopPoll(id);
    const controller = new AbortController();
    const state: ActivePoll = { attemptId, controller, timer: undefined };
    activePolls.set(id, state);
    const deadline = Date.now() + pollMaxWaitMs;

    const tick = async () => {
      if (disposed || controller.signal.aborted || activePolls.get(id) !== state) return;
      try {
        const response = await pollCatalog(controller.signal);
        if (disposed || controller.signal.aborted || activePolls.get(id) !== state) return;
        const entry = response.clis.find((candidate) => candidate.id === id);
        if (maybeOpenFromEntry(id, attemptId, entry) !== 'wait') {
          stopPoll(id);
          return;
        }
      } catch {
        if (disposed || controller.signal.aborted || activePolls.get(id) !== state) return;
      }
      if (Date.now() >= deadline) {
        stopPoll(id);
        return;
      }
      state.timer = setTimeout(() => {
        void tick();
      }, pollIntervalMs);
    };

    state.timer = setTimeout(() => {
      void tick();
    }, pollIntervalMs);
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const id of Array.from(activePolls.keys())) stopPoll(id);
    for (const cleanup of Array.from(cleanups)) cleanup();
    cleanups.clear();
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', dispose, { once: true });
  }

  return {
    loginBody(id, options) {
      if (id !== 'claude') return options ? { ...options } : undefined;
      return { ...options, browserHandoff: 'client' };
    },
    observeLoginResponse(id, clis) {
      if (id !== 'claude') return;
      const entry = clis.find((candidate) => candidate.id === id);
      const attemptId = entry?.bootstrap?.signInAttempt?.id;
      if (!attemptId) return;
      startTracking(id, attemptId, entry);
    },
    cancelRuntime(id) {
      stopPoll(id);
    },
    openManualSignIn(runtime, url, attemptId) {
      return openAndObserve(runtime, 'manual_open', url, attemptId);
    },
    recordCopyAction(runtime, action, attemptId) {
      recordUsage({
        event: 'agent_sign_in_browser',
        runtime,
        ...(attemptId ? { attempt_id: attemptId } : {}),
        action,
      });
    },
    dispose,
  };
}
