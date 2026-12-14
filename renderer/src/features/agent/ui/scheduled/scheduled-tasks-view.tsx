/**
 * A project's scheduled tasks, shown in the chat's place: each task with its
 * switch, when it runs next, and what became of its latest run; below them,
 * every recent run in order. A reader should never have to wonder whether a
 * task ran or how it went. The list follows the task file while it is open,
 * so a task a template or the Agent wrote appears without reopening anything.
 * Writing or editing a task happens in the same page.
 */
import { CalendarClock, ChevronDown, ChevronRight, Plus } from 'lucide-react';
import { useCallback, useId, useState } from 'react';
import { useStore } from 'zustand';

import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import type { AgentCatalogPort, ScheduledTasksPort } from '@/features/agent/application/ports';
import type { AgentWorkspaceRuntime } from '@/features/agent/application/workspace-runtime';
import { agentLabel } from '@/features/agent/domain/agent-catalog';
import {
  isScheduledRunActive,
  nextRunLabel,
  runHistory,
} from '@/features/agent/domain/scheduled-task-status';
import {
  scheduleLabel,
  type ScheduledTask,
  type ScheduledTaskRun,
} from '@/features/agent/domain/scheduled-tasks';
import type { AgentScope } from '@/features/agent/domain/session';
import { useScheduledTasks } from '@/features/agent/hooks/use-scheduled-tasks';
import { ChatHistoryPopover } from '@/features/agent/ui/chats/history-popover';
import { NewChatButton } from '@/features/agent/ui/new-chat-button';
import { focusRing } from '@/lib/focus-ring';
import { shapeTokens } from '@/lib/shape-context';
import { cn } from '@/lib/utils';
import { FailureLine, FailureNotice } from '@/shared/ui/failure-notice';

import { ScheduledRunStatus } from './scheduled-run-status';
import { ScheduledTaskForm, type ScheduledTaskFormDraftState } from './scheduled-task-form';
import { ScheduledTasksButton } from './scheduled-tasks-button';

export interface ScheduledTasksViewProps {
  catalog: AgentCatalogPort;
  /** Whether the page draws its own name row, as the chat pane does beside
   *  Documents; in Chats the titlebar names it. */
  header: boolean;
  onOpenAgentSettings(): void;
  port: ScheduledTasksPort;
  runtime: AgentWorkspaceRuntime;
  scope: AgentScope;
}

/** Which task the form is open on: an id, or null for a new one. */
type Editing = { readonly taskId: string | null } | null;

const SECTION_LABEL = 'm-0 text-caption font-medium text-muted-foreground';

export function ScheduledTasksView({
  catalog,
  header,
  onOpenAgentSettings,
  port,
  runtime,
  scope,
}: ScheduledTasksViewProps) {
  const tasks = useScheduledTasks(port, scope.path, true);
  const [editing, setEditing] = useState<Editing>(null);
  const [drafts, setDrafts] = useState<Record<string, ScheduledTaskFormDraftState>>({});
  const [showHistory, setShowHistory] = useState(false);
  const ids = { history: useId(), historyList: useId(), list: useId() };
  const environment = useStore(runtime.store, (state) =>
    state.scopeEnvironment?.folderPath === scope.path ? state.scopeEnvironment : null,
  );
  const schedule = tasks.schedule;
  const projectAgent = runtime.preferredAgent(scope);
  const now = Date.now();
  const editingTask = editing?.taskId
    ? (schedule?.tasks.find((task) => task.id === editing.taskId) ?? null)
    : null;
  const draftKeyFor = (taskId: string | null) => `${scope.path}:${taskId ?? 'new'}`;
  const editingDraftKey = editing ? draftKeyFor(editing.taskId) : null;
  const clearDraft = useCallback((key: string) => {
    setDrafts((current) => {
      if (!(key in current)) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  }, []);
  const handleDraftChange = useCallback(
    (next: ScheduledTaskFormDraftState | null) => {
      if (!editingDraftKey) return;
      if (next === null) {
        clearDraft(editingDraftKey);
        return;
      }
      setDrafts((current) => {
        const previous = current[editingDraftKey];
        if (previous?.draft === next.draft && previous?.opened === next.opened) return current;
        return { ...current, [editingDraftKey]: next };
      });
    },
    [clearDraft, editingDraftKey],
  );
  const history = runHistory(schedule?.tasks ?? []);

  const edit = (next: Editing) => {
    tasks.clearFailure();
    setEditing(next);
  };
  const openChat = (task: ScheduledTask, run: ScheduledTaskRun) => {
    if (!run.sessionId) return;
    void runtime.restore({
      agent: run.agent ?? task.agent ?? projectAgent,
      hasContent: true,
      id: run.sessionId,
      lastModified: run.startedAt,
      scope,
      title: run.title ?? task.name,
    });
  };

  return (
    <div className="flex h-full min-h-0 w-full flex-col bg-surface-2">
      {header && (
        <div className="relative flex h-10 shrink-0 items-center gap-2 px-4">
          <CalendarClock
            aria-hidden
            className="size-4 shrink-0 text-muted-foreground"
            strokeWidth={1.75}
          />
          <h2 className="m-0 min-w-0 truncate text-body font-normal text-foreground">
            Scheduled tasks
          </h2>
          <div className="-mr-2 ml-auto flex shrink-0 items-center gap-1">
            <ScheduledTasksButton runtime={runtime} />
            <ChatHistoryPopover
              onOpenAgentSettings={onOpenAgentSettings}
              runtime={runtime}
              scope={scope}
            />
            <NewChatButton catalog={catalog} runtime={runtime} scope={scope} />
          </div>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-[46rem] flex-col gap-6 px-5 pt-4 pb-10 max-sm:px-4">
          {editing ? (
            <section
              aria-label={editing.taskId ? 'Edit task' : 'New task'}
              className="flex flex-col gap-4"
            >
              <div className="flex flex-col gap-1">
                <h3 className="m-0 text-body font-medium text-foreground">
                  {editing.taskId ? 'Edit task' : 'New task'}
                </h3>
                <p className="m-0 text-caption text-muted-foreground">
                  Starts a new chat in this project every day in Turbo mode, without asking for
                  approval.
                </p>
              </div>
              <ScheduledTaskForm
                environment={environment}
                failure={tasks.failure}
                initialDraft={editingDraftKey ? (drafts[editingDraftKey] ?? null) : null}
                key={editingDraftKey ?? 'new'}
                missing={editing.taskId !== null && schedule !== null && editingTask === null}
                onCancel={() => edit(null)}
                onDelete={() => {
                  if (!editing.taskId) return;
                  const key = draftKeyFor(editing.taskId);
                  void tasks.remove(editing.taskId, schedule?.version ?? null).then((removed) => {
                    if (removed) {
                      clearDraft(key);
                      edit(null);
                    }
                  });
                }}
                onDiscard={() => {
                  if (editingDraftKey) clearDraft(editingDraftKey);
                  edit(null);
                }}
                onDraftChange={handleDraftChange}
                onSave={(draft, options) => {
                  const key = editingDraftKey;
                  void tasks.save(draft, schedule?.version ?? null, options).then((taskId) => {
                    if (taskId) {
                      if (key) clearDraft(key);
                      setEditing(null);
                    }
                  });
                }}
                projectAgent={projectAgent}
                saving={tasks.pending.has('save')}
                task={editingTask}
              />
            </section>
          ) : (
            <>
              <div className="flex items-start gap-4">
                <p className="m-0 min-w-0 flex-1 text-caption text-muted-foreground">
                  Tasks run in Turbo mode without asking for approval. StashBase must be open for
                  scheduled runs.
                </p>
                <Button
                  disabled={!schedule || schedule.problem !== null}
                  leadingIcon={Plus}
                  onClick={() => edit({ taskId: null })}
                  size="compact"
                  variant="secondary"
                >
                  New task
                </Button>
              </div>
              {tasks.loadFailure && (
                <div className="flex items-start gap-2">
                  <FailureNotice className="m-0 min-w-0 flex-1" failure={tasks.loadFailure} />
                  <Button
                    className="shrink-0"
                    onClick={tasks.retry}
                    size="compact"
                    variant="tertiary"
                  >
                    Retry
                  </Button>
                </div>
              )}
              {schedule?.problem && (
                <FailureLine className="m-0" tone="input">
                  {schedule.problem} Ask your agent to fix .schedules.json, or edit it with hidden
                  files shown.
                </FailureLine>
              )}
              {tasks.failure && <FailureNotice className="m-0" failure={tasks.failure} />}
              <section aria-labelledby={ids.list} className="flex flex-col gap-2">
                <h3 className={SECTION_LABEL} id={ids.list}>
                  Tasks
                </h3>
                <ul
                  aria-label="Scheduled tasks"
                  className={cn(
                    'm-0 flex list-none flex-col border border-border/50 p-0',
                    shapeTokens.panel,
                  )}
                >
                  {(schedule?.tasks ?? []).map((task) => (
                    <TaskRow
                      hasDraft={draftKeyFor(task.id) in drafts}
                      key={task.id}
                      now={now}
                      onEdit={() => edit({ taskId: task.id })}
                      onOpenChat={(run) => openChat(task, run)}
                      onRunNow={() => void tasks.runNow(task.id)}
                      onStopRun={(runId) => void tasks.stopRun(task.id, runId)}
                      onToggle={() => void tasks.setEnabled(task.id, !task.enabled)}
                      pending={tasks.pending}
                      projectAgent={agentLabel(task.agent ?? projectAgent)}
                      task={task}
                    />
                  ))}
                  {schedule && schedule.tasks.length === 0 && !schedule.problem && (
                    <li className="px-4 py-6 text-center text-caption text-muted-foreground">
                      No tasks yet. A task can follow a workflow file in this project, such as a
                      daily brief.
                    </li>
                  )}
                  {tasks.loading && (
                    <li className="px-4 py-6 text-center text-caption text-muted-foreground">
                      Loading tasks…
                    </li>
                  )}
                </ul>
              </section>
              <section aria-labelledby={ids.history} className="flex flex-col gap-2">
                <h3 className="m-0 flex" id={ids.history}>
                  <button
                    aria-controls={ids.historyList}
                    aria-expanded={showHistory}
                    className={cn(
                      'flex cursor-pointer items-center gap-1 text-caption font-medium text-muted-foreground hover:text-foreground',
                      focusRing(shapeTokens.item),
                    )}
                    onClick={() => setShowHistory((current) => !current)}
                    type="button"
                  >
                    {showHistory ? (
                      <ChevronDown aria-hidden className="size-3.5" />
                    ) : (
                      <ChevronRight aria-hidden className="size-3.5" />
                    )}
                    <span>
                      {history.length > 0 ? `Run history (${history.length})` : 'Run history'}
                    </span>
                  </button>
                </h3>
                {showHistory && (
                  <ul
                    aria-label="Run history"
                    className="m-0 flex list-none flex-col gap-3 p-0"
                    id={ids.historyList}
                  >
                    {history.map(({ run, task }) => (
                      <li key={run.runId}>
                        <ScheduledRunStatus
                          name={task.name}
                          onOpenChat={() => openChat(task, run)}
                          run={run}
                        />
                      </li>
                    ))}
                    {schedule && history.length === 0 && (
                      <li className="text-caption text-muted-foreground">
                        No runs yet. Every run is listed here, whether it ran or not.
                      </li>
                    )}
                  </ul>
                )}
              </section>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function TaskRow({
  hasDraft,
  now,
  onEdit,
  onOpenChat,
  onRunNow,
  onStopRun,
  onToggle,
  pending,
  projectAgent,
  task,
}: {
  hasDraft: boolean;
  now: number;
  onEdit(): void;
  onOpenChat(run: ScheduledTaskRun): void;
  onRunNow(): void;
  onStopRun(runId: string): void;
  onToggle(): void;
  pending: ReadonlySet<string>;
  projectAgent: string;
  task: ScheduledTask;
}) {
  const latest = task.runs[0];
  const running = isScheduledRunActive(latest);
  const next = nextRunLabel(task, now);
  return (
    <li className="flex items-start gap-3 border-b border-border/50 px-4 py-3 last:border-b-0">
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex min-w-0 items-center gap-2">
          <button
            className={cn(
              'min-w-0 cursor-pointer truncate text-left text-body font-medium text-foreground hover:underline',
              focusRing(shapeTokens.item),
            )}
            onClick={onEdit}
            type="button"
          >
            {task.name || 'Unnamed task'}
          </button>
          {hasDraft && <span className="shrink-0 text-caption text-muted-foreground">Draft</span>}
        </div>
        <p className="m-0 min-w-0 text-caption break-words text-muted-foreground">
          {scheduleLabel(task.time)} · {projectAgent}
        </p>
        {task.problem ? (
          <FailureLine announce={false} className="m-0" tone="input">
            {task.problem}
          </FailureLine>
        ) : (
          <p className="m-0 text-caption text-foreground">
            {next ?? 'Off. Switch it on to run every day.'}
          </p>
        )}
        {latest ? (
          <ScheduledRunStatus onOpenChat={onOpenChat} run={latest} />
        ) : (
          <p className="m-0 text-caption text-muted-foreground">Not run yet</p>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-3">
        {running && latest ? (
          <Button
            className="shrink-0"
            disabled={pending.has(`stop:${task.id}`)}
            onClick={() => onStopRun(latest.runId)}
            size="compact"
            variant="tertiary"
          >
            Stop
          </Button>
        ) : (
          <Button
            className="shrink-0"
            disabled={task.problem !== null || pending.has(`run:${task.id}`)}
            onClick={onRunNow}
            size="compact"
            variant="tertiary"
          >
            Run now
          </Button>
        )}
        <Switch
          checked={task.enabled}
          disabled={task.problem !== null || pending.has(`switch:${task.id}`)}
          label={`Run ${task.name || 'this task'} every day`}
          labelHidden
          onToggle={onToggle}
        />
      </div>
    </li>
  );
}
