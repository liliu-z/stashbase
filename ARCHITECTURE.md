# Architecture

Single source of truth for runtime ownership, module mapping, and cross-module
invariants (shared by development, debugging, and code review). Read only the
sections crossed by your change. Product principles live in
[AGENTS.md](AGENTS.md#core-principles-implementation--review); testing commands
live in [TESTING.md](TESTING.md). Unlabelled bullets are required cross-module
invariants. Single-module mechanics belong in code comments and tests.

## Module Navigation Map

Map a task or changed directory upward to its product module before reading
detailed boundary sections:

| Module | Typical code areas | Engineering boundaries | High-value verification angles |
|---|---|---|---|
| **01 Agent Chat** | `renderer/src/features/agent/`, `server/speech/`, `mcp/`, agent/schedule server modules | [Agent Sessions](#agent-sessions-and-permissions), [Scheduled Tasks](#scheduled-tasks), [Voice Typing](#local-voice-typing) | Queued sends, Stop/cancel races, permission scopes, runtime differences, MCP parity |
| **02 Documents** | `renderer/src/features/documents/`, file mutation & transaction modules | [Source Transactions](#source-transactions), [Draft Durability](#draft-durability) | Unsaved drafts, save conflicts, undo, external edits, format limits |
| **03 Preparation & Retrieval** | `renderer/src/features/preparation/`, `renderer/src/features/retrieval/`, `python/` | [Preparation & Retrieval](#preparation-and-retrieval) | File discovery, encoding/HTML/PDF edge cases, search-to-open line accuracy, staleness |
| **04 Projects** | `renderer/src/features/workspace/`, `renderer/src/features/templates/`, folder/starter modules | [Project Scope](#project-scope-and-paths), [Import Publication](#import-publication), [Templates](#templates) | Project isolation, switching mid-flight, import rollback, symlink/path confinement |
| **05 Account & Settings** | `renderer/src/features/settings/`, credential/account/telemetry modules | [Credentials & Access](#credentials-and-external-access), [Usage Statistics](#usage-statistics), [Bug Report](#bug-report) | Auth recovery, config scope, secret redaction, offline/failed probes |
| **06 Desktop & Infrastructure** | `electron/`, `renderer/src/app/`, `renderer/src/features/updates/`, `shared/`, `scripts/` | [Runtime Ownership](#runtime-ownership), [Native Lifecycle](#native-lifecycle-and-updates), [Renderer Boundaries](#renderer-boundaries) | Multi-window races, IPC authorization, shutdown cleanup, update handoff |

## Runtime Ownership

```text
Electron windows → shared Node server
                         ├─ on-demand preparation extractor processes
                         ├─ native Agent sessions (OpenCode / Claude / Codex / Antigravity)
                         ├─ MCP project operations (HTTP + stdio)
                         ├─ account & model broker
                         └─ isolated local speech worker
```

| Owner | Authority |
|---|---|
| User filesystem | Source files, Wiki Pages, and project `AGENTS.md` / `CLAUDE.md` |
| Electron main | Window/capability identity, server-child lifetime, native save barriers, scheduled clock, updates |
| Node server | Registered projects, authorized file transactions, preparation, keyword grep, Settings/credentials, MCP operations, agent adapters, scheduled execution, voice recording/model |
| Native agent runtime | Sessions, native history (except Antigravity), model capabilities, native tool execution |
| Renderer | Window-local presentation, live buffers, scoped commands, caches; no durable data authority |

- Closing one window releases only its work, never services used by peer windows.
- No search index or index daemon exists; Node owns discovery, preparation status, and direct keyword grep.
- Generation replacement awaits prior owner retirement; late callbacks cannot mutate replacement state. Cleanup runs every owner independently even if one fails.
- Mechanically enforced layering (`dependency-cruiser.config.cjs`, `dependency-cruiser.host.config.cjs`): `shared/` stays I/O-free; `electron/` reaches `server/` only over local HTTP; leaf server modules never import HTTP routes; `mcp/project-server.ts` depends only on `shared/` and `server/project-operations/`; `server/retrieval/` never imports `server/conversion.ts` or `server/html.ts`; host graph is acyclic.

## Shared Capability Owners

Start horizontal review here, then trace actual callers in code.

| Product capability | Engineering ownership and seams |
|---|---|
| Project entry and lifetime | Renderer coordinates entry; Electron serializes window selection/handoff; Node validates directory identity and membership. See [Project Scope](#project-scope-and-paths) and [Import Publication](#import-publication). |
| Project files | Renderer owns live drafts; Node owns versioned source transactions shared by HTTP, Agent, and MCP; Electron gates window release. See [Source Transactions](#source-transactions) and [Draft Durability](#draft-durability). |
| Agent sessions | Renderer owns draft/queue/turn UI; Node owns session continuity, permissions, and adapter lifetime; native runtimes own execution. See [Agent Sessions](#agent-sessions-and-permissions). |
| Project context | Node discovers sources, schedules preparation, and runs direct keyword grep within one project scope. See [Preparation and Retrieval](#preparation-and-retrieval). |
| Account and settings | Node owns atomic config, account sessions, and credentials; Electron provides the private Chromium auth/telemetry relay. See [Credentials and Access](#credentials-and-external-access) and [Native Lifecycle](#native-lifecycle-and-updates). |
| Scheduled tasks | Electron owns the local-time clock and pause/quit gates; Node owns the project task file (.schedules.json), atomic claims, and headless `turbo` execution. See [Scheduled Tasks](#scheduled-tasks). |

## Project Scope and Paths

- **One folder = one namespace:** never aggregate across projects when scope is absent. Supplied blank or stale session/folder identity fails; only omitted identity may inherit an owning window's sole active turn. External MCP clients always select a registered project explicitly.
- **Realpath-aware confinement (`server/filesystem-path.ts`, `server/folder-relative-path.ts`):** preserve filesystem spelling for I/O and display (whitespace, case, Unicode), using canonical identity only for equality/subtree matching. Protected write segments (`.stashbase`, `.git`, excluded dirs) are refused at the *real landing path* (`realLandingPathAsync` + `resolveSafeAsync` / `resolveWritableUnderAsync`), resolving symlinks, junctions, 8.3 short names, and case-insensitive volumes—and re-checked after creating parent directories. Claude's native-write hook uses the same landing check.
- **Membership & startup (`server/folder.ts`, `server/project-folder-guard.ts`):** startup creates only the default home directory without seeding content or auto-registering projects. Open validates before committing membership/window binding; directory absence never silently deletes membership (`unavailable: true`). Broad/large/slow unregistered directories trigger an advisory inspection gate before entry.
- **Removal:** preserves source files and independently registered nested projects; serializes against concurrent open, retires background work and owned state first, and removes membership last so interrupted cleanup stays recoverable.
- **Listing vs eligibility (`server/file-listing.ts`, `server/indexable.ts`):** workspace listing reads dirents/`lstat` only and never opens files (preventing cloud-placeholder downloads). Default-visible project config directories (`.agents`, `.claude`, etc.) stay visible in Files without broadening preparation, retrieval, or MCP access; hidden derived notes never surface.
- **Window handoff:** Electron serializes window allocation/selection, includes the initiating window in identity matching, and awaits destination renderer acknowledgement. Session restore restores layout only and never initiates entry.

## Source Transactions

HTTP, Agent, and MCP share one versioned file authority (`server/text-file-transaction.ts`, `server/file-save.ts`, `server/project-file-mutations.ts`, `server/project-path-lock.ts`). Format capabilities derive from `shared/file-formats.ts` (`FILE_FORMAT_REGISTRY`); `shared/file-formats.ts` expresses UI/context hints while Host checks remain authoritative.

- **Versioned strict UTF-8 transactions:** read content and SHA-256 version from one bounded snapshot (hash complete bytes, never mtime). Serialize in-process writes per canonical path, validate the final serialized UTF-8 byte ceiling (8 MiB, including after CRLF preservation) before disk writes, stage in short target-independent sibling temp files (avoiding `ENAMETOOLONG` on 255-byte filenames), recheck `baseVersion`, and publish atomically while preserving file permissions, BOM, and dominant line endings (CSV preserves unchanged-line endings).
- **Create-only guard & binary refusal:** `writeProjectFile` without `baseVersion` or explicit `overwrite: true` enforces `baseVersion: 'absent'` (`409 FILE_EXISTS`). Hard-link publication falls back to exclusive destination creation when the filesystem rejects hard links, including `EISDIR` on Windows virtual drives; project imports and transient attachments share the error classification and retain no-clobber publication. Reject binary containers/control bytes before text replacement. Structured edits splice exact ranges and treat `$` sequences literally.
- **Legacy read-only decoding:** non-UTF-8 HTML/TXT may decode read-only (`decodeLegacyTextBytes`) for preview and `read_file`, never creating an editable buffer or lossy write version.
- **Spreadsheets, delimited tables & presentations (`server/spreadsheet-preview.ts`, `server/delimited-table.ts`, `server/pptx-preview.ts`):** XLSX/ODS parse in bounded cancellable workers (cell/row/heap caps, display text only, no executable formulas/HTML) and expose visible A1 ranges to `read_file` and paged document views. Search scans beyond the first preview in worker batches. Hits carry exact cell locations, with Markdown offsets only for cells present in the initial read. PPTX decks parse on demand in a bounded cancellable Node worker (`server/pptx-worker.mjs`) reading only XML/relationships (never inflating `ppt/media/*` during preview, keyword search, or `read_file`) to expose ordered slides, tables, SmartArt text, and speaker notes as Markdown with 1-based slide locators; embedded raster images load lazily via signature-verified `/asset/__pptx-media/` and `/asset/__external/:token/pptx-media` routes. CSV/TSV admit to editable text and direct search (`data` category) via resumable byte-checkpointed reads.
- **Graceful native fallback:** `read_file` and prepared text are fast paths, never dead-end blockers. Missing/pending/failed preparation or unsupported formats return the original absolute path so Agent runtimes can fall back to native local tools under normal permissions.
- **Delete & move (`deleteProjectFile`, link rewrites):** validate writable scope and realpath confinement before cancelling preparation or mutating disk; serialize moves per host; await native handle release; retire derived identity. Link rewrites plan against versions before rename, rewrite only confirmed Markdown/HTML targets, and roll back only bytes still owned.
- **Conflict & live-buffer authority:** a live editor value is save authority before dirty badges render. Conflicts preserve both dirty and disk text until explicit Use disk / Keep my version / Merge; never auto-retry without `baseVersion`. Multi-tab close/quit settles dirty editors in bounded passes while locking window input (`setEnabled(false)`).
- **Turn-change baselines (`server/turn-changes.ts`):** `attachAgentRuntime` brackets every folder-bound agent turn with a bounded Markdown baseline before prompt dispatch and a rescan at `turn-end` (best-effort, in-memory, folder-scoped, skipping hidden derived notes). Adapters carry no separate tracking.

### Import Publication

- Uploads, desktop local file/folder imports (`server/local-import.ts`), and chat attachments stage to disk with streaming byte limits, broad/large/self-contained directory guards, cancellation rollback via `PublishedEntry`, no-clobber publication by default, and staged atomic swap (`commitStagedReplacements`, cancelling preparation and cleaning derived state) when the user explicitly chooses Replace; only published files become valid references.
- Project creation and Templates module assembly (`server/project-starter.ts`, `server/module-archive.ts`, `server/import-publication.ts`) stage inside the chosen target directory (same volume), validate portable paths, refuse symlinks/hard links/special entries/collisions, drain sibling downloads/writes on abort before staging cleanup, and track owned filesystem identities in a publication ledger.
- On failure or cancellation, rollback removes only still-owned unmodified entries—preserving concurrent external edits or additions and returning `CREATE_INCOMPLETE` with `retainedPath`. Never recursively delete an ambiguously owned directory.
- Register a successful project before returning its path; a later window-open failure retries entry without re-downloading. Window-scoped mutation/import receipts recover lost HTTP responses without replaying unknown receipts.

### Draft Durability

- Durability comes from ordinary versioned autosave and close/project-switch/update save barriers. Merge drafts stay outside autosave until explicitly completed against the reviewed version.
- Keychain-backed draft journals and Electron `safeStorage` recovery keys are removed by product decision (never read, created, or migrated). Process crashes or full shell remounts can lose unsaved edits not yet written to source.

## Preparation and Retrieval

- **No index, direct grep (`server/retrieval/grep.ts`, `server/index-status.ts`):** keyword search (`keyword`, UI **By keyword**) walks the owning folder directly, skips nested registered projects, applies path/type filters before finite budgets (including per-file match quotas so one dense file cannot starve later folders), yields between files, and aborts on request close. It supports quoted exact phrases, same-document multi-term AND, and PDF soft line-wrap tolerance, reading direct text from disk (flattening HTML inline markup consistently with HTML preview Find) and current, complete prepared Markdown via `currentPreparedTextPathAsync`. MCP `search_project` exposes `truncated_by` and sample skipped paths alongside `skipped_unprepared_count`.
- **Retired semantic mode:** `semantic` mode returns `SEMANTIC_SEARCH_RETIRED` (HTTP 400 / MCP error) and never silently falls back to keyword search. No embedding calls or reindex routes exist; legacy keys or index stores remain unread.
- **Startup status DB check (`server/state-db.ts`):** verifies native SQLite/WAL writability at startup with a 250 ms lock tolerance; `/api/health` exposes `preparationStorage` separately from server identity. Unavailable preparation warns once and never blocks editing or rewrites damaged state.
- **Preparation lifecycle (`server/conversion-scheduler.ts`, `server/conversion-dispatch.ts`, `server/extractor-runtime.ts`, `server/derived-store.ts`):**
  - Completion is format-specific and bound to current source identity; checkpoints or errors never publish empty success. All prepared artifacts are plain Markdown for PDF and DOCX; standalone image OCR and media preparation are retired.
  - One scheduler prioritizes explicit interactive requests > open projects > background work, gently streaming batches of 100 with automatic continuation on drain (sorting DOCX and smaller PDFs ahead of large scanned PDFs before slicing batches, asking before queueing when an unapproved folder exceeds 1,000 unprepared files and persisting Skip/Prepare all in `server/preparation-policy.ts`), and waiting briefly on bounded-size unready PDF/DOCX sources in `read_file` before returning `CONVERSION_NOT_READY` for native fallback.
  - User Cancel is durable until explicit Reprocess; shutdown/mutation interruption stays recoverable. Cancellation kills the full native process tree and awaits handle release.
  - Full-disk failures pause extraction until 1 GiB is free; `derived.nosync` stores content-addressed backing blobs under `derived.nosync/blobs/` alongside an in-memory, debounced async-flushed manifest so renames/moves reuse prepared Markdown without re-running OCR, capped at 2 GiB with LRU eviction of orphan blobs and inactive projects only (active projects are never evicted, pausing with a status notice if active projects alone fill the 2 GiB budget).
  - Extractors run from the OS temp directory (never the replaceable app bundle), pin native thread pools (`OPENBLAS_NUM_THREADS`), and never steal desktop focus.
- **Folder-explicit reconciliation (`server/sync.ts`, `server/state.ts`):** boot reconciles no folder. Reconcile runs on project open or fresh Agent demand, sharing in-flight scans per folder generation. Exclusions apply relative to the owning project root (external ancestor dotfiles never exclude project files). Child `EACCES`/`EPERM` preserves that subtree's derived state and surfaces a folder warning; child `ENOENT`/`ENOTDIR` mid-scan counts as absent while the root exists; root failures abort before cleanup.
- **Source-only identity:** Agent context, search results, and `read_file` expose only visible source paths; AppData/derived paths are never accepted as read inputs.

### Optional Local Components

- One owner coordinates PDF/OCR component demand (`server/native-component-support.ts`); status/cost reads never trigger downloads. One automatic demand attempt per process (no timer retry) plus one durable next-launch latch; explicit/startup downloads survive source cancellation.
- Only the app's embedded manifest (version/platform/asset/size/SHA-256) authorizes downloaded bytes; verify before confined extraction and atomic publication into compact paths (`ext/<12-char-sha256>`) to stay within Windows `MAX_PATH`/MSIX limits. Unchanged component manifests reuse verified installations across app updates offline.
- Unsupported platforms/components fail only their own extraction without blocking startup, editing, or saves.

## Local Voice Typing

- Node (`server/speech/service.ts`, `server/speech/stream.ts`) owns one active recording across windows, bound to initiating window, project, and conversation. Subsequent chunk/finish/cancel calls require that window identity and job ID; navigation cannot redirect transcription into another draft.
- The pinned GGUF downloads on demand into one contiguous partial file in app data. Reads never trigger downloads. The host translates whole-file progress into per-object HTTP ranges, verifies each part and the assembled model by size and SHA-256, then atomically publishes the original hash-named file. A failed part checksum keeps the verified prefix for Retry.
- Native inference runs in a disposable `transcribe-cpp` child process with bounded 40 s buffered stream rollover and explicit memory/spool limits (no recording duration cap). Worker exit/timeout is a recoverable failure, never empty success.
- Renderer platform code (`renderer/src/platform/audio`) owns audio-only capture; conversation runtime owns draft locking, Stop/Retry/Cancel, and one undoable append. Audio and transcript text never enter logs, analytics, or remote services. Active voice work participates in window-close barriers (refusing update installation immediately until resolved).

## Agent Sessions and Permissions

- **Socket continuity (`server/agent-socket-continuity.ts`):** decouples window WebSockets from native session sockets via host-issued tickets checked against project, runtime, and authorized window. Fences prior transports before bounded sequenced replay (30 s disconnect window). Approval replies and Stop commands require host acknowledgement before renderer application.
- **Runtime discovery, install & auth (`server/native-agents.ts`, `server/agent-bootstrap-coordinator.ts`, `server/agent-runtime-installer.ts`, `server/agent-cli-launch.ts`, `server/agent-auth-flow.ts`):**
  - Boot runs bounded async discovery/auth/MCP probes—never installs or opens login. Explicit install/update runs only official native installers (never uninstalls user CLIs or rewrites user PATH) and verifies discoverable executable output (`--version`).
  - Only identical explicit actions share an in-flight operation; conflicting explicit actions receive HTTP 409. Structured stage/code/retryAction drive UI recovery (renderer never parses error prose).
  - Claude's login gets a generated `BROWSER` launcher in `~/.stashbase/bin` unless the user set their own non-empty `BROWSER` (written idempotently with graceful fallback if `~/.stashbase/bin` is unwritable). When started from the desktop app (`browserHandoff: 'client'`), the launcher atomically records the browser-callback URL into a per-attempt temp file (cleaned up on settle) and exits without launching a browser from the hidden child process; the initiating window's app-level sign-in controller (`renderer/src/platform/agent-sign-in-browser.ts`) opens the captured URL once per `signInAttempt.id` through Electron's foreground `shell.openExternal` IPC (avoiding Windows foreground lock, hidden `rundll32`, and child-process `xdg-open` failures). Outside Electron or if temp-file capture fails, the launcher validates an HTTP(S) scheme and falls back to `start ""` (with delayed-expansion quoting) / `open` / `xdg-open`. Stdout scraping still requires an explicit loopback `redirect_uri` (excluding Claude's paste-code/short links). Native sign-ins expose `signInAttempt` and `signInUrl` (`Open sign-in page` / `Copy link`), emit non-PII browser handoff/focus diagnostics (`agent_setup_result.sign_in` + `agent_sign_in_browser`), expose `signInCommand` for a delayed terminal fallback only when external sign-in polling is active (omitted during expired-credential reauthentication and Antigravity enterprise sign-in), and poll for external sign-in completion across Claude, Codex, and Antigravity (`agy login --status` when supported).
  - Live `auth-expired` refusals persist until an explicit successful sign-in clears them; earlier or cached status checks cannot clear a newer refusal.
  - Setup writes only the `stashbase` MCP entries into Claude and Codex provider config (respecting `CODEX_HOME` / `CLAUDE_CONFIG_DIR`, leaving malformed user config untouched); Antigravity ACP receives the StashBase MCP launcher per session via `session/new` / `session/resume` without modifying `~/.gemini/config/`; generated stdio launchers pin the generating host's port.
- **Process lifetime & isolation (`server/agent-adapters.ts`, `server/opencode-runtime.ts`, `server/antigravity-session-runtime.ts`):**
  - Each active chat owns its native runtime process/thread; OpenQuill may prewarm one idle spare (2-minute TTL, exclusive claim, matching window/project/account/tools, retired on close/removal/shutdown).
  - Codex enforces one local native writer per thread across windows; replacement waits for verified process-tree exit.
  - OpenCode runs with private home/config and upward discovery disabled so user-global/ancestor skills never leak into writing projects, while explicitly passing the project's instruction file (AGENTS.md, CLAUDE.md, or CONTEXT.md). The daemon can return a canonical spelling of the registered folder; session and history checks accept a different spelling only when both resolve to the same existing directory. Native file permission checks use the verified daemon directory, while project ownership retains the registered spelling.
  - Retirement awaits pipe closure and process-tree exit; generation guards reject late events; EOF or process death settles pending turns without auto-resending prompts.
- **Preferences, context & queue ownership (`server/routes/agent-preferences.ts`, `server/agent-attachments.ts`, `server/agent-runtime-instructions.ts`):**
  - Explicit agent, model, effort, and access mode (`auto` | `turbo` / runtime modes) persist per project alongside user-wide `lastSelected*` defaults; readiness and history restore never overwrite preferences. Active turns freeze option changes.
  - Native history is authoritative (project ownership = native cwd); Antigravity has no readable native history so `server/antigravity-history.ts` records StashBase-started conversations with strict pre-write reads and project-scope checks.
  - Current-document context is derived until submit/queue/steer captures it; queued requests and retries keep their frozen context. Pending mid-turn follow-ups (`steers`) become user blocks only on runtime confirmation and return to queue head if unread when the turn stops/ends. Queues advance only after completed turns; Stop/failure/disconnect pauses the queue until explicit resume or a later completion. Never restore a failed/stopped draft over newer composer input.
  - Transient chat attachments validate project ownership and byte digest, stay bounded during streaming, and never leak into durable history. Built-in Agent MCP `read_file` and Auto-mode native `Read` also admit the bound project's digest-verified live transient attachments read-only (extracting PPTX, DOCX, XLSX, and ODS on demand without importing into the project or AppData derived cache), while mutations, search, and external MCP clients stay strictly project-scoped.
- **Permissions & tool routing (`server/agent-file-permissions.ts`, `server/agent-shell-policy.ts`, `server/agent-native-write-guard.ts`, `server/default-agent-permissions.ts`, `server/antigravity-protocol.ts`):**
  - Shared instructions default to answering in Chat, route text creates/edits (in-project and explicitly requested external targets) to native runtime Write/Edit tools, and narrow `ListTools` for built-in Agent MCP sessions (`STASHBASE_AGENT_SESSION_ID`) to `search_project`, `read_file`, `create_interactive_note`, `move_file`, and `delete_file` without hard-denying direct calls (external MCP clients see the full project tool surface).
  - Pending approvals bind to exact request IDs; Stop, mode change, turn end, or disposal withdraws/denies them. Auto grants ordinary in-project and `/tmp` scratch reads, ordinary in-project writes, in-project StashBase workspace edits (`write_file`, `edit_file`, `create_interactive_note`), and routine shell commands across all four runtimes (`classifyAutoProjectCommand` / `isAutoAllowedProjectCommand` fail-open on routine shell syntax and prompt only on four shallow red lines: deletion/destructive ops, sensitive credential paths, privilege/network/package-install CLIs, and protected workspace directories); per-chat session memory (`SessionApprovalMemory`) uses coarse shell buckets and chat-wide non-sensitive external reads while keeping high-impact hazards allow-once, and server-side project scoping enforces project boundaries for MCP calls.
  - Native writes into protected workspace directories (`.git`, `.hg`, `.stashbase`, realpath-checked across aliases/symlinks) are denied in both Auto and Turbo across runtimes (via Claude's `PreToolUse` hook, OpenCode's `handlePermission`, and Antigravity's ACP `session/request_permission` handler), while ordinary folders such as `build` or `dist` stay writable; Antigravity runs over `agy acp` (stdio JSON-RPC 2.0 in `default` mode with per-session `mcpServers`), classifying and gating `session/request_permission` requests semantically by ACP `kind` and `locations` (enforcing mode/path rules and scoping session grants to that live session/mode only); StashBase Agent's Auto mode uses host-owned permission review with bounded 5 s decision timeout falling back to manual approval.
- **Notifications & desktop activity (`electron/notifications/center.ts`, `electron/notifications/native.ts`, `electron/power-sleep-blocker.cjs`):** main owns background-only notification delivery, coalescing, per-window activity snapshots, and `powerSaveBlocker` (`prevent-app-suspension` while any Agent turn is actively `working` or any scheduled run is active, releasing when idle/waiting/closed/disposed); renderer never branches on OS or passes arbitrary URLs/commands/approvals through notification IPC. Clicks re-validate live targets before focusing.

### Project prompt shortcuts

- **Project file (`server/routes/prompt-shortcuts.ts`, `server/prompt-shortcuts.ts`):** resolve the exact registered root through `server/routes/project-root.ts`. The root .shortcuts.json stays hidden by default in Files and excluded from keyword search. Authorized file tools can still edit it. Reads never rewrite it. Mutations check the original version (or absence) and preserve unrelated entries and unknown fields.
- **Renderer (`renderer/src/features/agent/hooks/use-prompt-shortcuts.ts`):** the grid and popover share a folder-and-generation query. Refresh on open, on direct .shortcuts.json saves, and on write conflicts, polling only while a surface is visible and the scope is valid. Cancel older reads before publishing a write result. Conflicts preserve the draft for review.
- **Composer:** insert literal text as one undoable edit without sending, converting mention or skill prefixes, hiding attached context tiles, or replacing selected text. The empty chat starts at the first shortcuts. Follow the latest output only once the conversation starts.

## Scheduled Tasks

Node is the single writer for claiming and recording scheduled runs; Electron owns only the clock and lifecycle gating.

| Owner | Authority |
|---|---|
| Node (`server/scheduled-tasks.ts`, `server/scheduled-run-executor.ts`) | Lenient .schedules.json reads, versioned single-task edits (and file-rename sync), project-scoped switches/history in app config, atomic at-most-once claims, headless `turbo` execution via registered adapters |
| Electron (`electron/scheduled-tasks/`) | Local-time clock (launch, minute tick, resume/unlock), pause/quit/update-barrier gating, desktop `Run now` trigger via HTTP |
| Renderer (`renderer/src/features/agent/ui/scheduled/`) | Task list/editor surface (chat stays mounted hidden), `Run now`, opening run history chats |

- `shared/scheduled-task-timing.ts` is the sole due/missed-day rule across Electron, Node, and renderer. Runs outside the 5-minute on-time window are marked missed, never run late.
- Claims re-validate occurrence, switch, history, and clock on the server, rejecting expired/rescheduled/already-running occurrences. Run states advance monotonically (`running` → `sent` → `completed | stopped | failed`); leftover `running` records from dead processes read as failed.
- Headless execution validates named files, never opens interactive dialogs, declines clarifying questions instead of hanging, tracks Markdown turn changes, and renames the native chat to `<Task name> · <Date>`.
- The project task file (.schedules.json) stays hidden from ordinary Files (unless hidden files are toggled on) and excluded from keyword search.

## Credentials and External Access

- **Single atomic config owner (`server/app-config.ts`):** strict writes fail on malformed/unwritable state rather than overwriting with defaults; unrelated domains stay preserved. Credentials live only in Settings, never environment variables or project files; Node never exposes account tokens to the renderer.
- **Hosted auth & private Chromium relay (`server/hosted-account.ts`, `server/hosted-auth-transport.ts`, `electron/account/auth-network.ts`):**
  - Better Auth PKCE desktop transfer persists an opaque `sessionToken` and short-lived API JWT; single-flight refresh cannot borrow a newer session's token, and only confirmed 401/null revocation clears stored credentials (network/5xx errors preserve them).
  - Auth responses carry the HTTPS origin's `Date` through the relay. The host anchors session and JWT expiration checks to that time using a monotonic clock, refreshes when it has no process-local time estimate or detects a clock adjustment, and uses monotonic deadlines for pending sign-in flows. Missing response dates retain the existing estimate or fall back to local time. The API remains the authority for JWT signature, expiry, and session binding verification.
  - The native relay detects significant clock skew from authentication response dates and Electron shows a dismissible date/time settings reminder while sign-in continues. The diagnostic contract is in [Usage Statistics](docs/usage-statistics.md).
  - Only packaged builds register the `stashbase://` return protocol; deep links carry no code/token/flow ID.
  - Desktop auth, credit reads, usage batches, and template download counters route through Electron's in-memory system-proxy Chromium relay on an ephemeral loopback port protected by a per-launch capability (stripped before spawning tools). The relay forbids arbitrary hosts, redirects, cookies, and browser Origins, and never silently falls back to direct Node fetch.
- **Hosted model broker & billing (`server/hosted-agent-broker.ts`, `server/hosted-agent-models.ts`, `server/hosted-agent-stream.ts`):** OpenQuill receives a random session-local broker credential, never account tokens. Calls require an active turn, enforce bounded response-header (60 s), stream-idle (45 s), and monotonic no-output-progress stall (180 s, not reset by SSE heartbeats) timeouts. Empty or legacy interruption frames before output and short explicit provider outages can use one bounded broker retry; gateway terminal frames, ambiguous transport failures, and exhausted recovery stop the active turn. Pre-output timeouts return 422 `agent_response_stalled`; post-output faults emit a terminal SSE error while preserving completed output. Terminal failures are fenced to the active turn so a native replay cannot open another paid upstream request, and a new user turn can proceed. Local OpenCode compaction remains capped at 200k tokens, with billing/quota authority on the API server (Checkout/Portal return verified Stripe URLs only).
- **MCP HTTP & stdio (`server/routes/mcp-http.ts`, `server/mcp-http-service.ts`, `mcp/server.ts`):** shares `server/project-operations/index.ts`. HTTP checks the current Settings token on every POST (rotation invalidates old tokens), binds loopback by default (Docker opt-in exposes only the MCP listener), closes CORS, and closes active connections on disable. Bounded line-window reads omit file versions so partial reads cannot authorize whole-file overwrites.

## Usage Statistics

- **Host-owned privacy & durable queue (`server/telemetry-state.ts`, `shared/protocols/diagnostics.ts`):** missing preferences default on; malformed state fails closed. Opt-out stops capture immediately, cancels transport, and deletes local queue/analytics state. `STASHBASE_TELEMETRY_DISABLED=1` and test-runner environments suppress collection without mutating saved preferences.
- **Identity & outbound boundary:** random installation IDs (no hardware IDs); renderer cannot choose identity or claim host/auth/billing outcomes. Outbound events use fixed typed schemas and strip credentials/prompts/documents/whole logs. Distribution (`source` | `packaged`) is host-owned.
- **Delivery & correlation:** serial bounded batch drain over the native proxy relay (30-day TTL, never blocking user actions or shutdown). Activity requires foreground input/engagement (main-process content-free observer across opaque HTML frames), never timers or background streams. Turn correlation reserves terminal queue slots atomically and reports interrupted turns as unknown on restart. Startup failures before host readiness use the separate `server/server-start-telemetry.ts` spool; other pre-host native diagnostics use `server/native-diagnostics.ts`.
- **Native exit correlation:** the host groups abnormal process exits in the same application session during a bounded two-second window when draining the durable native spool. One incident retains the earliest UUID and per-process evidence, keeping different known host and analytics identities separate and leaving individual observations outside the window independently reportable.
- **Clock skew evidence:** authentication clock warnings retain the device and service occurrence times across native spooling and host queue delivery, including when the user corrects the clock before upload.
- **Agent tool diagnostics:** Codex and Antigravity pass native failure evidence to the host classifier separately from the tool result. Telemetry retains the fixed category, numeric exit code, and recognized error code as specified in [Usage Statistics](docs/usage-statistics.md).
- **Log levels:** `log.error` = user-visible failure or inconsistent state; `log.warn` = degraded continuation (HTTP 4xx); `log.info` = expected limit/cancellation/retirement (not reported as error). System-suspend transport disconnects (`server/power-lifecycle.ts`, `/api/internal/power-lifecycle`) classify as `system_suspended` rather than `application_error`. Always pass caught errors as structured objects so cause chains survive.

## Renderer Boundaries

`app` binds adapters and coordinates features via public ports. Features never import sibling features: `domain` is pure; `application` owns ports/runtimes; `infrastructure` maps wire/errors; `hooks`/`ui` adapt and present; `shared` is a leaf; `platform` wraps host/OS mechanisms (features never branch on OS or call Electron globals directly).

- **Scope & concurrency:** capture project scope and generation before every `await`; reject stale completions. Separate request lanes never cancel unrelated work. Every store, timer, subscription, worker, and object URL has an explicit disposal owner. Local JSON GETs bypass Chromium HTTP cache (retrying a bare 304 once; never replaying writes).
- **Tabs, refresh & editors (`use-folder-refresh.ts`, `use-document-refresh.ts`):** tabs stay unique across async opens; hidden panes are inert without destroying drafts/transcripts/sessions; root `index.html` (or `README.md`) opens as a kept tab only when restore/navigation left no open document. Folder listing polls every 5 s while visible (never triggering reconciliation); active visible documents poll disk without overwriting dirty drafts; accepted writes cancel older reads before cache update.
- **Markdown, math, tables & inline review:** Milkdown preserves frontmatter and untouched top-level blocks on save, flushing held edits before save/reconcile/conflict/review. `shared/runtime/markdown-math.ts` owns shared math delimiters (`dollarOpens`/`dollarCloses` keep prices literal). Inline review uses patched `@milkdown/plugin-diff` (`patches/`) for pure deletions and trailing empty paragraphs; turn review runs the diff in reverse (Undo/Keep) gated by the post-turn `baseVersion`. Passage anchors live as ProseMirror decorations and never serialize into user files. Tables window rows/columns with `verticalScale` past 15M px.
- **Markdown export (`server/export/`, `electron/document-export/`):** Documents flushes the settled live buffer and sends only text and source identity over IPC (never binary images). Electron authorizes the main frame, owns the native save dialog, calls Node's process-private `/api/internal/export/*` routes over local HTTP (where Node resolves project images directly from disk via `resolveSafeAsync`, preserves native PNG/JPEG/GIF/WebP bytes, renders KaTeX MathML for PDF, and degrades remote/missing images into structured warnings), prints PDF in a single reusable `javascript: false` in-memory session partition, publishes atomically from a same-directory stage preserving normal file permissions, notifies Node when landing inside a registered project, and scopes post-export reveal to per-window receipt IDs.
- **Mutation coordination:** save affected drafts before rename/delete, lock pending editors, and verify unknown HTTP outcomes via window/project-scoped server receipts instead of blind replay.

### Document and Window Trust

- Windows are sandboxed and context-isolated with no Node integration, loading `app://renderer` (or Vite in dev). Main authorizes main-frame origin and per-window capability on every IPC call and stamps HTTP/socket identity itself. Microphone access requires a short-lived main-frame audio-only grant (`speech.capture`), revoked on end/close.
- Production image CSP permits only server `/asset/`, `/api/agent/attachment-preview`, `/api/templates/image` (plus dev local cover), and bundled/data/blob images; proxies verify file signatures, cap bytes, and serve `nosniff`.
- **External files (`server/external-files.ts`):** dropped paths resolve in preload via `webUtils.getPathForFile`, register through the process-private internal route (refusing `~/.stashbase` and app data), and receive window-bound opaque grants for supported formats only. External grants never reach preparation, indexing, upload, MCP, or agent-context resolution (`external:` marker).
- **Sandboxed HTML & interactive notes (`server/html.ts`, `server/html-data.ts`, `server/interactive-note.ts`):** local HTML runs in an opaque sandbox (no preload/same-origin/popups/top-navigation). Host serves authored HTML unchanged (preserving line numbers) and admits opaque `null` origin only for GET/HEAD of `/asset/` and `/pdfjs-assets/`. HTML form data bridges and bounded video export bridges (`video/mp4`, `video/webm`, ≤ 25 MiB) require user activation; data writes confine explicit paths to `assets/` and persist through ordinary versioned JSON transactions. Blank interactive notes claim an exclusive directory and never merge into existing directories. Executable source HTML / remote subresources remain a known trust limit, not approval to widen authority.

### Styling and Tooling

- Executable configs own exact lint, architecture, coverage, size, duplication, and unused-code rules (`pnpm check:unused` spans host + renderer; `knip.config.js` declares dynamic/worker entries; `vp lint` owns lint).
- One token/geometry/motion system serves app and Storybook; color scheme and reduced motion follow the OS. Node Settings own durable appearance preferences (`shared/protocols/http/appearance.ts`); Electron main keeps a disposable copy solely for spellcheck and next-window first paint.

## Native Lifecycle and Updates

- **Server readiness & port arbitration (`electron/server-host.cjs`):** readiness requires verified spawned-instance identity (not just a listening port), with a 30 s startup budget (300 ms arbitration probe, 1 s owned-child probe). Packaged relaunches give a prior StashBase server a bounded shutdown window before binding; foreign default-port collisions fall back to an OS-assigned loopback port while keeping CSP, IPC, renderer origin, and MCP/hook launchers aligned. Packaged server and stdio MCP depend on `ELECTRON_RUN_AS_NODE=1` (see [RELEASE.md](RELEASE.md#native-packaging)).
- **Window restore & close barriers (`electron/window-restore.cjs`, `electron/app-lifecycle-gate.cjs`, `electron/update-window-barrier.cjs`):** main records open projects (focused last) without rewriting on quit/update close, reopening them via the standard entry claim. Close awaits loaded renderer save approval (1 s host retirement attempt after save); confirmed renderer crash releases the barrier. Explicit quit cancels on save refusal.
- **Updates (`electron/updates/`):** one main-process manager owns startup/periodic/focus-throttled checks, single-flight downloads with a 60 s response-idle deadline (`electron/updates/network-timeout.cjs`), and explicit restart-to-install (never auto-relaunching). Installing locks window input and new-window creation until every loaded window settles saves, rolling back cleanly on refusal. Microsoft Store (`process.windowsStore`) exposes Store-managed phases only, reading `/microsoft-store.json` without NSIS/electron-updater. Renderer never selects feed, path, or phase.

## Bug Report and Templates

### Bug Report

The former built-in bug-report review window and redaction/handoff pipeline are retired. Native **Help -> Report an Issue** (`electron/multi-window.cjs`) opens the GitHub issue tracker directly (`shared/links.json`). Client-side render error logs remain sanitized by `server/client-error.ts` without collecting project files, transcripts, or credentials.

### Templates

- New project assembly merges shared `_base` shortcuts (omitted for standalone `welcome-card` modules) followed by module `shortcuts` in selection order, falling back to `quickPrompts` only when omitted. An explicit empty list opts out. Publish the [project shortcut file](#project-prompt-shortcuts) exclusively through the creation ledger. Opening a project never seeds or restores defaults.

- Node proxies the validated [module catalog](https://assets.stashbase.ai/modules.json) and restricted cover images (`server/template-catalog.ts`, `server/routes/templates.ts`). Production uses only `https://assets.stashbase.ai` for the catalog, covers, module archives and the shared base archive. An explicit `STASHBASE_TEMPLATES_INDEX_URL` for development or tests also permits archives from its own origin. Validate URLs, refuse redirects, verify before caching, and fall back to the bundled snapshot offline.
- Module/base archives stream through `server/module-archive.ts` (bounded gzip/tar, manifest validation via `shared/module-manifest.ts`, symlink/hidden/traversal refusal, packaging-file stripping) and publish via `server/project-starter.ts` + `server/import-publication.ts` (preserving concurrent external files on failure). Browsing metadata never installs agent instructions.
- Download attribution (`template_download_completed`) records after publication/registration succeeds and sends only template + operation IDs through the native relay to `/v1/templates/downloads` (no analytics identity).
