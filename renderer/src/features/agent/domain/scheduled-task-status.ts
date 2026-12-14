/**
 * How the task list says what a scheduled task did and will do. A reader
 * should never have to guess whether a task ran: every run is listed with
 * what became of it, a missed run says why, and a task that is on says when
 * it runs next.
 */
import type { ScheduledTask, ScheduledTaskRun } from './scheduled-tasks';

export type RunTone = 'progress' | 'done' | 'stopped' | 'failed' | 'missed';

export interface RunStatusView {
  readonly label: string;
  /** What to do to learn more, when the label alone cannot say. */
  readonly note?: string | undefined;
  readonly tone: RunTone;
}

/** True while a run is actively executing in the host (either starting up or
 *  waiting on its first turn to settle). */
export function isScheduledRunActive(run: Pick<ScheduledTaskRun, 'status'> | undefined): boolean {
  return run?.status === 'running' || run?.status === 'sent';
}

/** What became of one run, converged onto five user-visible states. */
export function runStatus(run: ScheduledTaskRun): RunStatusView {
  switch (run.status) {
    case 'running':
    case 'sent':
      return { label: 'Running', tone: 'progress' };
    case 'missed':
      return {
        label: (run.missedCount ?? 1) > 1 ? `Missed ${run.missedCount} runs` : 'Missed',
        note: 'StashBase was closed or asleep then.',
        tone: 'missed',
      };
    case 'completed':
      return { label: 'Finished', tone: 'done' };
    case 'stopped':
      return { label: 'Stopped', tone: 'stopped' };
    case 'failed':
      return { label: 'Failed', tone: 'failed' };
  }
}

const time = (at: number, locale: Intl.LocalesArgument) =>
  new Date(at).toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' });

/** When a run started: "Oct 16, 8:00 AM" in the reader's own locale. */
function runTimeLabel(at: number, locale: Intl.LocalesArgument = []): string {
  return new Date(at).toLocaleString(locale, {
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    month: 'short',
  });
}

/** When a run was: when it started, or for missed runs the day or the span
 *  of days they were due. */
export function runWhenLabel(run: ScheduledTaskRun, locale: Intl.LocalesArgument = []): string {
  if (run.status !== 'missed' || run.occurrence === null)
    return runTimeLabel(run.startedAt, locale);
  if ((run.missedCount ?? 1) === 1) return runTimeLabel(run.occurrence, locale);
  const day = (at: number) =>
    new Date(at).toLocaleDateString(locale, { day: 'numeric', month: 'short' });
  return `${day(run.startedAt)} – ${runTimeLabel(run.occurrence, locale)}`;
}

/** When an on task runs next, as the list says it. */
export function nextRunLabel(
  task: Pick<ScheduledTask, 'nextRunAt'>,
  now: number,
  locale: Intl.LocalesArgument = [],
): string | null {
  const at = task.nextRunAt;
  if (at === null) return null;
  if (at <= now + 60_000) return 'Runs in a moment';
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  const days = Math.floor((at - day.getTime()) / 86_400_000);
  if (days === 0) return `Next run today at ${time(at, locale)}`;
  if (days === 1) return `Next run tomorrow at ${time(at, locale)}`;
  return `Next run ${runTimeLabel(at, locale)}`;
}

export interface TaskRun {
  readonly run: ScheduledTaskRun;
  readonly task: ScheduledTask;
}

/** Every task's runs, newest first: the project's run history. */
export function runHistory(tasks: readonly ScheduledTask[], limit = 50): TaskRun[] {
  return tasks
    .flatMap((task) => task.runs.map((run) => ({ run, task })))
    .toSorted((left, right) => right.run.startedAt - left.run.startedAt)
    .slice(0, limit);
}
