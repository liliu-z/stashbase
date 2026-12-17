/**
 * Shared WebSocket session base for all 4 Agent runtimes (StashBase Agent /
 * OpenCode, Claude, Codex, Antigravity).
 *
 * One owner manages:
 * - live attribution registration/unregistration and diagnostic context,
 * - safe WebSocket JSON event sending with runtime error reporting,
 * - classified turn errors and fatal session exits (including native bootstrap
 *   failure notification),
 * - development simulated turn-failure playback,
 * - idempotent scope-retirement / disposal framing and socket teardown.
 */
import { randomUUID } from 'node:crypto';
import { AGENT_SESSION_CLOSE, clampAgentServerEvent, type AgentServerEvent } from '../shared/agent-protocol.ts';
import { resolveSessionBinding, type AgentSessionTermination } from './agent-contract.ts';
import { agentBootstrapCoordinator } from './agent-runtime-installer.ts';
import { simulatedTurnFailureScript, type AgentTurnFailureSimulation } from './agent-runtime-paths.ts';
import {
  registerAttributedAgentSession,
  unregisterAttributedAgentSession,
  type AttributedAgentId,
  type AttributedAgentSession,
} from './agent-session-registry.ts';
import type { AgentRuntimeSocket } from './agent-socket-continuity.ts';
import { agentSessionExitEvent, agentTurnErrorEvent } from './agent-turn-failure.ts';
import {
  agentDiagnosticStage,
  agentWriteDiagnosticContext,
  beginAgentDiagnosticTurn,
  markAgentDiagnosticClosing,
  observeAgentPermission,
  reportAgentRuntimeError,
} from './error-reporting.ts';
import { getCurrentFolder, normalizeWindowId } from './folder.ts';
import { isNativeAgentId } from './native-agents.ts';

export abstract class AgentSessionBase implements AttributedAgentSession {
  readonly agentId: AttributedAgentId;
  readonly windowId: string;
  readonly attributionId: string;
  protected readonly ws: AgentRuntimeSocket;
  protected cwd: string | null = null;
  protected closed = false;

  constructor(
    agentId: AttributedAgentId,
    ws: AgentRuntimeSocket,
    windowId: string,
    attributionId: string = randomUUID(),
  ) {
    this.agentId = agentId;
    this.ws = ws;
    this.windowId = normalizeWindowId(windowId);
    this.attributionId = attributionId;
  }

  boundFolder(): string | null {
    return this.cwd;
  }

  diagnosticContext() {
    return agentWriteDiagnosticContext(this.ws);
  }

  abstract turnInFlight(): boolean;
  protected abstract isTurbo(): boolean;
  abstract dispose(termination?: AgentSessionTermination): void;

  protected registerSession(): void {
    registerAttributedAgentSession(this.attributionId, this, this.ws, () => this.isTurbo(), {
      onWaiting: () => agentDiagnosticStage(this.ws, 'waiting_permission'),
      onDecision: (decision) => observeAgentPermission(this.ws, {
        runtime: this.agentId,
        decision,
        permission_mode: decision === 'card_switch_turbo' ? 'auto' : (this.isTurbo() ? 'turbo' : 'auto'),
        reason: 'sensitive_read',
        tool_operation: 'project_read',
      }),
    });
  }

  protected resolveBoundFolder(explicitFolder?: string): string {
    return resolveSessionBinding({ folder: explicitFolder, currentFolder: getCurrentFolder() }).cwd;
  }

  protected beginDiagnosticTurn(
    telemetryTurnId: string | undefined,
    meta?: Parameters<typeof beginAgentDiagnosticTurn>[2],
  ): void {
    beginAgentDiagnosticTurn(this.ws, telemetryTurnId, meta);
  }

  protected send(event: AgentServerEvent, cause?: unknown): void {
    if (this.closed) return;
    const wireEvent = clampAgentServerEvent(event);
    reportAgentRuntimeError(this.agentId, wireEvent, this.ws, cause);
    if (this.ws.readyState !== 1 /* OPEN */) return;
    try {
      this.ws.send(JSON.stringify(wireEvent));
    } catch {
      /* ws gone */
    }
  }

  protected sendTurnError(
    message: string,
    cause?: unknown,
    enrich?: (event: Extract<AgentServerEvent, { t: 'error' }>) => void,
  ): void {
    const event = agentTurnErrorEvent(message);
    if (isNativeAgentId(this.agentId)) {
      agentBootstrapCoordinator.noteSessionFailure(this.agentId, event);
    }
    enrich?.(event);
    this.send(event, cause);
  }

  protected finish(message?: string, cause?: unknown): void {
    if (this.closed) return;
    const event = agentSessionExitEvent(message);
    if (isNativeAgentId(this.agentId)) {
      agentBootstrapCoordinator.noteSessionFailure(this.agentId, event);
    }
    this.send(event, cause);
    this.dispose();
  }

  /** Development-only: play an armed turn-failure script through the normal
   *  event path so the renderer exercises the real turn lifecycle. */
  protected playSimulatedTurnFailure(
    kind: Exclude<AgentTurnFailureSimulation, 'none'>,
    hooks?: { onTurnStart?: () => void; onBeforeError?: () => void },
  ): void {
    const script = simulatedTurnFailureScript(kind);
    if (script.fatal) {
      this.finish(script.message);
      return;
    }
    hooks?.onTurnStart?.();
    this.send({ t: 'turn-start' });
    hooks?.onBeforeError?.();
    this.sendTurnError(script.message);
    this.send({ t: 'turn-end', isError: true });
  }

  /** Idempotent disposal preamble: marks diagnostic closing, emits structured
   *  scope-removed exit when applicable, flips `closed`, and unregisters attribution. */
  protected beginSessionDispose(termination?: AgentSessionTermination): boolean {
    if (this.closed) return false;
    markAgentDiagnosticClosing(
      this.ws,
      termination?.kind === 'scope-removed' ? 'scope_removed' : 'session_disposed',
    );
    if (termination?.kind === 'scope-removed') {
      this.send({ t: 'exit', reason: 'scope-removed', folder: termination.folder });
    }
    this.closed = true;
    unregisterAttributedAgentSession(this.attributionId);
    return true;
  }

  protected closeSessionSocket(): void {
    if (this.ws.readyState !== 1 /* OPEN */) return;
    try {
      this.ws.close(AGENT_SESSION_CLOSE.code, AGENT_SESSION_CLOSE.reason);
    } catch {
      /* already closed */
    }
  }
}
