# Project Files

## Scope

Documents, agent tools, external MCP, and file import operate on ordinary local
files. They share source identity and content-preservation rules while keeping
access and editing capabilities explicit per surface.

## Format Capability Matrix

| Source | Documents mode | Retrieval text | Agent/MCP content access |
|---|---|---|---|
| Markdown | Read/edit; new drafts use Markdown | Source text | Read/write source |
| Plain text (`.txt`) | Read; edit valid UTF-8 | Decoded source text | Read; write valid UTF-8 |
| Subtitles (`.srt`, `.vtt`) | Read-only text | UTF-8 source lines including timestamps (`notes` category) | Read/write UTF-8 source by exact path |
| JSON | Read-only outline, or source text editing | Source text | Read/write source |
| HTML | Preview; authored forms edit an associated JSON file | Extracted from decoded HTML in memory | Read raw HTML; write valid UTF-8 |
| PDF | Source preview | Prepared Markdown | Read prepared text |
| Image | Source preview | Prepared OCR text | Native attachments depend on runtime; MCP does not return image bytes |
| DOCX | Local, sanitized page view with zoom and saved page breaks, then simplified and prepared fallbacks | Prepared HTML including referenced Word comments, excluding running headers and footers | Read prepared text |
| CSV/TSV | Table, or source text editing up to 8 MiB | Delimited source text (`data` category) | Read/write source |
| XLSX/ODS | Read-only worksheet preview | Visible worksheet cell text (`data` category) | Read worksheet tables through `read_file` |
| Audio/video | Playback when supported, otherwise open externally | None | None |
| Other UTF-8 text (code, configuration, dotfiles, extensionless) | Bounded read-only text | None | Read/write source by exact path |
| Other binary file | Explicit unavailable state | None | None through text tools |

Previewability, content editing, file mutation, and retrieval are independent
capabilities ([glossary](../glossary.md#format-capability)). [Project Context](project-context.md)
owns preparation.

- **Markdown diagrams (`mermaid`):** render with zoom, pan, fullscreen, and
  raw-source copy; in Edit mode expand to source on click/caret and collapse on
  blur/Escape; invalid syntax falls back to raw source without altering the file.
- **JSON:** opens as a read-only outline with a **Preview / Source** switch
  retaining source undo history; empty, invalid, or oversized JSON opens in
  Source with the reason.
- **PDF & images:** PDF keeps zoomed page geometry and selectable text with
  bounded raster resolution; keyword search and document/chat `#:~:text=`
  citation links jump to the matching page and passage overriding saved scroll
  position. Images fit the pane initially and support zoom/scroll.

## Shared Rules and Differences

- **Source identity & encoding:** reads, edits, search results, and file links
  keep project-and-path identity; missing files or invalid encoding never
  substitute another source or rewrite bytes lossily. Older non-UTF-8 HTML/TXT
  files preview and search read-only (UTF-16 BOM, declared charset, or
  Windows-1252); other non-UTF-8 files stay refused, and legacy `.doc` reports
  that `.docx` is required. Prepared-document reads use the original source path;
  internal preparation paths are never exposed or accepted.
- **Agent text tools:** accept ordinary UTF-8 code/config by exact path (never
  appending `.md`), refuse binary/non-regular targets, and preserve BOM, line
  endings, and permissions without making generic text searchable.
- **Rename, move, and delete:** apply to ordinary visible files (including
  generic files and Agent/MCP single-file moves/deletes), validate protected
  paths (`.git`, `.stashbase`, aliases) before cancelling preparation or
  mutating disk, serialize overlapping moves, and update Markdown/HTML links and
  companion folders safely (identifying skipped files; refusing shared/occupied
  companion targets). A case-only rename keeps the requested filename on disk,
  including when the source name is at the filesystem length limit. Entry menus offer system file-manager reveal and full/relative
  path copy.
- **Visibility & external refresh:** project config directories (`.agents`,
  `.claude`, `.codex`, `.github`, `.vscode`) show by default even with hidden
  files off; VCS/product state, derived data, and Office locks stay hidden.
  `.schedules.json` appears only when hidden files are on and is excluded from
  search ([Scheduled Tasks](scheduled-tasks.md#the-file-is-the-source-the-list-is-its-view)).
  Files lists metadata only (never downloading cloud-only placeholders). While
  visible, the tree polls periodically and refreshes on focus/visibility without
  disturbing open documents.
- **Import vs attachment:** importing into Files accepts files, folders, and
  mixed drops (preserving hierarchy on desktop via local disk staging with
  cancellation and rollback, skipping symlinks / `.git` / `.DS_Store`, refusing
  system/home/self-contained folders, and confirming broad personal or large
  folders >3,000 items). Non-colliding imports proceed directly; colliding
  names prompt once (**Replace**, editable new name, or **Cancel** for a single
  item; **Replace**, **Keep both**, or **Cancel** for a batch; kind mismatches
  and self-overwrites offer rename/keep-both only) with atomic no-clobber
  publication by default and staged atomic replacement on explicit overwrite.
  Chat attachments
  stay temporary context (files only) and never become project files
  automatically.

## HTML Forms

- Interactive notes are ordinary project subdirectories (`index.html` +
  `assets/`), created exclusively without merging existing folders.
- Authored HTML forms load and edit one project JSON under `assets/` (or
  same-stem sibling when omitted) via `stashbase.data.load` / `update` / `save`.
  Data stays user-owned project content, sharing a live draft with any open JSON
  editor tab.
- Opening a form writes nothing; updates/saves require user interaction and
  participate in normal autosave, versioned conflict detection, and window-close
  save barriers. Valid external or JSON-editor saves reload the form; dirty
  drafts and invalid JSON keep the current form, and save conflicts reveal the
  JSON editor for recovery.

## External Files

- Desktop files dropped on the workspace outside Files and the composer open in
  place without copying (requires an open project; files inside the current
  project open normally, files in another registered project open read-only, and
  files under `~/.stashbase` or app data are refused).
- Only self-contained formats open externally (Markdown, plain text, JSON,
  CSV/TSV, PDF, images, XLSX/ODS, other UTF-8 text; DOCX and HTML must be copied
  into Files). Editable formats save in place with normal versioned conflict
  rules; others are read-only.
- External files use a single-file, window-bound grant that ends when the tab,
  project, or window closes. They never enter preparation, search, Files, Quick
  Open, MCP, or session restore.

## Tables

- CSV, TSV, XLSX, and ODS open as virtualized tables with sticky headers and
  coordinates.
- **CSV / TSV:** auto-detects delimiter (TSV is always tab). When a comma and
  semicolon split CSV rows equally consistently, decimal amounts such as
  `120,45;130,20` favor the semicolon. Streams large UTF-8
  files up to 512 MiB read-only as tables, supports **Table / Source** text
  editing up to 8 MiB preserving unchanged-line endings, explains non-UTF-8
  encoding remedies, and participates in `data` keyword search.
- **XLSX / ODS:** scroll visible worksheets on demand. Show saved formula
  results without recalculation and keep hidden worksheets out of all reads.
  Initial previews include up to 1,000 rows and 64 columns on the first 20
  visible sheets. Search and Find can reach later cells. Workbook hits identify
  the sheet, row and column. Agent hits include an A1 `range` for `read_file`
  with `sheet`, independently of Markdown line windows. Read at most 1,000 rows
  by 64 columns per request. Report incomplete searches even on zero matches
  when a parser or search budget stops the scan.
- **Selection:** cell/row/column selection supports TSV **Copy** and **Ask
  agent** passage binding (refusing oversized selections rather than truncating).

## Saving and Release

- Save against the version read while preserving formatting and unrelated
  content. Autosave runs independently of visible tabs; navigation and mode
  switches retain dirty drafts without a save barrier, while closing a tab,
  switching projects, quitting, or updating settles saves or keeps work open.
- If a source disappears on disk, autosave stops and the tab stays open as
  detached so the user can explicitly restore (re-checking for conflicts first)
  or discard. Crash or full shell remount recovers only saved source files.
- Rename, move, and delete settle affected drafts before mutating and preserve
  newer user/external edits on rollback.

## Failure and Recovery

| Situation | Required result |
|---|---|
| Refresh, preview, or save fails | Keep usable content, source identity, and live draft; offer recovery in place. |
| Source changed or disappeared | Preserve the draft, stop autosave, and report source state; never silently recreate or overwrite. |
| Write conflict | Keep local and disk versions for an explicit decision ([Documents](../journeys/documents.md)). |
| Outcome unknown | Verify the result (e.g., via server receipt or refreshed file list) before retrying a mutation. |

## Document-specific Diff

- Built-in Agents apply requested text edits directly through their native
  Write/Edit tools (preserving paths and extensions; Markdown turn changes
  surface in Turn Review). External MCP clients continue to use versioned
  `edit_file` (existing files) and `write_file` (new files; create-only without
  `baseVersion` or explicit `overwrite: true`), where stale versions require a
  fresh read and ambiguous matches fail visibly. There is no pending-proposal
  queue—wording previews stay in Chat until the user asks to apply them.
- The Markdown selection toolbar offers a **Heading** menu (Text, H1–H3) and
  **Ask agent** (saving first and binding the Markdown passage to Chat).
- **Markdown math:** supports `$$...$$`, `math`/`latex` fences, `\[ \]`/`\( \)`,
  and single-dollar `$...$` when tightly bounded (keeping prices like `$5 and $10`
  literal), consistently across Documents and Chat. Caret entry reveals editable
  formula source (with **Show as text** / **Show all as text** for single-dollar
  spans), and Chat copy preserves formula TeX and Markdown structure.
- Markdown frontmatter stays outside the prose editor; a turn review that alters
  frontmatter refuses with a visible reason rather than dropping metadata.

### Turn Review

- After an agent turn modifies Markdown files (via file tools, shell, or
  subagent), Chat shows a collapsed summary card (up to 3 files with an expand
  toggle) with total file and line counts. Nothing opens automatically.
- **Review** opens an edited file with inline **Undo / Keep** controls against
  the pre-turn baseline (Undo writes through ordinary versioned saves; Keep all
  leaves the file byte-identical). Created files offer Open; deleted files are
  named.
- Turn baselines stay in memory for bounded recent turns/hours (unavailable
  after restart or history reopen) and refuse review if the file changed again
  after the turn.

## Related Journeys

[J02](../journeys/README.md#j02-add-and-open-a-folder),
[J03](../journeys/README.md#j03-read-and-edit-source-documents),
[J05](../journeys/README.md#j05-search-and-open-source-evidence),
[J06](../journeys/README.md#j06-start-and-continue-an-agent-chat),
[J07](../journeys/README.md#j07-converge-chat-into-a-document),
[J08](../journeys/README.md#j08-connect-an-external-agent-through-mcp),
[J10](../journeys/README.md#j10-turn-a-local-project-into-durable-agent-assisted-work),
[J12](../journeys/README.md#j12-build-wiki-pages-from-a-local-folder),
[J14](../journeys/README.md#j14-run-a-scheduled-task-in-a-project).

[Documents journey](../journeys/documents.md) owns navigation and conflict choices.
[Source transactions](../../code-review/architecture.md#source-transactions)
and [document trust](../../code-review/architecture.md#document-and-window-trust)
own implementation constraints and known trust limits.
