# Testing and Verification

Single source of truth for all testing, acceptance, upstream audits, profiling,
and release verification in StashBase.

## Validation Gates

| Command | When to run | Scope |
|---|---|---|
| `pnpm check` | Default local gate at the end of every change | Type checks + `pnpm test:core` (full-window onboarding scenarios, host setup/file-preservation rules, bundled Pi runtime against controlled gateway) |
| `pnpm test:docs` | Whenever Markdown structure, links, or contracts change | All repository Markdown files, local links/anchors, referenced paths, documented `pnpm` scripts |
| `pnpm lint:web` | Whenever `renderer/src` changes | Renderer formatting/lint (`vp lint --deny-warnings`) |
| `pnpm check:web` | Renderer architecture or toolchain changes | Full renderer audit (coverage, Storybook a11y, depcruise, unused code, builds) |
| `pnpm check:unused` | Checking dead code across workspaces | Knip graph spanning host, scripts, shared contracts, and renderer (`knip.config.js` declares dynamic/worker entries) |
| `pnpm check:all` | CI parity or broad infrastructure changes | Full source audit (`check:web`, `test:docs`, host suites, type checks, builds, Electron smoke) |

- During implementation, run the smallest suite that exercises the changed user outcome; do not repeat constituent commands after `pnpm check:all`.
- Add focused unit tests for high-consequence invariants (data loss, source conflicts, project isolation, permissions, cancellation, duplicate execution) and extend existing acceptance scenarios rather than repeating the same assertion at every layer.

For the bundled Agent upgrade, `pnpm test:pi:native` exercises the controlled
Pi runtime, approval scope, history import, interruption/reconnect behavior, and
long-context pruning, threshold/overflow compaction, signed thinking replay, and
strict hosted-gateway wire invariants (`pi-long-context-native-smoke.test.ts`).
Set `STASHBASE_TEST_OPENCODE_BINARY` to the absolute path of an independently
installed, pinned OpenCode 1.18.19 executable to also create a real legacy
conversation store in a temporary home, migrate it and resume it through Pi.
The synthetic history regression runs without the legacy executable.

## Boundary Test Suites

Map your change via [ARCHITECTURE.md](ARCHITECTURE.md#module-navigation-map), then run the matching focused suite:

| Boundary | Primary owners | Focused commands |
|---|---|---|
| Window/process lifetime, trust, updates | `electron/main.cjs`, `electron/app-lifecycle-gate.cjs`, `electron/server-host.cjs`, `electron/window/lifecycle.ts`, `electron/renderer/requests.cjs`, `electron/update-window-barrier.cjs` | `pnpm test:electron`, `env -u ELECTRON_RUN_AS_NODE pnpm test:electron:smoke`, `pnpm test:updates`, `pnpm check:host-architecture` |
| Project paths, source transactions, import/recovery | `server/folder.ts`, `server/filesystem-path.ts`, `server/text-file-transaction.ts`, `server/project-file-mutations.ts`, `server/import-publication.ts` | `pnpm test:server`, `pnpm check:host-architecture` |
| Local Sync persistence | `server/file-sync/`, project path locks, source and account lifecycle | `pnpm test:sync-local`, `pnpm test:server`, `pnpm check:host-architecture` |
| Publish snapshots | `server/cloud-upload/`, `server/publish/`, project controls and account changes | `pnpm test:publish`, `pnpm test:renderer src/features/publish`, `pnpm check:host-architecture` |
| Preparation, discovery, retrieval | `shared/file-formats.ts`, `server/format.ts`, `server/conversion-scheduler.ts`, `server/sync.ts`, `server/state.ts`, `server/retrieval/grep.ts` | `pnpm test:server`, `pnpm test:python`, `pnpm check:host-architecture` |
| Agent processes and protocol | `server/agent-contract.ts`, `server/agent-bootstrap-coordinator.ts`, `server/agent-auth-flow.ts`, `server/agent-install-scripts.ts`, `server/agent-runtime-installer.ts`, `server/agent-adapters.ts`, `server/pi-agent.ts`, `server/pi-history.ts` | `pnpm test:server`, `pnpm test:agent:native`, `pnpm test:pi:native`, `pnpm test:protocols`, `pnpm check:host-architecture` |
| Settings, account, MCP | `server/app-config.ts`, `server/hosted-account.ts`, `server/mcp-http-settings.ts`, `server/project-operations/index.ts` | `pnpm test:server`, `pnpm test:mcp` |
| Renderer ownership and UI | `renderer/src/app/dependencies.ts`, `renderer/renderer-architecture.json`, `scripts/renderer/check-web.mjs` | `pnpm test:renderer <path>`; Stories `pnpm test:renderer:a11y`; full `pnpm check:web`; wire `pnpm test:protocols` |
| Templates | `server/template-catalog.ts`, `server/routes/templates.ts`, `server/project-starter.ts` | `pnpm test:server`, `pnpm check:modules`, `env -u ELECTRON_RUN_AS_NODE pnpm test:electron:smoke` |
| Scheduled tasks | `server/scheduled-tasks.ts`, `server/scheduled-run-executor.ts`, `electron/scheduled-tasks/scheduler.ts`, `electron/scheduled-tasks/ipc.ts` | `pnpm test:server`, `pnpm test:electron`, `pnpm test:renderer src/features/agent` |

## Focused Tests and Isolation

```bash
# Single renderer feature or test file (paths relative to renderer/)
pnpm test:renderer src/features/documents
pnpm test:renderer src/features/settings/domain/appearance.test.ts

# Single host test file (always keep isolated-home preload)
node --import tsx --import ./server/__tests__/isolated-home.ts --test server/text-file-transaction.test.ts

# Local Sync path baselines, real temporary folders, SQLite, and forced child-process recovery
# Covers root reservations and relocation, account/project-removal fencing, scope holds,
# portable and native names, stable scans, absence checks, tombstone/epoch recovery,
# submitted snapshots, interrupted apply records and local saves during SQLite failures.
# Includes two-root sync with a test-only metadata peer, cross-page moves and reverse case
# collisions, pending pull restart and snapshot limits, conflict copies, lost replies,
# dirty drafts, bootstrap replay, quota recovery and bulk-delete review.
# The registered-project route regression checks lightweight scoped status,
# stale actions, account isolation, and removal during preview.
# Access on Mobile covers publication replay and scope changes, first-transfer
# progress, capacity backpressure, durable throttling, MCP read cadence and
# conditional retirement with incomplete local coverage.
# The adjacent stashbase-api repository owns the authenticated PostgreSQL +
# local signed-storage acceptance in tests/acceptance/desktop-sync.mjs.
# Reviewed paused transfers, exact binding fences, unknown exposure, owner grant compatibility,
# out-of-order owner status responses, recovered setup, and delayed original-restore/recovery
# confirmations, optional usage fields, quota changes and independent Share transfer accounting
# are in server/file-sync/project-sync.test.ts. In a zh-CN environment, confirm Settings,
# project actions, Sync review, usage and recovery stay in English. Also check retrieval mode,
# sharing consent and redacted diagnostics. In the isolated media-enabled API, also check
# default v1, explicit scope expansion/narrowing, pinned review pages, media type/size/version,
# no raw image/PDF text previews, changed admission and surviving Stop after rollback.
pnpm test:renderer src/features/settings/ui/managed-settings.test.tsx src/features/settings/ui/share-owner-panel.test.tsx src/features/settings/ui/share-owner-media.test.tsx src/features/settings/ui/sync-usage.test.tsx src/app/composition/project/use-project-sync.test.tsx
# Run on case-sensitive and case-insensitive volumes (set TMPDIR to the test volume).
pnpm test:sync-local

# Default Sync entry, explicit project approval, local-only saves and account changes.
# Check both controls with no flags, then disable each independently with
# STASHBASE_SYNC_BETA=0 or STASHBASE_PUBLISH_BETA=0. Confirm Cloud Agent stays off.
# With reader admission paused, no link actions are offered. Verify existing grants and Stop
# remain usable, including with STASHBASE_SHARE_BETA=0. Confirm newer scopes disclose unknown
# local exposure and require negotiated capability for create, replace or copy.
# Check public snapshot review, private pilot updates and cross-device replacement.
# A packaged launch must not serve mock pages or use fixture transports.
# Private recovery copies must not enter a public snapshot. Test only synthetic projects.
pnpm test:publish

# Chat formulas, Agent-written Markdown and copy/paste into Documents
pnpm test:renderer src/app/composition/layout/math-workflow.test.tsx

# Story interactions and structural accessibility (loads real styles)
pnpm test:renderer:a11y

# Real local speech model in Electron's embedded Node (no provider account)
pnpm test:speech:native --model /path/to/parakeet-unified-en-0.6b-Q8_0.gguf
# Or download the pinned 731 MB fixture model into profiling.nosync
pnpm test:speech:native --download
```

- **Isolated host environment (`server/__tests__/isolated-home.ts`):** `test:server`, `test:agent`, and `test:mcp` preload this fixture so host tests never touch your `~/.stashbase` config/projects and exclude host PATH/global/login-shell CLI discovery (`STASHBASE_ISOLATED_AGENTS=1`). Keep that `--import` when running individual host test files.
- **Telemetry suppression:** automated host/Electron/smoke runs disable production telemetry automatically. For manual source or packaged test launches, always set `STASHBASE_TELEMETRY_DISABLED=1` and verify `/api/telemetry` reports `available: false` (see [docs/usage-statistics.md](docs/usage-statistics.md#testing-and-development)).
- **Built smoke vs source smoke:** `pnpm test:electron:smoke` builds its own prerequisites; `pnpm test:electron:smoke:built` is strictly for pipelines that already built the renderer and Electron boundary from the same unchanged checkout. Prefix desktop Electron commands with `env -u ELECTRON_RUN_AS_NODE`.
- **Interactive math Storybook check:** run `pnpm storybook` and open **Compositions / Math workflow / Chat To Document** (`renderer/src/test/fixtures/math.ts`).

## Real Agent Onboarding

`pnpm check` uses controlled ports and does not prove real OAuth, installer delivery, or provider availability. For explicit interactive sign-in and Agent onboarding verification, launch a fresh isolated profile:

```bash
env -u ELECTRON_RUN_AS_NODE pnpm dev:fresh
```

- Opens a clean isolated profile under `test/dev-fresh/` (excluding discovered host CLIs and home credentials, with telemetry disabled) and copies fresh Noor samples to `test/dev-fresh/workspace/`. Pass `-- --keep` to relaunch the same profile without wiping login state.
- Follow Steps 1–3 of [PLAYBOOK.md](scripts/fixtures/manual-test/PLAYBOOK.md) to open `project-a`, sign in to StashBase, and send `hi` to StashBase Agent, Claude, Codex, and Antigravity.
- Key starting conditions to exercise when onboarding/install/auth code changes:
  - No CLI and no sign-in → install in-app, authorize, complete first reply.
  - Working CLI, signed out → reuse installation, sign in, send held draft once.
  - Broken launcher → Connect detects executability and repairs via official installer without clobbering unrelated config.
  - Existing account and current CLI → reconnect without another login, including after relaunch (`pnpm dev:fresh -- --keep`).
  - Failed download / cancelled browser login → clear recovery state, preserved draft, never Ready without verification.
- `pnpm dev:fresh` resets app/home state, not the OS keychain or browser session; true first-use verification requires a clean OS user or VM.

## Product Acceptance and Release Verification

For each new file format or core capability, add or reuse **a realistic sample, a user task, and an automated check of the expected outcome**. Share [Noor's fixtures](scripts/fixtures/manual-test/template/) between manual runs and CI, work on disposable copies, and keep expected answers outside the project and prompt.

- **Verify both source and result:** exercise supported actions through the product and Agent tools, checking exact locations, returned content, persisted changes, and hidden-content exclusions (e.g., matching `MS-2609-B` in `sources/data.xlsx` Fees row 3, reading the saved €1,400 subtotal in D4, and confirming `VOID-ALDER-77` stays absent from preview, search, and tool output).
- **Prove packaging checks catch regressions:** for packaging regressions, verify the check fails on a known-bad package and passes on the fixed candidate.
- **Automated packaged CI (every release, all 4 targets):** documented in [RELEASE.md](RELEASE.md) (`scripts/packaging/product-acceptance.mjs` runs against disposable Noor fixtures and a fixed audio sample outside the checkout with a clean profile, alongside a packaged GUI window cold-start smoke).
- **Manual walkthrough:** follow the step-by-step handbook in [PLAYBOOK.md](scripts/fixtures/manual-test/PLAYBOOK.md) and open targeted sections of [SCENARIOS.md](scripts/fixtures/manual-test/SCENARIOS.md) only when the matching area changed.

### Human Release Checklist

Automated CI and authenticated dev runs cannot prove real OS packaging, Gatekeeper/SmartScreen, first-time OAuth, real N → N+1 updates, or hardware permissions. On every release, verify these human-only items on real release assets (with `STASHBASE_TELEMETRY_DISABLED=1` on every test launch, using a clean OS user or VM with disposable non-sensitive files):

- [ ] **Clean install & launch (macOS arm64/x64, Windows x64, Linux):** install/unpack via normal platform path; confirm macOS Gatekeeper accepts the signed/notarized DMG without override; confirm one window opens and quits cleanly with no orphan process/port.
- [ ] **Start without an account:** choose **Continue without signing in**, open two disposable projects, edit and search locally with no repeated login prompt.
- [ ] **Real Agent connect + first reply + reopen:** verify StashBase Agent (including send-before-sign-in draft preservation), Claude, Codex, and Antigravity across testers. Require visible completed output and login reuse after reopen; also check desktop-launcher CLI discovery with terminal closed.
- [ ] **Attributed download (isolated staging API/analytics fixture with collection enabled):** verify renamed Windows EXE has the canonical SHA-256 and Authenticode status, installs with its opaque handoff, and claims using the same installation UUID as usage statistics. Verify normal and duplicate filename variants, expired ticket, ordinary installer and update, macOS browser handoff, native email and Google sign-in with or without the ticket, and opt-out using disposable staging identities.
- [ ] **Cloud Sync and live Share.** Verify default Sync setup requires explicit folder review and Publish remains independent. Exercise an authenticated synthetic owner and signed-out reader through the approved isolated API and delivery path. Confirm private Sync updates an existing live link only after explicit sharing consent, and Stop remains available when reader admission and local link actions are off. For rollback, stop distribution, pause public access and new link admission on the API, preserve local originals and verify scopes and generations before enabling traffic again.
- [ ] **Rollback to a pre-R11 desktop.** Pause cloud writes before launching an older binary. With the current desktop, disconnect every download-only folder and verify its local files are intact. Earlier builds can release the retrieval gate during bootstrap or recovery. Keep writes paused until every affected profile is checked. Restore two-way Sync only through a newly reviewed connection.
- [ ] **Real N → N+1 upgrade:** update from published version N to candidate N+1 with an unsaved edit open (macOS DMG, Windows NSIS, Linux AppImage/deb, plus Windows Store channel separately). Confirm save-barrier handling, relaunch on N+1, single instance, and quiet offline check + Settings Retry.
- [ ] **Native OS integration (when touched or on major releases):** native folder picker & OS drag-and-drop, native menus/shortcuts, signed PDF/OCR component download & offline reuse, packaged media playback (PDF/DOCX/image/audio), OS notifications & tray/Dock badges, and offline voice dictation with real OS microphone permission.

If a check fails, keep the candidate unpublished, attach sanitized evidence, and re-run the failed item and adjacent native boundary after rebuilding.

## Specialized Checks

- **Upstream Agent CLI & external dependency drift:** follow [scripts/upstream-agents-check.md](scripts/upstream-agents-check.md) and run `pnpm verify:upstream-agents` (add `--live` for signed-in canaries) plus `pnpm verify:external-surfaces`. Runs daily in `.github/workflows/upstream-audit.yml` and as an advisory parallel check during releases.
- **Performance profiling:** run the matching scenario before and after a change and report compared ranges; see [scripts/profiling/README.md](scripts/profiling/README.md).
