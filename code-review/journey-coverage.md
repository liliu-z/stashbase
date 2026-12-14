# Journey Coverage

Start here for a journey review: choose its boundary and implementation entry
points, then inspect the code and evidence. [User Journeys](../design-docs/journeys/README.md)
states required outcomes; [Engineering Boundaries](architecture.md) owns invariants.
Tests own fixtures and exact assertions. This is not a source inventory or a review-completion percentage.

## Evidence Model

| Evidence | Establishes |
|---|---|
| Contract Test | Deterministic interfaces, invariants, failures, and recovery at the lowest useful layer |
| Driven Runtime Pass | A named observable flow through the built app, within its recorded substitutions and limits |
| AI Eval | Probabilistic retrieval, grounding, or task quality on representative inputs |
| Release Check | Packaged, native, credentialed, or third-party behavior unavailable to source tests |

**Covered** requires decisive evidence for every Required result. **Partial**
means some results lack it. **Release-dependent** reserves named external or
packaged checks. **Gap** identifies contradicted or unproven behavior. These
labels concern evidence, not feature completion. A broad command or passing count is
not proof.

Format evidence follows the [Documents capability matrix](../design-docs/capabilities/project-files.md#format-capability-matrix):
editable prose/structured text, preview-only text, prepared binary documents,
and OCR images. One representation cannot prove another.

For horizontal review, follow a shared capability across these rows and inspect
its [current engineering owners](architecture.md#shared-capability-owners).
The map is navigation, not proof that every caller has been reviewed.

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
| [J14 Scheduled tasks](#j14-scheduled-tasks) | [Scheduled Tasks](../design-docs/capabilities/scheduled-tasks.md), [Agent Sessions](../design-docs/capabilities/agent-sessions.md), [Project Files](../design-docs/capabilities/project-files.md), [Project Entry](../design-docs/capabilities/project-entry.md) | [Scheduled tasks](architecture.md#scheduled-tasks), [Agent sessions](architecture.md#agent-sessions-and-permissions), [Native lifecycle](architecture.md#native-lifecycle-and-updates) |
| [J13 Gallery download](#j13-gallery-download) | [Project Entry](../design-docs/capabilities/project-entry.md) | [Gallery](architecture.md#gallery), [Import](architecture.md#import-publication) |

## J01: Onboarding

**Intent:** [J01](../design-docs/journeys/README.md#j01-complete-onboarding-and-reach-first-value).

**Implementation:** Renderer: `renderer/src/app/bootstrap/startup.tsx`, `renderer/src/app/composition/layout/workspace-titlebar.tsx`, `renderer/src/features/settings/ui/account/titlebar-account-controls.tsx`, `renderer/src/features/workspace/ui/welcome.tsx`.
Host/services: `electron/main.cjs`, `server/folder.ts`.

**Status:** Release-dependent.

- **Contract Test:** startup ownership/readiness, native activation and window
  isolation, empty-home startup/registry/restart, Settings persistence, account entry,
  agent preparation, and update state/authorization. Entry points:
  `pnpm test:renderer`, `pnpm test:server`,
  `pnpm test:updates`, `pnpm test:electron`, and `pnpm test:electron:smoke`. Key persistence survives daemon reconfiguration
  failure; these tests do not prove rollback of saved configuration.
  `scripts/electron/dev.test.mjs` builds real boundary sources in an isolated
  fixture and loads them in a substitute desktop child, covering missing/stale
  development output and refusing launch after a build failure. It does not
  establish native Electron or renderer behavior.
- **Driven Runtime Pass:** a 2026-09-16 isolated built-server pass verified that
  first launch creates an empty default home and no project membership; restart
  preserves existing unregistered files, and explicit open registers only the
  requested project. `server/folder-startup.test.ts` owns these startup
  regressions. This pass does not establish packaged Welcome composition.
  Earlier isolated macOS built-app passes cover Welcome/Recent,
  independent windows, orphan recovery,
  delayed-start activation, save-refused quit and later reopen,
  and theme writes. OS URL registration/key protection are substitutes.
  Account identity/menu is tested; a seeded session did not prove live sign-in.
  A 2026-09-15 isolated Chromium pass renders the server-owned sign-in success
  and failure pages in light and dark modes, with visible return buttons and
  no horizontal overflow. Screenshots verify composition; this pass does not
  exercise a real OAuth provider or native protocol handoff.
  A built-server delayed fake-Codex pass (2026-09-15) kept health requests
  responsive and issued one probe; it proves liveness, not a model turn.
  The development tools dialog triggers a preview in the sidebar footer.
  `sidebar-update-preview.test.tsx` covers developer-dialog dismissal, footer placement,
  inert preview installation, and restoration of real update actions.
  `update-preview.test.tsx` covers selecting a state before starting the preview.
  An isolated Electron/Vite pass (2026-09-15) opens the developer controls,
  starts the default ready-to-install preview, and visually verifies the card
  above Gallery in the expanded sidebar with Settings closed. Clicking the
  preview's restart action leaves the window running; the close icon removes the preview.
  Controlled updater passes cover a found release downloading in the background
  and waiting at ready until an explicit restart, dismissed notices, Settings
  actions, native input locking, save barriers, and handoff failure rollback,
  not replacement. A built-app pass (2026-10-17) set main's development update
  simulation through the window's preload bridge: available and downloading left
  the sidebar footer empty, ready showed Restart to update above Gallery, and
  clicking it left the unpackaged window running.
- **AI Eval:** first-discussion quality belongs to J10; retrieval quality to J05.
- **Release Check:** signed/notarized first launch, offline startup, actual
  native picker, first-session-to-returning-session flow, and N→N+1 updates on
  supported platforms.
- **Gap:** no full pass demonstrates understanding local/derived/hosted data,
  entering an empty project, useful brainstorming, and returning without
  unnecessary onboarding. Real update download, replacement, and relaunch remain
  unproven by controlled handoff; unpackaged builds report unsupported.
- **Appearance at launch (2026-09-27):** Electron main keeps the last applied
  appearance beside the workspace session, sets `nativeTheme` and the
  spellchecker before the first window opens, and hands the record to each new
  window, which applies it before its first render. The window background,
  native chrome, theme tokens, fonts, and sizes therefore match on first paint.
  `electron/window/appearance.test.cjs` covers restore, refusal, spellcheck, and
  repaint; `electron/renderer/runtime.test.cjs` covers the first-paint argument;
  `use-appearance-surface.test.ts` covers handing each applied record to the desktop.
- **Appearance customization (2026-09-27):** themes, fonts, reading layout,
  page texture, reduce motion, and editor aids. `shared/protocols/http/appearance.test.ts`
  holds every theme to WCAG AA text contrast; `server/routes/appearance.test.ts`
  covers persistence, per-field fallback, and refusal of font names that could
  escape CSS; `electron/text-services/text-services.test.cjs` covers font listing,
  capability refusal, and the spelling menu; `editor-panel.test.tsx` and
  `writing-aids.test.ts` cover the Settings rows, font picker, word count, and
  focus-mode marking. `appearance-menu.test.tsx` covers the page texture write,
  the note that grain shows only on light pages, and filling, keeping and
  reopening the menu's custom font. The painted textures are
  stylesheet-only (`markdown/document.css`); an isolated built Electron pass
  (2026-11-06) captured None, Dots and Grain on White and Paper in light and
  dark. **Gap:** font enumeration on macOS and Windows and native
  spellcheck suggestions are unproven by a driven pass on those platforms.
- **Sign-in recovery (2026-09-15):** `settings/hooks/account-context.tsx` owns
  one browser wait shared by sidebar, composer, and Account Settings.
  `use-account.test.ts`, `account-panel.test.tsx`, and
  `app/composition/layout/workspace-sidebar.test.tsx` cover read failure/retry,
  duplicate command suppression, shared waiting across Settings reopening, and
  stopping local polling. `server/hosted-account.test.ts` and
  `server/account-route.test.ts` cover transient refresh preservation, confirmed
  revocation, stale refresh isolation, late OAuth after sign-out/new attempts,
  and callback/native-return contracts. These focused suites pass 45 tests.
  An isolated built Electron pass with controlled account responses exercises
  initial-read retry, shared waiting, Settings reopening, and Stop waiting; native
  boundary smoke also passes. Host/renderer types and builds pass. The full renderer
  gate encountered the existing 401-line file-tree limit and a J07 test timeout
  (its focused rerun passed); the new duplicate lifecycle check was removed and
  duplication passed on recheck. Real Google/Supabase login and packaged protocol
  handoff remain unproven.

**Desktop sign-in proxy recovery (2026-10-18):** Auth requests now use
`server/hosted-auth-transport.ts` and the private
`electron/account/auth-network.ts` Chromium relay. `hosted-auth-transport.test.ts`
covers fixed-target authority, request/response bounds, exchange/refresh/profile/
logout, provider refusals, cancellation, shutdown and no direct fallback.
`hosted-account.test.ts` reproduces the callback's former generic `fetch failed`
and checks DNS, reset, certificate, proxy and timeout explanations without
credentials. The native `electron/account/auth-network-smoke.cjs` exercises real
Chromium PAC-selected HTTPS CONNECT and a proxy change to an unavailable listener.
An isolated built-host/Electron pass used a local TLS Auth fixture and CONNECT
proxy: PKCE completed, a later rejected tunnel produced the specific callback
error, and the prior session survived. The rendered callback was inspected in a
browser; the full diagnostic and return button fit the card. These controlled
fixtures do not establish live Google/Supabase login, authenticated corporate
proxies, OS settings on Windows/Linux, or the reporting user's network.

**Email login and explicit linking (local, unreleased):**
The shared account dialog provides in-app email OTP login and sign-in method
management. The host owns email flow retirement and durable sessions; its focused
checks exercise cancellation after verification and safe renderer state. API
integration tests use real disposable PostgreSQL and captured delivery, exercising
single-use codes, expiry/attempt limits, failed delivery, retained identity/customer
association, Google protocol linking, conflicting identities, disconnect and revoked
link sessions. Google responses in these tests are fixtures, not real consent.
A driven built-renderer/host/Electron relay pass completed in-app email login
against that local API and retained the original UUID and Plus subscription.
The website dialog completed email login and explicit Google fixture linking;
website logout left the desktop session active. Both dialogs were visually
inspected. Production email delivery, live provider linking and packaged upgrade
behavior for this change require release verification. Regression checks also
cover browser-launch failure recovery, explicit connect/disconnect intent, and
retired website polling responses. Desktop dialog regression checks also cover
returning to a completed overview after Google connect/disconnect, hiding the
spent-code countdown there while preserving the send limit for a new change,
and opening sign-in methods without implicitly starting verification. A built
Storybook browser pass checked the overview and explicit entry to email
verification; it used fixture account ports, not a live mailbox or Google consent.
The email-code step has a dedicated Story for accessibility and visual review.
Dialog tests exercise code focus, the directly editable destination and Google
alternative, and changing the email with the old attempt retired.
A browser pass through the email-code Story inspected both light and dark
layouts and confirmed the expanded fields and inline resend control. Direct
email-edit regression checks cover retiring the old attempt and preserving the
resend cooldown.

**Better Auth client integration (2026-10-21, local only):**
`server/hosted-account.ts` now uses the API's PKCE desktop transfer, opaque host
session, cookie-free native relay, and short-lived API JWTs. Its focused tests
cover exchange, renewal, revocation, stale refreshes, post-exchange sign-out,
legacy-token refusal, profile failure and safe renderer state. The native PAC
smoke passes against the new fixed API host. An isolated built-host/Electron
runtime pass used the actual API with disposable PostgreSQL and a Google protocol
fixture: login completed through the real loopback route, the imported UUID kept
its Plus subscription, an expired JWT renewed the database session, and sign-out
revoked the JWT. The website passed its own Google-button/callback, reload,
session-renewal, subscription and logout flow against that same local API;
website logout left the independent desktop session active. No production state
was changed by that local pass.

**Production desktop authentication verification (2026-10-21):** An isolated
profile of the released macOS 2.16.14 app completed a fresh real Google login
through Supabase after new Supabase sign-ups were disabled. Its refreshed
session retained the original imported user ID and active Pro subscription.
The updated source Electron app with its built renderer completed real Google
login through the production Better Auth API and loopback callback, retained
the same user ID, subscription period and cancellation state, and renewed its
API JWT through its opaque desktop session. Only the isolated profiles' local
expiry timestamps were expired to exercise renewal; production subscription,
credits and session expiry were not edited. Test telemetry was disabled.
The new desktop kept its signed-in account and Pro state after a full restart;
the rendered Sign out action returned the app to its signed-out state.
Existing users can continue signing in on old releases while the API accepts
Supabase sessions. New users need the updated client. The 2.16.15 upgrade notice
asks users to sign in again with their original Google account; this rollout
does not force an update. Packaged 2.16.15 installation, OS protocol return and
cross-platform manual checks remain separate release evidence.

**Development callback return (2026-10-21):** A source launch registered generic
Electron as the `stashbase://` handler, then the callback opened that scheme.
On macOS the additional project argument is not supported, so this could open
Electron's default page. `multi-window.test.cjs` now exercises the entrypoint's
registration and proves source launches leave the OS handler untouched while
packaged launches register it. `hosted-account.test.ts` verifies source callback
pages contain neither a protocol link nor redirect/close script, and retain
manual return guidance. Packaged callbacks retain their authenticated native
acknowledgement and fallback button. These regressions do not substitute for a
real packaged OS protocol handoff. A real Google sign-in in an isolated source
Electron profile then passed: the browser visibly retained its success page
and manual return guidance, the existing desktop showed the signed-in account
and active Pro subscription, and no generic Electron page opened.

## J02: Folder

**Intent:** [J02](../design-docs/journeys/README.md#j02-add-and-open-a-folder).

**Root landing page (2026-10-29, updated 2026-12-11):** App composition's
`use-document-workspace.ts` opens root `index.html` (falling back to root
`README.md`) as a kept tab when no tabs are restored and no document navigation
has started, so opening another file does not replace the project guide. Its composition
tests cover delayed listings, restored work, nested-only and empty projects,
unreadable files, and no reopening after closure or refresh; `app.test.tsx`
exercises the tab and Files selection in the mounted shell. An isolated macOS
Electron source pass visually confirmed the HTML preview, closure through a
focus refresh, kept-tab restoration, and no default for a nested-only project.
Packaged and Windows/Linux behavior remains unverified.

**Implementation:** Renderer: `renderer/src/features/workspace/hooks/use-project-entry.ts`, `renderer/src/features/workspace/hooks/use-project-entry-receiver.ts`, `renderer/src/features/workspace/hooks/use-folder-drop.ts`, `renderer/src/features/workspace/ui/welcome.tsx`, `renderer/src/features/workspace/ui/framed-column.tsx`, `renderer/src/features/workspace/ui/recent-projects.tsx`, `renderer/src/features/workspace/ui/folder-drop-overlay.tsx`, `renderer/src/features/workspace/ui/folder-scope-dialog.tsx`, `renderer/src/features/workspace/ui/sidebar.tsx`, `renderer/src/features/workspace/application/open-folder.ts`, `renderer/src/features/workspace/application/remove-folder.ts`.
Host/services: `electron/project/dialog.ts`, `electron/project/preload.ts`, `server/folder.ts`, `server/project-folder-guard.ts`, `server/github-import.ts`, `server/project-file-mutations.ts`, `electron/window-restore.cjs`.

**Status:** Partial and release-dependent.

- **Broad, large, and slow-folder advisory confirmation + listing resilience (2026-12-09):** Before
  entering an unregistered directory chosen via the folder picker or Welcome
  drop, `useProjectEntry` calls `POST /api/projects/inspect`
  (`server/project-folder-guard.ts`). Already-registered projects skip
  inspection; broad system, volume, home, and top-level personal roots
  (including Windows `AppData`, `OneDrive` / `OneDrive - *`, and redirected
  OneDrive personal buckets) return `broad-root` without scanning disk, while
  other directories run a bounded-concurrency BFS probe (3,000 visible entries
  or 600 ms budget, skipping hidden, excluded cache, and OS system directories).
  Exhausting the budget with unread subdirectories warns as `large-folder` (at
  or above 500 seen entries) or `slow-folder` (below 500). When a warning
  returns, `FolderScopeDialog` mounted in `renderer/src/app/shell.tsx` pauses
  entry and offers **Choose another folder** or **Open anyway**; missing or
  unreadable paths fail open. Host inspect outcomes and renderer dialog/loading
  decisions emit bounded `project_folder_scope` telemetry without paths.
  `GET /api/files` (`server/file-listing.ts`, `server/routes/files.ts`)
  traverses directories concurrently without per-file `lstat` on known dirent
  types, aborts on response close, and `FileTreeLoading` surfaces a **Choose
  another folder** escape hatch if initial listing stays pending past 4 s.
  `server/project-folder-guard.test.ts`, `server/__tests__/file-listing.test.ts`,
  `server/telemetry.test.ts`, `api.test.ts`, `use-project-entry.test.ts`,
  `folder-scope-dialog.test.tsx`, and `file-tree.test.tsx` cover these rules.
  Visual verification on a real broad, slow, or multi-thousand-file local folder
  across light and dark themes remains to be checked in the running app.

- **Welcome folder drop (2026-12-08):** Welcome accepts one local folder dropped
  onto the pane, resolving its path in preload via `webUtils.getPathForFile`,
  verifying `isDirectory()` behind `authorizeSender` in `electron/project/dialog.ts`,
  and routing through `useProjectEntry.openDropped`. `project.test.ts`,
  `dialog.test.cjs`, `preload.test.cjs`, `folder-picker.test.ts`,
  `use-folder-drop.test.tsx`, `use-project-entry.test.ts`, and `welcome.test.tsx`
  cover schema validation, sender/path/directory checks, neutral `DROP_TARGET`
  overlay state, modal/disabled gating, and multi-item/file refusals; `smoke.cjs`
  verifies that a scripted `File` returns `invalid-request` in the live Electron
  preload. Real Finder/Explorer OS drags and painted overlay inspection remain
  unproven.

- **Welcome chrome, two-column entry & starter projects (2026-12-08; updated 2026-12-09):**
  With no folder open, `workspace-layout.tsx` omits the sidebar and disables its
  toggle shortcut, while `workspace-titlebar.tsx` surfaces an icon-only Settings
  control (with Tooltip) alongside the Account control (`titlebar-account-controls.tsx`)
  sharing `account-menu-content.tsx` with the sidebar footer. Welcome pairs
  **Get started** (`Create a project`, opening the shared name/location
  confirmation dialog in `import-github-dialog.tsx` backed by
  `POST /api/projects/create` and `server/project-starter.ts`, scaffolding the
  starter HTML guide, `AGENTS.md`, `CLAUDE.md`, setup workflow, profile,
  work-notes folder, and past-work folder only into a brand-new directory
  without touching existing folders, beside an inset dashed `Open folder` /
  drop zone) with **Recent projects** (`recent-projects.tsx`, with single-line
  rows, shared right-click/`"…"` row actions, and a seamless `CommandInput`
  header filter toggle past five rows). `workspace-layout.test.tsx`,
  `titlebar-account-controls.test.tsx`, `recent-projects.test.tsx`,
  `welcome.test.tsx`, `use-project-entry.test.ts`, `github-import-api.test.ts`,
  `server/project-starter.test.ts`, `app.test.tsx`, and `smoke.cjs` cover these
  contracts, including ownership-tracked rollback preserving concurrent external
  additions/edits (`CREATE_INCOMPLETE` + `retainedPath`) and shared batch
  cancellation draining sibling downloads and archive writes before staging
  cleanup; visual inspection of the live Welcome screen and newly created
  starter `index.html` preview across window sizes and light/dark themes remains
  to be checked in the running app.

- **Launch reopens the last projects (2026-10-18):** main records the projects
  its windows show and reopens them, one window each, through the project-entry
  claim. `electron/window-restore.test.cjs` covers the record's round trip and
  damage, failed writes, focus order, the last-closed stand-in, window reuse
  after a refused entry, and Welcome when nothing reopens. Four isolated macOS
  built-app launches (scratch HOME and userData, port 8097) verified: two
  project windows recorded with the focused one last and kept through a real
  `app.quit()`; the relaunch reopened both, the second window restoring its
  open document tab; closing both windows with the app running kept the last one
  closed, which the next launch reopened alone; with that folder deleted, the
  launch stayed on Welcome, Recent kept the row, and the record cleared. An
  update installation closes windows through Electron's installer before
  `before-quit`; main's gate that keeps the record then (the update barrier
  being active) has no test and was not driven, since no real update was
  installed. Windows briefly show
  Welcome before their project enters. After integrating the 2.16.10 mainline,
  the complete source gate passed (the renderer size violation was corrected
  and its affected gates rerun). A fresh isolated macOS built-app pass on port
  18111 opened a disposable project with the native folder picker, opened a
  kept Markdown tab, quit cleanly, and restored both project and tab on relaunch.
  Telemetry reported unavailable, and both exits released the test port.

- **Sidebar project switcher (2026-10-14; updated 2026-12-09):** the folder
  header's name opens a menu of recent projects plus Open and Create (the
  standalone Import from GitHub entry was removed from Welcome and the switcher,
  leaving Gallery Copy as the copy flow), driving the
  window's shared `useProjectEntry`; the leading folder glyph owns the fold.
  `sidebar.test.tsx` covers the routing to entry, the current project as a
  no-op, same-name disambiguation, the failure line, and Show in Finder
  revealing the current project (with its failure line). `routes/project.test.ts`
  refuses to reveal an unregistered or missing folder. `http.test.ts` pins the
  file-manager command per platform; on Windows the path is quoted inside
  Explorer's `/select,` switch and passed verbatim, because a space or comma had
  opened another folder (2026-11-15). A Windows 11 run revealed a file under a
  folder containing both, and Explorer opened that folder with the file selected.
  macOS and Linux reveals remain undriven. An isolated macOS
  built-app pass opened a seeded project, chose another recent project from the
  switcher, and got a second window on it while the first kept its project and
  closed the menu. Open and Create through the switcher reuse the
  entry flow's existing evidence and were not driven again.
- **Linux project entry (2026-10-13):** Main windows now keep the native menu
  visible on Linux, exposing File → New Window from an occupied project. The
  Electron menu contract covers this chrome option and the New Window action;
  a packaged Linux desktop check remains needed to confirm the painted menu.
- **Contract Test:** `pnpm test:renderer`, `pnpm test:server`, and `pnpm test:electron` cover asynchronous
  open/commit, cancellation, GitHub staging/publication rollback, project
  retirement, retained nested projects and preparation, and distinct path
  whitespace/case/Unicode identities. Scoped HTTP/agent regressions now preserve
  a trailing-space project through reads, saves, and index status. Shared entry
  tests cover copy/entry retry separation, explicit folder conflicts, cancellation
  before late results, retained Recent records, receipt recovery, and workspace
  readiness. GitHub/Gallery acquisition now uses file snapshots; the J13 archive
  tests own transport/extraction evidence. Native tests cover Welcome reuse,
  self/peer focus, occupied-window
  isolation, serialized allocation, and stale acknowledgements.
- **Driven Runtime Pass:** isolated macOS built app/server (2026-09-14): existing
  open, failed-open retention, alias focus, empty creation, duplicate rejection,
  registration without unrelated window rebind, and a real
  shallow `octocat/Hello-World` clone. Picker selection/creation, URL registration,
  and key protection are substituted. The Git pass does not prove background
  listing/index completion. A 2026-09-15 built-service HTTP pass with the real
  Python/MFS daemon additionally preserved a trailing-space project through
  open/read/save/search and rejected a save from another window request scope.
  This is API evidence, not a new full UI pass; desktop control permission was
  unavailable during the v2.7.0 retry. An isolated built-renderer Electron pass
  (2026-09-15) drove real pointer input across a Welcome recent row: the drag
  selected the project's name and path and sent no open request, a plain click
  still posted `/api/projects/open` for that path, and the row's remove control
  faded once the pointer left instead of standing on an untinted row.
  A further isolated built-app pass (2026-09-15) exercises Open, Create, Recent,
  GitHub Import, and Gallery Copy through the shared entry flow. Welcome is
  reused; self/peer requests focus the existing project; an occupied source
  keeps its project while a new window opens. A real shallow `octocat/Hello-World`
  copy survives an injected handoff refusal, and network observation confirms
  Retry sends no second import POST. Explicit Open existing folder resolves the
  Gallery destination conflict. System picker choices and Gallery index bytes
  are controlled; source/server builds and native window routing are real.
- **Boot and open reconcile pass (2026-09-21):** an isolated macOS built app
  with a real Python/MFS daemon and no embedding key started with two registered
  projects. Boot bound both and reconciled neither: the server log held no
  project reconcile, and the project that was never opened still reported zero
  documents at exit. Opening the other through a window-origin
  `/api/projects/open` reconciled its 300 Markdown sources in about four
  seconds, and a concurrent window-origin request loop saw no response slower
  than 22 ms across the first second and a half of it. This is API evidence
  from the desktop window's origin, not a UI pass, and it does not establish
  behavior for large mixed-format folders or with an embedding provider.
- **AI Eval:** not required.
- **Release Check:** real OS folder picker, file drop, and packaged public Git import.
- **External tree refresh (updated 2026-11-02):**
  `renderer/src/app/composition/folder/use-folder-refresh.ts` refreshes the active
  listing on every window focus before throttling explicit-folder reconciliation.
  One five-second listing poll also discovers external changes while the page
  stays visible; hiding pauses it, and becoming visible refreshes immediately.
  Polling never starts search reconciliation. `use-folder-focus-refresh.test.tsx`
  covers additions/renames/deletions without focus, quick returns within the sync
  throttle, hidden/visible transitions, shared slow reads, sync failure,
  project switch/closure, late success/failure completion, and timer/listener cleanup.
  Scope retirement aborts the focus request so a retired project's failure cannot
  replace the current project's notice. An isolated macOS Electron pass against
  the source host and renderer observed real external additions, renames and
  deletions within the next listing poll, with no focus events. The open Markdown
  document and its unsaved text survived every update; the test held its save
  request so disk bytes remained unchanged. Repeated synthetic window-focus
  events refreshed a new file during the sync throttle without another sync.
  The rendered tree and retained draft were visually checked. Native Windows
  external edits, physical rapid app switching and packaged behavior remain
  unverified. The earlier focus-refresh regression was
  reproduced in the running macOS app: `li-kb/journal` existed on disk and in
  the host listing, but the Files tree retained its earlier three entries.
  A built macOS runtime pass opened a temporary project and kept its Markdown
  document open. After external additions and native window switching, the host
  logged reconciliation of the new source; both the accessibility tree and a
  screenshot confirmed the new directory, empty directory, and binary in Files
  with the original document still open. Rename/deletion coverage is automated;
  real-provider indexing quality and large-project reconciliation cost remain unproven.
  A 2026-10-09 integrated built-app pass repeated external directory/source and
  empty-directory additions with a Markdown document open. Hiding and returning
  to the isolated macOS window refreshed Files and retained the open document.
  The 20 focused refresh/preparation tests, all 12 renderer gates, host types,
  Electron contracts, and documentation validation passed after adding failure
  retirement on project switch and closure.
- **File import (2026-09-16):** Files exposes `FileImport` through
  `useFileImport` and `createUploadAdapter`. The file tree's empty-space context
  menu offers Import files; no idle import row precedes the file list.
  `file-import.test.tsx` exercises menu-to-picker wiring and pending/completed
  feedback alongside an existing file listing. Picking files copies them into the
  captured project root; a drop lands in the folder the tree resolves under the
  pointer (see J03's move by drag). Partial results retain successful paths
  and allow retry of refused files only, into the same folder; lost responses
  require checking the refreshed listing. Adapter/hook tests cover partial retry and project retirement.
  An isolated built Electron pass supplies browser File objects through the input
  and a DOM drop, verifies actual server publication, preserves a colliding source,
  and observes confirmation/tree refresh. The context-menu follow-up also verifies
  chooser activation and visually checks the idle list without an import row.
  The native OS chooser/drop remains a release check.
- **Gap:** no cross-platform atomic no-replace directory publication primitive;
  concurrent user additions/edits must survive rollback. See
  [File Transactions](architecture.md#import-publication).
  Cross-platform native-picker and signed-installer validation remain release checks.

## J03: Documents

**Intent:** [J03](../design-docs/journeys/README.md#j03-read-and-edit-source-documents).
The [Documents design](../design-docs/journeys/documents.md) owns navigation, continuity,
and recovery behavior; the evidence below establishes its exercised paths.

**Implementation:** Renderer: `renderer/src/features/documents/ui/source/registry.tsx`, `renderer/src/features/documents/application/document-runtime.ts`, `renderer/src/features/documents/ui/markdown/document.tsx`, `renderer/src/features/documents/ui/markdown/mermaid-blocks.tsx`.
The Markdown reading bar composes the Settings-owned
`renderer/src/features/settings/ui/appearance/appearance-menu.tsx`; durable
font and text-size preferences cross `shared/protocols/http/appearance.ts` to
`server/app-config.ts` and are stamped on the document root by
`renderer/src/shared/runtime/appearance-surface.ts`.
Inline review: `renderer/src/features/documents/domain/revision.ts`,
`renderer/src/features/documents/ui/markdown/use-revision-review.tsx`,
`renderer/src/features/documents/ui/markdown/revision-adapter.ts` over a patched
`@milkdown/plugin-diff` (`patches/`).
Turn review: `renderer/src/features/documents/application/open-revision.ts`
(`openTurnChangeReview`), `infrastructure/turn-change-api.ts`, and the reversed
labels and colours in `ui/markdown/revision-adapter.ts`, `review-bar.tsx` and
`document.css`; host `server/turn-changes.ts` and `server/routes/agent-sessions.ts`.
Ask agent on a selection: `renderer/src/features/documents/ui/markdown/selection-markdown.ts`
and `selection-toolbar.ts`, bound in `renderer/src/app/shell.tsx`, which saves the
documents, shows the chat pane, and hands the passage to the agent workspace.
The same `selection-toolbar.ts` owns the leading Text/Heading 1–3 block menu;
Milkdown's block command remains the document mutation owner.
A save refused against a version a deleted file no longer has, whose reload confirms
the source is gone, enters the document's `detached` state and stops autosave.
`application/draft-settlement.ts` turns a close or a release of such a tab into the
question rendered by `ui/workspace/discard-draft-dialog.tsx`, and `document-runtime.ts`
owns the explicit restore, which re-attempts the ordinary save before creating the file
so a source that came back is compared instead of overwritten.
Host/services: `server/file-save.ts`, `server/text-file-transaction.ts`,
`server/turn-changes.ts`, `server/routes/agent-sessions.ts`.

**Status:** Release-dependent.

- **Contract Test:** `pnpm test:renderer`, `pnpm test:server`,
  `pnpm test:electron`, and `pnpm test:electron:smoke` cover format capabilities, source identity,
  hidden-file policy, tab/history behavior, save barriers, shared version
  authority, conflicts, and failure handling.
  `server/__tests__/file-listing.test.ts` exercises root and nested project
  configuration/skills with hidden-file visibility both off and on, sync/async
  listing parity, protected/derived exclusions, unchanged index eligibility, and
  that a listing never opens a source, so cloud-only files stay undownloaded.
  `server/routes/files.test.ts` verifies preference changes through folder-explicit
  workspace requests, including project isolation and refusal of unregistered roots.
  `tabs-runtime.test.ts`, `electron/window/lifecycle.test.cjs`, and
  `electron/window/preload.test.cjs` cover multi-tab convergence, input locking on
  window close, and cancellation/unlock recovery; `project-file-mutations.test.ts`
  covers HTML/HTM BOM and line-ending preservation; `quick-open.test.ts`,
  `workspace-quick-open.test.tsx`, `server/retrieval/grep.test.ts`, and
  `server/folder-sync.test.ts` cover XLSX/ODS/CSV/TSV searchability, discovery
  counts, directory-walk abort propagation, and blank-prefix truncation.
  `pnpm test:server` covers strict durable preferences.
  `appearance-menu.test.tsx`, the Appearance domain/infrastructure/surface
  suites, `shared/protocols/http/appearance.test.ts`, and
  `server/routes/appearance.test.ts` cover the Appearance menu's font, size
  step and page-colour pair writes,
  immediate surface application, rollback, strict wire values, and preservation
  of unrelated preferences.
  Transaction/Python regressions cover concurrent saves, staging-time external
  edits, failed empty-source removal with same-content retry, and consecutive
  projection acceptance while a local embedder blocks. They do not establish
  provider completion or search latency during a pending revision.
  HTTP source-format contracts cover the save size warning; no index daemon
  exists since 2026-12-10.
  `revision-engine.test.ts` proves the inline review against the real Milkdown
  build with DOM clicks: what a proposal renders, which commands dirty the
  buffer, and that a per-change Reject resolves a deletion, including one of
  two adjacent deleted blocks while the other stays acceptable.
  It also proves the patched start keeps a document's trailing empty
  paragraph out of the diff.
  `selection-toolbar.test.ts` runs the Heading menu against a real Milkdown
  editor, covering toolbar order, the checked block kind, paragraph/heading
  conversion, menu dismissal, and Ask agent as the last item.
- **Project configuration visibility runtime pass (2026-09-30):** the built
  macOS source app used isolated configuration and a supplied folder-picker result.
  All five recognized configuration directories appeared with hidden files off.
  Toggling off → on → off showed and hid an unrecognized dot-directory, retained
  the configuration directories, kept caches unexpandable, and hid VCS/product state.
  Files opened a writing skill under the fixture's `.agents` directory; Quick Open
  found and opened a `.claude` skill. The expanded tree and document were reviewed by eye.
  A release-candidate rerun on 2026-10-04 after integrating current main confirmed
  all five default-visible directories and opened the `.agents` writing skill
  through the built desktop tree; its rendered document was reviewed by eye.
  Telemetry was unavailable in the isolated test configuration.
  These passes did not exercise a native picker or a packaged, signed application.
- **Reading typography runtime pass (2026-09-26):** the built macOS source app,
  with isolated configuration and telemetry disabled, opened this repository's
  README in Documents. The document reading menu changed Serif to Sans and the
  default size to Large without closing; the document root reported both new
  values, the computed prose face changed to Inter, and the isolated durable
  configuration retained `readingFont: sans` and `readingTextSize: large`.
  A full-window screenshot was reviewed by eye for the reading bar, open menu,
  selected presets, and enlarged document composition. This pass did not use a
  packaged, signed application or exercise a failed preference write. It
  predates the Appearance menu below.
- **Appearance menu runtime pass (2026-11-02):** an isolated macOS Electron
  source pass (renderer from the working tree through Vite) opened a Markdown
  note and its Appearance menu. Choosing Paper recoloured the whole window
  with brown ink; two slider steps set step 5 (`18px * 1.125` under Serif);
  Dark and Light under Paper and Green showed each pair's sides. Screenshots
  were reviewed by eye in each state. `shared/protocols/http/appearance.test.ts`
  holds every theme, Paper and Green included, to AA body and secondary
  contrast. A packaged application and a failed write from the menu were not
  exercised.
- **Heading menu runtime pass (2026-09-26):** the built macOS source app, with
  isolated configuration and telemetry disabled, opened a fixture Markdown file
  in the normal Documents and Chat split. Selecting its blocks and choosing
  Heading 2 converted them to H2, and reopening the menu marked Heading 2 as the
  current choice. A later pass the same day, after Humanize was removed,
  selected prose in the same split: the toolbar read Heading, the formatting
  marks, then Ask agent on one 401px line, and its open menu checked Text.
  With the document pane forced to 420, 360 and 320px, it stayed on one line
  at 420px and below that kept the formatting groups whole on the first row
  with Ask agent on a second, never clipped by the pane. Clipped screenshots in light and dark were reviewed
  by eye. These passes did not use a packaged, signed application or exercise
  undo and save-conflict recovery.
- **Driven Runtime Pass:** isolated built-app passes cover preview reuse/keep,
  history, draft creation/rename, and kept-only tab restoration. Earlier journal
  restoration passes apply to the removed snapshot feature, not current durability. A separate window-origin
  API pass proves one success/one conflict for same-version saves and missing
  asset refusal; it does not drive editor typing or conflict-dialog decisions.
  The 2026-09-15 v2.7.0 retry exercised the built service with a real Python/MFS
  daemon: consecutive versioned saves, stale-write rejection with source
  preservation, empty-source removal from keyword results, and rejection of
  blank agent identity and cross-project writes. No embedding key was configured;
  this pass does not establish real-provider latency or ranking quality.
- **Documents runtime pass (2026-09-15):** the built desktop app used an isolated
  real project to exercise hidden-tab autosave, undo after tab switching, external
  disk conflict, marker refusal and explicit merge completion, New tab close,
  rename rebinding, immediate Markdown publication, and undo after six other
  kept Markdown editors. No agent/provider fixture was needed. The source files
  and visible editor contents were checked; this was not a packaged release.
- **Turn-only review (2026-10-08):** the proposal tool, transient store,
  consumptive delivery routes/poll, and Accept/Reject chat controls are retired.
  The document retains the shared diff engine with fixed Undo/Keep controls,
  version/frontmatter refusal, and byte-preserving Keep. `open-revision.test.ts`,
  `document-revision.test.tsx`, and `use-turn-review.test.tsx` exercise the retained
  entry and failure paths. Earlier proposal-only runtime passes no longer
  establish the current entry. Current runtime evidence belongs with J07.
- **AI Eval:** not required.
- **Release Check:** representative complex PDF/DOCX/media in packaged viewers.
- **Gap:** packaged multi-format viewer behavior and large-project resource
  use remain unproven. The runtime pass above covers the changed text/Markdown
  flow, not every format or every interruption. See
  [conflict recovery](architecture.md#source-transactions).
- **Detached-draft runtime pass (2026-09-17):** the built renderer in Electron, with
  an isolated HOME, its own user-data directory and port, drove one real project: open
  a Markdown file, switch to Edit, type, autosave (41 bytes on disk), then delete it
  from outside the app and keep typing. The chip reported the draft as unsaved, Cmd+W
  asked "Close without saving?" naming the file instead of doing nothing, Cancel kept
  the tab and the draft, Restore file recreated the source with the draft in it, the
  next edit autosaved again, and a second Cmd+W closed the tab with no question.
  Not driven: the native window-close/quit barrier, because a renderer-side
  `window.close()` bypasses the main process's close event (proven with an
  always-refusing release handler), and CDP cannot deliver the native gesture. The
  only product caller of `window.close()` is the bug-report window, which holds no
  drafts.
- **Detached drafts:** `document-lifecycle.test.ts` covers the autosave stop, the
  close and release questions, the restore that creates the file, and the comparison
  that replaces it when the source came back. `work-preservation.test.tsx` covers the
  reader's path through the chip and the dialog. A transaction regression proves the
  host contract both depend on: a versioned save to a deleted source is refused, and
  only a write carrying no base version recreates it. The save barrier refuses a release
  while such a draft is open, so quitting needs the reader to restore or discard first
  and then repeat the quit; that refusal is proven at the renderer layer only, and no
  packaged build has been driven through this journey.
- **Focus-scoped current line (2026-10-01):** the code editor (plain text and JSON)
  and Markdown code blocks paint the current line only while their editor has
  focus, so a document the caret has left no longer shows a second marked line.
  A temporary harness in Electron's Chromium mounted both editors with the
  shipped theme and stylesheet and read the computed background: before the
  change it stayed painted after focus moved away; after it, focused lines keep
  the hover color and unfocused lines are transparent. happy-dom does not apply
  CodeMirror's focus class or theme, so no unit test owns this.
  A built-app Electron pass (2026-10-02) opened plain-text, JSON, and Markdown
  files in an isolated project/profile. Real mouse input focused and blurred
  the source editors via the file tree, then moved from a Markdown code block
  to prose and between two code blocks. Computed line and gutter backgrounds
  were the hover color only in the focused editor and transparent otherwise;
  refocusing restored the highlight. The light composition was inspected by eye.

  A macOS arm64 built-app pass (2026-11-23) clicked within text and typed at
  the caret in the shared composer, plain text, and JSON Source. In the default
  light theme the painted darker caret measured 6.17:1 in the composer and
  5.52:1 against the highlighted line in both source editors. The computed dark
  caret kept the focus color.
- **JSON views and Find focus (2026-10-28):** JSON shows one view at a time, a
  read-only outline or the editable source, behind one Preview/Source control;
  both stay mounted. Find leaves focus in its field in either view: the code
  editor marks matches with its own decorations instead of focusing the match,
  and the outline selects a row without focusing it. `editor.test.ts` proves
  focus stays in a field while typing and stepping (it fails with the old
  `view.focus()`), `document-json.test.tsx` covers the switch and the retained
  editor, and `tree.test.tsx` the read-only outline. The New tab page isolates
  the document layer beneath it, so z-indexed table rows no longer draw through.
  A built-app Electron pass in an isolated profile typed into Find in both views,
  pressed Enter twice in Source with the document unchanged, found no add, delete,
  or inline editor in the outline, and hit-tested the New tab page at four points.
- **Known issues — source/viewers:** Markdown relative images lack folder-scoped resolution/upload/lightbox; heading
  ids are assigned by order without identity cross-check. PDF placeholder/observer
  counts are unbounded.
  Markdown retention remains a format-name exception outside the registry.
- **Known issues — work continuity:** sandboxed HTML owns its internal scroll
  position; host reading-position capture does not cross that boundary. Native
  close tracks document
  load rather than separate save-handler readiness, with failure/timeout keeping
  the window open. Recovery is a React remount, not a native reload protocol.
- **Keyboard sidebar resizing (2026-10-01):** the sidebar's edge rail is a
  focusable separator reporting its width and bounds; arrow keys step it 16 px,
  the same step as the agent pane seam, within 272–360 px, and never collapse it.
  The rail now renders inside the sidebar's landmark, measured at the same
  position in the sidebar, floating, and inset variants.
  `sidebar.test.tsx` covers the bounds, clamping, the reported width, the
  width-change callback, and shrinking from the provider's 288 px default.
  A harness in Electron's Chromium with the shipped stylesheet
  pressed real Tab and arrow keys: focus reached the rail, the panel and saved
  width moved 300 → 332 → 272, the edge hairline took the focus colour, and the
  rail's tooltip stood beside it and closed when focus left.
  A built-app Electron pass (2026-10-02) opened an empty project with an
  isolated profile, reached the rail with real Tab input, resized from 288 px
  with arrow keys, held both bounds without collapsing, and verified a 328 px
  rendered width, native session-file persistence, and restoration after reload.
- **Documents implementation (2026-09-15):** focused regressions cover explicit
  merge completion with no marker autosave, version-checked Keep-my-version,
  hidden-tab autosave, retained CodeMirror undo, New tab close routing, preview
  refresh preservation, and failed-open preservation of preview/history.
  `app/workflows/mutate-documents.test.ts` covers all-tabs retention on a later
  save refusal, confirmed rename identity/order, deletion, and scope retirement.
  `workspace/infrastructure/file-operation.test.ts` covers receipt-only retries;
  `server/routes/file-mutations.test.ts` drops a real rename response and checks
  its receipt and safe replay against a newly created file at the old path.
  These controlled tests do not establish packaged behavior or large-project
  resource usage. Activated Markdown editors now remain alive until their tabs
  close; memory use with many complex open documents needs measurement.
- **Durability limit:** the keychain-backed draft journal is removed by product
  decision. Automatic saves, versioned conflict handling, and native save barriers
  remain. Process crashes and shell remounts can lose text not yet saved to source.
  No existing keychain item or old snapshot is read, migrated, or deleted.
- **Known issues — trust:** executable source HTML and remote subresources remain
  weaker than intended isolation. The current opaque frame is not approval to
  expand script/network authority.

## J04: Preparation

**Intent:** [J04](../design-docs/journeys/README.md#j04-prepare-a-hard-to-read-file).

**Implementation:** Renderer: `renderer/src/features/preparation/public.ts`.
Host/services: `server/conversion-dispatch.ts`, `server/conversion-scheduler.ts`, `server/extractor-runtime.ts`, `server/sync.ts`.

**Status:** Release-dependent.

- **Contract Test:** `pnpm test:server`,
  `pnpm test:python`, and `pnpm test:package-inputs` cover format completion,
  freshness, checkpoints, cancellation including descendants,
  native worker wiring, and bounded component install/retry/offline reuse.
- **Driven Runtime Pass (2026-10-13):** an isolated Node `MfsDaemon` launch
  inherited a simulated ANSI encoding, bound a disposable Gallery-named folder
  with emoji, indexed a Markdown filename with emoji and Chinese characters,
  then retrieved its Chinese content through the real Python/MFS RPC channel.
  This used source runtimes on macOS; the frozen Windows sidecar remains a
  release check.
- **Driven Runtime Pass:** PDF/OCR recovery (2026-09-15) covers
  failed first demand, no polling retries, one Settings retry, next-launch
  download/resume, and a later offline process with zero downloads. It uses a
  retained component build and controlled transport; picker/key storage are
  substitutes.
- **AI Eval:** no shared extraction-quality Eval claimed; correctness requires
  format-specific fixtures or datasets.
- **Release Check:** representative native PDF/OCR/DOCX, live component
  delivery/notarization, and no console/focus theft on Windows.
- **Background fixes (2026-09-16):** `server/background-recovery.test.ts`
  exercises production conversion/indexer wiring without waiting for semantic
  completion and verifies OCR cancellation waits for a stubborn real descendant.
  PDF and OCR share the same process-tree completion barrier. Component tests
  cover active/failed source cancellation, preserved peer demand, explicit
  component ownership, shutdown, and next-launch recovery. The affected backend
  suite passes 146 tests; retrieval passes 25 tests.
  A source-runtime pass with real Python/MFS and an isolated local embedding
  endpoint accepts two prepared files, frees each heavy lane, and returns both
  in keyword search while embedding remains blocked. Extracted text is a fixture;
  this does not establish OCR quality or packaged cross-platform behavior.

Media preparation is retired; see the [removal record](../docs/history/media-transcription-removal.md).
Direct media playback remains part of J03, without transcript or conversion.
An isolated macOS built Electron/server pass (2026-09-15) played a generated WAV,
showed the unavailable state for invalid MP4 bytes, and admitted only the Markdown
fixture to real MFS. This does not establish packaged codec coverage.

## J05: Search

**Intent:** [J05](../design-docs/journeys/README.md#j05-search-and-open-source-evidence).

**Implementation:** Renderer: `renderer/src/features/retrieval/ui/project-search.tsx`, `renderer/src/features/retrieval/ui/search/exact-backend.tsx`.
Host/services: `server/retrieval/index.ts`; By keyword: `server/retrieval/grep.ts`.

**Status:** Partial.

- **Phrases across inline markup (2026-12-10):** keyword search and the HTML
  preview's Find match text that crosses bold, links, subscripts and similar
  markup in HTML; search also does so in DOCX. `html.test.ts` covers the joined
  and separated elements and Find's ranges; `grep.test.ts` covers lines and
  ranges. Gap: inline elements that only CSS sets apart are read as one word.

- **Keyword search in Node (2026-12-10):** By keyword no longer calls MFS.
  `server/retrieval/grep.ts` lists the project's eligible sources, applies the
  path and type filters, then reads direct text from disk (HTML as body text)
  and the current, complete prepared text of PDF, image and DOCX sources. It
  keeps the MFS rules and budgets: literal matching, smart case, whole word
  checked after matching, sources in path byte order, 10,000 files, 64 MiB,
  5 MiB per file and 500 matches. A closed request stops the scan between
  files. `grep.test.ts` covers the matching rules, line and UTF-16 ranges, HTML
  flattening, filters before budgets, freshness and abort.
  `retrieval/index.test.ts` runs the real Node grep against deleted, cancelled,
  failed, stale and incomplete prepared sources. `pnpm profile:pdf-search --without-mfs` finds a newly prepared paper
  and an ordinary note by keyword while the daemon cannot start.
  On the 50-paper project (Windows, Ryzen 5 5600H) every query returned the same
  files, lines, pages and ranges as MFS; medians fell from 0.37–4.2 s to
  76–161 ms, and a saved or externally written note was found in 0.14–0.19 s
  (MFS: 4.2 s, or never). With 10,000 extra notes, full scans take 1.9 s where
  MFS timed out after 35 s; the event loop's longest search pause is 26–33 ms,
  as before, and its p99 is about 6 ms higher. The host holds about 160 MB more
  after many searches; over 80 scans it rises and falls (about 290–390 MB), so it
  is reclaimed, not leaked. On 10,000 synthetic notes four parallel scans take
  2.9 s each (one: 2.1 s) while `/api/health` answers within 39 ms, and a scan
  started after five cancelled ones takes 2.05 s, so cancelled scans stop. The
  kept 10,000-file budget stops that large project before `papers/`, so its
  results are marked incomplete; without the budget a full scan took 1.95 s and
  every known answer passed.

- **PDF keyword-search page navigation:** `exact-search.test.ts`,
  `exact-backend.test.tsx`, `navigation-runtime.test.ts`,
  `ui/pdf/find-controller.test.ts`, and `ui/pdf/document.test.tsx` cover
  page-local occurrence indexing (`pageOccurrenceIndex`), `pdfPage` validation
  against `1..numPages`, opening the page before text extraction finishes, and
  precedence over saved reading position. They also cover scroll-position
  preservation, cancellation of a queued jump after a newer target is rejected,
  and staying on the page when OCR or a missing occurrence prevents exact
  positioning.

- **First sync with an empty index (2026-12-05):** The MFS daemon gives each
  worker a light slot so idle workers do not repeatedly rescan pending text
  jobs when the default light budget is full. In two runs per configuration through
  the same `/api/sync` route and live Python runtime, 1,200 mixed sources took
  53.88–55.09 s before and 9.22–9.70 s after. Time in projection calls fell from
  50.22–51.39 s to 5.64–6.08 s. Initial sync plus keyword verification of all
  1,200 source paths fell from 69.40–69.96 s to 9.93–10.45 s. The fixture uses
  precomputed prepared text and no embedding provider. See the
  [cold benchmark](../scripts/profiling/README.md#large-mixed-project-sync).
- **Concurrent reconcile (2026-12-05):** `state.ts` shares a reconcile across
  overlapping ordinary requests for one folder. `folder-sync.test.ts`
  covers shared results and failures, fresh scans, and folder
  generation retirement. Renderer tests cover Search retry and independent Agent
  and focus requests. With 1,200 synthetic sources and the local MFS daemon, two
  four-request bursts through `/api/sync` previously ran four scans each;
  the last response arrived in 6.61–6.77 s. With sharing, each burst ran one
  scan and all four callers received the same edit result in 1.93–1.96 s.
  The first scan with an empty index took 58.10 s before and 60.65 s after.
  Those runs used a local frozen daemon, prepared fixtures, and keyword
  indexing without a provider.
  See [large mixed-project sync](../scripts/profiling/README.md#large-mixed-project-sync).
- **Cloud parent path fix (2026-10-14):** `MfsIndexer` checked direct-text
  eligibility against the owning bound folder instead of the absolute source
  path. The former MFS input test covered a project beneath Google Drive's
  `.shortcut-targets-by-id` pattern, project-internal hidden exclusions, and
  a separately bound nested project (now covered for Node search by `grep.test.ts`
  and `keyword-search-e2e.test.ts`). An isolated real-daemon reconcile admitted
  the visible Markdown, reported an index total of one, and found its `ReplaySSM`
  keyword. An isolated built-service HTTP pass opened the project, synced it,
  reported a total of one, and returned one keyword match. The affected user's
  90-file project and packaged UI remain unverified.
- **Contract Test:** `pnpm test:server`, `pnpm test:python`, and the scoped
  project/config/renderer suites cover exact filtering,
  current-source mapping, namespace isolation including nested projects,
  missing/blank/stale identity refusal, provider-independent keyword search,
  and current/failed/cancelled preparation. A real-daemon deletion-failure
  probe verifies cleared text cannot leak old evidence and identical save retries.
  A local blocked embedder exercises independent keyword/status responsiveness.
  Release-based setup was verified on 2026-09-15: MFS `v0.1.0` replaced the
  Git-sourced installation, matched its archive URL and package version, and
  remained installed on a second setup run without reinstallation.
- **Driven Runtime Pass:** no-key built-app passes prove keyword-only UI,
  exact retrieval over the then-bundled guide, separate project results, omitted
  scope refusal, nested namespace retirement/update, and deleted-source filtering.
  Nested ownership was repeated on 2026-09-14 against MFS `357fe252`, and setup
  provenance matched the pin after replacement and a no-op rerun. These use the
  development Python runtime, not packaged sidecars or real embedding providers.
- **AI Eval:** retired with search by meaning (2026-12-10). The semantic
  retrieval evaluation from
  [PR #187](https://github.com/liliu-z/stashbase/pull/187) and its dataset were
  removed; their judgments and thresholds had never been validated, and there
  were no retained provider baselines
  ([Issue #176](https://github.com/liliu-z/stashbase/issues/176), closed as not
  planned).
- **Release Check:** deterministic keyword search checks and packaged
  integration checks apply; there is no retrieval-quality gate.
- **Unreadable subdirectories (2026-10-30):** `conversion.ts` reports child
  `EACCES`/`EPERM` paths to `sync.ts`, which protects derived preparation state
  while reconciling readable peers. Root denial and
  unexpected scan errors still abort before cleanup. `folder-sync.test.ts`
  covers retained prepared artifacts, similarly named sibling cleanup, recovery
  when access returns, and folder-scoped warning persistence and clearing after
  success. `index-status.test.ts` verifies status polling retains
  failed/cancelled preparation through permission or I/O errors and clears only
  confirmed missing sources. Preparation and Search expose that warning, including
  its directory path, without requiring an embedding key; the renderer test
  retains usable keyword results and Retry/Dismiss. An isolated macOS source
  pass used real filesystem `EACCES` and Python/MFS: readable siblings updated,
  retained child rows and prepared state survived daemon restart, and restoring
  access allowed normal update/removal. Root denial preserved the index. This
  exercises the sync/MFS seam with synthetic prepared text, not extraction or
  the packaged application. An isolated Electron render of the production Search
  component at sidebar width visibly retained the wrapped directory warning,
  Retry/Dismiss controls and usable keyword result without a meaning-search key.
  The reporter's macOS
  permissions/ACL/TCC cause and packaged-device behavior remain unverified.
- **Folders moved during a scan (2026-12-07):** telemetry showed every sync of a
  large library on an external drive failing with `ENOENT scandir` whenever the
  reader moved a folder while the scan ran. `walkSources` in `conversion.ts`
  now treats a child `ENOENT`/`ENOTDIR` as absence while the scan root still
  exists. `folder-sync.test.ts` removes a child between listing and
  reading (the scan succeeds without false failure), and removes the root with
  the child (the scan fails cleanly). **Gap:** a real drive
  unmount during a scan is not exercised.
- **Extractor recovery:** the PDF worker fixture forces both a deadline and a
  process exit, then recovers a real PDF's text layer in a fresh process.
  A page without a readable layer still fails after text-only fallback. The
  DOCX worker can recover escaped plain text when rich output is unavailable.
  OCR reports source access, recognition and output-write failures separately.
- **Background fixes (2026-09-16):** Real sync
  orchestration tests inject daemon retirement during upsert and deletion,
  verifying rebind, retry, and a successful result without false file failures.
  The redundant `folderReady` set is removed; successful daemon status establishes
  readiness directly. Runtime keyword availability during blocked embedding is
  covered by the J04 pass above.
- **Gap:** representative semantic retrieval quality remains unproven. Deferring
  evaluation does not establish ranking quality.

## J06: Agent

**Intent:** [J06](../design-docs/journeys/README.md#j06-start-and-continue-an-agent-chat).

**Implementation:** Renderer: `renderer/src/features/agent/application/workspace-runtime.ts`, `renderer/src/features/agent/application/session-runtime.ts`.
Host/services: `server/agent-contract.ts`, `server/agent-adapters.ts`, `server/agent-runtime-installer.ts`.
Project choice and first Send: `renderer/src/features/agent/application/project-agents.ts`,
`renderer/src/features/agent/hooks/use-agent-access.ts`,
`renderer/src/features/settings/hooks/use-account.ts`, `server/routes/agent-preferences.ts`.

**Status:** Release-dependent.

- **Contract Test:** `pnpm test:server`, renderer, project-operation, MCP, and
  config suites cover setup/consent, authentication, scope, permissions,
  queue/turn/history ownership, stop/retirement, failure classification,
  and transcript/layout state. Automatic grep/hybrid selection
  follows current key configuration; explicit/provider failures do not silently
  change strategy.
  Persona was retired on 2026-11-20: composer controls, library, Gallery entries,
  preferences, replay metadata, and runtime injection are removed. Default role,
  project instructions, and model/effort choices remain.
  `agent.test.ts` and `codex-agent.test.ts` verify shared role/policy composition.
  An isolated built-app pass on 2026-11-20
  confirmed the composer has no Persona control, attachment-to-provider Tab focus
  remains visible, and voice and Send controls remain available. No external
  provider login was exercised for this retirement. The controlled bundled-runtime
  first-reply check and the rebuilt Electron smoke suite passed.
  `pnpm test:opencode:native` completes a turn with the bundled executable and a
  local fake gateway; broker suites cover token/turn isolation, retry, and credits.
  Focused first-send tests cover project-default selection, durable explicit
  choices, preference failures, retained drafts, one continuation after access,
  cancellation on edits/navigation, and waiting for native setup readiness.
  Account waiters share one browser flow and cancel independently; route tests
  exercise registered-project validation and preserve corrupt configuration.
- **Driven Runtime Pass:** isolated built-app seeded-Claude-history passes
  exercise restore, copy/edit actions, timestamps, and Chat-pane controls without
  a live signed-in runtime. A window-authorized read pass (2026-09-14) proves
  prepared-source reads and stale/deleted-source refusal with seeded PDF output,
  not a native preparation or model turn. Its historical derived-path parity no
  longer describes the protocol: the 2026-11-26 source-only contract removes
  `readPath` and reverse lookup. `project-file-reader.test.ts` covers source-path
  reads, stale/failed/cancelled preparation, and rejection of internal AppData paths.
  A stopped conversion answers `CONVERSION_FAILED` with its last error and
  Reprocess recovery. `CONVERSION_NOT_READY` distinguishes scheduled work from
  unavailable text with no task. `conversion.test.ts` exercises a managed
  extractor identity change through reconciliation, including concurrent
  discovery, installing the component before claiming a retry, and an interrupted
  attempt. It also checks user cancellation during an earlier abort and stale
  indexing. The reader test replaces a prepared artifact between read and
  validation and checks redaction of filesystem errors. A packaged update
  across two published extractor builds remains unverified.
  A built-app pass (2026-09-15) with an isolated project and controlled agent
  HTTP/socket events verifies draft reachability, mode switches, paused queues
  after Stop/failure/connection loss, same-session reconnect without resend,
  history restore, title search, folded activity, math, and return to latest.
  It uses production main/renderer code, not a live provider or signed package.
  A project-first pass (2026-09-16) through the built main, renderer, and host
  verifies Welcome without a composer, native-picker entry (with a controlled
  picker result), draft retention across Documents/Chats, Default first-send
  sign-in prompting, and cancellation without losing the draft. Built HTTP/WS
  checks reject missing, retired, aggregate, and unregistered session scopes;
  registered-project history still loads. Isolated credentials leave installed
  Codex history unavailable; this pass does not establish authenticated native
  history or a real-provider turn.
  A built Storybook pass in Electron (2026-09-17) checks the neutral permission
  card in light and dark themes. Allow and Reject remove the decision controls,
  show Running and Denied respectively, and return focus to the heading. This
  verifies the rendered card and its controlled reply callback, not native
  agent execution.
  Approval scroll regression (2026-10-17): an isolated Electron renderer
  harness with the real transcript and bottom-follow hook reproduced Allow
  jumping from scrollTop 1773 to 0 when the decided tool joined an activity
  group above an intervening long reply. Focus transfer now prevents scrolling;
  the same pass remains at the new bottom (1682) after the card folds.
  Allow and Reject both keep bottom-follow, and preserve the visible paragraph
  when the reader has scrolled up (including anchoring across the denied row).
  `transcript.test.tsx` covers Allow and Reject retaining summary focus without
  requesting browser scrolling. This is controlled renderer evidence, not a
  live-provider or packaged-app pass.
  Completed-turn folding (2026-11-02): `transcript-folding.test.tsx` covers the greater-than-eight
  visible-message threshold, complete expansion across the 200-block page boundary,
  and one earlier-messages click revealing the preceding turn after a turn longer
  than two pages. It also covers chat-scoped manual expansion, retained follow-ups
  and file results, focus and reading-position preservation, and running, failed,
  stopped, or unclassified turns remaining open. `transcript.stories.tsx` supplies
  completed, running, and compact views.
  A driven Storybook browser pass verified the counted row, full process
  expansion and re-collapse, retained final reply and changed-file card, running
  work remaining open, and the compact view in dark mode. The three new stories
  pass focused structural accessibility checks.
  Review caught and corrected repeated no-op earlier-message clicks after a
  long turn, and an outer clipping animation that cut off message controls.
  Native history without an explicit outcome remains expanded; this renderer
  behavior does not establish provider completion or historical outcome recovery.
  Clarifying questions (2026-09-18): focused renderer tests cover the question
  card's answers keyed by question text, multi-select and typed answers joined
  as the runtime reads them, Answer held until every question has one, Skip
  denying, and answers kept on the settled call; the Claude adapter test proves
  answers reach only the question tool's updated input, and the socket schema
  accepts them. A built Storybook pass in Electron drives the card in light and
  dark: single and multi-select choices, the Other line, Answer replacing the
  controls with Running, and the settled row opening to the questions and
  answers. This is the rendered card and its reply callback, not a live
  Claude turn.
- **AI Eval:** mechanics do not establish prompt adherence or writing quality;
  see J10 and J12.
- **Release Check:** signed bundled OpenCode executability plus a fake-gateway
  turn, a real hosted OpenQuill turn/credit response, external CLI installation
  and browser authentication, and runtime-supported clipboard image attachment.
  This is attachment support, not the removed clipboard screenshot capture.
- **Interaction contract:** session-owned queues advance after success and a
  confirmed Stop, and hold on failure/connection loss until a later turn
  completes or an unknown outcome is reviewed. Claude and Codex take follow-ups
  into the running turn; runtime tests cover placement where the runtime reads
  one, return to the queue when a turn ends or refuses it, and Alt+Enter
  queueing. Server tests cover Claude's lifecycle confirmation, the Stop
  re-interrupt, and replay of follow-ups read mid-turn. A live Haiku probe
  (2026-10-23) confirmed mid-turn absorption at a tool boundary, a follow-on
  turn inside one idle when no tool remains, and that a Stop leaves a queued
  follow-up to run unless interrupted again. A live Codex 0.160 app-server
  probe (2026-10-24) confirmed `turn/steer` returns before the input is read,
  records it under the sent client id after the running tool or reply, and
  drops it on interrupt without carrying it into the next turn; server tests
  cover confirmation on that record, confirmation on acceptance for an
  app-server that drops client ids, a timed-out steer left to the turn, return
  at turn end, and holding one sent before the turn has its id; no live probe
  covers the echo of the turn's own `clientUserMessageId`, though the 0.160
  schema accepts it on `turn/start`. Runtime and Claude server tests cover
  holding a follow-up sent while the first prompt connects and never pushing
  one into a CLI without `command_lifecycle`.
  `FollowUpWaiting` is the composition fixture. Focused runtime tests
  cover refusal, retained drafts and context, unknown outcomes, restored
  identity, and protected titles. Sidebar title search includes drafts; arrows follow
  project visits. Thinking/routine tools fold per turn, with approvals, failures,
  and file results visible. Markdown supports double-dollar and LaTeX bracket
  math and scoped file navigation.
- **Limits:** historical attachment metadata cannot recover upload bytes; reuse
  shows unavailable items and requires replacement or explicit removal. Direct
  Retry requires the exact retained request; restored-only requests use Reuse. Unknown
  outcomes require reconnect/review and deliberate continuation. Local transport
  acceptance is not proof that native work finished. Real-provider cancellation,
  reconnect timing, writing quality, and packaged behavior need the checks above.


- **Installation/runtime fixes (2026-09-16):** focused regressions in
  `server/__tests__/agent-runtime-recovery.test.ts` cover unrelated commented and
  quoted TOML tables, multiline strings, idempotence, refusal without writes,
  retained login-shell discovery after elapsed time, and real POSIX descendant
  termination after its leader exits. Codex session tests verify that a process
  crash does not disable subsequent runtime access. Installer tests retain
  cancellation, authentication, output verification, and temporary-file cleanup.
  Validation: 195 agent tests, 145 Settings tests, 97 protocol tests, host types,
  service build, and documentation checks pass. The full renderer gate is not
  green: first-send conventions and unused exports remain; seven failures in
  four chat/document test files all pass when rerun together (22 tests).
  A built-app pass with an isolated home and controlled HTTP responses verifies
  provider-owned rows, failed installation followed by explicit retry, and the
  remaining failure controls. It does not execute an official installer.
  Private-runtime discovery/manifests/uninstall and development source overrides
  are removed; official installations remain provider-owned. Real provider login,
  official installer downloads, and packaged cross-platform shutdown remain
  release checks, not established by these local fixtures.

**Antigravity runtime (2026-10-17):** `server/native-agents.ts` declares
Antigravity (`agy`) beside Claude and Codex. `server/antigravity-setup.ts` owns its
readiness check and terminal-hosted sign-in, `server/agent-runtime-installer.ts`
its official installer, and `server/agent-mcp.ts` its MCP entry and `PreToolUse`
hook launcher. `server/antigravity-session-runtime.ts` runs a chat's `agy`
stream-json process, `server/antigravity-protocol.ts` parses its events and
owns the approval policy, `server/routes/agent-sessions.ts` answers the hook,
and `server/antigravity-history.ts` records the conversations StashBase chats
start. `antigravity-agent.test.ts` covers launch flags and instructions,
streamed text and tool rows, the history record and its project scope (including
strict pre-write reads preserving existing bytes on I/O, corrupt JSON, or scope
mismatch and ordered idempotent turn retries), process
reuse and restart on a model change, read/write/command decisions per mode,
one-off and session-command answers, withdrawn and post-Stop approvals, Stop and resume, empty
`SUCCESS`, a crash with `AGY_ERROR`, and the hook route's refusal of unknown
sessions. `antigravity-setup.test.ts` covers sign-in classification, reuse of an
existing sign-in without launching an interactive login, initial check failures
and cancellation without launching login, the sign-in loop's retirement,
cancellation and early exit, model-variant grouping, nested
and flat event forms, setup that keeps the reader's own MCP servers and hooks,
and the generated POSIX hook launcher against a real local server.
Session command approval (2026-11-24) uses an explicit `session-commands`
scope in the shared card. Host checks cover different commands and terminal
input across turns, one-off approval, non-command isolation, mode reset,
reopening, Plan, withdrawn hooks, stale replies and Stop. Renderer workspace
and transport checks exercise the named choice and its scope on the wire;
the Antigravity Commands Story was visually inspected in Chrome. `pnpm check`,
26 focused host checks, 25 focused renderer checks, formatting, lint and docs
passed. This is controlled local evidence; real-provider command execution
and packaged behavior for this choice remain unverified.
On macOS (2026-10-23), the sign-in entry checked the locally installed `agy`
with its real `/usage` probe and reused the existing account without invoking
the interactive-login launcher. An isolated macOS Electron pass through the
built renderer and server used a fake `agy` that initially reported signed out,
then reported signed in after an external marker changed. Clicking Sign in in
Settings → Agents reached Ready without invoking the interactive CLI; the row
was inspected by eye. These checks do not establish a packaged pass or a fresh
OAuth exchange. Manual-code OAuth remains blocked in StashBase on POSIX: the
login terminal is hidden and no UI forwards the code to its input.
A driven pass through the built app (2026-10-17, macOS, scratch HOME, port 8097)
used a fake `agy` in `~/.local/bin` that answers `--version`, `/usage` and
`models`, speaks stream-json, and runs the real configured `PreToolUse` hooks
before its tools. Startup readiness reached Ready · 1.4.0 and wrote the
`stashbase` entries to Antigravity's MCP and hook configuration; the
picker grouped the low/high variants into one model. The composer offered
Antigravity, settled the chat on Edit, and showed no attachment control. The
generated hook launcher reached the host with the chat's session id: the write
inside the project passed in Edit, the command raised the approval card, Allow
ran it, and Reject in a later turn denied it. Changed in this turn listed the
written note. After relaunch the chat list restored the conversation from the
StashBase record, and a follow-up resumed it with `--conversation` and fresh
instructions. That pass found tool rows of a resumed turn attaching to an earlier
turn's rows, since step numbers restart per process; tool ids now carry the
turn (`antigravity-agent.test.ts`).
A signed-in `agy` 1.4.0 on macOS (2026-10-17) confirmed the `models` envelope
the catalog reads. Outside the available regions, `-p /usage` and a headless
turn both returned Google's 403 eligibility refusal with an `AGY_ERROR` line;
setup had reported it as a failed sign-in check, and now reports Account not
accepted with that sentence (`antigravity-setup.test.ts`,
`failure-messages.test.ts`, `agent-runtime-status.test.ts`). Later the same
account passed `/usage` and answered a headless turn.
A Windows user (2026-11-10) whose `~/.gemini/antigravity-cli/settings.json` set
`"modelProvider": "gemini"` without `GEMINI_API_KEY` saw Connect fail as
"closed before sign-in finished": `agy` exits before any sign-in, so the
console window StashBase opened closed at once. `agy` 1.5.1 on macOS reproduced
the exit and its sentence through `--settings`, and confirmed that file
location with a scratch HOME; with any key present, `/usage` returned
`SUCCESS`. Setup now asks the reader to remove `modelProvider` from that file
and rechecks on Retry, without opening a sign-in (`antigravity-setup.test.ts`,
with a fake `agy` through the real probe). The Windows dialog was not rerun.
The same week a Windows user's Connect dialog stayed on "Connecting
Antigravity…" for over four minutes, while Antigravity was signed in after a
StashBase restart. The dialog showed no host step, so its follow-up listings
were not answering. Each listing completed the model catalog of any installed
runtime, and a signed-out `agy -p /model` (1.5.1, macOS) waits about a minute
on its own sign-in. A scratch-HOME server with a fake signed-out `agy` held the
first listing 15.8 s (the fake's wait); listings now prime only ready runtimes
and answered in 0.1 s (`agent-contract.test.ts`). Print-mode `agy` also starts
StashBase's MCP server as a child. Why the Windows listing waited past one
probe timeout is unproven: the server log is replaced at launch, and the
user's `agy` logs were not collected.
Headless stream-json runs on that `agy` confirmed the `init`, `step_update`
(text deltas) and `result` shapes. They also showed that `init` names no model,
so the catalog reads the current one from `-p /model`, and that a failed tool
ends in `ERROR` rather than `DONE`. MCP calls arrive as `call_mcp_tool` with
`ServerName`/`ToolName`/`Arguments`, and the tool names now come from its tool
list. With the StashBase hook installed, a terminal run outside StashBase kept
`agy`'s own refusal of an unapproved MCP call, as the hook's `allow` intends.
A real `agy --mode auto` run refused a StashBase MCP call outright, so Auto is
StashBase's own rule set in the hook, and new Antigravity chats now start there
instead of Edit; `antigravity-agent.test.ts` and `antigravity-setup.test.ts` cover
its decisions and `isReadOnlyCommand`, but no driven pass has run it.
Attachments now reach Antigravity as the prompt's `Attached files:` paths, as for
Claude and Codex: given an image path, a real headless `agy` read and described
the image itself, and replay restores the cards (`antigravity-agent.test.ts`).
On 2026-11-16, a macOS report on `agy` 1.5.9 showed an interruption card after
completed replies. Read-only inspection found one earlier interruption record
followed by more than a hundred newer steps, consistent with the upstream
[repeated terminal error report](https://github.com/google-antigravity/antigravity-cli/issues/969).
The adapter now requires a nonempty `DONE` main-conversation response in the
current turn before downgrading that exact error to a notice. Completed trailing
checkpoints are allowed; unfinished steps/tools, a later error, other error
messages, timeout/cancellation reasons and process loss remain failures.
`antigravity-agent.test.ts` exercises recovered and subsequent repeated errors,
empty-DONE text deltas, history preservation, no automatic replay, process reuse,
state reset, child replies and the genuine-failure boundaries. These are
controlled stream events; the reported live conversation has not been replayed
through the changed adapter.
On 2026-12-08, a report showed the approval hook rejecting `image-generator`
subagent tool calls (`This action does not belong to the StashBase chat that
started Antigravity`) because subagents run under their own `conversationId`.
`server/antigravity-session-runtime.ts` now admits subagent conversations
verified through `PreToolUse` lineage, `agy`'s own stream and subagent tools,
or the sibling parent transcript's subagent records, keeps subagent tool ids
separate from main-conversation step indices, and still enforces the chat's
mode, protected-path rules, turn lifetime, and unrelated-conversation refusal
(`antigravity-agent.test.ts`). Live `agy` subagent/image generation in a
signed-in StashBase chat remains unverified by automated tests.
Not proven by a driven real-provider pass: the hook's payload and its running
in a StashBase-launched stream-json process, stdio MCP startup there,
and pseudo-terminal sign-in. Windows sign-in, the Windows
hook launcher, and a signed-in provider turn remain release checks.

**Document context (2026-09-25):** a passage is a context kind in
`renderer/src/features/agent/domain/context.ts`, rendered into the prompt as a
`Selected passages:` block by `domain/prompt-context.ts` and validated only
against scope, listing, and its 6,000-character limit. `application/ask-about.ts`
binds it to the chat in the passage's folder and leaves a composer focus request that survives the pane
mounting. `server/agent-history-attachments.ts` lifts the block back out of
Claude, Codex, and Default (OpenCode) history, and `infrastructure/session-api.ts` turns a replayed
quote under the chat's folder into the same passage chip. The composer's
current document comes from `activeSource`, which
`use-agent-environment.ts` publishes only in Documents with New tab closed;
`domain/draft-context.ts`
decides what is included and `use-current-source.ts` holds the dismissal and
captures the source before sending, access setup, a new queue entry, or steering.
Until that action it is derived context, so opening a document keeps empty chats
blank. The same context tiles show it before and after submission; a later
document switch does not change a queued request or retry.
`context.test.ts`, `session-runtime.context.test.ts`, `ask-about.test.ts`,
`session-api.test.ts`, `codex-history.test.ts`, `context-composer.test.tsx`,
`selection-markdown.test.ts`, and `use-agent-environment.test.tsx` own these rules.
The current-document change (2026-11-02) passed 54 focused tests, including
composer-to-wire inclusion, removal, setup handoff, frozen queue context, steering,
and keeping Stop available with an empty draft. The shell regression in
`app.test.tsx` (2026-11-03) proved that New tab excludes a retained background
document from the outbound prompt and that selecting the document restores its
context; all seven app tests passed. Types, core host checks, onboarding
composition, controlled bundled runtime, formatting, lint, and docs checks passed;
the localhost hook check needed a rerun outside the sandbox. The
`CurrentDocument` workspace Story provides the changed composition. Its visual
review was blocked by unavailable browser access and native screen capture errors;
a real-provider turn receiving the automatically included document remains unproven.
A prior driven built-app pass (2026-09-25, Linux, isolated home, folder dialog stubbed
in the main process) opened a Markdown file beside the agent pane: the pane
offered it as a dashed suggestion; a selection showed Ask agent on the
toolbar; Ask agent bound "tide rises twice" as a passage chip and moved the
caret into the composer; clicking the suggestion turned it into an inline
mention and removed it. The original pass left the formatting toolbar drawn after Ask agent moved
focus; the passage-navigation change below now collapses that selection. Not proven at runtime: a real
turn receiving the passage, and a reloaded chat restoring its chip.
A real Default turn (2026-09-25) received the passage and replied with a
`#:~:text=` citation, but showed the reader's own prompt, context block
included, again as agent text: OpenCode streams the prompt's text part like a
reply's, and `OpenCodeEventTranslator` forwarded every text part. It now drops
parts of messages OpenCode announced as the user's; `opencode-agent.test.ts`
owns that rule and the history restore.
A table selection (2026-10-23) is the same passage kind: Documents builds its
text (`domain/table.ts`) and binds it through the same `askAbout` path, so
validation, prompt rendering and history replay are unchanged; replay now
recognizes CSV, TSV and XLSX paths.

**Passage navigation and reference marks (2026-10-23):**
`use-referenced-passages.ts` derives current-chat references from draft, queue,
unread follow-ups, and sent context. App composition passes their source/Markdown identity into
Documents; `passage-chip.tsx` routes both draft and sent clicks through document
navigation. `use-markdown-highlights.ts` binds Find and passage navigation to the
active viewer; `passage-highlights.ts` owns ProseMirror decorations and exact
live-selection anchors. Ask agent collapses the selection before moving focus,
which hides Crepe's toolbar. Edits before a passage map its position; edits to
its text invalidate it without relocating to a duplicate. Reopened quotes are
parsed with the editor's schema and require one exact match. A reload from disk
(Milkdown `replaceAll`) maps anchors by the changed span; inside it only a
passage that was and remains the file's one copy is followed. Table passage
chips open their file. `passage-highlights.test.ts` covers reloads with
duplicates, changed words, and a unique passage between two changes;
`use-referenced-passages.test.tsx` shows streamed deltas do not re-render the
hook's host. References do not modify the source or native selection.
Focused tests cover live duplicate occurrences, source preservation, changed
text, formatted/multi-block quotes, ambiguous recovery, active-chat switching,
queue/follow-up/history membership, sent and unread message navigation,
independent remove and locate actions, and navigation
failure notices. A local Electron pass over a production-built harness with
the real Markdown editor, session
runtime, and composer selected a passage, clicked Ask agent, confirmed toolbar
closure and composer focus, scrolled away, located the passage from its chip,
cleared the stronger highlight while retaining the reference mark, and removed
the reference. Provider execution and packaged delivery are not established
by this UI pass.
Integration with the 2026-10-23 remote changes retains references while Claude
follow-ups wait to be read, and routes both sent and unread message chips through
the extracted `user-message.tsx`. Five focused renderer files passed 43 tests;
all renderer gate checks passed after removing a duplicate catalog type to meet
the file-size limit. Host types, documentation checks, Electron tests and the
built-output Electron smoke passed, as did 98 broker/translator tests and three
native OpenCode tests against controlled gateways. The integration pass did not
repeat the passage-specific visual harness or exercise a live model provider.

**Composer context shrink (2026-10-23):** the preview and queue regions now
measure their inner content with `useMeasuredSize`; the animated parent's
`scrollHeight` was floored by its previous height and left a blank row after
removing a wrapped source suggestion. Both regions keep spacing inside the
measured content as padding. `input-message.test.tsx` reproduces that browser
measurement floor and verifies the preview shrinks while retaining the passage.
A local Electron composer harness using the real session runtime and UI added
an Ask agent passage, then dismissed the original file suggestion: the gap
between the remaining chip and editor fell from 44px to 8px. This verifies the
composer layout, not a packaged application or a provider turn.

Additional hosted accounting evidence (API repository):
*agent-credit-admission.test.ts* reproduces the long-context/remaining-credit
refusal and verifies concurrent admission with separate user/provider ceilings,
refund and late-result races, and request-to-window/turn/minute/provider totals.
*agent-usage-waiver.test.ts* covers paid-month and reset isolation. The five-minute
refund begins at first uncertainty; this evidence does not prove live-provider
pricing or a newly packaged desktop journey.

## J07: Converge

**Intent:** [J07](../design-docs/journeys/README.md#j07-converge-chat-into-a-document).

**Implementation:** Renderer: `renderer/src/features/agent/application/session-runtime.ts`, `renderer/src/features/documents/application/document-runtime.ts`, `renderer/src/app/composition/layout/workspace-panes.tsx`.
Host/services: `server/project-file-mutations.ts`, `server/text-file-transaction.ts`,
`server/project-operations/index.ts`,
`server/turn-changes.ts` (turn baselines at the `attachAgentRuntime` seam), and
`renderer/src/features/agent/ui/transcript/turn-changes-card.tsx`.

**Status:** Release-dependent.

- **Contract Test:** `pnpm test:server` and `pnpm test:renderer` establish permission, version, and write boundaries, including literal
  dollar-sequence replacement.
- **Composition Test:** `agent-convergence.test.tsx` exercises both a Chat file
  result's Open action and a reply's local file link: each selects Documents,
  shows the file, and retains the same conversation and unfinished follow-up.
  Its context port resolves the visible document before the Agent connects;
  preparation status remains pending so writes must still reach the tree
  independently of indexing.
- **Driven Runtime Pass:** isolated built-app window-authorized write/edit
  (2026-09-14) persists literal replacements with version checks. It proves the
  file boundary, not a real conversation producing a requested draft/revision.
  A controlled built desktop pass (2026-09-16), with a fixture agent transport
  and real document services, clicks both Open and a local Markdown link from
  Chats. Both select Documents and display the file while retaining the same
  agent session and unfinished follow-up.
- **File tool routing (2026-10-22):** shared runtime instructions require
  `edit_file` for existing documents and `write_file` for new ones; `suggest_edits`
  and its approval exceptions are removed from HTTP/MCP and all built-in runtimes.
  Claude retains `alwaysLoad` for StashBase MCP. Native write tools remain
  available for requested external output under runtime permissions. Claude's
  in-project native writes are denied by a PreToolUse hook; for other runtimes
  and shell commands, project routing is an instruction, not a native-tool gate. Shell/subagent writes
  remain detectable by the common turn scan. `project-file-mutations.test.ts` covers edits of empty
  files, nonempty-match rejection and stale versions through real MCP.
- **Driven runtime pass (2026-10-08):** the production renderer in a source
  Electron launch, with a disposable project and a project-local MCP port
  override, completed a real Claude turn through two `edit_file` calls. The
  Chat's Changed in this turn card opened two inline Undo/Keep changes. Undoing
  one and keeping the other saved the expected mixed result; reviewing the
  same turn again refused the now-stale source. This establishes the removed
  proposal path is unnecessary for the Claude flow. It does not establish
  packaged or other-runtime behavior.
- **Compact turn results (2026-10-17):** `turn-changes-card.tsx` owns the
  three-file preview, total file/line summary, and Show N more files / Collapse
  files control. Its component test exercises expansion, collapse, and Review
  on a previously hidden file; the ManyFiles Story supplies the long-path case.
  A built Storybook pass in Electron verified 3 → 9 → 3 files, both themes,
  and a 311px-wide card without horizontal overflow. This exercises the real
  card with controlled turn data, not a live provider or packaged application.
- **Turn review (2026-10-04):** every turn on a folder-bound agent socket is
  bracketed by a Markdown baseline taken before the prompt reaches the runtime
  and a rescan at `turn-end`; the Chat card offers Review per edited file, which
  opens a reversed inline review (Undo/Keep). The runtime policy has agents
  write directly through the StashBase file tools.
  `server/turn-changes.test.ts` covers created/edited/deleted detection for
  untooled writes, hidden-note and size exclusion, retention, prompt hold and
  ordering, capture failure, and a refused prompt's baseline;
  `server/routes/turn-changes.test.ts` covers scope, expiry and repeatable reads;
  `open-revision.test.ts`, `turn-change-api.test.ts`, `document-revision.test.tsx`,
  `turn-changes-card.test.tsx`, `session.test.ts` and `events.test.ts` cover the
  renderer path. A driven dev-build pass with a real Claude turn showed the card,
  the reversed review with Undo/Keep labels and swapped colours, a per-change
  Undo saving, Keep all, a stale refusal on a second Review, and Keep all. Not proven: Codex and the
  Default runtime driven at runtime (they share the socket seam but were not
  run), a packaged build, and large-vault scan cost per prompt.
- **Citations (2026-09-25):** `renderer/src/features/agent/domain/citation.ts`
  reads a `#:~:text=` phrase from a reply's local link; the transcript hands it
  to `locatePassage` in `use-document-sources.ts`, which opens the file with a
  passage-purpose Find target whose notices `navigation-runtime.ts` words for a
  passage. `server/agent-runtime-instructions.ts` asks every runtime to cite
  that way. `citation.test.ts`, `markdown.test.tsx`, `navigation-runtime.test.ts`,
  and `agent-convergence.test.tsx` (a cited link selects Documents and Find lands
  on the phrase) cover it. Not proven: that a real runtime cites as instructed,
  and a phrase spanning a line break in the rendered text is not found.
- **Antigravity file citations (2026-11-16):** A reported reply exposed
  `[::cite_file{path="..." lines="1-25"}::]` as prose: the host forwards native
  text and the transcript previously recognized only Markdown links.
  `ui/transcript/markdown-citations.ts` now parses these tokens before Markdown
  consumes path punctuation, so streamed and restored replies use the existing
  source resolver and document opener. The filename and optional line range
  remain visible; opening does not claim line navigation. Code examples remain
  literal, and refused paths and URL schemes do not acquire another opener.
  `markdown.test.tsx` covers those outcomes; `AntigravityCitations` in the
  transcript Story shows the reported two-file shape. The focused Markdown,
  citation and convergence suites pass 47 checks; types, formatting and lint
  pass. Visual inspection could not complete because browser access and native
  screen capture were unavailable. A new real-provider turn and packaged-app
  verification remain unproven.
- **Block copy (2026-10-30):** `renderer/src/features/agent/ui/transcript/markdown.tsx`
  gives each fenced block in a reply its own Copy, revealed on hover or focus,
  which copies the block's text without the fence's closing line break. Blocks
  wrap, and the Copy floats beside the first line so text never runs under it.
  `markdown.test.tsx` covers the copied text. A Storybook pass in Electron's
  Chromium showed a wrapped drafted post in both themes, unchanged in layout
  between idle and hover. `server/agent-runtime-instructions.ts` asks every
  runtime to put paste-ready text, such as a post or email, in such a block
  (2026-11-11). Not proven: a packaged build, and that each real runtime
  follows that instruction. A Claude session before it quoted a drafted post
  with `> ` instead, and fenced it only once the user asked.
- **AI Eval:** requested writing quality belongs to J10. Existing deterministic
  orchestration evidence is not document-specific diff evidence.
- **Release Check:** real-runtime requested draft/revision followed by editor save.
- **Validation:** the pre-commit coverage run passes all four Canvas cases and
  all 1,456 renderer tests. The initial full-suite run exceeded the default test
  timeout while the isolated case passed; the composition cases now allow time
  for workspace startup and their bounded surface waits under coverage load.
  The remaining renderer gates, host/service tests, types, service builds, and
  built Electron smoke checks passed.

## J08: External MCP

**Intent:** [J08](../design-docs/journeys/README.md#j08-connect-an-external-agent-through-mcp).

**Implementation:** Renderer: `renderer/src/features/settings/ui/mcp/mcp-access-panel.tsx`.
Host/services: `server/project-operations/index.ts`, `mcp/server.ts`, `server/routes/mcp-http.ts`, `server/mcp-http-service.ts`.

**Retired interface (2026-10-08):** `suggest_edits` and its HTTP delivery routes
are removed. External clients use the existing write/edit tools; unsupported old
calls fail without writing. Post-write Chat review requires a StashBase-owned
agent turn and is not promised for standalone external MCP clients.

**Status:** Partial and release-dependent.

- **Contract Test:** `pnpm test:server` covers transport/operation parity, authorization, scoped
  direct/prepared reads, bounded windows, format/encoding restrictions, mutations,
  and search. Current/stale/cancelled/orphaned prepared evidence is covered.
  Prepared reads take the original source path; internal AppData paths are not
  a second MCP identity. Source-only reader/schema tests cover this contract;
  a new third-party-client pass for this change remains unproven.
  The J07 Agent text-file regression also exercises the external MCP transport;
  explicit UTF-8 code/configuration access does not grant search eligibility.
- **Driven Runtime Pass:** a 2026-09-16 isolated source HTTP client initializes
  MCP, lists tools, reads a registered Markdown file through production Project
  Operations, rejects an outside-project read, and verifies token rotation.
  This is a controlled protocol client, not a third-party agent or packaged launcher.
  On 2026-10-23, `scripts/smoke-packaged-server.mjs` used the Settings-generated
  stdio launcher/configuration in an isolated macOS arm64 2.16.17 app copy with
  the new fuses, initialized MCP, and listed the host's registered project.
  The app copy was ad-hoc signed; this is protocol/launcher evidence rather than
  final signed distribution or representative third-party-client evidence.
- **AI Eval:** retrieval quality is J05; client generation is outside app ownership.
- **Release Check:** packaged launcher, copied configuration, URL access, and a
  representative external client.
- **Gap:** deterministic boundaries and the macOS arm64 stdio launcher have
  focused evidence; representative third-party connection and changed-fuse
  launchers on the other release platforms remain unproven.
- **Listener retirement (2026-09-16):** disabling Docker access closes active
  connections as well as the listener. A real incomplete HTTP request in the
  MCP suite verifies disable and subsequent enable; the removed audio-search
  assertion has been updated to current format support.

## J09: Bug report

**Intent:** [J09](../design-docs/journeys/README.md#j09-prepare-and-hand-off-a-bug-report).

**Status:** Retired. The built-in bug-report review window, redaction/handoff pipeline,
and dedicated Electron preload were removed. The stable ID records removal, not a gap
or future commitment.

**Implementation:** Native **Help -> Report an Issue** (`electron/multi-window.cjs`) opens
the GitHub issue tracker directly (`shared/links.json`).

**Evidence:** `electron/multi-window.test.cjs` verifies the Help menu opens the issue link
on every platform; `server/client-error.test.ts` covers client render error log redaction.

## J10: Core loop

**Intent:** [J10](../design-docs/journeys/README.md#j10-turn-a-local-project-into-durable-agent-assisted-work).

**Implementation:** Renderer: `renderer/src/app/composition/folder/use-agent-environment.ts`, `renderer/src/app/composition/folder/refresh-folder.ts`.
Host/services: follow J02/J03/J05/J06/J07 owners for the exercised path. StashBase ships no workflow prompt; the user's `AGENTS.md` / `CLAUDE.md` owns it.

**Status:** Partial and release-dependent evidence for implemented writing.

- **Contract Test:** J02/J06 establish entry and agent ownership, J03/J07 writing,
  and J04/J05/J08 supporting references/client paths. These do not prove usefulness.
- **Driven Runtime Pass:** no complete enter project → brainstorm → requested
  writing → return pass, especially from an empty project without a wiki/index.
- **AI Eval:** Gap. No representative useful-idea-development and requested-writing
  Eval over empty and reference-filled projects. Grounding is required when
  sources are used, not a prerequisite for every brainstorm. J05 is narrower.
- **Release Check:** packaged empty-project discussion, requested draft,
  inspection/edit/save, and return; also a reference-assisted native-runtime task.
  These verify writing and revision, including saved changes reviewed inline.

## J11: Conversation to project

**Intent:** [J11](../design-docs/journeys/README.md#j11-turn-a-conversation-into-a-project).

**Status:** Retired. No unbound conversation entry, Instructions scope, native
migration, or history override remains. The stable ID records removal, not a gap
or future commitment. Explicit MCP directory creation remains under J08.

**Implementation:** `server/agent-contract.ts`, `server/routes/agent-sessions.ts`,
`renderer/src/features/agent/application/workspace-runtime.ts` enforce project-first
sessions. Native history is in `server/claude-history.ts`, `server/codex-history.ts`,
and `server/opencode-agent.ts`.

**Evidence:** Agent contract tests reject absent/aggregate/unbound scope; workspace
runtime tests cover Welcome without a session and entry into the first project.
Provider quality and packaged behavior remain separate J06 evidence requirements.

## J12: Build Wiki Pages

**Intent:** [J12](../design-docs/journeys/README.md#j12-build-wiki-pages-from-a-local-folder).

**Implementation:** Renderer: `renderer/src/features/agent/ui/workspace.tsx`, `renderer/src/features/agent/application/session-runtime.ts`.
Host/services: `server/project-file-mutations.ts`, `server/sync.ts`. No packaged
prompt states wiki conventions (a `wiki/` folder, following an existing wiki's
structure); they come from the request or the user's
`AGENTS.md` / `CLAUDE.md`.

**Status:** Partial and release-dependent.

- **Contract Test:** renderer suites cover runtime gates, explicit typed wiki
  requests, retained requests during setup, blank-chat runtime
  adoption, and sending without waiting for folder preparation. Agent, file, and
  data validation covers approvals, confinement, reconciliation, and admission.
- **Driven Runtime Pass:** real-app gated composer retains a typed Build Wiki
  request through runtime setup and restores Send without sending automatically.
  No real agent page-generation turn is part of this pass.
- **AI Eval:** Gap. No representative mixed-format Eval of completeness, source
  links, useful pages, requested scope, and preservation of existing wiki content.
- **Release Check:** real packaged OpenQuill setup and generated-page review;
  optional BYOK indexing and an external agent are separate secondary checks.
- **Gap:** model quality remains unproven; persistent ready/stale wiki state,
  scheduled rewriting, and an Update Wiki Pages mode are not product promises.

## J13: Gallery download

**Intent:** [J13](../design-docs/journeys/README.md#j13-use-a-module-from-the-gallery).

**Implementation:** Renderer: `renderer/src/app/composition/gallery/use-gallery-shop.tsx`, `renderer/src/features/workspace/hooks/use-project-entry.ts`, `renderer/src/features/workspace/ui/import-github-dialog.tsx` (Create a project with 0/1/N module checkboxes).
Host/services: `server/gallery-catalog.ts`, `server/routes/gallery.ts`, `server/module-archive.ts`, `server/project-starter.ts`, `server/routes/project.ts`, `shared/module-manifest.ts`, `scripts/modules/`, `electron/multi-window.cjs`.

**Status:** Partial.

- **Composable modules and Gallery renovation (2026-12-11):** Gallery now publishes
  pluggable modules (`modules[]` in the published Gallery index, authored under
  `modules/<id>/`, starting with `modules/linkedin-posts/` while hiding the legacy 7
  standalone templates). **Use in new project** opens **Create a project** with the
  module pre-selected, and **Create a project** supports selecting 0, 1, or multiple
  modules. `server/project-starter.ts` and `server/module-archive.ts` assemble modules
  directly at the project root alongside shared top-level `context/`, link each
  module's `AGENTS.md` from root `AGENTS.md` via `@` reference, chain module setup
  workflows, list installed modules in the unified root Project Guide Markdown,
  merge optional schedules into the project schedules file, and strip `module.json`
  and `cover.*` so no hidden metadata files land in the project. Covered by
  `shared/protocols/http/gallery.test.ts`, `server/routes/gallery.test.ts`,
  `server/project-starter.test.ts`, `scripts/modules/modules.test.ts`,
  `gallery-api.test.ts`, `use-gallery.test.tsx`, `gallery-refresh.test.tsx`, and
  `gallery-shop.test.tsx`. Live Cloudflare R2 publication via
  `.github/workflows/modules-publish.yml` and packaged-app download verification
  remain to be run after publishing the new Gallery index.

- **Contract Test:** `pnpm test:protocols`, `pnpm test:renderer`, and
  `pnpm test:server` cover bounded whole-index
  parsing/fallback, image-host and redirect restrictions, cached browsing, copy
  serialization, and shared GitHub acquisition/publication rollback.
  `github-snapshot.test.ts` covers anonymous default-branch archive redirects,
  bounded streaming/extraction, path and symlink confinement, malformed archives,
  cancellation and idle timeout. `__tests__/github-import.test.ts` exercises real
  archive extraction with controlled HTTP bytes, Git unavailable, and publication,
  registration and shutdown recovery. The Electron
  smoke also loads the built Gallery UI through `app://renderer`, decodes cover,
  and detail cover images using controlled
  proxy bytes with production CSP and native request authorization. See
  [Gallery boundary](architecture.md#gallery). Persona browsing and library copies
  were retired on 2026-11-20; project browsing, recovery, and confirmed acquisition
  remain covered by the Gallery suites. An isolated built-app pass on 2026-11-20
  opened the project-only shelf from the sidebar after the retirement.
- **Confirmed copy and location (2026-11-05):** Make a copy opens a
  confirmation with the folder name and location and no repository URL;
  nothing downloads until it is confirmed. `gallery-shop.test.tsx` covers the
  confirmation through the shell, `use-project-entry.test.ts` the picker-chosen
  location reaching the import, and `__tests__/github-import.test.ts` the copy
  and its staging landing in the chosen location, plus refusal of a missing,
  relative or non-directory location before download. `routes/project.test.ts`
  covers the remembered location and its folder-home fallback. The dialog was
  reviewed in its Story (light and dark); no built-app pass drove the native
  picker or a real copy into a non-default location.
- **Acquisition diagnostics (2026-11-10):** `__tests__/github-import.test.ts`
  exercises network refusal, GitHub HTTP 429, invalid gzip and registration
  failure through real HTTP import/receipt handlers, the production log reporter
  and archive extraction. Cancellation/shutdown retains its download stage.
  Each attempt keeps one stage/cause diagnostic across repeated POST and GET
  receipt recovery, while responses contain no internal diagnostic or upstream
  response body. `github-snapshot.test.ts` retains the original idle-timeout
  reason. This repairs missing evidence, not the historical Windows download
  failure; its original cause and Windows runtime reproduction remain unknown.
- **Snapshot runtime pass (2026-10-09):** an isolated macOS Electron app with
  the built renderer, native boundary and built Node service imported real
  `octocat/Hello-World` through GitHub Import and Gallery Copy with no executables
  on the service's PATH. GitHub Import reused Welcome; Gallery opened a second
  project window while the source kept its project. Both copies contained the
  same README and no `.git`; the copied README opened with its real content.
  Repeating Gallery Copy showed the destination conflict without changing files.
  Gallery index metadata was controlled; archive downloads used real GitHub.
  Telemetry was unavailable in the isolated profile. This is source-runtime
  evidence, not a packaged Windows/Linux or update-path result.
- **Driven Runtime Pass:** clean-profile bundled browsing and detail
  inspection without account/runtime. A separate isolated built-app pass
  (2026-09-14) copies real `octocat/Hello-World` via a controlled Gallery index,
  registers it, opens a second bound window, and preserves the shop's null binding.
  Injected window-open failure preserves the copy/registration. OS key/URL setup
  is substituted; packaged delivery is not exercised. An isolated macOS source
  Electron pass (2026-09-15) loads the built UI through the production app
  protocol, browses the live published index, and visually verifies the ECCV
  2026 Orals hero and all three thumbnails. The original failure was relative
  image URLs resolving to bundled files, followed by CSP blocking the daemon
  image URL. Both are covered by the built-renderer smoke above. A further
  isolated pass (2026-09-15) hovered a shelf card carrying a long description
  and measured two rendered lines; restoring the `block` class beside the clamp
  in the same window returned four, which is what the shelf showed before.
- **AI Eval:** not required; acquisition does not generate content.
- **Release Check:** published index, CDN screenshots, real copy, and new window
  in one packaged pass.
- **Gap:** published delivery still needs verification in a signed installer. Wire fields
  `learnMore`, `starterPrompts`, `contents`, and `files` have no app surface.
  The shared flow now owns Gallery acquisition, conflict recovery, and window
  entry. The older separate-window runtime pass above predates this policy;
  the new J02 built-app pass verifies Welcome reuse, explicit conflict recovery,
  and retry without reacquisition. Packaged validation remains a release check.
- **Gallery review (2026-09-15):** reviewed the working tree at `ab8d4c9b`
  through catalog loading, details, clipboard, and shared project acquisition.
  Focused renderer and host/protocol suites passed 29 tests. Two temporary
  controlled probes reproduced the cache and selected-entry issues below;
  they were removed after review. This pass did not repeat live CDN or packaged
  verification.
- **Gallery recovery implementation (2026-09-15):** `use-gallery.test.tsx` covers
  reconnect after a failed catalog load. `gallery-refresh.test.tsx` covers
  reopening recovery, updated detail/copy identity, and withdrawal of a selected
  entry. `gallery/ui/recovery.test.tsx` covers clipboard refusal/retry, retired
  prompt feedback, and screenshot retry through the original proxy. The detail
  now labels the generating request **Prompt**, and missing metadata refers to
  a project. The unused copy-error prop chain and obsolete separate-window
  comments were removed; acquisition failures remain in the shared entry dialog.
- **Gallery recovery runtime pass (2026-09-15):** a native window loaded the
  built renderer through `app://renderer` and recovered a failed catalog and
  failed screenshot through the authorized local proxy. A controlled clipboard
  refusal kept the prompt readable, and retry displayed confirmation for the
  correct text. Service/clipboard failures were fixtures, not live CDN or OS
  permission failures. The standard Electron smoke also passed cover, hero,
  thumbnail decoding and selection with production CSP. Installed delivery
  remains a release check.
- **Gallery cover frame runtime pass (2026-10-15):** covers are drawn at 16:9
  without the project's name, and the shelf card prints the name in a band
  below the picture instead of over it. A native window of the built renderer
  loaded an unpublished local index of redrawn covers through
  `STASHBASE_GALLERY_INDEX_URL`, with relative screenshot paths served from
  `app://renderer`. It showed the full cover in every Welcome card, the hover
  description rising over the picture without changing card height, and the
  full cover on the entry page. The proxied CDN path was not exercised before
  publication.

## J14: Scheduled tasks

**Intent:** [J14](../design-docs/journeys/README.md#j14-run-a-scheduled-task-in-a-project).

**Implementation:** Renderer: `renderer/src/features/agent/application/scheduled-run.ts`,
`renderer/src/features/agent/ui/scheduled/scheduled-tasks-view.tsx`,
`renderer/src/features/agent/hooks/use-scheduled-run-receiver.ts`. Main:
`electron/scheduled-tasks/scheduler.ts`, `electron/scheduled-tasks/ipc.ts`,
`electron/multi-window.cjs`. Host: `server/scheduled-tasks.ts`,
`server/routes/scheduled-tasks.ts`.

**Status:** Partial.

- **Contract Test:** `server/scheduled-tasks.test.ts` covers lenient parsing,
  including both `StashBase Agent` and the saved `default` value for the bundled agent,
  single-task edits that keep unknown fields, version conflicts, unreadable files left
  untouched, at-most-once claims, enabled-time cutoff, bounded run history, forward-only
  run reports with their bounded reply excerpt, missed days recorded as one entry in
  its place in time (including across a clock change and below a later Run now), the
  five-minute on-time window with no late runs (including server-side re-validation
  against rescheduled or expired occurrences), stale running runs, and removal.
  Electron suites cover the due rule with its on-time window, pause/quit/update-barrier
  gating across automatic and manual runs (settling claimed-but-blocked runs as failed),
  one run per day, Run now, the run
  coordinator's late-subscriber pull and deadlines, preload de-duplication, and the
  no-focus window rule. Renderer suites drive a run through the real session runtime
  over a fake port (sent in the background with its title and file, its first-turn
  outcome and reply excerpt reported, refused for a missing file or an unready agent),
  the surface that stands in the chat's place, and the list page: next run, latest-run
  states including a held chat's live approval wait and missed days, today's run
  listed as missed once its window passed, the run history with reply excerpts, the
  empty list, the in-page form with its agent
  choices, and the clock on run chats in the chat list.
- **Driven Runtime Pass:** 2026-10-16, built app under an isolated HOME and port: a
  due task was claimed about 20 seconds after launch, its project window opened hidden
  and unfocused, the run failed with the agent-readiness reason (no agent set up in
  that HOME), and the run was recorded with its occurrence and the task file
  untouched; focusing the other window revealed it without taking focus. The chat
  pane's header beside Documents showed the list page in the chat's place and toggled
  back; the Chats sidebar row showed the same page with each task's next run, its
  latest run and the run history. The page followed an external file edit within one
  refresh, recorded Run now in the history, and edited a task in the page with its
  named file as a chip. No live agent turn was driven.
- **Driven Runtime Pass (Windows):** 2026-10-16, source build with a signed-in
  StashBase Agent: a task due at 17:47 was claimed at 17:47:44, sent its chat without
  taking the visible chat, and settled as finished with its title. With the task's
  record set to a last run on Oct 13, launching at 20:19 recorded "Missed 2 runs"
  (Oct 14 – Oct 15) when that day's run was claimed, which wrote its brief file and
  showed "Finished" with the reply excerpt. That build still started a run due
  earlier the same day; the current rule lists it as missed instead. A Claude task with no
  sign-in failed as "Did not run" with the sign-in reason. The Chats list marked both
  run chats with the clock and not the reader's own chat. A Codex task ran on time
  and settled with its excerpt. With only Welcome open and Notepad focused, a due
  task opened its project in a hidden window, kept Notepad focused, and finished;
  focusing StashBase revealed it behind the focused window. A run whose app was
  quit mid-turn read as "Started" after relaunch, and its Open chat restored the
  partial chat. A copied project listed every task off with no history. An approval
  wait could not be produced: in Ask mode the runtimes reported their write tool and
  shell as unavailable, and the runs finished with that reply as their excerpt.
- **Driven Runtime Pass (no late runs):** 2026-10-19, built app on macOS under an
  isolated HOME and port. A task due two minutes before launch, last run three days
  earlier, was claimed 23 seconds after launch in a hidden project window, failed with
  the readiness reason (no agent set up in that HOME), and recorded "Missed 2 runs"
  (Oct 17 – Oct 18) below it. A task due 30 minutes before launch was never claimed
  within 95 seconds; the list showed it as missed that day, with the closed-or-asleep
  note and its next run tomorrow, and the run history listed all three newest first.
  Repeated on 2026-10-20 on main after the merge, with the same results.
- **AI Eval:** Not applicable; a run's quality is the workflow's and the agent's.
- **Release Check:** packaged macOS, Windows, and Linux runs with a signed-in agent,
  including a run slept through listed as missed, and the hidden-window reveal on
  each platform.
- **Gap:** a run's later approval wait, the persisted title on each runtime, a
  signed-in Claude run, live runs on macOS and Linux, and packaged builds are
  unproven in the app. Waking
  from sleep inside the on-time window is covered by tests only. The reply excerpt
  shows what a finished turn said, not whether its work succeeded.

## Maintenance Rule

Update this map when ownership, evidence, status, or a residual check changes.
Keep stable Jxx anchors; record decisive behavior and substitutions, not copied
assertions/counts or execution diaries. Detailed new runs belong to the owning
change record. [UI Release Sanity](../release-checklists/ui-sanity.md) owns the
packaged checklist. Documentation validation checks links and reciprocal routes,
not the truth of a test's claims or intent metadata.

## Cross-cutting Gaps

- **Interface consistency pass (2026-10-23):** the
  [Visual Style](../design-docs/visual-style.md) rules for cards, buttons,
  working buttons, menus, drop targets and dots, and the
  [Glossary](../design-docs/glossary.md) terms for chat, approval and the
  StashBase Agent, were applied across the renderer and host copy. Owners:
  `lib/local/drop-target.ts` (the one drop highlight), `components/ui/menu-item.tsx`
  (`destructive`), `features/workspace/ui/file-tree-menu.tsx` (the tree menu on
  the shared kit, opened by right click or a row's "…"), and
  `server/agent-runtime-installer.ts` with `POST /api/terminal/clis/:id/stop`
  (a stoppable runtime sign-in that asks for the browser only once one opens).
  Unit evidence: `access-dialog.test.tsx` (hand-off to the account dialog,
  failures kept, Stop waiting), `use-account.test.ts`,
  `account-access-dialog.test.tsx`, `runtime-row.test.tsx`, the installer
  tests, `menu-item.test.tsx`, `file-tree-menu.test.tsx`,
  `conversation-tree.test.tsx`, `context-tiles.test.tsx` (one chip or tile
  predicate before and after sending) and `use-external-files.test.tsx` (a
  failed open reported once). A built-app pass showed the tree's "…" and its
  shared menu with Delete last in the error colour; Storybook showed the paper
  turn-changes, approval and upgrade cards, the Agents panel and the account
  dialog. Real CLI and browser sign-in, the stop route against a live login,
  and dark-theme composition of the paper cards are unproven.
- **Notice placement (2026-10-23):** the
  [Visual Style](../design-docs/visual-style.md) places a notice inline, in
  the strip, floating, or in the sidebar's corner. `shared/ui/notice.tsx`
  owns the strip and the floating and corner cards; the window strip and every
  document strip draw through `NoticeStrip`, and only the sign-in offer and its
  wait keep their own centred banner. `app/composition/folder/use-workspace-notices.ts`
  sorts the shell's own notices: preparation the shell ran reports from the
  corner, a reprocess the reader asked for and turn reviews that did not open
  float, and a host folder disagreement holds the strip beside the sign-in
  banner. The file-tree menu, opened without a trigger, is named through
  `DropdownContent`'s `aria-label`. Document open and link failures float in
  `documents/ui/workspace/workspace.tsx` and the HTML, DOCX and Markdown viewers;
  `features/updates/ui/update-notice.tsx` is a corner card while a folder's
  sidebar is mounted (and falls back to the top `NoticeStrip` on Welcome via
  `app/composition/layout/workspace-notice-slots.tsx` so no empty sidebar is
  revived), and
  `app/composition/layout/workspace-titlebar.tsx` marks the collapsed sidebar's
  control while the corner holds a notice. `use-workspace-notices.test.ts`,
  `update-notice.test.tsx`, and `app.test.tsx` cover sorting, the Welcome
  strip fallback, and `workspace-titlebar.test.tsx` the collapsed mark.
  A driven pass of the built app refused a Markdown link with the external
  open stubbed to fail. The card floated on one line below the pane's reading
  bar, left its controls uncovered, and Dismiss cleared it, in light and dark.
  The corner card, the strips, and the long-sentence wrap were reviewed in
  Storybook only.
  The external-file drop refusal floats from `drop-zone.tsx`.
- **Native crash recovery (2026-09-16):** confirmed renderer termination
  releases its save barrier; a live renderer timeout still blocks close.
  Lifecycle tests cover reload and refusal, and an isolated real Electron
  `forcefullyCrashRenderer` pass confirms Close destroys the crashed window.
  Text that had not reached its source file remains unrecoverable.
- **Remaining-area follow-up (2026-09-16):** Agent preferences and embedder
  route tests now run under `test:server`; obsolete manual file-order storage,
  synchronous upload naming, and unwired legacy smoke scripts were removed.
  Node owns atomic MCP launcher generation at startup and readiness/Settings.
  The root linter remains required by architecture fixtures and current lint
  resolution; removing it activates a different tool version. Real providers, signed releases, and cross-platform
  update installation remain separate evidence requirements.

- No measured startup, interaction, long-task, disposal-memory, or bundle-size
  budgets. Token/source gates do not measure runtime performance.
- HTTP has no bounded reconnect ladder; recovery is polling or explicit retry.
  Settings lacks a local render boundary, so a render failure remounts the shell.
- No automated painted contrast, overlay stacking, or composed density/icon/fill
  consistency gate. The separate `pnpm test:renderer:a11y` sweep runs Story
  interactions and structural axe checks once in default/light appearance;
  it is part of `check:web`, not the focused renderer suite. Neither it nor
  token checks establishes painted behavior.
- Full journey automation and pixel baselines are absent. Electron smoke
  exercises launch/preload and selected boundaries. A future journey harness must
  use current preload/registry contracts and state its Jxx intent. J10/J08/J12
  still require the flow/client/quality evidence described above.

These are engineering or evidence limitations, not additional product features.
