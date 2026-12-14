# Scheduled Tasks

## Scope

A scheduled task is recurring work a project asks of its agent: at a set local time
every day, a new chat starts in the project with a request the reader wrote once. A
daily brief that follows a workflow file in the project is the typical case. This
document owns why scheduled tasks work the way they do and the rules that follow from
it. [J14](../journeys/README.md#j14-run-a-scheduled-task-in-a-project) is the user
journey; [Engineering Boundaries](../../code-review/architecture.md#scheduled-tasks)
owns how the work is split between processes.

StashBase is an IDE for writing, so a scheduled task is held to the standard of
everything else in a project: its definition is an ordinary file the reader owns, its
result is an ordinary chat, and the reader can always see what it did and what it will
do next.

## Principles

### The framework sends a request at a time; the work is content

The app does one thing: at the task's time, it starts a chat and sends the task's
request. What that request does lives in the project, usually as a workflow file the
task mentions, not in app code. A daily brief, a weekly review, or a reading digest is
a file a template ships or the reader writes; none needs a release of StashBase.

- A task's request is text, project files mentioned with `@`, or both, written in the
  same field as a Chat message. A task that only mentions files asks the agent to
  follow them, so a reader never has to decide whether a file is a workflow, a skill,
  or a checklist.
- A task stores file paths, never their contents. Each run reads the files as they
  are at that moment, so improving a workflow improves the next run.

### A run executes deterministically in unattended Turbo mode

A scheduled task runs directly in the Node host on the project's chosen Agent
(or the task's own Agent), using unattended **Turbo** mode so a due task runs
to completion without waiting at a keyboard for approval clicks or opening a
hidden window. Protected project write guards (such as `.git` and `.stashbase`)
remain enforced.

- The host resolves the task's Agent, preferred model, and named `@file`
  references through the same file-context resolution (`Attached files:`) used
  by ordinary Chat before starting; a missing or unavailable file (such as an
  undownloaded cloud placeholder) or unready Agent fails the run immediately
  with a clear reason beside the task. Renaming or moving a referenced file
  updates structured `files[]` references (and exact `@path` mention tokens) in
  `.schedules.json` alongside Markdown/HTML links while leaving unrelated prose
  and unknown fields intact.
- Its title is the task's name and the day, such as "Daily brief · Oct 16",
  saved onto the native conversation history so the reader can open and review
  it from Chat at any time.
- If a runtime raises an interactive clarifying question while unattended, the
  runner declines it and settles the run cleanly rather than hanging indefinitely.
- Enabling a task on this computer authorizes deterministic unattended execution
  even if the task's definition in `.schedules.json` is updated later; switches
  and run history remain strictly machine-local so copying a template never
  enables a task automatically.

### Definitions travel with the project; switches and history stay on the computer

A task's definition is part of the project: it lives in the project root's
`.schedules.json`, it is copied with a template, and it syncs with the folder. Whether
a task is switched on, and the record of its runs, belong to the computer that runs it.

- Copying a template, syncing a folder, or writing `.schedules.json` through an
  agent never switches its tasks on, so nothing spends agent credits until the
  reader decides it should.
- A folder synced to two computers is not run twice: each computer has its own switch.
- Creating a new task in the task list offers **Save & enable** alongside
  **Save without enabling**; editing an existing task preserves its current
  switch state, keeps unsaved edits across **Back**, and offers **Discard
  changes** when modified. The page header states that tasks run in Turbo mode
  without asking for approval while StashBase is open.

### The file is the source; the list is its view

The reader reads and changes tasks through the task list, never through the JSON. The
list and the file stay one thing:

- The list follows the file while it is open, so a task a template or the agent wrote
  appears without reopening anything.
- An edit in the list rewrites only its own task, against the version it read. It
  keeps every field it does not know, at the top level and in the task, so templates
  can carry their own notes.
- A file the list cannot read as tasks is never overwritten from the list. The list
  says what is wrong; a task the file states badly is listed with the reason it
  cannot run, and the rest still run.
- The file is hidden in Files unless hidden files are shown, and is never searchable
  project material. Agents write it with the ordinary file tools.
- A slow or unavailable project does not hold up other projects' tasks. Its list
  reports the read problem and checks again later without changing definitions,
  switches, or run history. Recovery keeps the same on-time window and never
  replays an occurrence that may already have started.

### Control comes from seeing everything

The common failure of scheduled work is not knowing: whether it ran, how it went, and
whether it will run tomorrow. The task list answers all three at a glance, so a reader
never has to open a chat or a log to find out.

- The task list is always a list that stands in the chat's place, from **Scheduled
  tasks** in the Chats sidebar or its button in the chat pane's header beside
  Documents. With no tasks it is an empty list, never a prompt saying there is
  nothing. Opening any chat brings the chat back.
- Each task says when it runs next, or that it is off and will not run.
- Each task shows one of four user-visible run states: **Running** (preventing
  duplicate launches and offering **Stop**), **Finished** (with a reply excerpt
  and **Open chat**), **Failed** (with the reason and **Run now**), or **Missed**
  (with the missed days).
- A finished run quotes the start of the agent's last reply. A turn can end normally
  and still say it could not do the work, so "finished" alone would claim more than
  the app knows.
- A collapsible **Run history** (collapsed by default so the latest run is not
  repeated beneath each task) lists every recent run with its time, its outcome,
  its reason when it failed, and a way into its chat. Days a task missed are one
  entry that says which days, and that StashBase was closed or asleep then.
- A chat a task started carries a clock in the chat list, so it reads as the task's
  and not as one the reader started.
- How a run's first turn ended is kept once it settles, so the outcome is still there
  after a restart. A run interrupted by app shutdown reads as failed while keeping
  its chat link when a session existed.

### Quiet by design

A scheduled run must never take focus or open a hidden window. Runs execute
directly in the Node host without interrupting the reader's active chat or app.
- Its chat notifies like any other chat, under the reader's notification settings:
  only while StashBase is in the background, for a finished or failed turn or a
  pending approval or question. There are no unread markers; the day's chat at the
  top of the list and the task list itself are where results are found.

### Runs happen only while StashBase is open

StashBase runs no background service, tray process, or operating-system scheduler.
This keeps every run inside the app the reader can see and control, with the same
permissions and windows as their own work.

- The form says so beside the time.
- A run starts within five minutes of its time, which covers the first check after
  launch and waking just after the time. One that cannot, because the app was closed
  or the computer slept, never runs late: a daily result that arrives hours later is
  stale. It is listed as missed, and the task runs at its next time. A task runs at
  most once a local day, and never for a time before it was switched on, so turning a
  task on in the afternoon does not run the morning's occurrence.

### Nothing asks a reader who is not there

A run cannot open a sign-in prompt, an installer, or a dialog. When it cannot start,
it fails and says why, and the reason waits in the list:

- An agent that needs sign-in or setup.
- A send the ordinary checks refuse, such as a mentioned file no longer in the project.
- A chat that does not start in time, or a window that closed first.

A failed run is never retried automatically. **Run now** starts a run on request and
does not move the task's next scheduled run.

### Each occurrence runs at most once

A run that might have started is never sent again. Each scheduled occurrence is
claimed once before anything starts, a run's outcome only moves forward, and a run
left starting when StashBase closed reads as failed rather than as one to repeat.

## Task File

`.schedules.json` at the project root holds a `tasks` list. Each task has:

| Field | Meaning |
|---|---|
| `id` | Stable within the file. The list derives it from a new task's name. |
| `name` | What the list and the run's chat title call it. |
| `time` | Local 24-hour `HH:MM`, every day. |
| `prompt` | The request, which may mention files with `@`. |
| `files` | Project-relative paths the request follows. |
| `agent` | `default` (StashBase Agent), `claude`, `codex`, or `antigravity`. The display name `StashBase Agent` is also accepted. Omit the field to use the project's agent. |

Other fields are kept as they are. [Using StashBase](../../docs/using-stashbase.md#schedule-tasks)
shows the format to readers.

## Limits and Open Questions

- Tasks run every day; there are no weekday or interval schedules yet.
- A run's outcome after its window closed is not followed; the chat holds it.
- Agents learn the file format from the user guide or an existing file; StashBase's
  own agent instructions do not describe it, which keeps every session's prompt
  unchanged. Whether a short description is worth that cost is open.

## Related Journeys

[J14](../journeys/README.md#j14-run-a-scheduled-task-in-a-project).

[Agent Sessions](agent-sessions.md) owns how every chat runs; [Project Files](project-files.md)
owns file rules; [Project Entry](project-entry.md) owns which window shows a project.
