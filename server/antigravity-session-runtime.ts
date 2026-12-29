import { agentDiagnosticStage, agentToolOperation, observeAgentFriction, observeAgentPermission } from './error-reporting.ts';
import { AgentSessionBase } from './agent-session-base.ts';
import { isFailedToolStatus } from './agent-tool-failure.ts';
import { retireAgentProcess, ownAgentProcess, type AgentStopReason } from './agent-process.ts';
/**
 * Live Antigravity WebSocket session runtime over `agy acp` (Agent Client Protocol).
 *
 * One instance owns one chat: an `agy acp` stdio JSON-RPC 2.0 server, the ACP
 * session id, turn lifecycle, bidirectional `session/request_permission`
 * approvals (evaluated semantically from ACP `kind`, `locations`, and `diff`),
 * and the conversation's StashBase history record.
 *
 * StashBase attaches its own MCP launcher per session via `session/new` /
 * `session/resume` (`mcpServers`), sets model/effort/mode via
 * `session/set_config_option`, and cancels active turns with `session/cancel`,
 * without `--dangerously-skip-permissions` or global `hooks.json` /
 * `mcp_config.json` mutations.
 */
import fs from 'node:fs';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { AgentRuntimeSocket } from './agent-socket-continuity.ts';
import { consumeAgentTurnFailure } from './agent-runtime-paths.ts';
import {
  nativeSessionTitle,
  type AgentAccessMode,
  type AgentConnectionOptions,
  type AgentModel,
  type AgentClientEvent,
  type AgentSessionTermination,
} from './agent-contract.ts';
import { agentCliEnv, commandDir, resolveAgentCli } from './agent-cli.ts';
import { agentCliLaunch } from './agent-cli-launch.ts';
import { ensureMcpLauncher } from './agent-mcp.ts';
import { ensureAgentModelCatalog, recallAgentModels, rememberAgentDefaultModel } from './agent-model-catalog.ts';
import { AgentApprovalGate } from './agent-approval-gate.ts';
import type { SessionApprovalKey } from './agent-approval-memory.ts';
import {
  connectAntigravityAcp,
  type AntigravityAcpConnection,
} from './antigravity-acp-transport.ts';
import {
  antigravityAcpArgs,
  antigravityApprovalTitle,
  antigravityErrorFromStderr,
  antigravityPromptWithInstructions,
  antigravityToolDecisionDetail,
  antigravityToolDisplay,
  classifyAcpTool,
  parseAcpPermissionRequest,
  parseAcpSessionResult,
  parseAcpSessionUpdate,
  selectAcpPermissionOutcome,
  stringValue,
  type AcpConfigOption,
  type AcpPermissionOption,
  type AcpRpcId,
  type AcpToolCall,
  type JsonObject,
} from './antigravity-protocol.ts';
import {
  antigravityAccessMode,
  antigravitySessionApprovalKey,
  isModelSelectionError,
  lastLines,
} from './antigravity-session-helpers.ts';
import { antigravityHistory, type AntigravityHistoryBlock, type AntigravityHistoryStore } from './antigravity-history.ts';
import { nativeAgentCliSpec } from './native-agents.ts';
import { liveSessionSet } from './agent-session-registry.ts';
import { runWithWindowId } from './folder.ts';
import { errorMessage, logger } from './log.ts';

const log = logger('antigravity-agent');

/** Stop waits this long for `session/prompt` to settle after `session/cancel`
 * before retiring the process outright. */
const INTERRUPT_GRACE_MS = 5_000;
/** Upper bound on waiting for a user to answer a permission card. */
const APPROVAL_DEADLINE_MS = 58 * 60_000;

interface PendingApproval {
  rpcId: AcpRpcId;
  toolUseId: string;
  options: AcpPermissionOption[];
  sessionKey: SessionApprovalKey | null;
  operation: ReturnType<typeof agentToolOperation>;
  resolve(decision: 'allow' | 'deny' | 'cancel', observed?: Parameters<typeof observeAgentPermission>[1]['decision']): void;
}

interface TurnState {
  prompt: string;
  streamedText: boolean;
  assistantText: string;
  blocks: AntigravityHistoryBlock[];
  tools: Map<string, { id: string; name: string; input: JsonObject; hasDiff: boolean; done: boolean }>;
  titleHint: string;
}

export type AntigravityProcessSpawner = (
  cwd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
) => ChildProcessWithoutNullStreams;

export interface AntigravityMcpServerSpec {
  name: string;
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
}

function defaultAntigravityMcpServers(windowId: string, attributionId: string): AntigravityMcpServerSpec[] {
  const launcher = ensureMcpLauncher();
  if (!fs.existsSync(launcher)) return [];
  return [{
    name: 'stashbase',
    command: launcher,
    args: [],
    env: [
      { name: 'STASHBASE_WINDOW_ID', value: windowId },
      { name: 'STASHBASE_AGENT_SESSION_ID', value: attributionId },
    ],
  }];
}

function spawnAntigravityProcess(cwd: string, args: string[], env: NodeJS.ProcessEnv): ChildProcessWithoutNullStreams {
  const command = resolveAgentCli(nativeAgentCliSpec('antigravity'), (message) => log.warn(message));
  if (!command) {
    throw Object.assign(new Error('Antigravity CLI not found. Install Antigravity in Settings → Agents to use it.'), {
      status: 412,
      code: 'AGENT_NOT_INSTALLED',
    });
  }
  log.info(`spawning Antigravity ACP via ${command}`);
  const launch = agentCliLaunch(command, args);
  return ownAgentProcess(spawn(launch.command, launch.args, {
    cwd,
    detached: process.platform !== 'win32',
    windowsHide: true,
    env: agentCliEnv(env, [commandDir(command)]),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsVerbatimArguments: launch.windowsVerbatimArguments,
  }), { runtime: 'antigravity', purpose: 'chat' });
}

export class AntigravitySession extends AgentSessionBase {
  private ready = false;
  private accessMode: AgentAccessMode;
  private conversationId: string | null;
  private readonly resumed: boolean;
  private models: AgentModel[] = [];
  private selectedModel: string | undefined;
  private activeModel: string | undefined;

  private connection: AntigravityAcpConnection | null = null;
  private acpSessionId: string | null = null;
  private supportsSystemPromptAppend = false;
  private instructionsSent = false;
  private currentConfigOptions: AcpConfigOption[] = [];
  private appliedModel: string | undefined;
  private appliedEffort: string | undefined;
  private retirement: Promise<void> = Promise.resolve();

  private busy = false;
  private interruptRequested = false;
  private interruptTimer: ReturnType<typeof setTimeout> | null = null;
  private turn: TurnState | null = null;
  private approvalSequence = 0;
  private readonly approvals = new AgentApprovalGate<PendingApproval>();
  private pendingHistoryTurns: Array<{
    id: string;
    folder: string;
    blocks: AntigravityHistoryBlock[];
    title?: string;
  }> = [];
  private historyDrain: Promise<void> | null = null;

  constructor(
    ws: AgentRuntimeSocket,
    windowId: string,
    private effort: string | undefined,
    resume: string | undefined,
    access: string | undefined,
    private requestedModel: string | undefined,
    private folder: string | undefined,
    private onDispose?: (session: AntigravitySession) => void,
    private spawnProcess: AntigravityProcessSpawner = spawnAntigravityProcess,
    private history: AntigravityHistoryStore = antigravityHistory,
    private catalog: AntigravityCatalogSource = rememberedThenFreshCatalog,
    private mcpServersForSession: (windowId: string, attributionId: string) => AntigravityMcpServerSpec[] = defaultAntigravityMcpServers,
  ) {
    super('antigravity', ws, windowId);
    this.accessMode = antigravityAccessMode(access);
    this.conversationId = typeof resume === 'string' && resume.trim() ? resume.trim() : null;
    this.resumed = this.conversationId !== null;
    this.registerSession();
    ws.on('message', (raw) => this.onMessage(String(raw)));
    ws.on('close', () => this.dispose());
    ws.on('error', () => this.dispose());
  }

  override boundFolder(): string | null {
    return this.cwd ?? this.folder ?? null;
  }

  turnInFlight(): boolean {
    return this.busy;
  }

  protected isTurbo(): boolean {
    return this.accessMode === 'turbo';
  }

  begin(): void {
    runWithWindowId(this.windowId, () => { void this.start(); });
  }

  private async start(): Promise<void> {
    if (this.closed) return;
    try {
      this.cwd = this.resolveBoundFolder(this.folder);
    } catch (error) {
      this.finish(errorMessage(error), error);
      return;
    }
    if (this.conversationId && this.history.folderCheck?.(this.conversationId, this.cwd) === 'mismatch') {
      this.finish('That session belongs to a different folder.');
      return;
    }
    this.publishRememberedModels();
    if (this.conversationId) this.send({ t: 'session-id', id: this.conversationId, resumable: true });
    this.ready = true;
    this.send({ t: 'ready' });
    void this.refreshModels();
  }

  private publishRememberedModels(): void {
    this.models = this.catalog.remembered();
    const requested = this.resumed ? undefined : this.requestedModel;
    this.selectedModel = requested && (!this.models.length || this.models.some((model) => model.id === requested))
      ? requested
      : undefined;
    this.send({
      t: 'models',
      models: this.models,
      ...(requested && !this.selectedModel ? { fallback: 'That model is no longer available; using the runtime default.' } : {}),
    });
  }

  private async refreshModels(): Promise<void> {
    let models: AgentModel[];
    try {
      models = await this.catalog.fresh();
    } catch (error) {
      log.debug(`could not read Antigravity models: ${errorMessage(error)}`);
      return;
    }
    this.applyCatalogModels(models);
  }

  private applyCatalogModels(models: AgentModel[], activeModel?: string): void {
    if (this.closed || models.length === 0) return;
    if (activeModel) this.activeModel = activeModel;
    const changed = JSON.stringify(models) !== JSON.stringify(this.models);
    this.models = models;
    const withdrawn = !!this.selectedModel && !this.busy && !models.some((model) => model.id === this.selectedModel);
    if (withdrawn) this.selectedModel = undefined;
    if (!changed && !withdrawn && !activeModel) return;
    this.send({
      t: 'models',
      models,
      ...(this.activeModel ? { activeModel: this.activeModel } : {}),
      ...(withdrawn ? { fallback: 'That model is no longer available; using the runtime default.' } : {}),
    });
  }

  private onMessage(text: string): void {
    let msg: AgentClientEvent;
    try { msg = JSON.parse(text); } catch { return; }
    switch (msg.t) {
      case 'prompt': {
        const body = typeof msg.text === 'string' ? msg.text : '';
        if (!body.trim()) return;
        if (!this.busy) this.beginDiagnosticTurn(msg.telemetryTurnId, {
          ...(this.activeModel ? { model: this.activeModel } : {}),
          ...(this.conversationId ? { native_session_id: this.conversationId } : {}),
        });
        void this.runTurn(body, typeof msg.titleHint === 'string' ? msg.titleHint : '');
        break;
      }
      case 'permission-reply':
        this.onPermissionReply(msg);
        break;
      case 'interrupt':
        this.interrupt();
        break;
      case 'close':
        this.dispose();
        break;
      case 'set-model':
        this.setModelForNextTurn(msg.model);
        break;
      case 'set-mode': {
        const mode = antigravityAccessMode(msg.mode);
        if (mode === 'turbo') {
          this.accessMode = 'turbo';
          this.send({ t: 'access-mode', mode: 'turbo' });
          this.approvals.switchToTurbo((entry) => entry.resolve('allow', 'card_switch_turbo'));
          break;
        }
        if (mode !== this.accessMode) {
          this.approvals.clearMemory();
          this.cancelPendingApprovals('card_cancelled');
        }
        this.accessMode = mode;
        break;
      }
      default:
        break;
    }
  }

  private setModelForNextTurn(value: unknown): void {
    if (this.busy || (value !== undefined && typeof value !== 'string')) return;
    const requested = typeof value === 'string' && value ? value : undefined;
    if (requested && this.models.length && !this.models.some((model) => model.id === requested)) {
      this.send({
        t: 'models',
        models: this.models,
        ...(this.activeModel ? { activeModel: this.activeModel } : {}),
        fallback: 'That model is no longer available; keeping the current model.',
      });
      return;
    }
    this.selectedModel = requested;
  }

  private async runTurn(prompt: string, titleHint: string): Promise<void> {
    if (this.closed) return;
    if (!this.ready || !this.cwd) {
      this.send({ t: 'error', message: 'Antigravity is not ready yet.' });
      return;
    }
    if (this.busy) {
      this.send({ t: 'error', message: 'Antigravity is already working on a turn.' });
      return;
    }
    const simulated = consumeAgentTurnFailure();
    if (simulated) { this.playSimulatedTurnFailure(simulated); return; }

    this.busy = true;
    this.interruptRequested = false;
    this.turn = {
      prompt,
      streamedText: false,
      assistantText: '',
      blocks: [{ kind: 'user', id: `u${Date.now()}`, text: prompt, at: Date.now() }],
      tools: new Map(),
      titleHint,
    };
    this.send({ t: 'turn-start' });

    try {
      const { connection, sessionId } = await this.ensureAcpSession();
      if (this.interruptRequested || this.closed) {
        this.settleTurn(false, 'Stopped.');
        return;
      }
      await this.syncSessionConfig(connection, sessionId);
      if (this.interruptRequested || this.closed) {
        this.settleTurn(false, 'Stopped.');
        return;
      }
      const text = this.supportsSystemPromptAppend || this.instructionsSent
        ? prompt
        : antigravityPromptWithInstructions(
          this.sessionRuntimeInstructions(this.cwd ?? undefined, {
            resumed: Boolean(this.conversationId),
          }),
          prompt,
        );
      this.instructionsSent = true;
      agentDiagnosticStage(this.ws, 'runtime_dispatched');

      const rawResult = await connection.rpc.request(
        'session/prompt',
        { sessionId, prompt: [{ type: 'text', text }] },
        0,
      );
      if (this.closed || !this.busy) return;
      this.onPromptSettled(rawResult);
    } catch (error) {
      if (this.closed || !this.busy) return;
      if (this.interruptRequested) {
        this.settleTurn(false, 'Stopped.');
        return;
      }
      const message = this.formatFailureMessage(error);
      this.sendTurnError(message, error);
      this.settleTurn(true, `Stopped — ${message}`);
    }
  }

  private async ensureAcpSession(): Promise<{ connection: AntigravityAcpConnection; sessionId: string }> {
    if (this.connection && !this.connection.rpc.isClosed() && this.acpSessionId) {
      return { connection: this.connection, sessionId: this.acpSessionId };
    }
    this.retireConnection();
    await this.retirement;
    if (this.closed) throw new Error('Antigravity session closed.');

    // Keep StashBase session attribution scoped to the per-session MCP server
    // env (`mcpServers[].env`) rather than the `agy acp` process environment.
    const proc = this.spawnProcess(this.cwd!, antigravityAcpArgs(), {});

    const connection = connectAntigravityAcp(proc, {
      onNotification: (method, params) => {
        if (this.connection === connection) this.onAcpNotification(method, params);
      },
      onRequest: (request) => {
        if (this.connection === connection) void this.onAcpRequest(connection, request);
      },
      onExit: (detail) => {
        if (this.connection === connection) this.onConnectionExit(connection, detail);
      },
    });
    this.connection = connection;
    this.instructionsSent = false;
    this.appliedModel = undefined;
    this.appliedEffort = undefined;

    const init = await connection.initialize();
    if (this.closed || this.connection !== connection) throw new Error('Antigravity session closed.');
    this.supportsSystemPromptAppend = init.supportsSystemPromptAppend;

    const mcpServers = this.mcpServersForSession(this.windowId, this.attributionId);
    const meta = this.supportsSystemPromptAppend
      ? {
        _meta: {
          antigravity: {
            systemPrompt: {
              append: this.sessionRuntimeInstructions(this.cwd ?? undefined, {
                resumed: Boolean(this.conversationId),
              }),
            },
          },
        },
      }
      : {};

    let rawSession: unknown;
    if (this.conversationId && (init.supportsResumeSession || init.supportsLoadSession)) {
      const method = init.supportsResumeSession ? 'session/resume' : 'session/load';
      rawSession = await connection.rpc.request(method, {
        sessionId: this.conversationId,
        cwd: this.cwd!,
        mcpServers,
        ...meta,
      });
    } else {
      rawSession = await connection.rpc.request('session/new', {
        cwd: this.cwd!,
        mcpServers,
        ...meta,
      });
    }
    if (this.closed || this.connection !== connection) throw new Error('Antigravity session closed.');

    const parsed = parseAcpSessionResult(rawSession);
    const sessionId = parsed.sessionId || this.conversationId || '';
    if (!sessionId) throw new Error('Antigravity ACP returned no session id.');
    this.acpSessionId = sessionId;
    this.currentConfigOptions = parsed.configOptions;
    this.appliedModel = parsed.currentModel;
    this.appliedEffort = parsed.currentEffort;
    this.adoptConversation(sessionId);

    if (parsed.currentModel) {
      this.activeModel = parsed.currentModel;
      if (!this.selectedModel) rememberAgentDefaultModel('antigravity', parsed.currentModel);
    }
    if (parsed.models.length > 0) {
      this.applyCatalogModels(parsed.models, parsed.currentModel);
    } else if (parsed.currentModel && this.models.some((entry) => entry.id === parsed.currentModel)) {
      this.send({ t: 'models', models: this.models, activeModel: parsed.currentModel });
    }

    // Keep ACP in `default` mode so StashBase receives `session/request_permission`
    // callbacks for commands, external paths, sensitive reads, protected paths,
    // and MCP calls, applying its own Auto/Turbo policy on top.
    if (parsed.currentMode && parsed.currentMode !== 'default' && parsed.availableModes.includes('default')) {
      const updated = await connection.rpc.request('session/set_config_option', {
        sessionId,
        configId: 'mode',
        value: 'default',
      });
      this.absorbConfigUpdate(updated);
    }

    return { connection, sessionId };
  }

  private async syncSessionConfig(connection: AntigravityAcpConnection, sessionId: string): Promise<void> {
    if (this.selectedModel && this.selectedModel !== this.appliedModel) {
      const updated = await connection.rpc.request('session/set_config_option', {
        sessionId,
        configId: 'model',
        value: this.selectedModel,
      });
      this.appliedModel = this.selectedModel;
      this.activeModel = this.selectedModel;
      this.absorbConfigUpdate(updated);
    }
    if (this.effort && this.effort !== this.appliedEffort) {
      const effortOpt = this.currentConfigOptions.find((opt) => opt.category === 'thought_level' || opt.id === 'thought_level');
      const supported = !effortOpt || effortOpt.options.length === 0
        || effortOpt.options.some((opt) => opt.value.toLowerCase() === this.effort!.toLowerCase());
      if (supported) {
        try {
          const updated = await connection.rpc.request('session/set_config_option', {
            sessionId,
            configId: effortOpt?.id || 'thought_level',
            value: this.effort,
          });
          this.appliedEffort = this.effort;
          this.absorbConfigUpdate(updated);
        } catch (error) {
          log.debug(`Antigravity thought_level ${this.effort} not applied: ${errorMessage(error)}`);
        }
      }
    }
  }

  private absorbConfigUpdate(raw: unknown): void {
    const parsed = parseAcpSessionResult(raw);
    if (parsed.configOptions.length > 0) this.currentConfigOptions = parsed.configOptions;
    if (parsed.currentModel) {
      this.appliedModel = parsed.currentModel;
      this.activeModel = parsed.currentModel;
    }
    if (parsed.currentEffort) this.appliedEffort = parsed.currentEffort;
  }

  private adoptConversation(id: string): void {
    if (this.conversationId === id) return;
    this.conversationId = id;
    this.send({ t: 'session-id', id, resumable: true });
    const title = nativeSessionTitle(this.turn?.titleHint || this.turn?.prompt || '');
    if (!this.resumed && title) this.send({ t: 'session-title', title });
  }

  private onAcpNotification(method: string, params: JsonObject): void {
    if (method !== 'session/update') return;
    const notifSessionId = stringValue(params.sessionId ?? params.session_id);
    if (notifSessionId && this.acpSessionId && notifSessionId !== this.acpSessionId) return;
    const update = parseAcpSessionUpdate(params);
    if (update.kind === 'ignored') return;
    if (update.kind === 'config') {
      if (update.configOptions.length > 0) this.currentConfigOptions = update.configOptions;
      if (update.catalog.defaultModel) {
        this.appliedModel = update.catalog.defaultModel;
        this.activeModel = update.catalog.defaultModel;
      }
      if (update.catalog.currentEffort) this.appliedEffort = update.catalog.currentEffort;
      return;
    }
    const turn = this.turn;
    if (!this.busy || !turn) return;
    if (update.kind === 'text') {
      turn.streamedText = true;
      turn.assistantText += update.delta;
      this.send({ t: 'text', delta: update.delta });
      return;
    }
    if (update.kind === 'thinking') {
      this.send({ t: 'thinking', delta: update.delta });
      return;
    }
    if (update.kind === 'tool') {
      this.onToolUpdate(turn, update.toolCall);
    }
  }

  private onToolUpdate(turn: TurnState, toolCall: AcpToolCall): void {
    const id = toolCall.toolCallId;
    const classified = classifyAcpTool(toolCall);
    const display = antigravityToolDisplay(toolCall, classified);
    let tool = turn.tools.get(id);
    if (!tool) {
      this.flushAssistantText();
      tool = { id, name: display.name, input: display.input, hasDiff: !!toolCall.diff, done: false };
      turn.tools.set(id, tool);
      this.send({ t: 'tool', id, name: tool.name, input: tool.input });
    } else if (!tool.done && toolCall.diff && !tool.hasDiff) {
      // Enrich the running tool row with ACP's structured diff before settling.
      tool.name = display.name;
      tool.input = display.input;
      tool.hasDiff = true;
      this.send({ t: 'tool', id, name: tool.name, input: tool.input });
    }
    const isError = isFailedToolStatus(toolCall.status);
    if ((toolCall.status === 'completed' || isError) && !tool.done) {
      tool.done = true;
      const content = toolCall.output || (isError ? 'The tool failed.' : '');
      this.send({ t: 'tool-result', id, content, isError }, toolCall.failure);
      turn.blocks.push({
        kind: 'tool',
        id,
        name: tool.name,
        input: tool.input,
        status: isError ? 'error' : 'done',
        ...(content ? { result: content } : {}),
      });
    }
  }

  private onPromptSettled(rawResult: unknown): void {
    const turn = this.turn;
    if (!this.busy || !turn) return;
    const result = rawResult && typeof rawResult === 'object' ? rawResult as JsonObject : {};
    const stopReason = stringValue(result.stopReason ?? result.stop_reason).toLowerCase();
    if (this.interruptRequested || stopReason === 'cancelled') {
      const requested = this.interruptRequested;
      const reason = 'Antigravity stopped the turn before it finished.';
      if (!requested) this.sendTurnError(reason);
      this.settleTurn(!requested, requested ? 'Stopped.' : `Stopped — ${reason}`);
      return;
    }
    if (stopReason === 'refusal') {
      const reason = 'Antigravity refused to complete this turn.';
      this.sendTurnError(reason);
      this.settleTurn(true, `Stopped — ${reason}`);
      return;
    }
    if (!turn.streamedText && turn.tools.size === 0) {
      const reason = 'Antigravity ended the turn without a response. Try sending it again.';
      this.sendTurnError(reason);
      this.settleTurn(true, `Stopped — ${reason}`);
      return;
    }
    this.settleTurn(false);
  }

  // --- Bidirectional ACP permission handling ------------------------------

  private async onAcpRequest(
    connection: AntigravityAcpConnection,
    request: { id: AcpRpcId; method: string; params: JsonObject },
  ): Promise<void> {
    if (request.method !== 'session/request_permission') {
      observeAgentFriction(this.ws, { runtime: 'antigravity', kind: 'unsupported_protocol_call', reason: request.method });
      connection.rpc.reject(request.id, `Unsupported ACP client method: ${request.method}`, -32601);
      return;
    }
    const parsed = parseAcpPermissionRequest(request.params);
    if (!parsed) {
      observeAgentFriction(this.ws, { runtime: 'antigravity', kind: 'unsupported_protocol_call', reason: 'invalid_permission_request' });
      connection.rpc.respond(request.id, selectAcpPermissionOutcome([], 'cancel'));
      return;
    }
    if (parsed.fallbackToolCall) {
      log.warn('Antigravity session/request_permission lacked toolCall; falling back to generic approval card.');
      observeAgentFriction(this.ws, { runtime: 'antigravity', kind: 'unsupported_protocol_call', reason: 'permission_toolcall_fallback' });
    }
    if (this.closed || !this.busy || this.interruptRequested || !this.turn) {
      connection.rpc.respond(request.id, selectAcpPermissionOutcome(parsed.options, 'deny'));
      return;
    }
    if (parsed.sessionId && this.acpSessionId && parsed.sessionId !== this.acpSessionId) {
      connection.rpc.respond(request.id, selectAcpPermissionOutcome(parsed.options, 'deny'));
      return;
    }

    const [mode, project, turn] = [this.accessMode, this.cwd, this.turn];
    const classified = classifyAcpTool(parsed.toolCall);
    const display = antigravityToolDisplay(parsed.toolCall, classified);
    const operation = agentToolOperation(display.name, display.input);

    // Ensure the tool row exists with its permission diff if `tool_call` was not sent first.
    if (parsed.toolCall.toolCallId && !turn.tools.has(parsed.toolCall.toolCallId)) {
      this.flushAssistantText();
      turn.tools.set(parsed.toolCall.toolCallId, {
        id: parsed.toolCall.toolCallId,
        name: display.name,
        input: display.input,
        hasDiff: !!parsed.toolCall.diff,
        done: false,
      });
      this.send({ t: 'tool', id: parsed.toolCall.toolCallId, name: display.name, input: display.input });
    }

    const outcome = await antigravityToolDecisionDetail(mode, classified, project);
    const { decision } = outcome;
    const upgradedDuringCheck = mode === 'auto' && this.accessMode === 'turbo';
    if (this.closed || this.connection !== connection || !this.busy || this.interruptRequested
        || this.turn !== turn || this.cwd !== project
        || (this.accessMode !== mode && !upgradedDuringCheck)) {
      connection.rpc.respond(request.id, selectAcpPermissionOutcome(parsed.options, 'cancel'));
      return;
    }

    const permissionReason: Parameters<typeof observeAgentPermission>[1]['reason'] = outcome.reason ?? 'other';

    if (decision === 'deny') {
      this.observePermission('policy_deny', mode, operation, permissionReason);
      connection.rpc.respond(request.id, selectAcpPermissionOutcome(parsed.options, 'deny'));
      return;
    }
    if (decision === 'allow' || upgradedDuringCheck) {
      this.observePermission('local_allow', this.accessMode, operation);
      connection.rpc.respond(request.id, selectAcpPermissionOutcome(parsed.options, 'allow'));
      return;
    }

    const sessionKey = parsed.fallbackToolCall
      ? null
      : antigravitySessionApprovalKey(classified, display.name, project);
    if (this.approvals.isAllowed(sessionKey)) {
      this.observePermission('local_allow', this.accessMode, operation);
      connection.rpc.respond(request.id, selectAcpPermissionOutcome(parsed.options, 'allow'));
      return;
    }

    const approvalId = `antigravity-${++this.approvalSequence}`;
    const toolUseId = parsed.toolCall.toolCallId || approvalId;
    let settled = false;
    const finish = (
      outcome: 'allow' | 'deny' | 'cancel',
      observed: Parameters<typeof observeAgentPermission>[1]['decision'] = outcome === 'allow' ? 'card_allow' : 'card_deny',
    ) => {
      if (settled) return;
      settled = true;
      this.observePermission(observed, observed === 'card_switch_turbo' ? 'auto' : this.accessMode, operation, permissionReason);
      if (this.connection === connection && !connection.rpc.isClosed()) {
        connection.rpc.respond(request.id, selectAcpPermissionOutcome(parsed.options, outcome));
      }
    };

    this.approvals.add(approvalId, {
      rpcId: request.id,
      toolUseId,
      options: parsed.options,
      sessionKey,
      operation,
      resolve: finish,
    }, {
      timeoutMs: APPROVAL_DEADLINE_MS,
      onTimeout: () => finish('deny', 'card_timeout'),
    });
    if (!this.approvals.has(approvalId)) return;

    this.observePermission('card_shown', this.accessMode, operation, permissionReason);
    const approvalScopes: Array<'session'> = sessionKey ? ['session'] : [];
    this.send({
      t: 'permission',
      id: approvalId,
      toolUseId,
      name: display.name,
      title: antigravityApprovalTitle(classified, display),
      input: display.input,
      approvalScopes,
    });
  }

  private observePermission(
    decision: Parameters<typeof observeAgentPermission>[1]['decision'],
    permissionMode: AgentAccessMode = this.accessMode,
    operation?: ReturnType<typeof agentToolOperation>,
    reason?: Parameters<typeof observeAgentPermission>[1]['reason'],
  ): void {
    observeAgentPermission(this.ws, {
      runtime: 'antigravity',
      decision,
      permission_mode: permissionMode,
      ...(reason ? { reason } : {}),
      tool_operation: operation,
    });
  }

  private onPermissionReply(msg: { [key: string]: unknown }): void {
    if (msg.allow === true && msg.switchToTurbo === true) {
      this.accessMode = 'turbo';
      this.send({ t: 'access-mode', mode: 'turbo' });
      this.approvals.switchToTurbo((entry) => entry.resolve('allow', 'card_switch_turbo'));
      return;
    }
    const id = typeof msg.id === 'string' ? msg.id : '';
    const pending = this.approvals.take(id);
    if (!pending) return;
    if (msg.allow === true) {
      // Never convert an explicit user Allow into a deny when a persistence
      // scope is unavailable; degrade cleanly to allow-once.
      if (msg.scope === 'session' && pending.sessionKey) {
        this.approvals.grant(pending.sessionKey);
        pending.resolve('allow', 'card_allow_session');
        return;
      }
      pending.resolve('allow', 'card_allow');
    } else {
      pending.resolve('deny', 'card_deny');
    }
  }

  private cancelPendingApprovals(observed: Parameters<typeof observeAgentPermission>[1]['decision'] = 'card_cancelled'): void {
    for (const pending of this.approvals.drain()) pending.resolve('cancel', observed);
  }

  // --- Lifecycle, Interrupt & Disposal ------------------------------------

  private onConnectionExit(
    connection: AntigravityAcpConnection,
    detail: { code: number | null; stderr: string; spawnError?: string },
  ): void {
    if (this.connection !== connection) return;
    this.connection = null;
    this.acpSessionId = null;
    void retireAgentProcess(connection.proc, 'process_exit').catch(() => {});
    this.cancelPendingApprovals('card_cancelled');
    if (!this.busy || this.closed) return;
    if (this.interruptRequested) {
      this.settleTurn(false, 'Stopped.');
      return;
    }
    const message = detail.spawnError
      || antigravityErrorFromStderr(detail.stderr)
      || lastLines(detail.stderr)
      || `Antigravity exited unexpectedly (code ${detail.code ?? 'unknown'}).`;
    this.sendTurnError(message);
    this.settleTurn(true, `Stopped — ${message}`);
  }

  private interrupt(): void {
    if (!this.busy || this.interruptRequested) return;
    this.interruptRequested = true;
    this.cancelPendingApprovals();
    const connection = this.connection;
    const sessionId = this.acpSessionId;
    if (!connection || !sessionId) return;
    connection.rpc.notify('session/cancel', { sessionId });
    this.interruptTimer = setTimeout(() => {
      this.interruptTimer = null;
      if (this.busy && this.interruptRequested && this.connection === connection) {
        this.retireConnection('interrupted');
      }
    }, INTERRUPT_GRACE_MS);
    this.interruptTimer.unref?.();
  }

  private retireConnection(reason: AgentStopReason = 'configuration_changed'): void {
    const connection = this.connection;
    this.connection = null;
    this.acpSessionId = null;
    if (!connection) return;
    connection.close();
    try { connection.proc.stdin.end(); } catch { /* already closed */ }
    this.retirement = retireAgentProcess(connection.proc, reason).catch(() => {});
    if (this.busy && this.interruptRequested) this.settleTurn(false, 'Stopped.');
  }

  private settleTurn(isError: boolean, notice?: string): void {
    if (!this.busy) return;
    const turn = this.turn;
    this.busy = false;
    this.turn = null;
    this.interruptRequested = false;
    if (this.interruptTimer) { clearTimeout(this.interruptTimer); this.interruptTimer = null; }
    this.cancelPendingApprovals();
    if (turn) {
      if (notice) this.recordStoppedTurn(turn, notice);
      else this.recordTurn(turn);
    }
    this.send({ t: 'turn-end', isError });
  }

  private recordStoppedTurn(turn: TurnState, notice: string): void {
    for (const tool of turn.tools.values()) {
      if (tool.done) continue;
      tool.done = true;
      turn.blocks.push({ kind: 'tool', id: tool.id, name: tool.name, input: tool.input, status: 'cancelled' });
    }
    this.recordTurn(turn, notice);
  }

  private flushAssistantText(): void {
    const turn = this.turn;
    if (!turn?.assistantText.trim()) return;
    turn.blocks.push({ kind: 'assistant', id: `a${Date.now()}-${turn.blocks.length}`, text: turn.assistantText, at: Date.now() });
    turn.assistantText = '';
  }

  private recordTurn(turn: TurnState, notice?: string): void {
    if (turn.assistantText.trim()) {
      turn.blocks.push({ kind: 'assistant', id: `a${Date.now()}-${turn.blocks.length}`, text: turn.assistantText, at: Date.now() });
      turn.assistantText = '';
    }
    if (notice) {
      turn.blocks.push({ kind: 'notice', id: `n${Date.now()}-${turn.blocks.length}`, text: notice });
    }
    const id = this.conversationId;
    const folder = this.cwd;
    if (!id || !folder) return;
    const title = this.resumed ? undefined : nativeSessionTitle(turn.titleHint || turn.prompt) || undefined;
    this.pendingHistoryTurns.push({ id, folder, blocks: [...turn.blocks], ...(title ? { title } : {}) });
    this.drainPendingHistory();
  }

  private drainPendingHistory(): void {
    if (this.historyDrain) return;
    this.historyDrain = (async () => {
      while (this.pendingHistoryTurns.length > 0) {
        const next = this.pendingHistoryTurns[0]!;
        try {
          await this.history.appendTurn(next.id, next.folder, next.blocks, next.title);
          this.pendingHistoryTurns.shift();
        } catch (error) {
          log.warn(`could not record Antigravity turn for ${next.id}:`, error);
          return;
        }
      }
    })().finally(() => {
      this.historyDrain = null;
    });
  }

  private formatFailureMessage(error: unknown): string {
    const base = errorMessage(error);
    if (base && base !== 'Antigravity ACP connection closed.') return base;
    const stderr = this.connection?.stderr() ?? '';
    return antigravityErrorFromStderr(stderr) || lastLines(stderr) || base || 'Antigravity failed to run this turn.';
  }

  protected override sendTurnError(message: string, cause?: unknown): void {
    if (this.selectedModel && isModelSelectionError(message)) {
      this.selectedModel = undefined;
      this.send({
        t: 'models',
        models: this.models,
        ...(this.activeModel ? { activeModel: this.activeModel } : {}),
        fallback: 'That model could not be used; the next message uses the runtime default.',
      });
    }
    super.sendTurnError(message, cause);
  }

  dispose(termination?: AgentSessionTermination): void {
    if (!this.beginSessionDispose(termination)) return;
    const interruptRequested = this.interruptRequested;
    if (this.busy && this.turn) {
      this.recordStoppedTurn(
        this.turn,
        interruptRequested ? 'Stopped.' : 'Stopped before finishing.',
      );
    }
    this.busy = false;
    this.turn = null;
    this.interruptRequested = false;
    if (this.interruptTimer) { clearTimeout(this.interruptTimer); this.interruptTimer = null; }
    this.onDispose?.(this);
    this.cancelPendingApprovals();
    const connection = this.connection;
    const sessionId = this.acpSessionId;
    this.connection = null;
    this.acpSessionId = null;
    if (connection) {
      if (sessionId && !connection.rpc.isClosed()) {
        connection.rpc.notify('session/close', { sessionId });
      }
      connection.close();
      try { connection.proc.stdin.end(); } catch { /* already closed */ }
      void retireAgentProcess(
        connection.proc,
        termination?.kind === 'scope-removed' ? 'scope_removed' : 'session_closed',
      ).catch(() => {});
    }
    this.closeSessionSocket();
  }
}

export interface AntigravityCatalogSource {
  remembered(): AgentModel[];
  fresh(): Promise<AgentModel[]>;
}

const CATALOG_REFRESH_MS = 60_000;

const rememberedThenFreshCatalog: AntigravityCatalogSource = {
  remembered: () => recallAgentModels('antigravity')?.models ?? [],
  fresh: async () => (await ensureAgentModelCatalog('antigravity', { maxAgeMs: CATALOG_REFRESH_MS }))?.models ?? [],
};

const sessions = liveSessionSet<AntigravitySession>();

export function attachAntigravityWebSocket(ws: AgentRuntimeSocket, options: AgentConnectionOptions): void {
  const session = new AntigravitySession(
    ws, options.windowId, options.effort, options.resume, options.access, options.model, options.folder,
    (s) => sessions.delete(s),
  );
  sessions.add(session);
  session.begin();
}

export const killActiveAntigravity = sessions.killWindow;
export const killAntigravitySessionsForFolder = sessions.killFolder;
