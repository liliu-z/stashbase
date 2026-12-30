/**
 * Single-owner headless Node executor for scheduled Agent runs.
 *
 * Runs claimed tasks directly against the owning `AgentAdapter` over an
 * in-process `AgentRuntimeSocket` in unattended `turbo` mode — no hidden
 * Electron window, no Renderer IPC round-trip, and no cross-process state race.
 */
import { EventEmitter } from 'node:events';
import {
  SCHEDULED_TASK_LIMITS,
  type ScheduledTaskDefinitionWire,
} from '../shared/protocols/http/scheduled-tasks.ts';
import type { ScheduledRunOutcome } from '../shared/protocols/electron/scheduled-tasks.ts';
import { stashbaseRuntimeToolName } from '../shared/stashbase-mcp-tools.ts';
import { isAgentQuestionToolCall, type AgentAdapter, type AgentId, type AgentServerEvent } from './agent-contract.ts';
import { ensureAgentMcp } from './agent-mcp.ts';
import { agentAdapter, agentExecutableFor, runtimeDescriptorFor } from './agent-registry.ts';
import type { AgentRuntimeSocket } from './agent-socket-continuity.ts';
import { readAppConfig } from './app-config.ts';
import { filesystemPath } from './filesystem-path.ts';
import { runWithFolderRoot } from './folder.ts';
import type { AgentContextFile } from './project-file-access.ts';
import { agentContextFile } from './project-file-reader.ts';
import type { ScheduledTaskStore } from './scheduled-tasks.ts';
import { trackAgentTurns } from './turn-changes.ts';
import { telemetry } from './telemetry.ts';
import type { TelemetryEvent } from '../shared/protocols/http/telemetry.ts';

type ScheduledRunTelemetryReason = NonNullable<Extract<TelemetryEvent, { event: 'scheduled_task_run_result' }>['reason']>;

const DEFAULT_START_TIMEOUT_MS = 150_000;
const DEFAULT_HEADLESS_TIMEOUT_MS = 10 * 60_000;
const DAY_FORMAT = new Intl.DateTimeFormat('en-US', { day: 'numeric', month: 'short' });
const activeScheduledRuns = new Map<string, AbortController>();

/** Cancel an active headless scheduled run by id; returns true if running. */
export function stopScheduledRun(runId: string): boolean {
  const controller = activeScheduledRuns.get(runId);
  if (!controller) return false;
  controller.abort();
  return true;
}

/** The run's chat title: the task's name and the day, so each day's result
 *  is easy to find in the chat list. */
export function runTitle(name: string, now: Date = new Date()): string {
  return `${name.trim()} · ${DAY_FORMAT.format(now)}`.slice(0, 200);
}

export interface HeadlessScheduledRunRequest {
  folderPath: string;
  taskId: string;
  runId: string;
  agent: AgentId;
  prompt: string;
  title: string;
  files?: readonly string[];
  /** Optional host-resolved context metadata for `files`, matching ordinary Chat. */
  resolvedFiles?: readonly AgentContextFile[];
  model?: string;
  effort?: string;
  trigger?: 'schedule' | 'manual';
  startTimeoutMs?: number;
  timeoutMs?: number;
}

export interface HeadlessScheduledRunResult {
  status: 'completed' | 'stopped' | 'failed';
  sessionId: string | null;
  summary: string | null;
  reason: string | null;
}

export interface StartedHeadlessScheduledRun {
  started: Promise<ScheduledRunOutcome>;
  completed: Promise<HeadlessScheduledRunResult>;
}

class InProcessAgentSocket extends EventEmitter implements AgentRuntimeSocket {
  readonly OPEN = 1;
  private _closed = false;
  readonly onServerEvent: (event: AgentServerEvent) => void;

  constructor(onServerEvent: (event: AgentServerEvent) => void) {
    super();
    this.onServerEvent = onServerEvent;
  }

  get readyState(): number {
    return this._closed ? 3 : this.OPEN;
  }

  send(data: string): void {
    if (this._closed) return;
    try {
      const parsed = JSON.parse(data) as AgentServerEvent;
      this.onServerEvent(parsed);
    } catch {
      /* ignore non-JSON diagnostic frames */
    }
  }

  receiveClient(event: Record<string, unknown>): void {
    if (this._closed) return;
    this.emit('message', Buffer.from(JSON.stringify(event)));
  }

  close(code = 1000, reason = ''): void {
    if (this._closed) return;
    this._closed = true;
    this.emit('close', code, Buffer.from(reason));
  }
}

const PREPARED_FORMATS = new Set(['pdf', 'docx', 'audio']);

function formatScheduledContextLine(
  folderPath: string,
  file: string,
  resolved?: AgentContextFile,
  agent?: AgentId,
): string {
  if (resolved?.kind === 'derived') {
    const readTool = stashbaseRuntimeToolName('read_file', agent);
    return `- ${resolved.sourcePath} (for text context, use ${readTool} with path ${resolved.path}; it returns the derived text representation for this ${resolved.sourceFormat})`;
  }
  if (resolved && !resolved.available && PREPARED_FORMATS.has(resolved.sourceFormat)) {
    return `- ${resolved.path} (StashBase text extraction is not ready; read this ${resolved.sourceFormat} directly with native tools)`;
  }
  return `- ${resolved?.path ?? filesystemPath.join(folderPath, file)}`;
}

/**
 * Formats a scheduled task prompt using the same `Attached files:` suffix as
 * ordinary Chat (`prompt-context.ts`), deduplicating referenced files without
 * blindly prepending duplicate `@file` text before the user's prompt.
 */
export function buildScheduledPrompt(
  folderPath: string,
  prompt: string,
  files: readonly string[] | undefined,
  resolvedFiles?: readonly AgentContextFile[],
  agent?: AgentId,
): string {
  const uniqueFiles: string[] = [];
  const seen = new Set<string>();
  for (const file of files ?? []) {
    if (!seen.has(file)) {
      seen.add(file);
      uniqueFiles.push(file);
    }
  }
  const bySource = new Map<string, AgentContextFile>();
  for (const resolved of resolvedFiles ?? []) {
    bySource.set(resolved.sourcePath, resolved);
  }
  const trimmed = prompt.trim();
  if (uniqueFiles.length === 0) return trimmed;
  const lines = uniqueFiles.map((file) => formatScheduledContextLine(folderPath, file, bySource.get(file), agent));
  const header = trimmed || 'Follow the attached files.';
  return `${header}\n\nAttached files:\n${lines.join('\n')}`;
}

function summarizeReply(text: string): string | null {
  const compact = text.trim().replace(/\s+/g, ' ');
  return compact ? compact.slice(0, SCHEDULED_TASK_LIMITS.summary) : null;
}

function resolveProjectAgentPreferences(folderPath: string, requestedAgent: AgentId | null): {
  agent: AgentId;
  model?: string;
  effort?: string;
} {
  const config = readAppConfig();
  const projects = config.agentPreferences ?? [];
  const projectEntry = projects.find((entry) => {
    try { return filesystemPath.equal(entry.scope, folderPath); }
    catch { return false; }
  });
  const defaultAgent: AgentId = config.lastSelectedAgent ?? projects.at(-1)?.agent ?? 'stashbase';
  const agent: AgentId = requestedAgent ?? projectEntry?.agent ?? defaultAgent;
  const model = projectEntry?.models?.[agent] ?? config.lastSelectedModels?.[agent];
  const effort = projectEntry?.efforts?.[agent] ?? config.lastSelectedEfforts?.[agent];
  return {
    agent,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  };
}

async function resolveNamedFiles(
  folderPath: string,
  files: readonly string[],
): Promise<{ ok: true; resolved: AgentContextFile[] } | { ok: false; reason: string }> {
  if (files.length === 0) return { ok: true, resolved: [] };
  const resolved: AgentContextFile[] = [];
  const seen = new Set<string>();
  return runWithFolderRoot(folderPath, async () => {
    for (const file of files) {
      if (seen.has(file)) continue;
      seen.add(file);
      try {
        const entry = await agentContextFile(filesystemPath.join(folderPath, file));
        if (!entry.available && !PREPARED_FORMATS.has(entry.sourceFormat)) {
          return { ok: false, reason: entry.reason };
        }
        resolved.push(entry);
      } catch {
        return { ok: false, reason: 'A file this task names is no longer in the project.' };
      }
    }
    return { ok: true, resolved };
  });
}

function notReadyReason(adapter: AgentAdapter, descriptor: ReturnType<typeof runtimeDescriptorFor>): string {
  const label = adapter.id === 'stashbase' ? 'the StashBase Agent' : adapter.label;
  const code = descriptor.bootstrap?.failure?.code;
  const retry = descriptor.bootstrap?.failure?.retryAction;
  if (code === 'authentication-required' || code === 'account-required' || retry === 'login') {
    return `Sign in to use ${label}, then run this task again.`;
  }
  return descriptor.error
    ?? `${adapter.id === 'stashbase' ? 'The StashBase Agent' : adapter.label} is not ready on this computer. Set it up in Chat, then run this task again.`;
}

/** Start one already-claimed scheduled task directly against an AgentAdapter
 *  in unattended Turbo mode and record its lifecycle in `store`. */
export function startHeadlessScheduledRun(
  adapter: Pick<AgentAdapter, 'attach' | 'history'>,
  store: ScheduledTaskStore,
  request: HeadlessScheduledRunRequest,
  signal?: AbortSignal,
): StartedHeadlessScheduledRun {
  const startedAt = performance.now();
  const trigger = request.trigger ?? 'schedule';
  const recordTelemetry = telemetry.scoped();
  const reportRun = (outcome: 'completed' | 'failed' | 'stopped', reason?: ScheduledRunTelemetryReason): void => {
    recordTelemetry({
      event: 'scheduled_task_run_result',
      runtime: request.agent,
      trigger,
      outcome,
      ...(reason ? { reason } : {}),
      elapsed_ms: Math.max(0, Math.round(performance.now() - startedAt)),
    });
  };
  const promptText = buildScheduledPrompt(request.folderPath, request.prompt, request.files, request.resolvedFiles, request.agent);
  if (!promptText) {
    const reason = 'This task has nothing to send.';
    store.settle(request.folderPath, request.taskId, request.runId, {
      status: 'failed',
      reason,
      summary: null,
    });
    reportRun('failed', 'empty_prompt');
    return {
      started: Promise.resolve({ status: 'failed', reason }),
      completed: Promise.resolve({ status: 'failed', sessionId: null, summary: null, reason }),
    };
  }

  const startTimeoutMs = request.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
  const timeoutMs = request.timeoutMs ?? DEFAULT_HEADLESS_TIMEOUT_MS;

  let resolveStarted!: (outcome: ScheduledRunOutcome) => void;
  let startedSettled = false;
  const started = new Promise<ScheduledRunOutcome>((resolve) => { resolveStarted = resolve; });
  const finishStart = (outcome: ScheduledRunOutcome): void => {
    if (startedSettled) return;
    startedSettled = true;
    if (startTimer) { clearTimeout(startTimer); startTimer = null; }
    resolveStarted(outcome);
  };

  let startTimer: ReturnType<typeof setTimeout> | null = null;

  const completed = new Promise<HeadlessScheduledRunResult>((resolve) => {
    let settled = false;
    let promptSent = false;
    let sentRecorded = false;
    let sessionId: string | null = null;
    let assistantText = '';
    let lastError: string | null = null;
    let blockedByQuestion: string | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finalize = (result: HeadlessScheduledRunResult, telemetryReason?: ScheduledRunTelemetryReason): void => {
      if (settled) return;
      settled = true;
      if (timer) { clearTimeout(timer); timer = null; }
      if (startTimer) { clearTimeout(startTimer); startTimer = null; }
      signal?.removeEventListener('abort', onAbort);
      socket.receiveClient({ t: 'close' });
      socket.close(1000, 'scheduled_run_complete');

      if (!sentRecorded && result.sessionId) {
        sentRecorded = true;
        store.finish(request.folderPath, request.taskId, request.runId, {
          agent: request.agent,
          reason: null,
          sessionId: result.sessionId,
          status: 'sent',
          title: request.title,
        });
      }
      store.settle(request.folderPath, request.taskId, request.runId, {
        status: result.status,
        reason: result.reason,
        summary: result.summary,
      });
      reportRun(result.status, telemetryReason);
      finishStart(
        result.sessionId && result.status === 'completed'
          ? { status: 'sent', agent: request.agent, sessionId: result.sessionId }
          : {
              status: 'failed',
              reason:
                result.reason ??
                (result.status === 'stopped' ? 'Stopped.' : 'The agent did not start the chat in time.'),
            },
      );
      if (result.sessionId && adapter.history?.rename) {
        void adapter.history.rename(result.sessionId, request.title, request.folderPath).catch(() => {});
      }
      resolve(result);
    };

    const onAbort = (): void => {
      socket.receiveClient({ t: 'interrupt' });
      finalize({
        status: 'stopped',
        sessionId,
        summary: summarizeReply(assistantText),
        reason: null,
      }, 'user_stopped');
    };

    const socket = new InProcessAgentSocket((event) => {
      if (settled) return;
      switch (event.t) {
        case 'ready': {
          if (!promptSent) {
            promptSent = true;
            socket.receiveClient({
              t: 'prompt',
              text: promptText,
              titleHint: request.title,
            });
          }
          break;
        }
        case 'session-id': {
          sessionId = event.id;
          if (!sentRecorded) {
            sentRecorded = true;
            store.finish(request.folderPath, request.taskId, request.runId, {
              agent: request.agent,
              reason: null,
              sessionId: event.id,
              status: 'sent',
              title: request.title,
            });
          }
          finishStart({ status: 'sent', agent: request.agent, sessionId: event.id });
          break;
        }
        case 'text': {
          assistantText += event.delta;
          break;
        }
        case 'permission': {
          blockedByQuestion = (event.name === 'AskUserQuestion' || isAgentQuestionToolCall(event.name, event.input))
            ? 'The agent asked a clarifying question during an unattended scheduled run.'
            : `The agent requested interactive approval (${event.name}) during an unattended scheduled run.`;
          socket.receiveClient({ t: 'permission-reply', id: event.id, allow: false });
          break;
        }
        case 'error': {
          lastError = event.message;
          break;
        }
        case 'turn-end': {
          const summary = summarizeReply(assistantText);
          if (event.isError || blockedByQuestion) {
            finalize({
              status: 'failed',
              sessionId,
              summary,
              reason: lastError ?? blockedByQuestion ?? 'The agent did not finish.',
            }, blockedByQuestion ? 'blocked_by_approval' : 'runtime_error');
          } else {
            finalize({
              status: 'completed',
              sessionId,
              summary,
              reason: null,
            });
          }
          break;
        }
        case 'exit': {
          const reason = ('message' in event && event.message)
            ? event.message
            : 'The agent exited before finishing the scheduled run.';
          finalize({
            status: 'failed',
            sessionId,
            summary: summarizeReply(assistantText),
            reason: lastError ?? reason,
          }, lastError ? 'runtime_error' : 'process_exit');
          break;
        }
      }
    });

    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    startTimer = setTimeout(() => {
      if (!startedSettled) {
        finalize({
          status: 'failed',
          sessionId,
          summary: summarizeReply(assistantText),
          reason: 'The agent did not start the chat in time.',
        }, 'start_timeout');
      }
    }, startTimeoutMs);
    startTimer.unref?.();

    timer = setTimeout(() => {
      finalize({
        status: 'failed',
        sessionId,
        summary: summarizeReply(assistantText),
        reason: 'The scheduled run timed out.',
      }, 'run_timeout');
    }, timeoutMs);
    timer.unref?.();

    try {
      trackAgentTurns(socket, request.folderPath);
      adapter.attach(socket, {
        windowId: `scheduled:${request.runId}`,
        folder: request.folderPath,
        access: 'turbo',
        ...(request.model ? { model: request.model } : {}),
        ...(request.effort ? { effort: request.effort } : {}),
      });
    } catch (error: unknown) {
      finalize({
        status: 'failed',
        sessionId,
        summary: null,
        reason: error instanceof Error ? error.message : String(error),
      }, 'runtime_error');
    }
  });

  return { started, completed };
}

/** Convenience wrapper awaiting full completion of a headless run (used by tests). */
export async function executeHeadlessScheduledRun(
  adapter: Pick<AgentAdapter, 'attach' | 'history'>,
  store: ScheduledTaskStore,
  request: HeadlessScheduledRunRequest,
  signal?: AbortSignal,
): Promise<HeadlessScheduledRunResult> {
  return startHeadlessScheduledRun(adapter, store, request, signal).completed;
}

/** Production entry used by `POST /api/scheduled-tasks/runs`: validates named
 *  files, resolves project Agent/model preferences, verifies runtime readiness,
 *  and starts the unattended Turbo run in Node. */
export async function launchScheduledTaskInHost(input: {
  folderPath: string;
  task: ScheduledTaskDefinitionWire;
  runId: string;
  title: string;
  trigger?: 'schedule' | 'manual';
  store: ScheduledTaskStore;
}): Promise<ScheduledRunOutcome> {
  const trigger = input.trigger ?? 'schedule';
  const recordTelemetry = telemetry.scoped();
  const failBeforeStart = (reason: string, telemetryReason: ScheduledRunTelemetryReason, runtime?: AgentId): ScheduledRunOutcome => {
    input.store.settle(input.folderPath, input.task.id, input.runId, {
      status: 'failed',
      reason,
      summary: null,
    });
    recordTelemetry({
      event: 'scheduled_task_run_result',
      ...(runtime ? { runtime } : {}),
      trigger,
      outcome: 'failed',
      reason: telemetryReason,
    });
    return { status: 'failed', reason };
  };

  const fileResolution = await resolveNamedFiles(input.folderPath, input.task.files);
  if (!fileResolution.ok) {
    return failBeforeStart(fileResolution.reason, 'missing_file');
  }

  const prefs = resolveProjectAgentPreferences(input.folderPath, input.task.agent);
  const adapter = agentAdapter(prefs.agent);
  if (!adapter) return failBeforeStart('Unsupported agent runtime.', 'runtime_not_ready');

  const descriptor = runtimeDescriptorFor(adapter);
  if (!descriptor.installed || descriptor.state !== 'available' || descriptor.bootstrap?.phase !== 'ready') {
    return failBeforeStart(notReadyReason(adapter, descriptor), 'runtime_not_ready', adapter.id);
  }
  if (adapter.id !== 'stashbase' && !agentExecutableFor(adapter.id)) {
    return failBeforeStart(`${adapter.label} CLI is not available.`, 'runtime_not_ready', adapter.id);
  }
  try {
    if (adapter.id !== 'stashbase') ensureAgentMcp(adapter.id);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return failBeforeStart(`Could not connect StashBase MCP: ${message}`, 'mcp_error', adapter.id);
  }

  const controller = new AbortController();
  activeScheduledRuns.set(input.runId, controller);
  const { started, completed } = startHeadlessScheduledRun(adapter, input.store, {
    folderPath: input.folderPath,
    taskId: input.task.id,
    runId: input.runId,
    agent: adapter.id,
    prompt: input.task.prompt,
    files: input.task.files,
    resolvedFiles: fileResolution.resolved,
    title: input.title,
    trigger,
    ...(adapter.capabilities.models && prefs.model ? { model: prefs.model } : {}),
    ...(adapter.capabilities.effort && prefs.effort ? { effort: prefs.effort } : {}),
  }, controller.signal);
  void completed
    .catch(() => {})
    .finally(() => {
      if (activeScheduledRuns.get(input.runId) === controller) {
        activeScheduledRuns.delete(input.runId);
      }
    });
  return started;
}
