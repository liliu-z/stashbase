import { AGENT_SESSION_CLOSE } from '../shared/agent-protocol.ts';
import { agentWriteDiagnosticContext, agentDiagnosticStage, beginAgentDiagnosticTurn, markAgentDiagnosticClosing, reportAgentRuntimeError } from './error-reporting.ts';
/**
 * Structured-agent sidecar. Where `terminal.ts` bridges a raw PTY to an
 * xterm, this bridges the **Claude Agent SDK** to a WebSocket as a
 * stream of structured panel events (text / thinking / tool calls /
 * permission prompts), so the renderer can paint a VSCode-style chat
 * panel instead of a terminal. One session per chat tab. Every session
 * is pinned to its project at connection time. Navigation preserves it;
 * window close, project removal, and app quit retire it.
 *
 * Auth: the SDK reads the same credential store the user's `claude`
 * login populated (Keychain / `~/.claude`), so a Pro/Max subscription
 * works with no API key.
 *
 * Wire protocol (line-delimited JSON over one ws):
 *   client → server:
 *     { t: "prompt", text }
 *     { t: "permission-reply", id, allow, always?, answers? }  // answers = clarifying-question replies
 *     { t: "set-model", model? }                      // next-turn model where supported
 *     { t: "set-mode", mode }                           // switch permission mode live
 *     { t: "interrupt" }
 *     { t: "close" }
 *   server → client:
 *     { t: "ready" }                                   // SDK session up
 *     { t: "session-id", id }                          // SDK session_id (for history/resume)
 *     { t: "turn-start" }                              // prompt accepted
 *     { t: "text", delta }                             // streaming assistant text
 *     { t: "thinking", delta }                         // streaming thinking
 *     { t: "tool", id, name, input }                   // tool call began
 *     { t: "tool-result", id, content, isError }       // its result
 *     { t: "permission", id, toolUseId, name, title, input }  // needs approve/reject
 *     { t: "turn-end", isError }                       // result message
 *     { t: "error", message, failure? }                // failure = classified turn-failure kind
 *     { t: "exit", message? }                          // normal or fatal session end
 */
import { isPathWithinWorkspace, isSensitiveAgentReadPath, isStashbaseWorkspaceEdit } from './agent-file-permissions.ts';
import {
  commandSessionKey,
  externalDirectoryScope,
  SessionApprovalMemory,
  webHostScope,
  type SessionApprovalKey,
} from './agent-approval-memory.ts';
import { isOrdinaryClaudeRead, projectNativeReadGuard, projectNativeWriteGuard } from './agent-native-write-guard.ts';
import { agentBootstrapCoordinator } from './agent-runtime-installer.ts';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { filesystemPath } from './filesystem-path.ts';
import type { AgentRuntimeSocket } from './agent-socket-continuity.ts';
import {
  getSessionInfo,
  query,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
  type PermissionMode,
  type PermissionResult,
  type PermissionUpdate,
  type EffortLevel,
  type SpawnOptions,
  type SpawnedProcess,
} from '@anthropic-ai/claude-agent-sdk';
import { logger, errorMessage } from './log.ts';
import { getCurrentFolder, normalizeWindowId, registeredRootForAbs, runWithWindowId } from './folder.ts';
import { composeAgentRuntimeInstructions } from './agent-runtime-instructions.ts';
import { agentCliEnv, commandDir, resolveAgentCli } from './agent-cli.ts';
import { agentCliLaunch } from './agent-cli-launch.ts';
import { ensureClaudeFolderTrust } from './agent-rules.ts';
import { isAgentAccessMode, resolveSessionBinding, type AgentAccessMode, type AgentSessionTermination } from './agent-contract.ts';
import { rememberAgentDefaultModel, rememberAgentModels } from './agent-model-catalog.ts';
import { claudeCatalog, readClaudeUserSettings } from './claude-model-catalog.ts';
import type { AgentClientEvent, AgentConnectionOptions, AgentModel, AgentServerEvent, AgentSkill } from './agent-contract.ts';
import {
  liveSessionSet,
  registerAttributedAgentSession,
  unregisterAttributedAgentSession,
  type AttributedAgentSession,
} from './agent-session-registry.ts';
import {
  consumeAgentTurnFailure,
  simulatedTurnFailureScript,
  type AgentTurnFailureSimulation,
} from './agent-runtime-paths.ts';
import { agentSessionExitEvent, agentTurnErrorEvent } from './agent-turn-failure.ts';
import { detectViewerFormat } from './format.ts';
import { isSpreadsheetFile } from './spreadsheet-preview.ts';
import { stringifyToolResult } from './claude-history.ts';
import { currentPreparedTextPathAsync } from './conversion-dispatch.ts';

type ClaudeSkillCommand = { name: string; description: string; argumentHint: string };
type ClaudeResultMessage = Extract<SDKMessage, { type: 'result' }>;

export function claudeSkillCatalogEvent(commands: readonly ClaudeSkillCommand[]): Extract<AgentServerEvent, { t: 'skills' }> {
  const skills: AgentSkill[] = commands.filter((command) => Boolean(command.name)).map((command) => ({ id: command.name, label: command.name, ...(command.description ? { description: command.description } : {}), ...(command.argumentHint ? { argumentHint: command.argumentHint } : {}) }));
  return { t: 'skills', skills, state: skills.length ? 'available' : 'empty' };
}

export function claudeSkillPrompt(body: string, skill?: string): string {
  return skill ? `/${skill}${body.trim() ? ` ${body}` : ''}` : body;
}

const log = logger('agent');

function resolveClaudeBinary(): string | null {
  return resolveAgentCli({
    name: 'claude',
    envNames: ['STASHBASE_CLAUDE_BIN', 'CLAUDE_CODE_BIN'],
    logLabel: 'Claude',
  }, (message) => log.warn(message));
}

function missingClaudeMessage(): string {
  return 'Claude CLI not found. Install Claude or set STASHBASE_CLAUDE_BIN to the claude executable.';
}

/** Map the Shared Agent Contract's Access value to the validated StashBase
 * access mode. Keep validation at this adapter boundary so callers cannot turn
 * an arbitrary WebSocket query value into an unsupported native setting. */
export function claudePermissionMode(access?: string): AgentAccessMode {
  return isAgentAccessMode(access) ? access : 'auto';
}

function claudeNativePermissionMode(mode: AgentAccessMode): PermissionMode {
  return mode === 'turbo' ? 'bypassPermissions' : 'auto';
}

/** Map a native SDK permissionMode report back into StashBase's two modes.
 * When Claude falls back from native `auto` to `default` or `acceptEdits`
 * (for example on an account without Anthropic's classifier), StashBase stays
 * in `auto` and applies its own local rules + per-chat memory in `canUseTool`. */
function claudeAccessModeFromNative(nativeMode: string): AgentAccessMode | null {
  if (nativeMode === 'bypassPermissions') return 'turbo';
  if (nativeMode === 'auto' || nativeMode === 'acceptEdits' || nativeMode === 'default') return 'auto';
  return null;
}

function claudeModeLabel(mode: AgentAccessMode): string {
  return { auto: 'Auto', turbo: 'Turbo' }[mode];
}

/** Validate and apply a requested model at the SDK boundary. The caller must
 * still wait for the SDK init event before presenting it as the active model.
 * With nothing requested the runtime is left alone: it starts on the model the
 * user's own Claude settings name, and the SDK's `setModel(undefined)` does
 * not keep that but replaces it with the CLI's built-in default. A resumed
 * session is no exception: the client clears its model when it restores a
 * chat, so a requested model is one the reader chose for this chat. */
export async function selectClaudeModel(
  requested: string | undefined,
  models: AgentModel[],
  setModel: (model: string) => Promise<void>,
): Promise<{ fallback?: string }> {
  if (!requested) return {};
  if (!models.some((entry) => entry.id === requested)) return { fallback: 'That model is no longer available; using the runtime default.' };
  try {
    await setModel(requested);
    return {};
  } catch (err: unknown) {
    return { fallback: 'That model could not be selected; using the runtime default.' };
  }
}

/** A model id without the context-window suffix the CLI's aliases carry
 * (`opus[1m]`) and its reported release names may drop. */
function claudeModelBaseName(id: string): string {
  return id.replace(/\[[^\]]*\]$/, '');
}

/** The catalog entry the runtime's reported model names. The init event
 * carries a resolved release name (`claude-fable-5-1`) where the catalog lists
 * aliases and context variants (`claude-fable-5-1[1m]`), so an exact id wins,
 * then the same name without its suffix; a name the catalog cannot place
 * stays visible under its own id. */
export function claudeActiveModelEvent(models: AgentModel[], reported: string): Extract<AgentServerEvent, { t: 'models' }> {
  const listed =
    models.find((entry) => entry.id === reported) ??
    models.find((entry) => claudeModelBaseName(entry.id) === claudeModelBaseName(reported));
  return {
    t: 'models',
    models: listed ? models : [...models, { id: reported, label: reported }],
    activeModel: listed?.id ?? reported,
  };
}

export function claudeModelCatalogFailureEvent(
  requested: string | undefined,
): Extract<AgentServerEvent, { t: 'models' }> {
  return {
    t: 'models',
    models: [],
    ...(requested
      ? { fallback: 'This Claude runtime cannot verify that model; using the runtime default.' }
      : {}),
  };
}

function spawnClaudeCodeProcess(options: SpawnOptions): SpawnedProcess {
  const command = resolveClaudeBinary() ?? options.command;
  if (command !== options.command) {
    log.info(`spawning Claude via ${command}`);
  }
  const launch = agentCliLaunch(command, options.args);
  return spawn(launch.command, launch.args, {
    cwd: options.cwd,
    env: agentCliEnv(options.env as NodeJS.ProcessEnv, [commandDir(command)]),
    stdio: ['pipe', 'pipe', 'pipe'],
    signal: options.signal,
    windowsVerbatimArguments: launch.windowsVerbatimArguments,
  });
}

const LOW_RISK_TOOLS = new Set([
  'Read', 'Glob', 'Grep', 'LS', 'ToolSearch',
  'ListMcpResourcesTool',
  ...['list_projects', 'list_directory', 'read_file', 'search_project']
    .map((name) => `mcp__stashbase__${name}`),
]);

function needsPrompt(name: string): boolean {
  return !LOW_RISK_TOOLS.has(name);
}

function claudeSessionApprovalKey(
  name: string,
  input: Record<string, unknown>,
  cwd: string | null,
): SessionApprovalKey | null {
  if (name === QUESTION_TOOL || name === 'mcp__stashbase__create_project') {
    return null;
  }
  if (name === 'mcp__stashbase__move_file') {
    return [input.path, input.new_path].every((v) => typeof v === 'string' && isPathWithinWorkspace(v, cwd))
      ? { kind: 'project-moves' } : null;
  }
  if (name === 'mcp__stashbase__delete_file') {
    return typeof input.path === 'string' && isPathWithinWorkspace(input.path, cwd)
      ? { kind: 'project-deletes' } : null;
  }
  if (name === 'Bash') return commandSessionKey(input.command);
  if (name === 'WebFetch') {
    const host = webHostScope(input.url);
    return host ? { kind: 'web-host', host } : null;
  }
  if (['Read', 'Glob', 'Grep', 'LS'].includes(name)) {
    const base = typeof input.cwd === 'string' && input.cwd ? input.cwd : cwd;
    const raw = input.file_path ?? input.path;
    if (typeof raw !== 'string' || !raw.trim()) return null;
    try {
      const abs = base ? filesystemPath.absolute(raw, base) : raw;
      if (isSensitiveAgentReadPath(abs)) return { kind: 'sensitive-read', path: abs };
      const dir = externalDirectoryScope(abs, base, name !== 'Read');
      return dir ? { kind: 'external-read', dir } : null;
    } catch { return null; }
  }
  if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(name)) {
    const raw = input.file_path ?? input.notebook_path ?? input.path;
    if (typeof raw !== 'string' || !raw.trim()) return null;
    const dir = externalDirectoryScope(raw, cwd, false);
    return dir ? { kind: 'external-write', dir } : null;
  }
  return { kind: 'tool', name };
}

/** The SDK's clarifying-question tool: its `canUseTool` round trip is how the
 *  reader's answers reach the model. */
const QUESTION_TOOL = 'AskUserQuestion';

/** Answers ride the allow reply as the question tool's updated input, keyed
 *  by question text the way the SDK reads them. Only that tool takes them;
 *  a reply carrying answers for any other tool runs it on its original input. */
function answeredInput(p: Pending, answers: unknown): Record<string, unknown> {
  if (p.name !== QUESTION_TOOL || !answers || typeof answers !== 'object' || Array.isArray(answers)) {
    return p.input;
  }
  return { ...p.input, answers };
}

type AgentReadableDerivedFormat = 'pdf' | 'docx' | 'xlsx' | 'ods';

function agentReadableDerivedFormat(rel: string): AgentReadableDerivedFormat | null {
  if (isSpreadsheetFile(rel)) return /\.ods$/i.test(rel) ? 'ods' : 'xlsx';
  const format = detectViewerFormat(rel);
  return format === 'pdf' || format === 'docx' ? format : null;
}

function nativeReadPath(input: Record<string, unknown>, cwd: string): string | null {
  const raw = typeof input.file_path === 'string'
    ? input.file_path
    : typeof input.path === 'string'
      ? input.path
      : '';
  if (!raw.trim()) return null;
  try {
    return filesystemPath.absolute(raw.trim(), cwd);
  } catch {
    return null;
  }
}

async function nativeDerivedReadRedirect(
  name: string,
  input: Record<string, unknown>,
  cwd: string,
  alreadyRedirected: Set<string>,
): Promise<PermissionResult | null> {
  if (name !== 'Read') return null;
  const abs = nativeReadPath(input, cwd);
  if (!abs || filesystemPath.relative(cwd, abs) == null) return null;
  const folderRoot = registeredRootForAbs(abs);
  if (!folderRoot) return null;
  const rel = filesystemPath.relative(folderRoot, abs);
  if (!rel) return null;
  const sourceFormat = agentReadableDerivedFormat(rel);
  // A workbook is parsed when read, so it has no prepared file to wait for.
  if (!sourceFormat || (sourceFormat !== 'xlsx' && sourceFormat !== 'ods' && !await currentPreparedTextPathAsync(abs))) return null;
  const key = filesystemPath.identity(abs);
  if (alreadyRedirected.has(key)) return null;
  alreadyRedirected.add(key);
  const textKind = sourceFormat === 'docx'
    ? 'derived HTML'
    : sourceFormat === 'xlsx' || sourceFormat === 'ods'
      ? 'worksheet tables'
      : 'extracted Markdown';
  return {
    behavior: 'deny',
    message: `StashBase has ${textKind} ready for this ${sourceFormat.toUpperCase()}. Use mcp__stashbase__read_file with {"path":"${abs}"} to read that agent-readable text. Use native Read only if you specifically need the original source file.`,
  };
}

/** Minimal pushable async-iterable — the streaming-input channel the SDK
 *  consumes. We `push()` a user message per prompt; the generator the SDK
 *  awaits yields them as they arrive, and stays open (so the session is
 *  long-lived) until `end()`. */
class Pushable<T> implements AsyncIterable<T> {
  private values: T[] = [];
  private resolvers: ((r: IteratorResult<T>) => void)[] = [];
  private done = false;

  push(v: T): void {
    const r = this.resolvers.shift();
    if (r) r({ value: v, done: false });
    else this.values.push(v);
  }

  end(): void {
    this.done = true;
    let r: ((r: IteratorResult<T>) => void) | undefined;
    while ((r = this.resolvers.shift())) r({ value: undefined as never, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        if (this.values.length) return Promise.resolve({ value: this.values.shift() as T, done: false });
        if (this.done) return Promise.resolve({ value: undefined as never, done: true });
        return new Promise((resolve) => this.resolvers.push(resolve));
      },
    };
  }
}

interface Pending {
  resolve: (r: PermissionResult) => void;
  name: string;
  input: Record<string, unknown>;
  suggestions?: PermissionUpdate[];
  sessionKey: SessionApprovalKey | null;
  cleanup?: () => void;
}

/** One live Agent-SDK session bridged to one WebSocket. */
export class AgentSession implements AttributedAgentSession {
  private input = new Pushable<SDKUserMessage>();
  private q: Query | null = null;
  private modeChanges: Promise<void> = Promise.resolve();
  private nativeModeRevision = 0;
  private promptWaitingForMode = false;
  private pending = new Map<string, Pending>();
  private closed = false;
  private turnActive = false;
  private turnGeneration = 0;
  private nativeSessionStateSeen = false;
  private pendingResult: ClaudeResultMessage | null = null;
  private interruptRequested = false;
  private interruptTask: Promise<void> | null = null;
  /** Follow-ups pushed into the running turn, by the uuid Claude reports
   *  them under, until Claude starts reading one. `returned` marks one the
   *  renderer has already been told to send as a turn of its own. */
  private steers = new Map<string, { id: string; returned: boolean }>();
  /** Whether the CLI reports when it reads uuid-tagged input. Older CLIs
   *  read a follow-up without saying so, and one sent next would repeat it. */
  private commandLifecycleSeen = false;
  /** Follow-ups that arrived before the CLI showed it reports idle and when
   *  it reads input; they go in once it has shown both. */
  private earlySteers: Array<{ id: string; body: string }> = [];
  private nativeDerivedReadRedirected = new Set<string>();
  private readonly protectedReadCwds = new Map<string, string>();
  private readonly approvalMemory = new SessionApprovalMemory();
  /** The SDK session_id, captured from the init message. Sent to the
   *  client so the history dropdown can mark this session active. */
  private sessionId: string | null = null;
  /** The folder this session is bound to, captured at start. */
  private cwd: string | null = null;
  private models: AgentModel[] = [];
  /** Whether publishModels has run, so a model picked earlier is held for it
   *  rather than refused against a catalog that is not read yet. */
  private catalogPublished = false;
  private skills = new Set<string>();
  private pumpTask: Promise<void> | null = null;
  private retirementTask: Promise<void> | null = null;

  constructor(
    private ws: AgentRuntimeSocket,
    windowId: string,
    private effort?: EffortLevel,
    private resume?: string,
    private access: AgentAccessMode = 'auto',
    private model?: string,
    private onDispose?: (session: AgentSession, retirement: Promise<void>) => void,
    private queryFactory: typeof query = query,
    private resolveBinary: () => string | null = resolveClaudeBinary,
    private resumeBelongsToFolder: typeof resumeMatchesCwd = resumeMatchesCwd,
    /** Explicit, membership-validated session folder. Undefined with no
     *  follows the window folder before startup. */
    private folder?: string,
  ) {
    this.windowId = normalizeWindowId(windowId);
    registerAttributedAgentSession(this.attributionId, this, this.ws, () => this.access === 'turbo');
    ws.on('message', (raw) => this.onMessage(String(raw)));
    ws.on('close', () => this.dispose());
    ws.on('error', () => this.dispose());
  }

  readonly windowId: string;
  readonly agentId = 'claude' as const;
  /** Private per-session attribution id. Rides the session env
   *  (`STASHBASE_AGENT_SESSION_ID`) → stdio MCP host → request header, so
   *  host-side MCP tools can find the live calling session. */
  readonly attributionId = randomUUID();

  /** The project pinned at startup, or its explicit connection-time folder. */
  boundFolder(): string | null {
    return this.cwd ?? this.folder ?? null;
  }

  diagnosticContext() { return agentWriteDiagnosticContext(this.ws); }

  turnInFlight(): boolean {
    return this.turnActive;
  }

  get isClosed(): boolean { return this.closed; }
  retirement(): Promise<void> {
    return this.retirementTask ?? Promise.resolve();
  }

  begin(beforeNativeStart?: () => Promise<boolean>): void {
    runWithWindowId(this.windowId, () => { void this.start(beforeNativeStart); });
  }

  private async start(beforeNativeStart?: () => Promise<boolean>): Promise<void> {
    if (this.closed) return;
    let cwd: string;
    try { cwd = resolveSessionBinding({ folder: this.folder, currentFolder: getCurrentFolder() }).cwd; }
    catch (error) { this.finish(errorMessage(error), error); return; }
    this.cwd = cwd;
    if (this.closed) return;
    if (this.resume && !(await this.resumeBelongsToFolder(this.resume, cwd))) {
      if (this.closed) return;
      this.finish('That session belongs to a different folder.');
      return;
    }
    if (this.closed) return;
    if (beforeNativeStart) {
      let mayStart = false;
      try { mayStart = await beforeNativeStart(); }
      catch (err: unknown) {
        this.finish(errorMessage(err), err);
        return;
      }
      if (!mayStart || this.closed) return;
      // Legacy clients inherit the window folder at connect time, so a
      // folder switch during ownership handoff invalidates that start.
      // Explicit project scopes are pinned independently of later
      // window navigation and must survive it.
      if (!this.folder) {
        const activeFolder = getCurrentFolder();
        if (!activeFolder || !filesystemPath.equal(activeFolder, cwd)) {
          this.finish('The folder changed before the session started.');
          return;
        }
      }
    }
    const claudeCodeExecutable = this.resolveBinary();
    if (!claudeCodeExecutable) {
      this.finish(missingClaudeMessage());
      return;
    }
    // Pre-accept Claude's folder-trust gate for the session cwd (project
    // sessions run in the folder home — same gate). Without this a NEW
    // folder's headless session hangs at "working" with no visible prompt.
    ensureClaudeFolderTrust(cwd);
    try {
      this.q = this.createNativeQuery(cwd, this.resume, claudeCodeExecutable);
    } catch (err: unknown) {

      this.finish(errorMessage(err), err);
      return;
    }
    if (this.closed) {
      void this.q?.interrupt().catch(() => { /* already disposed */ });
      return;
    }
    await this.publishModels();
    await this.publishSkills();
    this.send({ t: 'ready' });
    this.pumpTask = this.pump(this.q);
  }

  private createNativeQuery(
    cwd: string,
    resume: string | undefined,
    claudeCodeExecutable: string,
  ): Query {
    return this.queryFactory({
        prompt: this.input,
        options: {
          cwd,
          includePartialMessages: true,
          // Apply the shared Access choice when the native session starts.
          // Enable allowDangerouslySkipPermissions so Turbo works at launch
          // and when switching live via setPermissionMode('bypassPermissions').
          permissionMode: claudeNativePermissionMode(this.access),
          allowDangerouslySkipPermissions: true,
          // Preserve Claude's native preset and append the shared app policy.
          systemPrompt: {
            type: 'preset',
            preset: 'claude_code',
            append: composeAgentRuntimeInstructions(),
          },
          // Resuming a past session loads its conversation history so the
          // user can continue it. The transcript itself is rendered from
          // getSessionMessages on the client; `resume` only primes the SDK
          // to append to the same session_id rather than start a new one.
          ...(resume ? { resume } : {}),
          // Thinking depth (low … max). The SDK has no live setter for this
          // (unlike permissionMode), so it's fixed for the session's lifetime
          // — the renderer reconnects to change it. Omit → SDK default ('high').
          ...(this.effort ? { effort: this.effort } : {}),
          // Packaged builds may not include the SDK's optional native binary.
          // Point the SDK at the user's installed CLI before it tries its own
          // optional dependency lookup, then keep a repaired PATH for wrappers
          // that use `/usr/bin/env node`.
          pathToClaudeCodeExecutable: claudeCodeExecutable,
          // Load the user's global config + the folder's project/local
          // settings so the panel sees the same CLAUDE.md, skills, and
          // MCP servers the terminal Claude does (incl. StashBase's project
          // MCP wired into ~/.claude.json). Without this the SDK runs
          // bare — no project context, no MCP.
          settingSources: ['user', 'project', 'local'],
          env: {
            ...agentCliEnv({}, [commandDir(claudeCodeExecutable)]),
            // A result can precede background-agent completion. Ask the CLI
            // for its authoritative idle transition after all continuations.
            CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1',
            // Route this session's MCP tools back to this window's host.
            STASHBASE_WINDOW_ID: this.windowId,
            // Session identity for host-side MCP tools (create_project):
            // request attribution only, never a path-resolution channel.
            STASHBASE_AGENT_SESSION_ID: this.attributionId,
          } as NodeJS.ProcessEnv,
          spawnClaudeCodeProcess,
          // Runs before the permission mode, so Edit and Auto cannot approve
          // a native write that bypasses StashBase's project file tools.
          hooks: { PreToolUse: [
            projectNativeWriteGuard(cwd),
            projectNativeReadGuard(cwd, (id, actualCwd) => this.protectedReadCwds.set(id, actualCwd), () => this.access === 'turbo'),
          ] },
          canUseTool: (name, input, opts) => this.onPermission(name, input, opts),
          stderr: (d: string) => log.debug(d),
        },
      });
  }

  /** Ask the SDK rather than encoding Claude aliases or release names here.
   * Do this before `ready`, so a session cannot race its first prompt ahead
   * of the requested model. A reopened chat (a reconnect, or a thinking change
   * that restarts the runtime) keeps the model the reader chose in it; a
   * restored chat requests none and stays on the runtime's own. */
  private async publishModels(): Promise<void> {
    if (!this.q) return;
    try {
      const available = await this.q.supportedModels();
      // The same reading the runtime listing makes: the CLI's own settings
      // name the default model and effort the handshake leaves unsaid.
      const reading = claudeCatalog(available, readClaudeUserSettings());
      this.models = reading.models;
      rememberAgentModels('claude', this.models);
      if (reading.defaultModel) rememberAgentDefaultModel('claude', reading.defaultModel);
      const selection = await selectClaudeModel(this.model, this.models, (model) => this.q!.setModel(model));
      // A refused choice is not this session's model: the init event then
      // names what the runtime runs, and the memory may learn it as the default.
      if (selection.fallback) this.model = undefined;
      this.send({ t: 'models', models: this.models, ...(selection.fallback ? { fallback: selection.fallback } : {}) });
    } catch (err: unknown) {
      // Catalog discovery is optional runtime capability. The chat remains
      // usable on older CLIs, with their configured default untouched.
      this.send(claudeModelCatalogFailureEvent(this.model));
      log.debug(`could not discover Claude models: ${errorMessage(err)}`);
    } finally {
      this.catalogPublished = true;
    }
  }

  private async publishSkills(): Promise<void> {
    if (!this.q) return;
    try { this.publishSkillCommands(await this.q.supportedCommands()); }
    catch (error) { this.skills.clear(); log.warn('load Claude skills failed:', error); this.send({ t: 'skills', skills: [], state: 'failed', error: errorMessage(error) }); }
  }
  private publishSkillCommands(commands: Array<{ name: string; description: string; argumentHint: string }>): void {
    this.skills = new Set(commands.map((command) => command.name).filter(Boolean));
    this.send(claudeSkillCatalogEvent(commands));
  }

  /** Drain the SDK message stream until it ends or errors. */
  private async pump(query: Query): Promise<void> {
    let failure: string | undefined;
    let cause: unknown;
    try {
      for await (const msg of query) this.onSdkMessage(msg);
      if (!this.closed) failure = 'Claude session ended unexpectedly.';
    } catch (err: unknown) {
      if (!this.closed && query === this.q) {

        cause = err;
        failure = errorMessage(err);
      }
    }
    if (query !== this.q) return;
    this.finish(failure, cause);
  }

  private onSdkMessage(msg: SDKMessage): void {
    // Every SDK message carries the session_id; capture + surface it the
    // first time we see one (the init `system` message) so the history
    // dropdown can mark the live session active and resume targets it.
    const sid = (msg as { session_id?: unknown }).session_id;
    if (!this.sessionId && typeof sid === 'string' && sid) {
      this.sessionId = sid;
      nativeOwnership.register(sid, this);
      this.send({ t: 'session-id', id: sid });
    }
    if (msg.type === 'system' && (msg.subtype === 'init' || msg.subtype === 'status') && msg.permissionMode) {
      this.nativeModeRevision += 1;
      const mapped = claudeAccessModeFromNative(msg.permissionMode);
      if (!mapped) {
        this.finish(`Claude reported unsupported permission mode: ${msg.permissionMode}. Reconnect to choose a supported mode.`);
        return;
      }
      if (mapped !== this.access) {
        this.approvalMemory.clear();
        this.send({ t: 'notice', message: `Claude changed permission mode to ${claudeModeLabel(mapped)}.` });
      }
      this.access = mapped;
      this.send({ t: 'access-mode', mode: this.access });
    }
    if (msg.type === 'system' && msg.subtype === 'init' && msg.model) {
      // With nothing chosen, the model the SDK started is the runtime's own
      // default, which its catalog does not flag.
      const active = claudeActiveModelEvent(this.models, msg.model);
      if (!this.model) rememberAgentDefaultModel('claude', active.activeModel ?? msg.model);
      this.send(active);
    }
    if (msg.type === 'system' && msg.subtype === 'commands_changed') this.publishSkillCommands(msg.commands);
    if (msg.type === 'system' && msg.subtype === 'session_state_changed') {
      this.nativeSessionStateSeen = true;
      // At idle the turn is ending; what it holds goes back instead.
      if (msg.state !== 'idle') this.flushEarlySteers();
      if (msg.state === 'idle' && this.pendingResult) {
        const result = this.pendingResult;
        this.pendingResult = null;
        this.completeClaudeTurn(result);
      }
      return;
    }
    // Not in the SDK's message union, but the CLI reports every queued input
    // that carries a uuid through it.
    const lifecycle = msg as { type: string; command_uuid?: unknown; state?: unknown };
    if (lifecycle.type === 'command_lifecycle') {
      if (typeof lifecycle.command_uuid === 'string' && lifecycle.command_uuid) {
        this.commandLifecycleSeen = true;
        this.flushEarlySteers();
      }
      this.onSteerLifecycle(String(lifecycle.command_uuid ?? ''), String(lifecycle.state ?? ''));
      return;
    }
    if (msg.type === 'system' && msg.subtype === 'api_retry') {
      log.info(`Claude SDK is retrying: attempt ${msg.attempt} of ${msg.max_retries} (delay ${msg.retry_delay_ms}ms)`);
      return;
    }
    switch (msg.type) {
      case 'stream_event': {
        // Partial deltas → typewriter streaming for text + thinking.
        const ev = msg.event as { type: string; delta?: { type: string; text?: string; thinking?: string } };
        if (ev.type === 'content_block_delta' && ev.delta) {
          if (ev.delta.type === 'text_delta' && ev.delta.text) {
            this.send({ t: 'text', delta: ev.delta.text });
          } else if (ev.delta.type === 'thinking_delta' && ev.delta.thinking) {
            this.send({ t: 'thinking', delta: ev.delta.thinking });
          }
        }
        break;
      }
      case 'assistant': {
        // Text/thinking already streamed via stream_event; here we only
        // surface the complete tool_use blocks (which carry the id we
        // match tool-result + permission against).
        const content = (msg.message.content ?? []) as unknown as Array<Record<string, unknown>>;
        for (const block of content) {
          if (block.type === 'tool_use') {
            this.send({
              t: 'tool', id: String(block.id ?? ''), name: String(block.name ?? ''),
              input: (block.input as Record<string, unknown>) ?? {},
            });
          }
        }
        break;
      }
      case 'user': {
        // Tool results come back as a user-role message of tool_result blocks.
        const content = msg.message.content;
        if (Array.isArray(content)) {
          for (const block of content as unknown as Array<Record<string, unknown>>) {
            if (block.type === 'tool_result') {
              this.send({
                t: 'tool-result',
                id: String(block.tool_use_id ?? ''),
                content: stringifyToolResult(block.content),
                isError: block.is_error === true,
              });
            }
          }
        }
        break;
      }
      case 'result': {
        if (!this.turnActive) break;
        // Streaming input stays open across turns. Claude can emit a success
        // result while a subagent still runs, then another for its continuation.
        // CLIs that do not publish session state retain their result boundary.
        if (this.nativeSessionStateSeen) this.pendingResult = msg;
        else this.completeClaudeTurn(msg);
        break;
      }
      default:
        break;
    }
  }

  /** Claude reads a follow-up at its next tool boundary, or runs it right
   *  after the reply when none comes; both stay inside the turn the renderer
   *  shows, since the turn ends only at the CLI's idle. A Stop that lands
   *  first must not let it run on as a turn nobody asked for, so it is
   *  interrupted as it starts and handed back to be sent next instead. */
  private onSteerLifecycle(uuid: string, state: string): void {
    const steer = this.steers.get(uuid);
    if (!steer) return;
    if (state !== 'started' && state !== 'cancelled' && state !== 'completed') return;
    this.steers.delete(uuid);
    const unwanted = steer.returned || this.interruptRequested || !this.turnActive;
    if (state === 'started' && unwanted) {
      void this.q?.interrupt().catch((err: unknown) => {
        log.debug(`Claude follow-up interrupt failed: ${errorMessage(err)}`);
      });
    }
    if (steer.returned) return;
    const taken = state !== 'cancelled' && !unwanted;
    this.send({
      t: 'steer-result',
      id: steer.id,
      ok: taken,
      ...(taken ? {} : { message: 'Claude did not read this before the turn ended.' }),
    });
  }

  /** The turn ended before Claude started reading these: they go next. */
  private returnSteers(): void {
    const message = 'Claude did not read this before the turn ended.';
    for (const steer of this.steers.values()) {
      if (steer.returned) continue;
      steer.returned = true;
      this.send({ t: 'steer-result', id: steer.id, ok: false, message });
    }
    for (const steer of this.earlySteers.splice(0)) {
      this.send({ t: 'steer-result', id: steer.id, ok: false, message });
    }
  }

  /** A follow-up goes in only once the CLI has shown it reports idle and
   *  when it reads input, so Claude's reading it can be confirmed. */
  private canPushSteer(): boolean {
    return this.turnActive && !this.promptWaitingForMode && !this.interruptRequested
      && this.nativeSessionStateSeen && this.commandLifecycleSeen;
  }

  private flushEarlySteers(): void {
    if (!this.canPushSteer()) return;
    for (const steer of this.earlySteers.splice(0)) this.pushSteer(steer.id, steer.body);
  }

  private pushSteer(id: string, body: string): void {
    const uuid = randomUUID();
    this.steers.set(uuid, { id, returned: false });
    this.input.push({
      type: 'user',
      message: { role: 'user', content: body },
      parent_tool_use_id: null,
      priority: 'next',
      uuid,
    } as SDKUserMessage);
  }

  private completeClaudeTurn(msg: ClaudeResultMessage): void {
    const pendingInterrupt = this.interruptTask;
    if (pendingInterrupt) {
      const resultGeneration = this.turnGeneration;
      void pendingInterrupt.then(() => {
        if (!this.closed && this.turnGeneration === resultGeneration) this.onClaudeResult(msg);
      });
    } else {
      this.onClaudeResult(msg);
    }
  }

  private onClaudeResult(msg: ClaudeResultMessage): void {
    // Idle (or result for a CLI without state events) closes one active turn.
    // Ignore duplicate or late terminal messages before they can append another
    // persistent error or settle a queued follow-up twice.
    if (!this.turnActive) return;
    const isError = msg.is_error === true;
    const wasCancelled = this.interruptRequested;
    this.returnSteers();
    this.turnActive = false;
    this.protectedReadCwds.clear();
    this.pendingResult = null;
    this.interruptRequested = false;
    this.interruptTask = null;

    if (isError && !wasCancelled) {
      const errorsField = (msg as { errors?: unknown }).errors;
      const rawErrors = Array.isArray(errorsField)
        ? errorsField.flatMap((entry: unknown) => {
            if (typeof entry !== 'string') return [];
            const trimmed = entry.trim();
            return trimmed ? [trimmed] : [];
          })
        : [];

      const uniqueErrors = Array.from(new Set(rawErrors));
      let finalMessage = '';

      if (uniqueErrors.length > 0) {
        finalMessage = uniqueErrors.join('; ');
        if (finalMessage.length > 2000) {
          finalMessage = finalMessage.slice(0, 2000);
        }
      } else {
        // A signed-out or API-refused run reports `is_error` with NO errors
        // array and a non-error subtype ('success'): the only provider text
        // is the `result` string (e.g. "Not logged in · Please run /login").
        // Surface it so classification can name the real recovery instead of
        // the generic fallback.
        const resultText = typeof (msg as { result?: unknown }).result === 'string'
          ? ((msg as { result: string }).result).trim()
          : '';
        const subtype = msg.subtype;
        if (subtype === 'error_max_turns') {
          finalMessage = 'Claude stopped after reaching the maximum number of turns.';
        } else if (subtype === 'error_max_budget_usd') {
          finalMessage = 'Claude stopped after reaching the configured budget.';
        } else if (subtype === 'error_max_structured_output_retries') {
          finalMessage = 'Claude could not produce the requested structured response.';
        } else if (resultText) {
          finalMessage = resultText.slice(0, 2000);
        } else {
          finalMessage = 'Claude failed before completing the turn.';
        }
      }

      if (finalMessage) {
        this.sendTurnError(finalMessage);
      }
    }

    this.send({ t: 'turn-end', isError: isError && !wasCancelled });
  }

  /** SDK permission callback. Auto-allow reads; round-trip writes/exec to
   *  the client and await the user's approve/reject. */
  private async onPermission(
    name: string,
    input: Record<string, unknown>,
    opts: { signal: AbortSignal; suggestions?: PermissionUpdate[]; toolUseID: string; title?: string },
  ): Promise<PermissionResult> {
    // Use the session's bound folder, not the window's possibly-different
    // current folder — the redirect must reflect the cwd the agent runs in.
    const cwd = this.cwd ?? getCurrentFolder();
    const nativeRead = ['Read', 'Glob', 'Grep', 'LS'].includes(name);
    // A protected relative path was checked by PreToolUse using the tool's
    // cwd. Do not reclassify the same spelling against the project root.
    const protectedCwd = this.protectedReadCwds.get(opts.toolUseID);
    const ordinaryRead = nativeRead && cwd && !protectedCwd ? await isOrdinaryClaudeRead(name, input, cwd) : false;
    if (opts.signal.aborted || this.closed) return { behavior: 'deny', message: 'Interrupted.' };
    if (ordinaryRead && cwd) {
      const redirect = await nativeDerivedReadRedirect(name, input, cwd, this.nativeDerivedReadRedirected);
      if (redirect) return redirect;
    }
    if (opts.signal.aborted || this.closed) return { behavior: 'deny', message: 'Interrupted.' };
    if (name === QUESTION_TOOL) {
      // Clarifying questions stay interactive even in Turbo mode.
    } else if (this.access === 'turbo') {
      return { behavior: 'allow', updatedInput: input };
    } else {
      const projectEdit = name.startsWith('mcp__stashbase__') && isStashbaseWorkspaceEdit({
        input: { server: 'stashbase', tool: name.slice('mcp__stashbase__'.length), arguments: input },
      }, cwd ?? null);
      if ((nativeRead ? ordinaryRead : !needsPrompt(name)) || projectEdit) {
        return { behavior: 'allow', updatedInput: input };
      }
      const sessionKey = claudeSessionApprovalKey(name, protectedCwd ? { ...input, cwd: protectedCwd } : input, cwd ?? null);
      if (this.approvalMemory.isAllowed(sessionKey)) {
        return { behavior: 'allow', updatedInput: input };
      }
      const approvalScopes = (opts.suggestions?.length || sessionKey) ? (['session'] as const) : undefined;
      return new Promise<PermissionResult>((resolve) => {
        const id = randomUUID();
        const onAbort = () => {
          const p = this.pending.get(id);
          if (!p) return;
          p.cleanup?.();
          if (this.pending.delete(id)) resolve({ behavior: 'deny', message: 'Interrupted.' });
        };
        opts.signal.addEventListener('abort', onAbort, { once: true });
        this.pending.set(id, {
          resolve,
          name,
          input,
          suggestions: opts.suggestions,
          sessionKey,
          cleanup: () => opts.signal.removeEventListener('abort', onAbort),
        });
        this.send({
          t: 'permission',
          id,
          toolUseId: opts.toolUseID,
          name,
          title: opts.title ?? null,
          input: protectedCwd ? { ...input, cwd: protectedCwd } : input,
          ...(approvalScopes ? { approvalScopes: [...approvalScopes] } : {}),
        });
      });
    }
    return new Promise<PermissionResult>((resolve) => {
      const id = randomUUID();
      const onAbort = () => {
        const p = this.pending.get(id);
        if (!p) return;
        p.cleanup?.();
        if (this.pending.delete(id)) resolve({ behavior: 'deny', message: 'Interrupted.' });
      };
      opts.signal.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, {
        resolve,
        name,
        input,
        suggestions: opts.suggestions,
        sessionKey: null,
        cleanup: () => opts.signal.removeEventListener('abort', onAbort),
      });
      this.send({ t: 'permission', id, toolUseId: opts.toolUseID, name, title: opts.title ?? null,
        input: protectedCwd ? { ...input, cwd: protectedCwd } : input });
    });
  }

  private enqueuePrompt(body: string, skill?: string): void {
    this.input.push({
      type: 'user',
      message: { role: 'user', content: claudeSkillPrompt(body, skill) },
      parent_tool_use_id: null,
      // A CLI that reports reading this uuid can confirm follow-ups too.
      uuid: randomUUID(),
    } as SDKUserMessage);
  }

  private onMessage(text: string): void {
    let msg: AgentClientEvent;
    try { msg = JSON.parse(text); } catch { return; }
    switch (msg.t) {
      case 'prompt': {
        const body = typeof msg.text === 'string' ? msg.text : '';
        const skill = typeof msg.skill === 'string' ? msg.skill : undefined;
        if (skill && !this.skills.has(skill)) { this.send({ t: 'error', message: 'That skill is no longer available. Type / to choose another.' }); return; }
        if (!body.trim() && !skill) return;
        // The renderer queues follow-ups and sends them only after the active
        // terminal event. Refuse an out-of-contract concurrent prompt rather
        // than letting one SDK result settle the wrong turn.
        if (this.turnActive) return;
        beginAgentDiagnosticTurn(this.ws, msg.telemetryTurnId, { ...(this.model ? { model: this.model } : {}), ...(this.sessionId ? { native_session_id: this.sessionId } : {}) });
        {
          const simulated = consumeAgentTurnFailure();
          if (simulated) { this.playSimulatedTurnFailure(simulated); break; }
        }
        this.turnActive = true;
        this.pendingResult = null;
        this.turnGeneration += 1;
        this.interruptRequested = false;
        this.send({ t: 'turn-start' });
        // A prompt sent immediately after a mode pick must not start under
        // the previous native policy while setPermissionMode is unresolved.
        this.promptWaitingForMode = true;
        const generation = this.turnGeneration;
        void this.modeChanges.then(() => {
          if (this.closed || !this.turnActive || generation !== this.turnGeneration) return;
          this.promptWaitingForMode = false;
          agentDiagnosticStage(this.ws, 'runtime_dispatched');
          this.enqueuePrompt(body, skill);
          this.flushEarlySteers();
        });
        break;
      }
      case 'refresh-skills': void this.publishSkills(); break;
      case 'steer': {
        const id = typeof msg.id === 'string' ? msg.id : '';
        const body = typeof msg.text === 'string' ? msg.text : '';
        if (!id || !body.trim()) return;
        if (!this.turnActive || this.interruptRequested) {
          this.send({ t: 'steer-result', id, ok: false, message: 'Claude is not running a turn that can take this.' });
          return;
        }
        // Without the CLI's idle event a follow-up Claude runs after the
        // reply would settle as a turn of its own, out of the renderer's view;
        // without its read reports one Claude read would be sent again. It
        // waits for both, and goes back at the turn's end if they never come.
        if (this.canPushSteer()) this.pushSteer(id, body);
        else this.earlySteers.push({ id, body });
        break;
      }
      case 'permission-reply': {
        const id = typeof msg.id === 'string' ? msg.id : '';
        const p = this.pending.get(id);
        if (msg.allow && msg.switchToTurbo && p?.name !== QUESTION_TOOL) {
          const previousAccess = this.access;
          if (this.access !== 'turbo') {
            this.access = 'turbo';
            this.approvalMemory.clear();
          }
          this.send({ t: 'access-mode', mode: 'turbo' });
          for (const [pendingId, entry] of [...this.pending.entries()]) {
            if (entry.name === QUESTION_TOOL) continue;
            this.pending.delete(pendingId);
            entry.cleanup?.();
            entry.resolve({ behavior: 'allow', updatedInput: entry.input });
          }
          if (this.q && previousAccess !== 'turbo') {
            this.modeChanges = this.modeChanges.then(() => this.applyMidTurnTurbo(previousAccess));
          }
          break;
        }
        if (!p) return;
        this.pending.delete(id);
        p.cleanup?.();
        if (msg.allow) {
          const remember = msg.always === true || msg.scope === 'session' || msg.scope === 'always';
          if (remember && p.sessionKey) this.approvalMemory.grant(p.sessionKey);
          p.resolve({
            behavior: 'allow',
            updatedInput: answeredInput(p, msg.answers),
            ...(remember && p.suggestions ? { updatedPermissions: p.suggestions } : {}),
          });
        } else {
          p.resolve({ behavior: 'deny', message: 'User rejected this action.' });
        }
        break;
      }
      case 'set-mode': {
        if (isAgentAccessMode(msg.mode)) {
          if (this.turnActive) {
            this.send({ t: 'access-mode', mode: this.access });
            break;
          }
          const mode = msg.mode;
          if (!this.q) {
            this.access = mode;
          } else {
            this.modeChanges = this.modeChanges.then(() => this.changePermissionMode(mode));
          }
        }
        break;
      }
      case 'set-model': {
        // A new model applies from the next turn, in a fresh or a resumed
        // session alike; a running turn keeps the model it started on.
        if (this.turnActive) break;
        const requested = typeof msg.model === 'string' && msg.model ? msg.model : undefined;
        // A pick made while the runtime is still starting waits for
        // publishModels, which applies it against the catalog before `ready`.
        // Refusing it against a catalog not read yet would drop the choice.
        if (!this.q || !this.catalogPublished) {
          this.model = requested;
          break;
        }
        void selectClaudeModel(requested, this.models, (model) => this.q!.setModel(model))
          .then(({ fallback }) => {
            if (this.closed) return;
            if (fallback) {
              this.send({
                t: 'models',
                models: this.models,
                fallback,
              });
              return;
            }
            this.model = requested;
            this.send({
              t: 'models',
              models: this.models,
              ...(requested ? { activeModel: requested } : {}),
            });
          });
        break;
      }
      case 'interrupt': {
        if (!this.turnActive || !this.q || this.interruptRequested) break;
        if (this.promptWaitingForMode) {
          this.promptWaitingForMode = false;
          this.returnSteers();
          this.turnActive = false;
          this.send({ t: 'turn-end', isError: false });
          break;
        }
        const interruptedGeneration = this.turnGeneration;
        let nativeInterrupt: Promise<void>;
        try {
          nativeInterrupt = this.q.interrupt();
        } catch (err: unknown) {
          log.debug(`Claude interrupt request failed: ${errorMessage(err)}`);
          break;
        }
        this.interruptRequested = true;
        const trackedInterrupt = nativeInterrupt.then(
          () => {
            if (this.interruptTask === trackedInterrupt) this.interruptTask = null;
          },
          (err: unknown) => {
            // A rejected native interrupt did not cancel the turn. Clear only
            // the matching active generation so a late rejection cannot alter
            // a later prompt's cancellation state.
            if (this.interruptTask === trackedInterrupt) this.interruptTask = null;
            if (this.turnActive && this.turnGeneration === interruptedGeneration) {
              this.interruptRequested = false;
            }
            log.debug(`Claude interrupt request failed: ${errorMessage(err)}`);
          },
        );
        this.interruptTask = trackedInterrupt;
        break;
      }
      case 'close':
        this.dispose();
        break;
    }
  }

  private async changePermissionMode(mode: AgentAccessMode): Promise<void> {
    const query = this.q;
    if (this.closed || !query) return;
    const revision = this.nativeModeRevision;
    const nativeTarget = claudeNativePermissionMode(mode);
    try {
      try {
        await query.setPermissionMode(nativeTarget);
      } catch (err: unknown) {
        if (mode !== 'auto') throw err;
        // Older CLIs or accounts without Anthropic's native `auto` classifier
        // fall back to `acceptEdits` while StashBase enforces Auto rules locally.
        await query.setPermissionMode('acceptEdits');
      }
      if (this.closed || query !== this.q) return;
      // A status event may report a native fallback while the request was
      // pending. That native report takes precedence over our requested mode.
      if (revision === this.nativeModeRevision) {
        if (mode !== this.access) this.approvalMemory.clear();
        this.access = mode;
      }
    } catch (err: unknown) {
      if (this.closed || query !== this.q) return;
      this.send({
        t: 'notice',
        message: `Claude could not switch to ${claudeModeLabel(mode)}. Still using ${claudeModeLabel(this.access)}. ${errorMessage(err)}`,
      });
      if (this.promptWaitingForMode) {
        this.promptWaitingForMode = false;
        this.returnSteers();
        this.turnActive = false;
        this.sendTurnError('The request was not sent because the permission mode could not change. Check the current mode before retrying.');
        this.send({ t: 'turn-end', isError: true });
      }
    }
    this.send({ t: 'access-mode', mode: this.access });
  }

  private async applyMidTurnTurbo(fallbackMode: AgentAccessMode): Promise<void> {
    const query = this.q;
    if (this.closed || !query || this.access !== 'turbo') return;
    const revision = this.nativeModeRevision;
    try {
      await query.setPermissionMode('bypassPermissions');
      if (this.closed || query !== this.q) return;
      if (revision === this.nativeModeRevision) this.access = 'turbo';
    } catch (err: unknown) {
      if (this.closed || query !== this.q) return;
      this.access = fallbackMode;
      this.send({
        t: 'notice',
        message: `Claude could not switch to Turbo. Still using ${claudeModeLabel(fallbackMode)}. ${errorMessage(err)}`,
      });
      this.send({ t: 'access-mode', mode: this.access });
    }
  }

  private send(obj: AgentServerEvent, cause?: unknown): void {
    reportAgentRuntimeError('claude', obj, this.ws, cause);
    if (this.ws.readyState !== 1 /* OPEN */) return;
    try { this.ws.send(JSON.stringify(obj)); } catch { /* ws gone */ }
  }

  /** Turn-scoped runtime errors carry their classified failure kind so the
   * renderer can offer the matching recovery without parsing the message. */
  private sendTurnError(message: string, cause?: unknown): void {
    const event = agentTurnErrorEvent(message);
    agentBootstrapCoordinator.noteSessionFailure('claude', event);
    this.send(event, cause);
  }

  /** Development-only: play the armed turn-failure script through the normal
   * event path so the renderer exercises the real turn lifecycle. The prompt
   * never reaches the native runtime. */
  private playSimulatedTurnFailure(kind: Exclude<AgentTurnFailureSimulation, 'none'>): void {
    const script = simulatedTurnFailureScript(kind);
    if (script.fatal) {
      this.finish(script.message);
      return;
    }
    this.turnActive = true;
    this.turnGeneration += 1;
    this.interruptRequested = false;
    this.send({ t: 'turn-start' });
    this.turnActive = false;
    this.sendTurnError(script.message);
    this.send({ t: 'turn-end', isError: true });
  }

  private finish(message?: string, cause?: unknown): void {
    if (this.closed) return;
    const event = agentSessionExitEvent(message);
    agentBootstrapCoordinator.noteSessionFailure('claude', event);
    this.send(event, cause);
    this.dispose();
  }

  dispose(termination?: AgentSessionTermination): void {
    if (this.closed) return;
    markAgentDiagnosticClosing(this.ws, termination?.kind === 'scope-removed' ? 'scope_removed' : 'session_disposed');
    if (termination?.kind === 'scope-removed') {
      this.send({ t: 'exit', reason: 'scope-removed', folder: termination.folder });
    }
    this.closed = true;
    unregisterAttributedAgentSession(this.attributionId);
    // Closing input prevents another prompt from entering this query. The
    // retirement task then waits beyond interrupt acknowledgement until the
    // SDK iterator/query has actually finished its process cleanup.
    this.input.end();
    this.retirementTask = this.retireNativeQuery();
    this.onDispose?.(this, this.retirementTask);
    // Resolve any dangling permission prompts so the SDK loop unwinds.
    for (const [, p] of this.pending) {
      p.cleanup?.();
      p.resolve({ behavior: 'deny', message: 'Session closed.' });
    }
    this.pending.clear();
    try { this.ws.close(AGENT_SESSION_CLOSE.code, AGENT_SESSION_CLOSE.reason); } catch { /* already closed */ }
  }

  private async retireNativeQuery(): Promise<void> {
    const query = this.q;
    if (!query) return;
    try { await query.interrupt(); } catch { /* continue through cleanup */ }
    if (this.pumpTask) {
      await this.pumpTask.catch(() => { /* pump already reported the cause */ });
    } else {
      // Disposal can race startup before pump begins. AsyncGenerator.return()
      // waits for the SDK query's generator-finally/process cleanup.
      try { await query.return(undefined); } catch { /* already gone */ }
    }
  }
}

export async function resumeMatchesCwd(sessionId: string, cwd: string): Promise<boolean> {
  try {
    const info = await getSessionInfo(sessionId);
    return sessionInfoMatchesCwd(info, cwd);
  } catch {
    return false;
  }
}

export function sessionInfoMatchesCwd(info: { cwd?: unknown } | null | undefined, cwd: string): boolean {
  return !!(info
    && typeof info.cwd === 'string'
    && info.cwd.trim()
    && filesystemPath.equal(info.cwd, cwd));
}

/** Live agent sessions — one per structured chat tab. Each is pinned to a
 *  member folder; a window-folder switch leaves them running. */
const sessions = liveSessionSet<AgentSession>();

/** Serializes ownership of one persisted Claude transcript. After folder
 * validation, active ownership is registered before a resumed query starts so
 * a reconnect cannot race ahead of the old WebSocket close event. */
export class ClaudeNativeSessionOwnership {
  private active = new Map<string, AgentSession>();
  private ownedIds = new Map<AgentSession, Set<string>>();
  private tails = new Map<string, Promise<void>>();

  register(id: string, session: AgentSession): void {
    if (!this.active.has(id)) this.claim(id, session);
  }

  async acquire(id: string, session: AgentSession): Promise<boolean> {
    const previousTail = this.tails.get(id) ?? Promise.resolve();
    let release!: () => void;
    const tail = new Promise<void>((resolve) => { release = resolve; });
    const queued = previousTail.then(() => tail);
    this.tails.set(id, queued);
    await previousTail;
    try {
      if (session.isClosed) return false;
      const previous = this.active.get(id);
      if (previous && previous !== session) {
        previous.dispose();
        await previous.retirement();
      }
      if (session.isClosed) return false;
      this.claim(id, session);
      return true;
    } finally {
      release();
      if (this.tails.get(id) === queued) this.tails.delete(id);
    }
  }

  release(session: AgentSession): void {
    const ids = this.ownedIds.get(session);
    if (!ids) return;
    for (const id of ids) {
      if (this.active.get(id) === session) this.active.delete(id);
    }
    this.ownedIds.delete(session);
  }

  private claim(id: string, session: AgentSession): void {
    const previous = this.active.get(id);
    if (previous === session) return;
    if (previous) {
      const previousIds = this.ownedIds.get(previous);
      previousIds?.delete(id);
      if (previousIds?.size === 0) this.ownedIds.delete(previous);
    }
    this.active.set(id, session);
    const ids = this.ownedIds.get(session) ?? new Set<string>();
    ids.add(id);
    this.ownedIds.set(session, ids);
  }
}

const nativeOwnership = new ClaudeNativeSessionOwnership();

export function attachAgentWebSocket(ws: AgentRuntimeSocket, options: AgentConnectionOptions): void {
  const { windowId, resume } = options;
  const session = new AgentSession(
    ws,
    windowId,
    options.effort as EffortLevel | undefined,
    resume,
    claudePermissionMode(options.access),
    options.model,
    (s, retirement) => {
      sessions.delete(s);
      void retirement.finally(() => nativeOwnership.release(s));
    },
    undefined,
    undefined,
    undefined,
    options.folder,
  );
  sessions.add(session);
  if (resume) session.begin(() => nativeOwnership.acquire(resume, session));
  else session.begin();
}

/** Kill every live agent session (optionally for one window). Called on
 *  window close / retire and app shutdown. */
export const killActiveAgent = sessions.killWindow;

/** Kill the live agent sessions bound to one member folder, across all
 *  windows, so a removed folder cannot keep running sessions. */
export const killAgentSessionsForFolder = sessions.killFolder;
