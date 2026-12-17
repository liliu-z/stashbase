# Working on StashBase

## Product Context

StashBase is an **IDE for writing** in ordinary local projects:
enter a project → brainstorm with an agent → draft and revise → refine.
An empty project is valid; references, search, and wiki building are optional.

- **Documents mode** is a files/editor workspace; **Chat mode** is a conversation workspace. Both share the project and preserve unfinished work.
- A folder is a project scope and search namespace; there is no global Library.
- Search is direct keyword grep (**By keyword**), with no search index.

## Core Principles (Implementation & Review)

Every implementation and code review must uphold these rules:

1. **Decoupled pillars (Chat · Files · Search):** Chat, Files/Documents, and Search/Preparation stay mutually independent. To Chat/Agent, search and file operations are just tools accessed through shared contracts (`MCP` / `server/project-operations/` / citation attachments); Documents opens and edits original files without depending on search or preparation; `server/retrieval/` reads directly without importing conversion scheduling (`server/conversion.ts`) or HTML preview chrome (`server/html.ts`); renderer features never import sibling features (`app/` wires them via ports).
2. **One-way layer authority:** the user filesystem owns user content; Node (`server/`) is the sole persistence and transaction authority; `shared/` stays I/O-free pure contracts; `electron/` owns window, lifecycle, and security boundaries (communicating with `server/` over local HTTP only); `renderer/` is a disposable view/draft projection.
3. **Human × Agent parity:** humans and agents act on the same files through the same underlying capabilities (browse, find, keyword search, line/cell location, read/write/edit, move/delete, citations, spreadsheets), differing only in interface. Keep intentional differences minimal and explicit (e.g., sensitive-path approval on `.env`, read-only legacy encodings, native multimodal image reads).
4. **Extraction = Markdown, Preview = Original:** any format entering background preparation extracts to plain Markdown in AppData (`derived.nosync/`) solely for keyword search and Agent `read_file`. Preview always renders the user's original file directly; extraction and display remain strictly decoupled.
5. **Single format source of truth:** derive all format eligibility (preview, editing, search, preparation, Agent context) from `shared/file-formats.ts` (`FILE_FORMAT_REGISTRY`). Do not duplicate extension checks across callers.
6. **Scoped preparation, quiet UI, explicit Agent signals:** background preparation handles **PDF and DOCX only** via gentle low-priority streaming (`100` files/batch; DOCX and lightweight PDFs ahead of large/scanned PDFs); images stay original-preview + native Agent vision; spreadsheets stay on-demand. Pause automatic continuation only at genuine resource limits (large unapproved queues, 2 GiB derived-cache ceiling, low disk). Search UI stays silent on background progress and single-file failures (surfacing only explicit `Skip` → `Prepare all` recovery and resource-limit pauses), while Agent/MCP gets structured completeness signals (`skipped_unprepared_count`, `sample_skipped_paths`, `truncated_by`), bounded on-demand waits on small unready files before `409`, and telemetry on every degradation boundary.
7. **Project-scoped, clean, and fail-safe:** every operation binds to one explicit registered project with scope/generation checks across `await`s so switches, cancellations, or external edits never cross-contaminate projects, drop unsaved drafts, or overwrite newer disk state. Keep user folders clean (no hidden derived files, no exposed AppData paths), credentials in Settings only, and all writes/moves/deletes under one path lock and versioned transaction boundary.
8. **Standard over custom & local dashboard sync:** keep Chat standard (prefer shared primitives over custom orchestration), keep code and docs current without legacy leftovers, and when the gitignored `dev-docs/architecture-review/assets/note.json` is present locally, cross-check and sync its `humanAgentParity`, `formats`, and `prepSearchDesign` sections after major architecture or format changes (never commit `dev-docs/`).
9. **Never wedge or false-deny on upstream drift:** external CLIs, protocols, tool names, and remote schemas evolve independently of shipped builds; prefer missing an extra approval prompt over blocking or wedging normal user actions. Across the three highest-visibility boundaries: (a) **Permission approvals**—never silently `cancel`/`deny` an unrecognized approval request and never turn an explicit user `Allow` into a `deny` when a persistence scope is unsupported (degrade to allow-once); in `turbo` allow unrecognized non-protected requests, and in `auto` fall back to a generic confirmation card. (b) **Confirmation cards**—never drop, swallow, or hang an interactive approval/question card due to renamed tools, unrecognized metadata, missing deferred events, or oversized upstream strings (clamp wire fields on the server before emitting frames, match question inputs structurally rather than by one literal tool name, and bound any deferred card wait). (c) **Interception & strict validation**—scope hard denials (`PreToolUse` deny, protocol rejections) strictly to confirmed hazards (e.g., confirmed write tools targeting `.git`/`.hg`/`.stashbase`), never blanket-denying unrecognized future tools or rejecting additive remote JSON fields (strip unknown keys / skip individual invalid remote items); emit structured diagnostics on fallback paths and catch upstream tool/schema drift via periodic inspection rather than hard-blocking users.

## Coarse-to-Fine Documentation Layers

Read only the next layer needed for the task—never preload unrelated docs.

| Layer | Document | Answers |
|---|---|---|
| **L0** | This file (`AGENTS.md`) | Task routing, core discipline, environment traps, execution gates |
| **L1** | [Review Guide](code-review/README.md) | Which module/journey is affected, how to probe and report |
| **L2** | [Design Docs](design-docs/README.md) | Product intent, vertical journeys (`J01`–`J14`), shared capabilities |
| **L2** | [Engineering Boundaries](code-review/architecture.md) | Module ownership, cross-module invariants, renderer rules |
| **L2** | [Journey Coverage](code-review/journey-coverage.md) | Primary code entry points, verification commands, unresolved gaps |
| **L2** | [Release Runbook](code-review/release-pipeline.md) | CI, packaging, signing, publication (release work only) |
| **Ref** | [CONTRIBUTING.md](CONTRIBUTING.md) · [MAINTENANCE.md](MAINTENANCE.md) · [docs/](docs/) | Local setup, focused test suites, doc policy, user guides |

`CLAUDE.md` points here; `CONTEXT.md` points to [Glossary](design-docs/glossary.md).

## Task Routes

| Task | Start here |
|---|---|
| Review a PR, branch, commit, or working tree | [Review Guide](code-review/README.md#diff-first-review) → map diff files to modules → read only hit L2 sections → inspect code → run targeted experiments |
| Audit a journey or capability | [Review Guide](code-review/README.md#intent-first-review) → [Journey Coverage](code-review/journey-coverage.md#traceability-map) → linked design & boundary sections |
| Discuss a design or feature | [Overview](design-docs/overview.md) → [journeys](design-docs/journeys/README.md) → [capabilities](design-docs/README.md#horizontal-designs-capabilities) → [boundaries](code-review/architecture.md) → code |
| Diagnose or fix a bug | Locate affected module/boundary → reproduce → trace state owner → fix and verify at the lowest realistic layer |
| Add or change a file format, core workflow, or runtime dependency | [Product acceptance](#product-acceptance) → extend the affected [scenario](scripts/fixtures/manual-test/SCENARIOS.md) and its existing checks |
| Run a release rehearsal or simulate a real user | [Test plan](scripts/fixtures/manual-test/PLAYBOOK.md) → one AI writing run and a local counterexample → only triggered scenarios. Track [human first-use and package checks](release-checklists/ui-sanity.md) separately. |
| Measure or improve performance | Run matching scenario in [scripts/profiling](scripts/profiling/README.md) before and after; report compared ranges |
| Audit upstream Agent CLI upgrades (`claude`, `codex`, `agy`) | Follow [Upstream CLI Check](scripts/upstream-agents-check.md) and run `pnpm verify:upstream-agents` (add `--live` for signed-in tool canaries) |
| Simplify code or audit infrastructure | Start from [Engineering Boundaries](code-review/architecture.md); trace real callers before deleting |

## Review and Verification Discipline

1. **Trace owners and sibling callers:** follow a changed decision to its state owner and the next user action. When a rule is shared, compare other callers (Documents, Chat, MCP, scheduled tasks) for duplicate logic or bypasses.
2. **Reason before reading PR tests:** before reading new test assertions, state what must remain true and how a user could break it.
3. **Verify with realistic counterexamples:** for behavior changes, run the smallest isolated experiment using real files, production transitions, or real protocol messages. Control only the source of uncertainty (e.g., provider latency or race timing).
4. **Compare base vs head on regressions:** test suspected regressions on both base and head under identical conditions (in a temporary worktree/directory, never mutating a dirty tree) so regressions stay distinct from pre-existing issues. Report the strongest case tried even when it passes.
5. **Apply policy:** remove historical-data-only migration/repair code under the [previous-version data policy](MAINTENANCE.md#previous-version-data-policy); keep current validation, persistence, rollback, and crash recovery.
6. **Retire features end to end:** when retiring a feature, trace and remove its UI, commands, API routes, protocol fields, persistence, tests, documentation, and release checks together. Verify remaining callers from the product entry point.

Full module map, Four Review Layers, exploratory matrix, and output format live in [Review Guide](code-review/README.md).

## Product Acceptance

For each new file format or core user capability, add or reuse **a realistic sample, a user task, and an automated check of the expected outcome**. Share [Noor's fixtures](scripts/fixtures/manual-test/template/) between manual runs and CI. Work on disposable copies. Keep expected answers outside the project and the prompt.

- **Verify the source and the result.** Exercise supported actions through the product and Agent tools. Check exact locations, returned content, persisted changes and anything that must stay hidden. For example, both CSV and Excel contain `MS-2609-B`. Require a hit in `sources/data.xlsx` on Fees row 3, follow that hit with `read_file`, and verify the saved €1,400 subtotal in D4. Check that `VOID-ALDER-77` stays out of preview, search and tool output. A correct total alone could come from the CSV.
- **Prove the check catches the bug.** For a packaging regression, run the same scenario against a known-bad package and the fixed candidate. Record the failing step and any unverified targets.

Extend existing checks at the layer that can expose the failure. See the [Release Runbook](code-review/release-pipeline.md) for current coverage.

| When | Required evidence |
|---|---|
| PR | Extend package-input checks for dynamic imports, workers, executables and native dependencies. Prefer static imports and explicit worker entries. Verify how each external dependency reaches the target package. |
| Before publication | Require the same core workflows to pass on packaged Windows, Linux, macOS Intel and macOS Apple Silicon builds. Place the entire packaged app outside the checkout and run it with a clean profile and no fallback to development dependencies. Use deterministic Agent tool calls, real parsers and a fixed audio sample with the real speech model. Verify saved edits after restart. |
| Platform-specific changes or reports | Target the affected OS and boundary, including path, case, locking, encoding, native loading, desktop PATH or upgrade behavior. |

Keep real-provider requests within the [test plan](scripts/fixtures/manual-test/PLAYBOOK.md) budget. Report human checks for installation, login, provider connections, microphone capture and visual fidelity separately. A server response alone cannot verify page layout or comment placement.

## Development Rules and Environment Traps

- **Cross-cutting invariants:** enforce [Core Principles](#core-principles-implementation--review) across every surface; sync and conversion are folder-explicit; hidden derived notes never surface; search reads files directly with no index; credentials live only in Settings, never env.
- **Read before editing & sync docs:** read the affected L2 journey, capability, and boundary before changing code (read [Renderer Boundaries](code-review/architecture.md#renderer-boundaries) before editing `renderer/src`). Update affected docs in the same change and run `pnpm test:docs` when structure, links, or contracts change. Keep committed docs English-only and within the four-file `code-review/` structure.
- **GitHub writes (`liliu-z/stashbase`):** use the locally authenticated `gh` CLI directly for PR/issue comments, reviews, merges, and workflow dispatches. Do not probe the GitHub Connector for writes (it is authenticated as a different account without write access).
- **Temporary Git worktrees:** secondary worktrees do not inherit ignored local dependencies. Before running Electron or preparation flows in a worktree, ensure `python/.venv.nosync` exists (symlink from the primary checkout or run `pnpm setup:python`), or PDF extraction will fail as a setup issue. Never commit the venv or symlink.
- **Electron launch environment:** the host may inherit `ELECTRON_RUN_AS_NODE=1`. Prefix desktop Electron commands with `env -u ELECTRON_RUN_AS_NODE` (e.g. `env -u ELECTRON_RUN_AS_NODE pnpm test:electron:smoke`). If `require('electron').app` is undefined or smoke fails at `app.setPath`, treat it as environment setup, not a regression. Keep the variable only when intentionally running Electron's embedded Node runtime.

## Validation, Commits, and Releases

- **Validation:** during implementation, run the smallest check that exercises the changed user outcome. Before finishing, run `pnpm check` once plus focused checks for changed boundaries (renderer formatting/lint + affected tests; `pnpm check:web` only for renderer architecture/toolchain changes; focused Electron checks + fresh built smoke for Electron/process changes; `pnpm test:docs` for doc changes). Reserve `pnpm check:all` for CI parity or broad infrastructure changes. See [Testing](CONTRIBUTING.md#testing) for focused suites, isolated discovery rules, and real-provider J01 onboarding (`pnpm verify:onboarding`).
- **Tests:** extend existing workflows for [product acceptance](#product-acceptance). Add focused unit tests for high-consequence invariants such as data loss, source conflicts, project isolation, permissions, cancellation and duplicate execution. Avoid repeating the same assertion at every layer.
- **Commits:** leave work uncommitted until the user asks to commit. Group changes into focused thematic commits (`fix(scope): …`, `feat(scope): …`, `refactor(scope): …`, `docs(scope): …`, `chore: …`), splitting mixed hunks when needed. Do not push unless asked.
- **Releases:** when asked to release or package, follow [Release Runbook](code-review/release-pipeline.md) in full. Ask only for the patch/minor/major choice; make the version bump the final commit and push `main` once. Packaging is release-only; outputs belong in `release.nosync/` and are never committed.
