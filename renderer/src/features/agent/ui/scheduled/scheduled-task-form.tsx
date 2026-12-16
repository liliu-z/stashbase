/**
 * Writes a new scheduled task or edits one, in the task list's own page: its
 * name, its daily time, the Agent that runs it and what to do. The task file
 * is never shown; this form is how a reader reads and changes it.
 */
import { ChevronRight } from 'lucide-react';
import { useEffect, useId, useState } from 'react';

import { Button } from '@/components/ui/button';
import { Disclosure } from '@/components/ui/disclosure';
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/components/ui/select';
import { AGENT_ORDER, agentLabel } from '@/features/agent/domain/agent-catalog';
import type { AgentScopeEnvironment } from '@/features/agent/domain/context';
import {
  derivedTaskName,
  draftProblem,
  emptyTaskDraft,
  taskDraft,
  type ScheduledTask,
  type ScheduledTaskDraft,
} from '@/features/agent/domain/scheduled-tasks';
import type { AgentId } from '@/features/agent/domain/session';
import { FOCUS_RING_FALLBACK, FOCUS_RING_TINT, focusRing } from '@/lib/focus-ring';
import { shapeTokens } from '@/lib/shape-context';
import { cn } from '@/lib/utils';
import type { FailureView } from '@/shared/domain/feature-error';
import { FailureLine, FailureNotice } from '@/shared/ui/failure-notice';

import { ScheduledPromptField } from './scheduled-prompt-field';

const OUTLINE_INPUT_CLASS = cn(
  'block h-9 w-full bg-transparent px-3 text-body text-foreground ring-1 ring-border transition-all duration-fast outline-none placeholder:text-muted-foreground hover:ring-foreground/25 focus:bg-card focus:ring-1 disabled:opacity-50',
  FOCUS_RING_FALLBACK,
  FOCUS_RING_TINT,
  shapeTokens.input,
);
const LABEL_CLASS = 'text-caption text-muted-foreground';
const PROJECT_AGENT = 'project';

function sameDraft(left: ScheduledTaskDraft, right: ScheduledTaskDraft): boolean {
  return (
    left.name === right.name &&
    left.time === right.time &&
    left.prompt === right.prompt &&
    left.agent === right.agent &&
    left.files.length === right.files.length &&
    left.files.every((file, index) => right.files[index] === file)
  );
}

export interface ScheduledTaskFormDraftState {
  readonly draft: ScheduledTaskDraft;
  readonly opened: ScheduledTaskDraft;
}

export interface ScheduledTaskFormProps {
  environment: AgentScopeEnvironment | null;
  failure: FailureView | null;
  /** Unsaved edits preserved across Back navigation for this task. */
  initialDraft?: ScheduledTaskFormDraftState | null;
  /** True for a task being edited that has since left the task file. */
  missing: boolean;
  onCancel(): void;
  onDelete(): void;
  onDiscard?(): void;
  onDraftChange?(state: ScheduledTaskFormDraftState | null): void;
  onSave(draft: ScheduledTaskDraft, options?: { enable?: boolean }): void;
  /** Which Agent "the project's Agent" currently means. */
  projectAgent: AgentId;
  saving: boolean;
  /** The task as the file now states it; null for a new one. */
  task: ScheduledTask | null;
}

export function ScheduledTaskForm({
  environment,
  failure,
  initialDraft = null,
  missing,
  onCancel,
  onDelete,
  onDiscard,
  onDraftChange,
  onSave,
  projectAgent,
  saving,
  task,
}: ScheduledTaskFormProps) {
  const latest = task ? taskDraft(task) : null;
  const [opened, setOpened] = useState<ScheduledTaskDraft>(
    () => initialDraft?.opened ?? latest ?? emptyTaskDraft(),
  );
  const [draft, setDraft] = useState<ScheduledTaskDraft>(() => initialDraft?.draft ?? opened);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [showOptions, setShowOptions] = useState(
    () => task !== null || Boolean(initialDraft?.draft.name || initialDraft?.draft.agent),
  );
  const ids = {
    agent: useId(),
    name: useId(),
    note: useId(),
    options: useId(),
    prompt: useId(),
    time: useId(),
  };
  const dirty = !sameDraft(draft, opened);

  // The form follows the task file until the reader changes something; from
  // then on their edit stands, and the form says when the file moved under it.
  if (latest && !dirty && !sameDraft(latest, opened)) {
    setOpened(latest);
    setDraft(latest);
  }
  useEffect(() => {
    onDraftChange?.(dirty ? { draft, opened } : null);
  }, [dirty, draft, onDraftChange, opened]);
  const changedUnderneath = latest !== null && dirty && !sameDraft(latest, opened);

  const problem = draftProblem(draft);
  const submit = (enable?: boolean) => {
    const name = draft.name.trim() || derivedTaskName(draft.prompt, draft.files);
    const next = missing
      ? { ...draft, id: undefined, name }
      : { ...draft, id: task?.id ?? draft.id, name };
    onSave(next, enable === undefined ? undefined : { enable });
  };
  // Following the project and pinning one Agent are different choices even
  // when they name the same Agent today, so each says which it is.
  const agentItems = [
    { label: `Follow this project (now ${agentLabel(projectAgent)})`, value: PROJECT_AGENT },
    ...AGENT_ORDER.map((id) => ({ label: `Always ${agentLabel(id)}`, value: id })),
  ];

  return (
    <>
      <div className="flex flex-col gap-3">
        <div className="flex flex-col gap-1">
          <span className={LABEL_CLASS} id={ids.prompt}>
            What to do
          </span>
          <ScheduledPromptField
            describedBy={ids.prompt}
            disabled={saving}
            environment={environment}
            label="What to do"
            onChange={({ files, text }) => setDraft({ ...draft, files, prompt: text })}
            value={{ files: draft.files, text: draft.prompt }}
          />
          <p className="m-0 text-caption text-muted-foreground">
            Mention a file with @, such as a workflow. Each run reads it as it is then.
          </p>
        </div>
        <label className="flex flex-col gap-1" htmlFor={ids.time}>
          <span className={LABEL_CLASS}>Every day at</span>
          <input
            aria-describedby={ids.note}
            className={cn(OUTLINE_INPUT_CLASS, 'w-36')}
            disabled={saving}
            id={ids.time}
            onChange={(event) => setDraft({ ...draft, time: event.target.value })}
            required
            step={60}
            type="time"
            value={draft.time}
          />
        </label>
        <p className="m-0 text-caption text-muted-foreground" id={ids.note}>
          Runs only while StashBase is open. A run missed while it was closed or asleep is listed as
          missed and does not run later.
        </p>
        <div className="flex flex-col gap-2">
          <button
            aria-controls={ids.options}
            aria-expanded={showOptions}
            className={focusRing(
              cn(
                'flex cursor-pointer items-center gap-1 self-start text-caption text-muted-foreground outline-none hover:text-foreground',
                shapeTokens.item,
              ),
            )}
            onClick={() => setShowOptions((current) => !current)}
            type="button"
          >
            <ChevronRight
              aria-hidden
              className={cn(
                'size-3.5 transition-transform duration-fast',
                showOptions && 'rotate-90',
              )}
            />
            <span>More options</span>
          </button>
          <Disclosure className="flex flex-col gap-3" id={ids.options} open={showOptions}>
            <label className="flex min-w-0 flex-col gap-1" htmlFor={ids.name}>
              <span className={LABEL_CLASS}>Name</span>
              <input
                className={OUTLINE_INPUT_CLASS}
                disabled={saving}
                id={ids.name}
                maxLength={120}
                onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                placeholder={derivedTaskName(draft.prompt, draft.files) || 'Daily brief'}
                value={draft.name}
              />
            </label>
            <div className="flex flex-col gap-1">
              <label className={LABEL_CLASS} htmlFor={ids.agent}>
                Agent
              </label>
              <Select
                disabled={saving}
                items={agentItems}
                onValueChange={(value) =>
                  setDraft({
                    ...draft,
                    agent: value === PROJECT_AGENT ? null : (value as AgentId),
                  })
                }
                value={draft.agent ?? PROJECT_AGENT}
              >
                <SelectTrigger className="w-full sm:w-72" id={ids.agent} />
                <SelectContent>
                  {agentItems.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </Disclosure>
        </div>
      </div>
      {missing && (
        <FailureLine className="m-0" tone="input">
          This task is no longer in the task file. Saving adds it back.
        </FailureLine>
      )}
      {changedUnderneath && !missing && (
        <FailureLine className="m-0" tone="capability">
          This task changed in its file while you were editing. Saving keeps your version.
        </FailureLine>
      )}
      {failure && <FailureNotice className="m-0" failure={failure} />}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {task && !missing && (
          <Button
            className="mr-auto"
            disabled={saving}
            onClick={() => (confirmingDelete ? onDelete() : setConfirmingDelete(true))}
            variant="ghost"
          >
            {confirmingDelete ? 'Delete for good' : 'Delete'}
          </Button>
        )}
        {dirty && onDiscard && (
          <Button disabled={saving} onClick={onDiscard} variant="ghost">
            Discard changes
          </Button>
        )}
        <Button onClick={onCancel} variant="ghost">
          Back
        </Button>
        {task === null ? (
          <>
            <Button
              disabled={problem !== null || saving}
              onClick={() => submit(false)}
              variant="tertiary"
            >
              Save without enabling
            </Button>
            <Button
              disabled={problem !== null || saving}
              loading={saving}
              onClick={() => submit(true)}
            >
              Save &amp; enable
            </Button>
          </>
        ) : (
          <Button
            disabled={problem !== null || (!dirty && !missing) || saving}
            loading={saving}
            onClick={() => submit()}
          >
            Save
          </Button>
        )}
      </div>
    </>
  );
}
