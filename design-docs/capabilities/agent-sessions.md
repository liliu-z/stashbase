# Agent Sessions

## Scope

Chat mode and the Documents agent pane share conversation identity, execution,
and unfinished requests. StashBase Agent, Codex, Claude, and Antigravity expose
their actual capabilities through this common experience.

## Identity and Continuity

- A conversation belongs to a project, agent, and native session. Restore it
  once; duplicate titles are valid, and automatic naming never replaces a manual
  title.
- Codex conversations allow one local native writer across windows; reconnecting
  awaits a retiring writer, and opening an already-owned chat explains the
  conflict without interrupting or replaying work.
- Blank chats may be reused; drafts, context, queued requests, and started
  transcripts stay reachable across navigation and mode switches.
- Switching agents before the first send preserves the draft, clears the skill
  choice, and applies the newly selected agent's preferences. Switching after a
  chat starts creates a new conversation without transferring history.
- Project removal stops active work, retains transcripts, and disables sending;
  conversations never migrate across projects.
- Antigravity exposes no readable native history, so StashBase records the
  Antigravity chats it starts (project, title, displayed turns); restoring
  resumes that native conversation, and removing it deletes only StashBase's
  record.

## Choice and Readiness

- A project keeps its explicitly chosen agent; unchosen projects inherit the
  user's latest explicit selection across restarts, defaulting to **StashBase
  Agent** when none exists. Readiness, model/effort changes, and history restore
  never overwrite this choice. [Account and Settings](account-settings.md) owns
  credentials; [Chat](../journeys/chat.md#first-send) owns first-send flow.
- Setup acknowledgement is not readiness, and standalone setup never sends a
  draft. Only the still-current submission that explicitly requested access
  continues once setup succeeds; edits or cancellation reject late completion.
- After a StashBase Agent turn, StashBase may prewarm one idle local runtime for
  the next chat without creating a conversation, sending model calls, or
  consuming credits.

## Voice Typing

- Chat and the Documents agent pane share offline English dictation regardless
  of the selected agent or account. The offline speech model downloads on demand
  (not automatically at launch) with inline progress, Stop/Resume, and Retry at
  the microphone control and in [General settings](account-settings.md#settings-organization).
  System microphone permission is requested only when starting capture.
- While recording, the existing draft stays visible and locked until Stop
  releases the microphone and appends the transcribed text as one undoable edit
  (never auto-sending). Dictating during an agent reply preserves normal Send /
  Queue behavior.
- There is no fixed duration cap; slow inference or storage limits stop capture
  with an explicit incomplete-recording explanation. Silence, refusal, device
  loss, failure, or Escape preserve the typed draft, and failed transcription
  offers Retry, Keep completed text, and Discard. Audio stays local and
  temporary recordings are deleted after use.
- Only one recording runs across windows; navigating away stops capture and
  finishes into the original chat. Closing a chat/window or installing an update
  requires resolving active voice work first (chat drafts have no crash journal).

## Submission and Execution

### Context, Attachments, and Replies

- Reads and searches default to the conversation's project; built-in Agents use
  native Write/Edit tools for text changes (in-project and explicitly requested
  external targets under runtime permissions, without expanding project MCP
  scope or turn review) and use StashBase MCP for `search_project`, `read_file`,
  `create_interactive_note`, `move_file`, and `delete_file` (with native
  deletion fallback when unavailable, unsupported, or external). External MCP
  clients retain the full project tool set.
- On Send, capture text, context, and choices and clear the composer into a
  pending user message until transport acceptance. Refusal or cancellation
  restores the draft only if the composer is still empty; uncertain delivery
  forbids automatic resend.
- The Documents agent pane attaches the active readable document as derived
  context (shown as a dashed `<name>` chip with a `Current document · <path>`
  tooltip so it stays distinct from explicit attachments, removable until
  another document comes to front) and freezes it on send/queue/steer; Chat mode and New tab add no current
  document. `@` file suggestions rank open documents, the active document's
  directory, and project root ahead of deeper or archived copies, showing full
  relative paths when names collide. Explicit drags from Files attach exact
  paths (including code/config) without indexing. Workspace drops outside the
  composer open the file in place and transiently attach it to the adjacent
  chat while its tab is active.
- **Ask agent** binds a Markdown or table selection as a **passage** chip (up to
  6,000 characters), closes the selection toolbar, and focuses the composer.
  Clicking a passage chip locates the unambiguous match in Documents; active
  chat passages keep non-serialized reference highlights in the document that
  track surrounding edits and invalidate if the quoted words change.
- Runtimes that support attachments accept local files via picker, drop, or
  paste (with image lightbox preview); StashBase Agent sends up to 10 files /
  8 MiB inline (images/PDFs natively; DOCX/XLSX/ODS as bounded extracted text)
  without cloud storage or project import, failing visibly on oversize files
  without silent truncation.
- Replies stay in Chat by default—local file edits require a user request or an
  applicable loaded project workflow. Requested writing defaults to Markdown
  (or a blank HTML interactive note for custom interactive layouts). Replies
  render inline/block math (`$...$` / `$$...$$`, leaving prices literal) and
  `mermaid` diagrams, give fenced blocks a dedicated Copy action, and turn
  `#:~:text=` and Antigravity file citations into project file links.

### Turns, Queues, and Continuity

- One turn runs per chat. Submitting a message while a turn is running queues it
  consistently across every runtime. Queued items edit in place (preserving
  order and holding automatic advancement while editing), reorder, delete, and
  dispatch immediately via **Send now (`→`)** without disturbing the composer's
  current draft. Queued follow-ups advance automatically after a completed turn;
  **Stop**, failure, refusal, or expired disconnect holds the queue until the
  user sends an item explicitly.
- On runtimes that support mid-turn follow-ups (Claude, Codex), **Send now**
  steers a non-skill queued item directly into the active turn (unread
  follow-ups return to the queue head when the turn stops or ends); on runtimes
  without mid-turn steering (Antigravity, StashBase Agent), **Send now**
  interrupts the current turn and dispatches that item once cancellation
  settles. Waiting on a background subagent remains part of the active turn.
- A ready chat keeps its native session alive for 30 seconds on unexpected
  window disconnect, replaying missed events on reconnect. Approvals and Stop
  require host receipt confirmation; expired or unconfirmed disconnects surface
  an uncertain-outcome state for explicit review without auto-resending.

### Models, Skills, Notifications, and Permissions

- **Model & thinking effort:** remembered per project and agent alongside
  cross-project defaults (an explicit reset to Default overrides inheritance);
  restoring history keeps native settings without overwriting preferences.
  Models and effort adjust between turns. StashBase Agent uses the hosted
  service's current default model (no model/effort selector; native sub-agents
  disabled).
- **Skills:** StashBase Agent discovers skills only inside the bound project
  (`.agents/skills`, `.claude/skills`, `.opencode/skills`, `.opencode/skill`),
  preferring project `AGENTS.md` → `CLAUDE.md` → `CONTEXT.md`. Native runtimes
  keep their own discovery rules.
- **Background notifications & tray:** pending approvals, clarifying questions,
  and completed/failed turns notify while the app is in the background (user
  stops stay quiet; names only project/chat, never tool inputs or file text).
  Clicking focuses the owning window and target without granting permission. The
  system tray lists live running sessions independently of notification
  switches.
- **Permission modes (Auto & Turbo):** every runtime offers **Auto** (default)
  and **Turbo**, persisted per project and globally in **Settings → Agents**:
  - **Auto** passes ordinary project reads/listings, project document writes,
    and safe read-only commands/web reads; destructive moves/deletes, shell
    execution, external targets, sensitive paths (`.env`, keys), and unfamiliar
    tools show the approval card (**Reject**, **Allow** with optional per-chat
    or runtime-offered scopes, and **Never ask (Turbo)**, which switches to
    Turbo and remembers it for the project just like the composer picker).
    Clarifying questions (`AskUserQuestion`) always stay interactive.
  - **Turbo** runs tool calls without prompting (including sensitive reads),
    while protected workspace directories (`.git`, `.hg`, `.stashbase`) stay
    unwritable and clarifying questions remain interactive.
  - Approval resolution preserves transcript scroll position; Stop, mode change,
    or turn end cancels unanswered cards without rolling back completed edits.
  - Completed-turn process folding follows [Chat](../journeys/chat.md#flow) and
    requires an observed successful completion.

## Scheduled Runs

A [scheduled task](scheduled-tasks.md) runs through this same session/send
contract without taking window focus or opening interactive access dialogs.

## Failure and Recovery

- Preserve usable history, partial output, and unsent drafts across failures.
  Distinguish setup/account repair, outdated runtimes, provider limits,
  transport loss, and turn failure so recovery targets the real cause.
- **Auth & version refusals:** prompt sign-in or in-place runtime update without
  losing drafts or replaying failed turns (an outdated runtime update from a
  failed turn reconnects and resends that refused request; an outdated app opens
  General settings). Proactive runtime update offers appear in the model picker
  when background release checks detect a newer version.
- **Try StashBase Agent:** native access prompts, account refusals and
  exhausted provider plans can offer a one-off switch. Signed-out readers
  see the free monthly credit offer. For signed-in readers, the offer and
  the provider menu show the percentage of monthly credits left. When
  only bonus credits remain, show the percentage of the current bonus
  entitlement left. Label a positive balance below 1% as **<1%**.
  Hide the offer for zero or unknown balances. Keep manual switching
  available and show 0% only for a confirmed zero. Avoid the offer on transient
  rate limits, network errors, uncertain outcomes and hosted failures.
  Keep the preferred agent. Before the first send, switch in place. After
  a refusal in a started chat, copy only that request and its references
  into a new draft for review. Leave history, provider skills, queued work
  and unrelated drafts with the original agent. Never send automatically.
- **History & cleanup failures:** an uninstalled agent shows an installation
  prerequisite rather than empty history; failed history loads offer Retry and
  never wipe loaded chats. Cleanup failures never crash the app or mask a
  timeout as success.
- **Context overflow & transient broker recovery:** StashBase Agent compacts
  text-only overflows proactively (capped at 200k tokens locally, hiding
  internal summaries). Unread image/PDF overflows stop before compaction so
  attachments are never silently discarded, offering **Continue in a new chat**
  with editable excerpts (never auto-sending). Empty pre-output responses or
  pre-output stream drops retry without repeating completed file writes, and
  hosted model requests enforce response-header, stream-idle, and
  no-output-progress stall timeouts (so heartbeat-only connections stop cleanly
  with explicit Stop/Retry instead of hanging indefinitely or auto-retrying
  completed writes). Post-output stream drops or idle timeouts preserve
  streamed text and fail visibly with a terminal interruption (never
  auto-retrying after partial output). While a turn waits silently past 20 s
  without new content or tool progress, the live indicator surfaces an explicit
  waiting notice; while a runtime backs off to retry
  (StashBase Agent, Claude, or Codex), the live turn indicator displays the
  temporary retry status and countdown without cluttering durable transcript
  history. Antigravity's known post-completion repeated stream-interruption
  error downgrades to a notice only when the current turn explicitly confirmed a
  complete main reply with no unfinished work.
- **Uncertain outcomes & reuse:** reconnect to inspect uncertain outcomes before
  continuing. Reconnecting settles in-flight tools from the dropped turn, and
  stopped or interrupted turns keep a visible stopped indicator below their
  previous tool calls both live and when replayed from history. **Retry**
  resends the exact retained submission after rechecking context; **Reuse
  message** prepares a new turn without truncating history or overwriting
  another draft (expired attachment bytes cannot be restored from history).

## Related Journeys

[J01](../journeys/README.md#j01-complete-onboarding-and-reach-first-value),
[J06](../journeys/README.md#j06-start-and-continue-an-agent-chat),
[J07](../journeys/README.md#j07-converge-chat-into-a-document),
[J10](../journeys/README.md#j10-turn-a-local-project-into-durable-agent-assisted-work),
[J11](../journeys/README.md#j11-turn-a-conversation-into-a-project),
[J12](../journeys/README.md#j12-build-wiki-pages-from-a-local-folder),
[J14](../journeys/README.md#j14-run-a-scheduled-task-in-a-project).

[Agent boundary](../../code-review/architecture.md#agent-sessions-and-permissions)
owns runtime integration and permissions; [Project Files](project-files.md) owns
file results, and [Project Context](project-context.md) owns source evidence.

## Project prompt shortcuts

The project root may contain `.shortcuts.json`, hidden by default in Files and
excluded from keyword search. Authorized file tools can read and edit it.

```json
{"shortcuts":[{"id":"post-ideas","label":"Post ideas","prompt":"What should I post?"},{"label":"Set me up"}]}
```

Use up to 30 shortcuts, with labels up to 80 characters and optional plain-text
prompts up to 32,000 characters. Omitted prompts follow the current label. IDs
follow scheduled task syntax. Missing IDs derive from labels with numeric suffixes
for collisions. Reads never persist generated IDs. Editing persists the selected
ID and retains unknown fields. Missing or blank files are empty. Invalid entries
are reported individually. Unreadable or malformed files block changes.

Module defaults are written only when creating a project. Opening an existing
project never seeds or restores shortcuts, even if the file is missing. Use
**Add shortcut** to opt in or create the file explicitly.

The renderer reads the active project's versioned list on opening Shortcuts
and while showing an empty chat. Visible lists refresh every three seconds.
Closing the project or hiding the chat pane stops refreshes even if the session
remains mounted. A reopened project gets a new query scope.
Each change checks the original file version before writing.
