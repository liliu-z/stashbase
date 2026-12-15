# Working on StashBase

## Product Context

StashBase is an **IDE for writing** in ordinary local projects:
enter a project → brainstorm with an agent → draft and revise → refine.
An empty project is valid; references, search, and wiki building are optional.

- **Documents mode** is a files/editor workspace; **Chat mode** is a conversation workspace. Both share the project and preserve unfinished work.
- A folder is a project scope and search namespace; there is no global Library.
- Search UI says **By keyword** (direct grep, no index); search by meaning is retired.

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
| Run a release rehearsal or simulate a real user | [Test plan](scripts/fixtures/manual-test/PLAYBOOK.md) → one AI writing run and a local counterexample → only triggered scenarios. Track [human first-use and package checks](release-checklists/ui-sanity.md) separately. |
| Measure or improve performance | Run matching scenario in [scripts/profiling](scripts/profiling/README.md) before and after; report compared ranges |
| Simplify code or audit infrastructure | Start from [Engineering Boundaries](code-review/architecture.md); trace real callers before deleting |

## Review and Verification Discipline

1. **Trace owners and sibling callers:** follow a changed decision to its state owner and the next user action. When a rule is shared, compare other callers (Documents, Chat, MCP, scheduled tasks) for duplicate logic or bypasses.
2. **Reason before reading PR tests:** before reading new test assertions, state what must remain true and how a user could break it.
3. **Verify with realistic counterexamples:** for behavior changes, run the smallest isolated experiment using real files, production transitions, or real protocol messages. Control only the source of uncertainty (e.g., provider latency or race timing).
4. **Compare base vs head on regressions:** test suspected regressions on both base and head under identical conditions (in a temporary worktree/directory, never mutating a dirty tree) so regressions stay distinct from pre-existing issues. Report the strongest case tried even when it passes.
5. **Apply policy:** remove historical-data-only migration/repair code under the [previous-version data policy](MAINTENANCE.md#previous-version-data-policy); keep current validation, persistence, rollback, and crash recovery.
6. **Retire features end to end:** when retiring a feature, trace and remove its UI, commands, API routes, protocol fields, persistence, tests, documentation, and release checks together. Verify remaining callers from the product entry point.

Full module map, Four Review Layers, exploratory matrix, and output format live in [Review Guide](code-review/README.md).

## Development Rules and Environment Traps

- **Cross-cutting invariants:** sync and conversion are folder-explicit; hidden derived notes never surface; search reads files directly with no index; credentials live only in Settings, never env.
- **Read before editing & sync docs:** read the affected L2 journey, capability, and boundary before changing code (read [Renderer Boundaries](code-review/architecture.md#renderer-boundaries) before editing `renderer/src`). Update affected docs in the same change and run `pnpm test:docs` when structure, links, or contracts change. Keep committed docs English-only and within the four-file `code-review/` structure.
- **GitHub writes (`liliu-z/stashbase`):** use the locally authenticated `gh` CLI directly for PR/issue comments, reviews, merges, and workflow dispatches. Do not probe the GitHub Connector for writes (it is authenticated as a different account without write access).
- **Temporary Git worktrees:** secondary worktrees do not inherit ignored local dependencies. Before running Electron or preparation flows in a worktree, ensure `python/.venv.nosync` exists (symlink from the primary checkout or run `pnpm setup:python`), or PDF/DOCX/image extraction will fail as a setup issue. Never commit the venv or symlink.
- **Electron launch environment:** the host may inherit `ELECTRON_RUN_AS_NODE=1`. Prefix desktop Electron commands with `env -u ELECTRON_RUN_AS_NODE` (e.g. `env -u ELECTRON_RUN_AS_NODE pnpm test:electron:smoke`). If `require('electron').app` is undefined or smoke fails at `app.setPath`, treat it as environment setup, not a regression. Keep the variable only when intentionally running Electron's embedded Node runtime.

## Validation, Commits, and Releases

- **Validation:** during implementation, run the smallest check that exercises the changed user outcome. Before finishing, run `pnpm check` once plus focused checks for changed boundaries (renderer formatting/lint + affected tests; `pnpm check:web` only for renderer architecture/toolchain changes; focused Electron checks + fresh built smoke for Electron/process changes; `pnpm test:docs` for doc changes). Reserve `pnpm check:all` for CI parity or broad infrastructure changes. See [Testing](CONTRIBUTING.md#testing) for focused suites, isolated discovery rules, and real-provider J01 onboarding (`pnpm verify:onboarding`).
- **Tests:** prefer extending existing core or owner workflows over adding one-off regression files; reserve permanent tests for high-consequence invariants (data loss, source conflicts, project isolation, permissions, cancellation, duplicate execution).
- **Commits:** leave work uncommitted until the user asks to commit. Group changes into focused thematic commits (`fix(scope): …`, `feat(scope): …`, `refactor(scope): …`, `docs(scope): …`, `chore: …`), splitting mixed hunks when needed. Do not push unless asked.
- **Releases:** when asked to release or package, follow [Release Runbook](code-review/release-pipeline.md) in full. Ask only for the patch/minor/major choice; make the version bump the final commit and push `main` once. Packaging is release-only; outputs belong in `release.nosync/` and are never committed.
