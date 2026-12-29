/**
 * Single-flight bootstrap, sign-in, update, and recheck state machine for
 * native Agent runtimes (`claude`, `codex`, `antigravity`).
 *
 * Intentionally dependency-injected so installation, authentication, and MCP
 * transitions can be verified without downloading binaries or touching real
 * provider credentials.
 */
import { randomUUID } from 'node:crypto';
import { telemetry } from './telemetry.ts';
import { errorDiagnostic } from './error-diagnostics.ts';
import type { AgentSignInSummary, ErrorDiagnostic } from '../shared/protocols/http/telemetry.ts';
import type { NativeAgentId } from './agent-runtime-paths.ts';
import {
  AgentAccountRefusedError,
  AgentAuthenticationRequiredError,
  AgentBrowserSignInUnsupportedError,
  AgentConfigurationError,
  AgentSignInTimeoutError,
  agentSetupDiagnostic,
} from './agent-setup-diagnostic.ts';
import type { AgentTurnFailure } from './agent-turn-failure.ts';
import { agentCliOverride, resolveNativeAgentCli } from './agent-cli.ts';
import { NATIVE_AGENTS, nativeAgentCliSpec } from './native-agents.ts';
import type {
  AgentBootstrapFailureCode,
  AgentBootstrapFailureStage,
  AgentBootstrapManualRecovery,
  AgentBootstrapRetryAction,
  AgentBootstrapStatus,
  AgentBootstrapAction,
} from '../shared/agent-runtime.ts';

export type {
  AgentBootstrapFailureCode,
  AgentBootstrapFailureStage,
  AgentBootstrapManualRecovery,
  AgentBootstrapStatus,
} from '../shared/agent-runtime.ts';

export type ProgressUpdate = Pick<AgentBootstrapStatus, 'progress' | 'message'>;

export interface AgentLoginOptions {
  /** The provider refused the stored sign-in. The CLI's own status check
   * still reads the stored credential as signed in, so only the login's
   * own completion can show that a new sign-in happened. */
  reauthenticate?: boolean;
  /** Explicitly request Antigravity's Gemini Enterprise browser flow. */
  enterprise?: true;
  /** Explicitly clear Antigravity's `"modelProvider"` API-key setting before
   * signing in with Google. Only set on explicit user recovery. */
  resetProvider?: true;
  /** Explicitly request that the desktop shell open the captured browser URL
   *  via `shell.openExternal` instead of spawning a browser from a hidden CLI
   *  child process (used by Claude's `BROWSER` launcher). */
  browserHandoff?: 'client';
  /** The runtime is starting the provider's browser authorization. */
  onSignInStarted?(started?: true | { enterprise?: true; clientOpensBrowser?: true }): void;
  /** The provider page the CLI printed, for a browser that did not open. */
  onSignInUrl?(url: string): void;
  /** Non-PII host observations about how the browser sign-in URL was captured. */
  onSignInTelemetry?(summary: AgentSignInSummary): void;
}

export interface AgentBootstrapDependencies {
  resolveExecutable(id: NativeAgentId, options?: { probeLoginShell?: boolean; signal?: AbortSignal }): string | null | Promise<string | null>;
  resolveNativeExecutable(id: NativeAgentId): string | null;
  installRuntime(id: NativeAgentId, update: (next: ProgressUpdate) => void, signal: AbortSignal, action: 'bootstrap' | 'update'): Promise<void>;
  /** Run the installed executable once; throws when it cannot start. */
  verifyExecutable(id: NativeAgentId, executable: string, signal: AbortSignal): Promise<void>;
  /** Called once an official install or update succeeds with a verified native executable. */
  onInstalled?(id: NativeAgentId, executable: string): void | Promise<void>;
  isAuthenticated(id: NativeAgentId, executable: string, signal?: AbortSignal): boolean | Promise<boolean>;
  /** `verified` means the login itself already checked readiness. */
  login(id: NativeAgentId, executable: string, signal: AbortSignal, options: AgentLoginOptions): Promise<void | 'verified'>;
  configureMcp(id: NativeAgentId): void;
  consumeFailure(stage: 'installation' | 'authentication' | 'mcp'): boolean;
}

const IDLE_STATUS: AgentBootstrapStatus = { phase: 'idle' };

export class AgentSetupBusyError extends Error { readonly status = 409; }

export const INSTALLATION_TIMEOUT_MS = 8 * 60_000;
const ACTION_LABELS = { bootstrap: 'Install / connect', login: 'Sign in', update: 'Update', connect: 'Check' } as const;
const ACTION_PROGRESS = { bootstrap: 'setting up', login: 'signing in', update: 'updating', connect: 'checking its installation' } as const;

function agentLabel(id: NativeAgentId): string {
  return NATIVE_AGENTS[id].label;
}

/** The official per-user copy of this runtime's own command. */
export function resolveNativeExecutable(id: NativeAgentId): string | null {
  return resolveNativeAgentCli(NATIVE_AGENTS[id].bin);
}

/** Updates use each provider's installer or updater. Explicit executable
 * overrides outside that layout cannot be replaced by an in-app update. */
export function agentSupportsInAppUpdate(id: NativeAgentId): boolean {
  const override = agentCliOverride(nativeAgentCliSpec(id));
  return !override || override === resolveNativeExecutable(id);
}

/** Preserve installer shell, last progress line, and captured output when the
 * installation deadline aborts an in-flight script so timeout diagnostics show
 * where the installer stalled instead of dropping stdout/stderr. */
function installationTimeoutDiagnosticError(
  timeoutError: Error,
  abortedError: unknown,
  lastProgress?: string,
): Error {
  const details = abortedError && typeof abortedError === 'object'
    ? abortedError as {
      message?: unknown;
      shellKind?: unknown;
      lastLine?: unknown;
      stdout?: unknown;
      stderr?: unknown;
      exitCode?: unknown;
    }
    : undefined;
  const shellKind = typeof details?.shellKind === 'string' && details.shellKind ? details.shellKind : undefined;
  const stdout = typeof details?.stdout === 'string' && details.stdout.trim() ? details.stdout.trim() : undefined;
  const stderr = typeof details?.stderr === 'string' && details.stderr.trim() ? details.stderr.trim() : undefined;
  const exitCode = typeof details?.exitCode === 'number' && Number.isSafeInteger(details.exitCode) ? details.exitCode : undefined;
  const meta: string[] = [];
  if (shellKind) meta.push(`shell=${shellKind}`);
  if (lastProgress) meta.push(`last_progress=${lastProgress}`);
  if (!stdout && !stderr) meta.push('output=(none)');
  const headline = meta.length > 0
    ? `${timeoutError.message} (${meta.join('; ')})`
    : timeoutError.message;
  const hasDistinctCause = abortedError instanceof Error && abortedError !== timeoutError;
  return Object.assign(
    new Error(headline, hasDistinctCause ? { cause: abortedError } : undefined),
    {
      ...(stdout ? { stdout } : {}),
      ...(stderr ? { stderr } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
    },
  );
}

export class AgentBootstrapCoordinator {
  private readonly statuses = new Map<NativeAgentId, AgentBootstrapStatus>();
  private readonly controllers = new Map<NativeAgentId, AbortController>();
  private readonly runs = new Map<NativeAgentId, Promise<void>>();
  private readonly actions = new Map<NativeAgentId, {
    kind: AgentBootstrapAction | 'connect';
    enterprise?: true;
    enterpriseBrowser?: true;
    resetProvider?: true;
    browserHandoff?: 'client';
    clientOpensBrowser?: true;
  }>();
  private readonly attempts = new Map<NativeAgentId, string>();
  private readonly diagnostics = new Map<NativeAgentId, ErrorDiagnostic>();
  private readonly signInSummaries = new Map<NativeAgentId, AgentSignInSummary>();
  /** Runtimes whose provider refused the stored sign-in since it last became ready. */
  private readonly refusedSignIns = new Map<NativeAgentId, Error>();
  /** Only a completed status check that found no sign-in is expected at boot.
   * Tie the marker to its exact status so a later failure cannot inherit it. */
  private readonly signedOutStatuses = new WeakSet<AgentBootstrapStatus>();
  /** Runtimes whose running preparation the reader stopped. */
  private readonly stopped = new Set<NativeAgentId>();

  constructor(
    private readonly dependencies: AgentBootstrapDependencies,
    private readonly limits = { installationTimeoutMs: INSTALLATION_TIMEOUT_MS },
  ) {}

  status(id: NativeAgentId): AgentBootstrapStatus {
    const status = this.statuses.get(id) ?? IDLE_STATUS;
    const action = this.actions.get(id);
    const attemptId = this.attempts.get(id);
    if (action?.kind === 'login' && attemptId &&
        (status.phase === 'configuring' || status.phase === 'authenticating')) {
      const enterprise = id === 'antigravity' ? (action.enterpriseBrowser ?? action.enterprise) : undefined;
      const clientOpensBrowser = action.clientOpensBrowser;
      return {
        ...status,
        signInAttempt: {
          id: attemptId,
          ...(enterprise ? { enterprise } : {}),
          ...(clientOpensBrowser ? { clientOpensBrowser } : {}),
        },
      };
    }
    return status;
  }

  isExpectedSignOut(id: NativeAgentId, status = this.status(id)): boolean {
    return this.signedOutStatuses.has(status) && !this.refusedSignIns.has(id);
  }

  begin(id: NativeAgentId): AgentBootstrapStatus {
    return this.start(id, 'bootstrap', { probeLoginShell: true });
  }

  login(
    id: NativeAgentId,
    options?: true | { enterprise?: true; resetProvider?: true; browserHandoff?: 'client' },
  ): AgentBootstrapStatus {
    const normalized = options === true ? { enterprise: true as const } : (options ?? {});
    return this.start(id, 'login', { probeLoginShell: true, ...normalized });
  }

  /** A provider refusal invalidates readiness without deleting its credentials. */
  requireSignIn(id: NativeAgentId, message: string): void {
    const refusal = new AgentAuthenticationRequiredError(message);
    this.refusedSignIns.set(id, refusal);
    // Keep an in-flight preparation visible until it retires; its auth
    // check must honor this refusal. An explicit login owns its recovery.
    if (this.runs.has(id)) return;
    this.fail(id, 'login', 'authentication', 'authentication-required', refusal);
  }

  /** A live session's error or exit classified as a sign-in refusal
   * invalidates readiness the same way. Every native adapter reports here. */
  noteSessionFailure(id: NativeAgentId, event: { message?: string; failure?: AgentTurnFailure }): void {
    if (event.failure?.kind === 'auth-expired' && event.message) this.requireSignIn(id, event.message);
  }

  /** Startup and explicit recheck can repair installed runtimes, never download. */
  connectIfInstalled(id: NativeAgentId, options?: { probeLoginShell?: boolean; source?: 'startup' }): AgentBootstrapStatus {
    const { source, ...discovery } = options ?? {};
    return this.start(id, 'connect', discovery, source);
  }

  /** Run the official updater or installer, then reconnect authentication and
   * MCP using the verified native copy. Existing npm installations stay intact. */
  update(id: NativeAgentId): AgentBootstrapStatus {
    return this.start(id, 'update', { probeLoginShell: true });
  }

  private start(
    id: NativeAgentId,
    action: AgentBootstrapAction | 'connect',
    options?: { probeLoginShell?: boolean; enterprise?: true; resetProvider?: true; browserHandoff?: 'client' },
    source?: 'startup',
  ): AgentBootstrapStatus {
    if (this.runs.has(id)) {
      const running = this.actions.get(id)!;
      // Only background startup discovery may passively observe a different in-flight
      // action. An explicit check (`POST /api/terminal/clis/:id/check`) shares only
      // another check/connect flight and fails with 409 against login/bootstrap/update.
      const passiveStartupProbe = action === 'connect' && source === 'startup';
      if (
        !passiveStartupProbe &&
        (action !== running.kind ||
          options?.enterprise !== running.enterprise ||
          options?.resetProvider !== running.resetProvider)
      ) {
        throw new AgentSetupBusyError(`${agentLabel(id)} is already ${ACTION_PROGRESS[running.kind]}.`);
      }
      return this.status(id);
    }
    const retryOf = this.status(id).phase === 'failed' ? this.attempts.get(id) : undefined;
    const attemptId = randomUUID();
    this.attempts.set(id, attemptId);
    const startedAt = Date.now();
    const capture = telemetry.scoped();
    const context = { attempt_id: attemptId, ...(retryOf ? { retry_of: retryOf } : {}), action: source ?? action };
    const reportStage = (stage: AgentBootstrapFailureStage, outcome: 'started' | 'success') => {
      if (action !== 'connect') capture({ event: 'agent_setup_stage', runtime: id, attempt_id: attemptId, stage, outcome, context });
    };
    const controller = new AbortController();
    const { signal } = controller;
    this.controllers.set(id, controller);
    this.diagnostics.delete(id);
    this.signInSummaries.delete(id);
    this.actions.set(id, {
      kind: action,
      enterprise: options?.enterprise,
      resetProvider: options?.resetProvider,
      browserHandoff: options?.browserHandoff,
    });
    // `authenticating` waits on the reader, who can stop the sign-in. The
    // preceding readiness checks run under `configuring`.
    this.statuses.set(id, {
      phase: action === 'update' ? 'installing' : 'configuring',
      message: `Checking ${agentLabel(id)}…`,
    });
    // Register ownership before calling any injected dependency. Discovery,
    // authentication, installation and login share cancellation and deduplication.
    const run = Promise.resolve().then(async () => {
      let stage: AgentBootstrapFailureStage = 'discovery';
      let installTimeoutError: Error | undefined;
      let lastInstallProgress: string | undefined;
      reportStage(stage, 'started');
      try {
        signal.throwIfAborted();
        let executable = await this.dependencies.resolveExecutable(id, { ...options, signal });
        signal.throwIfAborted();
        reportStage(stage, 'success');
        // Discovery can find a leftover launcher with no working runtime.
        // The first explicit Connect verifies it before attempting sign-in;
        // background discovery still never installs or repairs anything.
        const reinstall = action === 'bootstrap' && executable !== null
          && !await this.installationRuns(id, executable, signal);
        if (!executable || action === 'update' || reinstall) {
          if (action === 'connect') {
            this.statuses.set(id, IDLE_STATUS);
            return;
          }
          if (!executable && (action === 'login' || action === 'update')) {
            this.fail(id, action, 'discovery', 'runtime-unavailable', new Error(`${agentLabel(id)} is not installed.`));
            return;
          }
          stage = 'installation';
          reportStage(stage, 'started');
          if (this.dependencies.consumeFailure('installation')) {
            this.fail(id, action, stage, 'simulated', new Error('Simulated agent installation failure.'));
            return;
          }
          const initialMessage = `${action === 'update' ? 'Updating' : 'Preparing'} ${agentLabel(id)}…`;
          lastInstallProgress = initialMessage;
          this.statuses.set(id, { phase: 'installing', progress: 0, message: initialMessage });
          installTimeoutError = new Error(
            `${agentLabel(id)} installation timed out after ${Math.ceil(this.limits.installationTimeoutMs / 60_000)} minutes.`,
          );
          const timer = setTimeout(() => controller.abort(installTimeoutError), this.limits.installationTimeoutMs);
          try {
            await this.dependencies.installRuntime(id, (next) => {
              if (!signal.aborted) {
                if (next.message?.trim()) lastInstallProgress = next.message.trim();
                this.statuses.set(id, { phase: 'installing', ...next });
              }
            }, signal, action === 'update' ? 'update' : 'bootstrap');
          } finally {
            clearTimeout(timer);
          }
          signal.throwIfAborted();
          executable = await this.dependencies.resolveExecutable(id, { signal });
          signal.throwIfAborted();
          if (!executable) {
            this.fail(id, action, stage, 'runtime-unavailable',
              new Error(`${agentLabel(id)} installation finished without a usable executable.`), 'install-command');
            return;
          }
          if (executable !== this.dependencies.resolveNativeExecutable(id)) {
            throw new Error(`${agentLabel(id)} native installation is not the selected executable. Check your executable override.`);
          }
          await this.dependencies.onInstalled?.(id, executable);
          signal.throwIfAborted();
        }
        if (stage === 'installation') reportStage(stage, 'success');
        stage = 'authentication';
        reportStage(stage, 'started');
        this.statuses.set(id, { phase: 'configuring', message: `Checking ${agentLabel(id)} sign-in…` });
        const refusalAtStart = this.refusedSignIns.get(id);
        if (!await this.prepareAuthentication(id, executable, action, signal, options)) return;
        signal.throwIfAborted();
        const newRefusal = this.refusedSignIns.get(id);
        if (newRefusal && newRefusal !== refusalAtStart) {
          this.fail(id, action, stage, 'authentication-required', newRefusal, undefined, 'login');
          return;
        }
        reportStage(stage, 'success');
        stage = 'mcp';
        reportStage(stage, 'started');
        this.statuses.set(id, { phase: 'configuring', progress: 1, message: 'Connecting StashBase MCP…' });
        this.configure(id, action);
        if (this.status(id).phase === 'ready') reportStage(stage, 'success');
      } catch (error) {
        if (this.stopped.has(id)) {
          // Stopping is the reader's answer, not a failed step. A sign-in
          // stopped short leaves the runtime signed out, which offers Sign in
          // again rather than a failed step's Retry.
          const signIn = stage === 'authentication';
          this.fail(id, action, stage, signIn ? 'authentication-required' : 'operation-failed',
            new Error(`${agentLabel(id)} ${signIn ? 'sign-in' : 'setup'} was stopped.`));
          return;
        }
        if (!signal.aborted && error instanceof AgentConfigurationError) {
          this.fail(id, action, stage, 'authentication-check-failed', error, undefined, 'reset-provider');
          return;
        }
        if (!signal.aborted && error instanceof AgentBrowserSignInUnsupportedError) {
          const inApp = agentSupportsInAppUpdate(id);
          const recovery = inApp ? error : new Error(
            'Update the Antigravity executable configured for StashBase, then retry sign-in.',
          );
          this.fail(id, action, stage, 'authentication-check-failed', recovery, undefined, inApp ? 'update' : 'login');
          return;
        }
        const code = !signal.aborted && error instanceof AgentAccountRefusedError
          ? 'account-refused'
          : !signal.aborted && error instanceof AgentSignInTimeoutError
            ? 'authentication-timed-out'
            : 'operation-failed';
        const failureError = signal.aborted
          ? (stage === 'installation' && installTimeoutError && signal.reason === installTimeoutError
            ? installationTimeoutDiagnosticError(installTimeoutError, error, lastInstallProgress)
            : signal.reason)
          : error;
        this.fail(id, action, stage, code, failureError, stage === 'installation' ? 'install-command' : undefined);
      }
    }).finally(() => {
      const status = this.status(id);
      const expectedStartupSignOut = source === 'startup' && this.isExpectedSignOut(id, status);
      // Startup discovery is not a failed setup when no sign-in was stored.
      // Do not link a later explicit action to an attempt we never reported.
      const signInSummary = this.signInSummaries.get(id);
      if (expectedStartupSignOut) this.attempts.delete(id);
      else if (action !== 'connect' || status.phase === 'failed') capture({ event: 'agent_setup_result', runtime: id,
        context: { ...context, elapsed_ms: Date.now() - startedAt },
        stage: action === 'login' ? 'login' : action === 'update' ? 'update' : action === 'connect' ? 'connect' : 'prepare',
        outcome: signal.aborted && signal.reason?.name === 'AbortError' ? 'cancelled' : status.phase === 'ready' ? 'success' : 'failed',
        ...(status.failure ? { failure_stage: status.failure.stage, diagnostic: this.diagnostics.get(id) } : {}),
        ...(signInSummary ? { sign_in: signInSummary } : {}),
      });
      this.diagnostics.delete(id);
      this.signInSummaries.delete(id);
      this.controllers.delete(id);
      this.actions.delete(id);
      this.stopped.delete(id);
      this.runs.delete(id);
    });
    this.runs.set(id, run);
    return this.status(id);
  }

  private async installationRuns(id: NativeAgentId, executable: string, signal: AbortSignal): Promise<boolean> {
    this.statuses.set(id, { phase: 'configuring', message: `Checking the ${agentLabel(id)} installation…` });
    try {
      await this.dependencies.verifyExecutable(id, executable, signal);
      return true;
    } catch {
      signal.throwIfAborted();
      return false;
    }
  }

  private async checkAuthentication(
    id: NativeAgentId, executable: string, action: AgentBootstrapAction | 'connect', signal: AbortSignal,
  ): Promise<boolean> {
    if (action === 'bootstrap' && id === 'codex' && this.dependencies.consumeFailure('authentication')) {
      this.fail(id, action, 'authentication', 'authentication-required', new Error('Simulated signed-out Codex runtime.'));
      return false;
    }
    try {
      const authenticated = await this.dependencies.isAuthenticated(id, executable, signal);
      signal.throwIfAborted();
      const refusal = this.refusedSignIns.get(id);
      if (authenticated && (refusal === undefined || action === 'login')) return true;
      this.fail(id, action, 'authentication', 'authentication-required',
        refusal ?? new Error(`${agentLabel(id)} is installed, but it is not signed in.`), undefined, 'login');
      if (!authenticated && refusal === undefined) this.signedOutStatuses.add(this.status(id));
    } catch (error) {
      // A stop or timeout is the run's to report, not a failed check.
      if (signal.aborted) throw error;
      if (error instanceof AgentAuthenticationRequiredError) {
        this.refusedSignIns.set(id, error);
        this.fail(id, action, 'authentication', 'authentication-required', error, undefined, 'login');
        return false;
      }
      if (error instanceof AgentAccountRefusedError) {
        this.fail(id, action, 'authentication', 'account-refused', error);
        return false;
      }
      if (error instanceof AgentConfigurationError) {
        this.fail(id, action, 'authentication', 'authentication-check-failed', error, undefined, 'reset-provider');
        return false;
      }
      if (error instanceof AgentBrowserSignInUnsupportedError) throw error;
      // Antigravity's check asks Google. Offer login for an unanswered check
      // only if its CLI actually runs; a broken launcher needs bootstrap just
      // like Claude and Codex, otherwise first-send would keep retrying login.
      let retryAction: AgentBootstrapAction | undefined;
      if (id === 'antigravity') {
        try {
          await this.dependencies.verifyExecutable(id, executable, signal);
          signal.throwIfAborted();
          retryAction = 'login';
        } catch {
          signal.throwIfAborted();
          retryAction = 'bootstrap';
        }
      }
      this.fail(id, action, 'authentication', 'authentication-check-failed', error, undefined,
        retryAction);
    }
    return false;
  }

  private async prepareAuthentication(
    id: NativeAgentId, executable: string, action: AgentBootstrapAction | 'connect', signal: AbortSignal,
    options?: { enterprise?: true; resetProvider?: true; browserHandoff?: 'client' },
  ): Promise<boolean> {
    if (action === 'login') {
      const browser = id === 'claude'
        ? 'Complete sign-in in your browser — Claude may ask you to sign in again or click Authorize.'
        : 'Complete sign-in in your browser.';
      const refusal = this.refusedSignIns.get(id);
      const reauthenticate = refusal !== undefined;
      // External terminal sign-in is only auto-detected while status polling is
      // active (normal sign-out, not expired-credential reauthentication or
      // Antigravity enterprise ACP sign-in).
      const signInCommand = !reauthenticate && !options?.enterprise ? NATIVE_AGENTS[id].signInCommand : undefined;
      const result = await this.dependencies.login(id, executable, signal, {
        reauthenticate,
        ...(options?.enterprise ? { enterprise: options.enterprise } : {}),
        ...(options?.resetProvider ? { resetProvider: options.resetProvider } : {}),
        ...(options?.browserHandoff ? { browserHandoff: options.browserHandoff } : {}),
        onSignInStarted: (started) => {
          if (signal.aborted) return;
          const actionState = this.actions.get(id);
          const enterpriseBrowser = started === true ? true : started?.enterprise;
          const clientOpensBrowser = started && typeof started === 'object' ? started.clientOpensBrowser : undefined;
          if (actionState) {
            if (enterpriseBrowser) actionState.enterpriseBrowser = enterpriseBrowser;
            if (clientOpensBrowser) actionState.clientOpensBrowser = clientOpensBrowser;
          }
          this.statuses.set(id, {
            phase: 'authenticating',
            message: browser,
            ...(signInCommand ? { signInCommand } : {}),
          });
        },
        onSignInUrl: (signInUrl) => {
          if (!signal.aborted) {
            this.statuses.set(id, {
              phase: 'authenticating',
              message: browser,
              signInUrl,
              ...(signInCommand ? { signInCommand } : {}),
            });
          }
        },
        onSignInTelemetry: (summary) => {
          this.signInSummaries.set(id, summary);
        },
      });
      signal.throwIfAborted();
      if (result === 'verified') return true;
      if (id === 'antigravity') {
        this.statuses.set(id, { phase: 'configuring', message: 'Browser sign-in complete. Checking Antigravity account access…' });
      }
    }
    return this.checkAuthentication(id, executable, action, signal);
  }

  private configure(id: NativeAgentId, action: AgentBootstrapAction | 'connect'): void {
    if (action !== 'connect' && this.dependencies.consumeFailure('mcp')) {
      this.fail(id, action, 'mcp', 'simulated', new Error('Simulated MCP configuration failure.'));
      return;
    }
    try {
      this.dependencies.configureMcp(id);
      this.refusedSignIns.delete(id);
      this.statuses.set(id, { phase: 'ready', progress: 1, message: `${agentLabel(id)} is ready.` });
    } catch (error) {
      this.fail(id, action, 'mcp', 'operation-failed', error, 'mcp-settings');
    }
  }

  async wait(id: NativeAgentId): Promise<AgentBootstrapStatus> {
    await this.runs.get(id);
    return this.status(id);
  }

  /** The reader stopped waiting on a sign-in. The run's own cancellation
   * retires its processes, and the answer is
   * the status it settles on. Only a sign-in waits on the reader: a stop that
   * arrives once another kind of run has taken its place, such as an update
   * or a background connection, leaves that run alone and answers at once. */
  async stop(id: NativeAgentId, signInAttemptId?: string): Promise<AgentBootstrapStatus> {
    const controller = this.controllers.get(id);
    if (!controller || this.actions.get(id)?.kind !== 'login') return this.status(id);
    if (signInAttemptId && signInAttemptId !== this.attempts.get(id)) return this.status(id);
    this.stopped.add(id);
    controller.abort();
    return this.wait(id);
  }

  async cancelAll(): Promise<NativeAgentId[]> {
    const ids = [...this.runs.keys()];
    for (const id of ids) this.controllers.get(id)?.abort();
    await Promise.allSettled(ids.map((id) => this.runs.get(id)));
    return ids;
  }

  private fail(
    id: NativeAgentId,
    action: AgentBootstrapAction | 'connect',
    stage: AgentBootstrapFailureStage,
    code: AgentBootstrapFailureCode,
    error: unknown,
    manualRecovery?: AgentBootstrapManualRecovery,
    retryAction: AgentBootstrapRetryAction = action === 'connect' ? 'bootstrap' : action,
  ): void {
    const message = agentSetupDiagnostic(error);
    const diagnostic = errorDiagnostic(error);
    this.diagnostics.set(id, { ...diagnostic, code: diagnostic.code ?? code });
    this.statuses.set(id, {
      phase: 'failed',
      failure: {
        stage,
        code,
        message: `${agentLabel(id)} · ${ACTION_LABELS[action]} · ${stage}\n${message}`,
        retryable: true,
        manualRecovery,
        retryAction,
      },
    });
  }
}
