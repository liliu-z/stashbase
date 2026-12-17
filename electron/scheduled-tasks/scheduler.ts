/**
 * When a project's scheduled tasks run.
 *
 * Main keeps the minute clock because only main outlives every window and knows
 * when updates or shutdown pause new runs. Actual execution, Agent lifecycle,
 * and run history belong solely to the Node server (`POST /api/scheduled-tasks/runs`).
 */
import { randomUUID } from 'node:crypto';
import {
  scheduleExecuteResponseSchema,
  scheduledProjectsSchema,
  type ProjectScheduleWire,
} from '../../shared/protocols/http/scheduled-tasks.ts';
import type { ScheduledRunOutcome } from '../../shared/protocols/electron/scheduled-tasks.ts';
import { dueOccurrence, ON_TIME_WINDOW_MS } from '../../shared/scheduled-task-timing.ts';
import { HTTP_REQUEST_ID_HEADER } from '../../shared/protocols/http/request-diagnostics.ts';

export { dueOccurrence } from '../../shared/scheduled-task-timing.ts';

type Trigger = 'schedule' | 'manual';

export interface ScheduleServer {
  listProjects(): Promise<ProjectScheduleWire[]>;
  execute(request: {
    folderPath: string;
    taskId: string;
    trigger: Trigger;
    occurrence?: string;
  }): Promise<ScheduledRunOutcome>;
}

async function responseMessage(response: Response): Promise<string> {
  try {
    const body = await response.json() as { error?: unknown };
    if (typeof body.error === 'string' && body.error.trim()) return body.error.slice(0, 500);
  } catch { /* fall through to the status */ }
  return `StashBase could not start this run (HTTP ${response.status}).`;
}

/** Main's view of the server's task routes. Main sends no window identity:
 *  every request names its project, and only registered projects answer. */
export function createScheduleServer(serverUrl: string | (() => string), fetchImpl: typeof fetch = fetch): ScheduleServer {
  const resolveServerUrl = typeof serverUrl === 'function' ? serverUrl : () => serverUrl;
  const url = (path: string) => `${resolveServerUrl()}/api/scheduled-tasks${path}`;
  const request = async <T>(
    path: string,
    init: RequestInit,
    timeoutMs: number,
    read: (response: Response) => Promise<T>,
  ): Promise<T> => {
    const requestId = randomUUID();
    const headers = new Headers(init.headers);
    headers.set('accept', 'application/json');
    headers.set(HTTP_REQUEST_ID_HEADER, requestId);
    try {
      return await read(await fetchImpl(url(path), { ...init, headers, signal: AbortSignal.timeout(timeoutMs) }));
    } catch (error) {
      throw Object.assign(
        new Error(error instanceof Error ? error.message : 'Scheduled task request failed.', { cause: error }),
        { name: error instanceof Error ? error.name : 'Error', request_id: requestId },
      );
    }
  };
  return {
    listProjects() {
      return request('/projects', {}, 15_000, async (response) => {
        if (!response.ok) throw new Error(`Scheduled tasks returned HTTP ${response.status}`);
        return scheduledProjectsSchema.parse(await response.json()).projects;
      });
    },
    execute(input) {
      return request(
        '/runs',
        { body: JSON.stringify(input), headers: { 'content-type': 'application/json' }, method: 'POST' },
        180_000,
        async (response): Promise<ScheduledRunOutcome> => {
          if (!response.ok) return { reason: await responseMessage(response), status: 'failed' };
          const result = scheduleExecuteResponseSchema.parse(await response.json());
          return result.status === 'sent'
            ? { agent: result.agent, sessionId: result.sessionId, status: 'sent' }
            : { reason: result.reason, status: 'failed' };
        },
      );
    },
  };
}

export interface SchedulerDependencies {
  server: ScheduleServer;
  /** True while nothing may run, such as during an update install. */
  paused?(): boolean;
  onActiveChanged?(active: boolean): void;
  onDiagnostic?(error: unknown, action: string, severity?: 'warning'): void;
  now?(): Date;
  setTimer?(callback: () => void, ms: number): unknown;
  clearTimer?(timer: unknown): void;
  startDelayMs?: number;
  intervalMs?: number;
}

export function createScheduledTaskScheduler({
  server,
  paused = () => false,
  onActiveChanged = () => {},
  onDiagnostic = () => {},
  now = () => new Date(),
  setTimer = (callback, ms) => setTimeout(callback, ms),
  clearTimer = (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
  startDelayMs = 20_000,
  intervalMs = 60_000,
}: SchedulerDependencies) {
  let timer: unknown = null;
  let disposed = false;
  let checking: Promise<void> | null = null;
  let listFailures = 0;
  let serverHasActiveRuns = false;
  let reportedActive = false;
  const running = new Set<string>();

  function syncActive() {
    const next = !disposed && (running.size > 0 || serverHasActiveRuns);
    if (next === reportedActive) return;
    reportedActive = next;
    onActiveChanged(next);
  }

  function blockReason(): string | null {
    if (disposed) return 'StashBase is closing.';
    if (paused()) return 'StashBase is installing an update.';
    return null;
  }

  async function run(
    folderPath: string,
    taskId: string,
    trigger: Trigger,
    options: { occurrence?: Date } = {},
  ): Promise<ScheduledRunOutcome> {
    const blockedBefore = blockReason();
    if (blockedBefore) return { reason: blockedBefore, status: 'failed' };
    if (
      trigger === 'schedule' &&
      options.occurrence !== undefined &&
      (now().getTime() - options.occurrence.getTime() < 0 ||
        now().getTime() - options.occurrence.getTime() > ON_TIME_WINDOW_MS)
    ) {
      onDiagnostic(
        new Error('This scheduled run missed its five-minute window before it could start.'),
        'missed-window',
        'warning',
      );
      return {
        reason: 'This scheduled run missed its five-minute window before it could start.',
        status: 'failed',
      };
    }
    const key = `${folderPath}\u0000${taskId}`;
    if (running.has(key)) return { reason: 'This task is already running.', status: 'failed' };
    running.add(key);
    syncActive();
    try {
      const outcome = await server.execute({
        folderPath,
        taskId,
        trigger,
        ...(options.occurrence ? { occurrence: options.occurrence.toISOString() } : {}),
      });
      if (outcome.status === 'sent') serverHasActiveRuns = true;
      return outcome;
    } catch (error) {
      onDiagnostic(error, 'execute');
      return { reason: 'StashBase could not start this run.', status: 'failed' };
    } finally {
      running.delete(key);
      syncActive();
    }
  }

  async function checkDue(): Promise<void> {
    if (disposed || paused()) return;
    let projects: ProjectScheduleWire[];
    try {
      projects = await server.listProjects();
    } catch (error) {
      if (listFailures++ === 0) onDiagnostic(error, 'list');
      if (listFailures >= 2) {
        serverHasActiveRuns = false;
        syncActive();
      }
      return;
    }
    if (listFailures > 1) {
      onDiagnostic(
        new Error(`Scheduled task checks failed ${listFailures} times in a row before the host answered.`),
        'list',
        'warning',
      );
    }
    listFailures = 0;
    serverHasActiveRuns = projects.some((project) =>
      project.tasks.some((task) => task.runs.some((entry) => entry.status === 'running' || entry.status === 'sent')),
    );
    syncActive();
    for (const project of projects) {
      for (const task of project.tasks) {
        if (disposed || paused()) return;
        const occurrence = dueOccurrence(task, now());
        if (!occurrence) continue;
        await run(project.folderPath, task.id, 'schedule', { occurrence });
      }
    }
  }

  function schedule(delayMs: number) {
    if (disposed) return;
    if (timer !== null) clearTimer(timer);
    timer = setTimer(() => {
      timer = null;
      void scheduler.check().finally(() => schedule(intervalMs));
    }, delayMs);
    (timer as { unref?: () => void } | null)?.unref?.();
  }

  const scheduler = {
    start() {
      schedule(startDelayMs);
    },
    check(): Promise<void> {
      if (disposed) return Promise.resolve();
      checking ??= checkDue().finally(() => { checking = null; });
      return checking;
    },
    runNow(folderPath: string, taskId: string): Promise<ScheduledRunOutcome> {
      const blocked = blockReason();
      if (blocked) return Promise.resolve({ reason: blocked, status: 'failed' });
      return run(folderPath, taskId, 'manual');
    },
    dispose() {
      disposed = true;
      serverHasActiveRuns = false;
      syncActive();
      if (timer !== null) {
        clearTimer(timer);
        timer = null;
      }
    },
  };
  return scheduler;
}
