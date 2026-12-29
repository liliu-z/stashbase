import { spawn } from 'node:child_process';
import path from 'node:path';
import {
  getSessionInfo,
  type PermissionMode,
  type PermissionResult,
  type PermissionUpdate,
  type SpawnOptions,
  type SpawnedProcess,
} from '@anthropic-ai/claude-agent-sdk';
import {
  commandSessionKey,
  fileReadSessionKey,
  fileWriteSessionKey,
  stashbaseToolSessionKey,
  webHostScope,
  type SessionApprovalKey,
} from './agent-approval-memory.ts';
import { agentCliEnv, commandDir, resolveAgentCli } from './agent-cli.ts';
import { agentCliLaunch } from './agent-cli-launch.ts';
import {
  isAgentAccessMode,
  isAgentQuestionToolCall,
  type AgentAccessMode,
  type AgentModel,
  type AgentServerEvent,
  type AgentSkill,
} from './agent-contract.ts';
import { hasPreparedTextForNativeRead } from './project-file-reader.ts';
import { filesystemPath } from './filesystem-path.ts';
import { registeredRootForAbs } from './folder.ts';
import { detectViewerFormat, isOnDemandDerivedSource } from './format.ts';
import { logger } from './log.ts';
import { nativeAgentCliSpec } from './native-agents.ts';
import { isSpreadsheetFile } from './spreadsheet-preview.ts';
import { resolveUploadedAttachmentForFolder } from './transient-attachments.ts';

const log = logger('agent');

export type ClaudeSkillCommand = { name: string; description: string; argumentHint: string };

/** The SDK's clarifying-question tool: its `canUseTool` round trip is how the
 *  reader's answers reach the model. */
const QUESTION_TOOL = 'AskUserQuestion';

export interface ClaudePendingApproval {
  resolve: (r: PermissionResult, decision?: 'card_allow' | 'card_allow_session' | 'card_switch_turbo' | 'card_deny' | 'card_cancelled') => void;
  name: string;
  input: Record<string, unknown>;
  suggestions?: PermissionUpdate[];
  sessionKey: SessionApprovalKey | null;
}

export function claudeSkillCatalogEvent(commands: readonly ClaudeSkillCommand[]): Extract<AgentServerEvent, { t: 'skills' }> {
  const skills: AgentSkill[] = commands
    .filter((command) => Boolean(command.name))
    .map((command) => ({
      id: command.name,
      label: command.name,
      ...(command.description ? { description: command.description } : {}),
      ...(command.argumentHint ? { argumentHint: command.argumentHint } : {}),
    }));
  return { t: 'skills', skills, state: skills.length ? 'available' : 'empty' };
}

export function claudeSkillPrompt(body: string, skill?: string): string {
  return skill ? `/${skill}${body.trim() ? ` ${body}` : ''}` : body;
}

export function resolveClaudeBinary(): string | null {
  return resolveAgentCli(nativeAgentCliSpec('claude'), (message) => log.warn(message));
}

export function missingClaudeMessage(): string {
  return 'Claude CLI not found. Install Claude or set STASHBASE_CLAUDE_BIN to the claude executable.';
}

/** Map the Shared Agent Contract's Access value to the validated StashBase
 * access mode. Keep validation at this adapter boundary so callers cannot turn
 * an arbitrary WebSocket query value into an unsupported native setting. */
export function claudePermissionMode(access?: string): AgentAccessMode {
  return isAgentAccessMode(access) ? access : 'auto';
}

/** Map StashBase's two modes to Claude SDK native permission modes.
 * Auto uses `acceptEdits` rather than Claude's native `auto` classifier so
 * third-party/local models never hit `[auto_mode_unchecked]` denials and all
 * MCP, shell, external-write, and sensitive-read checks flow through
 * StashBase's own `PreToolUse` guards and `canUseTool` Auto policy. */
export function claudeNativePermissionMode(mode: AgentAccessMode): PermissionMode {
  return mode === 'turbo' ? 'bypassPermissions' : 'acceptEdits';
}

/** Map a native SDK permissionMode report back into StashBase's two modes.
 * Known interactive/restricted modes (`auto`, `acceptEdits`, `default`, `plan`,
 * `dontAsk`) and any future unrecognized mode degrade conservatively to `auto`
 * so a CLI upgrade never terminates an active chat. */
export function claudeAccessModeFromNative(nativeMode: string): AgentAccessMode {
  if (nativeMode === 'bypassPermissions') return 'turbo';
  if (nativeMode !== 'auto' && nativeMode !== 'acceptEdits' && nativeMode !== 'default'
      && nativeMode !== 'plan' && nativeMode !== 'dontAsk') {
    log.warn(`Claude reported unrecognized permissionMode "${nativeMode}"; degrading to Auto.`);
  }
  return 'auto';
}

export function claudeModeLabel(mode: AgentAccessMode): string {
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
  if (!models.some((entry) => entry.id === requested)) {
    return { fallback: 'That model is no longer available; using the runtime default.' };
  }
  try {
    await setModel(requested);
    return {};
  } catch {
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

export function spawnClaudeCodeProcess(options: SpawnOptions): SpawnedProcess {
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
  'Read', 'Glob', 'Grep', 'LS', 'ToolSearch', 'WebSearch',
  'ListMcpResourcesTool',
  ...['list_projects', 'list_directory', 'read_file', 'search_project']
    .map((name) => `mcp__stashbase__${name}`),
]);

export function needsPrompt(name: string): boolean {
  return !LOW_RISK_TOOLS.has(name);
}

export function isClaudeShellTool(name: string): boolean {
  return name === 'Bash' || name === 'PowerShell';
}

export function isClaudeQuestionTool(name: string, input: Record<string, unknown>): boolean {
  return name === QUESTION_TOOL || isAgentQuestionToolCall(name, input);
}

export function claudeSessionApprovalKey(
  name: string,
  input: Record<string, unknown>,
  cwd: string | null,
): SessionApprovalKey | null {
  if (isClaudeQuestionTool(name, input)) return null;
  if (name.startsWith('mcp__stashbase__')) {
    const stashbaseKey = stashbaseToolSessionKey(name.slice('mcp__stashbase__'.length), input, cwd);
    if (stashbaseKey !== undefined) return stashbaseKey;
  }
  if (isClaudeShellTool(name)) return commandSessionKey(input.command);
  if (name === 'WebFetch') {
    const host = webHostScope(input.url);
    return host ? { kind: 'web-host', host } : null;
  }
  if (['Read', 'Glob', 'Grep', 'LS'].includes(name)) {
    const base = typeof input.cwd === 'string' && input.cwd ? input.cwd : cwd;
    return fileReadSessionKey(input.file_path ?? input.path, base, name !== 'Read');
  }
  if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(name)) {
    return fileWriteSessionKey(input.file_path ?? input.notebook_path ?? input.path, cwd);
  }
  return { kind: 'tool', name };
}

/** Answers ride the allow reply as the question tool's updated input, keyed
 *  by question text the way the SDK reads them. Only that tool takes them;
 *  a reply carrying answers for any other tool runs it on its original input. */
export function answeredInput(p: ClaudePendingApproval, answers: unknown): Record<string, unknown> {
  if (!isClaudeQuestionTool(p.name, p.input) || !answers || typeof answers !== 'object' || Array.isArray(answers)) {
    return p.input;
  }
  return { ...p.input, answers };
}

type AgentReadableDerivedFormat = 'pdf' | 'docx' | 'pptx' | 'xlsx' | 'ods' | 'audio';

function agentReadableDerivedFormat(rel: string): AgentReadableDerivedFormat | null {
  if (isSpreadsheetFile(rel)) return /\.ods$/i.test(rel) ? 'ods' : 'xlsx';
  if (isOnDemandDerivedSource(rel)) return 'audio';
  const format = detectViewerFormat(rel);
  return format === 'pdf' || format === 'docx' || format === 'pptx' ? format : null;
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

export async function nativeDerivedReadRedirect(
  name: string,
  input: Record<string, unknown>,
  cwd: string,
  alreadyRedirected: Set<string>,
): Promise<PermissionResult | null> {
  if (name !== 'Read') return null;
  const abs = nativeReadPath(input, cwd);
  if (!abs) return null;
  const transient = resolveUploadedAttachmentForFolder(abs, cwd);
  if (transient) {
    const sourceFormat = agentReadableDerivedFormat(path.basename(transient.safePath));
    if (!sourceFormat || sourceFormat === 'pdf' || sourceFormat === 'audio') return null;
    const key = filesystemPath.identity(transient.safePath);
    if (alreadyRedirected.has(key)) return null;
    alreadyRedirected.add(key);
    const textKind = sourceFormat === 'xlsx' || sourceFormat === 'ods'
      ? 'worksheet tables'
      : 'extracted Markdown';
    return {
      behavior: 'deny',
      message: `StashBase has ${textKind} ready for this ${sourceFormat.toUpperCase()}. Use mcp__stashbase__read_file with {"path":"${abs}"} to read that agent-readable text. If read_file cannot read it or you specifically need the original source file, call native Read again.`,
    };
  }
  if (filesystemPath.relative(cwd, abs) == null) return null;
  const folderRoot = registeredRootForAbs(abs);
  if (!folderRoot) return null;
  const rel = filesystemPath.relative(folderRoot, abs);
  if (!rel) return null;
  const sourceFormat = agentReadableDerivedFormat(rel);
  if (!sourceFormat) return null;
  // Workbooks and PPTX presentations are parsed on demand, so they have no prepared file to wait for.
  // On-demand audio transcripts are only redirected when already transcribed.
  if (
    sourceFormat !== 'xlsx'
    && sourceFormat !== 'ods'
    && sourceFormat !== 'pptx'
    && !await hasPreparedTextForNativeRead({
      sourceAbs: abs,
      folderRoot,
      folderRel: rel,
      sourceFormat,
      runtime: 'claude',
    })
  ) {
    return null;
  }
  const key = filesystemPath.identity(abs);
  if (alreadyRedirected.has(key)) return null;
  alreadyRedirected.add(key);
  const textKind = sourceFormat === 'xlsx' || sourceFormat === 'ods'
    ? 'worksheet tables'
    : sourceFormat === 'audio'
      ? 'a timestamped transcript'
      : 'extracted Markdown';
  const sourceLabel = sourceFormat === 'audio' ? 'recording' : sourceFormat.toUpperCase();
  return {
    behavior: 'deny',
    message: `StashBase has ${textKind} ready for this ${sourceLabel}. Use mcp__stashbase__read_file with {"path":"${abs}"} to read that agent-readable text. If read_file cannot read it or you specifically need the original source file, call native Read again.`,
  };
}

/** Minimal pushable async-iterable — the streaming-input channel the SDK
 *  consumes. We `push()` a user message per prompt; the generator the SDK
 *  awaits yields them as they arrive, and stays open (so the session is
 *  long-lived) until `end()`. */
export class Pushable<T> implements AsyncIterable<T> {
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

export type ResumeCwdCheck = 'match' | 'mismatch' | 'not-found' | 'unverifiable';

export function classifySessionInfoCwd(
  info: { cwd?: unknown } | null | undefined,
  cwd: string,
): ResumeCwdCheck {
  if (!info) return 'not-found';
  if (typeof info.cwd !== 'string' || !info.cwd.trim()) return 'unverifiable';
  return filesystemPath.equal(info.cwd, cwd) ? 'match' : 'mismatch';
}

export async function checkResumeCwd(sessionId: string, cwd: string): Promise<ResumeCwdCheck> {
  try {
    const info = await getSessionInfo(sessionId);
    return classifySessionInfoCwd(info, cwd);
  } catch {
    return 'unverifiable';
  }
}

export function sessionInfoMatchesCwd(info: { cwd?: unknown } | null | undefined, cwd: string): boolean {
  return classifySessionInfoCwd(info, cwd) === 'match';
}

const MAX_UNPERSISTED_CLAUDE_SESSIONS = 128;

/** Tracks fresh Claude session IDs emitted by `system/init` before any prompt
 *  persists a transcript to disk, scoped to their bound folder. */
export class UnpersistedClaudeSessions {
  private entries = new Map<string, string>();

  remember(sessionId: string, cwd: string): void {
    if (this.entries.has(sessionId)) this.entries.delete(sessionId);
    this.entries.set(sessionId, cwd);
    while (this.entries.size > MAX_UNPERSISTED_CLAUDE_SESSIONS) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  forget(sessionId: string): void {
    this.entries.delete(sessionId);
  }

  claim(sessionId: string, cwd: string): 'match' | 'mismatch' | 'absent' {
    const recorded = this.entries.get(sessionId);
    if (recorded === undefined) return 'absent';
    if (!filesystemPath.equal(recorded, cwd)) return 'mismatch';
    this.entries.delete(sessionId);
    return 'match';
  }
}

export interface OwnedClaudeSession {
  readonly isClosed: boolean;
  dispose(): void;
  retirement(): Promise<void>;
}

/** Serializes ownership of one persisted Claude transcript. After folder
 * validation, active ownership is registered before a resumed query starts so
 * a reconnect cannot race ahead of the old WebSocket close event. */
export class ClaudeNativeSessionOwnership<S extends OwnedClaudeSession = OwnedClaudeSession> {
  private active = new Map<string, S>();
  private ownedIds = new Map<S, Set<string>>();
  private tails = new Map<string, Promise<void>>();

  register(id: string, session: S): void {
    if (!this.active.has(id)) this.claim(id, session);
  }

  async acquire(id: string, session: S): Promise<boolean> {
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

  release(session: S): void {
    const ids = this.ownedIds.get(session);
    if (!ids) return;
    for (const id of ids) {
      if (this.active.get(id) === session) this.active.delete(id);
    }
    this.ownedIds.delete(session);
  }

  private claim(id: string, session: S): void {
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
