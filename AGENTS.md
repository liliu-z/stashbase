# Working on StashBase

`CLAUDE.md` points here. Always read this file first, then load **only** the
document combination needed for the current task.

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
9. **Never wedge or false-deny on upstream drift:** external CLIs, protocols, tool names, and remote schemas evolve independently of shipped builds; prefer missing an extra approval prompt over blocking or wedging normal user actions. Across the four compatibility boundaries: (a) **Permission approvals**—never silently `cancel`/`deny` an unrecognized approval request and never turn an explicit user `Allow` into a `deny` when a persistence scope is unsupported (degrade to allow-once); in `turbo` allow unrecognized non-protected requests, and in `auto` fall back to a generic confirmation card. (b) **Confirmation cards**—never drop, swallow, or hang an interactive approval/question card due to renamed tools, unrecognized metadata, missing deferred events, or oversized upstream strings (clamp wire fields on the server before emitting frames, match question inputs structurally rather than by one literal tool name, and bound any deferred card wait). (c) **Interception & strict validation**—scope hard denials (`PreToolUse` deny, protocol rejections) strictly to confirmed hazards (e.g., confirmed write tools targeting `.git`/`.hg`/`.stashbase`), never blanket-denying unrecognized future tools or rejecting additive remote JSON fields (strip unknown keys / skip individual invalid remote items); emit structured diagnostics on fallback paths and catch upstream tool/schema drift via periodic inspection rather than hard-blocking users. (d) **Additive adaptation (backward & forward compatibility)**—when adapting to an upstream CLI or protocol change, keep old and new inbound names/fields side by side (`new ?? old`) instead of replacing them, gate outbound new flags/params behind capability detection or fallback retry (surfacing `runtime-outdated` only on genuine hard protocol breaks), retain both old and new wire fixtures in unit tests to prove dual-version support, and keep StashBase-owned cloud/Templates payloads strictly additive so older desktop builds never break.

## Documentation Map (One Concern, One File)

| Document | Single responsibility |
|---|---|
| `AGENTS.md` | Entry point: core principles, task routing, environment traps, commit/retirement rules |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Runtime ownership, module navigation map, cross-module invariants, renderer & trust boundaries (shared by dev and review) |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Local development setup, dev commands, debugging, logs |
| [REVIEW.md](REVIEW.md) | Code review methodology, exploratory verification, UI consistency checks, review output format |
| [TESTING.md](TESTING.md) | Unified testing hub: validation gates, boundary suites, isolation, onboarding, acceptance, human release checklist, profiling & upstream audits |
| [RELEASE.md](RELEASE.md) | CI, signing, packaging, updates, and release runbook (release work only) |
| [docs/usage-statistics.md](docs/usage-statistics.md) | Desktop telemetry schema and privacy contract (kept for shipped-build links; see [TODO.md](TODO.md)) |

## Task Routing

Read only the document combination for your task—never preload unrelated docs:

| Task | Read this combination | Notes |
|---|---|---|
| **Implement a feature or change code** | `AGENTS.md` + [ARCHITECTURE.md](ARCHITECTURE.md) (hit sections) + [CONTRIBUTING.md](CONTRIBUTING.md) (as needed) | Read [Renderer Boundaries](ARCHITECTURE.md#renderer-boundaries) before editing `renderer/src`; verify via [TESTING.md](TESTING.md) |
| **Diagnose or fix a bug** | `AGENTS.md` + [ARCHITECTURE.md](ARCHITECTURE.md) (hit sections) + [TESTING.md](TESTING.md) | Trace state owner and sibling callers; reproduce and verify at the lowest realistic layer |
| **Discuss a design or architecture change** | `AGENTS.md` + [ARCHITECTURE.md](ARCHITECTURE.md) | Align with Core Principles and existing ownership seams before inspecting code |
| **Review a PR, branch, commit, or audit** | `AGENTS.md` + [REVIEW.md](REVIEW.md) + [ARCHITECTURE.md](ARCHITECTURE.md) (hit sections only) | Map diff via [Module Navigation Map](ARCHITECTURE.md#module-navigation-map); verify regressions base vs head |
| **Run tests, add acceptance coverage, or rehearse a release** | `AGENTS.md` + [TESTING.md](TESTING.md) | Single entry for focused suites, [PLAYBOOK.md](scripts/fixtures/manual-test/PLAYBOOK.md) / [SCENARIOS.md](scripts/fixtures/manual-test/SCENARIOS.md), and the [Human Release Checklist](TESTING.md#human-release-checklist) |
| **Measure or improve performance** | `AGENTS.md` + [TESTING.md](TESTING.md#specialized-checks) → [scripts/profiling/README.md](scripts/profiling/README.md) | Run matching scenario before and after; report compared ranges |
| **Audit upstream Agent CLI & external dependency drift** | `AGENTS.md` + [TESTING.md](TESTING.md#specialized-checks) → [scripts/upstream-agents-check.md](scripts/upstream-agents-check.md) | Run `pnpm verify:upstream-agents` (`--live` for signed-in canaries) + `pnpm verify:external-surfaces` |
| **Cut a release or change packaging/CI** | `AGENTS.md` + [RELEASE.md](RELEASE.md) + [TESTING.md](TESTING.md#product-acceptance-and-release-verification) | Ask only for patch/minor/major; make version bump the final commit and push `main` once |
| **Change telemetry events or privacy rules** | `AGENTS.md` + [ARCHITECTURE.md](ARCHITECTURE.md#usage-statistics) + [docs/usage-statistics.md](docs/usage-statistics.md) | Keep schema, redaction, and privacy contract in sync |

## After Changing Code (Sync Checklist)

When your change touches any area below, update its companion files, scripts, and checks in the same change:

| If you changed… | Also update / keep in sync | Verify with |
|---|---|---|
| **Agent CLI adapters, tool names, permission rules, or confirmation cards** (Claude / Codex / Antigravity / Pi) | `scripts/verify-upstream-agents.mjs` (tool inventory, capability probes, `auto`-mode E2E) & [upstream-agents-check.md](scripts/upstream-agents-check.md); keep both old and new wire fixtures in unit tests | `pnpm verify:upstream-agents`, `pnpm test:protocols`, affected agent tests |
| **External URLs, cloud APIs, CDN/Templates endpoints, updater feeds, or speech model downloads** | `scripts/verify-external-surfaces.mjs` (and `shared/links.json` for user-facing links) | `pnpm verify:external-surfaces` |
| **File formats, preview, search, or preparation eligibility** (`shared/file-formats.ts`, extractors) | [ARCHITECTURE.md](ARCHITECTURE.md), [SCENARIOS.md](scripts/fixtures/manual-test/SCENARIOS.md) & fixtures, `scripts/packaging/product-acceptance.mjs` (for core formats), and local gitignored `dev-docs/architecture-review/assets/note.json` when present | `pnpm test:server`, `pnpm test:python`, `pnpm test:docs` |
| **Cross-module ownership, invariants, or layering rules** | [ARCHITECTURE.md](ARCHITECTURE.md) (plus `dependency-cruiser.config.cjs`, `dependency-cruiser.host.config.cjs`, or `renderer/renderer-architecture.json` if layer boundaries changed) | `pnpm check:host-architecture`, `pnpm check:renderer-architecture`, `pnpm test:docs` |
| **New test files, dynamic imports, workers, or native/packaging inputs** | Wire new tests into `package.json`; declare dynamic/worker entries in `knip.config.js` and `scripts/packaging/check-built-workers.mjs`; update [TESTING.md](TESTING.md) if new suites are added | `pnpm test:inventory`, `pnpm check:unused` |
| **Telemetry events, schema, redaction, or privacy rules** | [docs/usage-statistics.md](docs/usage-statistics.md) and [ARCHITECTURE.md](ARCHITECTURE.md#usage-statistics) | `pnpm test:server`, `pnpm test:docs` |
| **CI workflows, signing, packaging, or release steps** | [RELEASE.md](RELEASE.md) (and [TESTING.md](TESTING.md#product-acceptance-and-release-verification) if release acceptance changed) | `pnpm test:release-gate`, `pnpm test:toolchain`, `pnpm test:docs` |
| **Core docs, headings, or `pnpm` script names** | `scripts/check-docs.mjs` (if core doc structure/headings changed) | `pnpm test:docs` |

## Engineering Discipline

- **Acknowledge real problems first, fix the root cause at low risk:** whether implementing or reviewing an issue or PR, first verify and acknowledge whether the reported problem is real before debating the fix. Prefer reasonable, root-cause, low-risk changes; whenever a high-risk change is unavoidable, call out the risk and trade-offs explicitly. In PR reviews, focus first on the problem the PR is solving and the right way to solve it—when the problem is real, add follow-up commits to bring the implementation up to our bar and merge rather than dismissing the PR over its initial approach.
- **Trace owners and sibling callers:** follow changed decisions to their state owner and next user action; compare Documents, Chat, MCP, and scheduled tasks for duplicate logic or bypasses.
- **Retire features end to end:** when retiring a feature, remove its UI, commands, API routes, protocol fields, persistence, tests, docs, and release checks together.
- **Previous-version data policy:** previous-version application data is not a compatibility requirement at this stage. Remove code whose sole purpose is migrating or repairing retired config fields, schemas, storage paths, or derived formats. Keep current-format validation, persistence across restarts, crash recovery, rollback, cancellation, retry, and active external/provider protocol compatibility.
- **Keep docs single-sourced and English-only:** give every rule one home in the Documentation Map above; do not add extra doc folders or duplicate sections across files. Update affected docs in the same change and run `pnpm test:docs` when structure, links, or contracts change.
- **User-facing copy and template writing:** write from the user's perspective in plain, genuine everyday English so tasks people previously couldn't do or couldn't be bothered to do feel approachable and doable, even for beginners. Avoid AI marketing tone, hype, salesy punchlines, repetitive sentence formulas across sibling items (such as starting every template description with `Turn ... into ...`), and em-dashes (use commas, colons, periods, or parentheses instead).

## Environment Traps

- **Electron launch environment:** the host may inherit `ELECTRON_RUN_AS_NODE=1`. Prefix desktop Electron commands with `env -u ELECTRON_RUN_AS_NODE` (e.g., `env -u ELECTRON_RUN_AS_NODE pnpm test:electron:smoke`). If `require('electron').app` is undefined or smoke fails at `app.setPath`, treat it as environment setup, not a regression. Keep the variable only when intentionally running Electron's embedded Node runtime.
- **Temporary Git worktrees:** secondary worktrees do not inherit ignored local dependencies. Ensure `python/.venv.nosync` exists (symlink from primary checkout or run `pnpm setup:python`) before running Electron or preparation flows; never commit the venv or symlink.
- **GitHub writes (`liliu-z/stashbase`):** use the locally authenticated `gh` CLI directly for PR/issue comments, reviews, merges, and workflow dispatches. Do not probe the GitHub Connector for writes.

## Validation, Commits, and Releases

- **Validation:** during implementation, run the smallest check that exercises the changed user outcome. Before finishing, run `pnpm check` plus the focused boundary checks in [TESTING.md](TESTING.md) (`pnpm lint:web` + affected tests for renderer changes; `pnpm check:web` for renderer architecture/toolchain changes; `pnpm test:docs` for doc changes; `pnpm check:all` for CI parity or broad infrastructure changes).
- **Commits:** leave work uncommitted until the user asks to commit. Group changes into focused thematic commits (`fix(scope): …`, `feat(scope): …`, `refactor(scope): …`, `docs(scope): …`, `chore: …`), splitting mixed hunks when needed. Do not push unless asked.
- **Releases:** follow [RELEASE.md](RELEASE.md) in full. Packaging is release-only; outputs belong in `release.nosync/` and are never committed.
