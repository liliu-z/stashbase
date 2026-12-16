# Project Context

## Scope

Documents, keyword search, built-in agents, and external MCP clients can use
project material as evidence. Preparation is optional support for writing; an
empty project and a conversation without references are valid.

## Preparation and Evidence

- Keep original sources authoritative. Extracted text stays hidden; agent-written
  documents remain ordinary project files.
- Apply search and preparation exclusions relative to the selected project root.
  A project remains searchable even when an ancestor path is hidden (such as a
  cloud drive's internal mount); hidden directories inside the project stay excluded.
- Publish only complete, current preparation output. Partial, stale, cancelled,
  or orphaned output cannot serve as evidence. Empty completed OCR (including a
  textless PDF) is a valid non-searchable result; an extraction failure is not.
  PDFs with missing text try local OCR without modifying the original; timed-out
  PDF batches retry once with the existing text layer, and failed rich DOCX
  conversion falls back to plain text. Every prepared artifact is plain Markdown
  (`.md`) stored in AppData; standalone images are not prepared or OCR'd. See the
  [format matrix](project-files.md#format-capability-matrix).
- Preview and preparation are separate: previews always render the original
  source file, while background preparation streams in gentle 100-file batches
  (prioritizing DOCX and smaller PDFs ahead of large scanned PDFs) with automatic
  continuation while the project stays open, prioritizes interaction, and never
  blocks browsing, editing, or conversation. Unapproved folders with more than
  1,000 unprepared PDF/DOCX sources ask before queueing background work and
  persist the reader's choice (`Prepare all` vs `Skip`, with a quiet
  `Prepare all` recovery action in Search). The derived store caps at 2 GiB,
  backs extracted Markdown with content-addressed blobs so renames and moves
  reuse prepared text without re-running OCR, and evicts inactive projects only;
  if active projects alone reach the ceiling or free disk space drops below
  1 GiB, background continuation pauses and surfaces an edge-triggered notice.
  Agent `read_file` calls that hit unready PDF/DOCX sources check file size and
  wait briefly (bounded timeout) for fast interactive extraction before falling
  back to `CONVERSION_NOT_READY` and native file tools. Internal extraction
  progress and failures stay silent above PDF/DOCX previews, in the sidebar tree,
  and inside the Search panel so reading and searching are not interrupted by
  extraction internals; opening a previously failed PDF/DOCX silently retries
  extraction within a bounded attempt cap and cooldown.
- Local PDF/OCR components download on first demand and work offline thereafter,
  reusing unchanged verified installations across app updates. Failed setup
  offers retry beside a waiting document or once on next launch; cancelled
  source demand cannot silently resume. Unsupported platforms explain the
  limitation without downloading incompatible binaries or blocking editing.
- Startup verifies local preparation-status storage without rewriting damaged
  data; failures explain recovery while keeping browsing and editing usable.
- Explicit source cancellation stays stopped until Reprocess; shutdown
  interruption is recoverable. Full-disk failures pause preparation until space
  returns, then reconcile resumes affected files automatically. A changed
  managed extractor manifest retries recorded PDF/OCR failures once.

## Retrieval and Access Differences

Agents prefer StashBase discovery for project documents without a mandatory
search before reading a known path. Prepared text is the fast path for project
PDFs, DOCX, and spreadsheets; when prepared text is unavailable or insufficient
for the task (charts, layout, formulas, code), agents may fall back to native
local-file tools within project scope and runtime permissions. Unavailable
preparation distinguishes scheduled work, stopped preparation (with reason), and
missing preparation.

| Caller or mode | Required behavior |
|---|---|
| By keyword | The sole search mode—no account, setup, or search index required. Project Search and Agent `search_project` share one filename matcher alongside direct keyword content matching (`Files` / `file_matches` + `Content` / `hits`). Supports quoted exact phrases, same-document multi-term AND, PDF soft line-wrap matching, and per-file match quotas so one dense file cannot starve later folders. Saved edits and newly completed preparations are found immediately; HTML line numbers map back to source lines read by `read_file`, and prepared PDF/DOCX Markdown is searched directly. Sensitive-path filtering precedes `topK` budgeting, Agent results allocate `topK` round-robin across files, and MCP responses report `truncated_by` and sample skipped paths alongside `skipped_unprepared_count`. `Cmd+P` Quick Open and `Cmd+F` Find remain available. |
| Agent context | Always bound to the conversation's project (the runtime supplies project scope automatically). |
| External MCP | Selects one authorized registered project explicitly. |
| Tool search without explicit mode | Uses keyword search. Requests for retired `semantic` mode return a clear error naming keyword search and never silently fall back. |

Search by meaning was retired on 2026-12-10; any legacy embedding key stays
unread on disk, and StashBase Agent credits never configure search.

## Failure and Recovery

- Every result resolves to an authorized visible source with its available
  locator; missing results, invalid identity, or failures never broaden project
  scope.
- Keep empty results distinct from failed or partial work; withhold stale
  evidence and disclose bounded/truncated reads as well as unprepared PDF/DOCX
  sources skipped during keyword search (`skippedUnpreparedCount`).
- Concurrent folder reconciliations share one scan; Agent writes or explicit
  Reprocess require a scan starting after the request.
- Unreadable child directories are skipped without stopping readable peers,
  retaining their prior prepared state and surfacing a Search warning with Retry.
  A child directory moved/deleted mid-scan counts as absent while the project
  root exists; an unreadable or missing project root aborts before cleanup.

## Related Journeys

[J04](../journeys/README.md#j04-prepare-a-hard-to-read-file),
[J05](../journeys/README.md#j05-search-and-open-source-evidence),
[J08](../journeys/README.md#j08-connect-an-external-agent-through-mcp),
[J10](../journeys/README.md#j10-turn-a-local-project-into-durable-agent-assisted-work),
[J12](../journeys/README.md#j12-build-wiki-pages-from-a-local-folder).

Implementation: [preparation and retrieval](../../code-review/architecture.md#preparation-and-retrieval).
Credentials: [Account and Settings](account-settings.md).
