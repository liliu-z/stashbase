# Project Entry and Lifetime

## Scope

Open, Create, Recent, and Gallery Copy converge on one local
project identity and window decision. Entry is complete when the workspace is
usable. Agent setup and file preparation proceed independently.

## Shared Rules

- Identity follows the directory, not its display name. Distinct directories
  may share a name; aliases of one directory reuse one project.
- Apply the window rule in order: focus the project's existing window; otherwise
  reuse the initiating Welcome window; otherwise open another window.
- Repeated or superseded requests cannot create duplicate copies or windows.
  Existing work remains available until a replacement entry succeeds.
- When no kept document tabs are restored, open a readable `index.html` directly
  in the project root as a kept initial tab, falling back to a readable root
  `README.md`. Nested files do not qualify. Existing tabs and navigation begun
  during entry take priority; later listing refreshes never reopen the landing
  tab after it is closed.
- A [scheduled run](scheduled-tasks.md#quiet-by-design) is not an entry request and
  never takes focus. It uses the project's existing window; otherwise it opens one out
  of sight, never reusing Welcome, and shows it, still without focus, the next time the
  reader comes back to StashBase.
- Startup reopens the projects the previous run's windows showed, one window
  each, with their saved work. Once every window was closed while the app kept
  running, the last project closed stands in. With nothing to reopen, startup
  reaches Welcome; a project that can no longer be entered leaves its window on
  Welcome. Startup never seeds projects or native instruction files. Only
  explicit removal forgets registration.
- An occupied window keeps its project. Its sidebar's project name opens a
  switcher: recent projects, Show in Finder (the platform's file-manager name)
  for the current project's folder, then Open and Create.
  Each entry follows the window rule, so another project opens in its own window
  or focuses the window already showing it. File → New Window still opens Welcome, which
  also offers removal; keep that menu visible on Linux.
- Removing a project preserves source files and separately registered nested
  projects. It retires that project's background work and disables sending in
  retained conversations; it never moves them into another project.

## Entry Differences

| Entry | Work before the shared entry decision |
|---|---|
| Open existing | Select an existing directory through the system picker (or drop one on Welcome). Existing folders are opened as-is without writing starter files. An empty project is valid. Before registering an unregistered directory, StashBase runs a bounded advisory check for broad system/home/personal roots (zero-I/O path match) or unusually large visible trees (stopped after more than 3,000 visible files and directories combined, or at the probe time budget) and asks the reader to choose a narrower project subfolder or open anyway; already-registered projects and failed probes proceed without interruption. |
| Create new | Confirm a project name, location, and optional pluggable modules (0, 1, or many). StashBase fetches the shared starter shell (`modules/_base/` from `modules.json`, falling back seamlessly to the built-in starter when offline) with `README.md`, `AGENTS.md`, `CLAUDE.md`, `context/me.md`, and `workflows/setup.md`. With one or more modules selected, StashBase also downloads each module archive into staging, lays each module directly at the project root (`<dir>/`) without packaging files (`module.json`, `base.json`, `cover.*`), links `@<dir>/AGENTS.md` in root `AGENTS.md`, chains module setup in `workflows/setup.md`, lists installed modules in the unified root `README.md` Project Guide, merges optional schedules (switched off) into `.schedules.json`, registers the project, and enters it. Existing destinations and colliding module folders are refused without overwriting files. |
| Welcome folder drop | Drop one local directory onto Welcome; preload resolves its path from the dropped `File` and main confirms it is a directory. Multi-item and non-directory drops are refused before entry; drops stay disabled while another entry or removal dialog is active. |
| Recent | Shown beside Start; resolves a remembered directory and retains the record if unavailable. Each row opens on click, shares one right-click and `"…"` menu (reveal in file manager, and remove from recent without deleting files), and gains a compact header filter toggle once the list exceeds the visible rows. |
| Gallery Module | Browse pluggable modules and choose **Use in new project**, which opens **Create new** with that module pre-selected (so it can be used alone or combined with additional modules). Nothing downloads before confirmation. |
| MCP-created project | Explicit authorized creation registers a folder. Opening it follows ordinary entry; existing conversations keep their project. |

The location starts where the last copy was created while that directory
still exists, otherwise in the folder home, and the system folder picker
changes it. Gallery Copy requires neither a local Git
installation nor a GitHub account. A copy contains project files without the source repository’s
Git metadata or history; later upstream changes do not update it. Repositories
using submodules or Git LFS remain unsupported.

## Failure and Recovery

- Checking a registered project must not wait for an unrelated unavailable
  directory. A missing project keeps its membership and can recover when its
  directory returns; malformed registry entries never grant access.
- A chosen location that no longer exists is refused before any download.
- New-copy conflicts preserve the destination and the proposed name. Choose
  another name or explicitly open the existing folder; never silently merge or
  overwrite. Existing directory names do not inherit new-copy naming restrictions.
- Copy failure cleans only work owned by the attempt. A retained usable copy is
  reported; entry failure retries entering that copy without another download.
- Unknown outcomes must be resolved before repeating a mutation. A matching
  directory name alone does not establish successful acquisition.
- Cancel preserves existing folders, picker-created folders, and committed copies.
  Failed removal remains recoverable; source deletion is a separate operation.

## Related Journeys

[J01](../journeys/README.md#j01-complete-onboarding-and-reach-first-value),
[J02](../journeys/README.md#j02-add-and-open-a-folder),
[J10](../journeys/README.md#j10-turn-a-local-project-into-durable-agent-assisted-work),
[J11](../journeys/README.md#j11-turn-a-conversation-into-a-project),
[J13](../journeys/README.md#j13-use-a-module-from-the-gallery),
[J14](../journeys/README.md#j14-run-a-scheduled-task-in-a-project).

Work preservation: [files](project-files.md#saving-and-release) and
[sessions](agent-sessions.md). Implementation ownership:
[project boundary](../../code-review/architecture.md#project-scope-and-paths).
