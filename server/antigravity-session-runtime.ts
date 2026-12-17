import { agentDiagnosticStage, agentToolOperation, observeAgentPermission } from './error-reporting.ts';
import { AgentSessionBase } from './agent-session-base.ts';
import { retireAgentProcess, ownAgentProcess, type AgentStopReason } from './agent-process.ts';
/**
 * Live Antigravity WebSocket session runtime.
 *
 * One instance owns one chat: an `agy` stream-json process, the native
 * conversation id, turn lifecycle, the approval cards its `PreToolUse` hook
 * raises, and the conversation's StashBase history record.
 *
 * The process starts with the first prompt and carries the chat's mode, model
 * and effort as launch flags, so a later change restarts it on the same
 * conversation (`--conversation`). Stop interrupts the process and retires it;
 * the next prompt resumes the conversation in a fresh one. Antigravity takes
 * no system prompt from its caller, so the role and routing policy ride
 * ahead of the first message each process receives.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { AgentRuntimeSocket } from './agent-socket-continuity.ts';
import { composeAgentRuntimeInstructions } from './agent-runtime-instructions.ts';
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
import { ensureAgentModelCatalog, recallAgentModels, rememberAgentDefaultModel } from './agent-model-catalog.ts';
import { AgentApprovalGate } from './agent-approval-gate.ts';
import type { SessionApprovalKey } from './agent-approval-memory.ts';
import {
  antigravityApprovalTitle,
  antigravityArgs,
  antigravityErrorFromStderr,
  antigravityPromptWithInstructions,
  antigravityToolDecision,
  antigravityToolDisplay,
  antigravityUserMessage,
  classifyAntigravityTool,
  objectValue,
  parseAntigravityLine,
  stringValue,
  type AntigravityLaunch,
  type AntigravityResult,
  type AntigravityStep,
  type JsonObject,
} from './antigravity-protocol.ts';
import {
  SUBAGENT_TOOLS,
  antigravityAccessMode,
  antigravitySessionApprovalKey,
  extractSubagentConversationIds,
  isModelSelectionError,
  isRecoveredStreamInterruption,
  isSafeConversationId,
  lastLines,
  sameLaunch,
  siblingTranscriptPath,
  toolId,
  transcriptReferencesSubagent,
} from './antigravity-session-helpers.ts';
import { antigravityHistory, type AntigravityHistoryBlock, type AntigravityHistoryStore } from './antigravity-history.ts';
import { nativeAgentCliSpec } from './native-agents.ts';
import { liveSessionSet } from './agent-session-registry.ts';
import { runWithWindowId } from './folder.ts';
import { errorMessage, logger } from './log.ts';

const log = logger('antigravity-agent');

/** Stop waits this long for `agy` to report the interrupted turn before the
 * process is retired outright. */
const INTERRUPT_GRACE_MS = 5_000;
/** An approval card is answered before the hook's own deadline
 * (`ANTIGRAVITY_HOOK_TIMEOUT_SECONDS`), so `agy` sees a decision rather than a
 * hook failure. */
const APPROVAL_DEADLINE_MS = 58 * 60_000;
const MAX_SUBAGENT_CONVERSATIONS = 256;
const MAX_TRANSCRIPT_PARENTS = 20;

export interface AntigravityHookDecision {
  decision: 'allow' | 'deny';
  reason?: string;
}

interface PendingApproval {
  toolUseId: string;
  sessionKey: SessionApprovalKey | null;
  resolve(decision: AntigravityHookDecision): void;
}

interface TurnState {
  /** Prefixes this turn's tool ids: `agy` numbers steps per process, so a
   * resumed conversation can reuse an earlier turn's step numbers. */
  key: string;
  prompt: string;
  streamedText: boolean;
  assistantText: string;
  blocks: AntigravityHistoryBlock[];
  tools: Map<string, { id: string; name: string; input: JsonObject; done: boolean }>;
  /** Only this turn's main-conversation steps can confirm a completed reply. */
  completionSteps: Map<number, Pick<AntigravityStep, 'type' | 'state'> & { hasText: boolean }>;
  stepError: string;
  titleHint: string;
}

export type AntigravityProcessSpawner = (
  cwd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
) => ChildProcessWithoutNullStreams;

function spawnAntigravityProcess(cwd: string, args: string[], env: NodeJS.ProcessEnv): ChildProcessWithoutNullStreams {
  const command = resolveAgentCli(nativeAgentCliSpec('antigravity'), (message) => log.warn(message));
  if (!command) {
    throw Object.assign(new Error('Antigravity CLI not found. Install Antigravity in Settings → Agents to use it.'), {
      status: 412,
      code: 'AGENT_NOT_INSTALLED',
    });
  }
  log.info(`spawning Antigravity via ${command}`);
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
  /** Subagent conversations verified as belonging to this chat's conversation
   * tree (from `agy`'s stdout stream, subagent tools, hook lineage, or sibling
   * parent transcripts). */
  private subagentConversations = new Set<string>();
  private readonly resumed: boolean;
  private models: AgentModel[] = [];
  private selectedModel: string | undefined;
  private activeModel: string | undefined;

  private proc: ChildProcessWithoutNullStreams | null = null;
  private launchedWith: AntigravityLaunch | null = null;
  private instructionsSent = false;
  private stdoutBuffer = '';
  private stderrTail = '';
  private retirement: Promise<void> = Promise.resolve();

  private busy = false;
  private interruptRequested = false;
  private interruptTimer: ReturnType<typeof setTimeout> | null = null;
  private turn: TurnState | null = null;
  private approvalSequence = 0;
  private turnSequence = 0;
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
  ) {
    super('antigravity', ws, windowId);
    this.accessMode = antigravityAccessMode(access);
    this.conversationId = typeof resume === 'string' && resume.trim() ? resume.trim() : null;
    this.resumed = this.conversationId !== null;
    this.registerSession();
    antigravitySessions.set(this.attributionId, this);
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
    this.publishRememberedModels();
    if (this.conversationId) this.send({ t: 'session-id', id: this.conversationId });
    this.ready = true;
    this.send({ t: 'ready' });
    void this.refreshModels();
  }

  /** Like a Claude session, each chat reads the runtime's current models when
   * it starts. One `agy` read takes 10–20 seconds, so the chat opens on the
   * remembered list and the fresh one replaces it when it lands. */
  private publishRememberedModels(): void {
    this.models = this.catalog.remembered();
    const requested = this.resumed ? undefined : this.requestedModel;
    // A pick the remembered list cannot confirm yet waits for the fresh one.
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
    if (this.closed || models.length === 0) return;
    const changed = JSON.stringify(models) !== JSON.stringify(this.models);
    this.models = models;
    // A process already running on the model keeps it; the next one cannot.
    const withdrawn = !!this.selectedModel && !this.busy && !models.some((model) => model.id === this.selectedModel);
    if (withdrawn) this.selectedModel = undefined;
    if (!changed && !withdrawn) return;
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
          this.approvals.switchToTurbo((entry) => entry.resolve({ decision: 'allow' }));
          break;
        }
        if (mode !== this.accessMode) {
          this.approvals.clearMemory();
          this.denyPendingApprovals('The permission mode changed.');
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
      key: `${Date.now().toString(36)}-${++this.turnSequence}`,
      prompt,
      streamedText: false,
      assistantText: '',
      blocks: [{ kind: 'user', id: `u${Date.now()}`, text: prompt, at: Date.now() }],
      tools: new Map(),
      completionSteps: new Map(),
      stepError: '',
      titleHint,
    };
    this.send({ t: 'turn-start' });
    try {
      const proc = await this.ensureProcess();
      if (this.interruptRequested || this.closed) {
        this.settleTurn(false, 'Stopped.');
        return;
      }
      const text = this.instructionsSent
        ? prompt
        : antigravityPromptWithInstructions(composeAgentRuntimeInstructions(), prompt);
      this.instructionsSent = true;
      agentDiagnosticStage(this.ws, 'runtime_dispatched');
      proc.stdin.write(antigravityUserMessage(text));
    } catch (error) {
      const message = errorMessage(error);
      if (!this.closed) this.sendTurnError(message, error);
      this.settleTurn(true, `Stopped — ${message}`);
    }
  }

  /** The live process when it was launched for the chat's current choices;
   * otherwise a fresh one on the same conversation. */
  private async ensureProcess(): Promise<ChildProcessWithoutNullStreams> {
    const launch: AntigravityLaunch = {
      mode: this.accessMode,
      ...(this.selectedModel ? { model: this.selectedModel } : {}),
      ...(this.effort ? { effort: this.effort } : {}),
    };
    if (this.proc && this.launchedWith && sameLaunch(this.launchedWith, launch)) return this.proc;
    this.retireProcess();
    await this.retirement;
    if (this.closed) throw new Error('Antigravity session closed.');
    const args = antigravityArgs({ ...launch, ...(this.conversationId ? { conversation: this.conversationId } : {}) });
    const proc = this.spawnProcess(this.cwd!, args, {
      STASHBASE_WINDOW_ID: this.windowId,
      // Request attribution for StashBase MCP and the approval hook; never a
      // path-resolution channel.
      STASHBASE_AGENT_SESSION_ID: this.attributionId,
    });
    this.proc = proc;
    this.launchedWith = launch;
    this.instructionsSent = false;
    this.stdoutBuffer = '';
    this.stderrTail = '';
    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    proc.stdout.on('data', (chunk: string) => { if (this.proc === proc) this.onStdout(chunk); });
    proc.stderr.on('data', (chunk: string) => {
      if (this.proc === proc) this.stderrTail = (this.stderrTail + chunk).slice(-8_000);
    });
    proc.stdin.on('error', (error) => log.debug(`Antigravity stdin closed: ${error.message}`));
    proc.once('error', (error) => { if (this.proc === proc) this.onProcessExit(proc, null, error.message); });
    // `close` follows the last stdout data, so a result printed just before
    // exiting is read before the exit is judged.
    proc.once('close', (code) => { if (this.proc === proc) this.onProcessExit(proc, code); });
    return proc;
  }

  private onStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    const lines = this.stdoutBuffer.split(/\r?\n/);
    this.stdoutBuffer = lines.pop() ?? '';
    for (const line of lines) this.onLine(line);
  }

  private onLine(line: string): void {
    const event = parseAntigravityLine(line);
    if (!event) return;
    // `init` names the chat's conversation. A step may come from a subagent's
    // own conversation, so it only fills an id the process has not named.
    if (event.conversationId && (event.kind === 'init' || !this.conversationId)) {
      this.adoptConversation(event.conversationId);
    } else if (event.kind === 'step' && event.conversationId && this.conversationId && event.conversationId !== this.conversationId) {
      this.recordSubagentConversation(event.conversationId);
    }
    if (event.kind === 'init') this.onInit(event.model);
    else if (event.kind === 'step') this.onStep(event);
    else this.onResult(event);
  }

  private adoptConversation(id: string): void {
    if (this.conversationId === id) return;
    if (this.conversationId) this.subagentConversations.clear();
    this.conversationId = id;
    this.send({ t: 'session-id', id });
    const title = nativeSessionTitle(this.turn?.titleHint || this.turn?.prompt || '');
    if (!this.resumed && title) this.send({ t: 'session-title', title });
  }

  private recordSubagentConversation(id: string): void {
    const trimmed = id.trim();
    if (!trimmed || trimmed === this.conversationId || !isSafeConversationId(trimmed)) return;
    if (this.subagentConversations.size >= MAX_SUBAGENT_CONVERSATIONS && !this.subagentConversations.has(trimmed)) return;
    this.subagentConversations.add(trimmed);
  }

  private recordSubagentTool(name: string, parameters: JsonObject, output: string): void {
    const tool = name.toLowerCase();
    if (!SUBAGENT_TOOLS.has(tool)) return;
    if (tool === 'send_message') {
      const recipient = stringValue(parameters.Recipient ?? parameters.recipient);
      if (recipient) this.recordSubagentConversation(recipient);
      return;
    }
    if (tool === 'manage_subagents') {
      const rawIds = parameters.ConversationIds ?? parameters.conversationIds ?? parameters.conversation_ids;
      if (Array.isArray(rawIds)) {
        for (const entry of rawIds) {
          if (typeof entry === 'string') this.recordSubagentConversation(entry);
        }
      }
    }
    for (const id of extractSubagentConversationIds(output)) {
      this.recordSubagentConversation(id);
    }
  }

  private onInit(model: string | undefined): void {
    if (!model) return;
    this.activeModel = model;
    if (!this.selectedModel) rememberAgentDefaultModel('antigravity', model);
    if (this.models.some((entry) => entry.id === model)) {
      this.send({ t: 'models', models: this.models, activeModel: model });
    }
  }

  private onStep(step: AntigravityStep): void {
    const turn = this.turn;
    if (!this.busy || !turn) return;
    if (step.conversationId && step.conversationId === this.conversationId) {
      const previous = turn.completionSteps.get(step.index);
      turn.completionSteps.set(step.index, {
        type: step.type,
        state: step.state,
        hasText: !!step.textDelta.trim() || previous?.hasText === true,
      });
    }
    if (step.type === 'error_message') {
      turn.stepError = step.textDelta || step.tool?.error || turn.stepError;
      return;
    }
    if (step.tool) {
      if (step.state !== 'error' && !step.tool.error) {
        this.recordSubagentTool(step.tool.name, step.state === 'done' ? step.tool.parameters : {}, step.tool.output);
      }
      const subagentConversation = step.conversationId && this.conversationId && step.conversationId !== this.conversationId
        ? step.conversationId
        : undefined;
      const id = toolId(turn, step.index, subagentConversation);
      let tool = turn.tools.get(id);
      if (!tool) {
        this.flushAssistantText();
        const display = antigravityToolDisplay({ name: step.tool.name, args: step.tool.parameters });
        tool = { id, name: display.name, input: display.input, done: false };
        turn.tools.set(id, tool);
        this.send({ t: 'tool', id, name: tool.name, input: tool.input });
      }
      if ((step.state === 'done' || step.state === 'error') && !tool.done) {
        tool.done = true;
        const isError = !!step.tool.error;
        const content = step.tool.output || step.tool.error;
        this.send({ t: 'tool-result', id, content, isError });
        turn.blocks.push({ kind: 'tool', id, name: tool.name, input: tool.input, status: isError ? 'error' : 'done', ...(content ? { result: content } : {}) });
      }
      return;
    }
    if (step.type === 'user_input' || !step.textDelta) return;
    turn.streamedText = true;
    turn.assistantText += step.textDelta;
    this.send({ t: 'text', delta: step.textDelta });
  }

  private onResult(result: AntigravityResult): void {
    const turn = this.turn;
    if (!this.busy || !turn) return;
    if (this.interruptRequested || result.status === 'CANCELED' || result.status === 'INTERRUPTED') {
      // A Stop the reader asked for is a normal end; one they did not ask for
      // still stopped the turn before its answer.
      const requested = this.interruptRequested;
      const reason = result.error || 'Antigravity stopped the turn before it finished.';
      if (!requested) this.sendTurnError(reason);
      this.settleTurn(!requested, requested ? 'Stopped.' : `Stopped — ${reason}`);
      if (requested) this.retireProcess('interrupted');
      return;
    }
    const recoveredInterruption = result.conversationId === this.conversationId
      && this.approvals.size === 0 && isRecoveredStreamInterruption(turn, result);
    if (result.status === 'SUCCESS' || recoveredInterruption) {
      if (recoveredInterruption) {
        this.send({ t: 'notice', message: 'Antigravity reported a stream interruption, but confirmed this reply finished.' });
      }
      if (!turn.streamedText && result.response) {
        turn.streamedText = true;
        turn.assistantText += result.response;
        this.send({ t: 'text', delta: result.response });
      }
      if (result.deniedActions.length) {
        this.send({ t: 'notice', message: `Antigravity did not run: ${result.deniedActions.join(', ')}.` });
      }
      // The CLI can report success for a turn that produced nothing; that
      // turn did not answer the reader.
      if (!turn.streamedText && turn.tools.size === 0) {
        const reason = turn.stepError || 'Antigravity ended the turn without a response. Try sending it again.';
        this.sendTurnError(reason);
        this.settleTurn(true, `Stopped — ${reason}`);
        return;
      }
      this.settleTurn(false);
      return;
    }
    const message = result.error || turn.stepError || antigravityErrorFromStderr(this.stderrTail)
      || `Antigravity ended the turn with status ${result.status}.`;
    this.sendTurnError(message);
    this.settleTurn(true, `Stopped — ${message}`);
  }

  private onProcessExit(proc: ChildProcessWithoutNullStreams, code: number | null, spawnError?: string): void {
    const unterminated = this.stdoutBuffer;
    this.stdoutBuffer = '';
    if (unterminated.trim()) this.onLine(unterminated);
    this.proc = null;
    this.launchedWith = null;
    void retireAgentProcess(proc, 'process_exit').catch(() => {});
    this.denyPendingApprovals('The Antigravity process ended.');
    if (!this.busy || this.closed) return;
    if (this.interruptRequested) {
      this.settleTurn(false, 'Stopped.');
      return;
    }
    const message = spawnError
      || antigravityErrorFromStderr(this.stderrTail)
      || this.turn?.stepError
      || lastLines(this.stderrTail)
      || `Antigravity exited unexpectedly (code ${code ?? 'unknown'}).`;
    this.sendTurnError(message);
    this.settleTurn(true, `Stopped — ${message}`);
  }

  private interrupt(): void {
    if (!this.busy || this.interruptRequested) return;
    this.interruptRequested = true;
    this.denyPendingApprovals('The reader stopped this turn.');
    const proc = this.proc;
    if (!proc) return; // The turn settles once its process start returns.
    try { proc.kill('SIGINT'); } catch { /* already gone */ }
    this.interruptTimer = setTimeout(() => {
      this.interruptTimer = null;
      if (this.busy && this.interruptRequested && this.proc === proc) this.retireProcess('interrupted');
    }, INTERRUPT_GRACE_MS);
    this.interruptTimer.unref?.();
  }

  /** Retire the live process; a turn it was running settles as stopped. */
  private retireProcess(reason: AgentStopReason = 'configuration_changed'): void {
    const proc = this.proc;
    this.proc = null;
    this.launchedWith = null;
    if (!proc) return;
    try { proc.stdin.end(); } catch { /* already closed */ }
    this.retirement = retireAgentProcess(proc, reason).catch(() => {});
    if (this.busy && this.interruptRequested) this.settleTurn(false, 'Stopped.');
  }

  private settleTurn(isError: boolean, notice?: string): void {
    if (!this.busy) return;
    const turn = this.turn;
    this.busy = false;
    this.turn = null;
    this.interruptRequested = false;
    if (this.interruptTimer) { clearTimeout(this.interruptTimer); this.interruptTimer = null; }
    this.denyPendingApprovals('The turn ended.');
    if (turn) {
      if (notice) {
        this.recordStoppedTurn(turn, notice);
      } else {
        this.recordTurn(turn);
      }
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
          // Retain the failed turn at the head of the queue so a subsequent
          // turn retries it in order; appendTurn deduplicates by block id.
          log.warn(`could not record Antigravity turn for ${next.id}:`, error);
          return;
        }
      }
    })().finally(() => {
      this.historyDrain = null;
    });
  }

  // --- Approval gate (PreToolUse hook) ----------------------------------

  /** Decide one tool call Antigravity is about to make. Reads pass, the mode
   * settles what it can, and the rest waits for the reader's answer. */
  async reviewToolCall(payload: unknown, signal: AbortSignal): Promise<AntigravityHookDecision> {
    const observe = (
      decision: Parameters<typeof observeAgentPermission>[1]['decision'],
      permissionMode = this.accessMode,
      operation?: ReturnType<typeof agentToolOperation>,
    ) => observeAgentPermission(this.ws, {
      runtime: 'antigravity',
      decision,
      permission_mode: permissionMode,
      tool_operation: operation,
    });
    if (this.closed) {
      observe('policy_deny');
      return { decision: 'deny', reason: 'This StashBase chat has ended.' };
    }
    if (signal.aborted) {
      observe('card_deny');
      return { decision: 'deny', reason: 'The approval request was withdrawn.' };
    }
    const hook = objectValue(payload);
    const conversation = stringValue(hook.conversationId) || stringValue(hook.conversation_id);
    const [mode, project, turn, rootConversation] = [this.accessMode, this.cwd, this.turn, this.conversationId];
    if (!this.busy || this.interruptRequested || !turn) {
      observe('policy_deny', mode);
      return { decision: 'deny', reason: 'No turn is running in this StashBase chat.' };
    }
    if (conversation && rootConversation && !this.ownsConversationSync(conversation, hook)) {
      if (!await this.ownsConversationFromTranscript(conversation, hook)) {
        observe('policy_deny', mode);
        return { decision: 'deny', reason: 'This action does not belong to the StashBase chat that started Antigravity.' };
      }
      if (signal.aborted) {
        observe('card_deny', mode);
        return { decision: 'deny', reason: 'The approval request was withdrawn.' };
      }
      const upgradedToTurbo = mode === 'auto' && this.accessMode === 'turbo';
      if (this.closed || !this.busy || this.interruptRequested || this.turn !== turn
          || this.cwd !== project || (this.accessMode !== mode && !upgradedToTurbo) || this.conversationId !== rootConversation) {
        observe('policy_deny', mode);
        return { decision: 'deny', reason: 'The StashBase chat changed while checking this action.' };
      }
    }
    const call = objectValue(hook.toolCall ?? hook.tool_call);
    const name = stringValue(call.name);
    if (!name) {
      observe('policy_deny', mode);
      return { decision: 'deny', reason: 'StashBase could not identify this action.' };
    }
    const args = objectValue(call.args ?? call.arguments);
    const display = antigravityToolDisplay({ name, args });
    const operation = agentToolOperation(display.name, display.input);
    const classified = classifyAntigravityTool({ name, args });
    const checkedMode = this.accessMode;
    const assessment = antigravityToolDecision(checkedMode, classified, project);
    const decision = typeof assessment === 'string' ? assessment : await assessment;
    if (signal.aborted) {
      observe('card_deny', checkedMode, operation);
      return { decision: 'deny', reason: 'The approval request was withdrawn.' };
    }
    const upgradedDuringCheck = checkedMode === 'auto' && this.accessMode === 'turbo';
    if (this.closed || !this.busy || this.interruptRequested || this.turn !== turn
        || this.cwd !== project || (this.accessMode !== checkedMode && !upgradedDuringCheck)) {
      observe('policy_deny', checkedMode, operation);
      return { decision: 'deny', reason: 'The StashBase chat changed while checking this action.' };
    }
    if (decision === 'deny') {
      observe('policy_deny', checkedMode, operation);
      return {
        decision: 'deny',
        reason: 'This workspace directory is protected in StashBase and cannot be modified.',
      };
    }
    if (decision === 'allow' || upgradedDuringCheck) {
      observe('local_allow', this.accessMode, operation);
      this.recordSubagentTool(name, args, '');
      return { decision: 'allow' };
    }
    const sessionKey = antigravitySessionApprovalKey(classified, display.name, project);
    if (this.approvals.isAllowed(sessionKey)) {
      observe('local_allow', this.accessMode, operation);
      this.recordSubagentTool(name, args, '');
      return { decision: 'allow' };
    }
    const subagentConversation = conversation && rootConversation && conversation !== rootConversation
      ? conversation
      : undefined;
    const stepIndex = typeof hook.stepIdx === 'number' ? hook.stepIdx : typeof hook.step_idx === 'number' ? hook.step_idx : null;
    const approvalId = `antigravity-${++this.approvalSequence}`;
    const toolUseId = stepIndex !== null && this.turn ? toolId(this.turn, stepIndex, subagentConversation) : approvalId;
    return new Promise<AntigravityHookDecision>((resolve) => {
      let settled = false;
      const finish = (
        result: AntigravityHookDecision,
        observedDecision: Parameters<typeof observeAgentPermission>[1]['decision'] = result.decision === 'allow' ? 'card_allow' : 'card_deny',
      ) => {
        if (settled) return;
        settled = true;
        observe(observedDecision, this.accessMode, operation);
        if (result.decision === 'allow') this.recordSubagentTool(name, args, '');
        resolve(result);
      };
      this.approvals.add(approvalId, {
        toolUseId,
        sessionKey,
        resolve: (result) => finish(result),
      }, {
        signal,
        timeoutMs: APPROVAL_DEADLINE_MS,
        onAbort: () => finish({ decision: 'deny', reason: 'The approval request was withdrawn.' }, 'card_deny'),
        onTimeout: () => finish({ decision: 'deny', reason: 'No one answered the approval request in time.' }, 'review_timeout'),
      });
      if (!this.approvals.has(approvalId)) return;
      observe('card_shown', this.accessMode, operation);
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
    });
  }

  private ownsConversationSync(conversation: string, hook: JsonObject): boolean {
    const root = this.conversationId;
    if (!root || conversation === root || this.subagentConversations.has(conversation)) return true;
    const lineage = [
      stringValue(hook.rootConversationId) || stringValue(hook.root_conversation_id),
      stringValue(hook.parentConversationId) || stringValue(hook.parent_conversation_id),
    ].filter(Boolean);
    if (lineage.some((id) => id === root || this.subagentConversations.has(id))) {
      this.recordSubagentConversation(conversation);
      return true;
    }
    return false;
  }

  private async ownsConversationFromTranscript(conversation: string, hook: JsonObject): Promise<boolean> {
    const root = this.conversationId;
    const transcriptPath = stringValue(hook.transcriptPath) || stringValue(hook.transcript_path);
    if (!root || !transcriptPath) return false;
    const parents = [root, ...this.subagentConversations].slice(0, MAX_TRANSCRIPT_PARENTS);
    for (const parent of parents) {
      const sibling = siblingTranscriptPath(transcriptPath, conversation, parent);
      if (!sibling) continue;
      if (await transcriptReferencesSubagent(sibling, conversation)) {
        this.recordSubagentConversation(conversation);
        return true;
      }
      if (this.subagentConversations.has(conversation)) return true;
    }
    return false;
  }

  private onPermissionReply(msg: { [key: string]: unknown }): void {
    if (msg.allow === true && msg.switchToTurbo === true) {
      this.accessMode = 'turbo';
      this.send({ t: 'access-mode', mode: 'turbo' });
      this.approvals.switchToTurbo((entry) => entry.resolve({ decision: 'allow' }));
      return;
    }
    const id = typeof msg.id === 'string' ? msg.id : '';
    const pending = this.approvals.take(id);
    if (!pending) return;
    if (msg.allow === true) {
      if (msg.scope === 'session') {
        if (!pending.sessionKey) {
          pending.resolve({ decision: 'deny', reason: 'This action does not support that approval scope.' });
          return;
        }
        this.approvals.grant(pending.sessionKey);
      } else if (msg.scope !== undefined) {
        pending.resolve({ decision: 'deny', reason: 'This action does not support that approval scope.' });
        return;
      }
      pending.resolve({ decision: 'allow' });
    } else {
      pending.resolve({ decision: 'deny', reason: 'The reader declined this action.' });
    }
  }

  private denyPendingApprovals(reason: string): void {
    for (const pending of this.approvals.drain()) pending.resolve({ decision: 'deny', reason });
  }

  // --- Events -------------------------------------------------------------

  protected override sendTurnError(message: string, cause?: unknown): void {
    // A model the runtime refuses (an entitlement or catalog change since the
    // list was read) must not fail every later turn: the next one runs on the
    // runtime default, as the picker now says.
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
    this.subagentConversations.clear();
    if (this.interruptTimer) { clearTimeout(this.interruptTimer); this.interruptTimer = null; }
    antigravitySessions.delete(this.attributionId);
    this.onDispose?.(this);
    this.denyPendingApprovals('This StashBase chat has ended.');
    const proc = this.proc;
    this.proc = null;
    if (proc) void retireAgentProcess(proc, termination?.kind === 'scope-removed' ? 'scope_removed' : 'session_closed').catch(() => {});
    this.closeSessionSocket();
  }
}

/** Where a chat's model list comes from: what the runtime listing remembers,
 * and a read of `agy` itself. */
export interface AntigravityCatalogSource {
  remembered(): AgentModel[];
  fresh(): Promise<AgentModel[]>;
}

/** Chats opened within a minute of each other share one `agy` read. */
const CATALOG_REFRESH_MS = 60_000;

const rememberedThenFreshCatalog: AntigravityCatalogSource = {
  remembered: () => recallAgentModels('antigravity')?.models ?? [],
  fresh: async () => (await ensureAgentModelCatalog('antigravity', { maxAgeMs: CATALOG_REFRESH_MS }))?.models ?? [],
};

const sessions = liveSessionSet<AntigravitySession>();
const antigravitySessions = new Map<string, AntigravitySession>();

/** The live Antigravity chat a hook request names by its attribution id. */
export function antigravitySessionForHook(attributionId: string | null | undefined): AntigravitySession | null {
  return typeof attributionId === 'string' ? antigravitySessions.get(attributionId.trim()) ?? null : null;
}

export function attachAntigravityWebSocket(ws: AgentRuntimeSocket, options: AgentConnectionOptions): void {
  const session = new AntigravitySession(
    ws, options.windowId, options.effort, options.resume, options.access, options.model, options.folder,
    (s) => sessions.delete(s),
  );
  sessions.add(session);
  session.begin();
}

/** Kill live Antigravity sessions (optionally for one window). */
export const killActiveAntigravity = sessions.killWindow;

/** Kill the live Antigravity sessions bound to one member folder. */
export const killAntigravitySessionsForFolder = sessions.killFolder;
