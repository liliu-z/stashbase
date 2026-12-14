/**
 * Thin headless Node executor for unattended scheduled Agent runs.
 *
 * Reuses the existing `AgentAdapter` contract directly over an in-process
 * `AgentRuntimeSocket` in `turbo` mode so scheduled tasks do not depend on a
 * hidden Electron BrowserWindow or three-process completion races.
 *
 * Unattended rules:
 * - Always connects with `access: 'turbo'` (protected paths such as `.git` and
 *   `.stashbase` remain enforced by the host adapters).
 * - If a runtime still raises a clarifying question or unexpected interactive
 *   permission prompt, deny it immediately with a clear unattended notice and
 *   settle the run rather than hanging indefinitely.
 * - Records `sent` and terminal `completed | failed` outcomes directly into the
 *   owning `ScheduledTaskStore`.
 */
import { EventEmitter } from 'node:events';
import { SCHEDULED_TASK_LIMITS } from '../shared/protocols/http/scheduled-tasks.ts';
import type { AgentAdapter, AgentId, AgentServerEvent } from './agent-contract-types.ts';
import type { AgentRuntimeSocket } from './agent-socket-continuity.ts';
import type { ScheduledTaskStore } from './scheduled-tasks.ts';

const DEFAULT_HEADLESS_TIMEOUT_MS = 10 * 60_000;

export interface HeadlessScheduledRunRequest {
  folderPath: string;
  taskId: string;
  runId: string;
  agent: AgentId;
  prompt: string;
  title: string;
  files?: readonly string[];
  timeoutMs?: number;
}

export interface HeadlessScheduledRunResult {
  status: 'completed' | 'failed';
  sessionId: string | null;
  summary: string | null;
  reason: string | null;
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

function buildScheduledPrompt(prompt: string, files: readonly string[] | undefined): string {
  const mentions = (files ?? []).map((file) => `@${file}`).join(' ');
  const trimmed = prompt.trim();
  if (mentions && trimmed) return `${mentions}\n\n${trimmed}`;
  return trimmed || mentions;
}

function summarizeReply(text: string): string | null {
  const compact = text.trim().replace(/\s+/g, ' ');
  return compact ? compact.slice(0, SCHEDULED_TASK_LIMITS.summary) : null;
}

/** Execute one already-claimed scheduled task directly against an AgentAdapter
 *  in unattended Turbo mode and record its outcome in `store`. */
export async function executeHeadlessScheduledRun(
  adapter: Pick<AgentAdapter, 'attach' | 'history'>,
  store: ScheduledTaskStore,
  request: HeadlessScheduledRunRequest,
  signal?: AbortSignal,
): Promise<HeadlessScheduledRunResult> {
  const promptText = buildScheduledPrompt(request.prompt, request.files);
  if (!promptText) {
    const reason = 'This task has nothing to send.';
    store.settle(request.folderPath, request.taskId, request.runId, {
      status: 'failed',
      reason,
      summary: null,
    });
    return { status: 'failed', sessionId: null, summary: null, reason };
  }

  const timeoutMs = request.timeoutMs ?? DEFAULT_HEADLESS_TIMEOUT_MS;

  return new Promise<HeadlessScheduledRunResult>((resolve) => {
    let settled = false;
    let promptSent = false;
    let sentRecorded = false;
    let sessionId: string | null = null;
    let assistantText = '';
    let lastError: string | null = null;
    let blockedByQuestion: string | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finalize = (result: HeadlessScheduledRunResult): void => {
      if (settled) return;
      settled = true;
      if (timer) { clearTimeout(timer); timer = null; }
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
      if (result.sessionId && adapter.history?.rename) {
        void adapter.history.rename(result.sessionId, request.title, request.folderPath).catch(() => {});
      }
      resolve(result);
    };

    const onAbort = (): void => {
      finalize({
        status: 'failed',
        sessionId,
        summary: summarizeReply(assistantText),
        reason: 'The scheduled run was cancelled.',
      });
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
          break;
        }
        case 'text': {
          assistantText += event.delta;
          break;
        }
        case 'permission': {
          // Never hang unattended waiting for a human to answer a clarifying
          // question or approve an unexpected interactive prompt.
          blockedByQuestion = event.name === 'AskUserQuestion'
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
            });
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
          });
          break;
        }
      }
    });

    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    timer = setTimeout(() => {
      finalize({
        status: 'failed',
        sessionId,
        summary: summarizeReply(assistantText),
        reason: 'The scheduled run timed out.',
      });
    }, timeoutMs);
    timer.unref?.();

    try {
      adapter.attach(socket, {
        windowId: `scheduled:${request.runId}`,
        folder: request.folderPath,
        access: 'turbo',
      });
    } catch (error: unknown) {
      finalize({
        status: 'failed',
        sessionId,
        summary: null,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  });
}
