import { randomUUID } from 'node:crypto';
import type { AgentSession, AgentSessionEvent, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import type { RawData } from 'ws';
import { AGENT_SESSION_CLOSE } from '../shared/agent-protocol.ts';
import { agentClientEventSchema } from '../shared/protocols/websocket/agent-session.ts';
import type { AgentAccessMode } from '../shared/agent-runtime.ts';
import { prepareAgentAttachments } from './agent-attachments.ts';
import { type AgentConnectionOptions, type AgentSessionTermination } from './agent-contract.ts';
import { AgentApprovalGate } from './agent-approval-gate.ts';
import { commandSessionKey, fileWriteSessionKey, stashbaseToolSessionKey, webHostScope, type SessionApprovalKey } from './agent-approval-memory.ts';
import { classifyProjectNativeWrite, isAllowedAgentDirRead, isAllowedAgentFileRead, isProtectedProjectWriteTarget, isSensitiveAgentReadPath, isStashbaseWorkspaceEdit, isStashbaseWriteTool } from './agent-file-permissions.ts';
import { liveSessionSet } from './agent-session-registry.ts';
import { AgentSessionBase } from './agent-session-base.ts';
import type { AgentRuntimeSocket } from './agent-socket-continuity.ts';
import { agentSessionExitEvent, agentTurnErrorEvent, agentTurnFailureFor } from './agent-turn-failure.ts';
import type { ToolFailureEvidence } from './agent-tool-failure.ts';
import { readFileBytesBoundedAsync } from './active-file-operations.ts';
import { reviewDefaultAgentPermissionDetail } from './default-agent-permissions.ts';
import { agentWriteDiagnosticContext, agentDiagnosticStage, agentToolOperation, observeAgentPermission } from './error-reporting.ts';
import { filesystemPath, realLandingPathAsync } from './filesystem-path.ts';
import { runWithWindowId } from './folder.ts';
import {
  beginHostedAgentTurn, endHostedAgentTurn, hostedAgentDiagnostic,
  hostedAgentRuntime, releaseHostedAgentChannel, startHostedAgentBroker, stopHostedAgentBroker,
} from './hosted-agent-broker.ts';
import { DEFAULT_HOSTED_AGENT_PROFILE, defaultHostedAgentProfile, fetchHostedAgentProfiles, hostedAgentCatalogModels } from './hosted-agent-models.ts';
import { errorMessage, logger } from './log.ts';
import { PiNativeMediaBudget, piContextHasUnreadMedia, piPrompt } from './pi-attachments.ts';
import { openPiConversation, PI_DIFF_ENTRY, piToolName } from './pi-history.ts';
import { BUNDLED_PI_VERSION, createBundledPiSession, piPrivateHome } from './pi-runtime.ts';
import { openPiProjectTools, PI_NATIVE_PATH_TOOLS, PI_NATIVE_READS, PI_PROJECT_READS, piLocalTools, piNativePath, piPermissionExtension, piShellCommandInput } from './pi-tools.ts';
import { resolveUploadedAttachmentForFolder, verifyAttachmentDigest } from './transient-attachments.ts';
import { countLineChanges } from './turn-changes.ts';
import { telemetry } from './telemetry.ts';
import { errorDiagnostic, type TelemetryEvent } from '../shared/protocols/http/telemetry.ts';

const log = logger('pi-agent');
const sessions = liveSessionSet<PiPanelSession>();
const closing = new Set<Promise<void>>();
const NORMAL_MODES = new Set<AgentAccessMode>(['auto', 'turbo']);
const DIFF_LIMIT = 512 * 1024;
const CONTEXT_TOO_LARGE_CODES = new Set([
  'agent_attachment_recovery_required',
  'agent_request_size_limit',
  'agent_context_too_large',
]);

function parseHostedErrorEnvelope(raw: string): { message: string; code?: string } | null {
  const trimmed = raw.trim();
  const candidates = [trimmed];
  const firstLine = trimmed.split('\n', 1)[0]?.trim();
  if (firstLine && firstLine !== trimmed) candidates.push(firstLine);
  for (const entry of candidates) {
    const json = entry.replace(/^\d{3}:?\s*/, '');
    if (!json.startsWith('{') || !json.endsWith('}')) continue;
    try {
      const parsed = JSON.parse(json) as Record<string, unknown>;
      const inner = parsed.error && typeof parsed.error === 'object' && !Array.isArray(parsed.error)
        ? parsed.error as Record<string, unknown>
        : parsed;
      const message = typeof inner.message === 'string' ? inner.message.trim() : '';
      const type = typeof inner.type === 'string' ? inner.type : undefined;
      const code = typeof inner.code === 'string' ? inner.code : undefined;
      if (!message) continue;
      if (type !== 'stashbase_hosted_error' && type !== 'stashbase_broker_error' && !code) continue;
      return { message, code };
    } catch {
      continue;
    }
  }
  return null;
}

const CONTEXT_OVERFLOW_RECOVERY_PATTERN = /context overflow recovery failed|truncated response recovery failed/i;

/** Distinguish input-context exhaustion (tiny output alongside huge input)
 *  from genuine output-limit truncation when a provider finishes with `length`. */
export function classifyPiLengthStop(
  message: {
    usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
    content?: ReadonlyArray<{ type: string; text?: string }>;
  },
  limits: { contextWindow: number; outputTokenLimit: number },
): { message: string; failureKind?: 'context-too-large'; hasVisibleText: boolean } {
  const hasVisibleText = Boolean(message.content?.some(part => part.type === 'text' && Boolean(part.text?.trim())));
  const input = (message.usage?.input ?? 0) + (message.usage?.cacheRead ?? 0) + (message.usage?.cacheWrite ?? 0);
  const output = message.usage?.output ?? 0;
  const tinyOutput = Math.max(64, Math.floor(limits.outputTokenLimit * 0.05));
  const contextExhausted = (output <= tinyOutput && input >= Math.floor(limits.contextWindow * 0.85))
    || (output <= 16 && !hasVisibleText && (input > 0 || output > 0));
  if (contextExhausted) {
    return {
      message: 'This conversation exceeded the model’s context limit before it could reply. Start a new chat or read large files in smaller sections.',
      failureKind: 'context-too-large',
      hasVisibleText,
    };
  }
  return {
    message: 'The model reached its output limit before finishing. Ask for a shorter passage and try again.',
    hasVisibleText,
  };
}

/** Extract structured failure evidence from Pi's native tool results so
 * shell exit codes and trailing status lines classify without scanning
 * arbitrary stdout/stderr output. */
export function piToolFailureEvidence(
  toolName: string,
  content: string,
  result: unknown,
): ToolFailureEvidence | undefined {
  const structured = result && typeof result === 'object' && !Array.isArray(result)
    ? (result as { structuredContent?: unknown }).structuredContent : undefined;
  const rawExitCode = structured && typeof structured === 'object' && !Array.isArray(structured)
    ? (structured as { exit_code?: unknown }).exit_code : undefined;
  if (typeof rawExitCode === 'number' && Number.isSafeInteger(rawExitCode)) {
    return { exitCode: rawExitCode };
  }
  if (toolName !== 'bash') return undefined;
  const lastLine = content.trimEnd().split(/\r?\n/).at(-1)?.trim() ?? '';
  if (/^Command timed out after \d+(?:\.\d+)? seconds\b/.test(lastLine)) return { status: 'timeout' };
  if (lastLine === 'Command aborted') return { status: 'aborted' };
  if (lastLine === 'Command terminated without an exit code') return { text: 'Command failed' };
  return undefined;
}

/** Unwrap Pi's `<status>: <json>` hosted-broker error string into user-facing
 * prose while preserving machine-classified failure kinds from the code/status. */
export function piTurnErrorEvent(
  raw: string,
  explicitFailureKind?: 'context-too-large',
): ReturnType<typeof agentTurnErrorEvent> {
  const envelope = parseHostedErrorEnvelope(raw);
  if (!envelope) {
    const message = raw.slice(0, 2000);
    if (explicitFailureKind || CONTEXT_OVERFLOW_RECOVERY_PATTERN.test(message)) {
      return { t: 'error', message, failure: { kind: explicitFailureKind ?? 'context-too-large' } };
    }
    return agentTurnErrorEvent(message);
  }
  const message = envelope.message.slice(0, 2000);
  if (explicitFailureKind || (envelope.code && CONTEXT_TOO_LARGE_CODES.has(envelope.code))) {
    return { t: 'error', message, failure: { kind: explicitFailureKind ?? 'context-too-large' } };
  }
  const failure = agentTurnFailureFor(message) ?? agentTurnFailureFor(raw);
  return { t: 'error', message, ...(failure ? { failure } : {}) };
}

const production = {
  start: startHostedAgentBroker,
  channel: hostedAgentRuntime,
  begin: beginHostedAgentTurn,
  end: endHostedAgentTurn,
  diagnostic: hostedAgentDiagnostic,
  release: releaseHostedAgentChannel,
  profiles: fetchHostedAgentProfiles,
};

type PermissionReply = { allow: boolean; scope?: string; answers?: Record<string, string> };
type PermissionObservation = Parameters<typeof observeAgentPermission>[1];
interface PendingPermission {
  name: string;
  sessionKey: SessionApprovalKey | null;
  finish(reply: PermissionReply, decision: PermissionObservation['decision']): void;
}
interface PiTurn {
  cancel: AbortController;
  hasNewMedia: boolean;
  sawReply: boolean;
  sawCompletion: boolean;
  partialFailure: boolean;
  error?: string;
  failureKind?: 'context-too-large';
  promise?: Promise<void>;
  snapshots: Map<string, { path: string; before: string }>;
}

/** One owner per renderer chat. Socket continuity is handled by the shared
 * transport, so an unexpectedly disconnected window does not stop its turn. */
export class PiPanelSession extends AgentSessionBase {
  declare protected cwd: string;
  private readonly startup: Promise<void>;
  private readonly approvals = new AgentApprovalGate<PendingPermission>();
  private session?: AgentSession;
  private conversation?: Awaited<ReturnType<typeof openPiConversation>>;
  private projectTools?: Awaited<ReturnType<typeof openPiProjectTools>>;
  private unsubscribe?: () => void;
  private closePromise?: Promise<void>;
  private turn?: PiTurn;
  private conversationResumable = false;
  private profile = DEFAULT_HOSTED_AGENT_PROFILE;
  private rawContextLimit = 128_000;
  private contextWindow = 128_000;
  private outputTokenLimit = 16_000;
  private access: AgentAccessMode;
  private get disposed(): boolean { return this.closed; }
  private readonly onMessage = (data: RawData) => { void this.message(data); };
  private readonly onClose = () => this.dispose();

  constructor(private readonly socket: AgentRuntimeSocket, private readonly options: AgentConnectionOptions,
    private readonly dependencies = production) {
    super('stashbase', socket, options.windowId);
    this.cwd = runWithWindowId(this.windowId, () => this.resolveBoundFolder(options.folder));
    this.access = options.access && NORMAL_MODES.has(options.access) ? options.access : 'auto';
    this.registerSession();
    sessions.add(this);
    socket.on('message', this.onMessage);
    socket.on('close', this.onClose);
    this.startup = this.initialize().catch(error => {
      if (this.disposed) return;
      const message = errorMessage(error).slice(0, 2000);
      this.send(agentTurnErrorEvent(message), error);
      this.send(agentSessionExitEvent(message));
      this.dispose();
    });
  }

  boundFolder(): string | null { return this.disposed ? null : this.cwd; }
  turnInFlight(): boolean { return this.turn != null && !this.turn.cancel.signal.aborted; }
  protected isTurbo(): boolean { return this.access === 'turbo'; }
  diagnosticContext() { return { ...agentWriteDiagnosticContext(this.socket), runtime_version: BUNDLED_PI_VERSION }; }

  private async initialize(): Promise<void> {
    const started = performance.now();
    const attemptId = randomUUID();
    const capture = telemetry.scoped();
    type Startup = Extract<TelemetryEvent, { event: 'agent_runtime_start_result' }>;
    let stage: Startup['stage'] = 'prepare';
    let outcome: Startup['outcome'] = 'cancelled';
    const timings: NonNullable<Startup['timings']> = {};
    let diagnostic: Startup['diagnostic'];
    try {
      await this.openSession(() => {
        timings.prepare_ms = performance.now() - started;
        stage = 'waiting_ready';
      });
      if (!this.disposed) {
        stage = 'ready';
        outcome = 'success';
      }
    } catch (error) {
      if (!this.disposed) {
        outcome = 'failed';
        diagnostic = errorDiagnostic(error);
      }
      throw error;
    } finally {
      if (timings.prepare_ms !== undefined) timings.ready_wait_ms = performance.now() - started - timings.prepare_ms;
      capture({ event: 'agent_runtime_start_result', runtime: 'stashbase', purpose: 'chat', stage, outcome,
        attempt_id: attemptId, elapsed_ms: performance.now() - started, timings,
        context: { runtime_version: BUNDLED_PI_VERSION }, ...(diagnostic ? { diagnostic } : {}) });
    }
  }

  private async openSession(prepared: () => void): Promise<void> {
    const catalog = this.dependencies.profiles().catch(() => []);
    await this.dependencies.start();
    if (this.disposed) return;
    const channel = this.dependencies.channel(this.attributionId, this.cwd);
    if (!channel) throw new Error('The StashBase Agent could not connect to the local model broker.');
    const home = piPrivateHome();
    const panel = this;
    this.conversation = await openPiConversation(this.cwd, this.options.resume, {
      windowId: this.windowId,
      get disposed() { return panel.disposed; },
      retire: async () => { this.dispose(); await this.closePromise; },
      renamed: title => this.send({ t: 'session-title', title }),
    });
    if (this.disposed) return;
    this.projectTools = await openPiProjectTools(this.attributionId, this.windowId);
    const mediaBudget = new PiNativeMediaBudget(this.conversation.manager);
    const local = await piLocalTools({ folder: this.cwd, home, mediaBudget,
      question: async (id, args, signal) => {
        const reply = await this.ask('AskUserQuestion', id, args, signal);
        return reply.allow ? reply.answers : undefined;
      },
    });
    const profiles = await catalog;
    if (this.disposed) return;
    const profile = defaultHostedAgentProfile(profiles);
    this.profile = profile?.id ?? DEFAULT_HOSTED_AGENT_PROFILE;
    this.rawContextLimit = profile?.contextTokenLimit ?? 128_000;
    this.contextWindow = Math.min(this.rawContextLimit, 200_000);
    this.outputTokenLimit = profile?.outputTokenLimit ?? 16_000;
    prepared();
    this.session = await createBundledPiSession({
      cwd: this.cwd, manager: this.conversation.manager, broker: channel, profile,
      resumed: Boolean(this.options.resume), mediaBudget,
      instructions: () => this.sessionRuntimeInstructions(this.cwd, { resumed: Boolean(this.options.resume) }),
      tools: [...local, ...this.projectTools.tools],
      extensions: [piPermissionExtension(this.review.bind(this)), this.fileDiffExtension()],
      allowCompaction: ({ reason, preparation }) => {
        const turn = this.turn;
        if (!turn || !this.conversation || turn.cancel.signal.aborted) return false;
        // Unread user attachments can belong to an earlier prompt.
        // Fresh user attachments may not yet be present in the projection at preflight.
        if ((turn.hasNewMedia && !turn.sawReply) || piContextHasUnreadMedia(this.conversation.manager)) return false;
        if (turn.error && (reason !== 'overflow' || turn.partialFailure)) return false;
        // Defer proactive split-turn compaction when the model still has real gateway headroom,
        // so active tool loops stay append-only for prompt caching and thinking preservation.
        const gatewaySafeInput = Math.max(0, this.rawContextLimit - this.outputTokenLimit - 8_192);
        if (reason === 'threshold' && preparation.isSplitTurn && preparation.tokensBefore < gatewaySafeInput) {
          return false;
        }
        if (reason === 'overflow') {
          this.send({ t: 'notice', message: 'The model context limit was reached. The agent is trying to compact the conversation.' });
        } else if (reason === 'threshold') {
          this.send({ t: 'notice', message: 'Compacting conversation history to stay within the context window.' });
        }
        return true;
      },
    });
    if (this.disposed) return;
    this.unsubscribe = this.session.subscribe(event => this.handlePiEvent(event));
    this.conversationResumable = Boolean(this.options.resume || this.conversation.info.hasContent);
    this.send({ t: 'session-id', id: this.conversation.info.id, resumable: this.conversationResumable });
    this.send({ t: 'session-title', title: this.conversation.info.title });
    this.send(profile ? { t: 'models', models: hostedAgentCatalogModels([profile]), activeModel: profile.id } : { t: 'models', models: [] });
    this.send({ t: 'skills', skills: [], state: 'empty' });
    this.send({ t: 'ready' });
  }

  private async message(raw: RawData): Promise<void> {
    let event;
    try { event = agentClientEventSchema.safeParse(JSON.parse(raw.toString())); }
    catch { return; }
    if (!event.success) {
      this.send(agentTurnErrorEvent('Invalid agent request. Review the message and its attachments.'));
      return;
    }
    const request = event.data;
    if (this.disposed) return;
    switch (request.t) {
      case 'close': this.dispose(); return;
      case 'set-mode':
        if (request.mode === 'turbo' && this.turnInFlight()) {
          this.escalateToTurbo();
        } else if (!this.turn && (request.mode === 'auto' || request.mode === 'turbo')) {
          if (this.access !== request.mode) this.approvals.clearMemory();
          this.access = request.mode;
        }
        return;
      case 'permission-reply': {
        if (request.allow && request.switchToTurbo) {
          this.escalateToTurbo();
          return;
        }
        const permission = this.approvals.take(request.id);
        if (!permission || !this.turnInFlight()) return;
        if (request.allow && request.scope === 'session') this.approvals.grant(permission.sessionKey);
        permission.finish(request, !request.allow ? 'card_deny' : request.scope === 'session' ? 'card_allow_session' : 'card_allow');
        return;
      }
      case 'refresh-skills': this.send({ t: 'skills', skills: [], state: 'empty' }); return;
      case 'steer': this.send({ t: 'steer-result', id: request.id, ok: false, message: 'The StashBase Agent queues follow-up prompts.' }); return;
      case 'interrupt':
        if (this.turn) {
          const turn = this.turn;
          turn.cancel.abort();
          this.dependencies.end(this.attributionId);
          await this.session?.abort().catch(error => { if (this.turn === turn) turn.error = errorMessage(error); });
        }
        return;
      case 'prompt': {
        const session = this.session;
        const conversation = this.conversation;
        if (this.turn || !session || !conversation) return;
        const turn: PiTurn = { cancel: new AbortController(),
          snapshots: new Map(), hasNewMedia: false, sawReply: false, sawCompletion: false, partialFailure: false };
        this.turn = turn;
        turn.promise = this.runTurn(turn, session, conversation, request);
        await turn.promise;
        return;
      }
    }
  }

  private async runTurn(turn: PiTurn, session: AgentSession, conversation: NonNullable<PiPanelSession['conversation']>,
    request: { text: string; titleHint?: string; telemetryTurnId?: string; attachments?: string[] }): Promise<void> {
    const signal = turn.cancel.signal;
    const turnId = request.telemetryTurnId ?? randomUUID();
    this.send({ t: 'turn-start' });
    if (!this.conversationResumable) {
      this.conversationResumable = true;
      this.send({ t: 'session-id', id: conversation.info.id, resumable: true });
    }
    try {
      this.beginDiagnosticTurn(request.telemetryTurnId, {
        model: this.profile, native_session_id: conversation.info.id, runtime_version: BUNDLED_PI_VERSION,
        permission_mode: this.access,
      });
      this.dependencies.begin(this.attributionId, turnId, { profile: this.profile });
      const attachments = await prepareAgentAttachments(request.attachments ?? [], this.cwd, signal);
      signal.throwIfAborted();
      turn.hasNewMedia = attachments.some(file => file.mime === 'application/pdf' || file.mime.startsWith('image/'));
      const prompt = piPrompt(conversation.manager, request.text, attachments);
      const title = request.titleHint ? conversation.update(request.titleHint).title : undefined;
      if (title) this.send({ t: 'session-title', title });
      agentDiagnosticStage(this.socket, 'runtime_dispatched');
      await session.prompt(prompt.text, { images: prompt.images, expandPromptTemplates: false });
      if (turn.error && !signal.aborted) throw new Error(turn.error);
      if (!turn.sawCompletion && !signal.aborted) throw new Error('The agent model stopped without a complete response.');
    } catch (error) {
      if (!signal.aborted && !this.disposed) {
        turn.error = errorMessage(error);
        this.send(piTurnErrorEvent(turn.error, turn.failureKind), this.dependencies.diagnostic(this.attributionId) ?? error);
      }
    } finally {
      if (turn.sawReply && !this.disposed) {
        try { conversation.update(undefined, true); } catch (error) { log.warn('Could not update conversation activity:', error); }
      }
      this.dependencies.end(this.attributionId);
      this.turn = undefined;
      const isError = !signal.aborted && Boolean(turn.error);
      turn.cancel.abort();
      if (!this.disposed) this.send({ t: 'turn-end', isError });
    }
  }

  private handlePiEvent(event: AgentSessionEvent): void {
    const turn = this.turn;
    if (this.disposed || !turn) return;
    switch (event.type) {
      case 'entry_appended':
        if (event.entry.type === 'message' && event.entry.message.role === 'user') {
          try { this.conversation?.update(undefined, true); }
          catch (error) { turn.error = errorMessage(error); }
        }
        break;
      case 'message_update': {
        const chunk = event.assistantMessageEvent;
        if (chunk.type === 'text_delta') this.send({ t: 'text', delta: chunk.delta });
        if (chunk.type === 'thinking_delta') this.send({ t: 'thinking', delta: chunk.delta });
        break;
      }
      case 'message_end':
        if (event.message.role !== 'assistant') break;
        if (event.message.stopReason === 'length') {
          const classified = classifyPiLengthStop(event.message, {
            contextWindow: this.contextWindow,
            outputTokenLimit: this.outputTokenLimit,
          });
          turn.error = classified.message;
          turn.failureKind = classified.failureKind;
          // Context-exhausted 1-token stops must not block overflow compaction recovery.
          turn.partialFailure = classified.hasVisibleText && !classified.failureKind;
        } else if (event.message.stopReason === 'error') {
          turn.error = event.message.errorMessage ?? 'The StashBase Agent model failed.';
          turn.failureKind = undefined;
          turn.partialFailure = event.message.content.some(part => part.type === 'text' && Boolean(part.text.trim()));
        }
        if (event.message.stopReason === 'stop' || event.message.stopReason === 'toolUse') {
          turn.sawReply = true;
          turn.sawCompletion = event.message.stopReason === 'stop';
          turn.error = undefined;
          turn.failureKind = undefined;
          turn.partialFailure = false;
        }
        break;
      case 'tool_execution_start':
        this.send({ t: 'tool', id: event.toolCallId, name: piToolName(event.toolName), input: event.args });
        break;
      case 'tool_execution_end': {
        const result = event.result as { content?: { type: string; text?: string }[] } | undefined;
        const content = result?.content?.flatMap(part => part.type === 'text' && part.text ? [part.text] : []).join('\n') ?? '';
        const evidence = event.isError ? piToolFailureEvidence(event.toolName, content, event.result) : undefined;
        if (!turn.cancel.signal.aborted) this.send({ t: 'tool-result', id: event.toolCallId, content, isError: event.isError }, evidence);
        break;
      }
      case 'compaction_end':
        if (event.reason === 'overflow' && turn.error && event.errorMessage && !turn.cancel.signal.aborted) {
          turn.error = event.errorMessage;
          turn.failureKind = 'context-too-large';
        }
        break;
    }
  }

  private async review(name: string, toolUseId: string, input: Record<string, unknown>): Promise<boolean> {
    const turn = this.turn;
    if (!turn || this.disposed || turn.cancel.signal.aborted) return false;
    const signal = turn.cancel.signal;
    const tool = piToolName(name);
    const observe = (decision: PermissionObservation['decision'], reason?: PermissionObservation['reason']) => observeAgentPermission(this.socket, {
      decision, permission_mode: this.access, ...(reason ? { reason } : {}), tool_operation: agentToolOperation(tool, input),
    });
    const nativeWrite = name === 'write' || name === 'edit';
    const nativeRead = PI_NATIVE_READS.has(name);
    const nativePath = typeof input.path === 'string' ? input.path : undefined;
    if ((nativeWrite || name === 'read') && !nativePath?.trim()) return false;
    const resolved = PI_NATIVE_PATH_TOOLS.has(name) ? piNativePath(this.cwd, nativePath) : undefined;
    // `resolved` is canonicalized via realpath (e.g. `/private/var/...` on macOS or
    // long paths on Windows), so classify it against the project's real landing path
    // while `nativePath` still checks lexical containment against `this.cwd`.
    const projectReal = nativeWrite && resolved ? (await realLandingPathAsync(this.cwd)) ?? this.cwd : this.cwd;
    const writeDecision = nativeWrite
      ? await classifyProjectNativeWrite(nativePath, this.cwd) : null;
    const resolvedWriteDecision = nativeWrite ? await classifyProjectNativeWrite(resolved, projectReal) : null;
    if (writeDecision === 'deny' || resolvedWriteDecision === 'deny') {
      observe('policy_deny', 'protected_dir');
      throw new Error('This workspace directory is protected in StashBase and cannot be modified.');
    }
    const mcpTool = name.startsWith('stashbase_') ? name.slice('stashbase_'.length) : undefined;
    if (isStashbaseWriteTool(mcpTool) || mcpTool === 'move_file' || mcpTool === 'delete_file') {
      if (await isProtectedProjectWriteTarget(input.path ?? input.file_path, this.cwd)
        || (mcpTool === 'move_file' && await isProtectedProjectWriteTarget(input.new_path, this.cwd))) {
        observe('policy_deny', 'protected_dir');
        throw new Error('This workspace directory is protected in StashBase and cannot be modified.');
      }
    }
    signal.throwIfAborted();
    // These tools have their own scoped project authorization or question UI.
    if (PI_PROJECT_READS.has(name) || ['question', 'skill', 'todowrite'].includes(name)) return true;
    const target = resolved ? { ...input, path: resolved } : { ...input };
    const readAllowed = nativeRead && resolved && (name === 'read'
      ? await isAllowedAgentFileRead(nativePath, this.cwd) && await isAllowedAgentFileRead(resolved, this.cwd)
      : await isAllowedAgentDirRead(nativePath ?? this.cwd, this.cwd) && await isAllowedAgentDirRead(resolved, this.cwd));
    if (name === 'read' && resolved) {
      const attachment = resolveUploadedAttachmentForFolder(resolved, this.cwd);
      if (attachment && !await verifyAttachmentDigest(attachment.safePath, attachment.digest, signal)) {
        throw new Error('This chat attachment has changed since it was uploaded. Attach it again.');
      }
    }
    const projectEdit = mcpTool && isStashbaseWorkspaceEdit({ input: { server: 'stashbase', tool: mcpTool, arguments: input } }, this.cwd);
    const shell = name === 'bash' ? piShellCommandInput(input) : undefined;
    const host = name === 'webfetch' ? webHostScope(input.url) : null;
    const sessionKey = nativeRead ? null // Any read that still needs approval is sensitive or private.
      : nativeWrite ? fileWriteSessionKey(resolved, this.cwd)
        : name === 'bash' ? commandSessionKey(shell?.command)
          : name === 'webfetch' ? (host ? { kind: 'web-host' as const, host } : null)
            : mcpTool ? stashbaseToolSessionKey(mcpTool, input, this.cwd, true) ?? null : null;
    let auto = this.isTurbo() || readAllowed || (writeDecision === 'allow' && resolvedWriteDecision === 'allow') || projectEdit || this.approvals.isAllowed(sessionKey);
    let reason: PermissionObservation['reason'];
    if (!auto && (name !== 'bash' || shell)) {
      const result = await reviewDefaultAgentPermissionDetail({ name: tool, input: shell ?? target, project: this.cwd }, signal);
      if (result.decision === 'cancelled') return false;
      reason = result.reason;
      auto = result.decision === 'local_allow';
    }
    signal.throwIfAborted();
    if (auto || this.isTurbo()) {
      observe('local_allow');
    } else {
      reason ??= name === 'bash' ? 'command' : name === 'webfetch' ? 'network' : nativeWrite ? 'write'
        : mcpTool ? 'mcp_tool' : nativeRead && (isSensitiveAgentReadPath(nativePath ?? '') || isSensitiveAgentReadPath(resolved ?? ''))
          ? 'sensitive_read' : nativeRead ? 'outside_project' : 'other';
      const answer = await this.ask(tool, toolUseId, target, signal, sessionKey, reason);
      if (!answer.allow) return false;
    }
    signal.throwIfAborted();
    if (resolved) {
      const current = piNativePath(this.cwd, nativePath);
      if (!filesystemPath.equal(current, resolved)) throw new Error('The file path changed while waiting for approval.');
      input.path = resolved;
      if (nativeWrite) {
        const before = await this.snapshot(resolved);
        if (before !== undefined) turn.snapshots.set(toolUseId, { path: resolved, before });
      }
    }
    signal.throwIfAborted();
    return true;
  }

  private escalateToTurbo(): void {
    this.access = 'turbo';
    this.send({ t: 'access-mode', mode: 'turbo' });
    this.approvals.switchToTurbo(entry => entry.finish({ allow: true }, 'card_switch_turbo'), entry => entry.name !== 'AskUserQuestion');
  }

  private ask(name: string, toolUseId: string, input: Record<string, unknown>, signal?: AbortSignal,
    sessionKey: SessionApprovalKey | null = null, reason?: PermissionObservation['reason']): Promise<PermissionReply> {
    const turnSignal = this.turn?.cancel.signal;
    if (this.disposed || !turnSignal || turnSignal.aborted || signal?.aborted) return Promise.resolve({ allow: false });
    const lifetime = signal && signal !== turnSignal ? AbortSignal.any([signal, turnSignal]) : turnSignal;
    const id = randomUUID();
    const question = name === 'AskUserQuestion';
    const observe = (decision: PermissionObservation['decision']) => {
      if (!question) observeAgentPermission(this.socket, { decision,
        permission_mode: decision === 'card_switch_turbo' ? 'auto' : this.access,
        ...(reason ? { reason } : {}), tool_operation: agentToolOperation(name, input),
      });
    };
    return new Promise(resolve => {
      const finish = (reply: PermissionReply, decision: PermissionObservation['decision']) => {
        observe(decision);
        resolve(reply);
      };
      this.approvals.add(id, { finish, name, sessionKey }, {
        signal: lifetime, onAbort: () => finish({ allow: false }, 'card_cancelled'),
      });
      if (!this.approvals.has(id)) return;
      observe('card_shown');
      this.send({ t: 'permission', id, toolUseId, name, input, title: null, ...(sessionKey ? { approvalScopes: ['session'] } : {}) });
    });
  }

  private async snapshot(file: string): Promise<string | undefined> {
    try {
      const content = await readFileBytesBoundedAsync(file, DIFF_LIMIT);
      return new TextDecoder('utf-8', { fatal: true }).decode(content);
    } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? '' : undefined; }
  }

  private fileDiffExtension(): ExtensionFactory {
    return pi => { pi.on('tool_result', async event => {
      const turn = this.turn;
      const snapshot = turn?.snapshots.get(event.toolCallId);
      if (!snapshot || !turn) return;
      turn.snapshots.delete(event.toolCallId);
      if (event.isError) return;
      const after = await this.snapshot(snapshot.path);
      if (after === undefined || after === snapshot.before) return;
      const diff = { path: snapshot.path, before: snapshot.before, after, ...countLineChanges(snapshot.before, after) };
      const id = this.conversation?.manager.appendCustomEntry(PI_DIFF_ENTRY, diff) ?? randomUUID();
      this.send({ t: 'file-diff', id, file: diff.path, before: diff.before, after, additions: diff.additions, deletions: diff.deletions });
    }); };
  }

  dispose(termination?: AgentSessionTermination): void {
    if (!this.beginSessionDispose(termination)) return;
    this.turn?.cancel.abort();
    this.dependencies.end(this.attributionId);
    for (const permission of this.approvals.drain()) permission.finish({ allow: false }, 'card_cancelled');
    this.socket.off('message', this.onMessage);
    this.socket.off('close', this.onClose);
    sessions.delete(this);
    this.closeSessionSocket();
    const work = this.startup.then(async () => {
      try {
        await this.session?.abort();
        await this.turn?.promise;
      } finally {
        this.unsubscribe?.();
        this.session?.dispose();
        this.conversation?.close();
        this.dependencies.release(this.attributionId);
        await this.projectTools?.close();
      }
    });
    this.closePromise = work;
    closing.add(work);
    void work.catch(error => log.warn('Could not close the StashBase Agent session:', error))
      .finally(() => { closing.delete(work); });
  }
}

export function attachPiWebSocket(socket: AgentRuntimeSocket, options: AgentConnectionOptions): void {
  try { new PiPanelSession(socket, options); }
  catch (error) {
    socket.send(JSON.stringify(agentSessionExitEvent(errorMessage(error).slice(0, 2000))));
    socket.close(AGENT_SESSION_CLOSE.code, AGENT_SESSION_CLOSE.reason);
  }
}

export function killActivePi(windowId?: string): void { sessions.killWindow(windowId); }
export function killPiSessionsForFolder(folder: string): void { sessions.killFolder(folder); }
export async function stopPiRuntime(): Promise<void> {
  killActivePi();
  try { await Promise.all([...closing]); }
  finally { await stopHostedAgentBroker(); }
}
