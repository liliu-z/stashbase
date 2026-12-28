# Code Review

Start from the task or diff, map it to the affected module in
[ARCHITECTURE.md](ARCHITECTURE.md#module-navigation-map), read only the hit
boundary sections, inspect the code, and verify behavior with targeted
experiments. Architecture invariants live in [ARCHITECTURE.md](ARCHITECTURE.md);
test commands live in [TESTING.md](TESTING.md).

## Four Review Layers

Treat code review as four distinct layers rather than stopping at line-by-line
diff inspection:

| Layer | Core question | Primary method |
|---|---|---|
| **Product** | Is this capability needed, and is there a simpler user model? | Reason from the user task independently; verify [Core Principles](AGENTS.md#core-principles-implementation--review) (Human × Agent parity, Extraction = Markdown / Preview = Original, quiet UI vs. explicit Agent signals). |
| **Architecture** | Are pillars decoupled and owned cleanly? | Verify [Core Principles](AGENTS.md#core-principles-implementation--review) (Chat · Files · Search decoupling, one-way layer authority, `shared/file-formats.ts`), and compare Human UI, Agent, MCP, and scheduled/background callers horizontally against one shared owner. |
| **Scenario** | What happens when a user combines two independently working features? | Construct realistic multi-feature sequences and verify them in disposable environments. |
| **Implementation** | Is the code correct, reliable, and maintainable? | Trace diff, state ownership, concurrency, permissions, cancellation, and recovery. |

For **Scenario Review**, probe cross-feature interactions:
- User changes their mind mid-operation (Cancel, Stop, close window, switch project).
- Another window acts on the same project or file concurrently.
- Agent and user edit, rename, or delete the same file concurrently.
- One completed action is immediately followed by another (rename after scheduling, new send after Stop).
- Network, disk, or a helper process becomes unavailable mid-flight.
- App quits and relaunches mid-flow.

## Diff-first Review

Use this route for PRs, commits, branches, and dirty working trees (applying the
problem-first and follow-up-commit rule in
[Engineering Discipline](AGENTS.md#engineering-discipline)):

1. **Pin scope:** identify the comparison base and list all changed files (include uncommitted/new files for a working-tree review).
2. **Route upward, then read narrowly:** use the [Module Navigation Map](ARCHITECTURE.md#module-navigation-map) to read only the affected [ARCHITECTURE.md](ARCHITECTURE.md) sections.
3. **Reason before reading PR tests:** before reading newly added test assertions, write down what must remain true and the strongest plausible ways a user could break the change. PR code and PR tests often share the same blind spots.
4. **Trace callers and sibling surfaces:** inspect the diff through its state owner, error/cancellation paths, and focused tests. Apply Horizontal Review when a shared rule or owner changes.
5. **Run risk-triggered exploratory verification:** for non-trivial behavior changes, execute the smallest realistic counterexample (skip for pure copy/docs/static-type edits).
6. **Differentiate base vs head on suspected regressions:** when a test fails or exposes surprising behavior, run the exact same check against base and head in an isolated worktree or temp directory (never mutating a dirty tree). This separates PR regressions from pre-existing issues—critical for external contributors so reviews do not widen PR scope unfairly.

### Exploratory Verification

Select experiments based on what the change actually touches; do not run every
row mechanically:

| Change pattern | Probe to construct |
|---|---|
| State transition | Perform the next user action immediately after the transition finishes |
| Multiple data sources | Put distinct sentinel data in two projects/tabs/sessions and check for leakage |
| Chained capabilities | Feed the output of step A directly into step B (e.g., search result line → file read/jump) |
| Multiple callers | Execute the same task via Human UI, Agent tool, MCP, and/or scheduled task |
| Parsing or paths | Keep semantics identical while varying encoding, whitespace, inline markup, or non-ASCII/spaced paths |
| Async work | Mutate state, cancel, switch project, or close while the operation is in flight |
| Failure & retry | Inject a failure mid-flight, inspect preserved user data, then retry |
| Bounds & limits | Test at `limit - 1`, `limit`, and `limit + 1` (checking serialized UTF-8 bytes as well as characters) |
| Extreme content | Replace clean defaults (short demo titles and filenames) with 220+ char filenames, same-prefix siblings, deep paths, unspaced URLs/hashes, multilingual/emoji text, or long error paths, then perform the *next* action (edit → save → reopen) |

**Realism rules:** use the smallest environment that separates working from
broken behavior—prefer real temp files, production state transitions, and real
protocol messages. Control only the source of uncertainty (provider latency,
deterministic race ordering via held promises). Disposable experiments stay out
of the repo; promote only high-consequence invariants (data loss, concurrency,
scope/permissions, cancellation, duplicate execution) to permanent tests.

*Worked example (Differential Verification):* when reviewing cross-tag HTML
search (e.g., matching `Acme, Inc.` across `<p>Client <b>Acme</b>, Inc.</p>`
without matching across `</p><p>`), chain the returned search line number back
into the file reader on both base and head. If cross-tag matching flips from
fail→pass while line-number read-back fails on *both* base and head, the search
fix is verified and the line-number bug is recorded as an **Existing Issue**
rather than blocking the contributor's PR.

## Intent-first Review

Use this route for workflow reviews, architecture audits, or feature design. Pin
the checkout, choose the affected module or shared capability in
[ARCHITECTURE.md](ARCHITECTURE.md#shared-capability-owners), and read only
crossed sections.

### Vertical Review

Follow a user outcome from entry through state transitions, failure,
cancellation, and recovery across the shared capabilities it crosses. One
working entry does not prove other entries apply the same rules.

### Horizontal Review

1. Find the capability's [engineering owner](ARCHITECTURE.md#shared-capability-owners)
   and trace actual callers (UI, Agent, MCP, background/scheduled).
2. Compare shared identity, state, permissions, publication, cancellation, and
   recovery rules; separate intentional caller differences from drift.
3. Locate duplicate decisions, bypasses, and competing owners. Record current
   implementation separately from target consolidation.
4. Test shared rules at the owner; use entry tests only for caller-specific risks.

### UI Consistency Review

When reviewing cross-surface UI or auditing Storybook states, compare surfaces
that represent the **same concept side by side** (for example, all sign-in
entries, all failure/recovery surfaces, or every Turbo permission surface)
across six dimensions:

| Dimension | What to check |
|---|---|
| **Same action** | Do different entries for the same action match in label, scope, and persistence? |
| **Same information** | Is the same status, result, or heading repeated across sibling or nested containers? |
| **Same hierarchy** | Do peer buttons, menus, and settings rows follow the same visual weight and layout rules? |
| **State transitions** | Across idle → loading → failure → recovery, does stale guidance from a prior stage remain? |
| **User decisions** | When the next step is unambiguous or sequential, are equal-weight actions still competing? |
| **Content resilience** | Under extreme user input, filesystem paths, Agent output, or external errors at minimum supported width, do layouts stay contained, actions stay reachable, and create → read → edit → save → reopen complete cleanly? |

For **Content resilience**, swap ideal defaults for the shared extreme fixtures
in `renderer/src/test/fixtures/extreme-content.ts` (220+ char filenames,
same-prefix `-v1`/`-v2` siblings, 10-level paths, 500-char unspaced URLs/hashes,
multilingual/emoji/combining characters, and long absolute-path errors) at
minimum supported widths, and verify five layout rules:
- **Filenames:** preserve both start and distinguishing ending (e.g., `Research Paper…2026-v2.pdf`) while keeping the full string in the DOM.
- **Prose, errors, summaries:** wrap anywhere inside the column rather than clipping or causing pane-level horizontal scroll.
- **Code and tables:** scroll horizontally only within their own content box.
- **Buttons and action rails:** retain usable space and never squish or clip.
- **Size and length limits:** explain the limit and recovery step instead of reporting generic unavailability.

For **Visual craft and kit fidelity** (especially on community PRs), compare
every new surface against its nearest peer (`CreateProjectDialog`, the
composer's Model popover, `ConfirmDialog`) and the design tokens in
`renderer/src/globals.css`.
StashBase follows a quiet, Apple-like minimal aesthetic with generous continuous
squircle corners:
- **Floating panels and popovers:** match peer radii (`shape.card` for floating composer panels and dialogs, `shape.container` for compact menus) and soft `Elevated` shadows instead of small-radius or raw bordered boxes.
- **Form fields and initial focus:** use `InputGroup` + `InputField` (`resting="outline"`) and matching outline textareas (`resize-none`) rather than bare `<input>`/`<textarea>` elements that draw a standing blue focus ring on dialog open or show native resize handles; route errors through `FailureLine` / `Field.Error`.
- **Hover-revealed row actions:** gate keyboard reveal on `:focus-visible` (`group-has-[:focus-visible]`), never `focus-within`, so programmatic initial focus on popover open does not leave the first row's action icon stuck visible.
- **Icon uniqueness and quiet copy:** check peer toolbars for icon collisions (such as reusing `Zap` beside Turbo), omit decorative external-link arrows (`↗`) on internal action pills, and suppress competing generic placeholders when contextual suggestions are shown.

### Necessity Review

Periodically invert the route: inventory active UI entries, native commands,
HTTP/MCP surfaces, background owners, and tooling, then name the current user
task or infrastructure obligation each serves. Existing callers, tests, or old
design text alone do not justify keeping retired behavior; remove it across
every owner (entry, protocol, state, persistence, tests, docs) under the
[previous-version data policy](AGENTS.md#engineering-discipline).

## Review Output Contract

Classify findings by impact and scope. In a **PR Review**, `Existing Issue` and
`Simplification` normally do not block merge; in a **Whole-Repo Audit**,
existing defects and unnecessary complexity are primary targets.

| Category | Meaning | Blocks PR merge? |
|---|---|---|
| **Regression** | Defect introduced or worsened by this change | Depends on severity |
| **Existing Issue** | Defect already present on base (verified via differential check) | Usually no (track separately) |
| **Design Concern** | Product model, boundary, or necessity decision worth discussing | Depends on decision |
| **Verification Gap** | Meaningful risk that could not be exercised here (e.g., real OAuth, Windows packaging) | Depends on risk |
| **Simplification** | Optional deduplication or dead-code removal | Usually no |

For each substantial finding, include: **code location**, **trigger condition**,
**expected vs actual behavior**, **minimal repro**, and **base vs head
comparison** (for PRs). Do not report mechanically enforced style or enumerate
unchanged files.

**Even when no bugs are found**, report the strongest counterexample(s) actually
exercised and what remains unproven—never end with a bare "looks good, tests pass."

Cross-module invariants belong in [ARCHITECTURE.md](ARCHITECTURE.md); test
commands belong in [TESTING.md](TESTING.md); local rationale beside code; lint
rules in executable config; exact assertions in tests. [AGENTS.md](AGENTS.md)
owns core principles and execution gates.
