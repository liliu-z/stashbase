# Journey Coverage

Current-state navigation map from user journeys (`J01`–`J14`) to primary code
entry points, automated verification suites, release checks, and unresolved
gaps. [User Journeys](../design-docs/journeys/README.md) owns product outcomes;
[Engineering Boundaries](architecture.md) owns cross-module invariants. Tests
own exact assertions—do not log dated manual pass diaries here.

## Evidence Model

| Layer | Establishes |
|---|---|
| **Verification** | Automated contract, composition, host, and smoke suites covering deterministic invariants, failures, and recovery |
| **Release Check** | Packaged, native OS, live OAuth/provider, or cross-platform checks outside isolated source tests |
| **Gap** | Real unresolved limitation or unproven runtime behavior (remove once resolved and tested) |

Status labels (**Covered**, **Release-dependent**, **Retired**) describe current
verification boundaries, not feature roadmap. Format coverage follows the
[Format Capability Matrix](../design-docs/capabilities/project-files.md#format-capability-matrix).
For horizontal review across callers, follow a capability's
[engineering owners](architecture.md#shared-capability-owners).

## Traceability Map

| Journey | Shared capabilities | Engineering boundary |
|---|---|---|
| [J01 Onboarding](#j01-onboarding) | [Project Entry](../design-docs/capabilities/project-entry.md), [Agent Sessions](../design-docs/capabilities/agent-sessions.md), [Account and Settings](../design-docs/capabilities/account-settings.md) | [Entry and identity](architecture.md#project-scope-and-paths), [Native lifecycle](architecture.md#native-lifecycle-and-updates) |
| [J02 Folder](#j02-folder) | [Project Entry](../design-docs/capabilities/project-entry.md), [Project Files](../design-docs/capabilities/project-files.md) | [Projects](architecture.md#project-scope-and-paths), [Import](architecture.md#import-publication) |
| [J03 Documents](#j03-documents) | [Project Files](../design-docs/capabilities/project-files.md) | [Source transactions](architecture.md#source-transactions), [Renderer](architecture.md#renderer-boundaries), [Draft durability](architecture.md#draft-durability) |
| [J04 Preparation](#j04-preparation) | [Project Context](../design-docs/capabilities/project-context.md) | [Preparation](architecture.md#preparation-and-retrieval), [Local components](architecture.md#optional-local-components) |
| [J05 Search](#j05-search) | [Project Context](../design-docs/capabilities/project-context.md), [Project Files](../design-docs/capabilities/project-files.md) | [Retrieval](architecture.md#preparation-and-retrieval), [Scope](architecture.md#project-scope-and-paths) |
| [J06 Agent](#j06-agent) | [Agent Sessions](../design-docs/capabilities/agent-sessions.md), [Account and Settings](../design-docs/capabilities/account-settings.md), [Project Files](../design-docs/capabilities/project-files.md) | [Agent sessions](architecture.md#agent-sessions-and-permissions), [Credentials](architecture.md#credentials-and-external-access) |
| [J07 Converge](#j07-converge) | [Agent Sessions](../design-docs/capabilities/agent-sessions.md), [Project Files](../design-docs/capabilities/project-files.md) | [Source transactions](architecture.md#source-transactions), [Agent permissions](architecture.md#agent-sessions-and-permissions) |
| [J08 External MCP](#j08-external-mcp) | [Project Context](../design-docs/capabilities/project-context.md), [Project Files](../design-docs/capabilities/project-files.md), [Account and Settings](../design-docs/capabilities/account-settings.md) | [MCP](architecture.md#credentials-and-external-access), [Scope](architecture.md#project-scope-and-paths) |
| [J09 Bug report](#j09-bug-report) | [Account and Settings](../design-docs/capabilities/account-settings.md) | [Bug report](architecture.md#bug-report), [Native lifecycle](architecture.md#native-lifecycle-and-updates) |
| [J10 Core loop](#j10-core-loop) | [Project Entry](../design-docs/capabilities/project-entry.md), [Agent Sessions](../design-docs/capabilities/agent-sessions.md), [Project Files](../design-docs/capabilities/project-files.md), [Project Context](../design-docs/capabilities/project-context.md) | [Ownership](architecture.md#runtime-ownership), [Agent sessions](architecture.md#agent-sessions-and-permissions), [Source transactions](architecture.md#source-transactions) |
| [J11 Conversation to project](#j11-conversation-to-project) | [Project Entry](../design-docs/capabilities/project-entry.md), [Agent Sessions](../design-docs/capabilities/agent-sessions.md) | [Projects](architecture.md#project-scope-and-paths), [Session ownership](architecture.md#agent-sessions-and-permissions) |
| [J12 Build Wiki Pages](#j12-build-wiki-pages) | [Agent Sessions](../design-docs/capabilities/agent-sessions.md), [Project Files](../design-docs/capabilities/project-files.md), [Project Context](../design-docs/capabilities/project-context.md) | [Agent permissions](architecture.md#agent-sessions-and-permissions), [Preparation](architecture.md#preparation-and-retrieval) |
| [J13 Gallery download](#j13-gallery-download) | [Project Entry](../design-docs/capabilities/project-entry.md) | [Gallery](architecture.md#gallery), [Import](architecture.md#import-publication) |
| [J14 Scheduled tasks](#j14-scheduled-tasks) | [Scheduled Tasks](../design-docs/capabilities/scheduled-tasks.md), [Agent Sessions](../design-docs/capabilities/agent-sessions.md), [Project Files](../design-docs/capabilities/project-files.md), [Project Entry](../design-docs/capabilities/project-entry.md) | [Scheduled tasks](architecture.md#scheduled-tasks), [Agent sessions](architecture.md#agent-sessions-and-permissions), [Native lifecycle](architecture.md#native-lifecycle-and-updates) |

## J01: Onboarding

**Intent:** [J01](../design-docs/journeys/README.md#j01-complete-onboarding-and-reach-first-value).

**Implementation:**
- Renderer: `renderer/src/app/bootstrap/startup.tsx`, `renderer/src/app/composition/layout/workspace-titlebar.tsx`, `renderer/src/features/settings/ui/account/titlebar-account-controls.tsx`, `renderer/src/features/settings/hooks/account-context.tsx`, `renderer/src/features/workspace/ui/welcome.tsx`.
- Host/services: `electron/main.cjs`, `electron/account/auth-network.ts`, `server/folder.ts`, `server/hosted-account.ts`, `server/hosted-auth-transport.ts`, `server/routes/account.ts`, `server/oauth-result-page.ts`.

**Status:** Release-dependent.

- **Verification:** `pnpm check`, `pnpm test:renderer`, `pnpm test:server`, `pnpm test:updates`, `pnpm test:electron`, `pnpm test:electron:smoke`, and `pnpm verify:onboarding --agent <id>`. Covers empty-home startup, first-paint appearance/spellcheck, Better Auth PKCE + email OTP + Chromium proxy relay, shared sign-in waiting/cancellation, agent readiness, and updater state/barriers.
- **Browser sign-in results:** The API owns Google handoff and connection results. The desktop renders the local result after exchange. Local Chromium fixtures cover the handoff and result cards, narrow screens, dark mode, website return, and email entry after editing the destination. Live consent and packaged protocol activation remain release checks.
- **Release Check:** Signed/notarized first launch, live Google/email sign-in and `stashbase://` OS protocol return, real N→N+1 update replacement, and macOS/Windows native font enumeration & spellcheck.

## J02: Folder

**Intent:** [J02](../design-docs/journeys/README.md#j02-add-and-open-a-folder).

**Implementation:**
- Renderer: `renderer/src/features/workspace/hooks/use-project-entry.ts`, `renderer/src/features/workspace/hooks/use-project-entry-receiver.ts`, `renderer/src/features/workspace/hooks/use-folder-drop.ts`, `renderer/src/features/workspace/ui/welcome.tsx`, `renderer/src/features/workspace/ui/recent-projects.tsx`, `renderer/src/features/workspace/ui/folder-scope-dialog.tsx`, `renderer/src/features/workspace/ui/sidebar.tsx`, `renderer/src/app/composition/folder/use-folder-refresh.ts`.
- Host/services: `electron/project/dialog.ts`, `electron/project/preload.ts`, `electron/window-restore.cjs`, `server/folder.ts`, `server/project-folder-guard.ts`, `server/file-listing.ts`, `server/project-starter.ts`, `server/import-publication.ts`, `server/project-file-mutations.ts`.

**Status:** Release-dependent.

- **Verification:** `pnpm test:renderer`, `pnpm test:server`, `pnpm test:electron`, `pnpm test:electron:smoke`. Covers Welcome/switcher entry, folder drop, broad/large/slow folder scope inspection, starter creation and ownership-tracked rollback, multi-window claim/restore, root landing page (`index.html`/`README.md`), visibility-scoped external refresh, file import, and project retirement.
- **Project shortcuts:** `server/keyword-search-e2e.test.ts` checks registered-root isolation, hidden listing, search exclusion and authorized MCP access. See [J06](#j06-agent) for editing and [J13](#j13-gallery-download) for initial defaults.
- **Release Check:** Real OS folder picker, Finder/Explorer drag-and-drop, Show in Finder/Explorer across macOS/Windows/Linux, and update-barrier window-restore preservation.
- **Gap:** No cross-platform atomic no-replace directory publication primitive; rollback preserves concurrent external additions/edits via `CREATE_INCOMPLETE` (`retainedPath`). See [Import Publication](architecture.md#import-publication).

## J03: Documents

**Intent:** [J03](../design-docs/journeys/README.md#j03-read-and-edit-source-documents) and [Documents design](../design-docs/journeys/documents.md).

**Implementation:**
- Renderer: `renderer/src/features/documents/ui/source/registry.tsx`, `renderer/src/features/documents/application/document-runtime.ts`, `renderer/src/features/documents/application/draft-settlement.ts`, `renderer/src/features/documents/ui/markdown/document.tsx`, `renderer/src/features/documents/ui/markdown/revision-adapter.ts`, `renderer/src/features/documents/ui/markdown/selection-toolbar.ts`, `renderer/src/features/documents/application/open-revision.ts`, `renderer/src/features/settings/ui/appearance/appearance-menu.tsx`.
- Host/services: `server/file-save.ts`, `server/text-file-transaction.ts`, `server/turn-changes.ts`, `server/routes/files.ts`, `server/routes/preferences.ts`, `server/app-config.ts`.

**Status:** Release-dependent.

- **Verification:** `pnpm test:renderer`, `pnpm test:server`, `pnpm test:electron`, `pnpm test:electron:smoke`. Covers format capabilities, hidden-file/config-directory visibility, versioned saves and conflict recovery, detached-draft restore/discard, inline Markdown revision (Undo/Keep), Ask agent selection, JSON outline/source & Find focus, reading typography/appearance persistence, and window-close save barriers.
- **Release Check:** Representative complex PDF/DOCX/media playback in packaged viewers and large-project memory behavior with many open Markdown tabs.
- **Gap:** Markdown relative images lack folder-scoped resolution/lightbox; sandboxed HTML owns internal scroll outside host reading-position capture; executable source HTML isolation remains narrower than full CSP-less script sandboxing; process crashes can lose unsaved edits since keychain draft journaling was removed by product decision.

## J04: Preparation

**Intent:** [J04](../design-docs/journeys/README.md#j04-prepare-a-hard-to-read-file).

**Implementation:**
- Renderer: `renderer/src/features/preparation/public.ts`.
- Host/services: `server/conversion-dispatch.ts`, `server/conversion-scheduler.ts`, `server/extractor-runtime.ts`, `server/sync.ts`.

**Status:** Release-dependent. Media preparation ([removal record](../docs/history/media-transcription-removal.md)) and standalone image OCR are retired; direct media playback and image viewing remain under J03.

- **Verification:** `pnpm test:server`, `pnpm test:python`, `pnpm test:package-inputs`. Covers PDF/DOCX/OCR extraction, freshness checkpoints, process-tree cancellation, managed extractor component install/retry/offline reuse, and unreadable-subdirectory preservation.
- **Release Check:** Live optional-component download/notarization, frozen Windows sidecar extraction without console/focus theft, and real PDF/OCR/DOCX quality across platforms.

## J05: Search

**Intent:** [J05](../design-docs/journeys/README.md#j05-search-and-open-source-evidence).

**Implementation:**
- Renderer: `renderer/src/features/retrieval/ui/project-search.tsx`, `renderer/src/features/retrieval/ui/search/exact-backend.tsx`.
- Host/services: `server/retrieval/index.ts`, `server/retrieval/grep.ts`.

**Status:** Covered (source deterministic checks; search by meaning retired 2026-12-10).

- **Verification:** `pnpm test:server`, `pnpm test:renderer`, and `pnpm profile:pdf-search`. Covers direct Node keyword grep (no index daemon), cross-inline-markup HTML/DOCX phrase matching, line/UTF-16 range alignment, PDF page-occurrence navigation, project/nested-project isolation, staleness/deleted-source filtering, budgets, and request abort.
- **Release Check:** Packaged keyword search over prepared PDF/DOCX sources.
- **Gap:** Inline elements separated only by CSS read as one word; live external-drive unmount mid-scan is not exercised in automated tests.

## J06: Agent

**Intent:** [J06](../design-docs/journeys/README.md#j06-start-and-continue-an-agent-chat) and [Chat design](../design-docs/journeys/chat.md).

**Implementation:**
- Renderer: `renderer/src/features/agent/application/workspace-runtime.ts`, `renderer/src/features/agent/application/session-runtime.ts`, `renderer/src/features/agent/application/project-agents.ts`, `renderer/src/features/agent/hooks/use-agent-access.ts`, `renderer/src/features/agent/domain/context.ts`, `renderer/src/features/agent/ui/transcript/markdown.tsx`.
- Host/services: `server/agent-contract.ts`, `server/agent-adapters.ts`, `server/agent-socket-continuity.ts`, `server/agent-runtime-installer.ts`, `server/antigravity-session-runtime.ts`, `server/routes/agent-sessions.ts`, `server/routes/agent-preferences.ts`, `server/speech/service.ts`.

**Status:** Release-dependent.

- **Verification:** `pnpm check`, `pnpm test:server`, `pnpm test:renderer`, `pnpm test:opencode:native`, `pnpm test:speech:native`, `pnpm verify:onboarding`. Covers project-scoped sessions, queued sends and mid-turn follow-ups, Stop/cancel/reconnect continuity, permission scopes (including clarifying questions and Antigravity hooks/subagents), current-document and passage context/highlights, local voice typing, and bundled OpenCode gateway turns.
- **[Project shortcuts](architecture.md#project-prompt-shortcuts):** `renderer/src/features/agent/ui/composer/prompt-shortcuts.tsx` and `mention-editor.tsx` own shortcut actions and insertion. `server/prompt-shortcuts.test.ts` covers versioned persistence. Run `pnpm test:renderer prompt-shortcuts mention-editor use-stick-to-bottom` for polling, conflict recovery, confirmation, literal insertion, undo and scroll behavior. Run `pnpm test:renderer:a11y -t prompt-shortcuts` for structural accessibility. Verify contrast and long collections in the built app.
- **Release Check:** Signed bundled OpenCode + hosted OpenQuill turn/credits, live Claude/Codex/Antigravity CLI installation and OAuth sign-in across OSes (including Windows Antigravity hook launcher), and packaged OS microphone permissions for voice typing.
- **Gap:** Manual-code OAuth in Antigravity remains blocked on POSIX (hidden login terminal does not relay stdin); live provider subagent/image-generation hooks and real-provider writing quality remain outside automated checks.

## J07: Converge

**Intent:** [J07](../design-docs/journeys/README.md#j07-converge-chat-into-a-document).

**Implementation:**
- Renderer: `renderer/src/features/agent/application/session-runtime.ts`, `renderer/src/features/agent/ui/transcript/turn-changes-card.tsx`, `renderer/src/features/agent/domain/citation.ts`, `renderer/src/features/documents/application/document-runtime.ts`, `renderer/src/app/composition/layout/workspace-panes.tsx`.
- Host/services: `server/project-file-mutations.ts`, `server/text-file-transaction.ts`, `server/project-operations/index.ts`, `server/turn-changes.ts`, `server/agent-runtime-instructions.ts`.

**Status:** Release-dependent.

- **Verification:** `pnpm test:server`, `pnpm test:renderer` (including `agent-convergence.test.tsx`, `turn-changes.test.ts`, `open-revision.test.ts`). Covers Chat→Documents navigation retaining session/queue, `edit_file`/`write_file` routing and version checks, turn-baseline scanning and Undo/Keep inline review, `#:~:text=` and Antigravity file citations, and fenced block Copy.
- **Release Check:** Real-runtime requested draft/revision followed by inline review and editor save across Claude, Codex, Antigravity, and StashBase Agent.
- **Gap:** A `#:~:text=` citation spanning a rendered line break does not locate; large-project per-turn baseline scan cost is unmeasured.

## J08: External MCP

**Intent:** [J08](../design-docs/journeys/README.md#j08-connect-an-external-agent-through-mcp).

**Implementation:**
- Renderer: `renderer/src/features/settings/ui/mcp/mcp-access-panel.tsx`.
- Host/services: `server/project-operations/index.ts`, `mcp/server.ts`, `server/routes/mcp-http.ts`, `server/mcp-http-service.ts`.

**Status:** Release-dependent.

- **Verification:** `pnpm test:server`, `pnpm test:mcp`. Covers HTTP and stdio transport parity, token auth/rotation, Docker listener retirement, project-scoped direct/prepared reads (source paths only, no internal AppData paths), mutations, and keyword search.
- **Release Check:** Packaged stdio launcher and copied configuration tested with representative external MCP clients on macOS, Windows, and Linux.

## J09: Bug report

**Intent:** [J09](../design-docs/journeys/README.md#j09-prepare-and-hand-off-a-bug-report).

**Status:** Retired. The built-in bug-report window and redaction/handoff pipeline were removed; the stable ID records removal, not a gap.

**Implementation:** Native **Help -> Report an Issue** (`electron/multi-window.cjs`) opens the GitHub issue tracker directly (`shared/links.json`).

**Evidence:** `electron/multi-window.test.cjs` verifies the Help menu link; `server/client-error.test.ts` covers client error log redaction.

## J10: Core loop

**Intent:** [J10](../design-docs/journeys/README.md#j10-turn-a-local-project-into-durable-agent-assisted-work).

**Implementation:**
- Renderer: `renderer/src/app/composition/folder/use-agent-environment.ts`, `renderer/src/app/composition/folder/refresh-folder.ts`.
- Host/services: composed from J02, J03, J05, J06, and J07 owners; user workflow conventions live in the project's `AGENTS.md` / `CLAUDE.md`.

**Status:** Release-dependent.

- **Verification:** Covered mechanically by J02–J07 suites (`pnpm check` + renderer/server suites).
- **Release Check:** End-to-end packaged pass from an empty project (and a reference-filled project) through brainstorming, requested drafting, inline revision, save, and return.

## J11: Conversation to project

**Intent:** [J11](../design-docs/journeys/README.md#j11-turn-a-conversation-into-a-project).

**Status:** Retired. Unbound conversations and migration flows were removed in favor of project-first entry; the stable ID records removal, not a gap.

**Implementation:** `server/agent-contract.ts`, `server/routes/agent-sessions.ts`, `renderer/src/features/agent/application/workspace-runtime.ts`, `server/claude-history.ts`, `server/codex-history.ts`, `server/opencode-agent.ts`.

**Evidence:** Agent contract tests reject absent/unbound/aggregate scopes; workspace runtime tests enforce Welcome without a session until project entry.

## J12: Build Wiki Pages

**Intent:** [J12](../design-docs/journeys/README.md#j12-build-wiki-pages-from-a-local-folder).

**Implementation:**
- Renderer: `renderer/src/features/agent/ui/workspace.tsx`, `renderer/src/features/agent/application/session-runtime.ts`.
- Host/services: `server/project-file-mutations.ts`, `server/sync.ts`. Wiki conventions come from the user's request or project `AGENTS.md` / `CLAUDE.md`.

**Status:** Release-dependent.

- **Verification:** Covered mechanically by J04–J07 suites (runtime gates, retained requests during setup, approvals, confinement, file writes without waiting on preparation).
- **Release Check:** Real-provider generation review on a mixed-format project for source grounding and preservation of existing wiki pages.

## J13: Gallery download

**Intent:** [J13](../design-docs/journeys/README.md#j13-use-a-module-from-the-gallery).

**Implementation:**
- Renderer: `renderer/src/app/composition/gallery/use-gallery-shop.tsx`, `renderer/src/features/workspace/hooks/use-project-entry.ts`, `renderer/src/features/workspace/ui/create-project-dialog.tsx`.
- Host/services: `server/gallery-catalog.ts`, `server/routes/gallery.ts`, `server/module-archive.ts`, `server/project-starter.ts`, `server/import-publication.ts`, `server/routes/project.ts`, `shared/module-manifest.ts`, `scripts/modules/`, `electron/multi-window.cjs`.

**Status:** Release-dependent.

- **Verification:** `pnpm test:protocols`, `pnpm test:renderer`, `pnpm test:server`, `pnpm check:modules`, `pnpm test:electron:smoke`. Covers composable `modules[]` index/fallback, cover proxy & CSP, 0/1/N module selection in **Create a project**, streaming tar/gzip validation, packaging-file stripping, `@`-linked guides, schedule merging, destination conflicts, and ownership-tracked rollback. Legacy `/api/github/import` was removed on 2026-12-14.
- **Shortcut defaults:** `server/project-starter.test.ts` verifies ordered shortcut assembly and generated IDs alongside schedules. `scripts/modules/modules.test.ts` checks module packaging and archive staging. Existing projects retain their own collections.
- **Release Check:** Live Cloudflare R2 index/archive publication (`.github/workflows/modules-publish.yml`), CDN cover loading, and packaged project creation across platforms.

## J14: Scheduled tasks

**Intent:** [J14](../design-docs/journeys/README.md#j14-run-a-scheduled-task-in-a-project).

**Implementation:**
- Renderer: `renderer/src/features/agent/ui/scheduled/scheduled-tasks-view.tsx`.
- Host/services: `server/scheduled-tasks.ts`, `server/scheduled-run-executor.ts`, `server/routes/scheduled-tasks.ts`, `electron/scheduled-tasks/scheduler.ts`, `electron/scheduled-tasks/ipc.ts`.

**Status:** Release-dependent.

- **Verification:** `pnpm test:server`, `pnpm test:electron`, `pnpm test:renderer`. Covers lenient project task-file (.schedules.json) parsing/conflicts, file-rename sync, at-most-once claims, five-minute on-time window (no late runs), missed-run grouping, headless `turbo` execution, pause/quit/update-barrier gating, IPC authorization, and schedule/run-history UI.
- **Release Check:** Packaged macOS/Windows/Linux runs with signed-in agents, sleep-through missed runs, and hidden-window reveal behavior.

## Maintenance Rule

Update this map when code ownership, verification entry points, status, or
unresolved gaps change. Keep stable `Jxx` anchors and current state only—delete
resolved gaps once covered by tests instead of appending dated manual pass
diaries. [UI Release Sanity](../release-checklists/ui-sanity.md) owns the
packaged checklist.

## Cross-cutting Gaps

- **Performance budgets:** no automated CI thresholds for startup, interaction latency, disposal memory, or bundle size; use [scripts/profiling](../scripts/profiling/README.md) before/after performance work.
- **HTTP reconnect & Settings boundary:** HTTP uses polling/explicit retry rather than a bounded reconnect ladder; Settings has no isolated React error boundary (render failure remounts the shell).
- **Visual & full-journey automation:** `pnpm test:renderer:a11y` checks Story interactions and structural axe rules in light theme only; painted contrast, dark-theme visual checks, and real-provider/packaged E2E remain manual release acceptance.

These are engineering or verification boundaries, not additional product features.
